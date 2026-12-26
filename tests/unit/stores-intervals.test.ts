import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import { intervals, type Interval } from '../../src/lib/features/timeline/intervals-store.js';

function mkInterval(overrides: Partial<Interval> = {}): Interval {
	return {
		id: 'i1',
		entityId: 'ent1',
		startActId: 'act1',
		startSceneId: null,
		endActId: 'act1',
		endSceneId: null,
		startPosition: 1.0,
		endPosition: 2.0,
		createdAt: 0,
		updatedAt: 0,
		...overrides
	};
}

function mkResponse(body: unknown, ok = true, status = 200) {
	return Promise.resolve(
		new Response(JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' }
		}) as Response
	) as unknown as ReturnType<typeof fetch>;
}

describe('intervals store', () => {
	beforeEach(async () => {
		failedWrites.set([]);
		// Reset to empty before each test by mocking a load
		globalThis.fetch = vi.fn(() => mkResponse([])) as unknown as typeof fetch;
		await intervals.load();
		vi.restoreAllMocks();
	});

	it('load() populates the store from /api/intervals', async () => {
		const fixture = [mkInterval({ id: 'a' }), mkInterval({ id: 'b', entityId: 'ent2' })];
		globalThis.fetch = vi.fn(() => mkResponse(fixture)) as unknown as typeof fetch;

		await intervals.load();
		expect(get(intervals)).toEqual(fixture);
	});

	it('does not rewind the timeline when an older load finishes last', async () => {
		const older = Promise.withResolvers<Response>();
		const current = mkInterval({ endPosition: 4 });
		globalThis.fetch = vi.fn().mockReturnValueOnce(older.promise).mockImplementationOnce(() => mkResponse([current]));
		const loading = intervals.load();
		await intervals.load();
		older.resolve(Response.json([mkInterval()]));
		await loading;
		expect(get(intervals)).toEqual([current]);
	});

	it('gives a waiting caller its snapshot even when another load has started', async () => {
		const old = Promise.withResolvers<Response>();
		const next = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
		const a = mkInterval({ id: 'a' });
		const waiting = intervals.load().then(() => get(intervals));
		const newer = intervals.load();
		old.resolve(Response.json([a]));
		const visible = await waiting;
		next.resolve(Response.json([]));
		await newer;
		expect(visible).toEqual([a]);
		expect(get(intervals)).toEqual([]);
	});

	it.each(['read', 'patch'])('keeps recomputed bounds after an act move when the %s arrives first', async (first) => {
		const a = mkInterval({ id: 'a' });
		const b = mkInterval({ id: 'b' });
		const merged = { ...a, endPosition: 3, updatedAt: 10 };
		const moved = { ...merged, startPosition: 5, endPosition: 7, updatedAt: 11 };
		const patch = Promise.withResolvers<Response>();
		const read = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(Response.json([a, b]))
			.mockReturnValueOnce(patch.promise).mockReturnValueOnce(read.promise)
			.mockResolvedValueOnce(Response.json([moved]));
		globalThis.fetch = send;
		await intervals.load();
		const saving = intervals.updateInterval('a', { endPosition: 3 });
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 });
		const loading = intervals.load();
		if (first === 'read') {
			read.resolve(Response.json([moved]));
			await loading;
		}
		patch.resolve(Response.json({ ...merged, absorbed: ['b'] }));
		await saving;
		read.resolve(Response.json([moved]));
		await loading;
		expect(send).toHaveBeenCalledTimes(4);
		await vi.waitFor(() => expect(get(intervals)).toEqual([moved]), { interval: 1 });
	});

	it('reports a refused resize before the recovery read finishes', async () => {
		const read = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(Response.json({ message: 'invalid' }, { status: 400 }))
			.mockReturnValueOnce(read.promise);
		globalThis.fetch = send;
		const saving = intervals.updateInterval('i1', { endPosition: 3 }).catch((error) => error);
		const blocked = vi.fn();
		const leaving = flushPendingWrites().catch(blocked);
		try {
			await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 });
			await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce(), { interval: 1 });
			expect(blocked).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/failed to save/) }));
		} finally {
			read.resolve(Response.json([]));
			await leaving;
		}
		expect(await saving).toBeInstanceOf(Error);
	});

	it('load() throws and preserves store on non-OK response', async () => {
		// Seed the store via a successful load.
		const seeded = [mkInterval({ id: 'seed' })];
		globalThis.fetch = vi.fn(() => mkResponse(seeded)) as unknown as typeof fetch;
		await intervals.load();
		const before = get(intervals);

		// 5xx → load() must reject and not mutate the store.
		globalThis.fetch = vi.fn(() =>
			Promise.resolve(new Response('upstream boom', { status: 502 }) as Response)
		) as unknown as typeof fetch;
		await expect(intervals.load()).rejects.toThrow(/502/);
		expect(get(intervals)).toEqual(before);
	});

	it('createInterval() POSTs and appends optimistically', async () => {
		const fetchSpy = vi.fn(() => mkResponse(mkInterval({ id: 'new' }), true, 201));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const before = get(intervals).length;
		const created = await intervals.createInterval({
			entityId: 'ent1',
			startActId: 'act1',
			endActId: 'act1'
		});
		expect(created.id).toBe('new');
		expect(get(intervals).length).toBe(before + 1);
		expect(fetchSpy).toHaveBeenCalledWith(
			'/api/intervals',
			expect.objectContaining({
				method: 'POST',
				body: JSON.stringify({ entityId: 'ent1', startActId: 'act1', endActId: 'act1' }),
				headers: expect.objectContaining({ 'Content-Type': 'application/json' })
			})
		);
	});

	it('ignores a late create response for a range already deleted', async () => {
		const post = Promise.withResolvers<Response>();
		const row = mkInterval();
		globalThis.fetch = vi.fn().mockReturnValueOnce(post.promise)
			.mockResolvedValueOnce(Response.json([row])).mockResolvedValueOnce(new Response(null, { status: 204 }));
		const creating = intervals.createInterval({ entityId: 'ent1', startActId: 'act1', endActId: 'act1' });
		await intervals.load();
		await intervals.deleteInterval(row.id);
		post.resolve(Response.json(row));
		await creating;
		expect(get(intervals)).toEqual([]);
	});

	it('createInterval() throws and does not append on server error', async () => {
		globalThis.fetch = vi.fn(() =>
			Promise.resolve(new Response('400 bad request', { status: 400 }) as Response)
		) as unknown as typeof fetch;

		const before = get(intervals).length;
		await expect(
			intervals.createInterval({ entityId: 'ent1', startActId: 'act1', endActId: 'act1' })
		).rejects.toThrow();
		expect(get(intervals).length).toBe(before);
	});

	it('updateInterval() replaces the requested range and removes only absorbed bars', async () => {
		const a = mkInterval({ id: 'a' });
		const b = mkInterval({ id: 'b', startPosition: 2.5, endPosition: 3 });
		const other = mkInterval({ id: 'c', entityId: 'ent2' });
		const updated = { ...a, endActId: 'act2', endPosition: 3 };
		const send = vi.fn().mockImplementationOnce(() => mkResponse([a, b, other]))
			.mockImplementationOnce(() => mkResponse({ ...updated, absorbed: ['b'] }));
		globalThis.fetch = send;
		await intervals.load();
		const result = await intervals.updateInterval('a', { endActId: 'act2' });
		expect(send).toHaveBeenCalledWith('/api/intervals/a', expect.objectContaining({
			method: 'PATCH', body: JSON.stringify({ endActId: 'act2' })
		}));
		expect(result).toEqual(updated);
		expect(get(intervals)).toEqual([updated, other]);
	});

	it('saves two edits to one bar in order and keeps the first merge', async () => {
		const a = mkInterval({ id: 'a' });
		const b = mkInterval({ id: 'b', startPosition: 2.5, endPosition: 3 });
		const first = Promise.withResolvers<Response>();
		const merged = { ...a, endPosition: 3 };
		const latest = { ...merged, endPosition: 4 };
		const send = vi.fn().mockImplementationOnce(() => mkResponse([a, b]))
			.mockReturnValueOnce(first.promise)
			.mockImplementationOnce(() => mkResponse(latest));
		globalThis.fetch = send;
		await intervals.load();
		const merging = intervals.updateInterval('a', { endPosition: 2.75 });
		const extending = intervals.updateInterval('a', { endPosition: 4 });
		const sentAtExit = flushPendingWrites().then(() => send.mock.calls.length);
		await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(1), { interval: 1 });
		const sentBeforeConfirmation = send.mock.calls.length;
		first.resolve(Response.json({ ...merged, absorbed: ['b'] }));
		expect(await Promise.all([merging, extending])).toEqual([merged, latest]);
		expect(sentBeforeConfirmation).toBe(2); // initial load and first PATCH only
		expect(await sentAtExit).toBe(3);
		expect(get(intervals)).toEqual([latest]);
	});

	it('lets the next bar edit save after a rejected change', async () => {
		const latest = mkInterval({ endPosition: 4 });
		globalThis.fetch = vi.fn().mockImplementationOnce(() => mkResponse([mkInterval()]))
			.mockRejectedValueOnce(new TypeError('offline'))
			.mockImplementationOnce(() => mkResponse(latest));
		await intervals.load();
		const rejected = intervals.updateInterval('i1', { endPosition: 3 });
		const retry = intervals.updateInterval('i1', { endPosition: 4 });
		await expect(rejected).rejects.toThrow('offline');
		await expect(retry).resolves.toEqual(latest);
		await expect(flushPendingWrites()).resolves.toBeUndefined();
		expect(get(intervals)).toEqual([latest]);
	});

	it('keeps a merge when an earlier refresh also brings new bars', async () => {
		const a = mkInterval({ id: 'a' });
		const b = mkInterval({ id: 'b', startPosition: 2.5, endPosition: 3 });
		const other = mkInterval({ id: 'c', entityId: 'ent2' });
		const merged = { ...a, endPosition: 3 };
		const snapshot = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockImplementationOnce(() => mkResponse([a, b]))
			.mockReturnValueOnce(snapshot.promise)
			.mockImplementationOnce(() => mkResponse({ ...merged, absorbed: ['b'] }));
		await intervals.load();
		const loading = intervals.load();
		await intervals.updateInterval('a', { endPosition: 2.75 });
		snapshot.resolve(Response.json([a, b, other]));
		await loading;
		expect(get(intervals)).toEqual([merged, other]);
	});

	it('preserves a creation and deletion while refreshing the other ranges', async () => {
		const a = mkInterval({ id: 'a' });
		const b = mkInterval({ id: 'b', entityId: 'ent2' });
		const snapshot = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockImplementationOnce(() => mkResponse([a]))
			.mockReturnValueOnce(snapshot.promise)
			.mockImplementationOnce(() => mkResponse(b))
			.mockImplementationOnce(() => mkResponse([a, b]))
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockImplementationOnce(() => mkResponse([b]));
		await intervals.load();
		const loading = intervals.load();
		await intervals.createInterval({ entityId: 'ent2', startActId: 'act1', endActId: 'act1' });
		await intervals.deleteInterval('a');
		snapshot.resolve(Response.json([a]));
		await loading;
		expect(get(intervals)).toEqual([b]);
	});

	it('deleteInterval() optimistically removes the row, calls DELETE', async () => {
		globalThis.fetch = vi.fn(() =>
			mkResponse([mkInterval({ id: 'a' }), mkInterval({ id: 'b' })])
		) as unknown as typeof fetch;
		await intervals.load();
		expect(get(intervals).length).toBe(2);

		const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }) as Response));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		await intervals.deleteInterval('a');
		expect(get(intervals).length).toBe(1);
		expect(get(intervals)[0].id).toBe('b');
		expect(fetchSpy).toHaveBeenCalledWith(
			'/api/intervals/a',
			expect.objectContaining({ method: 'DELETE' })
		);
	});

	it('deleteInterval() rolls back via load() on server error', async () => {
		// Seed with two rows
		const fixture = [mkInterval({ id: 'a' }), mkInterval({ id: 'b' })];
		globalThis.fetch = vi.fn(() => mkResponse(fixture)) as unknown as typeof fetch;
		await intervals.load();
		expect(get(intervals).length).toBe(2);

		// DELETE fails, then the rollback load() returns the original two
		let callCount = 0;
		globalThis.fetch = vi.fn(() => {
			callCount++;
			if (callCount === 1) {
				return Promise.resolve(new Response('boom', { status: 500 }) as Response);
			}
			return mkResponse(fixture);
		}) as unknown as typeof fetch;

		await expect(intervals.deleteInterval('a')).rejects.toThrow();
		// After rollback, both rows are back
		expect(get(intervals).length).toBe(2);
	});
});