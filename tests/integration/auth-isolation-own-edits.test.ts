import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createTestDb, seedActs, seedRegionWithAnchorBackfill, seedTestUser, type TestDb } from '../helpers/test-db.js';
import {
	account, appearancePresets, canvasPositions, entities, entityAliases, factions, intervals,
	mapAnchors, mapEvents, mapPlacements, relationships, session, stories, user, userPreferences,
	whiteboards, windowCanvasState, worldMapLayerPrefs, worldMaps
} from '../../src/lib/server/db/schema.js';
import { writeInterval } from '../../src/lib/server/intervals.js';
import * as images from '../../src/lib/server/image-upload.js';
import { emptyDocument } from '../../src/lib/features/whiteboard/model.js';
import { handlers } from './api-handlers.js';

const polygon = [[0, 0], [1, 0], [1, 1]];
// These IDs are unique within a story, not across accounts. Exercise real collisions.
const profileId = crypto.randomUUID();
const secondProfile = crypto.randomUUID();
const presetId = crypto.randomUUID();
let db: TestDb;

async function seed() {
	const writer = await seedTestUser(db);
	const storyId = writer.id;
	const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
	const { act0, act1, act2 } = await seedActs(db, storyId);
	const scenes = await db.insert(entities).values([act0, act1, act2].flatMap(parentId =>
		[0, 1, 2].map(position => ({ storyId, type: 'Scene' as const, name: `Scene ${position}`, parentId, position }))
	)).returning();
	const [first, middle, last] = scenes.filter(s => s.parentId === act1);
	const [hero, ally, place, port, hill, cause, reason, folder, target] = await db.insert(entities).values([
		{ storyId, type: 'Character', name: 'Hero' },
		{ storyId, type: 'Character', name: 'Ally' },
		{ storyId, type: 'Location', name: 'Island' },
		{ storyId, type: 'Location', name: 'Port' },
		{ storyId, type: 'Location', name: 'Hill' },
		{ storyId, type: 'Event', name: 'Arrival' },
		{ storyId, type: 'Event', name: 'Departure' },
		{ storyId, type: 'Note', name: 'Folder', data: { isFolder: true } },
		{ storyId, type: 'Note', name: 'Archive', data: { isFolder: true } }
	]).returning();
	const [note] = await db.insert(entities).values({
		storyId, type: 'Note', name: 'Draft', parentId: folder.id, data: { body: 'Text' }
	}).returning();
	await db.insert(entityAliases).values({ primaryEntityId: hero.id, aliasEntityId: ally.id });
	await db.insert(canvasPositions).values({ storyId, entityId: hero.id, x: 1, y: 2 });
	await db.insert(windowCanvasState).values({ storyId, windowId: 'graph', entityId: hero.id, x: 1, y: 2 });
	const span = await writeInterval(db, { entityId: hero.id, startActId: act0, endActId: act2 }, storyId);
	const left = await writeInterval(db, { entityId: ally.id, startActId: act0, endActId: act0 }, storyId);
	const right = await writeInterval(db, { entityId: ally.id, startActId: act2, endActId: act2 }, storyId);
	const dates = { startActId: act1, startSceneId: first.id, endActId: act1, endSceneId: last.id };
	await writeInterval(db, { entityId: cause.id, ...dates }, storyId);
	const mixed = await writeInterval(db, { entityId: reason.id, ...dates, endSceneId: null }, storyId);
	await writeInterval(db, { entityId: hill.id, ...dates, startSceneId: null }, storyId);
	const dated = { ...dates, startPosition: 1, endPosition: 2 };
	const [link, parent] = await db.insert(relationships).values([
		{ storyId, fromId: hero.id, toId: ally.id, type: 'allied_with', ...dated },
		{ storyId, fromId: port.id, toId: place.id, type: 'part_of' },
		{ storyId, fromId: cause.id, toId: reason.id, type: 'caused_by' },
		{ storyId, fromId: hero.id, toId: ally.id, type: 'rivals',
			startActId: act0, endActId: act1, startPosition: 0, endPosition: 2 }
	]).returning();
	const [map, variant, tides] = await db.insert(worldMaps).values([
		{ storyId, name: 'Island', locationId: place.id,
			artLayersJsonb: [{ id: 'river', name: 'River', blendMode: 'normal', opacity: 1 }] },
		{ storyId, name: 'Earlier', locationId: port.id, ...dated },
		{ storyId, name: 'Tides', locationId: place.id, startActId: act0, endActId: act1, startPosition: 0, endPosition: 2 }
	]).returning();
	const [red, blue, unused] = await db.insert(factions).values([
		{ storyId, name: 'Red', color: '#aa0000' }, { storyId, name: 'Blue', color: '#0000aa' },
		{ storyId, name: 'Unused', color: '#aaaaaa' }
	]).returning();
	const region = await seedRegionWithAnchorBackfill(db, {
		mapId: map.id, polygon, locationId: port.id, factionId: red.id
	});
	const [baseline] = await db.select().from(mapAnchors).where(eq(mapAnchors.worldMapId, map.id));
	const [snapshot] = await db.insert(mapAnchors).values([
		{ worldMapId: map.id, tPosition: 1.25, stateJsonb: baseline.stateJsonb },
		{ worldMapId: tides.id, tPosition: sql`'-Infinity'::float8`, stateJsonb: { regions: [], artifacts: [], chains: [] } },
		{ worldMapId: variant.id, tPosition: sql`'-Infinity'::float8`, stateJsonb: { regions: [], artifacts: [], chains: [] } }
	]).returning();
	const [transfer] = await db.insert(mapEvents).values({
		worldMapId: map.id, tPosition: 1.5, kind: 'transfer_region', sourceEventId: cause.id,
		payloadJsonb: { region_id: region.id, new_faction_id: blue.id }
	}).returning();
	const [placement] = await db.insert(mapPlacements).values({
		storyId, placeableId: hero.id, locationId: place.id, mapId: map.id, x: 0.2, y: 0.5, ...dated
	}).returning();
	await db.insert(worldMapLayerPrefs).values({ storyId, worldMapId: map.id, layerKey: 'grid', visible: 1 });
	const [board] = await db.insert(whiteboards).values({ storyId, name: 'Board' }).returning();
	await db.insert(userPreferences).values([
		{ storyId, profileId, name: 'Default' }, { storyId, profileId: secondProfile, name: 'Second', isActive: 0 }
	]);
	await db.insert(appearancePresets).values({ storyId, presetId, name: 'Preset' });
	return { writer, story, act0, act1, act2, first, middle, last, hero, ally, place, port, hill, cause, reason,
		folder, target, note, mixed, span, left, right, dates, link, parent, map, variant, red, blue, unused,
		region, snapshot, transfer, placement, board };
}

