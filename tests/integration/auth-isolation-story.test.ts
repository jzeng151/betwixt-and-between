import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';
import { createTestDb, seedActs, seedRegionWithAnchorBackfill, seedTestUser, type TestDb } from '../helpers/test-db.js';
import {
	appearancePresets, canvasPositions, entities, entityAliases, factions, intervals, mapAnchors,
	mapEvents, mapPlacements, relationships, stories, userPreferences, whiteboards,
	windowCanvasState, worldMapLayerPrefs, worldMaps
} from '../../src/lib/server/db/schema.js';
import { writeInterval } from '../../src/lib/server/intervals.js';
import { getActivePreferences } from '../../src/lib/server/user-preferences.js';
import { emptyDocument } from '../../src/lib/features/whiteboard/model.js';
import { handlers, publicHandlers, routes } from './api-handlers.js';

const polygon = [[0, 0], [1, 0], [1, 1]] as [number, number][];
const windowId = 'graph';
let db: TestDb;

async function seed() {
	const { id: storyId } = await seedTestUser(db);
	const other = await seedTestUser(db);
	const acts = await seedActs(db, storyId);
	const ownActs = await seedActs(db, other.id);
	const [a, b, location, own, cause] = await db.insert(entities).values([
		{ storyId, type: 'Character', name: 'A' },
		{ storyId, type: 'Character', name: 'B' },
		{ storyId, type: 'Location', name: 'Island' },
		{ storyId: other.id, type: 'Character', name: 'C' },
		{ storyId, type: 'Event', name: 'Cause' }
	]).returning();
	const [folder] = await db.insert(entities).values({
		storyId, type: 'Note', name: 'Folder', data: { isFolder: true }
	}).returning();
	const [entry] = await db.insert(entities).values({
		storyId, type: 'Note', parentId: folder.id, name: 'Private', data: { body: 'Draft' }
	}).returning();
	const [alias] = await db.insert(entityAliases).values({ primaryEntityId: a.id, aliasEntityId: b.id }).returning();
	await db.insert(canvasPositions).values({ storyId, entityId: a.id });
	await db.insert(windowCanvasState).values({ storyId, windowId, entityId: a.id, x: 1, y: 2 });
	const [rel] = await db.insert(relationships).values({ storyId, fromId: a.id, toId: b.id, type: 'allied_with' }).returning();
	const interval = await writeInterval(db, { entityId: a.id, startActId: acts.act0, endActId: acts.act2 }, storyId);
	const [map] = await db.insert(worldMaps).values({ storyId, name: 'Map' }).returning();
	await db.insert(worldMapLayerPrefs).values({ storyId, worldMapId: map.id, layerKey: 'grid' });
	const region = await seedRegionWithAnchorBackfill(db, { mapId: map.id, polygon });
	const [faction] = await db.insert(factions).values({ storyId, name: 'Red', color: '#aa0000' }).returning();
	const [anchor] = await db.insert(mapAnchors).values({
		worldMapId: map.id, tPosition: 0, stateJsonb: { regions: [], artifacts: [], chains: [] }
	}).returning();
	const [event] = await db.insert(mapEvents).values({
		worldMapId: map.id, tPosition: 1, kind: 'transfer_region', sourceEventId: cause.id,
		payloadJsonb: { region_id: region.id, new_faction_id: faction.id }
	}).returning();
	const [placement] = await db.insert(mapPlacements).values({
		storyId, placeableId: a.id, mapId: map.id, x: 0.2, y: 0.5
	}).returning();
	const [board] = await db.insert(whiteboards).values({ storyId, name: 'Board' }).returning();
	await getActivePreferences(db, storyId);
	const active = await getActivePreferences(db, other.id);
	const [profile] = await db.insert(userPreferences).values({ storyId, name: 'Second', isActive: 0 }).returning();
	const [preset] = await db.insert(appearancePresets).values({ storyId, name: 'Preset' }).returning();
	return { storyId, other, a, b, location, own, acts, ownActs, alias, rel, interval, map,
		region, faction, anchor, event, placement, board, profile, preset, active, folder, entry };
}

