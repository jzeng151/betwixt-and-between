import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import {
	entities,
	entityLoadStatus,
	entitySnapshotReady,
	type Entity
} from '../../src/lib/stores/entities.js';
import { intervals as intervalsStore } from '../../src/lib/features/timeline/intervals-store.js';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import { relationships } from '../../src/lib/stores/relationships.js';

// =============================================================================
// Helpers
// =============================================================================

function makeResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
	} as unknown as Response;
}

function entity(partial: Partial<Entity> & { id: string; name: string }): Entity {
	return {
		type: 'Character',
		data: {},
		createdAt: 0,
		updatedAt: 0,
		...partial
	} as Entity;
}

beforeEach(async () => {
	failedWrites.set([]);
	// Reset store between tests by setting via a load() with empty array
	const fetchMock = vi.fn().mockResolvedValue(makeResponse([]));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
	return entities.load();
});

// =============================================================================
// load()
// =============================================================================

describe('entities.load', () => {
	it('fetches /api/entities and replaces store contents', async () => {
		const data = [entity({ id: 'a', name: 'A' }), entity({ id: 'b', name: 'B' })];
		const fetchMock = vi.fn().mockResolvedValue(makeResponse(data));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await entities.load();

		expect(fetchMock).toHaveBeenCalledWith('/api/entities');
		expect(get(entities)).toHaveLength(2);
		expect(get(entities)[0].id).toBe('a');
		expect(get(entityLoadStatus)).toBe('ready');
	});

	it('throws on non-OK response and leaves the store untouched', async () => {
		// Seed the store with known content via a successful load.
		const seeded = [entity({ id: 'seed', name: 'Seed' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		const before = get(entities);

		// Now simulate a 5xx and assert load() rejects + store unchanged.
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse('upstream boom', false, 503)) as unknown as typeof fetch;
		await expect(entities.load()).rejects.toThrow(/503.*upstream boom/);
		expect(get(entities)).toEqual(before);
		expect(get(entityLoadStatus)).toBe('error');
	});

	it('deduplicates overlapping loads so one failure cannot discard a valid response', async () => {
		let resolveLoad!: (response: Response) => void;
		const fetchMock = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
			resolveLoad = resolve;
		}));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const first = entities.load();
		const second = entities.load();
		resolveLoad(makeResponse([entity({ id: 'kept', name: 'Kept' })]));
		await Promise.all([first, second]);

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(get(entities)[0].id).toBe('kept');
		expect(get(entityLoadStatus)).toBe('ready');
	});

	it('bypasses an in-flight snapshot for post-mutation refreshes', async () => {
		let resolveOld!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveOld = resolve; }))
			.mockResolvedValueOnce(makeResponse([entity({ id: 'new', name: 'New' })]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const oldLoad = entities.load();
		await entities.load({ fresh: true });
		resolveOld(makeResponse([entity({ id: 'old', name: 'Old' })]));
		await oldLoad;

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(get(entities)[0].id).toBe('new');
	});

	it('queues one post-mutation refresh behind an active replacement', async () => {
		let resolveActive!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveActive = resolve; }))
			.mockResolvedValueOnce(makeResponse([entity({ id: 'new', name: 'New' })]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const active = entities.refreshAfterMutation();
		const queued = entities.refreshAfterMutation();
		const coalesced = entities.refreshAfterMutation();
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(coalesced).toBe(queued);

		resolveActive(makeResponse([entity({ id: 'old', name: 'Old' })]));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		await Promise.all([active, queued, coalesced]);

		expect(get(entities)[0].id).toBe('new');
	});
});

// =============================================================================
// createEntity()
// =============================================================================

