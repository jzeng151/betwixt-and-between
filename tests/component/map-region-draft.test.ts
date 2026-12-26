import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import WorldMap from '$lib/features/map/WorldMap.svelte';
import { entities } from '$lib/stores/entities.js';
import { mapEventsStore } from '$lib/features/map/map-events-store.js';
import { worldMaps, worldMapStore } from '$lib/features/map/store.js';

// Keep the real World Map, region dialog and stores; drive the two canvas callbacks without WebGL.
let draw: (polygon: number[][]) => void;
let edit: (id: string) => void;
vi.mock('$lib/features/map/PixiStage.svelte', () => ({
	default: (anchor: Node, props: { children: (anchor: Node) => void }) => props.children(anchor)
}));
vi.mock('$lib/features/map/PixiPolygonDraw.svelte', () => ({
	default: (_: Node, props: { onCommit: typeof draw }) => { draw = props.onCommit; }
}));
vi.mock('$lib/features/map/PixiRegionLayer.svelte', () => ({
	default: (_: Node, props: { onEditRegion: typeof edit }) => { edit = props.onEditRegion; }
}));
vi.mock('$lib/features/map/PixiBackgroundLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiGridLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiTerrainLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiTerrainTileLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiArtLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiFreeformBrushLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiWaterLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiCausalEdgeLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiPunctuationLayer.svelte', () => ({ default: () => ({ clearCaption() {} }) }));
vi.mock('$lib/features/map/PixiCameraLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiPlacementLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/PixiBrushLayer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/features/map/MapSidebar.svelte', () => ({ default: () => {} }));

const polygon = [[0, 0], [0, 60], [60, 60]];
afterEach(() => {
	cleanup();
	worldMaps.set([]);
	vi.unstubAllGlobals();
});

async function setup() {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	const maps = ['A', 'B'].map(id => ({ id, name: id, width: 120, height: 120, locationId: null }));
	const region = { id: 'r', mapId: 'A', locationId: 'port', polygon };
	const data = { regions: [region], intervals: [] as object[] };
	const writes: { url: string; body: object }[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method && init.method !== 'GET') {
			const body = JSON.parse(String(init.body));
			writes.push({ url, body });
			return Response.json({ ...region, ...body });
		}
		if (url === '/api/entities') return Response.json([
			{ id: 'port', type: 'Location', name: 'Port' }, { id: 'act', type: 'Act', name: 'Voyage' },
			{ id: 's', type: 'Scene', name: 'Landing', parentId: 'act' }
		]);
		if (url === '/api/maps') return Response.json(maps);
		if (url === '/api/maps/A') return Response.json({ ...maps[0], regions: data.regions });
		if (url === '/api/maps/B') return Response.json({ ...maps[1], regions: [] });
		if (url === '/api/intervals') return Response.json(data.intervals);
		return Response.json(/anchors|events|factions/.test(url) ? { rows: [] } : []);
	});
	await Promise.all([entities.load(), worldMapStore.loadMaps()]);
	const view = render(WorldMap, { mapTarget: { id: 'A' } });
	const drawButton = () => view.getByRole('button', { name: 'Draw region' });
	await waitFor(() => expect(drawButton()).toBeEnabled());
	async function visit(id: string) {
		await view.rerender({ mapTarget: { id } });
		await waitFor(() => expect(view.getByLabelText('Active map')).toHaveValue(id));
		await waitFor(() => expect(view.container.querySelector('.map-loading-overlay')).toBeNull());
	}
	return { view, visit, drawButton, data, writes };
}

it('keeps the polygon, typed name and selections on the original map across a Whiteboard jump', async () => {
	const { view, visit, drawButton, writes } = await setup();
	await fireEvent.click(drawButton());
	draw(polygon);
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'New Region' }));
	await fireEvent.change(form().getByRole('combobox'), { target: { value: 'port' } });
	await fireEvent.click(form().getByLabelText('Landing'));
	await fireEvent.click(form().getByLabelText('Color #3b82f6'));
	await fireEvent.click(form().getByLabelText('New location'));
	await fireEvent.input(form().getByRole('textbox'), { target: { value: 'West pier' } });
	await visit('B');
	expect(view.queryByRole('dialog', { name: 'New Region' })).toBeNull();
	expect.soft(drawButton()).toBeDisabled();
	expect.soft(view.queryByText(/unfinished region on “A”/i)).not.toBeNull();
	expect(writes).toEqual([]);
	await visit('A');
	expect(form().getByRole('textbox')).toHaveValue('West pier');
	await fireEvent.keyDown(form().getByRole('textbox'), { key: 'Escape' });
	expect(form().getByRole('combobox')).toHaveValue('port');
	expect(form().getByLabelText('Landing')).toBeChecked();
	await fireEvent.click(form().getByText('Save Region'));
	await waitFor(() => expect(writes).toHaveLength(2));
	expect(writes).toMatchObject([
		{ url: '/api/maps/A/regions', body: { locationId: 'port', polygon, color: '#3b82f6' } },
		{ url: '/api/intervals', body: { entityId: 'port', startSceneId: 's' } }
	]);
});

it.each(['unchanged', 'deleted', 'scenes changed'])('restores a parked edit without overwriting a conflict: %s', async reason => {
	const { view, visit, drawButton, data, writes } = await setup();
	edit('r');
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'Edit Region' }));
	await fireEvent.click(form().getByLabelText('Landing'));
	await visit('B');
	expect(view.queryByRole('dialog', { name: 'Edit Region' })).toBeNull();
	if (reason === 'deleted') data.regions = [];
	if (reason === 'scenes changed') data.intervals = [{ id: 'i', entityId: 'port', startActId: 'act', endActId: 'act', startSceneId: 's', endSceneId: 's' }];
	await visit('A');
	expect(form().getByLabelText('Landing')).toBeChecked();
	await fireEvent.click(form().getByText('Save Region'));
	if (reason === 'unchanged') {
		await waitFor(() => expect(writes.map(w => w.url)).toEqual(['/api/maps/A/regions/r', '/api/intervals']));
	} else {
		await waitFor(() => expect(form().getByRole('alert')).toHaveTextContent(/changed|deleted/i));
		expect(writes).toEqual([]);
		await fireEvent.click(form().getByText('Cancel'));
		await visit('B');
		await waitFor(() => expect(drawButton()).toBeEnabled());
		await visit('A');
		expect(view.queryByRole('dialog', { name: 'Edit Region' })).toBeNull();
	}
});

it.each([409, 422])('explains when Undo refreshes changed history (%i)', async status => {
	const { view } = await setup();
	mapEventsStore.applyPrefetched('A', [{ id: 'paint', worldMapId: 'A', tPosition: 1, kind: 'paint_cells',
		payloadJsonb: { cells: [] }, sourceEventId: null, createdAt: '2026-01-01T00:00:00Z' }]);
	const fetchRows = globalThis.fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.endsWith('/events/undo')
		? Response.json({ message: 'conflict' }, { status }) : fetchRows(url, init));
	await tick();
	const undo = view.getByRole('button', { name: 'Undo' });
	await fireEvent.click(undo);
	await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('The map changed elsewhere. Check it, then undo again.'));
	expect(undo).toBeDisabled();
});

it('explains the missing map link and range before making a copy', async () => {
	const { view } = await setup();
	const copy = view.getByRole('button', { name: /^Duplicate map/ });
	expect(copy).toHaveAccessibleName(/not include.*location link.*time range/i);
	expect(copy.title).toEqual(copy.getAttribute('aria-label'));
});
