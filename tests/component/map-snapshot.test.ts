import { EventEmitter } from 'node:events';
import { Blob } from 'node:buffer';
import { isHttpError } from '@sveltejs/kit';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorldMap from '$lib/features/map/WorldMap.svelte';
import RegionLayer from '$lib/features/map/PixiRegionLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import { acquireMap, forgetClosedMaps, holdMap, liveMap } from '$lib/features/map/map-session.svelte.js';
import { mapPart } from '$lib/features/map/map-part.js';
import { worldMapStore } from '$lib/features/map/store.js';
import { factions } from '$lib/features/map/factions-store.js';
import { mapEventsStore } from '$lib/features/map/map-events-store.js';
import { hasUnconfirmedMaps, mapRetries } from '$lib/features/map/history-page.js';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { projectState, type ProjectionEvent, type RenderedState } from '$lib/features/map/projection.js';
import * as projection from '$lib/features/map/projection.js';
import * as story from '$lib/story-structure.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';
import { windowStore } from '$lib/os/windows-store.js';
import { failedWrites, flushPendingWrites, trackWrite } from '$lib/stores/pending-writes.js';
import { fillStroke, mkEvent } from '../helpers/map-test-harness.js';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities, mapPlacements } from '$lib/server/db/schema.js';
import { POST as createMap } from '../../src/routes/api/maps/+server.js';
import { PATCH as updateMap } from '../../src/routes/api/maps/[id]/+server.js';
import { GET as history, POST as record } from '../../src/routes/api/maps/[id]/events/+server.js';
import { POST as undo } from '../../src/routes/api/maps/[id]/events/undo/+server.js';

const timeline = vi.hoisted(() => ({ change: (_ids: string[]) => {}, location: (_id: string) => {} }));
vi.mock('$lib/stores/entities.js', async () => {
	const { writable, get } = await import('svelte/store');
	const entities = writable([
		{ type: 'Act', id: 'act', name: 'Crossing', position: 0 },
		{ type: 'Scene', parentId: 'act', name: 'Departure', position: 0 },
		{ type: 'Scene', parentId: 'act', name: 'Landfall', position: 1 }
	]);
	const initial = get(entities);
	timeline.location = id => entities.set([{ type: 'Location', id, name: 'Harbor', position: 0 }]);
	timeline.change = ids => entities.set(ids.length ? ids.map((id, position) => ({ type: 'Act', id, name: id, position })) : initial);
	return { entities: { ...entities, refreshAfterMutation: async () => {} } };
});

vi.mock('$lib/features/map/PixiStage.svelte', () => ({ default: () => {} }));
vi.mock('pixi.js', () => ({
	Container: class {
		addChild() {}
		removeChildren() { return []; }
		destroy() {}
	},
	Graphics: class {
		poly() { return this; }
		fill() { return this; }
		stroke() { return this; }
	}
}));

const region = {
	id: 'port', mapId: 'map-a', polygon: [[0, 0], [0, 10], [10, 10]], locationId: 'town',
	color: null, createdAt: '', updatedAt: ''
};
const ctx = {
	allowedRegions: new Set([region.id]),
	allowedFactions: new Map([['blue', { id: 'blue', color: '#0000ff' }]])
};
const baseline = {
	id: 'base', worldMapId: region.mapId, createdAt: '2026-01-01', updatedAt: '',
	tPosition: -Number.MAX_VALUE,
	stateJsonb: {
		regions: [{ region_id: region.id, polygon: region.polygon, locationId: 'town', faction_id: null }],
		artifacts: [], chains: [], cells: [], strokes: []
	}
};
const grass = { x: 1, y: 1, biome: 'Grass' };
const erased = { ...grass, biome: 'unset' };
const events = [
	{ id: 'a', tPosition: 1, kind: 'paint_cells', payloadJsonb: { cells: [grass] } },
	{ id: 'b', tPosition: 2.25, kind: 'paint_cells', payloadJsonb: { cells: [erased, { ...grass, x: 2 }] } },
	{ id: 'c', tPosition: 2.25, kind: 'paint_stroke', payloadJsonb: fillStroke() },
	{ id: 'd', tPosition: 2.25, kind: 'paint_stroke', payloadJsonb: fillStroke({ mode: 'erase', textureKey: undefined }) },
	{ id: 'e', tPosition: 2.25, kind: 'transfer_region', payloadJsonb: { region_id: region.id, new_faction_id: 'blue' } }
].map((event) => ({ ...event, createdAt: '2026-01-02' })) satisfies ProjectionEvent[];

beforeEach(() => {
	windowStore.open('world-map');
	mapAnchorsStore.applyPrefetched(region.mapId, [baseline]);
});

async function openMap(picture: RenderedState) {
	const viewport = Object.assign(new EventEmitter(), { addChild() {} });
	const view = render(RegionLayer, {
		props: {
			regions: [region], renderedState: picture, mapId: region.mapId
		},
		context: new Map([[PIXI_STAGE_CONTEXT, { viewport, app: {} }]])
	});
	await waitFor(() => expect(viewport.listenerCount('rightclick')).toBe(1));
	async function snapshot() {
		viewport.emit('rightclick', { getLocalPosition: () => ({ x: 50, y: 50 }) });
		await fireEvent.click(await view.findByText('Snapshot world state here'));
		await tick();
	}
	return { view, viewport, snapshot };
}