// Compare complete tables: even a failed batch must leave no extra rows.
function snapshot() {
	return Promise.all([
		stories, entities, entityAliases, canvasPositions, windowCanvasState, relationships, intervals,
		worldMaps, mapAnchors, mapEvents, factions, mapPlacements, worldMapLayerPrefs, whiteboards,
		userPreferences, appearancePresets
	].map(table => db.select().from(table)));
}

let data: Awaited<ReturnType<typeof seed>>;
let before: Awaited<ReturnType<typeof snapshot>>;
beforeAll(async () => {
	db = await createTestDb();
	data = await seed();
	before = await snapshot();
});
afterAll(async () => { await db.$client.close(); });

type Call = {
	id?: string;
	params?: Record<string, string>;
	query?: Record<string, string>;
	body?: unknown;
};
// 404 for addressed resources; invalid references in write bodies use 400.
// Creation IDs and stale profile stamps have their own conflict semantics.
const cases: [string, number | 'empty' | 'unchanged' | RegExp, () => Call][] = [
	['PATCH stories/[id]', 404, () => ({ id: data.storyId, body: { name: 'New' } })],
	['POST stories', 409, () => ({ body: { id: data.storyId, name: 'New' } })],
	['GET entities selected', 404, () => ({ query: { story: data.storyId } })],
	['GET entities/[id]', 404, () => ({ id: data.a.id })],
	['PATCH entities/[id]', 404, () => ({ id: data.a.id, body: { name: 'New' } })],
	['DELETE entities/[id]', 404, () => ({ id: data.a.id })],
	['POST entities', 400, () => ({ body: scene() })],
	['POST entities/batch', 400, () => ({ body: { entities: [scene()] } })],
	['GET notes/entries', 'empty', () => ({})],
	['GET notes/entries filtered', 'empty', () => ({ query: { folderId: data.folder.id } })],
	['POST notes/entries', 400, () => ({ body: { name: 'New', parentId: data.folder.id } })],
	['GET notes/entries/[id]', 404, () => ({ id: data.entry.id })],
	['PATCH notes/entries/[id]', 404, () => ({ id: data.entry.id, body: { body: 'New' } })],
	['DELETE notes/entries/[id]', 404, () => ({ id: data.entry.id })],
	['GET notes/folders', 'empty', () => ({})],
	['POST notes/folders', 400, () => ({ body: { name: 'New', parentId: data.folder.id } })],
	['PATCH notes/folders/[id]', 404, () => ({ id: data.folder.id, body: { name: 'New' } })],
	['DELETE notes/folders/[id]', 404, () => ({ id: data.folder.id })],
	['GET maps', 'empty', () => ({})],
	['GET whiteboards', 'empty', () => ({})],
	['GET entity-aliases', 'empty', () => ({})],
	['GET entity-aliases filtered', 'empty', () => ({ query: { primaryEntityId: data.a.id } })],
	['POST entity-aliases primary', 400, () => ({ body: { primaryEntityId: data.a.id, aliasEntityId: data.own.id } })],
	['POST entity-aliases alias', 400, () => ({ body: { primaryEntityId: data.own.id, aliasEntityId: data.b.id } })],
	['DELETE entity-aliases/[id]', 404, () => ({ id: data.alias.id })],
	['GET canvas-positions', 'empty', () => ({})],
	['PUT canvas-positions', 400, () => ({ body: point(data.a.id) })],
	['GET canvas-positions/window/[windowId]', 'empty', () => ({ params: { windowId } })],
	['PUT canvas-positions/window/[windowId]', 400, () => ({ params: { windowId }, body: point(data.a.id) })],
	['DELETE canvas-positions/window/[windowId]', 'unchanged', () => ({ params: { windowId } })],
	['POST canvas-positions/window/[windowId]/batch', 400, () => ({ params: { windowId }, body: [point(data.own.id), point(data.a.id)] })],
	['GET relationships', 'empty', () => ({ query: { fromId: data.a.id, toId: data.b.id } })],
	['POST relationships both', 400, () => ({ body: link(data.a.id, data.b.id) })],
	['POST relationships from', 400, () => ({ body: link(data.a.id, data.own.id) })],
	['POST relationships to', 400, () => ({ body: link(data.own.id, data.b.id) })],
	['PATCH relationships/[id]', 404, () => ({ id: data.rel.id, body: { label: 'New' } })],
	['DELETE relationships/[id]', 404, () => ({ id: data.rel.id })],
	['GET intervals', 'empty', () => ({ query: { entity_id: data.a.id } })],
	['GET intervals/[id]', 404, () => ({ id: data.interval.id })],
	['PATCH intervals/[id]', 404, () => ({ id: data.interval.id, body: { startActId: data.acts.act1 } })],
	['DELETE intervals/[id]', 404, () => ({ id: data.interval.id })],
	['POST intervals entity', /^entity_id not found/, () => ({ body: { entityId: data.b.id, startActId: data.ownActs.act0, endActId: data.ownActs.act1 } })],
	['POST intervals act', /^Entity not found/, () => ({ body: { entityId: data.own.id, startActId: data.acts.act0, endActId: data.ownActs.act1 } })],
	['POST intervals/[id]/split', /^Interval not found/, () => ({ id: data.interval.id, body: { atPosition: 1 } })],
	['PATCH factions/[id]', 404, () => ({ id: data.faction.id, body: { name: 'New' } })],
	['DELETE factions/[id]', 404, () => ({ id: data.faction.id })],
	['GET factions/[id]/dependents', 404, () => ({ id: data.faction.id })],
	['POST maps', 400, () => ({ body: { name: 'New', locationId: data.location.id } })],
	['GET maps/[id]', 404, map],
	['PATCH maps/[id]', 404, () => ({ ...map(), body: { name: 'New' } })],
	['DELETE maps/[id]', 404, map],
	['POST maps/[id]/duplicate', 404, map],
	['POST maps/[id]/upload-image', 404, map],
	['GET maps/[id]/projection-context', 404, map],
	['GET maps/[id]/provenance', 404, () => ({ ...map(), query: { regionId: data.region.id, t: '1' } })],
	['POST maps/[id]/regions', 404, () => ({ ...map(), body: { polygon } })],
	['PATCH maps/[id]/regions/[rid]', 404, () => ({ ...region(), body: { polygon: [[0, 0], [1, 0], [0, 1]] } })],
	['DELETE maps/[id]/regions/[rid]', 404, region],
	['GET maps/[id]/anchors', 404, map],
	['POST maps/[id]/anchors', 404, () => ({ ...map(), body: { tPosition: 2, stateJsonb: data.anchor.stateJsonb } })],
	['PATCH maps/[id]/anchors/[anchorId]', 404, () => ({ ...anchor(), body: { tPosition: 2 } })],
	['DELETE maps/[id]/anchors/[anchorId]', 404, anchor],
	['GET maps/[id]/events', 404, map],
	['POST maps/[id]/events', 404, () => ({ ...map(), body: { tPosition: 2, kind: data.event.kind, payloadJsonb: data.event.payloadJsonb } })],
	['DELETE maps/[id]/events/[eventId]', 404, () => ({ ...map(), params: { eventId: data.event.id } })],
	['POST maps/[id]/events/undo', 404, map],
	['GET world-map-layer-prefs', 404, () => ({ query: { worldMapId: data.map.id } })],
	['PATCH world-map-layer-prefs', 404, () => ({ body: { worldMapId: data.map.id, layerKey: 'grid', visible: 0 } })],
	['GET map-placements', 'empty', () => ({ query: { mapId: data.map.id } })],
	['POST map-placements', 400, () => ({ body: { placeableId: data.own.id, mapId: data.map.id, x: 0, y: 0 } })],
	['GET map-placements/[id]', 404, () => ({ id: data.placement.id })],
	['PATCH map-placements/[id]', 404, () => ({ id: data.placement.id, body: { x: 0.9 } })],
	['DELETE map-placements/[id]', 404, () => ({ id: data.placement.id })],
	['GET whiteboards/[id]', 404, board],
	['PUT whiteboards/[id]', 404, () => ({ ...board(), body: { revision: 0, name: 'New', document: emptyDocument() } })],
	['DELETE whiteboards/[id]', 404, board],
	['POST whiteboards/[id]/upload-image', 404, board],
	['POST whiteboards', 409, () => ({ body: { id: data.board.id, name: 'New' } })],
	['PATCH preferences', 409, () => ({ body: { profileId: data.profile.profileId, version: 1, set: { appearance: { theme: 'dark' } } } })],
	['DELETE preferences/presets/[id]', 404, () => ({ id: data.preset.presetId })],
	['PATCH preferences/profiles/[id]', 404, () => ({ ...profile(), body: { name: 'New' } })],
	['DELETE preferences/profiles/[id]', 404, profile],
	['POST preferences/profiles/[id]/activate', 404, profile]
];