describe('entities.createEntity', () => {
	it.each([false, true])('does not resurrect a deleted entry when creation returns late (batch: %s)', async (batch) => {
		const created = entity({ id: 'new', name: 'New' });
		const post = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockReturnValueOnce(post.promise).mockResolvedValueOnce(makeResponse([created]))
			.mockResolvedValueOnce(makeResponse({}, true, 204)).mockResolvedValue(makeResponse([]));
		const saving = batch ? entities.createEntities([{ type: 'Character', name: 'New' }])
			: entities.createEntity('Character', 'New');
		await entities.load();
		await entities.deleteEntity('new');
		post.resolve(makeResponse(batch ? [created] : created));
		await saving;
		expect(get(entities)).toEqual([]);
	});

	it('keeps the first act visible without reloading an empty sibling list', async () => {
		const first = entity({ id: 'first', name: 'First', type: 'Act', position: 0 });
		const send = vi.fn().mockResolvedValueOnce(makeResponse(first)).mockResolvedValue(makeResponse([]));
		globalThis.fetch = send;
		await entities.createEntity('Act', 'First');
		expect(get(entities)).toEqual([first]);
		expect(send).toHaveBeenCalledOnce();
	});

	it('keeps an edit made after a create appeared in a refresh but before its reply', async () => {
		const created = entity({ id: 'new', name: 'New' });
		const renamed = { ...created, name: 'Renamed', updatedAt: '2026-01-02T00:00:00Z' };
		const post = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn().mockReturnValueOnce(post.promise).mockResolvedValueOnce(makeResponse([created]))
			.mockResolvedValueOnce(makeResponse(renamed));
		const saving = entities.createEntity('Character', 'New');
		await entities.load();
		await entities.updateEntity('new', { name: 'Renamed' });
		post.resolve(makeResponse(created));
		await saving;
		expect(get(entities)).toEqual([renamed]);
	});

	it.each(['Act', 'Scene'] as const)('refreshes renumbered siblings after adding a %s', async (type) => {
		const old = entity({ id: 'old', name: 'Old', type, position: 10 });
		const added = entity({ id: 'new', name: 'New', type, position: 1 });
		const ordered = [{ ...old, position: 0 }, added];
		globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse([old]))
			.mockResolvedValueOnce(makeResponse(type === 'Act' ? added : [added]))
			.mockResolvedValueOnce(makeResponse(ordered));
		await entities.load();
		if (type === 'Act') await entities.createEntity(type, 'New', { position: 1 });
		else await entities.createEntities([{ type, name: 'New', position: 1 }]);
		expect(get(entities)).toEqual(ordered);
	});

	it('POSTs to /api/entities and appends the returned entity', async () => {
		const created = entity({ id: 'new1', name: 'Ellie', type: 'Character' });
		const fetchMock = vi.fn().mockResolvedValue(makeResponse(created));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		// D19/Issue 13A: third arg is now an options object {data, parentId, position}
		const result = await entities.createEntity('Character', 'Ellie', { data: { age: 14 } });

		expect(result.id).toBe('new1');
		const call = fetchMock.mock.calls[0];
		expect(call[0]).toBe('/api/entities');
		expect(call[1].method).toBe('POST');
		const body = JSON.parse(call[1].body as string);
		expect(body).toEqual({ type: 'Character', name: 'Ellie', data: { age: 14 } });
		expect(get(entities)).toHaveLength(1);
		expect(get(entities)[0].id).toBe('new1');
	});

	it('throws and does not append when fetch is not ok', async () => {
		const fetchMock = vi.fn().mockResolvedValue(makeResponse('boom', false, 400));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await expect(entities.createEntity('Character', 'Bad')).rejects.toThrow(/boom/);
		expect(get(entities)).toHaveLength(0);
	});

	it('treats a successful create as usable after an initial load failure', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse('offline', false, 503)) as unknown as typeof fetch;
		await expect(entities.load()).rejects.toThrow();
		const created = entity({ id: 'created', name: 'Created' });
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(created)) as unknown as typeof fetch;

		await entities.createEntity('Character', 'Created');

		expect(get(entitySnapshotReady)).toBe(true);
		expect(get(entityLoadStatus)).toBe('ready');
		expect(get(entities).some((item) => item.id === 'created')).toBe(true);
	});

	it('refreshes the full snapshot when creating during the initial load', async () => {
		entitySnapshotReady.set(false);
		entityLoadStatus.set('idle');
		let resolveInitial!: (response: Response) => void;
		const created = entity({ id: 'created', name: 'Created' });
		const existing = entity({ id: 'existing', name: 'Existing' });
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveInitial = resolve; }))
			.mockResolvedValueOnce(makeResponse(created))
			.mockResolvedValueOnce(makeResponse([existing, created])) as unknown as typeof fetch;

		const initial = entities.load();
		await entities.createEntity('Character', 'Created');
		resolveInitial(makeResponse([]));
		await initial;

		expect(get(entities).map((item) => item.id)).toEqual(['existing', 'created']);
		expect(get(entitySnapshotReady)).toBe(true);
	});

	it('keeps a created entity usable when its replacement load fails', async () => {
		entitySnapshotReady.set(false);
		entityLoadStatus.set('idle');
		let resolveInitial!: (response: Response) => void;
		const created = entity({ id: 'created', name: 'Created' });
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveInitial = resolve; }))
			.mockResolvedValueOnce(makeResponse(created))
			.mockResolvedValueOnce(makeResponse('offline', false, 503)) as unknown as typeof fetch;

		const initial = entities.load();
		await entities.createEntity('Character', 'Created');
		resolveInitial(makeResponse([]));
		await initial;

		expect(get(entitySnapshotReady)).toBe(true);
		expect(get(entityLoadStatus)).toBe('error');
		expect(get(entities).map((item) => item.id)).toEqual(['created']);
	});

	it('replaces a refresh superseded by another create', async () => {
		entitySnapshotReady.set(false);
		entityLoadStatus.set('idle');
		let resolveInitial!: (response: Response) => void;
		let resolveFirstReplacement!: (response: Response) => void;
		const first = entity({ id: 'first', name: 'First' });
		const second = entity({ id: 'second', name: 'Second', type: 'Scene' });
		const existing = entity({ id: 'existing', name: 'Existing' });
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveInitial = resolve; }))
			.mockResolvedValueOnce(makeResponse(first))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveFirstReplacement = resolve; }))
			.mockResolvedValueOnce(makeResponse([second]))
			.mockResolvedValueOnce(makeResponse([existing, first, second]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const initial = entities.load();
		const firstCreate = entities.createEntity('Character', 'First');
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });
		const secondCreate = entities.createEntities([{ type: 'Scene', name: 'Second' }]);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { interval: 1 });
		resolveFirstReplacement(makeResponse([first]));
		await secondCreate;
		resolveInitial(makeResponse([]));
		await Promise.all([initial, firstCreate]);

		expect(get(entities).map((item) => item.id)).toEqual(['existing', 'first', 'second']);
		expect(get(entityLoadStatus)).toBe('ready');
	});

	it('checks a concurrent create after a rollback and keeps it if that check fails', async () => {
		const seeded = [entity({ id: 'a', name: 'A' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		const created = entity({ id: 'created', name: 'Created' });
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse(created))
			.mockResolvedValueOnce(makeResponse('replacement unavailable', false, 503));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		const rejection = rejected.catch((error: unknown) => error);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const creating = entities.createEntity('Character', 'Created');
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });
		resolveRollback(makeResponse([...seeded, created]));

		await creating;
		expect(await rejection).toBeInstanceOf(Error);
		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(get(entityLoadStatus)).toBe('error');
		expect(get(entities).map((item) => item.name)).toEqual(['A', 'Created']);
	});

	it('serializes data=undefined as undefined in the body', async () => {
		const created = entity({ id: 'x', name: 'Plain' });
		const fetchMock = vi.fn().mockResolvedValue(makeResponse(created));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await entities.createEntity('Note', 'Plain');
		const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
		expect(body.type).toBe('Note');
		expect(body.name).toBe('Plain');
		expect('data' in body && body.data === undefined ? true : body.data === undefined).toBe(true);
	});
});