afterEach(() => {
	cleanup();
	forgetClosedMaps();
	for (const win of get(windowStore)) windowStore.close(win.id);
	failedWrites.set([]);
	playhead.dismiss();
	factions.reset();
	mapEventsStore.reset();
	worldMapStore.applyPrefetchedRegions(region.mapId, []);
	mapAnchorsStore.reset();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it.each([-Infinity, -Number.MAX_VALUE, -1, NaN, Infinity])('saves a snapshot at the story start for %s', async (t) => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const history = t === -1 ? [{ ...events[0], tPosition: -1 }] : [];
	const { snapshot, view } = await openMap(projectState(t, [], history, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, { tPosition: 0 });
	expect(view.getByRole('status').textContent).toContain('story start');
});

it.each([0, 1, 1.5])('saves the shown frame at %s instead of later history', async (t) => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	if (t !== 0) playhead.scrubTo(t);
	const history = t === 0 ? [{ ...events[0], tPosition: 0 }, ...events] : events;
	const { view, snapshot } = await openMap(projectState(t, [baseline], history, ctx));
	await snapshot();
	expect(save.mock.calls[0][1]).toEqual({ tPosition: t });
	if (t === 1) expect(view.getByRole('status').textContent).toContain('Snapshot saved for the story end');
});

it.each(['playhead', 'map', 'double click'] as const)('keeps one snapshot and one message mid-save: %s', async (change) => {
	const { promise: response, resolve: finish } = Promise.withResolvers<MapAnchor>();
	const save = vi.spyOn(mapAnchorsStore, 'create').mockReturnValueOnce(response)
		.mockRejectedValueOnce(new Error('An anchor already exists at this t_position'));
	const { view, snapshot } = await openMap(projectState(0.75, [baseline], events, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, expect.objectContaining({ tPosition: 0.75 }));
	if (change === 'map') {
		await view.rerender({ mapId: 'map-b', regions: [], renderedState: null });
	} else if (change === 'double click') {
		await snapshot();
	} else {
		playhead.scrubTo(0);
		await view.rerender({ mapId: region.mapId, regions: [region], renderedState: projectState(0, [baseline], events, ctx) });
	}
	finish({ ...baseline, tPosition: 0.75 });
	await response;
	await tick();
	expect(save).toHaveBeenCalledTimes(1);
	expect(view.queryByRole('alert')).toBeNull();
	if (change === 'map') expect(view.queryByRole('status')).toBeNull();
	else expect(view.getByRole('status').textContent).toContain('Crossing · Scene 2: Landfall');
});

it('sends only the date in an old window and counts returned regions and owners', async () => {
	windowStore.minimize(windowStore.open('world-map', 'town'));
	const rows = [{ region_id: 'first', faction_id: 'blue' }, { region_id: 'second', faction_id: 'red' }];
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue({ ...baseline, stateJsonb: { regions: rows } });
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, { tPosition: 2.25 });
	expect(view.getByRole('status').textContent).toContain('story time 2.25 — 2 regions, 2 owned');
});

it.each([true, false])('explains a same-moment clash without overwriting (acts: %s)', async (hasActs) => {
	if (!hasActs) vi.spyOn(story, 'getActs').mockReturnValue([]);
	vi.spyOn(mapAnchorsStore, 'create').mockRejectedValue(new Error('An anchor already exists at this t_position'));
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	const message = view.getByRole('alert').textContent;
	expect(message).toMatch(hasActs ? /story time 2.25.*different moment.*Timeline/ : /already exists.*add an act/i);
	if (!hasActs) expect(message).not.toContain('Timeline');
	expect(view.queryByRole('status')).toBeNull();
});

it('still changes ownership at the story start while later art is showing with the playhead off', async () => {
	vi.stubGlobal('fetch', async () => Response.json({ rows: [{ id: 'red', name: 'Red' }], next_cursor: null }));
	await factions.load();
	const save = vi.spyOn(mapEventsStore, 'create').mockImplementation(vi.fn());
	const { viewport, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	viewport.emit('rightclick', { getLocalPosition: () => ({ x: 7, y: 2 }), stopPropagation() {} });
	await fireEvent.click(await view.findByText('Change owner → Red'));
	expect(save).toHaveBeenCalledWith(region.mapId, expect.objectContaining({ tPosition: 0, kind: 'transfer_region' }));
});

const maps = {
	'map-a': {
		regions: [region], anchors: [baseline, { ...baseline, id: 'start', tPosition: 0 }],
		events: events.slice(2).map((e) => ({ ...e, worldMapId: 'map-a', sourceEventId: null }))
	},
	'map-b': {
		regions: [], anchors: [{ ...baseline, worldMapId: 'map-b', stateJsonb: { regions: [] } }],
		events: [{ ...events[0], worldMapId: 'map-b', tPosition: 2.75, sourceEventId: null }]
	}
};

type MapId = keyof typeof maps;

it('explains how to choose another moment when a snapshot would be after the ending', async () => {
	const message = 'This moment is after the end of the story. Choose a moment on the Timeline and try again.';
	vi.spyOn(mapAnchorsStore, 'create').mockRejectedValue(new Error(`Failed to create anchor: ${message}`));
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(await view.findByRole('alert')).toHaveTextContent(message);
});

it('keeps unexpected snapshot failure details in the console', async () => {
	const error = new Error('internal database error: private text');
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(mapAnchorsStore, 'create').mockRejectedValue(error);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	const message = view.getByRole('alert').textContent;
	expect(message).toContain("Couldn't save the snapshot for story time 2.25. Try again.");
	expect(message).not.toContain(error.message);
	expect(log).toHaveBeenCalledWith(expect.any(String), error);
});

const historyOf = (id: string) => liveMap(id)!.events;

it('refreshes on join, shares in-flight reads across variants and ignores replies after release', async () => {
	const paths = ['/api/maps/atlas', '/api/world-map-layer-prefs?worldMapId=atlas', '/api/map-placements?locationId=town'];
	const calls = [0, 0, 0], late = Promise.withResolvers<void>();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.stubGlobal('fetch', async (url: string) => {
		const part = paths.indexOf(url);
		if (part === -1) return Response.json(url.includes('layer-prefs') ? [] : { regions: [] });
		const attempt = ++calls[part];
		if (attempt === 1) return new Response(null, { status: 503 });
		if (attempt === 2) await late.promise;
		const row = { id: String(attempt), visible: 1, layerKey: String(attempt) };
		return Response.json(part ? [row] : { regions: [row] });
	});
	const join = (id = 'atlas') => {
		const map = acquireMap(id);
		map.locate('town');
		return map;
	};
	const first = join();
	const drain = () => new Promise(resolve => setImmediate(resolve));
	await drain(); // Wait for all three independent failures, not just the regions.
	expect(first.regions).toBe('error');
	const other = join(), third = join(), variant = join('spare');
	expect(calls).toEqual([2, 2, 2]);
	for (const map of [first, other, third, variant]) map.release();
	const back = join(), sibling = join('spare');
	try {
		await drain();
		expect(back.regions).toBe('loaded');
		late.resolve();
		await drain();
		expect(calls).toEqual([3, 3, 3]);
		expect(get(back.geometry.regions)).toMatchObject([{ id: '3' }]);
		expect([...get(back.layers).prefs.keys()]).toEqual(['3']);
		for (const map of [back, sibling]) expect(get(map.placements)).toMatchObject([{ id: '3' }]);
		join().release();
		await drain();
		expect(calls).toEqual([4, 4, 4]);
		expect(get(back.geometry.regions)).toMatchObject([{ id: '4' }]);
		expect([...get(back.layers).prefs.keys()]).toEqual(['4']);
		for (const map of [back, sibling]) expect(get(map.placements)).toMatchObject([{ id: '4' }]);
	} finally {
		late.resolve();
		back.release();
		sibling.release();
	}
});

it('keeps in-flight edits on return and drops Redo when the acts have changed away from the map', async () => {
	const gate = Promise.withResolvers<void>();
	let order = 'act';
	const id = 'map-a', data = maps[id];
	const reads = [0, 0, 0];
	let committed = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.endsWith('/undo')) return Response.json([data.events.at(-1)]);
		if (init?.method === 'DELETE' || init?.method === 'PATCH') {
			await gate.promise;
			return new Response(null, { status: 204 });
		}
		if (url.includes('layer-prefs')) {
			reads[1]++;
			return Response.json(committed ? [{ layerKey: 'grid', visible: 0 }] : []);
		}
		if (url.includes('map-placements')) {
			reads[2]++;
			return Response.json(committed ? [] : [{ id: 'scout' }]);
		}
		if (url.endsWith(id)) {
			reads[0]++;
			return Response.json({ regions: committed ? [] : data.regions });
		}
		return Response.json({ actOrder: order, rows: url.endsWith('/anchors') ? data.anchors : data.events });
	});
	const first = acquireMap(id);
	first.locate('town');
	await first.history(order, () => true);
	await first.events.undo(id);
	first.authoredTime = 0;
	const toggle = holdMap(id, first.layers.toggle(id, 'grid'));
	const remove = holdMap(id, first.geometry.deleteRegion(id, region.id));
	const removeScout = first.placements.delete('scout');
	first.release();
	const back = acquireMap(id);
	back.locate('town');
	acquireMap(id).release();
	const during = [...reads];
	const picture = [back.regions, get(back.layers).status, get(back.placements).map(row => row.id)];
	committed = true;
	gate.resolve();
	await Promise.all([toggle, remove, removeScout]);
	await new Promise(resolve => setImmediate(resolve));
	expect(during).toEqual([1, 1, 1]);
	expect(picture).toEqual(['loaded', 'loaded', ['scout']]);
	expect(reads).toEqual([2, 2, 2]);
	expect(get(back.placements)).toEqual([]);
	await back.history(order, () => true);
	expect(get(back.geometry.regions)).toEqual([]);
	expect(back.layers.isVisible('grid')).toBe(false);
	expect(get(back.events.redoStack)).toHaveLength(1);
	expect(back.authoredTime).toBe(0);
	back.release();
	order = 'earlier,act';
	const changed = acquireMap(id);
	await changed.history(order, () => true);
	expect(get(changed.events.redoStack)).toEqual([]);
	expect(changed.authoredTime).toBeUndefined();
	changed.release();
});

