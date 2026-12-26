// Slice 4 — mapPlacements store. Pins the optimistic update() behavior added
// to fix the Codex P2 data-loss race: the placement store was non-optimistic,
// so rapid multi-field StyleEditor edits re-derived from a stale row and
// dropped the earlier key. update() now applies the merge synchronously
// (before the PATCH resolves) and reverts on failure.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { mapPlacements } from '../../src/lib/stores/map-placements.js';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import type { MapPlacement } from '../../src/lib/types/map-placement.js';

function makeResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
	} as unknown as Response;
}

function placement(partial: Partial<MapPlacement> & { id: string }): MapPlacement {
	return {
		placeableId: 'ent-1',
		locationId: 'loc-1',
		mapId: 'map-1',
		x: 0.5,
		y: 0.5,
		startActId: null,
		endActId: null,
		startSceneId: null,
		endSceneId: null,
		startPosition: null,
		endPosition: null,
		data: {},
		createdAt: 0,
		updatedAt: 0,
		...partial
	} as MapPlacement;
}

beforeEach(async () => {
	// reset() intentionally preserves in-flight per-placement chains (Codex P2 —
	// see the reset-cancel test below), so it is NOT a cross-test isolation
	// mechanism: each test must settle the fetches it starts. We still call it to
	// clear the placement list before re-seeding.
	mapPlacements.reset();
	failedWrites.set([]);
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([placement({ id: 'p1' })])) as unknown as typeof fetch;
	await mapPlacements.load({ locationId: 'loc-1' });
});

