// Cinematic Spotlight (Slice 8) PR2 — world-map store ordering + prefetch.
//
// Pins the new between-map-cycling store surface and the generation-token stale
// guard the diff introduced (store.ts):
//   - prefetchMapRegions: ok → {map, regions} without touching the shared store;
//     404 → null; other !ok → throw.
//   - applyPrefetchedRegions: commits cached regions AND bumps the generation
//     token, so any older in-flight loadMapRegions is dropped (the A→B→A ABA hole
//     the Codex review called out).
//   - loadMapRegions: a load whose generation was superseded mid-flight resolves
//     to null and does NOT clobber the regions store.
//
// Style mirrors stores-entities-options.test.ts (globalThis.fetch mock + the
// shared singleton store).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import {
	worldMapStore,
	worldMaps,
	worldMapsLoadStatus,
	mapGeometrySaving,
	mapRegions
} from '../../src/lib/features/map/store.js';
import { mapEventsStore } from '../../src/lib/features/map/map-events-store.js';
import type { MapRegion } from '../../src/lib/features/map/types.js';

function makeResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
	} as unknown as Response;
}

function region(id: string, mapId: string): MapRegion {
	return { id, mapId, locationId: null, polygon: [], factionId: null } as unknown as MapRegion;
}

// A /api/maps/:id payload: a WorldMap row plus its regions.
function mapPayload(id: string) {
	return { id, name: id, width: 100, height: 100, regions: [region(`${id}-r`, id)] };
}

beforeEach(() => {
	mapRegions.set([]);
	worldMaps.set([]);
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([])) as unknown as typeof fetch;
});

describe('map edits', () => {
	it('does not block leaving after a refused location link', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({ message: 'Default already exists' }, false, 409));
		await expect(worldMapStore.updateMap('A', { locationId: 'taken' })).rejects.toThrow('Default already exists');
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	});

	it('keeps a region visible when the delete cannot reach the server', async () => {
		const row = region('r', 'A');
		mapRegions.set([row]);
		globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
		await expect(worldMapStore.deleteRegion('A', 'r')).rejects.toThrow('offline');
		expect(get(mapRegions)).toEqual([row]);
	});

	it('keeps the map and its regions when the delete cannot reach the server', async () => {
		worldMaps.set([{ id: 'A', name: 'Harbor' } as never]);
		mapRegions.set([region('r', 'A')]);
		globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
		await expect(worldMapStore.deleteMap('A')).rejects.toThrow('offline');
		expect(get(worldMaps).map((m) => m.name)).toEqual(['Harbor']);
		expect(get(mapRegions)).toHaveLength(1);
	});

	it('updates the derived positions with a variant scope without reverting a rename', async () => {
		worldMaps.set([{ id: 'A', name: 'Harbor', startPosition: null, endPosition: null } as never]);
		const scope = { startActId: 'a', endActId: 'b' };
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({
			id: 'A', name: 'Old', ...scope, startPosition: 1, endPosition: 3
		}));
		await worldMapStore.updateMap('A', scope);
		expect(get(worldMaps)[0]).toMatchObject({ name: 'Harbor', ...scope, startPosition: 1, endPosition: 3 });
	});
});