it('a slow refresh cannot undo edits made while the map stays usable', async () => {
	const stale = Promise.withResolvers<void>();
	const calls = [0, 0, 0];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'DELETE' || init?.method === 'PATCH') return new Response(null, { status: 204 });
		const part = url.includes('layer-prefs') ? 1 : url.includes('map-placements') ? 2 : 0;
		const attempt = ++calls[part];
		if (attempt === 2) await stale.promise;
		if (part === 1) return Response.json(attempt < 3 ? [] : [{ layerKey: 'grid', visible: 0 }]);
		if (part === 2) return Response.json(attempt < 3 ? [{ id: 'scout' }] : []);
		return Response.json({ regions: attempt < 3 ? [region] : [] });
	});
	const map = acquireMap(region.mapId);
	map.locate('town');
	try {
		await new Promise(resolve => setImmediate(resolve));
		acquireMap(region.mapId).release();
		expect(calls).toEqual([2, 2, 2]);
		await Promise.all([map.layers.toggle(region.mapId, 'grid'), map.placements.delete('scout'),
			map.geometry.deleteRegion(region.mapId, region.id)]);
		await new Promise(resolve => setImmediate(resolve));
		stale.resolve();
		await new Promise(resolve => setImmediate(resolve));
		expect(calls).toEqual([3, 3, 3]);
		expect(get(map.geometry.regions)).toEqual([]);
		expect(get(map.placements)).toEqual([]);
		expect(map.layers.isVisible('grid')).toBe(false);
	} finally {
		stale.resolve();
		map.release();
	}
});

