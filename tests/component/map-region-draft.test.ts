import { Blob } from 'node:buffer';
import { createTestDb, seedTestUser, seedRegionWithAnchorBackfill } from '../helpers/test-db.js';
import { entities as rows, worldMaps as mapsTable, intervals as ranges } from '../../src/lib/server/db/schema.js';
import { GET as getMap } from '../../src/routes/api/maps/[id]/+server.js';
import { GET as getEntities } from '../../src/routes/api/entities/+server.js';
import { GET as getIntervals, POST } from '../../src/routes/api/intervals/+server.js';
import { PATCH, DELETE } from '../../src/routes/api/intervals/[id]/+server.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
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

async function setup(withPlaces = true, api?: {
	mapId: string;
	request: (url: string, init?: RequestInit) => Promise<Response> | undefined;
}) {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	const maps = [api?.mapId ?? 'A', 'B'].map(id => ({ id, name: id, width: 120, height: 120, locationId: null }));
	const region = { id: 'r', mapId: 'A', locationId: 'port', polygon };
	const places = withPlaces ? [{ id: 'port', type: 'Location', name: 'Port' }, { id: 'bay', type: 'Location', name: 'Bay' }] : [];
	const story = [...places, { id: 'act', type: 'Act', name: 'Voyage' },
		{ id: 's', type: 'Scene', name: 'Landing', parentId: 'act' }];
	const data = { regions: withPlaces ? [region] : [], intervals: [] as object[], story, maps };
	const writes: { url: string; body: object }[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = api?.request(url, init);
		if (response) return response;
		if (init?.method && init.method !== 'GET') {
			const body = JSON.parse(String(init.body));
			writes.push({ url, body });
			return Response.json({ ...region, ...body });
		}
		if (url === '/api/entities') return Response.json(story);
		if (url === '/api/maps') return Response.json(maps);
		if (url === '/api/maps/A') return Response.json({ ...maps[0], regions: data.regions });
		if (url === '/api/maps/B') return Response.json({ ...maps[1], regions: [] });
		if (url === '/api/intervals') return Response.json(data.intervals);
		return Response.json(/anchors|events|factions/.test(url) ? { rows: [] } : []);
	});
	await Promise.all([entities.load(), intervals.load(), worldMapStore.loadMaps()]);
	const view = render(WorldMap, { mapTarget: { id: maps[0].id } });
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
	expect(view.getByText('Region colors come from factions. This color was not saved.')).toBeVisible();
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
		await waitFor(() => expect(writes.map(w => w.url)).toEqual(['/api/intervals']));
	} else {
		await waitFor(() => expect(form().getByRole('alert')).toHaveTextContent(reason === 'deleted' ? /region was deleted/i : 'The scenes changed. Check them, then save.'));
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
		? Response.json({ message: 'conflict' }, { status })
		: status === 409 && url.endsWith('/events') ? Response.json({ rows: [{ id: 'other', worldMapId: 'A' }] }) : fetchRows(url, init));
	await tick();
	const undo = view.getByRole('button', { name: 'Undo' });
	await fireEvent.click(undo);
	await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent(status === 409 ? 'The map changed elsewhere. Check it, then undo again.' : 'The map changed elsewhere.'));
	if (status === 409) expect(undo).toBeEnabled();
	else {
		expect(undo).toBeDisabled();
		expect(view.getByRole('alert')).not.toHaveTextContent('undo again');
	}
});

it('explains the missing map link and range before making a copy', async () => {
	const { view } = await setup();
	const copy = view.getByRole('button', { name: /^Duplicate map/ });
	expect(copy).toHaveAccessibleName(/not include.*location link.*time range/i);
	expect(copy.title).toEqual(copy.getAttribute('aria-label'));
});

it.each([false, true])('keeps a drawing through unrelated Timeline changes (scene selected: %s)', async linked => {
	const { view, visit, drawButton, data, writes } = await setup(linked);
	await fireEvent.click(drawButton());
	draw(polygon);
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'New Region' }));
	if (linked) {
		await fireEvent.change(form().getByRole('combobox'), { target: { value: 'port' } });
		await fireEvent.click(form().getByLabelText('Landing'));
	}
	await visit('B');
	data.story.push({ id: 'extra', type: 'Act', name: 'Afterwards' });
	data.story.push({ id: 't', type: 'Scene', name: 'Elsewhere', parentId: 'act' });
	await entities.load();
	await visit('A');
	await fireEvent.click(form().getByText('Save Region'));
	await waitFor(() => expect(writes).toHaveLength(linked ? 2 : 1));
	expect(writes[0]).toMatchObject({ url: '/api/maps/A/regions', body: { polygon, locationId: linked ? 'port' : null } });
	if (linked) expect(writes[1].body).toMatchObject({ startSceneId: 's', endSceneId: 's' });
});

