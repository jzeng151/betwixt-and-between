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