it('keeps only the current rows after visiting 26 maps in one window', async () => {
	const ids = Array.from({ length: 26 }, (_, i) => `map-${i}`);
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string) => {
		if (url === '/api/maps') return Response.json(ids.map(id => ({ id, name: id, locationId: id, width: 640, height: 480 })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (url.startsWith('/api/map-placements')) return Response.json([{ id: 'marker' }]);
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , id, part] = url.split('/');
		return Response.json(part ? { rows: [{ ...(part === 'anchors' ? baseline : events[0]), worldMapId: id }] } : { regions: [{ ...region, mapId: id }] });
	});
	await worldMapStore.loadMaps();
	const view = render(WorldMap, { props: { windowId: 'world-map', mapTarget: { id: ids[0] } } });
	let markers: ReturnType<typeof acquireMap>['placements'] | undefined;
	for (const id of ids) {
		await view.rerender({ mapTarget: { id } });
		expect(ids.filter(key => liveMap(key)?.users)).toEqual([id]);
		await vi.waitFor(() => expect(liveMap(id)?.readyToShow).toBe(true));
		if (markers) expect(get(markers)).toEqual([]);
		markers = liveMap(id)!.placements;
		expect(get(markers)).toHaveLength(1);
		for (const key of ids) {
			const map = liveMap(key);
			if (!map || key === id) continue;
			expect([get(map.events), get(map.anchors), get(map.geometry.regions)]).toEqual([[], [], []]);
			expect(get(map.layers).status).toBe('idle');
		}
	}
	view.unmount();
	expect(ids.filter(liveMap)).toEqual([]);
	worldMapStore.maps.set([]);
});

it.each(['second edit', 'switch', 'close', 'another window already open', 'another window opened during refresh'])('drops a late history read after %s without waiting for another save', async (action) => {
	const pending = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<void>();
	const started = vi.fn();
	let actOrder = 'act';
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string) => {
		if (url === '/api/maps') return Response.json(Object.keys(maps).map(id => ({ id, name: id, locationId: null })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , map, part] = url.split('/');
		const data = maps[map as MapId];
		const order = actOrder;
		if (order === 'first,act' && part === 'events' && map === 'map-a') {
			started();
			await delayed.promise;
		}
		return Response.json(part ? { actOrder: order, rows: part === 'anchors' ? data.anchors : data.events } : data);
	});
	const view = render(WorldMap, { props: { windowId: 'world-map', mapTarget: { id: 'map-a' } } });
	await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events));
	const atlas = historyOf('map-a');
	const openSecond = () => render(WorldMap, { props: {
		windowId: windowStore.open('world-map', 'town'), mapTarget: { id: 'map-b' }
	} });
	const alreadyOpen = action === 'another window already open';
	if (alreadyOpen) {
		openSecond();
		await vi.waitFor(() => expect(get(historyOf('map-b'))).toEqual(maps['map-b'].events));
	}
	const saving = trackWrite(pending.promise);
	try {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 60_000);
		actOrder = 'first,act';
		timeline.change(actOrder.split(','));
		if (!alreadyOpen) {
			await vi.waitFor(() => expect(started).toHaveBeenCalled());
			expect(atlas.actOrder).toBe('act');
		}
		expect(view.container.querySelector('.map-loading-overlay')).toBeNull();
		if (action.startsWith('another window')) {
			if (!alreadyOpen) openSecond();
			await vi.waitFor(() => expect(historyOf('map-b').actOrder).toBe(actOrder));
			expect(get(historyOf('map-b'))).toEqual(maps['map-b'].events);
		} else if (action === 'second edit') {
			actOrder = 'act,first';
			timeline.change(actOrder.split(','));
			await vi.waitFor(() => expect(atlas.actOrder).toBe(actOrder));
		} else if (action === 'switch') {
			await view.rerender({ mapTarget: { id: 'map-b' } });
			await vi.waitFor(() => expect(get(historyOf('map-b'))).toEqual(maps['map-b'].events));
		} else view.unmount();
		const other = liveMap('map-b');
		const current = other?.events ?? atlas;
		const before = get(current);
		delayed.resolve();
		await new Promise(resolve => setImmediate(resolve));
		expect(get(current)).toBe(before);
		if (other) expect(get(other.anchors)).toEqual(maps['map-b'].anchors);
		if (action.startsWith('another window')) {
			expect(started).toHaveBeenCalledTimes(1);
			expect(atlas.actOrder).toBe(actOrder);
			expect(get(atlas)).toEqual(maps['map-a'].events);
		} else if (action !== 'second edit') expect(get(atlas)).toEqual([]);
		expect(current.actOrder).toBe(action === 'close' ? 'act' : actOrder);
	} finally {
		vi.useRealTimers();
		pending.resolve();
		delayed.resolve();
		await saving;
		cleanup();
		timeline.change([]);
	}
});