it('reloads conflicting scene choices without losing the new polygon or its fields', async () => {
	const { view, visit, drawButton, data, writes } = await setup();
	await fireEvent.click(drawButton());
	draw(polygon);
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'New Region' }));
	await fireEvent.change(form().getByRole('combobox'), { target: { value: 'port' } });
	await fireEvent.click(form().getByLabelText('Landing'));
	await fireEvent.click(form().getByLabelText('Color #3b82f6'));
	await visit('B');
	data.intervals = [{ id: 'i', entityId: 'port', startActId: 'act', endActId: 'act', startSceneId: 's', endSceneId: 's' }];
	await visit('A');
	await fireEvent.click(form().getByText('Save Region'));
	await waitFor(() => expect(form().getByRole('alert')).toHaveTextContent('The scenes changed. Check them, then save.'));
	expect(writes).toEqual([]);
	expect(form().getByLabelText('Landing')).toBeChecked();
	expect(form().getByRole('combobox')).toHaveValue('port');
	await fireEvent.click(form().getByText('Save Region'));
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(writes).toMatchObject([{ url: '/api/maps/A/regions', body: { polygon, locationId: 'port', color: '#3b82f6' } }]);
});

it.each([false, true])('sends only a deliberately edited link and never an old outline (link changed here: %s)', async relink => {
	const { view, visit, data, writes } = await setup();
	edit('r');
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'Edit Region' }));
	if (relink) await fireEvent.change(form().getByRole('combobox'), { target: { value: 'bay' } });
	else await fireEvent.click(form().getByLabelText('Color #3b82f6'));
	await visit('B');
	data.regions[0].polygon = [[0, 0], [0, 90], [90, 90]];
	if (!relink) data.regions[0].locationId = 'bay';
	await visit('A');
	expect.soft(form().getByRole('combobox')).toHaveValue('bay');
	await fireEvent.click(form().getByText('Save Region'));
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(writes).toEqual(relink ? [{ url: '/api/maps/A/regions/r', body: { locationId: 'bay' } }] : []);
});

it.each(['renamed', 'deleted'])('can discard a parked draft when its map is %s', async change => {
	const { view, visit, drawButton, data, writes } = await setup();
	await fireEvent.click(drawButton());
	draw(polygon);
	await visit('B');
	expect(drawButton()).toBeDisabled();
	if (change === 'deleted') data.maps.splice(0, 1);
	else data.maps[0].name = 'New Coast';
	await worldMapStore.loadMaps();
	await tick();
	expect.soft(view.queryByText(change === 'deleted' ? /The map with your unfinished region was deleted\./ : /unfinished region on “New Coast”/)).not.toBeNull();
	await fireEvent.click(view.getByRole('button', { name: 'Discard it' }));
	await waitFor(() => expect(drawButton()).toBeEnabled());
	expect(writes).toEqual([]);
	if (change === 'renamed') await visit('A');
	expect(view.queryByRole('dialog')).toBeNull();
});