describe('loadMaps status', () => {
	it('deduplicates overlapping map-list loads', async () => {
		let resolveLoad!: (response: Response) => void;
		const fetchMock = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
			resolveLoad = resolve;
		}));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const first = worldMapStore.loadMaps();
		const second = worldMapStore.loadMaps();
		resolveLoad(makeResponse([{ id: 'A', name: 'A' }]));
		await Promise.all([first, second]);

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(get(worldMaps)).toHaveLength(1);
		expect(get(worldMapsLoadStatus)).toBe('ready');
	});

	it('clears a cached refresh error after a successful delete', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([{ id: 'A', name: 'A' }])) as unknown as typeof fetch;
		await worldMapStore.loadMaps();
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse('offline', false, 503)) as unknown as typeof fetch;
		await expect(worldMapStore.loadMaps()).rejects.toThrow('Failed to load maps');
		expect(get(worldMapsLoadStatus)).toBe('error');
		expect(get(worldMaps)).toHaveLength(1);
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(null)) as unknown as typeof fetch;

		await worldMapStore.deleteMap('A');

		expect(get(worldMaps)).toHaveLength(0);
		expect(get(worldMapsLoadStatus)).toBe('ready');
	});

	it('ignores a stale refresh failure after deleting the last cached map', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([{ id: 'A', name: 'A' }])) as unknown as typeof fetch;
		await worldMapStore.loadMaps();
		let rejectRefresh!: (error: Error) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((_resolve, reject) => { rejectRefresh = reject; }))
			.mockResolvedValueOnce(makeResponse(null)) as unknown as typeof fetch;
		const refresh = worldMapStore.loadMaps();

		await worldMapStore.deleteMap('A');
		rejectRefresh(new Error('offline'));
		await expect(refresh).rejects.toThrow('offline');

		expect(get(worldMaps)).toHaveLength(0);
		expect(get(worldMapsLoadStatus)).toBe('ready');
	});

	it('removes a deleted map restored by an overlapping refresh', async () => {
		worldMaps.set([{ id: 'A', name: 'A' } as never]);
		let resolveRefresh!: (response: Response) => void;
		let resolveDelete!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRefresh = resolve; }))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveDelete = resolve; })) as unknown as typeof fetch;

		const refresh = worldMapStore.loadMaps();
		const deletion = worldMapStore.deleteMap('A');
		resolveRefresh(makeResponse([{ id: 'A', name: 'A' }]));
		await refresh;
		resolveDelete(makeResponse(null));
		await deletion;

		expect(get(worldMaps)).toHaveLength(0);
	});

	it('upserts a create already returned by an overlapping refresh', async () => {
		const created = { id: 'new', name: 'New' };
		let resolveRefresh!: (response: Response) => void;
		let resolveCreate!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRefresh = resolve; }))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveCreate = resolve; })) as unknown as typeof fetch;

		const refresh = worldMapStore.loadMaps();
		const creation = worldMapStore.createMap('New');
		resolveRefresh(makeResponse([created]));
		await refresh;
		resolveCreate(makeResponse(created));
		await creation;

		expect(get(worldMaps).filter((map) => map.id === 'new')).toHaveLength(1);
	});

	it('upserts a duplicate already returned by an overlapping refresh', async () => {
		const clone = { id: 'clone', name: 'Clone', regions: [] };
		let resolveRefresh!: (response: Response) => void;
		let resolveDuplicate!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRefresh = resolve; }))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveDuplicate = resolve; })) as unknown as typeof fetch;

		const refresh = worldMapStore.loadMaps();
		const duplication = worldMapStore.duplicateMap('source');
		resolveRefresh(makeResponse([{ id: 'clone', name: 'Clone' }]));
		await refresh;
		resolveDuplicate(makeResponse(clone));
		await duplication;

		expect(get(worldMaps).filter((map) => map.id === 'clone')).toHaveLength(1);
	});

	it('restores a failed deletion even when another mutation invalidates its refresh', async () => {
		worldMaps.set([{ id: 'A', name: 'A' } as never]);
		let resolveRecovery!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse('nope', false, 500))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveRecovery = resolve; }))
			.mockResolvedValueOnce(makeResponse({ id: 'B', name: 'B' })) as unknown as typeof fetch;

		const deletion = worldMapStore.deleteMap('A');
		await vi.waitFor(() => expect(get(worldMaps).some((map) => map.id === 'A')).toBe(true));
		await worldMapStore.createMap('B');
		resolveRecovery(makeResponse([{ id: 'A', name: 'A' }]));

		await expect(deletion).rejects.toThrow('Failed to delete map');
		expect(get(worldMaps).some((map) => map.id === 'A')).toBe(true);
	});
});

describe('prefetchMapRegions', () => {
	it('returns {map, regions} on ok WITHOUT touching the shared regions store', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(makeResponse(mapPayload('A'))) as unknown as typeof fetch;
		const before = get(mapRegions);
		const out = await worldMapStore.prefetchMapRegions('A');
		expect(out).not.toBeNull();
		expect(out!.map.id).toBe('A');
		expect(out!.regions.map((r) => r.id)).toEqual(['A-r']);
		// The shared store is untouched — that's the whole point of prefetch.
		expect(get(mapRegions)).toBe(before);
	});

	it('returns null on 404', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(makeResponse('nope', false, 404)) as unknown as typeof fetch;
		expect(await worldMapStore.prefetchMapRegions('gone')).toBeNull();
	});

	it('throws on a non-404 error', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(makeResponse('boom', false, 500)) as unknown as typeof fetch;
		await expect(worldMapStore.prefetchMapRegions('A')).rejects.toThrow('Failed to prefetch map');
	});
});

describe('applyPrefetchedRegions', () => {
	it('commits cached regions to the shared store', () => {
		worldMapStore.applyPrefetchedRegions('A', [region('a1', 'A')]);
		expect(get(mapRegions).map((r) => r.id)).toEqual(['a1']);
	});

	it('bumps the generation token so a superseded in-flight load is dropped (ABA hole)', async () => {
		// Start a load of A that resolves slowly, then commit a cached snapshot
		// (bumps the token) before A's fetch resolves. A's late write must be
		// dropped rather than clobbering the committed regions.
		let resolveLoad!: (r: Response) => void;
		globalThis.fetch = vi
			.fn()
			.mockReturnValue(new Promise<Response>((res) => (resolveLoad = res))) as unknown as typeof fetch;

		const loadPromise = worldMapStore.loadMapRegions('A');
		worldMapStore.applyPrefetchedRegions('A', [region('committed', 'A')]);

		resolveLoad(makeResponse(mapPayload('A'))); // stale: token already bumped
		const loaded = await loadPromise;

		expect(loaded.status).toBe('superseded'); // load saw it was superseded
		expect(get(mapRegions).map((r) => r.id)).toEqual(['committed']); // not clobbered
	});
});