// Also exercise the folder deletion preview when the Notes routes include it.
if ('GET' in routes['../../src/routes/api/notes/folders/[id]/+server.ts']) {
	cases.push(['GET notes/folders/[id]', 404, () => ({ id: data.folder.id })]);
}

const ownStory = () => expect.objectContaining({ id: data.other.id, userId: data.other.id });
const ownEntities = () => [data.own.id, ...Object.values(data.ownActs)]
	.map(id => expect.objectContaining({ id, storyId: data.other.id }));
const collections: [string, () => unknown][] = [
	['GET stories', () => [ownStory()]],
	['GET entities', () => expect.arrayContaining(ownEntities())],
	['GET factions', () => ({ rows: [], next_cursor: null })],
	['GET preferences', () => ({
		userId: data.other.id, storyId: data.other.id, profileId: data.active.profileId,
		data: data.active.data, version: data.active.version, initialized: data.active.initialized
	})],
	['GET preferences/presets', () => ({ builtins: expect.any(Array), user: [] })],
	['GET preferences/profiles', () => ({ profiles: [expect.objectContaining({ profileId: data.active.profileId })] })],
	['GET export', () => expect.objectContaining({ tables: {
		stories: [ownStory()], entities: expect.arrayContaining(ownEntities()),
		userPreferences: [expect.objectContaining({ storyId: data.other.id, profileId: data.active.profileId })],
		whiteboards: [], relationships: [], intervals: [], entityAliases: [], canvasPositions: [],
		windowCanvasState: [], worldMaps: [], mapPlacements: [], mapAnchors: [], mapEvents: [],
		factions: [], worldMapLayerPrefs: [], appearancePresets: []
	} })]
];
const factionCreate = 'POST factions';
const settingsCreates = ['profiles', 'presets'];