type Story = Awaited<ReturnType<typeof seed>>;
type Tx = Parameters<Parameters<TestDb['transaction']>[0]>[0];

// Read directly, not through the handlers or export. PostgreSQL JSON keeps timestamp
// precision (including updated_at); stable ordering ignores physical row order.
async function saved(tx: Pick<TestDb, 'execute'>, id: string) {
	const storyIds = sql`select id from stories where user_id = ${id}`;
	const ownMaps = sql`select id from world_maps where user_id in (${storyIds})`;
	const ownEntities = sql`select id from entities where user_id in (${storyIds})`;
	const tables = { entities, relationships, canvasPositions, windowCanvasState, intervals, worldMaps,
		mapPlacements, factions, worldMapLayerPrefs, userPreferences, appearancePresets, whiteboards,
		stories, user, session, account, mapAnchors, mapEvents, entityAliases };
	const queries = Object.entries(tables).map(([key, table]) => {
		// The legacy user_id column stores story IDs on narrative tables.
		let scope = sql`user_id in (${storyIds})`;
		if (table === whiteboards) scope = sql`story_id in (${storyIds})`;
		if (table === user) scope = sql`id = ${id}`;
		if (table === stories || table === session || table === account) scope = sql`user_id = ${id}`;
		if (table === mapAnchors || table === mapEvents) scope = sql`world_map_id in (${ownMaps})`;
		if (table === entityAliases) scope = sql`primary_entity_id in (${ownEntities}) or alias_entity_id in (${ownEntities})`;
		return sql`select ${key}::text as name, coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)), '[]') as data
			from ${table} t where ${scope}`;
	});
	const result = await tx.execute(sql.join(queries, sql` union all `));
	return Object.fromEntries(result.rows.map(row => [row.name, row.data])) as Record<keyof typeof tables, Record<string, unknown>[]>;
}

type State = Awaited<ReturnType<typeof saved>>;
let a: Story, b: Story;
let originalA: State, originalB: State;
let otherIds: string[];
beforeAll(async () => {
	db = await createTestDb();
	b = await seed();
	a = await seed();
	// The other writer already has Neutral, and it sorts after the first page of our factions.
	await db.insert(factions).values({
		storyId: b.story.id, name: 'Neutral', color: '#9ca3af', isSystem: true,
		createdAt: sql`now() + interval '1 second'`
	});
	originalA = await saved(db, a.writer.id);
	originalB = await saved(db, b.writer.id);
	otherIds = Object.values(originalB).flatMap(rows => rows.map(row => row.id))
		.filter((id): id is string => typeof id === 'string');
	otherIds.push(b.region.id);
});
afterAll(async () => { await db.$client.close(); });

// The handler can use nested transactions. Check both accounts before rolling back
// the outer transaction, so the next case starts with the very same two stories.
async function isolated(test: (tx: Tx) => Promise<void>, prepare?: (tx: Tx) => Promise<void>) {
	const done = new Error('rollback fixture');
	try {
		await db.transaction(async tx => {
			await prepare?.(tx);
			const before = prepare ? await saved(tx, b.writer.id) : originalB;
			await test(tx);
			expect(await saved(tx, b.writer.id)).toEqual(before);
			throw done;
		});
	} catch (err) {
		if (err !== done) throw err;
	}
}

type Call = { route: string; id?: string; body?: unknown; params?: Record<string, string>; query?: Record<string, string> };
async function request(tx: Tx, { route, id, body, params, query }: Call, writer = a.writer) {
	const { handle, method } = handlers.find(h => h.name === route)!;
	const url = new URL(`http://localhost/api/${route.split(' ')[1]}`);
	url.search = new URLSearchParams(query).toString();
	return handle({
		url, request: new Request(url, { method, body: JSON.stringify(body) }),
		params: { id, ...params }, locals: { db: tx, user: writer }
	} as unknown as Parameters<typeof handle>[0]);
}

