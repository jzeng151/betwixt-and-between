import { EventEmitter } from 'node:events';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import RegionLayer from '$lib/features/map/PixiRegionLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { projectState, type ProjectionEvent, type RenderedState } from '$lib/features/map/projection.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';
import { fillStroke } from '../helpers/map-test-harness.js';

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
	return { view, snapshot };
}

afterEach(() => {
	cleanup();
	playhead.dismiss();
	mapAnchorsStore.reset();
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