it.each(['retry', 'other map', 'same map', 'during save', 'rejoin during save', 'during load', 'last window', 'slow return', 'unconfirmed', 'unconfirmed read fails', 'owner after Undo', 'retimed receipt', 'same rows', 'repeated 500'])('shared map history on close: %s', async action => {
	const delayed = Promise.withResolvers<void>();
	const reads: string[] = [];
	const posts: string[] = [];
	let fail = false;
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/maps') return Response.json(Object.keys(maps).map(id => ({ id, name: id, locationId: null, width: 640, height: 480 })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , map, part, command] = url.split('/');
		const data = maps[map as MapId];
		if (action === 'retimed receipt' && init?.method === 'POST') {
			return Response.json({ ...JSON.parse(String(init.body)), worldMapId: map, tPosition: 0.25, actsChanged: true });
		}
		if (action === 'owner after Undo' && map === 'map-a' && part === 'events') {
			if (init?.method === 'POST') {
				posts.push(command || 'redo');
				if (!command) return Response.json({ ...data.events.at(-1), id: JSON.parse(String(init.body)).id });
			} else if (posts.length) return Response.json({ rows: data.events.slice(0, -1) });
		}
		if (command === 'undo' && action.endsWith('during save')) {
			posts.push(url);
			await delayed.promise;
		}
		if (command === 'undo' && action === 'repeated 500') {
			posts.push(String(init?.body));
			if (posts.length === 1) await delayed.promise;
			if (posts.length <= 3) return Response.json({ message: 'Server error' }, { status: 500 });
		}
		if (command === 'undo' && action.startsWith('unconfirmed')) {
			posts.push(url + init?.body);
			if (posts.length < 3) throw new TypeError('offline');
		}
		if (command === 'undo') return Response.json([data.events.at(-1)]);
		if (part === 'events') {
			reads.push(map);
			if (action === 'rejoin during save' && posts.length) return Response.json({ rows: data.events.slice(0, -1) });
			if (action.startsWith('unconfirmed') && posts.length === 3) return Response.json({ rows: data.events.slice(0, -1) });
			if (fail) return new Response(null, { status: 503 });
			if (action === 'during load' && map === 'map-b') await delayed.promise;
			if (action === 'slow return' && map === 'map-a' && reads.length > 1) await delayed.promise;
		}
		return Response.json(part ? { rows: part === 'anchors' ? data.anchors : data.events } : data);
	});
	function open(id: MapId, windowId: string) {
		const view = render(WorldMap, { props: { windowId, mapTarget: { id } } });
		return { view, close() { view.unmount(); windowStore.close(windowId); } };
	}
	const atlas = open('map-a', 'world-map');
	await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events));
	try {
		if (action === 'same rows') {
			const project = vi.spyOn(projection, 'projectState');
			const rows = get(historyOf('map-a'));
			historyOf('map-a').applyPrefetched('map-a', structuredClone(rows));
			liveMap('map-a')!.anchors.applyPrefetched('map-a', structuredClone(get(liveMap('map-a')!.anchors)));
			await tick();
			expect.soft(project).not.toHaveBeenCalled();
			historyOf('map-a').applyPrefetched('map-a', rows.slice(1));
			await tick();
			expect(project).toHaveBeenCalled();
			return;
		}
		if (action === 'repeated 500') {
			const reload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
			const saving = historyOf('map-a').undo('map-a');
			await vi.waitFor(() => expect(posts).toHaveLength(1));
			expect.soft(reload()).toBe(false);
			expect.soft(atlas.view.getByRole('button', { name: 'Redo' })).toBeEnabled();
			delayed.resolve();
			const retry = () => atlas.view.findByRole('button', { name: 'Try again' });
			await fireEvent.click(await retry());
			await vi.waitFor(() => expect(posts).toHaveLength(3));
			await retry();
			expect.soft(atlas.view.container.textContent).toMatch(/reload/i);
			failedWrites.set([]); // Acknowledge is not a receipt.
			expect.soft(reload()).toBe(false);
			await fireEvent.click(await retry());
			await saving;
			expect(reload()).toBe(true);
			return;
		}
		if (action === 'retimed receipt') {
			await historyOf('map-a').create('map-a', { kind: 'paint_stroke', tPosition: 1.25, payloadJsonb: fillStroke() });
			await vi.waitFor(() => expect(reads).toEqual(['map-a', 'map-a']));
			expect(atlas.view.container.textContent).not.toContain('not saved');
			return;
		}
		if (action.startsWith('unconfirmed')) {
			const saving = historyOf('map-a').undo('map-a');
			await atlas.view.findByRole('button', { name: 'Try again' });
			atlas.close();
			await tick();
			expect(liveMap('map-a')).toBeDefined(); // paused save outlives its last window
			const other = open('map-b', windowStore.open('world-map'));
			await vi.waitFor(() => expect(get(historyOf('map-b'))).toEqual(maps['map-b'].events));
			expect(other.view.queryByRole('button', { name: 'Try again' })).toBeNull();
			other.close();
			await tick();
			fail = action.endsWith('fails');
			const again = open('map-a', windowStore.open('world-map'));
			if (fail) {
				await vi.waitFor(() => expect(again.view.container.textContent).toContain('The map could not be refreshed.'));
				fail = false;
			} else await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events));
			const reload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
			expect.soft(reload()).toBe(false);
			await fireEvent.click(await again.view.findByRole('button', { name: 'Try again' }));
			await saving;
			expect(reload()).toBe(true);
			await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events.slice(0, -1)));
			expect(posts).toEqual([posts[0], posts[0], posts[0]]);
			await vi.waitFor(() => expect(reads).toEqual(action.endsWith('fails') ? ['map-a', 'map-b', 'map-a', 'map-a'] : ['map-a', 'map-b', 'map-a']));
			await waitFor(() => expect(again.view.container.textContent).not.toContain('The map could not be refreshed.'));
			expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events.slice(0, -1));
			return;
		}
		if (action === 'rejoin during save') {
			const saving = historyOf('map-a').undo('map-a');
			await vi.waitFor(() => expect(posts).toHaveLength(1));
			atlas.close();
			const again = open('map-a', windowStore.open('world-map'));
			await tick();
			expect(reads).toEqual(['map-a']);
			delayed.resolve();
			await saving;
			await waitFor(() => expect(again.view.getByRole('button', { name: 'Draw region' })).toBeEnabled());
			expect(reads).toEqual(['map-a', 'map-a']);
			expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events.slice(0, -1));
			expect(get(historyOf('map-a').redoStack)).toHaveLength(1);
			return;
		}
		if (action === 'last window') {
			await historyOf('map-a').undo('map-a');
			liveMap('map-a')!.authoredTime = 0;
			atlas.close();
			await tick();
			expect(liveMap('map-a')).toBeUndefined();
			open('map-a', windowStore.open('world-map'));
			await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events));
			expect(reads).toEqual(['map-a', 'map-a']);
			expect(get(historyOf('map-a').redoStack)).toEqual([]);
			expect(liveMap('map-a')!.authoredTime).toBeUndefined();
			return;
		}
		if (action === 'retry') {
			fail = true;
			timeline.change(['first', 'act']);
			await atlas.view.findByRole('button', { name: 'Try again' });
			fail = false;
		}
		if (action === 'during load') await historyOf('map-a').undo('map-a');
		const id = action === 'same map' || action === 'during save' ? 'map-a' : 'map-b';
		const previous = get(historyOf('map-a'));
		const second = open(id, windowStore.open('world-map', 'town'));
		if (id === 'map-b') await vi.waitFor(() => expect(reads.slice(-2)).toEqual(['map-a', id]));
		else await waitFor(() => expect(within(second.view.container).getByRole('button', { name: 'Undo' })).toBeEnabled());
		if (action === 'during load') {
			second.close();
			delayed.resolve();
			await new Promise(resolve => setImmediate(resolve));
			expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events.slice(0, -1));
			expect(get(historyOf('map-a').redoStack)).toHaveLength(1);
			return;
		}
		await vi.waitFor(() => expect(get(historyOf(id))).toEqual(maps[id].events));
		if (id === 'map-a') await new Promise(resolve => setImmediate(resolve));
		expect(get(historyOf('map-a'))).toBe(previous);
		if (action === 'owner after Undo') {
			const button = (name: string) => within(atlas.view.container).getByRole('button', { name });
			await fireEvent.click(button('Undo'));
			await waitFor(() => expect(button('Redo')).toBeEnabled());
			expect(within(second.view.container).getByRole('button', { name: 'Redo' })).toBeDisabled();
			second.close();
			await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events.slice(0, -1)));
			expect(button('Redo')).toBeEnabled();
			await fireEvent.click(button('Redo'));
			await historyOf('map-a').pending;
			expect(posts).toEqual(['undo', 'redo']);
			return;
		}
		if (action === 'retry') {
			await fireEvent.click(atlas.view.getByRole('button', { name: 'Try again' }));
			await vi.waitFor(() => expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events));
			expect(get(liveMap('map-a')!.anchors)).toEqual(maps['map-a'].anchors);
			expect(reads.at(-1)).toBe('map-a');
			return;
		}
		if (action === 'slow return') {
			second.close();
			expect(reads).toEqual(['map-a', 'map-b']);
			atlas.close();
			open('map-a', windowStore.open('world-map'));
			await vi.waitFor(() => expect(reads.at(-1)).toBe('map-a'));
			open('map-b', windowStore.open('world-map', 'town'));
			await vi.waitFor(() => expect(get(historyOf('map-b'))).toEqual(maps['map-b'].events));
			delayed.resolve();
			await new Promise(resolve => setImmediate(resolve));
			expect(historyOf('map-b').loadedMapId).toBe('map-b');
			expect(get(historyOf('map-a'))).toEqual(maps['map-a'].events);
			return;
		}
		if (action === 'during save') {
			const saving = historyOf(id).undo(id);
			await vi.waitFor(() => expect(posts).toHaveLength(1));
			atlas.close();
			delayed.resolve();
			await saving;
			expect(reads).toEqual([id, id]);
			expect(get(historyOf(id))).toEqual(maps[id].events.slice(0, -1));
			expect(get(historyOf(id).redoStack)).toHaveLength(1);
			return;
		}
		await historyOf(id).undo(id);
		const before = get(historyOf(id));
		atlas.close();
		await new Promise(resolve => setImmediate(resolve));
		expect(reads).toEqual(['map-a', id]);
		expect(get(historyOf(id))).toBe(before);
		expect(get(historyOf(id).redoStack)).toHaveLength(1);
	} finally {
		delayed.resolve();
		cleanup();
		timeline.change([]);
	}
});

