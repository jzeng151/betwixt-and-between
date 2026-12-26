import { EventEmitter } from 'node:events';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorldMap from '$lib/features/map/WorldMap.svelte';
import RegionLayer from '$lib/features/map/PixiRegionLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import { mapRegions, worldMapStore } from '$lib/features/map/store.js';
import { factions } from '$lib/features/map/factions-store.js';
import { mapEventsStore } from '$lib/features/map/map-events-store.js';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { projectState, type ProjectionEvent, type RenderedState } from '$lib/features/map/projection.js';
import * as story from '$lib/story-structure.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';
import { windowStore } from '$lib/os/windows-store.js';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';
import { fillStroke } from '../helpers/map-test-harness.js';

vi.mock('$lib/stores/entities.js', async () => {
	const { readable } = await import('svelte/store');
	return { entities: readable([
		{ type: 'Act', id: 'act', name: 'Crossing' },
		{ type: 'Scene', parentId: 'act', name: 'Departure', position: 0 },
		{ type: 'Scene', parentId: 'act', name: 'Landfall', position: 1 }
	]) };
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

async function openMap(renderedState: RenderedState, props?: ReturnType<typeof windowProps>) {
	const viewport = Object.assign(new EventEmitter(), { addChild() {} });
	const view = render(RegionLayer, {
		props: props ?? {
			regions: [region], renderedState, mapId: region.mapId,
			snapshotHistory: { anchors: get(mapAnchorsStore), events: get(mapEventsStore) }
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

it.each([-Infinity, -Number.MAX_VALUE])('reloading an idle snapshot preserves earlier and latest art (baseline %s)', async (tPosition) => {
	// The old baseline crosses the JSON boundary as null; a finite one sorts before zero.
	const rows: MapAnchor[] = [{ ...baseline, tPosition }];
	vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return Response.json({ rows, next_cursor: null });
		const saved = { ...baseline, id: 'snapshot', ...JSON.parse(String(init.body)) };
		rows.push(saved);
		return Response.json(saved, { status: 201 });
	});
	await mapAnchorsStore.load(region.mapId);
	const picture = (t: number) => projectState(t, get(mapAnchorsStore), events, ctx);
	const before = [0, 0.5, 1, 2.249, 2.25, 3].map(picture);
	const latest = picture(2.25);
	expect(latest.cells).toEqual([erased, { ...grass, x: 2 }]);
	expect(latest.strokes.map((s) => s.mode)).toEqual(['fill', 'erase']);
	expect(latest.regions[0].factionId).toBe('blue');
	const { view, snapshot } = await openMap(latest);
	await snapshot();
	await view.findByRole('status');
	mapAnchorsStore.reset();
	await mapAnchorsStore.load(region.mapId);
	expect(get(mapAnchorsStore)).toHaveLength(2);
	for (const frame of before) expect(picture(frame.tPosition)).toEqual(frame);
	expect(rows[1].tPosition).toBe(2.25);
	expect(rows[1].stateJsonb.regions).toEqual([{ ...baseline.stateJsonb.regions[0], faction_id: 'blue' }]);
});

it.each([-Infinity, -Number.MAX_VALUE, -1, NaN, Infinity])('saves a snapshot at the story start for %s', async (t) => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const history = t === -1 ? [{ ...events[0], tPosition: -1 }] : [];
	const { snapshot, view } = await openMap(projectState(t, [], history, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, expect.objectContaining({ tPosition: 0 }));
	if (t === -1) expect(save.mock.calls[0][1].stateJsonb.cells).toEqual([grass]);
	expect(view.getByRole('status').textContent).toContain('story start');
});

it('uses the last idle paint shown even when the map has later history', async () => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const history = [{ ...events[0], tPosition: 0 }, ...events];
	const { snapshot } = await openMap(projectState(0, [baseline], history, ctx));
	await snapshot();
	expect(save.mock.calls[0][1]).toMatchObject({ tPosition: 0, stateJsonb: { cells: [grass], strokes: [] } });
});

it('saves the active playhead frame rather than the latest art', async () => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	playhead.scrubTo(1.5);
	const { snapshot } = await openMap(projectState(1.5, [baseline], events, ctx));
	await snapshot();
	expect(save.mock.calls[0][1]).toMatchObject({ tPosition: 1.5, stateJsonb: { cells: [grass], strokes: [] } });
});

it.each(['playhead', 'map'] as const)('keeps the original snapshot when the %s changes mid-save', async (change) => {
	let finish!: (row: MapAnchor) => void;
	const response = new Promise<MapAnchor>((resolve) => { finish = resolve; });
	const save = vi.spyOn(mapAnchorsStore, 'create').mockReturnValue(response);
	const { view, snapshot } = await openMap(projectState(0.75, [baseline], events, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, expect.objectContaining({ tPosition: 0.75 }));
	if (change === 'map') {
		await view.rerender({ mapId: 'map-b', regions: [], renderedState: null });
	} else {
		playhead.scrubTo(0);
		await view.rerender({ mapId: region.mapId, regions: [region], renderedState: projectState(0, [baseline], events, ctx) });
	}
	finish({ ...baseline, tPosition: 0.75 });
	await response;
	await tick();
	if (change === 'map') expect(view.queryByRole('status')).toBeNull();
	else expect(view.getByRole('status').textContent).toContain('Crossing · Scene 2: Landfall');
});

it('recognizes the same picture after JSON key reordering without sending a duplicate write', async () => {
	const saved = { ...baseline, tPosition: 2.25, stateJsonb: {
		...baseline.stateJsonb, cells: [grass], strokes: [fillStroke()],
		regions: [{ polygon: region.polygon, locationId: 'town', faction_id: null, region_id: region.id }]
	} };
	mapAnchorsStore.applyPrefetched(region.mapId, [saved]);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const { view, snapshot } = await openMap(projectState(2.25, [saved], events, ctx));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('status').textContent).toContain('already saved for story time 2.25');
});

it('keeps a different snapshot and points to the Timeline instead of overwriting it', async () => {
	const saved = { ...baseline, tPosition: 2.25 };
	mapAnchorsStore.applyPrefetched(region.mapId, [saved]);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const { view, snapshot } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toMatch(/story time 2.25.*different moment.*Timeline/);
	expect(view.queryByRole('status')).toBeNull();
});

it('still saves an authored snapshot over an automatic checkpoint', async () => {
	const checkpoint = { ...baseline, tPosition: 2.25, isSynthetic: true };
	mapAnchorsStore.applyPrefetched(region.mapId, [checkpoint]);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const { snapshot } = await openMap(projectState(2.25, [checkpoint], events, ctx));
	await snapshot();
	expect(save).toHaveBeenCalledWith(region.mapId, expect.objectContaining({ tPosition: 2.25 }));
});

it('does not claim success if another writer took that moment first', async () => {
	vi.spyOn(mapAnchorsStore, 'create').mockRejectedValue(new Error('An anchor already exists at this t_position'));
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(view.getByRole('alert').textContent).toMatch(/story time 2.25.*different moment.*Timeline/);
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

function windowProps(mapId: MapId) {
	const anchors = get(mapAnchorsStore);
	const rows = get(mapEventsStore);
	const regions = get(mapRegions).filter((r) => r.mapId === mapId);
	const t = get(playhead) ?? Math.max(...[...anchors, ...rows].map((r) => r.tPosition));
	return {
		mapId, regions, snapshotHistory: { anchors, events: rows },
		renderedState: projectState(t, anchors, rows, { ...ctx, allowedRegions: new Set(regions.map((r) => r.id)) })
	};
}

function gate() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => { release = resolve; });
	return { wait, release };
}

it('does not read stale history over a pending stroke or save it on retry', async () => {
	windowStore.open('world-map', 'town');
	playhead.scrubTo(2.25);
	const paint = gate(), read = gate();
	const rows: typeof maps['map-a']['events'] = [];
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST') {
			await paint.wait;
			rows.push(maps['map-a'].events[0]);
			return Response.json(rows[0], { status: 201 });
		}
		const before = Response.json(url.endsWith('events') ? { rows } : url.endsWith('anchors') ? { rows: [baseline] } : { regions: [region] });
		await read.wait;
		return before;
	});
	vi.stubGlobal('fetch', fetch);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	mapEventsStore.applyPrefetched('map-a', []);
	const post = mapEventsStore.create('map-a', { kind: 'paint_stroke', tPosition: 2.25, payloadJsonb: fillStroke() });
	await tick();
	mapAnchorsStore.applyPrefetched('map-b', maps['map-b'].anchors);
	const props = windowProps('map-a');
	const { view, snapshot } = await openMap(props.renderedState, props);
	await snapshot();
	paint.release();
	await post;
	read.release();
	await view.findByRole('alert');
	await view.rerender(windowProps('map-a'));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledTimes(1);
});