it('does not replay another account’s story even when the name matches exactly', () => isolated(async tx => {
	const { id, name } = b.story;
	const result = request(tx, { route: 'POST stories', body: { id, name } });
	await expect(result).rejects.toHaveProperty('status', 409);
	await expect(result).rejects.toHaveProperty('body', { message: 'Story id is unavailable.' });
	expect(await saved(tx, a.writer.id)).toEqual(originalA);
}));

it.each(['stories', 'whiteboards'] as const)('counts only the writer’s own %s toward 100', kind => isolated(async tx => {
	const extras = Array.from({ length: 98 }, (_, i) => ({ name: `Extra ${i}` }));
	if (kind === 'stories') await tx.insert(stories).values(extras.map(row => ({ ...row, userId: a.writer.id })));
	else await tx.insert(whiteboards).values(extras.map(row => ({ ...row, storyId: a.story.id })));
	const post = (id: string) => request(tx, { route: `POST ${kind}`, body: { id, name: 'Last' } });
	const id = crypto.randomUUID();
	expect((await post(id)).status).toBe(201);
	await expect(post(crypto.randomUUID())).rejects.toMatchObject({ status: kind === 'stories' ? 409 : 400 });
	const rows = (await saved(tx, a.writer.id))[kind];
	expect(rows).toHaveLength(100);
	expect(rows).toContainEqual(expect.objectContaining({ id, name: 'Last' }));
}));

type Check = (state: State) => void;
type Edit = [string, () => [Call, ...Check[]], ((tx: Tx) => Promise<void>)?];
function has(table: keyof State, fields: Record<string, unknown>): Check {
	return state => expect(state[table]).toContainEqual(expect.objectContaining(fields));
}
function removed(table: keyof State, fields: Record<string, unknown>): Check {
	return state => {
		has(table, fields)(originalA);
		expect(state[table]).not.toContainEqual(expect.objectContaining(fields));
	};
}
function edits(cases: Edit[]) {
	it.each(cases)('%s: the other writer’s rows stay unchanged', (_, build, prepare) => isolated(async tx => {
		await prepare?.(tx);
		const before = prepare ? await saved(tx, a.writer.id) : originalA;
		const [call, ...checks] = build();
		const response = await request(tx, call);
		expect(response.ok).toBe(true);
		const body = await response.text();
		expect(otherIds.filter(id => body.includes(id))).toEqual([]);
		const after = await saved(tx, a.writer.id);
		expect(after).not.toEqual(before);
		for (const check of checks) check(after);
	}));
}

function insert(type: 'Act' | 'Scene', batch: boolean): Edit {
	return [`insert ${type} between siblings${batch ? ' in batch' : ''}`, () => {
		const row = { type, name: 'Between', position: 1 };
		const item = type === 'Scene' ? { ...row, parentId: a.act1 } : row;
		return [batch ? { route: 'POST entities/batch', body: { entities: [item] } }
			: { route: 'POST entities', body: item }, has('entities', { ...row, parent_id: type === 'Scene' ? a.act1 : null })];
	}];
}

