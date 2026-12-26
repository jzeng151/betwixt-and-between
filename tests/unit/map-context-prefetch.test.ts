// Cinematic Spotlight (Slice 8) #505 — staged-prefetch store surface.
//
// Pins the prefetch/applyPrefetched methods the "Option 1" atomic cycle commit
// added to the four map-scoped stores (anchors, events, layer-prefs, placements),
// mirroring the regions store the world-map-store-ordering test already covers.
//
// The load-bearing safety property: applyPrefetched(B) must make an in-flight
// load(A) a no-op when it resolves later, so a cycle commit can't be clobbered by
// a slow earlier load (the anti-clobber invariant). Each store enforces this via
// its own stale guard (lastLoadedMapId and/or a monotonic load token); these tests
// exercise that guard through the new apply path.
//
// Style mirrors world-map-store-ordering.test.ts (globalThis.fetch mock + the
// shared singleton stores).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import { mapAnchorsStore, type MapAnchor } from '../../src/lib/features/map/map-anchors-store.js';
import { mapEventsStore, type MapEvent } from '../../src/lib/features/map/map-events-store.js';
import { layerPrefs } from '../../src/lib/features/map/layer-prefs-store.js';
import { mapPlacements } from '../../src/lib/stores/map-placements.js';
import type { MapPlacement } from '../../src/lib/types/map-placement.js';

function resp(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
	} as unknown as Response;
}
// A deferred fetch whose resolution the test controls, to open an in-flight window.
function deferredFetch(): { resolve: (r: Response) => void } {
	let resolve!: (r: Response) => void;
	globalThis.fetch = vi
		.fn()
		.mockReturnValue(new Promise<Response>((res) => (resolve = res))) as unknown as typeof fetch;
	return { resolve };
}

const anchor = (id: string, mapId: string): MapAnchor =>
	({
		id,
		worldMapId: mapId,
		tPosition: 0,
		stateJsonb: { regions: [] },
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	}) as unknown as MapAnchor;
const event = (id: string, mapId: string): MapEvent =>
	({ id, worldMapId: mapId, tPosition: 0, createdAt: '2026-01-01T00:00:00.000Z' }) as unknown as MapEvent;
const placement = (id: string): MapPlacement => ({ id }) as unknown as MapPlacement;

beforeEach(() => {
	mapAnchorsStore.reset();
	mapEventsStore.reset();
	layerPrefs.reset();
	mapPlacements.reset();
	globalThis.fetch = vi.fn().mockResolvedValue(resp([])) as unknown as typeof fetch;
});

describe('mapAnchorsStore prefetch / applyPrefetched', () => {
	it('prefetch pages rows WITHOUT touching the store', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(resp({ rows: [anchor('a1', 'A')], next_cursor: null })) as unknown as typeof fetch;
		const before = get(mapAnchorsStore);
		const rows = await mapAnchorsStore.prefetch('A');
		expect(rows.map((r) => r.id)).toEqual(['a1']);
		expect(get(mapAnchorsStore)).toBe(before); // untouched — that's the point of prefetch
	});

	it('invalidation restarts reconciliation and rejects the older checkpoint response', async () => {
		mapAnchorsStore.applyPrefetched('A', [anchor('old', 'A'), anchor('also-deleted', 'A')]);
		const d = deferredFetch();
		const loading = mapAnchorsStore.load('A');
		// A preceding authored write also removed another checkpoint. The new
		// event response names only its own invalidation; a fresh GET reconciles both.
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(resp({ rows: [], next_cursor: null }));
		mapAnchorsStore.dropLocal('A', ['old']);
		await vi.waitFor(() => expect(get(mapAnchorsStore)).toEqual([]));
		d.resolve(resp({ rows: [anchor('old', 'A'), anchor('also-deleted', 'A')], next_cursor: null }));
		await loading;
		expect(get(mapAnchorsStore)).toEqual([]);
	});

	it('applyPrefetched(B) supersedes an in-flight load(A) (anti-clobber)', async () => {
		const d = deferredFetch();
		const loadA = mapAnchorsStore.load('A'); // in flight, store still empty
		mapAnchorsStore.applyPrefetched('B', [anchor('b1', 'B')]); // cycle commit
		expect(get(mapAnchorsStore).map((r) => r.id)).toEqual(['b1']);
		d.resolve(resp({ rows: [anchor('a1', 'A')], next_cursor: null })); // stale A response
		await loadA;
		expect(get(mapAnchorsStore).map((r) => r.id)).toEqual(['b1']); // not clobbered
	});
});

