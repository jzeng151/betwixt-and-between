import { EventEmitter } from 'node:events';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import RegionLayer from '$lib/features/map/PixiRegionLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import { factions } from '$lib/features/map/factions-store.js';
import { mapEventsStore } from '$lib/features/map/map-events-store.js';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { projectState, type ProjectionEvent, type RenderedState } from '$lib/features/map/projection.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';
import { fillStroke } from '../helpers/map-test-harness.js';

vi.mock('$lib/stores/entities.js', async () => {
	const { readable } = await import('svelte/store');
	return { entities: readable([
		{ type: 'Act', id: 'act', name: 'Crossing' },
		{ type: 'Scene', parentId: 'act', name: 'Departure', position: 0 },
		{ type: 'Scene', parentId: 'act', name: 'Landfall', position: 1 }
	]) };
});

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
const events: ProjectionEvent[] = [
	{ id: 'a', tPosition: 1, kind: 'paint_cells', payloadJsonb: { cells: [grass] } },
	{ id: 'b', tPosition: 2.25, kind: 'paint_cells', payloadJsonb: { cells: [erased, { ...grass, x: 2 }] } },
	{ id: 'c', tPosition: 2.25, kind: 'paint_stroke', payloadJsonb: fillStroke() },
	{ id: 'd', tPosition: 2.25, kind: 'paint_stroke', payloadJsonb: fillStroke({ mode: 'erase', textureKey: undefined }) },
	{ id: 'e', tPosition: 2.25, kind: 'transfer_region', payloadJsonb: { region_id: region.id, new_faction_id: 'blue' } }
].map((event) => ({ ...event, createdAt: '2026-01-02' }));

async function openMap(renderedState: RenderedState) {
	const viewport = Object.assign(new EventEmitter(), { addChild() {} });
	const view = render(RegionLayer, {
		props: { regions: [region], renderedState, mapId: region.mapId },
		context: new Map([[PIXI_STAGE_CONTEXT, { viewport, app: {} }]])
	});
	await waitFor(() => expect(viewport.listenerCount('rightclick')).toBe(1));
	async function snapshot() {
		viewport.emit('rightclick', { getLocalPosition: () => ({ x: 50, y: 50 }) });
		await fireEvent.click(await view.findByText('Snapshot world state here'));
	}
	return { view, viewport, snapshot };
}

afterEach(() => {
	cleanup();
	playhead.dismiss();
	factions.reset();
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