it.each([['same', 'first'], ['same', 'second'], ['different', 'first'], ['different', 'second']])(
	'Undo with two initially blank windows on %s maps, closing the %s', async (mode, close) => {
	const reads: ReturnType<typeof history>[] = [];
	vi.stubGlobal('Blob', Blob);
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	const db = await createTestDb();
	try {
		const ctx = { db, userId: (await seedTestUser(db)).id };
		timeline.location('town');
		const make = async (name: string) => {
			const response = await createMap(mkEvent(ctx, { body: { name } }));
			return { ...await response.json(), width: 640, height: 480 };
		};
		const right = await make('Atlas'), left = mode === 'same' ? right : await make('Coast');
		const targets: string[] = [];
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			const id = url.split('/')[3];
			const req = mkEvent(ctx, { params: { id }, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (url === '/api/maps') return Response.json(mode === 'same' ? [right] : [right, left]);
			if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
			if (!url.startsWith('/api/maps/')) return Response.json([]);
			if (url === `/api/maps/${id}`) return Response.json({ ...(id === right.id ? right : left), regions: [] });
			if (url.endsWith('/undo')) {
				targets.push(JSON.parse(String(init?.body)).eventId);
				req.request = new Request('http://localhost/', init);
				return undo(req);
			}
			if (url.endsWith('/events')) {
				if (init?.method === 'POST') return record(req);
				const response = history(req);
				reads.push(response);
				return response;
			}
			return Response.json({ rows: [], actOrder: '' });
		});
		await worldMapStore.loadMaps();
		async function open(id: string, windowId: string) {
			const view = render(WorldMap, { props: { windowId, mapTarget: { id } } });
			const button = (name: string) => within(view.container).getByRole('button', { name });
			await waitFor(() => expect(button('Draw region')).toBeEnabled());
			return { undo: button('Undo'), redo: button('Redo'), close() { view.unmount(); windowStore.close(windowId); } };
		}
		const atlas = await open(right.id, 'world-map');
		expect(atlas.undo).toBeDisabled();
		const second = await open(left.id, windowStore.open('world-map', 'town'));
		expect(second.undo).toBeDisabled();
		windowStore.focus('world-map');
		if (mode === 'different') {
			expect.soft(atlas.undo).toBeDisabled();
			await fireEvent.click(atlas.undo);
			await historyOf(right.id).pending;
			expect(targets).toEqual([]);
			expect(document.querySelector('[role="alert"]')).toBeNull();
		} else expect(atlas.undo).toBeDisabled();
		const paint = () => historyOf(right.id).create(right.id, { kind: 'paint_stroke', tPosition: 0, payloadJsonb: fillStroke() });
		const first = await paint(), last = await paint();
		await tick();
		expect.soft(atlas.undo).toBeEnabled();
		atlas.undo.click();
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }));
		await historyOf(right.id).pending;
		expect(targets).toEqual([last.id, first.id]);
		expect(second.undo).toBeDisabled();
		expect(atlas.redo).toBeEnabled();
		expect(second.redo.hasAttribute('disabled')).toBe(mode === 'different');
		if (close === 'first') {
			atlas.close();
			await tick();
			if (mode === 'different') {
				expect(second.undo).toBeDisabled();
				expect(second.redo).toBeDisabled();
				return;
			}
			await fireEvent.click(second.redo);
		} else {
			second.close();
			await waitFor(() => expect(atlas.undo).toBeDisabled());
			await waitFor(() => expect(atlas.redo).toBeEnabled());
			await fireEvent.click(atlas.redo);
		}
		await historyOf(right.id).pending;
		expect(get(historyOf(right.id))).toMatchObject([{ worldMapId: right.id }]);
	} finally {
		cleanup();
		// A warm window is usable while its history GET is still in PGlite.
		await mapEventsStore.pending;
		await Promise.allSettled(reads);
		timeline.change([]);
		worldMapStore.maps.set([]);
		await db.$client.close();
	}
});