describe('mapEventsStore prefetch / applyPrefetched', () => {

	it.each(['paint_cells', 'paint_stroke'] as const)('refused %s rolls back without blocking story changes', async (kind) => {
		failedWrites.set([]);
		mapEventsStore.applyPrefetched('A', []);
		const delayed = deferredFetch();
		const saving = mapEventsStore.create('A', { tPosition: 1, kind, payloadJsonb: {} });
		await vi.waitFor(() => expect(get(mapEventsStore)).toHaveLength(1));
		let left = false;
		const leaving = flushPendingWrites().then(() => { left = true; }, () => {});
		await Promise.resolve();
		expect(left).toBe(false);
		delayed.resolve(resp({ message: 'A snapshot exists here. Paint at another time.' }, false, 409));
		await expect(saving).rejects.toThrow(/snapshot/);
		await leaving;
		expect(get(mapEventsStore)).toEqual([]);
		expect(get(failedWrites)).toEqual([]);
		expect(left).toBe(true);
	});

	it('still blocks leaving for an uncertain paint write until the same request succeeds', async () => {
		failedWrites.set([]);
		const paint = { tPosition: 1, kind: 'paint_cells' as const, payloadJsonb: {} };
		globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error('Offline'))
			.mockResolvedValueOnce(resp(event('paint', 'A')));
		await expect(mapEventsStore.create('A', paint)).rejects.toThrow('Offline');
		await expect(flushPendingWrites()).rejects.toThrow();
		await mapEventsStore.create('A', paint);
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	});

	it('does not re-post an undone stroke at its old time on a same-map act reload', async () => {
		const row = { ...event('paint', 'A'), tPosition: 1.25, kind: 'paint_cells', payloadJsonb: {} };
		mapEventsStore.applyPrefetched('A', [row]);
		const posted: number[] = [];
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/undo')) return resp([row]);
			if (init?.method === 'POST') {
				posted.push(JSON.parse(String(init.body)).tPosition);
				return resp(row);
			}
			return resp({ rows: [], next_cursor: null });
		}) as typeof fetch;
		await mapEventsStore.undo('A');
		await mapEventsStore.load('A');
		expect(get(mapEventsStore.redoStack)).toHaveLength(1);
		await mapEventsStore.load('A', { actsChanged: true });
		await mapEventsStore.redo('A');
		expect(posted).toEqual([]);
	});

	it('never restores a failed redo to a different map', async () => {
		const row = { ...event('paint', 'A'), kind: 'paint_stroke', payloadJsonb: {} };
		mapEventsStore.applyPrefetched('A', [row]);
		globalThis.fetch = vi.fn(async (url) => String(url).endsWith('/undo')
			? resp([row]) : resp({ rows: [], next_cursor: null })) as typeof fetch;
		await mapEventsStore.undo('A');
		const delayed = deferredFetch();
		const pending = mapEventsStore.redo('A');
		await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce());
		mapEventsStore.applyPrefetched('B', []);
		delayed.resolve(resp('unavailable', false, 500));
		await expect(pending).rejects.toThrow('unavailable');
		expect(get(mapEventsStore.redoStack)).toEqual([]);
		expect(await mapEventsStore.redo('B')).toBeNull();
		expect(globalThis.fetch).toHaveBeenCalledOnce();
	});

	it('Check again restores the missing Undo ahead of an older Redo after both replies fail', async () => {
		failedWrites.set([]);
		const strokes = ['A', 'B', 'C'].map(id => ({ ...event(id, 'map'), commandId: id,
			kind: 'paint_cells' as const, payloadJsonb: { cells: [{ x: id.charCodeAt(0), y: 0 }] } }));
		mapEventsStore.applyPrefetched('map', strokes);
		let online = false;
		const painted: unknown[] = [];
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/anchors')) return resp({ rows: [] });
			if (init?.method !== 'POST') return online ? resp({ rows: [strokes[0]] }) : resp('offline', false, 503);
			const input = JSON.parse(String(init.body));
			if (String(url).endsWith('/undo')) {
				if (input.commandId === 'C') return resp([strokes[2]]);
				throw new Error('lost receipt');
			}
			painted.push(input.payloadJsonb);
			return resp({ ...event(input.draftId, 'map'), ...input });
		}) as typeof fetch;
		await mapEventsStore.undo('map');
		await expect(mapEventsStore.undo('map')).rejects.toThrow();
		await expect(mapEventsStore.recheck()).rejects.toThrow();
		online = true;
		await mapEventsStore.recheck();
		await mapEventsStore.redo('map');
		expect(painted).toEqual([strokes[1].payloadJsonb]);
		await mapEventsStore.redo('map');
		expect(painted).toEqual([strokes[1].payloadJsonb, strokes[2].payloadJsonb]);
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	});

	it('reloads a lost single paint before choosing the next Undo target', async () => {
		failedWrites.set([]);
		const a = event('A', 'map');
		const b = { ...event('B', 'map'), createdAt: '2026-01-02T00:00:00.000Z', commandId: 'B' };
		mapEventsStore.applyPrefetched('map', [a]);
		const targets: string[] = [];
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/anchors')) return resp({ rows: [] });
			if (init?.method !== 'POST') return resp({ rows: [a, b] });
			const input = JSON.parse(String(init.body));
			if (!String(url).endsWith('/undo')) {
				b.id = input.draftId ?? b.id;
				throw new Error('lost paint');
			}
			targets.push(input.commandId ?? input.eventId);
			return input.commandId === 'B' ? resp([b]) : resp('not latest', false, 409);
		}) as typeof fetch;
		await mapEventsStore.create('map', { tPosition: 0, kind: 'paint_cells', commandId: 'B', payloadJsonb: {} }).catch(() => {});
		expect.soft(get(mapEventsStore)).toEqual([a, b]);
		await mapEventsStore.undo('map').catch(() => {});
		expect(targets).toEqual(['B']);
		expect(get(mapEventsStore)).toEqual([a]);
	});

	it('ends the pending wait but blocks leaving and stale Undo when both receipt and refresh fail', async () => {
		failedWrites.set([]);
		mapEventsStore.applyPrefetched('A', [event('a', 'A')]);
		let writes = 0;
		globalThis.fetch = vi.fn(async (_, init) => {
			if (init?.method !== 'POST') return resp('offline', false, 503);
			writes++;
			return new Response('{');
		}) as typeof fetch;
		await expect(mapEventsStore.create('A', { tPosition: 0, kind: 'paint_cells', payloadJsonb: {} })).rejects.toThrow();
		await expect.soft(flushPendingWrites()).rejects.toThrow();
		await mapEventsStore.undo('A').catch(() => {});
		expect(writes).toBe(1);
	});

	it.each(['lost', 'cut off', 'invalid row', 'never ends'])('checks the saved paint before leaving or undoing (reply: %s)', async failure => {
		failedWrites.set([]);
		const old = { ...event('old', 'A'), commandId: 'previous' };
		const live: MapEvent[] = [old];
		mapEventsStore.applyPrefetched('A', [old]);
		const targets: string[] = [];
		const chunks = [256, 1].map((length, i) => ({
			tPosition: 1, kind: 'paint_cells' as const, commandId: 'drag',
			payloadJsonb: { cells: Array.from({ length }, (_, x) => ({ x: x % 32, y: Math.floor(x / 32) + i * 8, biome: 'Grass' })), command_complete: i === 1 }
		}));
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/anchors')) return resp({ rows: [] });
			if (init?.method !== 'POST') return resp({ rows: [...live] });
			const input = JSON.parse(String(init.body));
			if (String(url).endsWith('/undo')) {
				targets.push(input.commandId);
				return input.commandId === 'drag' ? resp(live.splice(1).reverse()) : resp('not latest', false, 409);
			}
			const saved = { ...event(input.draftId ?? `row-${live.length}`, 'A'), ...input,
				createdAt: `2026-01-02T00:00:0${live.length}.000Z` };
			live.push(saved);
			if (live.length === 2) {
				if (failure === 'lost') throw new Error('reply lost');
				if (failure === 'cut off') return new Response('{');
				if (failure === 'invalid row') return resp({});
				return { ...resp(saved), json: () => new Promise(() => {}) };
			}
			return resp(saved);
		}) as typeof fetch;
		vi.useFakeTimers();
		try {
			const save = mapEventsStore.createCommand('A', chunks).catch(() => {});
			let left = false;
			const leaving = flushPendingWrites().then(() => { left = true; }, () => {});
			await vi.advanceTimersByTimeAsync(29_999);
			if (failure === 'never ends') {
				expect(left).toBe(false);
				expect(live).toHaveLength(2);
			}
			await vi.advanceTimersByTimeAsync(1);
			expect(get(mapEventsStore).map(r => r.id)).toEqual(live.map(r => r.id));
			expect(live).toHaveLength(3);
			expect(live.slice(1).map(r => r.payloadJsonb)).toEqual(chunks.map(c => c.payloadJsonb));
			expect(left).toBe(true);
			await Promise.all([save, leaving]);
			await mapEventsStore.undo('A');
			expect(targets).toEqual(['drag']);
			expect(get(mapEventsStore)).toEqual([old]);
		} finally { vi.useRealTimers(); }
	});

	it.each(['paint', 'redo'])('leaving waits for both %s chunks including their response bodies', async (operation) => {
		failedWrites.set([]);
		const chunks = [0, 1].map((x) => ({
			...event(`row-${x}`, 'A'), kind: 'paint_cells' as const, commandId: 'drag',
			payloadJsonb: { cells: [{ x, y: 0, biome: 'Grass' }], command_complete: x === 1 }
		}));
		mapEventsStore.applyPrefetched('A', operation === 'redo' ? chunks : []);
		let release!: () => void;
		const hold = new Promise<void>((resolve) => { release = resolve; });
		let reading!: () => void;
		const started = new Promise<void>((resolve) => { reading = resolve; });
		let sent = 0;
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/undo')) return resp([...chunks].reverse());
			if (init?.method !== 'POST') return resp({ rows: [], next_cursor: null });
			const index = sent++;
			const res = resp(chunks[index]);
			if (!index) res.json = async () => { reading(); await hold; return chunks[index]; };
			return res;
		}) as typeof fetch;
		if (operation === 'redo') await mapEventsStore.undo('A');
		const saving = operation === 'redo' ? mapEventsStore.redo('A') : mapEventsStore.createCommand('A', chunks);
		await started;
		const leaving = flushPendingWrites().then(() => sent);
		// Drain the microtasks queued on receipt of the headers, before the body is readable.
		await new Promise<void>((resolve) => setImmediate(resolve));
		release();
		await saving;
		expect(await leaving).toBe(2);
	});

	it.each(['none', 'retry', 'undo', 'lost reply', 'lost then undo', 'lost body'])('one redo restores a whole grid drag under a fresh command (%s)', async (failure) => {
		failedWrites.set([]);
		let failLast = failure !== 'none';
		const ids = new Set<string>();
		const chunks = [256, 1].map((length, i) => ({
			...event(`chunk-${i}`, 'A'), kind: 'paint_cells', commandId: 'original',
			payloadJsonb: {
				cells: Array.from({ length }, (_, x) => ({ x: x % 32, y: Math.floor(x / 32) + i * 8, biome: 'Grass' })),
				command_complete: i === 1
			}
		}));
		const live = [...chunks];
		mapEventsStore.applyPrefetched('A', chunks);
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/undo')) return resp(live.splice(0).reverse());
			if (init?.method !== 'POST') return resp({ rows: String(url).endsWith('/events') ? [...live] : [], next_cursor: null });
			if (failLast && !failure.startsWith('lost') && live.length === 1) {
				failLast = false;
				return resp('unavailable', false, 500);
			}
			const saved = { ...event(`saved-${live.length}`, 'A'), createdAt: new Date(live.length).toISOString(), ...JSON.parse(String(init.body)) };
			if (saved.draftId && ids.has(saved.draftId)) return resp(live.find((r) => r.id === saved.draftId));
			if (saved.draftId) saved.id = saved.draftId;
			ids.add(saved.id);
			live.push(saved);
			if (failLast && failure.startsWith('lost') && live.length === 2) {
				failLast = false;
				if (failure === 'lost body') return { ...resp(saved), json: async () => { throw new Error('unavailable'); } };
				throw new Error('unavailable');
			}
			return resp(saved);
		}) as typeof fetch;
		await mapEventsStore.undo('A');
		if (failure.startsWith('lost')) {
			await mapEventsStore.redo('A');
			expect(get(mapEventsStore)).toEqual(live);
			expect(get(mapEventsStore.redoStack)).toEqual([]);
		} else if (failLast) await expect(mapEventsStore.redo('A')).rejects.toThrow('unavailable');
		if (failure.endsWith('undo')) await mapEventsStore.undo('A');
		await mapEventsStore.redo('A');
		expect(live.map((r) => r.payloadJsonb)).toEqual(chunks.map((r) => r.payloadJsonb));
		expect(live[0].commandId).toBeTruthy();
		expect(live[0].commandId).not.toBe('original');
		expect(live[1].commandId).toBe(live[0].commandId);
		expect(get(mapEventsStore)).toEqual(live);
		await expect(flushPendingWrites()).resolves.toBeUndefined();
		expect(get(mapEventsStore.redoStack)).toEqual([]);
	});

	it.each(['undo', 'redo'] as const)('grid changes invalidate a pending %s response without discarding freeform redo', async (operation) => {
		for (const kind of ['paint_cells', 'paint_stroke']) {
			mapEventsStore.reset();
			const row = { ...event('paint', 'A'), kind, payloadJsonb: {} };
			mapEventsStore.applyPrefetched('A', [row]);
			globalThis.fetch = vi.fn(async (url) => String(url).endsWith('/undo')
				? resp([row]) : resp({ rows: [], next_cursor: null })) as typeof fetch;
			if (operation === 'redo') await mapEventsStore.undo('A');
			const delayed = deferredFetch();
			const pending = mapEventsStore[operation]('A');
			await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce());
			mapEventsStore.clearGridRedo('A');
			globalThis.fetch = vi.fn().mockResolvedValue(resp({ rows: [], next_cursor: null })) as typeof fetch;
			delayed.resolve(operation === 'undo' ? resp([row]) : resp('grid changed', false, 409));
			if (operation === 'redo') await expect(pending).rejects.toThrow('grid changed');
			else await pending;
			expect(get(mapEventsStore.redoStack)).toEqual(kind === 'paint_cells' ? [] : [row]);
		}
	});

	it.each(['create', 'redo', 'first checkpoint'])('%s loads the new checkpoint after an event bake', async (operation) => {
		const oldEvent = { ...event('e1', 'A'), kind: 'paint_stroke', payloadJsonb: {} };
		mapEventsStore.applyPrefetched('A', [oldEvent]);
		mapAnchorsStore.applyPrefetched('A', [anchor('old', 'A')]);
		globalThis.fetch = vi.fn(async (url, init) => {
			if (String(url).endsWith('/undo')) return resp([oldEvent]);
			if (init?.method === 'POST') return resp({
				...oldEvent, id: 'e2', checkpointCreated: true,
				invalidatedAnchorIds: operation === 'first checkpoint' ? [] : ['old']
			});
			return resp({ rows: [anchor('replacement', 'A')], next_cursor: null });
		}) as typeof fetch;
		if (operation === 'redo') {
			await mapEventsStore.undo('A');
			await vi.waitFor(() => expect(get(mapAnchorsStore)[0]?.id).toBe('replacement'));
		}
		mapAnchorsStore.applyPrefetched('A', operation === 'first checkpoint' ? [] : [anchor('old', 'A')]);
		const created = operation === 'redo'
			? await mapEventsStore.redo('A')
			: await mapEventsStore.create('A', { tPosition: 1, kind: 'paint_stroke', payloadJsonb: {} });
		await vi.waitFor(() => expect(get(mapAnchorsStore).map((a) => a.id)).toEqual(['replacement']));
		expect(created).not.toHaveProperty('checkpointCreated');
	});

	it('prefetch pages rows WITHOUT touching the store', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(resp({ rows: [event('e1', 'A')], next_cursor: null })) as unknown as typeof fetch;
		const before = get(mapEventsStore);
		const rows = await mapEventsStore.prefetch('A');
		expect(rows.map((r) => r.id)).toEqual(['e1']);
		expect(get(mapEventsStore)).toBe(before);
	});

	it('applyPrefetched(B) supersedes an in-flight load(A) (anti-clobber)', async () => {
		const d = deferredFetch();
		const loadA = mapEventsStore.load('A');
		mapEventsStore.applyPrefetched('B', [event('b1', 'B')]);
		expect(get(mapEventsStore).map((r) => r.id)).toEqual(['b1']);
		d.resolve(resp({ rows: [event('a1', 'A')], next_cursor: null }));
		await loadA;
		expect(get(mapEventsStore).map((r) => r.id)).toEqual(['b1']);
	});
});