describe('mapPlacements.update — optimistic', () => {
	it('applies the payload to the store synchronously, before the PATCH resolves', async () => {
		// Held-open fetch so we can observe the store BEFORE the server responds,
		// then resolve it so the per-placement chain drains (reset() no longer
		// clears chains, so each test settles its own fetch — see beforeEach).
		let resolve!: (r: Response) => void;
		globalThis.fetch = vi.fn().mockReturnValue(
			new Promise<Response>((r) => { resolve = r; })
		) as unknown as typeof fetch;
		const pending = mapPlacements.update('p1', { data: { style: { color: '#abcdef' } } });
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row?.data).toEqual({ style: { color: '#abcdef' } });
		resolve(makeResponse(placement({ id: 'p1', data: { style: { color: '#abcdef' } } })));
		await pending;
	});

	it('a second edit merges against the optimistic value (no dropped key)', async () => {
		// Two rapid edits before any PATCH resolves. The host (StyleEditor) reads
		// the store row as its merge base; the optimistic update keeps it current.
		const resolvers: Array<(r: Response) => void> = [];
		globalThis.fetch = vi.fn().mockReturnValue(
			new Promise<Response>((r) => { resolvers.push(r); })
		) as unknown as typeof fetch;
		const first = mapPlacements.update('p1', { data: { style: { color: '#abcdef' } } });
		// Simulate the host re-reading the live row and adding scale.
		const base = get(mapPlacements).find((p) => p.id === 'p1')!.data.style as Record<string, unknown>;
		const second = mapPlacements.update('p1', { data: { style: { ...base, scale: 2 } } });
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row?.data).toEqual({ style: { color: '#abcdef', scale: 2 } });
		// Settle both so the chain drains and nothing leaks into later tests.
		resolvers.forEach((r) => r(makeResponse(placement({ id: 'p1', data: { style: { color: '#abcdef', scale: 2 } } }))));
		await Promise.allSettled([first, second]);
	});

	it('reverts the optimistic change when the PATCH fails', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse('bad', false, 400)) as unknown as typeof fetch;
		await expect(mapPlacements.update('p1', { data: { style: { color: '#abcdef' } } })).rejects.toThrow();
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row?.data).toEqual({}); // reverted to the pre-edit row
	});

	it('does not carry a pending move into a different location while reconciling', async () => {
		const here = placement({ id: 'p1', x: 0.1, locationId: 'here' });
		const there = placement({ id: 'p2', locationId: 'there' });
		const move = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockReturnValueOnce(move.promise)
			.mockResolvedValueOnce(Response.json([there])).mockResolvedValueOnce(Response.json([there]));
		mapPlacements.applyPrefetched([here]);
		const saving = mapPlacements.update('p1', { x: 0.2 });
		await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce(), { interval: 1 });
		await mapPlacements.load({ locationId: 'there' });
		const visible = get(mapPlacements);
		move.resolve(Response.json({ ...here, x: 0.2 }));
		await saving;
		expect(visible).toEqual([there]);
	});

	it('keeps a confirmed move over a staged read of the same location', async () => {
		const old = placement({ id: 'p1', x: 0.1, locationId: 'loc' });
		const saved = { ...old, x: 0.3 };
		const read = Promise.withResolvers<Response>();
		const check = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValueOnce(Response.json(saved))
			.mockReturnValueOnce(check.promise);
		globalThis.fetch = send;
		mapPlacements.applyPrefetched([old]);
		const staged = mapPlacements.prefetch({ locationId: 'loc' });
		await mapPlacements.update('p1', { x: 0.3 });
		read.resolve(Response.json([old]));
		mapPlacements.applyPrefetched(await staged);
		const visible = get(mapPlacements);
		check.resolve(Response.json([saved]));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(visible).toEqual([saved]);
		expect(send.mock.calls[2][0]).toBe('/api/map-placements?locationId=loc');
	});

	it('keeps the opacity from a newer move reply after a delayed refresh', async () => {
		const old = placement({ id: 'p1', data: { style: { opacity: 0.4 } } });
		const moved = { ...old, x: 0.2, data: { style: { opacity: 0.8 } }, updatedAt: '2026-01-01T00:00:01Z' };
		mapPlacements.applyPrefetched([old]);
		const read = Promise.withResolvers<Response>();
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValueOnce(read.promise).mockReturnValueOnce(reply.promise);
		globalThis.fetch = send;
		const refreshing = mapPlacements.load();
		const moving = mapPlacements.update('p1', { x: 0.2 });
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 });
		read.resolve(Response.json([old]));
		await refreshing;
		reply.resolve(makeResponse(moved));
		await moving;
		expect(get(mapPlacements)).toEqual([moved]);
	});

	it('drops only the cleared color when a refresh supplies a new style key', async () => {
		const old = placement({ id: 'p1', data: { style: { color: '#bad' } } });
		const fresh = { ...old, data: { style: { color: '#bad', opacity: 0.8 } } };
		mapPlacements.applyPrefetched([old]);
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce(makeResponse([fresh]))
			.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(
				makeResponse({ ...fresh, ...JSON.parse(String(init.body)) })
			));
		globalThis.fetch = send;
		const move = mapPlacements.update('p1', { x: 0.1 });
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 1 });
		const clear = mapPlacements.update('p1', { data: {} });
		await mapPlacements.load();
		reply.resolve(makeResponse({ ...old, x: 0.1 }));
		await Promise.all([move, clear]);
		expect(get(mapPlacements)[0].data).toEqual({ style: { opacity: 0.8 } });
	});

	it('keeps a move when an older read arrives with the same timestamp', async () => {
		const old = get(mapPlacements)[0];
		const moved = { ...old, x: 0.9 };
		const read = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValueOnce(makeResponse(moved));
		const loading = mapPlacements.load();
		await mapPlacements.update('p1', { x: 0.9 });
		read.resolve(makeResponse([old]));
		await loading;
		expect(get(mapPlacements)).toEqual([moved]);
	});

	it('rolls back to the refreshed placement when both edits fail', async () => {
		const refreshed = placement({ id: 'p1', x: 0.6 });
		mapPlacements.applyPrefetched([placement({ id: 'p1', x: 0.1 })]);
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce(makeResponse([refreshed]))
			.mockResolvedValueOnce(makeResponse('bad', false, 400));
		globalThis.fetch = send;
		const first = mapPlacements.update('p1', { x: 0.2 });
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 1 });
		await mapPlacements.load();
		const second = mapPlacements.update('p1', { x: 0.3 });
		reply.resolve(makeResponse('bad', false, 400));
		const results = await Promise.allSettled([first, second]);
		expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
		expect(get(mapPlacements)).toEqual([refreshed]);
	});

	it('sends only the new style field over the latest saved style after a refusal', async () => {
		const first = Promise.withResolvers<Response>();
		const fresh = placement({ id: 'p1', data: { style: { opacity: 0.8 } } });
		const send = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(makeResponse([fresh]))
			.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(
				makeResponse({ ...fresh, ...JSON.parse(String(init.body)) })
			));
		globalThis.fetch = send;
		const painting = mapPlacements.update('p1', { data: { style: { color: 'red' } } });
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 1 });
		await mapPlacements.load();
		const { data } = get(mapPlacements)[0];
		const resizing = mapPlacements.update('p1', { data: { style: { ...data.style as object, size: 2 } } });
		first.resolve(makeResponse('bad', false, 400));
		await expect(painting).rejects.toThrow();
		await resizing;
		expect(data.style).toEqual({ opacity: 0.8, color: 'red' });
		expect(get(mapPlacements)[0].data.style).toEqual({ opacity: 0.8, size: 2 });
	});

	it('restores the saved placement when both edits are rejected', async () => {
		const saved = get(mapPlacements)[0];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse('bad', false, 400));
		const first = mapPlacements.update('p1', { x: 0.2 });
		const second = mapPlacements.update('p1', { x: 0.3 });
		expect(get(mapPlacements)[0].x).toBe(0.3);
		const results = await Promise.allSettled([first, second]);
		expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
		expect(get(mapPlacements)).toEqual([saved]);
	});

	it('restores the first saved response, not its optimistic input, when the next edit fails', async () => {
		const saved = placement({ id: 'p1', x: 0.2, updatedAt: '2026-01-01T00:00:00Z' });
		globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse(saved))
			.mockResolvedValueOnce(makeResponse('bad', false, 400));
		const first = mapPlacements.update('p1', { x: 0.2 });
		const second = mapPlacements.update('p1', { x: 0.3 });
		await expect(first).resolves.toEqual(saved);
		await expect(second).rejects.toThrow();
		expect(get(mapPlacements)).toEqual([saved]);
	});

	it('replaces the optimistic row with the server response on success', async () => {
		const server = placement({ id: 'p1', data: { style: { color: '#111111' } }, x: 0.9 });
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(server)) as unknown as typeof fetch;
		await mapPlacements.update('p1', { data: { style: { color: '#abcdef' } } });
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row).toEqual(server);
	});
});