it('covers every private handler with a second account', () => {
	const covered = new Set(cases.map(([name]) => name.split(' ', 2).join(' ')));
	for (const [name] of collections) covered.add(name);
	covered.add(factionCreate);
	for (const kind of settingsCreates) covered.add(`POST preferences/${kind}`);
	const required = handlers.map(h => h.name).filter(name => !publicHandlers.includes(name));
	expect([...covered].sort()).toEqual(required.sort());
});

function map() { return { id: data.map.id }; }
function region() { return { ...map(), params: { rid: data.region.id } }; }
function anchor() { return { ...map(), params: { anchorId: data.anchor.id } }; }
function board() { return { id: data.board.id }; }
function profile() { return { id: data.profile.profileId }; }
function point(entityId: string) { return { entityId, x: 12, y: 34 }; }
function link(fromId: string, toId: string) { return { fromId, toId, type: 'allied_with' }; }
function scene() { return { type: 'Scene', name: 'New', parentId: data.acts.act0, position: 0 }; }

it.each(cases)('another account: %s leaves saved rows alone', async (name, expected, input) => {
	const [method, path] = name.split(' ');
	const handle = routes[`../../src/routes/api/${path}/+server.ts`][method];
	const { id, params, query, body } = input();
	const url = new URL(`http://localhost/api/${path}`);
	url.search = new URLSearchParams(query).toString();
	const request = new Request(url, { method, body: JSON.stringify(body) });
	const result = Promise.resolve(handle({
		url, request, params: { id, ...params }, locals: { db, user: data.other }
	} as unknown as Parameters<RequestHandler>[0]));
	if (expected === 'empty' || expected === 'unchanged') {
		const response = await result;
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(expected === 'empty' ? [] : { ok: true });
	} else if (expected instanceof RegExp) {
		// Distinguish a missing reference from later overlap or position validation.
		await expect(result).rejects.toMatchObject({
			status: path.endsWith('/split') ? expect.toBeOneOf([400, 404]) : 400,
			body: { message: expect.stringMatching(expected) }
		});
	} else {
		await expect(result).rejects.toMatchObject({ status: expected });
	}
	expect(await snapshot()).toEqual(before);
});