describe('layerPrefs prefetch / applyPrefetched', () => {
	it('uses defaults for empty layer prefs but rejects a missing map and other failures', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(resp([{ layerKey: 'regions', visible: 0 }])) as unknown as typeof fetch;
		const prefs = await layerPrefs.prefetch('A');
		expect(prefs.get('regions')).toBe(false);

		globalThis.fetch = vi.fn().mockResolvedValue(resp([]));
		await expect(layerPrefs.prefetch('A')).resolves.toEqual(new Map());
		globalThis.fetch = vi.fn().mockResolvedValue(resp('nope', false, 404));
		await expect(layerPrefs.prefetch('A')).rejects.toThrow('404');

		// A transient failure must NOT be masked as authoritative defaults — it throws so
		// the cycle bundle fails and holds/retries instead of turning hidden layers on.
		globalThis.fetch = vi.fn().mockResolvedValue(resp('boom', false, 500)) as unknown as typeof fetch;
		await expect(layerPrefs.prefetch('A')).rejects.toThrow();
		globalThis.fetch = vi.fn().mockRejectedValue(new Error('net')) as unknown as typeof fetch;
		await expect(layerPrefs.prefetch('A')).rejects.toThrow();
	});

	it('applyPrefetched installs loaded state and supersedes an in-flight load (no flash to empty)', async () => {
		const d = deferredFetch();
		const loadA = layerPrefs.load('A'); // flips state to 'loading' (the flash this avoids)
		layerPrefs.applyPrefetched('B', new Map([['regions', false]]));
		expect(get(layerPrefs)).toMatchObject({ mapId: 'B', status: 'loaded' });
		d.resolve(resp([{ layerKey: 'regions', visible: 1 }])); // stale A response
		await loadA;
		expect(get(layerPrefs)).toMatchObject({ mapId: 'B', status: 'loaded' }); // not clobbered
		expect(get(layerPrefs).prefs.get('regions')).toBe(false);
	});
});

describe('mapPlacements prefetch / applyPrefetched', () => {
	it('prefetch returns rows WITHOUT touching the store', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(resp([placement('p1')])) as unknown as typeof fetch;
		const before = get(mapPlacements);
		const rows = await mapPlacements.prefetch({ locationId: 'loc-a' });
		expect(rows.map((r) => r.id)).toEqual(['p1']);
		expect(get(mapPlacements)).toBe(before);
	});

	it('applyPrefetched supersedes an in-flight load (anti-clobber)', async () => {
		const d = deferredFetch();
		const loadA = mapPlacements.load({ locationId: 'loc-a' });
		mapPlacements.applyPrefetched([placement('committed')]);
		expect(get(mapPlacements).map((r) => r.id)).toEqual(['committed']);
		d.resolve(resp([placement('stale')]));
		await loadA;
		expect(get(mapPlacements).map((r) => r.id)).toEqual(['committed']);
	});
});