edits([
	insert('Act', false), insert('Act', true), insert('Scene', false), insert('Scene', true),
	['move an act forward', () => [
		{ route: 'PATCH entities/[id]', id: a.act1, body: { position: 2 } },
		has('entities', { id: a.act1, position: 2 }), has('entities', { id: a.act2, position: 1 }),
		has('mapEvents', { id: a.transfer.id, t_position: 2.5 })
	]],
	['move an act back', () => [
		{ route: 'PATCH entities/[id]', id: a.act1, body: { position: 0 } },
		has('entities', { id: a.act1, position: 0 }), has('entities', { id: a.act0, position: 1 }),
		has('mapAnchors', { id: a.snapshot.id, t_position: 0.25 })
	]],
	['reorder scenes', () => [
		{ route: 'PATCH entities/[id]', id: a.middle.id, body: { position: 0 } },
		has('entities', { id: a.middle.id, position: 0 }), has('entities', { id: a.first.id, position: 1 })
	]],
	['move a scene to another act', () => [
		{ route: 'PATCH entities/[id]', id: a.first.id, body: { parentId: a.act0, position: 1, name: 'Moved' } },
		has('entities', { id: a.first.id, parent_id: a.act0, name: 'Moved' }),
		has('relationships', { id: a.link.id, start_act_id: a.act0 }),
		has('mapPlacements', { id: a.placement.id, start_act_id: a.act0 }),
		has('worldMaps', { id: a.variant.id, start_act_id: a.act0 })
	]],
	['delete a scene', () => [
		{ route: 'DELETE entities/[id]', id: a.middle.id }, removed('entities', { id: a.middle.id })
	]],
	['delete an act and its scenes', () => [
		{ route: 'DELETE entities/[id]', id: a.act1 },
		removed('entities', { id: a.act1 }), removed('entities', { parent_id: a.act1 }),
		...[a.first, a.middle, a.last].map(scene => removed('entities', { id: scene.id })),
		has('worldMaps', { name: 'Tides', location_id: null, start_position: null }),
		has('relationships', { from_id: a.hero.id, type: 'rivals', start_position: null })
	]],
	['delete an act with moveScenesTo', () => [
		{ route: 'DELETE entities/[id]', id: a.act1, query: { moveScenesTo: a.act0 } },
		removed('entities', { id: a.act1 }),
		has('intervals', { entity_id: a.cause.id, start_act_id: a.act0, end_act_id: a.act0 }),
		...[a.first, a.middle, a.last].map(scene => has('entities', { id: scene.id, parent_id: a.act0 }))
	], async tx => {
		// #137 covers moving a scene-start range ending at the deleted act’s boundary.
		await tx.delete(intervals).where(eq(intervals.id, a.mixed.id));
	}],
	['resize a range', () => [
		{ route: 'PATCH intervals/[id]', id: a.span.id, body: { startPosition: 0.25, endPosition: 2.75 } },
		has('intervals', { id: a.span.id, start_position: 0.25, end_position: 2.75 })
	]],
	['split a range', () => [
		{ route: 'POST intervals/[id]/split', id: a.span.id, body: { atPosition: 1 } },
		has('intervals', { id: a.span.id, start_position: 0, end_position: 1 }),
		has('intervals', { entity_id: a.hero.id, start_position: 1, end_position: 3 })
	]],
	['merge ranges', () => [
		{ route: 'PATCH intervals/[id]', id: a.left.id, body: { endActId: a.act2 } },
		has('intervals', { id: a.left.id, end_position: 3 }), removed('intervals', { id: a.right.id })
	]],
	['delete a range', () => [
		{ route: 'DELETE intervals/[id]', id: a.span.id }, removed('intervals', { id: a.span.id })
	]],
	['create a dated link', () => [
		{ route: 'POST relationships', body: { fromId: a.hero.id, toId: a.ally.id, type: 'rivals', ...a.dates } },
		has('relationships', { type: 'rivals', start_position: 1, end_position: 2 })
	]],
	['change a dated link', () => [
		{ route: 'PATCH relationships/[id]', id: a.link.id, body: { startActId: a.act0, startSceneId: null } },
		has('relationships', { id: a.link.id, start_position: 0, end_position: 2 })
	]],
	['delete a dated link', () => [
		{ route: 'DELETE relationships/[id]', id: a.link.id }, removed('relationships', { id: a.link.id })
	]],
	['create a part_of link', () => [
		{ route: 'POST relationships', body: { fromId: a.hill.id, toId: a.place.id, type: 'part_of' } },
		has('relationships', { type: 'part_of', from_id: a.hill.id, to_id: a.place.id })
	]],
	['change a part_of link', () => [
		{ route: 'PATCH relationships/[id]', id: a.parent.id, body: { label: 'Harbour' } },
		has('relationships', { id: a.parent.id, label: 'Harbour' })
	]],
	['delete a part_of link', () => [
		{ route: 'DELETE relationships/[id]', id: a.parent.id }, removed('relationships', { id: a.parent.id })
	]]
]);

function placement() {
	return { placeableId: a.ally.id, locationId: a.place.id, mapId: a.map.id, x: 0.4, y: 0.7, ...a.dates };
}
function mapEvent(kind: string, payloadJsonb: unknown, sourceEventId?: string): Call {
	return { route: 'POST maps/[id]/events', id: a.map.id, body: { tPosition: 1.75, kind, payloadJsonb, sourceEventId } };
}
function transfer(factionId: string, causeId: string) {
	return mapEvent('transfer_region', { region_id: a.region.id, new_faction_id: factionId }, causeId);
}
function move(placementId: string) {
	return mapEvent('move_entity', { placement_id: placementId, position: { x: 0.5, y: 0.5 }, tween: 'linear' });
}
function checkRegions(check: (regions: unknown[]) => void): Check {
	return state => {
		const anchors = state.mapAnchors.filter(row => row.world_map_id === a.map.id);
		expect(anchors).toHaveLength(2);
		for (const anchor of anchors) check((anchor.state_jsonb as { regions: unknown[] }).regions);
	};
}
function region() {
	return { id: a.map.id, params: { rid: a.region.id } };
}