// =============================================================================
// updateEntity()
// =============================================================================

describe('entities.updateEntity', () => {
	beforeEach(async () => {
		const seed = [entity({ id: 'e1', name: 'Old', type: 'Character', data: { age: 10 } })];
		const fetchMock = vi.fn().mockResolvedValue(makeResponse(seed));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		await entities.load();
	});

	it.each([true, false])('publishes an isolated confirmed title behind queued renames (accepted: %s)', async (accepted) => {
		const initial = get(entities)[0];
		const elsewhere = { ...initial, name: 'Elsewhere' };
		const first = Promise.withResolvers<Response>();
		const second = Promise.withResolvers<Response>();
		const saved = { ...initial, name: 'First' };
		const final = accepted ? { ...initial, name: 'Second' } : saved;
		globalThis.fetch = vi.fn().mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(makeResponse([elsewhere])).mockReturnValueOnce(second.promise)
			.mockResolvedValueOnce(makeResponse([final])).mockResolvedValue(makeResponse([]));
		const seen: (string | undefined)[] = [];
		const unsubscribe = entities.subscribe(() => seen.push(entities.confirmed('e1')?.name));
		try {
			const rename = entities.updateEntity('e1', { name: 'First' });
			const queued = entities.updateEntity('e1', { name: 'Second' });
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce(), { interval: 1 });
			expect(entities.confirmed('e1')).toEqual(initial);
			await entities.load();
			expect(get(entities)[0].name).toBe('Second');
			expect(seen.at(-1)).toBe('Elsewhere');
			const copy = entities.confirmed('e1')!;
			expect(copy).toEqual(elsewhere);
			copy.data.age = 99;
			expect(entities.confirmed('e1')?.data.age).toBe(10);
			first.resolve(makeResponse(saved));
			await rename;
			expect(get(entities)[0].name).toBe('Second');
			expect(entities.confirmed('e1')).toEqual(saved);
			second.resolve(accepted ? makeResponse(final) : makeResponse('refused', false, 503));
			if (accepted) await queued;
			else await expect(queued).rejects.toThrow('refused');
			await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('ready'), { interval: 1 });
			expect(entities.confirmed('e1')).toEqual(final);
			entities.confirmed('e1')!.data.age = 88;
			expect(get(entities)[0].data.age).toBe(10);
			await entities.deleteEntity('e1');
			expect(entities.confirmed('e1')).toBeUndefined();
			expect(seen.at(-1)).toBeUndefined();
		} finally {
			unsubscribe();
		}
	});

	it('waits for a queued field save before leaving, including its response body', async () => {
		const first = Promise.withResolvers<Response>();
		const reading = Promise.withResolvers<void>();
		const body = Promise.withResolvers<Entity>();
		const response = makeResponse(null);
		response.json = () => {
			reading.resolve();
			return body.promise;
		};
		globalThis.fetch = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(response);
		const firstSave = entities.updateEntity('e1', { name: 'First' });
		const secondSave = entities.updateEntity('e1', { name: 'Second' });
		const left = vi.fn();
		const leaving = flushPendingWrites().then(left);
		first.resolve(makeResponse(entity({ id: 'e1', name: 'First' })));
		await reading.promise;
		const leftWhileSaving = left.mock.calls.length;
		body.resolve(entity({ id: 'e1', name: 'Second' }));
		await Promise.all([firstSave, secondSave, leaving]);
		expect(leftWhileSaving).toBe(0);
		expect(left).toHaveBeenCalledOnce();
	});

	it('optimistically updates the name before the server responds', async () => {
		let resolveServer: (v: Response) => void = () => {};
		const serverPromise = new Promise<Response>((resolve) => {
			resolveServer = resolve;
		});
		const fetchMock = vi.fn().mockReturnValue(serverPromise);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const pending = entities.updateEntity('e1', { name: 'New' });

		// Optimistic update should have happened synchronously before fetch resolves
		expect(get(entities)[0].name).toBe('New');

		resolveServer(
			makeResponse(entity({ id: 'e1', name: 'NewServer', type: 'Character', data: { age: 10 } }))
		);
		await pending;

		// After server response, the entry is replaced with the server version
		expect(get(entities)[0].name).toBe('NewServer');
	});

	it('ignores a refresh superseded by a successful update', async () => {
		let resolveRefresh!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRefresh = resolve; }))
			.mockResolvedValueOnce(makeResponse(entity({ id: 'e1', name: 'New' })))
			.mockResolvedValueOnce(makeResponse([entity({ id: 'e1', name: 'New' })])) as unknown as typeof fetch;

		const refresh = entities.load();
		const update = entities.updateEntity('e1', { name: 'New' });
		await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3), { interval: 1 });
		resolveRefresh(makeResponse([entity({ id: 'e1', name: 'Old' })]));
		await Promise.all([refresh, update]);

		expect(get(entities)[0].name).toBe('New');
	});

	it('checks the rollback once after a pending background snapshot', async () => {
		const seeded = [entity({ id: 'a', name: 'A' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveBackground!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveBackground = resolve; }))
			.mockResolvedValueOnce(makeResponse('rejected', false, 400))
			.mockResolvedValueOnce(makeResponse(seeded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const background = entities.load();
		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		const rejection = rejected.catch((error: unknown) => error);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });
		resolveBackground(makeResponse(seeded));

		await background;
		expect(await rejection).toBeInstanceOf(Error);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(get(entities)[0].name).toBe('A');
	});

	it('preserves a mutation refresh before applying a successful update', async () => {
		const seeded = [entity({ id: 'a', name: 'A' }), entity({ id: 'b', name: 'B old' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveMutationRefresh!: (response: Response) => void;
		const updatedA = entity({ id: 'a', name: 'A saved' });
		const updatedB = entity({ id: 'b', name: 'B reordered' });
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveMutationRefresh = resolve; }))
			.mockResolvedValueOnce(makeResponse(updatedA))
			.mockResolvedValueOnce(makeResponse('replacement unavailable', false, 503));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const refresh = entities.refreshAfterMutation();
		const update = entities.updateEntity('a', { name: 'A saved' });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });
		resolveMutationRefresh(makeResponse([seeded[0], updatedB]));
		expect(fetchMock.mock.calls[2][0]).toBe('/api/entities');
		await Promise.all([refresh, update]);

		expect(get(entities).map((item) => item.name)).toEqual(['A saved', 'B reordered']);
	});

	it('settles a mutation refresh queued behind an active rollback', async () => {
		const seeded = [entity({ id: 'a', name: 'A' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse(seeded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		const rejection = rejected.catch((error: unknown) => error);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const refresh = entities.refreshAfterMutation();
		resolveRollback(makeResponse(seeded));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });

		await refresh;
		expect(await rejection).toBeInstanceOf(Error);
		expect(get(entities)[0].name).toBe('A');
	});

	it('runs a queued mutation refresh after a failed rollback', async () => {
		const seeded = [entity({ id: 'a', name: 'A' })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse(seeded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		const rejection = rejected.catch((error: unknown) => error);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const refresh = entities.refreshAfterMutation();
		resolveRollback(makeResponse('rollback unavailable', false, 503));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { interval: 1 });

		await refresh;
		expect(await rejection).toBeInstanceOf(Error);
		expect(get(entities)[0].name).toBe('A');
	});

	it('replaces a rollback load superseded by another successful update', async () => {
		const seeded = [
			entity({ id: 'a', name: 'A' }),
			entity({ id: 'b', name: 'B' })
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		const updatedB = entity({ id: 'b', name: 'B saved' });
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse(updatedB))
			.mockResolvedValueOnce(makeResponse([seeded[0], updatedB]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const saved = entities.updateEntity('b', { name: 'B saved' });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { interval: 1 });
		resolveRollback(makeResponse(seeded));
		await saved;
		await expect(rejected).rejects.toThrow(/rejected/);

		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(get(entities).map((item) => item.name)).toEqual(['A', 'B saved']);
		expect(get(entityLoadStatus)).toBe('ready');
	});

	it('replaces a recovery refresh superseded by a later update', async () => {
		const seeded = [
			entity({ id: 'a', name: 'A' }),
			entity({ id: 'b', name: 'B' }),
			entity({ id: 'c', name: 'C' })
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		let resolveRecovery!: (response: Response) => void;
		const savedB = entity({ id: 'b', name: 'B saved' });
		const savedC = entity({ id: 'c', name: 'C saved' });
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('A rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse(savedB))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRecovery = resolve; }))
			.mockResolvedValueOnce(makeResponse(savedC))
			.mockResolvedValueOnce(makeResponse('replacement unavailable', false, 503));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejected = entities.updateEntity('a', { name: 'A rejected' });
		const rejection = rejected.catch((error: unknown) => error);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const saved = entities.updateEntity('b', { name: 'B saved' });
		resolveRollback(makeResponse('rollback unavailable', false, 503));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { interval: 1 });
		const externalRefresh = entities.load({ fresh: true });
		expect(fetchMock).toHaveBeenCalledTimes(4);
		const later = entities.updateEntity('c', { name: 'C saved' });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6), { interval: 1 });
		resolveRecovery(makeResponse([seeded[0], savedB, seeded[2]]));
		expect(fetchMock.mock.calls[5][0]).toBe('/api/entities');

		await Promise.all([saved, later, externalRefresh]);
		expect(await rejection).toBeInstanceOf(Error);
		expect(get(entities).map((item) => item.name)).toEqual(['A', 'B saved', 'C saved']);
	});

	it('rechecks a rollback once after an overlapping failure', async () => {
		const seeded = [
			entity({ id: 'a', name: 'A' }),
			entity({ id: 'b', name: 'B' })
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seeded)) as unknown as typeof fetch;
		await entities.load();
		let resolveRollback!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(makeResponse('A rejected', false, 400))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRollback = resolve; }))
			.mockResolvedValueOnce(makeResponse('B rejected', false, 400))
			.mockResolvedValueOnce(makeResponse(seeded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const rejectedA = entities.updateEntity('a', { name: 'A rejected' });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { interval: 1 });
		const rejectedB = expect(entities.updateEntity('b', { name: 'B rejected' })).rejects.toThrow(/B rejected/);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { interval: 1 });
		resolveRollback(makeResponse(seeded));

		await expect(rejectedA).rejects.toThrow(/A rejected/);
		await rejectedB;
		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(get(entities).map((item) => item.name)).toEqual(['A', 'B']);
	});

	it.each([0, 2])('keeps the biography from a later rename in the next age save (reply timestamp %i)', async (updatedAt) => {
		const first = entity({ id: 'e1', name: 'Old', data: { biography: 'First' } });
		const renamed = { ...first, name: 'New', data: { biography: 'Second' }, updatedAt };
		const read = Promise.withResolvers<Response>();
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(makeResponse([first])).mockReturnValueOnce(read.promise)
			.mockReturnValueOnce(reply.promise).mockResolvedValueOnce(Response.json([renamed]))
			.mockImplementationOnce((_url: string, init: RequestInit) =>
				Promise.resolve(makeResponse({ ...renamed, ...JSON.parse(String(init.body)) })));
		globalThis.fetch = send;
		await entities.load();
		const refreshing = entities.load();
		// Another tab edits the biography between the list read and our rename.
		const saving = entities.updateEntity('e1', { name: 'New' });
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3), { interval: 1 });
		read.resolve(Response.json([first]));
		await refreshing;
		reply.resolve(makeResponse(renamed));
		await saving;
		const visible = get(entities)[0];
		await entities.updateEntity('e1', { data: { ...visible.data, age: 12 } });
		expect(JSON.parse(send.mock.calls[4][1].body)).toEqual({ data: { biography: 'Second', age: 12 } });
		expect(visible).toEqual(renamed);
	});

	it('does not rewind a newer rename when a read taken before commit arrives last', async () => {
		const old = get(entities)[0];
		const renamed = { ...old, name: 'New', data: { biography: 'Second' }, updatedAt: 2 };
		const read = Promise.withResolvers<Response>();
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValueOnce(reply.promise).mockReturnValueOnce(read.promise);
		globalThis.fetch = send;
		const saving = entities.updateEntity('e1', { name: 'New' });
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 1 });
		const refreshing = entities.load();
		reply.resolve(Response.json(renamed));
		await saving;
		read.resolve(Response.json([old]));
		await refreshing;
		expect(get(entities)).toEqual([renamed]);
	});

	it.each([true, false])('clearing the last color preserves refreshed opacity (rename saved: %s)', async (saved) => {
		const old = entity({ id: 'e1', name: 'Old', data: { style: { color: '#bad' } } });
		const renamed = { ...old, name: 'New' };
		const fresh = { ...(saved ? renamed : old), data: { style: { color: '#bad', opacity: 0.8 } } };
		const reply = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(makeResponse([old])).mockReturnValueOnce(reply.promise)
			.mockResolvedValueOnce(makeResponse([fresh]))
			.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(
				makeResponse({ ...fresh, ...JSON.parse(String(init.body)) })
			));
		globalThis.fetch = send;
		await entities.load();
		const rename = entities.updateEntity('e1', { name: 'New' }).catch((error) => error);
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 });
		const clear = entities.updateEntity('e1', { data: {} });
		await entities.load();
		const visible = get(entities)[0].data;
		reply.resolve(saved ? makeResponse(renamed) : makeResponse('no', false, 503));
		await Promise.all([rename, clear]);
		expect(JSON.parse(send.mock.calls[3][1].body)).toEqual({ data: { style: { opacity: 0.8 } } });
		expect(visible).toEqual({ style: { opacity: 0.8 } });
	});

	it('rebases a queued age edit without a refused role or superseded biography and style', async () => {
		const initial = entity({ id: 'e1', name: 'Old', data: { biography: 'before', style: { color: 'red' } } });
		const refreshed = { ...initial, data: { biography: 'after' } };
		const first = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(makeResponse([initial])).mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(makeResponse([refreshed]))
			.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(
				makeResponse({ ...refreshed, ...JSON.parse(String(init.body)) })
			));
		globalThis.fetch = send;
		await entities.load();
		const role = entities.updateEntity('e1', { data: { ...initial.data, role: 'Lead' } }, 'entity:e1:data:role');
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 });
		await entities.load();
		const visible = get(entities)[0].data;
		const age = entities.updateEntity('e1', { data: { ...visible, age: 12 } }, 'entity:e1:data:age');
		first.resolve(makeResponse('refused', false, 503));
		await expect(role).rejects.toThrow('refused');
		await age;
		expect(JSON.parse(send.mock.calls[3][1].body)).toEqual({ data: { biography: 'after', age: 12 } });
		expect(visible).toEqual({ biography: 'after', role: 'Lead' });
		expect(get(entities)[0].data).toEqual({ biography: 'after', age: 12 });
		expect(get(failedWrites).map((error) => error.retryKey)).toEqual(['entity:e1:data:role']);
	});

	it('clears the character form failure after retry and a queued successful change', async () => {
		const key = 'entity:e1:character-form';
		const initial = get(entities)[0];
		const saved = { ...initial, data: { role: 'Lead' } };
		const latest = { ...initial, data: { role: 'Lead', age: 12 } };
		globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse('refused', false, 503))
			.mockResolvedValueOnce(makeResponse([initial])).mockResolvedValueOnce(makeResponse(saved))
			.mockResolvedValueOnce(makeResponse(latest));
		await expect(entities.updateEntity('e1', { data: saved.data }, key)).rejects.toThrow('refused');
		expect(get(failedWrites).map((error) => error.retryKey)).toEqual([key]);
		const retry = entities.updateEntity('e1', { data: saved.data }, key);
		const queued = entities.updateEntity('e1', { data: latest.data }, key);
		await Promise.all([retry, queued]);
		await expect(flushPendingWrites()).resolves.toBeUndefined();
		expect(get(failedWrites)).toEqual([]);
		expect(get(entities)).toEqual([latest]);
	});

	it('keeps an unsettled field in the next full data save across a background refresh', async () => {
		const first = Promise.withResolvers<Response>();
		const refreshed = entity({ id: 'e1', name: 'Renamed', data: { age: 10 } });
		const send = vi.fn().mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(makeResponse([refreshed, entity({ id: 'e2', name: 'Other' })]))
			.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(
				makeResponse({ ...refreshed, ...JSON.parse(String(init.body)) })
			));
		globalThis.fetch = send;
		const saving = entities.updateEntity('e1', { data: { age: 11 } }, 'entity:e1:data:age');
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 1 });
		await entities.load();
		const rows = get(entities);
		const next = entities.updateEntity('e1', { data: { ...rows[0].data, role: 'Lead' } }, 'entity:e1:data:role');
		first.resolve(makeResponse({ ...refreshed, data: { age: 11 } }));
		await Promise.all([saving, next]);
		expect(rows.map((row) => row.name)).toEqual(['Renamed', 'Other']);
		expect(JSON.parse(send.mock.calls[2][1].body)).toEqual({ data: { age: 11, role: 'Lead' } });
		expect(get(entities)[0].data).toEqual({ age: 11, role: 'Lead' });
	});

	it('applies optimistic data as object in the store (jsonb shape post-T8a)', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			makeResponse(entity({ id: 'e1', name: 'Old', type: 'Character', data: { age: 99 } }))
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const p = entities.updateEntity('e1', { data: { age: 99 } });
		// data is jsonb (object), not a JSON-stringified string
		expect(get(entities)[0].data).toEqual({ age: 99 });
		await p;
	});

	it('PATCHes the right URL with the patch payload', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			makeResponse(entity({ id: 'e1', name: 'X', type: 'Character' }))
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await entities.updateEntity('e1', { name: 'X' });

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/entities/e1',
			expect.objectContaining({ method: 'PATCH' })
		);
		const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
		expect(body).toEqual({ name: 'X' });
	});

	it('reloads from server and throws when PATCH fails', async () => {
		const reloaded = [entity({ id: 'e1', name: 'Reverted', type: 'Character' })];
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(makeResponse('forbidden', false, 403))
			.mockResolvedValueOnce(makeResponse(reloaded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await expect(entities.updateEntity('e1', { name: 'Will Fail' })).rejects.toThrow(/forbidden/);

		// Second call must be the reload
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[1][0]).toBe('/api/entities');
		expect(get(entities)[0].name).toBe('Reverted');
	});

	it('leaves other entities untouched', async () => {
		const seed = [
			entity({ id: 'e1', name: 'One', type: 'Character' }),
			entity({ id: 'e2', name: 'Two', type: 'Character' })
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await entities.load();

		globalThis.fetch = vi.fn().mockResolvedValue(
			makeResponse(entity({ id: 'e1', name: 'OneX', type: 'Character' }))
		) as unknown as typeof fetch;
		await entities.updateEntity('e1', { name: 'OneX' });

		const all = get(entities);
		expect(all.find((e) => e.id === 'e2')!.name).toBe('Two');
	});

	// Codex P2 (PR #59 follow-up): per-entity PATCH serialization. Two full-`data`
	// edits to one entity (e.g. a style save then an adjacent is_asset toggle)
	// must not race on the wire — the second PATCH is chained behind the first so
	// requests reach the API in call order and the DB can't keep the older `data`.
	const tick = () => new Promise((r) => setTimeout(r, 0));

	it('does not send the second data PATCH until the first resolves (in-order)', async () => {
		const bodies: unknown[] = [];
		let resolveFirst!: () => void;
		const firstServer = entity({ id: 'e1', name: 'Old', type: 'Character', data: { style: { color: '#aaa' } } });
		const secondServer = entity({ id: 'e1', name: 'Old', type: 'Character', data: { style: { color: '#aaa' }, is_asset: false } });
		globalThis.fetch = vi.fn((url: string, opts: { body: string }) => {
			if (url.startsWith('/api/entities/')) {
				bodies.push(JSON.parse(opts.body));
				if (bodies.length === 1) {
					return new Promise<Response>((res) => { resolveFirst = () => res(makeResponse(firstServer)); });
				}
				return Promise.resolve(makeResponse(secondServer));
			}
			return Promise.resolve(makeResponse([])); // any load()
		}) as unknown as typeof fetch;

		const first = entities.updateEntity('e1', { data: { style: { color: '#aaa' } } });
		const second = entities.updateEntity('e1', { data: { style: { color: '#aaa' }, is_asset: false } });

		await tick();
		expect(bodies).toHaveLength(1); // second PATCH queued, not yet sent

		resolveFirst();
		await first;
		await second;

		expect(bodies).toHaveLength(2); // second sent only after the first finished
		expect(get(entities)[0].data).toEqual({ style: { color: '#aaa' }, is_asset: false });
	});

	it('a failed earlier PATCH does not block or reload-revert a newer queued edit', async () => {
		const bodies: unknown[] = [];
		let rejectFirst!: () => void;
		const secondServer = entity({ id: 'e1', name: 'Old', type: 'Character', data: { is_asset: false } });
		globalThis.fetch = vi.fn((url: string, opts: { body: string }) => {
			if (url.startsWith('/api/entities/')) {
				bodies.push(JSON.parse(opts.body));
				if (bodies.length === 1) {
					return new Promise<Response>((_res, rej) => { rejectFirst = () => rej(new Error('boom')); });
				}
				return Promise.resolve(makeResponse(secondServer));
			}
			return Promise.resolve(makeResponse([])); // a load() reload, if any
		}) as unknown as typeof fetch;

		const first = entities.updateEntity('e1', { data: { style: { color: '#aaa' } } });
		const second = entities.updateEntity('e1', { data: { is_asset: false } });

		await tick();
		rejectFirst();
		await expect(first).rejects.toThrow();
		await second;

		// The newer edit ran after the failed one drained; its value stands and
		// the failed earlier PATCH did not reload-revert it. Only the 2 PATCHes
		// were issued — no /api/entities reload.
		expect(bodies).toHaveLength(2);
		expect(get(entities)[0].data).toEqual({ is_asset: false });
	});

	it('refreshes intervals for a structural PATCH even when a later edit supersedes it', async () => {
		// Codex P2: an Act reorder followed by a quick rename before the reorder
		// PATCH responds. The reorder recomputed interval bounds server-side, so
		// intervalsStore.load() must still run even though the rename supersedes
		// the row locally — otherwise the timeline stays stale until a reload.
		const seed = [entity({ id: 'a1', name: 'Act', type: 'Act', data: {} })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await entities.load();

		const intervalsLoad = vi.spyOn(intervalsStore, 'load').mockResolvedValue(undefined);
		const reorderServer = entity({ id: 'a1', name: 'Act', type: 'Act', position: 2, data: {} });
		const renameServer = entity({ id: 'a1', name: 'Renamed', type: 'Act', position: 2, data: {} });
		let resolveReorder!: () => void;
		const responses: Array<Promise<Response>> = [
			new Promise<Response>((res) => { resolveReorder = () => res(makeResponse(reorderServer)); }),
			Promise.resolve(makeResponse(renameServer))
		];
		let i = 0;
		globalThis.fetch = vi.fn((url: string) =>
			url === '/api/entities/a1' ? responses[i++] : Promise.resolve(makeResponse([]))
		) as unknown as typeof fetch;

		// Both calls stamp their seq synchronously, so rename (issued second) is
		// already the "latest" before anything resolves — the reorder is
		// superseded. rename's PATCH is chained behind reorder's, so resolve
		// reorder first, then await both.
		const reorder = entities.updateEntity('a1', { position: 2 });
		const rename = entities.updateEntity('a1', { name: 'Renamed' });
		resolveReorder();
		await reorder; // superseded, but structural → still refreshes intervals
		await rename;

		// The superseded reorder still triggered an interval refresh.
		expect(intervalsLoad).toHaveBeenCalled();
		intervalsLoad.mockRestore();
	});

	it('refreshes a moved act while an unrelated rename has not answered', async () => {
		const act = entity({ id: 'act', name: 'Act', type: 'Act' });
		const person = entity({ id: 'other', name: 'Jo' });
		const pending = Promise.withResolvers<Response>();
		const related: string[] = [];
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url === '/api/entities/other') return pending.promise;
			if (url === '/api/entities/act') return makeResponse({ ...act, position: 2 });
			if (url === '/api/entities') return makeResponse([act, person]);
			related.push(url);
			return makeResponse([]);
		};
		await entities.load();
		const rename = entities.updateEntity('other', { name: 'Kim' });
		await entities.load();
		const move = entities.updateEntity('act', { position: 2 });
		try {
			await vi.waitFor(() => expect(related).toContain('/api/intervals'), { interval: 1 });
			await move;
		} finally {
			pending.resolve(makeResponse({ ...person, name: 'Kim' }));
			await Promise.all([rename, move, entities.load()]);
		}
	});

	it('starts snapshot recovery before a superseded structural refresh can fail', async () => {
		const seed = [entity({ id: 'a1', name: 'Act', type: 'Act', data: {} })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await entities.load();

		let resolveActive!: (response: Response) => void;
		let resolveRecovery!: (response: Response) => void;
		let entityLoads = 0;
		let patches = 0;
		const order: string[] = [];
		const reorderServer = entity({ id: 'a1', name: 'Act', type: 'Act', position: 2, data: {} });
		const renameServer = entity({ id: 'a1', name: 'Renamed', type: 'Act', position: 2, data: {} });
		globalThis.fetch = vi.fn((url: string) => {
			if (url === '/api/entities') {
				entityLoads++;
				if (entityLoads === 1) return new Promise<Response>((resolve) => { resolveActive = resolve; });
				if (entityLoads === 2) {
					order.push('snapshot recovery');
					return new Promise<Response>((resolve) => { resolveRecovery = resolve; });
				}
				return Promise.resolve(makeResponse([renameServer]));
			}
			return Promise.resolve(makeResponse(patches++ === 0 ? reorderServer : renameServer));
		}) as unknown as typeof fetch;
		const intervalsLoad = vi.spyOn(intervalsStore, 'load')
			.mockImplementationOnce(async () => {
				order.push('interval refresh failed');
				throw new Error('interval refresh failed');
			})
			.mockResolvedValue(undefined);
		const relationshipsLoad = vi.spyOn(relationships, 'load').mockResolvedValue(undefined);

		const active = entities.refreshAfterMutation();
		const reorder = entities.updateEntity('a1', { position: 2 });
		const rename = entities.updateEntity('a1', { name: 'Renamed' });
		await vi.waitFor(() => expect(patches).toBe(2), { interval: 1 });
		resolveActive(makeResponse('recovery unavailable', false, 503));

		await expect(active).rejects.toThrow();
		await vi.waitFor(() => expect(order).toHaveLength(2), { interval: 1 });
		resolveRecovery(makeResponse([renameServer]));
		await expect(reorder).resolves.toEqual(reorderServer);
		await rename;
		expect(order).toEqual(['snapshot recovery', 'interval refresh failed']);
		expect(get(entities)).toEqual([renameServer]);
		expect(get(entityLoadStatus)).toBe('error');
		await expect(flushPendingWrites()).resolves.toBeUndefined();

		intervalsLoad.mockRestore();
		relationshipsLoad.mockRestore();
	});

	it('keeps a saved scene move when the relationship refresh fails', async () => {
		const scene = entity({ id: 's1', name: 'Scene', type: 'Scene', parentId: 'a1' });
		const moved = { ...scene, parentId: 'a2' };
		globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse([scene]))
			.mockResolvedValueOnce(makeResponse(moved))
			.mockResolvedValueOnce(makeResponse([]))
			.mockResolvedValueOnce(makeResponse('unavailable', false, 503));
		await entities.load();
		await expect(entities.updateEntity('s1', { parentId: 'a2' })).resolves.toEqual(moved);
		expect(get(entities)).toEqual([moved]);
		expect(get(entitySnapshotReady)).toBe(true);
		expect(get(entityLoadStatus)).toBe('error');
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	});

	it('refreshes relationships after a structural Scene PATCH (so click-to-jump reads fresh positions)', async () => {
		// Codex P2: a scene reorder recomputes scene-anchored caused_by
		// start/end positions server-side. The graph click-to-jump reads
		// $relationships, so the relationships store must reload alongside
		// intervals — otherwise a scoped edge jumps to the stale scene fraction.
		const seed = [entity({ id: 's1', name: 'Scene', type: 'Scene', parentId: 'a1', data: {} })];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await entities.load();

		const intervalsLoad = vi.spyOn(intervalsStore, 'load').mockResolvedValue(undefined);
		const relsLoad = vi.spyOn(relationships, 'load').mockResolvedValue(undefined);
		const server = entity({ id: 's1', name: 'Scene', type: 'Scene', parentId: 'a1', position: 0, data: {} });
		globalThis.fetch = vi.fn((url: string) =>
			url === '/api/entities/s1'
				? Promise.resolve(makeResponse(server))
				: Promise.resolve(makeResponse([]))
		) as unknown as typeof fetch;

		await entities.updateEntity('s1', { position: 0 });

		expect(intervalsLoad).toHaveBeenCalled();
		expect(relsLoad).toHaveBeenCalled();
		intervalsLoad.mockRestore();
		relsLoad.mockRestore();
	});
});