it.each([true, false])('unlinking during a paused movement leaves Undo usable (stored: %s)', async stored => {
	vi.stubGlobal('Blob', Blob);
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	const db = await createTestDb();
	try {
		const storyId = (await seedTestUser(db)).id, ctx = { db, userId: storyId };
		const [port, hero] = await db.insert(entities).values([
			{ storyId, type: 'Location', name: 'Harbor' }, { storyId, type: 'Character', name: 'Pilot' }
		]).returning();
		timeline.location(port.id);
		const map = await (await createMap(mkEvent(ctx, { body: { name: 'Atlas', locationId: port.id } }))).json();
		const id = map.id, params = { id }, placement = crypto.randomUUID();
		await db.insert(mapPlacements).values({ id: placement, storyId, mapId: id, locationId: port.id, placeableId: hero.id, x: 0, y: 0 });
		const prior = await (await record(mkEvent(ctx, { params, body: { kind: 'paint_stroke', tPosition: 0, payloadJsonb: fillStroke() } }))).json();
		const attempts: string[] = [];
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			const req = mkEvent(ctx, { params, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (url === '/api/maps') return Response.json([{ ...map, width: 640, height: 480 }]);
			if (!url.startsWith('/api/maps/') && !url.startsWith('/api/factions')) return Response.json([]);
			if (url === `/api/maps/${id}`) return init?.method === 'PATCH' ? updateMap(req) : Response.json({ ...map, regions: [] });
			if (url.endsWith('/undo')) { req.request = new Request('http://localhost/', init); return undo(req); }
			if (!url.endsWith('/events')) return Response.json({ rows: [], actOrder: '' });
			if (init?.method !== 'POST') return history(req);
			if (attempts.push(String(init.body)) <= 2) {
				if (stored) await record(req);
				throw new TypeError('offline');
			}
			try { return await record(req); } catch (err) {
				if (!isHttpError(err)) throw err;
				return Response.json(err.body, { status: err.status });
			}
		});
		await worldMapStore.loadMaps();
		const view = render(WorldMap, { props: { windowId: 'world-map', mapTarget: { id } } });
		const button = () => view.getByRole('button', { name: 'Undo' });
		await waitFor(() => expect(button()).toBeEnabled());
		const move = historyOf(id).create(id, { kind: 'move_entity', tPosition: 0,
			payloadJsonb: { placement_id: placement, position: { x: 0.3, y: 0.6 }, tween: 'ease_in_out' } });
		const retry = await view.findByRole('button', { name: 'Try again' });
		const menu = view.getByRole('combobox', { name: 'Linked location' });
		expect(menu).toHaveValue(port.id);
		expect(menu).toBeEnabled();
		await fireEvent.change(menu, { target: { value: '' } });
		await vi.waitFor(() => expect(get(worldMapStore.maps).find(m => m.id === id)?.locationId).toBeNull());
		const outcome = stored ? expect(move).resolves.toMatchObject({ kind: 'move_entity' })
			: expect(move).rejects.toMatchObject({ status: 400 });
		await fireEvent.click(retry);
		await outcome;
		expect(attempts).toEqual([attempts[0], attempts[0], attempts[0]]);
		await waitFor(() => expect(button()).toBeEnabled());
		await fireEvent.click(button());
		await mapEventsStore.pending;
		expect((await (await history(mkEvent(ctx, { params }))).json()).rows).toMatchObject(stored ? [{ id: prior.id }] : []);
	} finally {
		cleanup();
		timeline.change([]);
		worldMapStore.maps.set([]);
		await db.$client.close();
	}
});