edits([
	['create a region linked to a location', () => [
		{ route: 'POST maps/[id]/regions', id: a.map.id, body: { polygon, locationId: a.hill.id } },
		has('relationships', { type: 'part_of', from_id: a.hill.id, to_id: a.place.id }),
		has('factions', { is_system: true }),
		checkRegions(rows => {
			expect(rows).toHaveLength(2);
			expect(rows).toContainEqual(expect.objectContaining({
				region_id: expect.not.stringMatching(a.region.id), locationId: a.hill.id, polygon
			}));
		})
	]],
	['change the location of a region', () => [
		{ route: 'PATCH maps/[id]/regions/[rid]', ...region(), body: { locationId: a.hill.id } },
		has('relationships', { type: 'part_of', from_id: a.hill.id, to_id: a.place.id }),
		removed('relationships', { id: a.parent.id }),
		checkRegions(rows => expect(rows).toContainEqual(expect.objectContaining({ region_id: a.region.id, locationId: a.hill.id })))
	]],
	['delete a linked region', () => [
		{ route: 'DELETE maps/[id]/regions/[rid]', ...region() }, removed('relationships', { id: a.parent.id }),
		checkRegions(rows => expect(rows).not.toContainEqual(expect.objectContaining({ region_id: a.region.id })))
	]],
	['create a placement', () => [
		{ route: 'POST map-placements', body: placement() },
		has('mapPlacements', { placeable_id: a.ally.id, map_id: a.map.id, start_position: 1, end_position: 2 })
	]],
	['move a placement', () => [
		{ route: 'PATCH map-placements/[id]', id: a.placement.id, body: { x: 0.8, y: 0.1 } },
		has('mapPlacements', { id: a.placement.id, x: 0.8, y: 0.1 })
	]],
	['delete a placement', () => [
		{ route: 'DELETE map-placements/[id]', id: a.placement.id }, removed('mapPlacements', { id: a.placement.id })
	]],
	['create a map version', () => [
		{ route: 'POST maps', body: { name: 'Later', locationId: a.hill.id, ...a.dates } },
		has('worldMaps', { name: 'Later', location_id: a.hill.id, start_position: 1, end_position: 2 })
	]],
	['change a map version', () => [
		{ route: 'PATCH maps/[id]', id: a.variant.id, body: { name: 'Old port', ...a.dates, startSceneId: a.middle.id } },
		has('worldMaps', { id: a.variant.id, name: 'Old port', start_scene_id: a.middle.id })
	]],
	['duplicate a map', () => [
		{ route: 'POST maps/[id]/duplicate', id: a.map.id }, has('worldMaps', { name: 'Island (copy)', location_id: null })
	]],
	['delete a map', () => [
		{ route: 'DELETE maps/[id]', id: a.map.id }, removed('worldMaps', { id: a.map.id }),
		removed('mapAnchors', { world_map_id: a.map.id }), removed('mapEvents', { world_map_id: a.map.id })
	]],
	['paint map cells', () => [
		mapEvent('paint_cells', { cells: [{ x: 1, y: 1, biome: 'forest' }] }),
		has('mapEvents', { world_map_id: a.map.id, kind: 'paint_cells',
			payload_jsonb: { cells: [{ x: 1, y: 1, biome: 'forest' }] } })
	]],
	['erase paint on a named layer', () => [
		mapEvent('paint_stroke', { mode: 'erase', layerId: 'river', brushSize: 0.1, softness: 0, path: [{ x: 0.2, y: 0.4 }] }),
		has('mapEvents', { world_map_id: a.map.id, kind: 'paint_stroke',
			payload_jsonb: expect.objectContaining({ mode: 'erase', layerId: 'river' }) })
	]],
	['undo a map event', () => [
		{ route: 'POST maps/[id]/events/undo', id: a.map.id },
		has('mapEvents', { id: a.transfer.id, undone_at: expect.any(String) })
	]],
	['save a map snapshot', () => [
		{ route: 'POST maps/[id]/anchors', id: a.map.id, body: { tPosition: 2, stateJsonb: a.snapshot.stateJsonb } },
		has('mapAnchors', { world_map_id: a.map.id, t_position: 2,
			state_jsonb: expect.objectContaining({ regions: [expect.objectContaining({ region_id: a.region.id, faction_id: a.red.id })] }) })
	]],
	['change region ownership', () => [
		transfer(a.red.id, a.cause.id),
		has('mapEvents', { kind: 'transfer_region', t_position: 1.75, source_event_id: a.cause.id,
			payload_jsonb: { region_id: a.region.id, new_faction_id: a.red.id } })
	]],
	['record movement on a map', () => [
		move(a.placement.id), has('mapEvents', { kind: 'move_entity', world_map_id: a.map.id,
			payload_jsonb: expect.objectContaining({ placement_id: a.placement.id, position: { x: 0.5, y: 0.5 } }) })
	]],
	['hide a map layer', () => [
		{ route: 'PATCH world-map-layer-prefs', body: { worldMapId: a.map.id, layerKey: 'grid', visible: 0 } },
		has('worldMapLayerPrefs', { world_map_id: a.map.id, layer_key: 'grid', visible: 0 })
	]],
	['rename a faction', () => [
		{ route: 'PATCH factions/[id]', id: a.red.id, body: { name: 'Scarlet' } },
		has('factions', { id: a.red.id, name: 'Scarlet' })
	]],
	['delete a faction', () => [
		{ route: 'DELETE factions/[id]', id: a.unused.id }, removed('factions', { id: a.unused.id })
	]]
]);

function saveBoard(entityId: string, mapId: string): Call {
	const document = emptyDocument();
	for (const kind of ['entity', 'map'] as const) {
		document.elements.push({ id: crypto.randomUUID(), type: 'reference', x: 0, y: 0,
			width: 200, height: 90, color: '#123456', target: { kind, id: kind === 'entity' ? entityId : mapId } });
	}
	return { route: 'PUT whiteboards/[id]', id: a.board.id, body: { revision: 0, name: 'Plan', document } };
}

const graph = { windowId: 'graph' };
const point = (entityId: string) => ({ entityId, x: 12, y: 34, pinned: 1 });
const appearance = { theme: 'dark', accentColor: '#abcdef' };
const patch = { version: 1, set: { appearance } };