describe('loadMapRegions — generation guard', () => {
	it('drops a load whose generation was superseded by a newer load mid-flight', async () => {
		// Two concurrent loads; the SECOND wins. The first must resolve to null and
		// leave the store as the second load set it.
		const resolvers: Array<(r: Response) => void> = [];
		globalThis.fetch = vi
			.fn()
			.mockImplementation(() => new Promise<Response>((res) => resolvers.push(res))) as unknown as typeof fetch;

		const p1 = worldMapStore.loadMapRegions('A');
		const p2 = worldMapStore.loadMapRegions('B');

		// B (second, newest generation) resolves first and commits.
		resolvers[1](makeResponse(mapPayload('B')));
		expect((await p2).status).toBe('loaded');
		expect(get(mapRegions).map((r) => r.id)).toEqual(['B-r']);

		// A (older generation) resolves late and must be dropped as superseded.
		resolvers[0](makeResponse(mapPayload('A')));
		expect((await p1).status).toBe('superseded');
		expect(get(mapRegions).map((r) => r.id)).toEqual(['B-r']); // still B
	});

	it('returns not-found on 404 without throwing', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(makeResponse('nope', false, 404)) as unknown as typeof fetch;
		expect((await worldMapStore.loadMapRegions('gone')).status).toBe('not-found');
	});
});


describe('grid geometry writes', () => {
	it.each(['settings', 'image'])('%s waits for the entire paint command and excludes other geometry writes', async (operation) => {
		mapEventsStore.reset();
		const map = { id: 'A', gridType: 'square', gridCellsX: 32, gridCellsY: 24 };
		worldMaps.set([map as never]);
		let release!: (response: Response) => void;
		const calls: string[] = [];
		globalThis.fetch = vi.fn(async (url) => {
			calls.push(String(url));
			if (calls.length === 1) return new Promise<Response>((resolve) => { release = resolve; });
			return makeResponse(String(url).endsWith('/events') ? { id: 'second', worldMapId: 'A' } : map);
		}) as typeof fetch;
		const input = { tPosition: 0, kind: 'paint_cells' as const, payloadJsonb: { cells: [] } };
		const painting = mapEventsStore.createCommand('A', [input, input]);
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		const file = new File(['image'], 'map.png', { type: 'image/png' });
		const writing = operation === 'settings'
			? worldMapStore.updateMap('A', { gridCellsY: 32 })
			: worldMapStore.uploadImage('A', file);
		expect(get(mapGeometrySaving).has('A')).toBe(true);
		await expect(operation === 'settings' ? worldMapStore.uploadImage('A', file)
			: worldMapStore.updateMap('A', { gridCellsY: 32 })).rejects.toThrow('Wait for');
		expect(calls).toHaveLength(1);
		release(makeResponse({ id: 'first', worldMapId: 'A' }));
		await Promise.all([painting, writing]);
		expect(calls).toEqual(['/api/maps/A/events', '/api/maps/A/events', operation === 'settings' ? '/api/maps/A' : '/api/maps/A/upload-image']);
		expect(get(mapGeometrySaving).has('A')).toBe(false);
	});

	it('invalidates paint redo when an image refits the grid', async () => {
		const original = { id: 'A', gridType: 'square', gridCellsX: 32, gridCellsY: 24 };
		worldMaps.set([original as never]);
		mapEventsStore.applyPrefetched('A', [{ id: 'paint', worldMapId: 'A', kind: 'paint_cells', payloadJsonb: {} } as never]);
		globalThis.fetch = vi.fn(async (url) => makeResponse(String(url).endsWith('/undo')
			? [{ id: 'paint', worldMapId: 'A', kind: 'paint_cells', payloadJsonb: {} }]
			: { rows: [], next_cursor: null })) as typeof fetch;
		await mapEventsStore.undo('A');
		expect(get(mapEventsStore.redoStack)).toHaveLength(1);
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({ ...original, gridCellsY: 32 })) as typeof fetch;
		await worldMapStore.uploadImage('A', new File(['image'], 'map.png', { type: 'image/png' }));
		expect(get(mapEventsStore.redoStack)).toEqual([]);
	});
});
