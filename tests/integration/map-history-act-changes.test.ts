import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import { entities, mapAnchors, mapEvents, worldMaps } from '../../src/lib/server/db/schema.js';
import { projectState, type ProjectionAnchor } from '../../src/lib/features/map/projection.js';
import { createMapEvent, undoLatestMapEvent } from '../../src/lib/server/world-map-v3.js';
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
	}, [{ id: 'marker', x: 0, y: 0, startPosition: null, endPosition: null }]);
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
	it('can undo and replay paint between compressed snapshots after a further reorder', async () => {
		await db.insert(mapAnchors).values([0.1, 0.2, 0.3, 1].map((tPosition) => ({
			worldMapId, tPosition, stateJsonb: { cells: [] }
		})));
		const stroke = {
			path: [{ x: 0.1, y: 0.1 }], brushSize: 0.05, softness: 0.5, mode: 'fill', textureKey: 'Grass'
		};
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', tPosition: 0.25, payloadJsonb: stroke
		});
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		expect((await PATCH(request(acts.act2, { position: 0 }))).status).toBe(200);
		const after = await history();
		const t = after.events[0].tPosition;
		expect(t).toBeGreaterThan(after.anchors[2].tPosition);
		expect(t).toBeLessThan(after.anchors[3].tPosition);
		expect(after.frame(t).strokes).toHaveLength(1);
		expect(after.frame(1.5).strokes).toHaveLength(0);
		const [undone] = await undoLatestMapEvent(db, storyId, worldMapId);
		expect((await history()).frame(t).strokes).toHaveLength(0);
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', tPosition: undone.tPosition, payloadJsonb: undone.payloadJsonb
		});
		expect((await history()).frame(t).strokes).toEqual(after.frame(t).strokes);
	});

	it('keeps idle paint at zero when moving scenes out of the first act, including undo and redo', async () => {
		const [scene] = await db.insert(entities).values({
			storyId, type: 'Scene', parentId: acts.act0, name: 'Departure', position: 0
		}).returning();
		const commandId = crypto.randomUUID();
		const [undone, first, second] = await db.insert(mapEvents).values([
			{ ...paint(0, 9), undoneAt: new Date() },
			{ ...paint(0, 1), commandId }, { ...paint(0, 2), commandId }
		]).returning();
		const before = await history();
		expect((await DELETE(request(acts.act0, undefined, `?moveScenesTo=${acts.act2}`))).status).toBe(204);
		const after = await history();
		expect(after.frame(0).cells).toEqual(before.frame(1).cells);
		expect(after.events).toEqual(before.events);
		expect(await db.select().from(mapEvents).where(eq(mapEvents.id, undone.id))).toEqual([undone]);
		const [moved] = await db.select().from(entities).where(eq(entities.id, scene.id));
		expect(moved.parentId).toBe(acts.act2);
		const stroke = await undoLatestMapEvent(db, storyId, worldMapId);
		expect(stroke.map((e) => e.id).sort()).toEqual([first.id, second.id].sort());
		expect((await history()).frame(0).cells).toEqual([]);
		for (const event of stroke.reverse()) {
			await createMapEvent(db, storyId, worldMapId, {
				kind: 'paint_cells', tPosition: event.tPosition, payloadJsonb: event.payloadJsonb
			});
		}
		expect((await history()).frame(0).cells.map((c) => c.x).sort()).toEqual([1, 2]);
	});

	it('keeps paint on the right side of each snapshot through adjacent middle and first deletes', async () => {
		const snapshots = await db.insert(mapAnchors).values([0.5, 1.5, 1.75, 2.5].map((tPosition, x) => ({
			worldMapId, tPosition, stateJsonb: { cells: [cell(x)] }
		}))).returning();
		// Reverse creation order. The snapshot wins its tie, not the paint just after it.
		await db.insert(mapEvents).values([
			paint(2, 8), paint(1.875, 7), paint(1.75, 6), paint(1.25, 5), paint(0.75, 4)
		]);
		const before = await history();
		expect(before.frame(2).cells).toEqual([cell(2), cell(7), cell(8)]);
		expect((await DELETE(request(acts.act1))).status).toBe(204);
		const middle = await history();
		expect(middle.frame(0.99).cells).toEqual(before.frame(0.99).cells);
		expect(middle.frame(1).cells).toEqual(before.frame(2).cells);
		expect(middle.frame(1.5).cells).toEqual(before.frame(2.5).cells);
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		const first = await history();
		expect(first.frame(0.01).cells).toEqual(before.frame(2).cells);
		expect(first.frame(0.5).cells).toEqual(before.frame(2.5).cells);
		for (const { anchors, events } of [middle, first]) {
			expect(anchors[0]).toEqual(before.anchors[0]);
			expect(anchors.slice(1).map((a) => a.id)).toEqual(snapshots.map((a) => a.id));
			expect(events.map((e) => e.id)).toEqual(before.events.map((e) => e.id));
			expect(events[1].tPosition).toBeLessThan(anchors[2].tPosition);
			expect(events[2].tPosition).toBe(anchors[3].tPosition);
			expect(events[3].tPosition).toBeGreaterThan(anchors[3].tPosition);
			expect(events[4].tPosition).toBeGreaterThan(events[3].tPosition);
		}
	});

	it('retains the last act’s ending, then the only act’s history for the idle map', async () => {
		await DELETE(request(acts.act1));
		await db.insert(mapAnchors).values([0.25, 1.25, 1.75].map((tPosition, x) => ({
			worldMapId, tPosition, stateJsonb: { cells: [cell(x)] }
		})));
		await db.insert(mapEvents).values([paint(0.5, 3), paint(1.5, 4), paint(2, 5)]);
		const before = await history();
		expect((await DELETE(request(acts.act2))).status).toBe(204);
		const last = await history();
		expect(last.frame(0.99).cells).toEqual(before.frame(0.99).cells);
		expect(last.frame(1).cells).toEqual([cell(2), cell(5)]);
		expect(last.events[2].tPosition).toBe(1);
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		const idle = await history();
		expect(idle.anchors.map((a) => a.id)).toEqual(before.anchors.map((a) => a.id));
		expect(idle.events.map((e) => e.id)).toEqual(before.events.map((e) => e.id));
		expect(idle.frame(idle.events[2].tPosition).cells).toEqual([cell(2), cell(5)]);
	});

	it('keeps same-time movement winners and undone keyframes across a middle delete', async () => {
		const move = (x: number) => ({
			worldMapId, kind: 'move_entity', tPosition: 1.5, createdAt: new Date(1000 * x),
			payloadJsonb: { placement_id: 'marker', position: { x, y: 0.5 }, tween: 'linear' }
		});
		await db.insert(mapEvents).values([
			move(0.2), move(0.4), { ...move(0.6), undoneAt: new Date() }, { ...move(0.7), tPosition: 1.25 }
		]);
		expect((await DELETE(request(acts.act1))).status).toBe(204);
		const after = await history();
		expect(after.frame(0.5).artifactOverrides.get('marker')).toEqual({ x: 0, y: 0 });
		expect(after.frame(1).artifactOverrides.get('marker')).toEqual({ x: 0.4, y: 0.5 });
		expect(after.events[1].tPosition).toBe(after.events[2].tPosition);
		const all = await db.select().from(mapEvents);
		expect(all).toHaveLength(4);
		expect(all.find((row) => row.undoneAt)?.tPosition).toBe(after.events[1].tPosition);
	});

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