edits([
	['create a note in a folder', () => [
		{ route: 'POST notes/entries', body: { parentId: a.folder.id, name: 'New note', body: 'Opening' } },
		has('entities', { name: 'New note', parent_id: a.folder.id, data: { body: 'Opening' } })
	]],
	['move and edit a note', () => [
		{ route: 'PATCH notes/entries/[id]', id: a.note.id, body: { folderId: a.target.id, body: 'Changed' } },
		has('entities', { id: a.note.id, parent_id: a.target.id, data: { body: 'Changed' } })
	]],
	['delete a note', () => [
		{ route: 'DELETE notes/entries/[id]', id: a.note.id }, removed('entities', { id: a.note.id })
	]],
	['create a nested folder', () => [
		{ route: 'POST notes/folders', body: { name: 'Nested', parentId: a.folder.id } },
		has('entities', { name: 'Nested', parent_id: a.folder.id, data: { isFolder: true } })
	]],
	// Folders accept a parent at creation; only entries can move between folders.
	['rename a folder', () => [
		{ route: 'PATCH notes/folders/[id]', id: a.folder.id, body: { name: 'Ideas' } },
		has('entities', { id: a.folder.id, name: 'Ideas' })
	]],
	['delete a folder and its notes', () => [
		{ route: 'DELETE notes/folders/[id]', id: a.folder.id },
		removed('entities', { id: a.folder.id }), removed('entities', { id: a.note.id })
	]],
	['save canvas position', () => [
		{ route: 'PUT canvas-positions', body: point(a.hero.id) },
		has('canvasPositions', { entity_id: a.hero.id, x: 12, y: 34 })
	]],
	['pin a window position', () => [
		{ route: 'PUT canvas-positions/window/[windowId]', params: graph, body: point(a.hero.id) },
		has('windowCanvasState', { entity_id: a.hero.id, x: 12, y: 34, pinned: 1 })
	]],
	['save window positions together', () => [
		{ route: 'POST canvas-positions/window/[windowId]/batch', params: graph, body: [point(a.hero.id), point(a.ally.id)] },
		...[a.hero, a.ally].map(row => has('windowCanvasState', { entity_id: row.id, x: 12, y: 34, pinned: 1 }))
	]],
	['clear window positions', () => [
		{ route: 'DELETE canvas-positions/window/[windowId]', params: graph },
		removed('windowCanvasState', { window_id: graph.windowId })
	]],
	['save a whiteboard with entity and map references', () => [
		saveBoard(a.hero.id, a.map.id),
		has('whiteboards', { id: a.board.id, name: 'Plan', revision: 1,
			document: expect.objectContaining({ elements: [
				expect.objectContaining({ target: { kind: 'entity', id: a.hero.id } }),
				expect.objectContaining({ target: { kind: 'map', id: a.map.id } })
			] }) })
	]],
	['save preferences', () => [
		{ route: 'PATCH preferences', body: { ...patch, profileId } },
		has('userPreferences', { profile_id: profileId, version: 2, data: { appearance } })
	]],
	['save preferences without a profile stamp when only one profile exists', () => [
		{ route: 'PATCH preferences', body: patch },
		has('userPreferences', { profile_id: profileId, version: 2, data: { appearance } })
	], async tx => {
		await tx.delete(userPreferences).where(and(eq(userPreferences.storyId, a.story.id), eq(userPreferences.profileId, secondProfile)));
	}],
	['create a profile', () => [
		{ route: 'POST preferences/profiles', body: { name: 'Writing' } }, has('userPreferences', { name: 'Writing' })
	]],
	['rename a profile', () => [
		{ route: 'PATCH preferences/profiles/[id]', id: secondProfile, body: { name: 'Editing' } },
		has('userPreferences', { profile_id: secondProfile, name: 'Editing' })
	]],
	['activate a profile', () => [
		{ route: 'POST preferences/profiles/[id]/activate', id: secondProfile },
		has('userPreferences', { profile_id: secondProfile, is_active: 1 }),
		has('userPreferences', { profile_id: profileId, is_active: 0 })
	]],
	['delete an inactive profile', () => [
		{ route: 'DELETE preferences/profiles/[id]', id: secondProfile }, removed('userPreferences', { profile_id: secondProfile })
	]],
	['create a preset', () => [
		{ route: 'POST preferences/presets', body: { name: 'Night', appearance } },
		has('appearancePresets', { name: 'Night', appearance })
	]],
	['delete a preset', () => [
		{ route: 'DELETE preferences/presets/[id]', id: presetId }, removed('appearancePresets', { preset_id: presetId })
	]]
]);