it('rechecks a scene-only edit before writing ranges when the region has just been deleted', async () => {
	const { view, data, writes } = await setup();
	edit('r');
	await tick();
	const form = within(view.getByRole('dialog', { name: 'Edit Region' }));
	await fireEvent.click(form.getByLabelText('Landing'));
	data.regions = [];
	await fireEvent.click(form.getByText('Save Region'));
	await waitFor(() => expect(form.getByRole('alert')).toHaveTextContent(/region was deleted/i));
	expect(writes).toEqual([]);
});
// Drive the mounted dialog against the same database as a second writer.
async function openPort() {
	vi.stubGlobal('Blob', Blob);
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const [act, port] = await db.insert(rows).values([
		{ storyId, type: 'Act', name: 'Voyage', position: 0 }, { storyId, type: 'Location', name: 'Port' }
	]).returning();
	const [landing, sailing] = await db.insert(rows).values(['Landing', 'Sailing'].map((name, position) =>
		({ storyId, type: 'Scene' as const, parentId: act.id, name, position }))).returning();
	const [map] = await db.insert(mapsTable).values({ storyId, name: 'A', width: 120, height: 120 }).returning();
	const region = await seedRegionWithAnchorBackfill(db, { mapId: map.id, locationId: port.id, polygon });
	const sent: string[] = [];
	function request(path: string, init?: RequestInit) {
		const url = new URL(path, 'http://localhost');
		const method = init?.method ?? 'GET';
		const handler = path === '/api/entities' ? getEntities : path === `/api/maps/${map.id}` ? getMap
			: path === '/api/intervals' ? (method === 'POST' ? POST : getIntervals)
			: path.startsWith('/api/intervals/') ? (method === 'DELETE' ? DELETE : PATCH) : undefined;
		if (!handler) return;
		sent.push(`${method} ${path}`);
		return Promise.resolve(handler({ locals: { db, user }, url, params: { id: path.split('/').pop() },
			request: new Request(url, init) } as unknown as Parameters<typeof getMap>[0] & Parameters<typeof getIntervals>[0] &
			Parameters<typeof PATCH>[0] & Parameters<typeof getEntities>[0]));
	}
	const location = { entityId: port.id, startActId: act.id, endActId: act.id };
	const create = async (fields: object) => (await request('/api/intervals', {
		method: 'POST', body: JSON.stringify({ ...location, ...fields })
	})!).json();
	const range = await create({ startSceneId: landing.id, endSceneId: landing.id });
	const { view, visit, writes } = await setup(true, { mapId: map.id, request });
	edit(region.id);
	await tick();
	const form = () => within(view.getByRole('dialog', { name: 'Edit Region' }));
	expect(form().getByLabelText('Landing')).toBeChecked();
	const toggle = (name: string) => fireEvent.click(form().getByLabelText(name));
	async function save() {
		sent.length = 0;
		await fireEvent.click(form().getByText('Save Region'));
		await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
		expect(writes).toEqual([]);
		return db.select().from(ranges);
	}
	return { db, storyId, map, visit, create, form, toggle, save, range, landing, sailing, sent,
		remove: () => request(`/api/intervals/${range.id}`, { method: 'DELETE' }),
		extend: () => request(`/api/intervals/${range.id}`, { method: 'PATCH', body: JSON.stringify({ endSceneId: sailing.id }) }) };
}

it.each([true, false])('unticking Landing keeps an extension to Sailing (visited B: %s)', { timeout: 20_000 }, async away => {
	const port = await openPort();
	if (away) await port.visit('B');
	await port.extend();
	if (away) await port.visit(port.map.id);
	await port.toggle('Landing');
	expect(await port.save()).toMatchObject([{ id: port.range.id, startSceneId: port.sailing.id, endSceneId: port.sailing.id }]);
});

it('keeps a separate Sailing range added while the editor was open', async () => {
	const port = await openPort();
	const added = await port.create({ startSceneId: port.sailing.id, endSceneId: port.sailing.id });
	await port.toggle('Landing');
	expect(await port.save()).toMatchObject([{ id: added.id }]);
	expect(port.sent.slice(0, -1)).toEqual(expect.arrayContaining(['GET /api/entities', 'GET /api/intervals']));
});

it('ticking Sailing does not bring back Landing removed elsewhere', async () => {
	const port = await openPort();
	await port.remove();
	await port.toggle('Sailing');
	expect(await port.save()).toMatchObject([{ startSceneId: port.sailing.id, endSceneId: port.sailing.id }]);
});

it('removing Landing preserves a partial fixed-date range inside Sailing', async () => {
	const port = await openPort();
	const fixed = await port.create({ startPosition: 0.625, endPosition: 0.875 });
	await port.toggle('Landing');
	expect(await port.save()).toMatchObject([{ id: fixed.id, startPosition: fixed.startPosition, endPosition: fixed.endPosition }]);
});

it('clears the last scene', async () => {
	const port = await openPort();
	await port.toggle('Landing');
	expect(await port.save()).toEqual([]);
});

it('unticking Landing after another writer removed it shows the saved choices without writing', async () => {
	const port = await openPort();
	await port.remove();
	await port.toggle('Landing');
	port.sent.length = 0;
	await fireEvent.click(port.form().getByText('Save Region'));
	await waitFor(() => expect(port.form().getByRole('alert')).toHaveTextContent('The scenes changed. Check them, then save.'));
	expect(port.form().getByLabelText('Landing')).not.toBeChecked();
	expect(port.sent.every(s => s.startsWith('GET '))).toBe(true);
});

it('keeps the unsaved choice after a partial save and Check again', async () => {
	const port = await openPort();
	await port.toggle('Landing');
	await port.toggle('Sailing');
	const request = globalThis.fetch;
	let offline = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (offline || init?.method === 'POST') throw new TypeError('Failed to fetch');
		const response = await request(url, init);
		if (init?.method === 'DELETE') offline = true;
		return response;
	});
	await fireEvent.click(port.form().getByText('Save Region'));
	const again = await port.form().findByText('Check again');
	vi.stubGlobal('fetch', request);
	await fireEvent.click(again);
	await waitFor(() => expect(port.form().queryByText('Check again')).toBeNull());
	expect(port.form().getByLabelText('Landing')).not.toBeChecked();
	expect(port.form().getByLabelText('Sailing')).toBeChecked();
	expect(await port.save()).toMatchObject([{ startSceneId: port.sailing.id, endSceneId: port.sailing.id }]);
});

