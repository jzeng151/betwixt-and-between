import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import { entities, mapAnchors, mapEvents, worldMaps } from '../../src/lib/server/db/schema.js';
import { projectState, type ProjectionAnchor } from '../../src/lib/features/map/projection.js';
import { DELETE, PATCH } from '../../src/routes/api/entities/[id]/+server.js';

let db: TestDb;
let storyId: string;
let worldMapId: string;
let acts: Awaited<ReturnType<typeof seedActs>>;

function request(id: string, body?: unknown, query = ''): Parameters<typeof DELETE>[0] {
	return {
		url: new URL(`http://localhost/api/entities/${id}${query}`),
		params: { id },
		request: { json: async () => body },
		locals: { db, user: { id: storyId } }
	} as Parameters<typeof DELETE>[0];
}

const cell = (x: number) => ({ x, y: 0, biome: 'Grass' });
const paint = (tPosition: number, x: number) => ({
	worldMapId, tPosition, kind: 'paint_cells', payloadJsonb: { cells: [cell(x)] }
});

async function history() {
	const anchors = await db.select().from(mapAnchors).where(eq(mapAnchors.worldMapId, worldMapId))
		.orderBy(mapAnchors.tPosition);
	const events = await db.select().from(mapEvents)
		.where(and(eq(mapEvents.worldMapId, worldMapId), isNull(mapEvents.undoneAt)))
		.orderBy(mapEvents.tPosition, mapEvents.createdAt, mapEvents.id);
	const frame = (t: number) => projectState(t, anchors as ProjectionAnchor[], events, {
		allowedFactions: new Map(), allowedRegions: new Set()
	});
	return { anchors, events, frame };
}

beforeEach(async () => {
	db = await createTestDb();
	storyId = (await seedTestUser(db)).id;
	acts = await seedActs(db, storyId);
	const [map] = await db.insert(worldMaps).values({ storyId, name: 'Atlas' }).returning();
	worldMapId = map.id;
	await db.insert(mapAnchors).values({ worldMapId, tPosition: sql`'-Infinity'::float8`, stateJsonb: { cells: [] } });
});

describe('Map history across act changes', () => {
	it('keeps the exact story end with its act, ahead of the next opening, even on a second reorder', async () => {
		const [end, opening] = await db.insert(mapAnchors).values([
			{ worldMapId, tPosition: 3, stateJsonb: { cells: [cell(3)] } },
			{ worldMapId, tPosition: 0, stateJsonb: { cells: [cell(0)] } }
		]).returning();
		await db.insert(mapEvents).values([paint(3, 4), paint(2.75, 1)]);
		expect((await PATCH(request(acts.act2, { position: 0 }))).status).toBe(200);
		const after = await history();
		expect(after.anchors.slice(1).map((a) => a.id)).toEqual([end.id, opening.id]);
		expect(after.events[0].tPosition).toBe(0.75);
		expect(after.events[1].tPosition).toBe(after.anchors[1].tPosition);
		expect(after.anchors[1].tPosition).toBeLessThan(1);
		expect(after.anchors[1].tPosition).toBeCloseTo(1, 12);
		expect(after.frame(1).cells).toEqual([cell(0)]);
		expect((await PATCH(request(acts.act2, { position: 1 }))).status).toBe(200);
		const again = await history();
		expect(again.anchors[2].id).toBe(end.id);
		expect(again.anchors[2].tPosition).toBeLessThan(2);
		expect(again.anchors[2].tPosition).toBeCloseTo(2, 12);
		expect(again.events[1].tPosition).toBe(again.anchors[2].tPosition);
	});

	it('shifts a snapshot and event at the end of the surviving last act on delete', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 3, stateJsonb: { cells: [cell(3)] } });
		await db.insert(mapEvents).values(paint(3, 4));
		expect((await DELETE(request(acts.act1))).status).toBe(204);
		const after = await history();
		expect(after.anchors[1].tPosition).toBe(2);
		expect(after.events[0].tPosition).toBe(2);
		expect(after.frame(2).cells).toEqual([cell(3)]);
	});

	it.each(['reorder', 'delete'])('drops only this story’s automatic checkpoints on %s', async (change) => {
		const other = await seedTestUser(db);
		const [otherMap] = await db.insert(worldMaps).values({ storyId: other.id, name: 'Other' }).returning();
		const checkpoint = { tPosition: 1.5, isSynthetic: true, stateJsonb: { cells: [cell(0), cell(1)] } };
		const [, foreign, authored] = await db.insert(mapAnchors).values([
			{ worldMapId, ...checkpoint },
			{ worldMapId: otherMap.id, ...checkpoint },
			{ worldMapId, tPosition: 2.5, stateJsonb: { cells: [cell(2)] } }
		]).returning();
		await db.insert(mapEvents).values([paint(0.5, 0), paint(1.5, 1)]);
		if (change === 'reorder') {
			expect((await PATCH(request(acts.act0, { position: 1 }))).status).toBe(200);
		} else {
			expect((await DELETE(request(acts.act0))).status).toBe(204);
		}
		const after = await history();
		expect(after.anchors.map((a) => a.tPosition)).toEqual([-Infinity, change === 'reorder' ? 2.5 : 1.5]);
		expect(after.anchors[1].id).toBe(authored.id);
		expect(await db.select().from(mapAnchors).where(eq(mapAnchors.id, foreign.id))).toEqual([foreign]);
		if (change === 'reorder') {
			expect(after.frame(0.5).cells).toEqual([cell(1)]);
			expect(after.events.map((row) => row.payloadJsonb)).toEqual([paint(1.5, 1).payloadJsonb, paint(0.5, 0).payloadJsonb]);
		}
	});
});