type Refusal = [string, () => Call, number, string?];
const refused: Refusal[] = [
	['save a foreign map on a board', () => saveBoard(a.hero.id, b.map.id), 400, 'References must belong to this story.'],
	['save a foreign entity on a board', () => saveBoard(b.hero.id, a.map.id), 400, 'References must belong to this story.'],
	['move a scene to a foreign act', () => ({ route: 'PATCH entities/[id]', id: a.middle.id,
		body: { parentId: b.act1, position: 1, name: 'Moved' } }), 400],
	['move scenes on act deletion to a foreign act', () => ({ route: 'DELETE entities/[id]', id: a.act1,
		query: { moveScenesTo: b.act0 } }), 400],
	['replay a foreign character draft', () => ({ route: 'POST entities',
		body: { type: 'Character', name: b.hero.name, draftId: b.hero.id } }), 409],
	['create a region with a foreign location', () => ({ route: 'POST maps/[id]/regions', id: a.map.id,
		body: { polygon, locationId: b.hill.id } }), 400, 'Location not found'],
	['link a region to a foreign location', () => ({ route: 'PATCH maps/[id]/regions/[rid]', ...region(),
		body: { locationId: b.hill.id } }), 400, 'Location not found'],
	['record a foreign cause', () => transfer(a.red.id, b.cause.id), 400],
	['transfer to a foreign faction', () => transfer(b.red.id, a.cause.id), 400, 'new_faction_id not found'],
	['move a foreign placement on an owned map', () => move(b.placement.id), 400],
	['use a foreign faction in a snapshot', () => {
		const stateJsonb = structuredClone(a.snapshot.stateJsonb) as { regions: { faction_id: string }[] };
		stateJsonb.regions[0].faction_id = b.red.id;
		return { route: 'POST maps/[id]/anchors', id: a.map.id, body: { tPosition: 2, stateJsonb } };
	}, 400],
	['move a note into a foreign folder', () => ({ route: 'PATCH notes/entries/[id]', id: a.note.id,
		body: { folderId: b.target.id, body: 'Changed' } }), 400],
	['update a foreign map with invalid grid bounds', () => ({ route: 'PATCH maps/[id]', id: b.map.id,
		body: { gridCellsX: 0 } }), 404],
	['update a foreign link with invalid dates', () => ({ route: 'PATCH relationships/[id]', id: b.link.id,
		body: { startActId: a.hero.id } }), 404]
];

// Check the specific refusal so a later date calculation cannot mask a missing ownership check.
for (const field of ['startActId', 'endActId', 'startSceneId', 'endSceneId', 'placeableId', 'locationId'] as const) {
	const foreign = () => field === 'placeableId' ? b.hero.id : field === 'locationId' ? b.place.id : b.dates[field];
	const column = field.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
	const message = `${column} does not reference an existing entity`;
	if (field !== 'placeableId' && field !== 'locationId') {
		refused.push(
			[`create a map version with foreign ${field}`, () => ({ route: 'POST maps',
				body: { name: 'Later', locationId: a.hill.id, ...a.dates, [field]: foreign() } }), 400, message],
			[`change a map version to foreign ${field}`, () => ({ route: 'PATCH maps/[id]',
				id: a.variant.id, body: { [field]: foreign() } }), 400, message]
		);
	}
	refused.push(
		[`create a placement with foreign ${field}`, () => ({ route: 'POST map-placements',
			body: { ...placement(), [field]: foreign() } }), 400, message],
		[`change a placement to foreign ${field}`, () => ({ route: 'PATCH map-placements/[id]',
			id: a.placement.id, body: { [field]: foreign() } }), 400, message]
	);
}

it.each(refused)('refuses to %s without changing either account', (_, build, status, message) => isolated(async tx => {
	const result = request(tx, build());
	await expect(result).rejects.toMatchObject({ status });
	if (message) await expect(result).rejects.toHaveProperty('body.message', message);
	expect(await saved(tx, a.writer.id)).toEqual(originalA);
}));

it('stores an uploaded image only on the selected map', () => isolated(async tx => {
	const image = { url: '/api/images/test.png', width: 800, height: 600 };
	const upload = vi.spyOn(images, 'uploadImage').mockResolvedValue(image);
	try {
		const response = await request(tx, { route: 'POST maps/[id]/upload-image', id: a.map.id });
		expect(response.ok).toBe(true);
		const after = await saved(tx, a.writer.id);
		has('worldMaps', { id: a.map.id, base_image_url: image.url })(after);
		const otherMaps = (state: State) => state.worldMaps.filter(row => row.id !== a.map.id);
		expect(otherMaps(after)).toEqual(otherMaps(originalA));
	} finally {
		upload.mockRestore();
	}
}));

it('follows only the writer’s map causes, factions and layer settings', () => isolated(async tx => {
	const trace = await request(tx, { route: 'GET maps/[id]/provenance', id: a.map.id,
		query: { regionId: a.region.id, t: '2' } });
	expect(await trace.json()).toMatchObject({ status: 'found', chain: [{ eventId: a.cause.id }, { eventId: a.reason.id }] });
	const count = await request(tx, { route: 'GET factions/[id]/dependents', id: a.blue.id });
	expect(await count.json()).toEqual({ dependentEventCount: 1 });
	const layers = await request(tx, { route: 'GET world-map-layer-prefs', query: { worldMapId: a.map.id } });
	expect(await layers.json()).toMatchObject([{ worldMapId: a.map.id, layerKey: 'grid', visible: 1 }]);
}));