describe('mapPlacements.update — per-placement PATCH serialization (Codex P2)', () => {
	const tick = () => new Promise((r) => setTimeout(r, 0));

	it('flushes a queued edit even when the first response body is still loading', async () => {
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const response = makeResponse(null);
		response.json = async () => {
			reading.resolve();
			await release.promise;
			return placement({ id: 'p1', x: 0.1 });
		};
		const send = vi.fn().mockResolvedValueOnce(response)
			.mockResolvedValueOnce(makeResponse(placement({ id: 'p1', x: 0.2 })));
		globalThis.fetch = send;
		const first = mapPlacements.update('p1', { x: 0.1 });
		await reading.promise;
		const second = mapPlacements.update('p1', { x: 0.2 });
		const sendsAtExit = flushPendingWrites().then(() => send.mock.calls.length);
		await tick();
		release.resolve();
		await Promise.all([first, second]);
		expect(await sendsAtExit).toBe(2);
	});

	it('does not send the second PATCH until the first resolves (in-order on the wire)', async () => {
		// Two rapid edits to p1. The first PATCH is held open; the second must
		// NOT hit the API until the first completes, so the server can never
		// receive them out of order (which would persist the older data).
		const bodies: unknown[] = [];
		let resolveFirst!: () => void;
		const firstServer = placement({ id: 'p1', data: { style: { color: '#aaaaaa' } } });
		const secondServer = placement({ id: 'p1', data: { style: { color: '#aaaaaa', scale: 2 } } });
		globalThis.fetch = vi.fn((_url: string, opts: { body: string }) => {
			bodies.push(JSON.parse(opts.body));
			if (bodies.length === 1) {
				return new Promise<Response>((res) => {
					resolveFirst = () => res(makeResponse(firstServer));
				});
			}
			return Promise.resolve(makeResponse(secondServer));
		}) as unknown as typeof fetch;

		const first = mapPlacements.update('p1', { data: { style: { color: '#aaaaaa' } } });
		const second = mapPlacements.update('p1', { data: { style: { color: '#aaaaaa', scale: 2 } } });

		await tick();
		expect(bodies).toHaveLength(1); // second PATCH is queued, not yet sent

		resolveFirst();
		await first;
		await second;

		expect(bodies).toHaveLength(2); // second sent only after the first finished
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row?.data).toEqual({ style: { color: '#aaaaaa', scale: 2 } });
	});

	it('a failed earlier PATCH does not block or revert a newer queued edit', async () => {
		const secondServer = placement({ id: 'p1', data: { style: { color: '#bbbbbb' } } });
		let rejectFirst!: () => void;
		const bodies: unknown[] = [];
		globalThis.fetch = vi.fn((_url: string, opts: { body: string }) => {
			bodies.push(JSON.parse(opts.body));
			if (bodies.length === 1) {
				return new Promise<Response>((_res, rej) => {
					rejectFirst = () => rej(new Error('boom'));
				});
			}
			return Promise.resolve(makeResponse(secondServer));
		}) as unknown as typeof fetch;

		const first = mapPlacements.update('p1', { data: { style: { color: '#aaaaaa' } } });
		const second = mapPlacements.update('p1', { data: { style: { color: '#bbbbbb' } } });

		await tick();
		rejectFirst();
		await expect(first).rejects.toThrow();
		await second;

		// The newer edit still ran (after the failed one drained) and its value
		// stands — the failed earlier PATCH neither reverted nor blocked it.
		const row = get(mapPlacements).find((p) => p.id === 'p1');
		expect(row?.data).toEqual({ style: { color: '#bbbbbb' } });
	});

	it('reset() keeps gating a re-edit on the same placement after a context switch', async () => {
		// Codex P2: a PATCH is in flight when the user switches to a map with no
		// linked location (reset()), then returns and re-edits the SAME placement.
		// reset() must NOT drop the in-flight chain, or the re-edit's PATCH would
		// be sent unchained and a stale earlier request could reach the API last.
		const bodies: unknown[] = [];
		let resolveFirst!: () => void;
		const firstServer = placement({ id: 'p1', data: { style: { color: '#aaaaaa' } } });
		const secondServer = placement({ id: 'p1', data: { style: { color: '#bbbbbb' } } });
		globalThis.fetch = vi.fn((url: string, opts?: { body: string }) => {
			if (url.startsWith('/api/map-placements/')) {
				bodies.push(JSON.parse(opts!.body));
				if (bodies.length === 1) {
					return new Promise<Response>((res) => { resolveFirst = () => res(makeResponse(firstServer)); });
				}
				return Promise.resolve(makeResponse(secondServer));
			}
			return Promise.resolve(makeResponse([firstServer])); // any load()
		}) as unknown as typeof fetch;

		// First edit is in flight (held open).
		const first = mapPlacements.update('p1', { data: { style: { color: '#aaaaaa' } } });
		await tick();
		expect(bodies).toHaveLength(1);

		// Context switch: reset() then re-load the same placement back in.
		mapPlacements.reset();
		await mapPlacements.load({ locationId: 'loc-1' });

		// Re-edit the same placement. Its PATCH MUST stay queued behind the still
		// in-flight first one — proving reset() preserved the chain.
		const second = mapPlacements.update('p1', { data: { style: { color: '#bbbbbb' } } });
		await tick();
		expect(bodies).toHaveLength(1); // second still queued, NOT sent unchained

		resolveFirst();
		await first;
		await second;
		expect(bodies).toHaveLength(2); // second sent only after the first finished
	});
});