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

async function openMap(picture: RenderedState | ReturnType<typeof windowProps>) {
	const viewport = Object.assign(new EventEmitter(), { addChild() {} });
	const view = render(RegionLayer, {
		props: 'mapId' in picture ? picture : {
			regions: [region], renderedState: picture, mapId: region.mapId,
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

it.each([0, 1, 1.5])('saves the shown frame at %s instead of later history', async (t) => {
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	if (t !== 0) playhead.scrubTo(t);
	const history = t === 0 ? [{ ...events[0], tPosition: 0 }, ...events] : events;
	const { view, snapshot } = await openMap(projectState(t, [baseline], history, ctx));
	await snapshot();
	expect(save.mock.calls[0][1]).toMatchObject({ tPosition: t, stateJsonb: { cells: [grass], strokes: [] } });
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

// The old recovery could read before a stroke committed, deliver after it,
// and then save the empty picture. A click must not issue even a GET.
it.each(['pending stroke', 'same map twice, blank events first', 'geometry in flight'])(
	'leaves both windows alone: %s', async (scenario) => {
		windowStore.open('world-map', 'town');
		playhead.scrubTo(2.25);
		const paint = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			if (init?.method === 'POST') {
				await paint.promise;
				return Response.json(maps['map-a'].events[0], { status: 201 });
			}
			const rows = url.endsWith('anchors') ? (url.includes('map-b') ? maps['map-b'].anchors : [baseline]) : [];
			if (!url.endsWith('map-b/events')) await read.promise;
			return Response.json({ regions: [region], rows });
		});
		vi.stubGlobal('fetch', fetch);
		const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
		mapEventsStore.applyPrefetched('map-a', scenario === 'pending stroke' ? [] : maps['map-a'].events);
		const post = scenario === 'pending stroke' && mapEventsStore.create('map-a', {
			kind: 'paint_stroke', tPosition: 2.25, payloadJsonb: fillStroke()
		});
		const geometry = scenario === 'geometry in flight' && worldMapStore.loadMapRegions('map-b');
		const anchors = scenario.startsWith('same map') && mapAnchorsStore.load('map-b');
		if (anchors) await mapEventsStore.load('map-b');
		else mapAnchorsStore.applyPrefetched('map-b', maps['map-b'].anchors);
		const { snapshot, view } = await openMap(windowProps('map-a'));
		fetch.mockClear();
		await snapshot();
		paint.resolve();
		await post;
		read.resolve();
		await anchors;
		if (geometry) expect((await geometry).status).toBe('loaded');
		await view.rerender(windowProps('map-a'));
		await snapshot();
		expect(save).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(view.getByRole('alert').textContent).toContain('Close the other map window, then save the snapshot.');
	}
);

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
	['reordered JSON keys', { ...baseline.stateJsonb, cells: [grass], strokes: [fillStroke()],
		regions: [{ polygon: region.polygon, locationId: 'town', faction_id: null, region_id: region.id }] }],
	['missing strokes', { regions: baseline.stateJsonb.regions, artifacts: [], chains: [], cells: [grass] }],
	['missing owner and location', { regions: [{ region_id: region.id, polygon: region.polygon }] }],
	['missing all optional lists', {}]
])('recognizes a stored snapshot with %s as already saved', async (_, stateJsonb) => {
	const saved: MapAnchor = { ...baseline, tPosition: 2.25, stateJsonb };
	mapAnchorsStore.applyPrefetched(region.mapId, [saved]);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const regions = saved.stateJsonb.regions?.map((r) => ({ ...region, locationId: r.locationId ?? null })) ?? [];
	worldMapStore.applyPrefetchedRegions(region.mapId, regions);
	const { view, snapshot } = await openMap(windowProps('map-a'));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.queryByRole('alert')).toBeNull();
	expect(view.getByRole('status').textContent).toContain('already saved for story time 2.25');
});

it.each([
	['map-a', 'map-b', null, true], ['map-b', 'map-a', 3, false],
	['map-b', 'map-a', null, true], ['map-a', 'map-b', 3, false], ['map-a', 'map-a', null, false]
] as const)('reloads once after writes: %s then %s, playhead %s, close first %s', async (first, second, t, closeFirst) => {
	if (t !== null) playhead.scrubTo(t);
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('fetch', async (url: string) => {
		if (url === '/api/maps') return Response.json(Object.keys(maps).map((id) => ({ id, name: id, locationId: null })));
		if (url.startsWith('/api/factions')) return Response.json({ rows: [] });
		if (!url.startsWith('/api/maps/')) return Response.json([]);
		const [, , , map, part] = url.split('/');
		const data = maps[map as MapId];
		return Response.json(part ? { rows: part === 'anchors' ? data.anchors : data.events } : data);
	});
	const loads = vi.spyOn(mapEventsStore, 'load');
	async function open(id: MapId, windowId: string) {
		const view = render(WorldMap, { props: { windowId, mapTarget: { id } } });
		await waitFor(() => expect(view.container.querySelector('.map-loading-overlay')).toBeNull());
		await waitFor(() => expect(get(mapEventsStore)).toEqual(maps[id].events));
		return { id, windowId, view };
	}
	const one = await open(first, 'world-map');
	const two = await open(second, windowStore.open('world-map', 'town'));
	const [close, keep] = closeFirst ? [one, two] : [two, one];
	const save = Promise.withResolvers<void>();
	const write = trackWrite(save.promise.then(() => { if (closeFirst) throw new Error('Not saved'); }));
	if (t === null) windowStore.minimize(close.windowId);
	close.view.unmount();
	await tick();
	windowStore.close(close.windowId);
	await tick();
	expect(loads).toHaveBeenCalledTimes(2);
	expect(keep.view.container.querySelector('.map-loading-overlay')).not.toBeNull();
	save.resolve();
	await write.catch(() => {});
	await waitFor(() => expect(keep.view.container.querySelector('.map-loading-overlay')).toBeNull());
	expect(loads).toHaveBeenCalledTimes(3);
	const props = windowProps(keep.id);
	expect(props.snapshotHistory).toEqual({ anchors: maps[keep.id].anchors, events: maps[keep.id].events });
	expect(props.regions).toEqual(maps[keep.id].regions);
	const create = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	await (await openMap(props)).snapshot();
	const [mapId, saved] = create.mock.calls[0];
	expect(mapId).toBe(keep.id);
	expect(saved.tPosition).toBe(t ?? (mapId === 'map-a' ? 2.25 : 2.75));
	expect(saved.stateJsonb.cells).toEqual(mapId === 'map-a' ? [] : [grass]);
	expect(saved.stateJsonb.strokes).toHaveLength(mapId === 'map-a' ? 2 : 0);
	expect(saved.stateJsonb.regions?.map((r) => r.faction_id)).toEqual(mapId === 'map-a' ? ['blue'] : []);
});

it.each(['story write', 'brush command between chunks'])('refuses a pending %s', async (kind) => {
	const chunk = Promise.withResolvers<void>();
	const cell = { kind: 'paint_cells', tPosition: 0, payloadJsonb: { cells: [grass] } } as const;
	vi.stubGlobal('fetch', async () => ({ ok: true, json: () => chunk.promise.then(() => maps['map-b'].events[0]) }));
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const task = kind === 'story write' ? trackWrite(chunk.promise) : mapEventsStore.createCommand('map-b', [cell, cell]);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	chunk.resolve();
	await task;
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain('Still saving your changes. Try again in a moment.');
});

it.each(['minimized window', 'missing anchors', 'foreign anchors'])('blocks a snapshot with %s', async (reason) => {
	if (reason === 'minimized window') windowStore.minimize(windowStore.open('world-map', 'town'));
	else mapAnchorsStore.applyPrefetched('map-a', reason === 'missing anchors' ? [] : maps['map-b'].anchors);
	const save = vi.spyOn(mapAnchorsStore, 'create').mockResolvedValue(baseline);
	const { snapshot, view } = await openMap(projectState(2.25, [baseline], events, ctx));
	await snapshot();
	expect(save).not.toHaveBeenCalled();
	expect(view.getByRole('alert').textContent).toContain(reason === 'minimized window' ? 'Close the other map window' : 'still loading');
});