it('warns from the first map command until the last queue drains, not for reads', async () => {
	const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
	const geometry = Promise.withResolvers<void>();
	const loading = Promise.withResolvers<void>();
	const paint = { kind: 'paint_cells', tPosition: 0, payloadJsonb: { cells: [grass] } } as const;
	let outcome = 'ok';
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (!init?.method) {
			await loading.promise;
			return Response.json({ rows: url.endsWith('/events') ? maps['map-a'].events : [] });
		}
		if (init.method === 'PATCH') await geometry.promise;
		if (init.method === 'DELETE') return new Response(null, { status: 204 });
		if (outcome === 'lost') throw new TypeError('offline');
		if (outcome === 'refused') return Response.json({ message: 'Gone' }, { status: 404 });
		if (url.endsWith('/undo')) return Response.json([{ ...maps['map-a'].events.at(-1), id: JSON.parse(String(init.body)).eventId }]);
		return Response.json({ ...JSON.parse(String(init.body)), worldMapId: url.split('/')[3] });
	});
	const read = mapEventsStore.load('map-a');
	expect(warns()).toBe(false);
	loading.resolve();
	await read;
	for (const send of [() => mapEventsStore.undo('map-a'), () => mapEventsStore.redo('map-a'),
		() => mapAnchorsStore.create('map-a', { tPosition: 1 }), () => mapEventsStore.create('map-a', paint)]) {
		const writing = send();
		expect.soft(warns()).toBe(true);
		expect.soft(hasUnconfirmedMaps()).toBe(false);
		await writing;
		expect(warns()).toBe(false);
	}
	const resize = worldMapStore.updateMap('map-b', { width: 640 });
	const stroke = mapEventsStore.create('map-a', paint);
	const queued = mapEventsStore.undo('map-a');
	const leave = vi.fn();
	const draining = flushPendingWrites().then(leave);
	windowStore.close('world-map');
	await stroke;
	expect.soft(warns()).toBe(true);
	await queued;
	expect.soft(warns()).toBe(true);
	expect.soft(leave).not.toHaveBeenCalled();
	geometry.resolve();
	await Promise.all([resize, draining]);
	expect(leave).toHaveBeenCalledOnce();
	expect(warns()).toBe(false);
	outcome = 'refused';
	const refused = Promise.allSettled([mapEventsStore.create('map-a', paint), mapEventsStore.undo('map-a')]);
	expect.soft(warns()).toBe(true);
	expect((await refused).map(r => r.status)).toEqual(['rejected', 'rejected']);
	expect(warns()).toBe(false);
	outcome = 'lost';
	const lost = mapEventsStore.create('map-a', paint);
	await vi.waitFor(() => expect(get(mapRetries).has('map-a')).toBe(true));
	expect(warns()).toBe(true);
	outcome = 'refused';
	const rejected = expect(lost).rejects.toThrow('Gone');
	await worldMapStore.deleteMap('map-a');
	await rejected;
	expect(warns()).toBe(false);
});

it('closing a window cannot stall another map’s paint behind a geometry GET', async () => {
	const geometry = Promise.withResolvers<void>();
	const sent = vi.fn();
	let stall = false;
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/maps') return Response.json(Object.keys(maps).map((id) => ({ id, name: id, locationId: null })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , map, part] = url.split('/');
		if (!part && stall) await geometry.promise;
		if (init?.method === 'POST' && part === 'events') {
			sent(map);
			return Response.json({ ...maps['map-b'].events[0], id: JSON.parse(String(init.body)).id }, { status: 201 });
		}
		const data = maps[map as MapId];
		return Response.json(part ? { rows: part === 'anchors' ? data.anchors : data.events } : data);
	});
	async function open(id: MapId, windowId: string) {
		const view = render(WorldMap, { props: { windowId, mapTarget: { id } } });
		await waitFor(() => expect(view.container.querySelector('.map-loading-overlay')).toBeNull());
		await waitFor(() => expect(get(historyOf(id))).toEqual(maps[id].events));
		return { id, windowId, view };
	}
	await open('map-a', 'world-map');
	const second = await open('map-b', windowStore.open('world-map', 'town'));
	stall = true;
	second.view.unmount();
	await tick();
	windowStore.close(second.windowId);
	await tick();
	await tick();
	const loading = worldMapStore.loadMapRegions('map-a');
	const paint = mapEventsStore.create('map-b', { kind: 'paint_cells', tPosition: 2.75, payloadJsonb: { cells: [grass] } });
	try {
		await vi.waitFor(() => expect(sent).toHaveBeenCalledWith('map-b'));
	} finally {
		geometry.resolve();
		await Promise.all([loading, paint]);
	}
});

it.each(['story write', 'brush command between chunks'])('only a pending map command blocks snapshots: %s', async (kind) => {
	const chunk = Promise.withResolvers<void>();
	const cell = { kind: 'paint_cells', tPosition: 0, payloadJsonb: { cells: [grass] } } as const;
	vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
		await chunk.promise;
		return Response.json({ ...maps['map-b'].events[0], id: JSON.parse(String(init.body)).id });
	});
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const task = kind === 'story write' ? trackWrite(chunk.promise) : mapEventsStore.createCommand('map-b', [cell, cell]);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	chunk.resolve();
	await task;
	if (kind === 'story write') {
		expect(save).toHaveBeenCalledOnce();
		return;
	}
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain('Still saving your changes. Try again in a moment.');
});

it('waits for the last write before confirming an uncertain list on its own map', async () => {
	const fetch = vi.fn(async (id: string) => [id]);
	const install = vi.fn();
	const list = mapPart(fetch, install);
	await list.load('atlas');
	const held = Promise.withResolvers<void>();
	const saving = list.write(() => held.promise)();
	await expect(list.write(async () => { throw new Error('offline'); })()).rejects.toThrow('offline');
	const safe = list.confirm('atlas');
	expect(fetch).toHaveBeenCalledTimes(1);
	held.resolve();
	await saving;
	expect(await safe).toBe(true);
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(install).toHaveBeenLastCalledWith('atlas', ['atlas']);
});