it('creates a story’s own Neutral faction and uses it in every snapshot of a new region', () => isolated(async tx => {
	expect(originalA.factions.some(row => row.is_system)).toBe(false);
	const response = await request(tx, { route: 'POST maps/[id]/regions', id: a.map.id, body: { polygon } });
	expect(response.status).toBe(201);
	const { id } = await response.json();
	const after = await saved(tx, a.writer.id);
	const neutral = after.factions.filter(row => row.is_system);
	expect(neutral).toMatchObject([{ name: 'Neutral', user_id: a.story.id }]);
	const owned = new Set(after.factions.map(row => row.id));
	const anchors = after.mapAnchors.filter(row => row.world_map_id === a.map.id);
	expect(anchors).toHaveLength(2);
	for (const anchor of anchors) {
		const { regions } = anchor.state_jsonb as { regions: { region_id: string; faction_id: string }[] };
		expect(regions).toContainEqual(expect.objectContaining({ region_id: id, faction_id: neutral[0].id }));
		for (const region of regions) expect(owned.has(region.faction_id)).toBe(true);
	}
	for (const event of after.mapEvents) {
		const { new_faction_id } = event.payload_jsonb as { new_faction_id: string };
		expect(owned.has(new_faction_id)).toBe(true);
	}
}));

it('keeps another story’s newer factions off page two', () => isolated(async tx => {
	const first = await request(tx, { route: 'GET factions', query: { limit: '1' } });
	const { rows, next_cursor } = await first.json();
	expect(next_cursor).toEqual(expect.any(String));
	const rest = await request(tx, { route: 'GET factions', query: { after: next_cursor } });
	const pageTwo = await rest.json();
	expect(pageTwo.next_cursor).toBeNull();
	expect(pageTwo.rows).toMatchObject([{ storyId: a.story.id }, { storyId: a.story.id }]);
	const all = [...rows, ...pageTwo.rows];
	expect(all.map(row => row.id).sort()).toEqual(originalA.factions.map(row => row.id).sort());
}));

it('replays a saved preset only within the writer’s story', () => isolated(async tx => {
	// Both stories start with the same ID. Only the other writer keeps the original.
	await tx.delete(appearancePresets).where(eq(appearancePresets.storyId, a.story.id));
	expect(originalB.appearancePresets).toMatchObject([{ preset_id: presetId, name: 'Preset' }]);
	const body = { name: 'Night', presetId, appearance };
	const post = () => request(tx, { route: 'POST preferences/presets', body });
	const created = await post();
	expect(created.ok).toBe(true);
	const answer = await created.json();
	expect(answer).toEqual({ ...body, builtin: false });
	const before = await saved(tx, a.writer.id);
	expect(before.appearancePresets).toMatchObject([
		{ user_id: a.story.id, preset_id: presetId, name: 'Night', appearance }
	]);
	expect(await saved(tx, b.writer.id)).toEqual(originalB);
	const replay = await post();
	expect(replay.ok).toBe(true);
	expect(await replay.json()).toEqual(answer);
	expect(await saved(tx, a.writer.id)).toEqual(before);
}));

it('rolls back a reorder that would overlap two ranges of the same character', () => isolated(async tx => {
	const resize = await request(tx, { route: 'PATCH intervals/[id]', id: a.left.id, body: { endActId: a.act1 } });
	expect(resize.ok).toBe(true);
	const before = await saved(tx, a.writer.id);
	await expect(request(tx, { route: 'PATCH entities/[id]', id: a.act0, body: { position: 2 } }))
		.rejects.toMatchObject({ status: 409, body: { message: expect.stringContaining('Ally') } });
	expect(await saved(tx, a.writer.id)).toEqual(before);
}));

it('refuses a headerless request when another writer owns the story matching the account ID', () => isolated(async tx => {
	const before = await saved(tx, a.writer.id);
	await expect(request(tx, { route: 'GET entities' })).rejects.toMatchObject({
		status: 404, body: { message: 'Story not found' }
	});
	expect(await saved(tx, a.writer.id)).toEqual(before);
}, async tx => {
	// Keep the story populated so returning it would disclose actual entities.
	await tx.update(stories).set({ userId: b.writer.id }).where(eq(stories.id, a.writer.id));
}));

it('provisions only the signed-in writer’s missing original story', () => isolated(async tx => {
	const id = crypto.randomUUID();
	const writer = { id, email: `${id}@example.test`, name: 'New writer' };
	await tx.insert(user).values(writer);
	await tx.delete(stories).where(eq(stories.id, id));
	const response = await request(tx, { route: 'GET entities' }, writer);
	expect(response.ok).toBe(true);
	expect((await saved(tx, id)).stories).toMatchObject([{ id, user_id: id }]);
	expect(await saved(tx, a.writer.id)).toEqual(originalA);
}));

it.each(['act', 'scene'])('treats a foreign %s like a missing one when dating an owned link', kind => isolated(async tx => {
	async function refusal(id: string) {
		const body = kind === 'act' ? { startActId: id, startSceneId: null } : { startSceneId: id };
		const result = request(tx, { route: 'PATCH relationships/[id]', id: a.link.id, body });
		await expect(result).rejects.toMatchObject({ status: 400 });
		// The current error can echo the supplied ID, but no other details about the row.
		return result.catch(err => JSON.stringify(err.body).replaceAll(id, '<id>'));
	}
	expect(await refusal(kind === 'act' ? b.act1 : b.first.id)).toEqual(await refusal(crypto.randomUUID()));
	expect(await saved(tx, a.writer.id)).toEqual(originalA);
}));