it('blocks the same map twice when blank events arrive before the new anchors', async () => {
	windowStore.open('world-map', 'town');
	worldMapStore.applyPrefetchedRegions('map-a', [region]);
	mapEventsStore.applyPrefetched('map-a', maps['map-a'].events);
	const loading = gate();
	vi.stubGlobal('fetch', async (url: string) => {
		if (url.endsWith('anchors')) await loading.wait;
		return Response.json({ rows: url.endsWith('events') ? [] : maps['map-b'].anchors });
	});
	const anchors = mapAnchorsStore.load('map-b');
	await mapEventsStore.load('map-b');
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const props = windowProps('map-a');
	const { snapshot } = await openMap(props.renderedState, props);
	await snapshot();
	loading.release();
	await anchors;
	expect(save).not.toHaveBeenCalled();
});

it('leaves the second window’s geometry load alone', async () => {
	windowStore.open('world-map', 'town');
	const loading = gate();
	vi.stubGlobal('fetch', async (url: string) => {
		if (url.endsWith('map-b')) await loading.wait;
		return Response.json({ regions: [], rows: [baseline] });
	});
	const geometry = worldMapStore.loadMapRegions('map-b');
	mapAnchorsStore.applyPrefetched('map-b', maps['map-b'].anchors);
	const props = windowProps('map-a');
	const { snapshot, view } = await openMap(props.renderedState, props);
	await snapshot();
	await view.findByRole('alert');
	loading.release();
	expect((await geometry).status).toBe('loaded');
});