// =============================================================================
// deleteEntity()
// =============================================================================

describe('entities.deleteEntity', () => {
	beforeEach(async () => {
		const seed = [
			entity({ id: 'd1', name: 'A', type: 'Character' }),
			entity({ id: 'd2', name: 'B', type: 'Character' })
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await entities.load();
	});

	it('optimistically removes the entity before the server responds', async () => {
		let resolveServer: (v: Response) => void = () => {};
		const serverPromise = new Promise<Response>((resolve) => {
			resolveServer = resolve;
		});
		globalThis.fetch = vi.fn().mockReturnValueOnce(serverPromise).mockResolvedValue(makeResponse([])) as unknown as typeof fetch;

		const pending = entities.deleteEntity('d1');
		expect(get(entities).map((e) => e.id)).toEqual(['d2']);

		resolveServer(makeResponse({}, true, 204));
		await pending;
		expect(get(entities).map((e) => e.id)).toEqual(['d2']);
	});

	it('uses the correct URL and method', async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse({}, true, 204)).mockResolvedValue(makeResponse([]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await entities.deleteEntity('d1');

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/entities/d1',
			expect.objectContaining({ method: 'DELETE' })
		);
	});

	it('warns about a failed refresh after a saved deletion and retries only reads', async () => {
		const send = vi.fn().mockResolvedValueOnce(makeResponse({}, true, 204))
			.mockRejectedValueOnce(new TypeError('offline'))
			.mockResolvedValue(makeResponse([]));
		globalThis.fetch = send;
		await expect(entities.deleteEntity('d1')).resolves.toBeUndefined();
		expect(get(entities).map((row) => row.id)).toEqual(['d2']);
		expect(get(entitySnapshotReady)).toBe(true);
		expect(get(entityLoadStatus)).toBe('error');
		await expect(flushPendingWrites()).resolves.toBeUndefined();
		await entities.load();
		expect(send.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
		expect(send.mock.calls.filter(([url]) => url === '/api/intervals')).toHaveLength(2);
		expect(get(entityLoadStatus)).toBe('ready');
	});

	it('restores a refused second delete while Retry is still refreshing related rows', async () => {
		const remaining = entity({ id: 'd2', name: 'B' });
		const related = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(makeResponse({}, true, 204))
			.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(makeResponse([]))
			.mockResolvedValueOnce(makeResponse([remaining])).mockReturnValueOnce(related.promise)
			.mockResolvedValueOnce(makeResponse([])).mockResolvedValueOnce(makeResponse('refused', false, 400))
			.mockResolvedValueOnce(makeResponse([remaining]));
		globalThis.fetch = send;
		await entities.deleteEntity('d1');
		const retry = entities.load();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(6), { interval: 1 });
		const removal = entities.deleteEntity('d2').catch((error) => error);
		await vi.waitFor(() => expect(get(failedWrites)).toHaveLength(1), { interval: 1 });
		related.resolve(makeResponse([]));
		await retry;
		expect(await removal).toEqual(new Error('refused'));
		expect(get(entities)).toEqual([remaining]);
	});

	it('restores an offline deletion without rolling back another edit when the reload fails', async () => {
		const deletion = Promise.withResolvers<Response>();
		const renamed = entity({ id: 'd2', name: 'Renamed' });
		globalThis.fetch = vi.fn().mockReturnValueOnce(deletion.promise)
			.mockResolvedValueOnce(makeResponse(renamed))
			.mockRejectedValueOnce(new TypeError('refresh offline'));
		const pending = entities.deleteEntity('d1');
		await entities.updateEntity('d2', { name: 'Renamed' });
		deletion.reject(new TypeError('delete offline'));
		const failure = await pending.catch((error: Error) => error);
		expect(get(entities)).toEqual([entity({ id: 'd1', name: 'A' }), renamed]);
		expect(failure).toEqual(new TypeError('delete offline'));
	});

	it('removes an entity restored by an overlapping refresh', async () => {
		let resolveRefresh!: (response: Response) => void;
		let resolveDelete!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRefresh = resolve; }))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveDelete = resolve; }))
			.mockResolvedValueOnce(makeResponse([entity({ id: 'd2', name: 'B' })]))
			.mockResolvedValue(makeResponse([])) as unknown as typeof fetch;

		const refresh = entities.load();
		const deletion = entities.deleteEntity('d1');
		resolveRefresh(makeResponse([
			entity({ id: 'd1', name: 'A' }),
			entity({ id: 'd2', name: 'B' })
		]));
		await refresh;
		resolveDelete(makeResponse({}, true, 204));
		await deletion;

		expect(get(entities).map((item) => item.id)).toEqual(['d2']);
	});

	it('reloads on failure and throws', async () => {
		const reloaded = [
			entity({ id: 'd1', name: 'A', type: 'Character' }),
			entity({ id: 'd2', name: 'B', type: 'Character' })
		];
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(makeResponse('nope', false, 500))
			.mockResolvedValueOnce(makeResponse(reloaded));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await expect(entities.deleteEntity('d1')).rejects.toThrow(/nope/);
		expect(get(entities)).toHaveLength(2);
	});
});