it('keeps an unsaved removal when its scene moves before Check again', async () => {
	const port = await openPort();
	await port.toggle('Landing');
	const request = globalThis.fetch;
	let offline = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'DELETE') offline = true;
		if (offline) throw new TypeError('Failed to fetch');
		return request(url, init);
	});
	await fireEvent.click(port.form().getByText('Save Region'));
	const again = await port.form().findByText('Check again');
	const [act] = await port.db.insert(rows).values({ storyId: port.storyId, type: 'Act', name: 'Harbour', position: 1 }).returning();
	await port.db.update(rows).set({ parentId: act.id, position: 0 }).where(eq(rows.id, port.landing.id));
	await port.db.update(ranges).set({ startActId: act.id, endActId: act.id, startPosition: 1, endPosition: 2 });
	vi.stubGlobal('fetch', request);
	await fireEvent.click(again);
	await waitFor(() => expect(port.form().queryByText('Check again')).toBeNull());
	await fireEvent.click(port.form().getByText('Save Region'));
	await waitFor(() => expect(port.form().getByRole('alert')).toHaveTextContent('The scenes changed. Check them, then save.'));
	expect(port.form().getByLabelText('Landing')).toBeChecked();
	await port.toggle('Landing');
	expect(await port.save()).toEqual([]);
});

it.each(['deleted', 'moved'])('rejects a choice when the scene was %s without a map switch', async reason => {
	const { view, data, writes } = await setup();
	edit('r');
	await tick();
	const form = within(view.getByRole('dialog'));
	await fireEvent.click(form.getByLabelText('Landing'));
	if (reason === 'deleted') data.story.pop();
	else {
		data.story.push({ id: 'other', type: 'Act', name: 'Elsewhere' });
		data.story.splice(-2, 1, { id: 's', type: 'Scene', name: 'Landing', parentId: 'other' });
	}
	await fireEvent.click(form.getByText('Save Region'));
	await waitFor(() => expect(form.getByRole('alert')).toHaveTextContent('The scenes changed. Check them, then save.'));
	expect(writes).toEqual([]);
});

it.each(['offline', 'unanswered'])('saves nothing on an %s preflight and lets Save retry', async failure => {
	const { view, writes } = await setup();
	edit('r');
	await tick();
	const form = within(view.getByRole('dialog'));
	await fireEvent.click(form.getByLabelText('Landing'));
	const request = globalThis.fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (url === '/api/intervals' && !init?.method && failure === 'offline') return Response.json({}, { status: 503 });
		if (url === '/api/entities' && failure === 'unanswered') return new Promise(() => {});
		return request(url, init);
	});
	vi.useFakeTimers();
	try {
		await fireEvent.click(form.getByText('Save Region'));
		await vi.advanceTimersByTimeAsync(30_001);
	} finally { vi.useRealTimers(); }
	expect(writes).toEqual([]);
	expect(form.getByRole('alert')).toHaveTextContent(/check.*scenes/i);
	expect(form.getByLabelText('Landing')).toBeChecked();
	vi.stubGlobal('fetch', request);
	await fireEvent.click(form.getByText('Save Region'));
	await waitFor(() => expect(writes.map(w => w.url)).toEqual(['/api/intervals']));
});

it('closes an unchanged edit without even a relationship read', async () => {
	const { view } = await setup();
	edit('r');
	await tick();
	const requests = vi.fn(globalThis.fetch);
	vi.stubGlobal('fetch', requests);
	await fireEvent.click(view.getByText('Save Region'));
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(requests).not.toHaveBeenCalled();
});

it('names the new place when another writer relinks the region', async () => {
	const { view, data, writes } = await setup();
	edit('r');
	await tick();
	const form = within(view.getByRole('dialog'));
	await fireEvent.click(form.getByLabelText('Landing'));
	data.regions[0].locationId = 'bay';
	await fireEvent.click(form.getByText('Save Region'));
	await waitFor(() => expect(form.getByRole('alert')).toHaveTextContent('This region is now linked to Bay. Check the scenes, then save.'));
	expect(form.getByRole('combobox')).toHaveValue('bay');
	expect(writes).toEqual([]);
});