it('saves once and shows one message for two fast clicks', async () => {
	let finish!: (row: MapAnchor) => void;
	const response = new Promise<MapAnchor>((resolve) => { finish = resolve; });
	const save = vi.spyOn(mapAnchorsStore, 'create').mockReturnValueOnce(response)
		.mockRejectedValueOnce(new Error('An anchor already exists at this t_position'));
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	await snapshot();
	finish(baseline);
	await response;
	await tick();
	expect(save).toHaveBeenCalledTimes(1);
	expect(view.queryByRole('alert')).toBeNull();
	expect(view.getAllByRole('status')).toHaveLength(1);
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

it.each<[string, MapAnchor['stateJsonb']]>([
	['strokes', { regions: baseline.stateJsonb.regions, artifacts: [], chains: [], cells: [grass] }],
	['owner and location', { regions: [{ region_id: region.id, polygon: region.polygon }] }],
	['all optional lists', {}]
])('recognizes a stored snapshot missing %s as already saved', async (_, stateJsonb) => {
	const saved: MapAnchor = { ...baseline, tPosition: 2.25, stateJsonb };
	mapAnchorsStore.applyPrefetched(region.mapId, [saved]);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const regions = saved.stateJsonb.regions?.map((r) => ({ ...region, locationId: r.locationId ?? null })) ?? [];
	worldMapStore.applyPrefetchedRegions(region.mapId, regions);
	const props = windowProps('map-a');
	const { view, snapshot } = await openMap(props.renderedState, props);
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.queryByRole('alert')).toBeNull();
	expect(view.getByRole('status').textContent).toContain('already saved');
});

it('offers a possible next step for an idle clash without acts', async () => {
	vi.spyOn(story, 'getActs').mockReturnValue([]);
	vi.spyOn(mapAnchorsStore, 'create').mockRejectedValue(new Error('An anchor already exists at this t_position'));
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	const message = view.getByRole('alert').textContent;
	expect(message).not.toContain('Timeline');
	expect(message).toMatch(/already exists.*add an act/i);
});

it('names the exact story end in the confirmation', async () => {
	vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	playhead.scrubTo(1);
	const { snapshot, view } = await openMap(projectState(1, [baseline], events, ctx));
	await snapshot();
	expect(view.getByRole('status').textContent).toContain('Snapshot saved for the story end');
});

it('counts a minimized second map', async () => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const other = windowStore.open('world-map', 'town');
	windowStore.minimize(other);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain('Close the other map window, then save the snapshot.');
});

it('refuses a pending story write', async () => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	const pending = gate();
	const task = trackWrite(pending.wait);
	await snapshot();
	pending.release();
	await task;
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain('Still saving your changes. Try again in a moment.');
});

it.each([
	['map-a', 'map-b', null, true], ['map-b', 'map-a', 3, false],
	['map-b', 'map-a', null, true], ['map-a', 'map-b', 3, false]
] as const)('reloads only the remaining map after writes: %s then %s, playhead %s, close first %s', async (first, second, t, closeFirst) => {
	if (t !== null) playhead.scrubTo(t);
	const other = windowStore.open('world-map', 'town');
	const id = closeFirst ? second : first;
	const keep = closeFirst ? other : 'world-map';
	const close = closeFirst ? 'world-map' : other;
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string) => {
		if (url === '/api/maps') return Response.json([first, second].map((id) => ({ id, name: id, locationId: null })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , map, part] = url.split('/');
		const data = maps[map as MapId];
		return Response.json(part ? { rows: part === 'anchors' ? data.anchors : data.events } : data);
	});
	const loads = vi.spyOn(mapEventsStore, 'load');
	const view = render(WorldMap, { props: { windowId: keep, mapTarget: { id } } });
	await waitFor(() => expect(get(mapEventsStore)).toEqual(maps[id].events));
	const save = gate();
	const write = trackWrite(save.wait.then(() => { if (closeFirst) throw new Error('Not saved'); }));
	windowStore.minimize(close);
	await tick();
	windowStore.close(close);
	await tick();
	expect(loads).toHaveBeenCalledTimes(1);
	save.release();
	await write.catch(() => {});
	await waitFor(() => expect(loads).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(view.container.querySelector('.map-loading-overlay')).toBeNull());
	expect(loads).toHaveBeenLastCalledWith(id);
});

it('refuses a snapshot between chunks of another map’s brush command', async () => {
	const chunk = gate();
	const cell = { kind: 'paint_cells', tPosition: 0, payloadJsonb: { cells: [grass] } } as const;
	vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => {
		await chunk.wait;
		return maps['map-b'].events[0];
	} }));
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const post = mapEventsStore.createCommand('map-b', [cell, cell]);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	chunk.release();
	await post;
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain('Still saving your changes. Try again in a moment.');
});