it.each(collections)('another account: %s returns only its own data', async (name, expected) => {
	const { handle } = handlers.find(h => h.name === name)!;
	const url = new URL(`http://localhost/api/${name.split(' ')[1]}`);
	const response = await handle({
		url, request: new Request(url), locals: { db, user: data.other }
	} as unknown as Parameters<RequestHandler>[0]);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toEqual(expected());
	if (name === 'GET entities' || name === 'GET export') {
		expect(body.tables?.entities ?? body).toHaveLength(ownEntities().length);
	}
	expect(await snapshot()).toEqual(before);
});

it(`${factionCreate} creates a separate faction for the other writer`, async () => {
	const db = await createTestDb();
	const owner = await seedTestUser(db);
	const user = await seedTestUser(db);
	const [original] = await db.insert(factions).values({ storyId: owner.id, name: 'Red', color: '#aa0000' }).returning();
	const body = { storyId: owner.id, name: 'Red', color: '#bb0000' };
	const { handle } = handlers.find(h => h.name === factionCreate)!;
	const response = await handle({
		locals: { db, user }, request: new Request('http://localhost/api/factions', { method: 'POST', body: JSON.stringify(body) })
	} as unknown as Parameters<RequestHandler>[0]);
	expect(response.status).toBe(201);
	const created = await response.json();
	expect(created).toMatchObject({ storyId: user.id, name: body.name, color: body.color });
	const saved = await db.select().from(factions);
	expect(saved).toHaveLength(2);
	expect(saved).toEqual(expect.arrayContaining([original, expect.objectContaining({ id: created.id, storyId: user.id })]));
});

// Unlike story and board IDs, these creation IDs are unique only within a story.
it.each(settingsCreates)('POST preferences/%s creates a separate copy for the other writer', async kind => {
	const db = await createTestDb();
	const { id: storyId } = await seedTestUser(db);
	const user = await seedTestUser(db);
	const id = crypto.randomUUID();
	const isProfile = kind === 'profiles';
	const table = isProfile ? userPreferences : appearancePresets;
	const key = isProfile ? 'profileId' : 'presetId';
	if (isProfile) {
		await db.insert(userPreferences).values({ storyId, profileId: id, name: 'Original' });
	} else {
		await db.insert(appearancePresets).values({ storyId, presetId: id, name: 'Original' });
	}
	const [original] = await db.select().from(table);
	const { POST } = routes[`../../src/routes/api/preferences/${kind}/+server.ts`];
	const body = { [key]: id, name: 'Separate', appearance: { theme: 'dark', accentColor: '#abcdef' } };
	const response = await POST({
		locals: { db, user }, request: { json: async () => body }
	} as unknown as Parameters<RequestHandler>[0]);
	expect(await response.json()).toMatchObject({ [key]: id, name: 'Separate' });
	expect(await db.select().from(table)).toEqual(expect.arrayContaining([
		original, expect.objectContaining({ storyId: user.id, [key]: id, name: 'Separate' })
	]));
});
