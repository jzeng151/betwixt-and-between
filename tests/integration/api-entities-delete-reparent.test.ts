/**
 * Integration tests for DELETE /api/entities/[id] with optional scene
 * reparenting. Decisions D9 / Issue 7B and the P2-3 fix (locked 2026-04-29
 * in /plan-eng-review).
 *
 * The handler accepts an optional `?moveScenesTo=<targetActId>` query param.
 * Without it, default cascade applies. With it, the handler:
 *   1. UPDATEs scenes' parent_id → target, position appended at end of target's
 *      existing scenes.
 *   2. UPDATEs intervals' start_act_id / end_act_id to target where the
 *      anchored scene is being reparented (P2-3 critical fix).
 *   3. DELETEs source act (FK cascade picks up remaining intervals).
 *   4. Recomputes survivors.
 *   5. Atomic in db.transaction.
 *
 * Tests are RED until the implementation lands.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq, and, asc } from 'drizzle-orm';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals } from '../../src/lib/server/db/schema.js';
import * as timeline from '../../src/lib/server/intervals.js';
import { writeInterval } from '../../src/lib/server/intervals.js';

let currentDb: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

// vi.mock removed — routes now read event.locals.db (T8b S5' A1)

const { POST } = await import('../../src/routes/api/entities/+server.js');
const { POST: batchPost } = await import('../../src/routes/api/entities/batch/+server.js');
const intervalList = await import('../../src/routes/api/intervals/+server.js');
const intervalRoute = await import('../../src/routes/api/intervals/[id]/+server.js');
const idRoute = await import('../../src/routes/api/entities/[id]/+server.js');

function mkEvent(overrides: { url?: URL; params?: Record<string, string>; body?: unknown } = {}): any {
	return {
		url: overrides.url ?? new URL('http://localhost/api/entities/x'),
		params: overrides.params ?? {},
		request: {
			json: async () => overrides.body
		},
		locals: {
			db: currentDb,
			user: { id: userId, name: 'Test User', email: 'test@test.com', emailVerified: true },
			session: { id: crypto.randomUUID(), userId, expiresAt: new Date(Date.now() + 86400000), token: 'test-token' },
		}
	};
}

describe('DELETE /api/entities/[id] — Act delete cascade and reparent', () => {
	let acts: { act0: string; act1: string; act2: string };
	let ellie: string;

	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
		acts = await seedActs(currentDb, userId);
		const [c] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Ellie' })
			.returning();
		ellie = c.id;
	});

	it('default cascade (no moveScenesTo): act + scenes + intervals all vanish, survivors recompute', async () => {
		// 2 scenes in act1.
		const [s0] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 })
			.returning();
		await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S1', parentId: acts.act1, position: 1 });

		// Interval anchored inside act1.
		await writeInterval(currentDb, {
			entityId: ellie,
			startActId: acts.act1,
			startSceneId: s0.id,
			endActId: acts.act1,
			endSceneId: s0.id
		}, userId);
		// Survivor: interval in act2 → [2, 3).
		const [damienE] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Damien' })
			.returning();
		await writeInterval(currentDb, {
			entityId: damienE.id,
			startActId: acts.act2,
			endActId: acts.act2
		}, userId);

		const url = new URL(`http://localhost/api/entities/${acts.act1}`);
		await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));

		// Scenes for act1 gone.
		const remainingScenes = await currentDb
			.select()
			.from(entities)
			.where(eq(entities.parentId, acts.act1));
		expect(remainingScenes).toHaveLength(0);

		// Only Damien's interval remains.
		const remaining = await currentDb.select().from(intervals);
		expect(remaining).toHaveLength(1);
		expect(remaining[0].entityId).toBe(damienE.id);

		// REGRESSION (Decision D1): position now reflects the new act ordering.
		// act1 was index 1; after delete, original act2 (now sole survivor besides
		// act0) sits at index 1. Damien's [2, 3) becomes [1, 2).
		expect(remaining[0].startPosition).toBeCloseTo(1.0, 9);
		expect(remaining[0].endPosition).toBeCloseTo(2.0, 9);
	});

	it('moveScenesTo reparents scenes: scenes UPDATE parent_id to target, appended at end', async () => {
		// 2 scenes in act1, 1 scene in act2 (target gets 2 scenes appended after position 0).
		const [s0] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 })
			.returning();
		const [s1] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S1', parentId: acts.act1, position: 1 })
			.returning();
		await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'Existing', parentId: acts.act2, position: 0 });

		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act2}`
		);
		await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));

		// Scenes now belong to act2, appended after the existing scene.
		const inTarget = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.parentId, acts.act2), eq(entities.type, 'Scene')))
			.orderBy(asc(entities.position));
		expect(inTarget).toHaveLength(3);

		const movedS0 = inTarget.find((s) => s.id === s0.id);
		const movedS1 = inTarget.find((s) => s.id === s1.id);
		expect(movedS0).toBeDefined();
		expect(movedS1).toBeDefined();
		// Appended after position 0 → positions 1 and 2 (in original order).
		expect(movedS0?.position).toBe(1);
		expect(movedS1?.position).toBe(2);
	});

	it('moveScenesTo updates intervals.start_act_id / end_act_id (P2-3 critical fix)', async () => {
		const [s0] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 })
			.returning();
		const [s1] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S1', parentId: acts.act1, position: 1 })
			.returning();

		// Interval anchored to scenes inside act1.
		await writeInterval(currentDb, {
			entityId: ellie,
			startActId: acts.act1,
			startSceneId: s0.id,
			endActId: acts.act1,
			endSceneId: s1.id
		}, userId);

		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act2}`
		);
		await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));

		// Without P2-3, FK cascade would have nuked the interval on act1 delete.
		// With P2-3, start_act_id and end_act_id were UPDATEd to act2 BEFORE the
		// source delete, so the interval survives anchored to act2.
		const remaining = await currentDb.select().from(intervals);
		expect(remaining).toHaveLength(1);
		expect(remaining[0].startActId).toBe(acts.act2);
		expect(remaining[0].endActId).toBe(acts.act2);
		// Scene anchors preserved.
		expect(remaining[0].startSceneId).toBe(s0.id);
		expect(remaining[0].endSceneId).toBe(s1.id);
	});

	it('moveScenesTo: source act is deleted after reparent', async () => {
		await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 });
		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act2}`
		);
		const res = await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));
		expect(res.status).toBe(204);

		const [stillThere] = await currentDb
			.select()
			.from(entities)
			.where(eq(entities.id, acts.act1));
		expect(stillThere).toBeUndefined();
	});

	it('rejects moveScenesTo with non-existent target (400)', async () => {
		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=00000000-0000-0000-0000-000000000000`
		);
		await expect(
			idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))
		).rejects.toMatchObject({ status: 400 });
	});

	async function scene(parentId: string, name: string, position: number) {
		const [row] = await currentDb.insert(entities).values({
			storyId: userId, type: 'Scene', name, parentId, position
		}).returning();
		return row.id;
	}

	it.each(['first', 'last'])('keeps an explicitly anchored span on the %s scene when moving into a gap', async side => {
		const pine = acts.act0, quartz = acts.act1;
		await scene(pine, 'P1', 0);
		const p2 = await scene(pine, 'P2', 1);
		await scene(pine, 'P3', 2);
		const q1 = await scene(quartz, 'Q1', 0);
		const q2 = await scene(quartz, 'Q2', 1);
		await idRoute.DELETE(mkEvent({ params: { id: p2 } }));
		const id = side === 'first' ? q1 : q2;
		const iv = await writeInterval(currentDb, {
			entityId: ellie, startActId: quartz, endActId: quartz,
			startSceneId: id, endSceneId: id
		}, userId);
		await move(id, pine, 1);
		const [row] = await currentDb.select().from(intervals);
		expect(row).toMatchObject({
			id: iv.id, startActId: pine, endActId: pine, startSceneId: id, endSceneId: id,
			startPosition: 1 / 3, endPosition: 2 / 3
		});
	});

	it.each([false, true])('keeps the first reparented scene separate from earlier scenes (U occupied: %s)', async occupied => {
		const u = await scene(acts.act0, 'U', 0);
		await scene(acts.act0, 'V', 1);
		const s = await scene(acts.act1, 'S', 0);
		await scene(acts.act1, 'T', 1);
		if (occupied) await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act0, endSceneId: u
		}, userId);
		const moved = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, endActId: acts.act1, endSceneId: s
		}, userId);
		const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
		expect((await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))).status).toBe(204);
		const rows = await currentDb.select().from(intervals).orderBy(intervals.startPosition);
		expect(rows).toHaveLength(occupied ? 2 : 1);
		expect(rows.at(-1)).toMatchObject({
			id: moved.id, startSceneId: s, endSceneId: s, startPosition: 0.5, endPosition: 0.75
		});
		if (occupied) expect(rows[0]).toMatchObject({ startPosition: 0, endPosition: 0.25 });
	});

	it.each([1, 2])('moves an act-start span through scene %i without covering the target prefix', async end => {
		const u = await scene(acts.act0, 'U', 0);
		await scene(acts.act0, 'V', 1);
		const s = await scene(acts.act1, 'S', 0);
		const t = await scene(acts.act1, 'T', 1);
		const v = await scene(acts.act1, 'Last', 2);
		const earlier = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act0, endSceneId: u
		}, userId);
		const moved = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, endActId: acts.act1, endSceneId: [s, t, v][end]
		}, userId);
		const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
		expect((await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))).status).toBe(204);
		expect(await currentDb.select().from(intervals).orderBy(intervals.startPosition)).toMatchObject([
			{ id: earlier.id, startPosition: 0, endPosition: 1 / 5 },
			{ id: moved.id, startSceneId: s, endSceneId: [s, t, v][end], startPosition: 2 / 5, endPosition: (3 + end) / 5 }
		]);
	});

	it.each(['reorder', 'move', 'reparent', 'create', 'batch'])('keeps the destination act end during %s', async action => {
		const first = await scene(acts.act0, 'First', 0);
		const last = await scene(acts.act0, 'Last', 1);
		const moving = await scene(acts.act1, 'Incoming', 0);
		const span = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act0, startSceneId: last
		}, userId);
		if (action === 'reparent') {
			const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
			expect((await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))).status).toBe(204);
		} else if (action === 'create' || action === 'batch') {
			const body = { type: 'Scene', name: 'New', parentId: acts.act0, position: 2 };
			const res = action === 'create' ? await POST(mkEvent({ body })) : await batchPost(mkEvent({ body: { entities: [body] } }));
			expect(res.status).toBe(201);
		} else {
			await move(action === 'move' ? moving : first, acts.act0, 2);
		}
		expect(await rangeState()).toMatchObject([{
			id: span.id, startSceneId: last, endSceneId: null, startPosition: action === 'reorder' ? 0 : 1 / 3, endPosition: 1
		}]);
	});

	it.each(['earlier', 'later'])('moves a mixed scene and act range %s in the story', async direction => {
		const earlier = direction === 'earlier';
		const source = earlier ? acts.act2 : acts.act0;
		const target = earlier ? acts.act0 : acts.act2;
		const [scene] = await currentDb.insert(entities).values([
			{ storyId: userId, type: 'Scene', name: 'Moving', parentId: source, position: 0 },
			{ storyId: userId, type: 'Scene', name: 'Also moving', parentId: source, position: 1 },
			{ storyId: userId, type: 'Scene', name: 'Existing', parentId: target, position: 5 }
		]).returning();
		const bounds = earlier ? { startSceneId: scene.id } : { endSceneId: scene.id };
		const iv = await writeInterval(currentDb, {
			entityId: ellie, startActId: source, endActId: source, ...bounds
		}, userId);
		const url = new URL(`http://localhost/api/entities/${source}?moveScenesTo=${target.toUpperCase()}`);
		const res = await idRoute.DELETE(mkEvent({ params: { id: source }, url }));
		expect(res.status).toBe(204);
		const scenes = await currentDb.select().from(entities).where(eq(entities.parentId, target)).orderBy(entities.position);
		expect(scenes.map(s => [s.name, s.position])).toEqual([['Existing', 0], ['Moving', 1], ['Also moving', 2]]);
		const [row] = await currentDb.select().from(intervals);
		expect(row).toMatchObject({ id: iv.id, startActId: target, endActId: target, ...bounds });
		expect(row.startPosition).toBeCloseTo(earlier ? 1 / 3 : 1 + 1 / 3);
		expect(row.endPosition).toBeCloseTo(earlier ? 1 : 1 + 2 / 3);
	});

	const snapshot = () => Promise.all([
		currentDb.select().from(entities).orderBy(entities.id),
		currentDb.select().from(intervals).orderBy(intervals.id)
	]);

	const rangeState = async () => (await currentDb.select().from(intervals).orderBy(intervals.id))
		.map(({ id, startActId, startSceneId, endActId, endSceneId, startPosition, endPosition }) =>
			({ id, startActId, startSceneId, endActId, endSceneId, startPosition, endPosition }));

	async function move(id: string, parentId: string, position: number) {
		const response = await idRoute.PATCH(mkEvent({ params: { id }, body: { parentId, position } }));
		expect(response.status).toBe(200);
	}

	it.each([[0, true], [0, false], [2, true], [2, false]] as const)(
		'restores a split act after moving scene %i away and back (cross-act: %s)', async (index, cross) => {
			const a = acts.act0;
			const scenes = [await scene(a, 'S', 0), await scene(a, 'T', 1), await scene(a, 'U', 2)];
			const whole = await writeInterval(currentDb, { entityId: ellie, startActId: a, endActId: a }, userId);
			await timeline.splitInterval(currentDb, whole.id, index === 0 ? 2 / 3 : 1 / 3, userId);
			const before = await rangeState();
			const target = cross ? acts.act1 : a;
			await move(scenes[index], target, cross ? 0 : 2 - index);
			await move(scenes[index], a, index);
			expect(await rangeState()).toEqual(before);
		}
	);

	it.each(['return', 'reparent'])('keeps both act-start and scene-start spans after %s and a later insert', async action => {
		const a = acts.act0;
		const s = await scene(a, 'S', 0), u = await scene(a, 'U', 1), t = await scene(a, 'T', 2);
		const span = await writeInterval(currentDb, { entityId: ellie, startActId: a, endActId: a, endSceneId: t }, userId);
		await currentDb.insert(intervals).values({ ...span, id: crypto.randomUUID(), startSceneId: t, startPosition: 2 / 3 });
		const before = await rangeState();
		await move(s, acts.act1, 0);
		await move(u, acts.act1, 1);
		if (action === 'return') {
			await move(u, a, 0);
			await move(s, a, 0);
			expect(await rangeState()).toEqual(before);
		} else {
			const url = new URL(`http://localhost/api/entities/${a}?moveScenesTo=${acts.act1}`);
			expect((await idRoute.DELETE(mkEvent({ params: { id: a }, url }))).status).toBe(204);
			expect(await rangeState()).toEqual(before.map(row => ({
				...row, startActId: acts.act1, endActId: acts.act1, startSceneId: t, startPosition: 2 / 3
			})));
		}
		const parentId = action === 'return' ? a : acts.act1;
		expect((await POST(mkEvent({ body: { type: 'Scene', name: 'New', parentId } }))).status).toBe(201);
		expect((await rangeState()).map(r => r.id)).toEqual(before.map(r => r.id));
	});

	it.each([137, 913])('restores mixed anchors in every departure and return order (seed %i)', async seed => {
		const a = acts.act1;
		const ids = [await scene(a, 'S', 0), await scene(a, 'T', 1), await scene(a, 'U', 2)];
		const start = seed === 137;
		// Keep the scene endpoint on its original side of the fixed endpoint.
		const target = start ? acts.act0 : acts.act2;
		const bounds = { startActId: a, endActId: a, ...(start ? { startSceneId: ids[1] } : { endSceneId: ids[1] }) };
		await writeInterval(currentDb, { ...bounds, entityId: ellie }, userId);
		const [other] = await currentDb.insert(entities).values({ storyId: userId, type: 'Character', name: 'Other' }).returning();
		await writeInterval(currentDb, {
			...bounds, entityId: other.id, ...(start ? { endPosition: 1.875 } : { startPosition: 1.125 })
		}, userId);
		const before = await rangeState();
		const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
		for (const out of orders) for (const back of orders) {
			for (const [i, j] of out.entries()) {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				await move(ids[j], target, seed % (i + 1));
			}
			for (const [i, j] of back.entries()) {
				await move(ids[j], a, back.slice(0, i).filter(k => k < j).length);
			}
			expect(await rangeState(), `${out} then ${back}`).toEqual(before);
		}
	}, 30000);

	async function fixedAndAttached() {
		const parentId = acts.act0;
		const s = await scene(parentId, 'S', 0);
		await scene(parentId, 'T', 1);
		const bounds = { entityId: ellie, startActId: parentId, endActId: parentId };
		const attached = await writeInterval(currentDb, { ...bounds, startSceneId: s, endSceneId: s }, userId);
		const fixed = await writeInterval(currentDb, { ...bounds, startPosition: 0.5, endPosition: 0.75 }, userId);
		await writeInterval(currentDb, { ...bounds, startPosition: 0.8, endPosition: 0.85 }, userId);
		return { parentId, attached, fixed };
	}

	it.each([
		{ mode: 'single', counts: [2, 4] },
		{ mode: 'batch', counts: [2, 4] },
		{ mode: 'batch', counts: [2, 4, 8, 16] }
	])('restores exact dates after temporary scenes ($mode, $counts)', async ({ mode, counts }) => {
		const { parentId } = await fixedAndAttached();
		const before = await rangeState();
		const ids: string[] = [];
		const body = { type: 'Scene', name: 'Temporary', parentId, position: 0 };
		for (const count of counts) {
			if (mode === 'batch') {
				const response = await batchPost(mkEvent({ body: { entities: Array(count).fill(body) } }));
				ids.push(...(await response.json()).map((row: { id: string }) => row.id));
			} else {
				for (let i = 0; i < count; i++) ids.push((await (await POST(mkEvent({ body }))).json()).id);
			}
		}
		for (const id of ids.reverse()) await idRoute.DELETE(mkEvent({ params: { id } }));
		expect(await rangeState()).toEqual(before);
	});

	it.each([137, 913])('restores every range after seeded scene round trips (%i)', async seed => {
		const { parentId, attached } = await fixedAndAttached();
		const before = await rangeState();
		const scenes = [attached.startSceneId!, (await currentDb.select().from(entities)
			.where(and(eq(entities.parentId, parentId), eq(entities.position, 1))))[0].id];
		for (let round = 0; round < 16; round++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			const count = 1 + seed % 5;
			const position = (seed >>> 8) % 3;
			const body = { type: 'Scene', name: 'New', parentId, position };
			const response = await batchPost(mkEvent({ body: { entities: Array(count).fill(body) } }));
			const ids = (await response.json()).map((s: { id: string }) => s.id);
			scenes.splice(position, 0, ...ids.slice().reverse());
			const i = scenes.indexOf(attached.startSceneId!);
			expect(await rangeState()).toEqual(before.map(r => r.id !== attached.id ? r : {
				...r, startPosition: i / scenes.length, endPosition: (i + 1) / scenes.length
			}));
			for (const id of ids.reverse()) await idRoute.DELETE(mkEvent({ params: { id } }));
			scenes.splice(position, count);
			expect(await rangeState()).toEqual(before);
		}
	});

	async function reparentPair(startPosition = 0.5, endPosition = 1) {
		const u = await scene(acts.act0, 'U', 0);
		const v = await scene(acts.act0, 'V', 1);
		const s = await scene(acts.act1, 'S', 0);
		const t = await scene(acts.act1, 'T', 1);
		const fixed = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act0, startPosition, endPosition
		}, userId);
		const moved = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, endActId: acts.act1, startSceneId: s, endSceneId: t
		}, userId);
		const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
		expect((await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))).status).toBe(204);
		const rows = await rangeState();
		expect(rows).toHaveLength(2);
		expect(rows.find(r => r.id === fixed.id)).toMatchObject({ startPosition, endPosition });
		expect(rows.find(r => r.id === moved.id)).toMatchObject({ startPosition: 0.5, endPosition: 1 });
		return { u, v, s, t, fixed, moved, rows };
	}

	it('reads, exports and recomputes coinciding ranges without changing graph or map coverage', async () => {
		const { rows, moved, s, t } = await reparentPair();
		const archive = await import('../../src/routes/api/export/+server.js');
		const graph = await import('../../src/lib/features/graph/scope.js');
		const map = await import('../../src/lib/features/map/scene-ranges.js');
		await currentDb.transaction(tx => timeline.recomputeAllIntervals(tx, userId));
		expect(await rangeState()).toEqual(rows);
		const listed: (typeof intervals.$inferSelect)[] = await (await intervalList.GET(mkEvent())).json();
		const exported = await (await archive.GET(mkEvent())).json();
		for (const ranges of [listed, exported.tables.intervals]) {
			expect(ranges.map((r: { id: string }) => r.id).sort()).toEqual(rows.map(r => r.id));
		}
		const scenes = await currentDb.select().from(entities).where(eq(entities.parentId, acts.act0)).orderBy(entities.position);
		const byAct = new Map([[acts.act0, scenes]]);
		for (const ranges of [listed, listed.filter(r => r.id === moved.id)]) {
			const scope = graph.buildEntityIntervalMap(ranges);
			for (const at of [0.25, 0.5, 0.75, 1]) {
				expect(graph.computeOutOfScope(at, scope, new Map(), new Map(), []).has(ellie)).toBe(at < 0.5 || at >= 1);
			}
			expect(new Set(ranges.flatMap(r => map.scenesInInterval(r, byAct)))).toEqual(new Set([s, t]));
		}
	});

	for (const which of ['fixed', 'moved'] as const) {
		it.each(['resize', 'move', 'split', 'delete'])(`coinciding ranges: %s only the ${which} row`, async op => {
			const pair = await reparentPair();
			const { u, v, s, rows } = pair;
			const id = pair[which].id;
			const other = rows.find(r => r.id !== id)!;
			const params = { id };
			expect((await (await intervalRoute.GET(mkEvent({ params }))).json()).id).toBe(id);
			if (op === 'split') {
				const split = await import('../../src/routes/api/intervals/[id]/split/+server.js');
				const response = await split.POST(mkEvent({ params, body: { atPosition: 0.75 } }));
				expect(await response.json()).toMatchObject({
					left: { id, startPosition: 0.5, endPosition: 0.75 }, right: { startPosition: 0.75, endPosition: 1 }
				});
				expect(await rangeState()).toHaveLength(3);
			} else if (op === 'delete') {
				expect((await intervalRoute.DELETE(mkEvent({ params }))).status).toBe(204);
				expect(await rangeState()).toEqual([other]);
			} else {
				const body = op === 'resize' ? { endSceneId: s, endPosition: 0.75 }
					: { startSceneId: u, endSceneId: v, startPosition: 0, endPosition: 0.5 };
				const res = await intervalRoute.PATCH(mkEvent({ params, body }));
				expect(await res.json()).toMatchObject({ id, ...body, absorbed: [] });
				expect(await rangeState()).toHaveLength(2);
			}
			expect(await rangeState()).toContainEqual(other);
		});
	}

	it('moves a partly overlapping range without absorbing its old neighbor', async () => {
		const { moved, fixed, v, s } = await reparentPair(0.25, 0.75);
		const body = { startSceneId: v, endSceneId: s, startPosition: 0.25, endPosition: 0.75 };
		const res = await intervalRoute.PATCH(mkEvent({ params: { id: moved.id }, body }));
		expect(await res.json()).toMatchObject({ id: moved.id, ...body, absorbed: [] });
		expect(await currentDb.select().from(intervals)).toContainEqual(fixed);
	});

	it('absorbs only the newly crossed neighbor when resizing across a third range', async () => {
		const { fixed, moved } = await reparentPair(0.25, 0.75);
		const body = { entityId: ellie, startActId: acts.act0, endActId: acts.act0, startPosition: 0, endPosition: 0.25 };
		const neighbor = await (await intervalList.POST(mkEvent({ body }))).json();
		const response = await intervalRoute.PATCH(mkEvent({
			params: { id: moved.id }, body: { startSceneId: null, startPosition: 0.125 }
		}));
		expect(await response.json()).toMatchObject({ id: moved.id, startPosition: 0, endPosition: 1, absorbed: [neighbor.id] });
		const remaining = await currentDb.select().from(intervals);
		expect(remaining).toHaveLength(2);
		expect(remaining).toContainEqual(fixed);
	});

	it('allows creating an adjacent range but still rejects a new overlap beside a coinciding pair', async () => {
		const { rows } = await reparentPair();
		const body = { entityId: ellie, startActId: acts.act0, endActId: acts.act0, startPosition: 0, endPosition: 0.75 };
		await expect(intervalList.POST(mkEvent({ body }))).rejects.toMatchObject({ status: 400 });
		expect(await rangeState()).toEqual(rows);
		expect((await intervalList.POST(mkEvent({ body: { ...body, endPosition: 0.5 } }))).status).toBe(201);
		expect(await rangeState()).toHaveLength(3);
	});

	for (const action of ['move scene', 'move scenes on act deletion', 'create scene', 'batch create']) {
		async function insert(sceneId: string, position = 0) {
			const body = { type: 'Scene', name: 'New', parentId: acts.act0, position };
			if (action === 'create scene') return POST(mkEvent({ body }));
			if (action === 'batch create') return batchPost(mkEvent({ body: { entities: [body, { type: 'Note', name: 'Side note' }] } }));
			if (action === 'move scene') {
				return idRoute.PATCH(mkEvent({ params: { id: sceneId }, body: { parentId: acts.act0, position } }));
			}
			const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
			return idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));
		}

		it(`${action}: keeps different anchors distinguishable after an earlier overlap`, async () => {
			const s = await scene(acts.act0, 'S', 0);
			const t = await scene(acts.act0, 'T', 1);
			await scene(acts.act0, 'V', 2);
			const u = await scene(acts.act1, 'U', 0);
			const range = await writeInterval(currentDb, {
				entityId: ellie, startActId: acts.act0, endActId: acts.act0, startSceneId: s, endSceneId: t
			}, userId);
			await timeline.splitInterval(currentDb, range.id, 1 / 3, userId);
			await idRoute.DELETE(mkEvent({ params: { id: s } }));
			const before = await snapshot();
			expect(before[1].map(row => row.endPosition).sort()).toEqual([1 / 3, 1 / 2]);
			await insert(u, 1);
			const [, rows] = await snapshot();
			expect(rows.map(r => r.id)).toEqual(before[1].map(r => r.id));
			expect(rows.find(r => r.id === range.id)).toMatchObject({ startPosition: 0, endPosition: 1 / 3, endSceneId: null });
			expect(rows.find(r => r.id !== range.id)).toMatchObject({ startPosition: 0, endPosition: 1 / 3, endSceneId: t });
		});
		if (action === 'create scene' || action === 'batch create') continue;

		async function seedMove() {
			const id = await scene(acts.act1, 'Moving', 0);
			return writeInterval(currentDb, {
				entityId: ellie, startActId: acts.act1, startSceneId: id, endActId: acts.act1, endSceneId: id
			}, userId);
		}

		it(`${action}: protects a frozen range when a scene lands on the same dates`, async () => {
			await scene(acts.act0, 'First', 0);
			const second = await scene(acts.act0, 'Second', 1);
			await writeInterval(currentDb, {
				entityId: ellie, startActId: acts.act0, endActId: acts.act0, startSceneId: second, endSceneId: second
			}, userId);
			const moving = await seedMove();
			await idRoute.DELETE(mkEvent({ params: { id: second } }));
			const before = await snapshot();
			expect(before[1]).toContainEqual(expect.objectContaining({
				startPosition: 0.5, endPosition: 1, startSceneId: null, endSceneId: null
			}));
			await insert(moving.startSceneId!, 1);
			const [, rows] = await snapshot();
			expect(rows.map(r => r.id)).toEqual(before[1].map(r => r.id));
			for (const row of rows) expect(row).toMatchObject({
				startPosition: 0.5, endPosition: 1, startSceneId: row.id === moving.id ? moving.startSceneId : null
			});
		});

		it(`${action}: allows a partial overlap without discarding either range`, async () => {
			const moved = await seedMove();
			const fixed = await writeInterval(currentDb, {
				entityId: ellie, startActId: acts.act0, endActId: acts.act0, startPosition: 0.25, endPosition: 0.75
			}, userId);
			await insert(moved.startSceneId!);
			expect(await currentDb.select().from(intervals).orderBy(intervals.startPosition)).toMatchObject([
				{ id: moved.id, startPosition: 0, endPosition: 1 },
				{ id: fixed.id, startPosition: 0.25, endPosition: 0.75 }
			]);
		});
	}

	it.each(['single', 'batch', 'move', 'delete'])('keeps both rows at a rounded third after moving an act (%s)', async operation => {
		const parentId = acts.act1;
		const u = await scene(acts.act0, 'U', 0);
		const s = await scene(parentId, 'S', 0);
		const t = await scene(parentId, 'T', 1);
		await scene(parentId, 'V', 2);
		const range = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId, startSceneId: s, endSceneId: t
		}, userId);
		await timeline.splitInterval(currentDb, range.id, 1 + 1 / 3, userId);
		await idRoute.DELETE(mkEvent({ params: { id: s } }));
		const reorder = (position: number) => idRoute.PATCH(mkEvent({ params: { id: parentId }, body: { position } }));
		await reorder(0);
		const body = { type: 'Scene', name: 'New', parentId, position: 1 };
		const batch = (count: number) => batchPost(mkEvent({ body: { entities: Array(count).fill(body) } }));
		const remove = operation === 'delete' ? (await (await batch(2)).json())[0].id : null;
		const before = await snapshot();
		const result = operation === 'delete' ? idRoute.DELETE(mkEvent({ params: { id: remove } }))
			: operation === 'move' ? idRoute.PATCH(mkEvent({ params: { id: u }, body: { parentId, position: 1 } }))
			: operation === 'batch' ? batch(1) : POST(mkEvent({ body }));
		await result;
		await reorder(1);
		const [, rows] = await snapshot();
		expect(rows.map(r => r.id)).toEqual(before[1].map(r => r.id));
		for (const row of rows) expect(row).toMatchObject({ startPosition: 1, endPosition: 1 + 1 / 3 });
	});

	it('preserves a distinct fractional edge just outside the rounding tolerance', async () => {
		const parentId = acts.act0;
		const first = await scene(parentId, 'First', 0);
		await scene(parentId, 'Last', 1);
		const span = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId, startSceneId: first, endSceneId: first
		}, userId);
		const end = 1 / 3 + 2 * timeline.POSITION_EPSILON;
		const [frozen] = await currentDb.insert(intervals).values({
			...span, id: crypto.randomUUID(), startSceneId: null, endSceneId: null, endPosition: end
		}).returning();
		await POST(mkEvent({ body: { type: 'Scene', name: 'New', parentId } }));
		const rows = await currentDb.select().from(intervals).orderBy(intervals.endPosition);
		expect(rows).toMatchObject([{ id: span.id, endPosition: 1 / 3 }, { id: frozen.id, endPosition: end }]);
	});

	const denseCases = [2, 3, 4, 5, 6].flatMap(count =>
		Array.from({ length: count }, (_, removed) => ({ count, removed }))
	);
	it.each(denseCases)('appends after deleting scene $removed of $count split scenes', async ({ count, removed }) => {
		const parentId = acts.act0;
		const ids = [];
		for (let i = 0; i < count; i++) ids.push(await scene(parentId, `S${i}`, i));
		let span = await writeInterval(currentDb, { entityId: ellie, startActId: parentId, endActId: parentId }, userId);
		for (let i = 1; i < count; i++) {
			span = (await timeline.splitInterval(currentDb, span.id, i / count, userId)).right;
		}
		await idRoute.DELETE(mkEvent({ params: { id: ids[removed] } }));
		const before = await snapshot();
		const body = { type: 'Scene', name: 'Append', parentId, position: count - 1 };
		expect((await POST(mkEvent({ body }))).status).toBe(201);
		const [, ranges] = await snapshot();
		expect(ranges.map(r => r.id)).toEqual(before[1].map(r => r.id));
		const frozen = before[1].find(r => !r.startSceneId && !r.endSceneId)!;
		expect(ranges.find(r => r.id === frozen.id)).toMatchObject({
			startPosition: frozen.startPosition, endPosition: frozen.endPosition, startSceneId: null, endSceneId: null
		});
	});

	it('allows a partial overlap on insert without moving a distinguishable free fraction', async () => {
		const parentId = acts.act0;
		const s = await scene(parentId, 'First', 0);
		await scene(parentId, 'Last', 1);
		const span = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId, startSceneId: s, endSceneId: s
		}, userId);
		const fixed = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId, startPosition: 0.5, endPosition: 0.75
		}, userId);
		await POST(mkEvent({ body: { type: 'Scene', name: 'Before', parentId, position: 0 } }));
		expect(await currentDb.select().from(intervals).orderBy(intervals.startPosition)).toMatchObject([
			{ id: span.id, startPosition: 1 / 3, endPosition: 2 / 3 },
			{ id: fixed.id, startPosition: 0.5, endPosition: 0.75 }
		]);
	});

	it('keeps both rows when a deletion puts a scene exactly on a frozen span after a batch', async () => {
		const parentId = acts.act0;
		const s = await scene(parentId, 'S', 0);
		const t = await scene(parentId, 'T', 1);
		await scene(parentId, 'V', 2);
		const range = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId, startSceneId: s, endSceneId: t
		}, userId);
		await timeline.splitInterval(currentDb, range.id, 1 / 3, userId);
		await idRoute.DELETE(mkEvent({ params: { id: s } }));
		const additions = ['X', 'Y'].map(name => ({ type: 'Scene', name, parentId }));
		const response = await batchPost(mkEvent({ body: { entities: additions } }));
		const [x] = await response.json();
		const before = await snapshot();
		expect(before[1].map(r => r.endPosition).sort()).toEqual([1 / 4, 1 / 3]);
		await idRoute.DELETE(mkEvent({ params: { id: x.id } }));
		const [, rows] = await snapshot();
		expect(rows.map(r => r.id)).toEqual(before[1].map(r => r.id));
		expect(rows.map(r => r.endPosition)).toEqual([1 / 3, 1 / 3]);
	});

	it.each(['start', 'end'])('shrinks a mixed span when deleting its %s scene', async side => {
		const first = await scene(acts.act0, 'First', 0);
		const middle = await scene(acts.act0, 'Middle', 1);
		const last = await scene(acts.act0, 'Last', 2);
		const start = side === 'start';
		const span = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act0,
			...(start ? { startSceneId: middle } : { endSceneId: middle })
		}, userId);
		await idRoute.DELETE(mkEvent({ params: { id: middle } }));
		expect(await currentDb.select().from(intervals)).toMatchObject([{
			id: span.id, startPosition: start ? 0.5 : 0, endPosition: start ? 1 : 0.5,
			...(start ? { startSceneId: last } : { endSceneId: first })
		}]);
	});

	it('keeps a multi-scene span on exactly the surviving scenes after successive deletions', async () => {
		const parentId = acts.act0;
		const scenes: string[] = [];
		for (const name of ['Before', 'S', 'T', 'U', 'V', 'After']) {
			scenes.push(await scene(parentId, name, scenes.length));
		}
		const span = await writeInterval(currentDb, {
			entityId: ellie, startActId: parentId, endActId: parentId,
			startSceneId: scenes[1], endSceneId: scenes[4]
		}, userId);
		for (const id of [scenes[2], scenes[4], scenes[1]]) {
			await idRoute.DELETE(mkEvent({ params: { id } }));
			scenes.splice(scenes.indexOf(id), 1);
			expect(await currentDb.select().from(intervals)).toMatchObject([{
				id: span.id, startSceneId: scenes[1], endSceneId: scenes.at(-2),
				startPosition: 1 / scenes.length, endPosition: (scenes.length - 1) / scenes.length
			}]);
		}
	});

	it.each([137, 913])('keeps every span on surviving scenes through seeded edits (%i)', async seed => {
		// Use an independent list model. All spans belong to one character.
		// A batch creates a two-scene span, then loses one of those scenes.
		function index(length: number) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return Math.floor((seed / 2 ** 32) * length);
		}
		const model = Object.values(acts).map(id => ({ id, scenes: [] as string[] }));
		const spans = new Map<string, string>();
		for (const [i, act] of model.entries()) {
			const count = [2, 3, 7][i];
			for (let j = 0; j < count; j++) act.scenes.push(await scene(act.id, `S${j}`, j));
			// Both ends explicitly follow scenes. Mixed act/scene anchors have separate round-trip tests.
			let span = await writeInterval(currentDb, {
				entityId: ellie, startActId: act.id, endActId: act.id,
				startSceneId: act.scenes[0], endSceneId: act.scenes[count - 1]
			}, userId);
			for (const id of act.scenes) spans.set(id, span.id);
			await verify(`whole act ${i}`);
			for (let j = 1; j < count; j++) {
				span = (await timeline.splitInterval(currentDb, span.id, i + j / count, userId)).right;
				for (const id of act.scenes.slice(j)) spans.set(id, span.id);
				await verify(`split ${i} + ${j}/${count}`);
			}
		}

		async function verify(step: string) {
			const [rows, ranges] = await snapshot();
			expect(rows.filter(r => r.type === 'Act').sort((a, b) => a.position! - b.position!).map(a => a.id), step)
				.toEqual(model.map(a => a.id));
			const actual = rows.filter(r => r.type === 'Scene').sort((a, b) => a.position! - b.position!);
			expect(ranges.map(r => r.id).sort(), step).toEqual([...new Set(spans.values())].sort());
			for (const [i, act] of model.entries()) {
				expect(actual.filter(s => s.parentId === act.id).map(s => s.id), step).toEqual(act.scenes);
				for (const range of ranges) {
					const covered = act.scenes.filter(id => spans.get(id) === range.id);
					if (!covered.length) continue;
					const first = act.scenes.indexOf(covered[0]);
					expect(act.scenes.slice(first, first + covered.length), step).toEqual(covered);
					expect(range.startActId, step).toBe(act.id);
					expect(range.endActId, step).toBe(act.id);
					expect(range.startPosition, step).toBeCloseTo(i + first / act.scenes.length, 10);
					expect(range.endPosition, step).toBeCloseTo(i + (first + covered.length) / act.scenes.length, 10);
				}
			}
		}

		for (let round = 0; round < 8; round++) {
			const actions = ['create', 'batch', 'move', 'delete', 'reparent', 'move', 'round trip', 'reorder', 'act round trip'];
			while (actions.length) {
				const removable = model.flatMap(act => act.scenes.filter(id => !spans.has(id)));
				const allowed = actions.filter(a => a !== 'delete' || removable.length);
				const action = allowed[index(allowed.length)];
				actions.splice(actions.indexOf(action), 1);
				const populated = model.filter(a => a.scenes.length);
				const source = populated[index(populated.length)];
				const targets = model.filter(a => !['reparent', 'round trip'].includes(action) || a !== source);
				const target = targets[index(targets.length)];
				const position = index(target.scenes.length + 1);
				const body = { type: 'Scene', name: 'New', parentId: target.id, position };
				if (action === 'create') {
					const row = await (await POST(mkEvent({ body }))).json();
					target.scenes.splice(position, 0, row.id);
				} else if (action === 'batch') {
					const response = await batchPost(mkEvent({ body: { entities: [body, { ...body, position: position + 1 }] } }));
					const [a, b] = await response.json();
					target.scenes.splice(position, 0, a.id, b.id);
					await verify(`${round}: batch insert`);
					const span = await writeInterval(currentDb, {
						entityId: ellie, startActId: target.id, endActId: target.id,
						startSceneId: a.id, endSceneId: b.id
					}, userId);
					spans.set(a.id, span.id);
					spans.set(b.id, span.id);
					await verify(`${round}: new span`);
					const [id] = target.scenes.splice(position + index(2), 1);
					await idRoute.DELETE(mkEvent({ params: { id } }));
					spans.delete(id);
				} else if (action === 'move' || action === 'round trip') {
					const old = index(source.scenes.length);
					const [id] = source.scenes.splice(old, 1);
					await idRoute.PATCH(mkEvent({ params: { id }, body: { parentId: target.id, position } }));
					target.scenes.splice(position, 0, id);
					if (action === 'round trip') {
						await verify(`${round}: scene out`);
						await idRoute.PATCH(mkEvent({ params: { id }, body: { parentId: source.id, position: old } }));
						target.scenes.splice(position, 1);
						source.scenes.splice(old, 0, id);
					}
				} else if (action === 'reorder' || action === 'act round trip') {
					const old = model.indexOf(source);
					const to = (old + 1 + index(model.length - 1)) % model.length;
					const reorder = async (from: number, position: number) => {
						await idRoute.PATCH(mkEvent({ params: { id: source.id }, body: { position } }));
						model.splice(position, 0, ...model.splice(from, 1));
					};
					await reorder(old, to);
					if (action === 'act round trip') {
						await verify(`${round}: act out`);
						await reorder(to, old);
					}
				} else if (action === 'delete') {
					const id = removable[index(removable.length)];
					await idRoute.DELETE(mkEvent({ params: { id } }));
					const list = model.find(a => a.scenes.includes(id))!.scenes;
					list.splice(list.indexOf(id), 1);
				} else {
					const url = new URL(`http://localhost/api/entities/${source.id}?moveScenesTo=${target.id}`);
					url.searchParams.set('expectedSceneIds', source.scenes.join(','));
					await idRoute.DELETE(mkEvent({ params: { id: source.id }, url }));
					target.scenes.push(...source.scenes);
					model.splice(model.indexOf(source), 1);
					await verify(`${round}: reparent`);
					const act = await (await POST(mkEvent({ body: { type: 'Act', name: 'Next' } }))).json();
					model.push({ id: act.id, scenes: [] });
				}
				await verify(`${round}: ${action}`);
			}
		}
	}, 30000);

	it('allows a within-act reorder to overlap a fixed range and restores both on undo', async () => {
		const [scene] = await currentDb.insert(entities).values([
			{ storyId: userId, type: 'Scene', name: 'Moving', parentId: acts.act1, position: 0 },
			{ storyId: userId, type: 'Scene', name: 'Second', parentId: acts.act1, position: 1 }
		]).returning();
		await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, startSceneId: scene.id, endActId: acts.act1, endSceneId: scene.id
		}, userId);
		await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, endActId: acts.act1, startPosition: 1.75, endPosition: 2
		}, userId);
		const before = await rangeState();
		const move = (position: number) => idRoute.PATCH(mkEvent({ params: { id: scene.id }, body: { position } }));
		await move(1);
		expect(await rangeState()).toEqual(before.map(row => row.startSceneId ? { ...row, startPosition: 1.5, endPosition: 2 } : row));
		await move(0);
		expect(await rangeState()).toEqual(before);
	});

	it.each(['cascade', 'reparent'])('protects scenes added after the delete prompt (%s)', async mode => {
		const id = acts.act1;
		const shown = await scene(id, 'Shown', 0);
		const added = await scene(id, 'Added', 1);
		const url = new URL(`http://localhost/api/entities/${id}`);
		if (mode === 'reparent') url.searchParams.set('moveScenesTo', acts.act0);
		const remove = (ids: string) => {
			url.searchParams.set('expectedSceneIds', ids);
			return idRoute.DELETE(mkEvent({ params: { id }, url }));
		};
		const before = await snapshot();
		for (const seen of [shown, '', `${shown},${crypto.randomUUID()}`]) {
			await expect(remove(seen)).rejects.toMatchObject({
				status: 409, body: { message: expect.stringMatching(/scenes.*review/i) }
			});
			expect(await snapshot()).toEqual(before);
		}
		await expect(remove('invalid')).rejects.toMatchObject({ status: 400 });
		expect((await remove(`${added.toUpperCase()},${shown}`)).status).toBe(204);
		const scenes = await currentDb.select().from(entities).where(eq(entities.type, 'Scene'));
		expect(scenes.map(s => s.parentId)).toEqual(mode === 'reparent' ? [acts.act0, acts.act0] : []);
	});

	it('accepts an explicitly empty list when the act still has no scenes', async () => {
		const id = acts.act0;
		const url = new URL(`http://localhost/api/entities/${id}?expectedSceneIds=`);
		expect((await idRoute.DELETE(mkEvent({ params: { id }, url }))).status).toBe(204);
	});

	it('rejects moving scenes back into the deleted act regardless of ID case', async () => {
		const [scene] = await currentDb.insert(entities).values({
			storyId: userId, type: 'Scene', name: 'Keep', parentId: acts.act1
		}).returning();
		const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act1.toUpperCase()}`);
		await expect(idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url })))
			.rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(entities).where(eq(entities.id, scene.id))).toEqual([scene]);
	});

	it('rescopes a surviving range when deleting an uppercase act ID', async () => {
		const iv = await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act0, endActId: acts.act1
		}, userId);
		await idRoute.DELETE(mkEvent({ params: { id: acts.act1.toUpperCase() } }));
		expect(await currentDb.select().from(intervals)).toMatchObject([
			{ id: iv.id, endActId: acts.act0, endPosition: 1 }
		]);
	});

	it('rejects moveScenesTo with target = source (400)', async () => {
		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act1}`
		);
		await expect(
			idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects moveScenesTo to a non-Act entity (400)', async () => {
		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${ellie}`
		);
		await expect(
			idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rolls back a delete after moving scenes and recomputing their intervals', async () => {
		const url = new URL(`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act0}`);
		const [scene] = await currentDb.insert(entities).values([
			{ storyId: userId, type: 'Scene', name: 'Moved', parentId: acts.act1, position: 0 },
			{ storyId: userId, type: 'Scene', name: 'Existing', parentId: acts.act0, position: 0 }
		]).returning();
		await writeInterval(currentDb, {
			entityId: ellie, startActId: acts.act1, startSceneId: scene.id,
			endActId: acts.act1, endSceneId: scene.id
		}, userId);
		const snapshot = () => Promise.all([
			currentDb.select().from(entities).orderBy(entities.id),
			currentDb.select().from(intervals).orderBy(intervals.id)
		]);
		const before = await snapshot();
		const original = timeline.recomputeAllIntervals;
		let sawChange = false;
		const spy = vi.spyOn(timeline, 'recomputeAllIntervals').mockImplementationOnce(async (...args) => {
			await original(...args);
			const rows = await args[0].select().from(intervals);
			sawChange = rows[0].startPosition === 0.5;
			throw new Error('after writes');
		});
		try {
			await expect(idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }))).rejects.toThrow('after writes');
		} finally {
			spy.mockRestore();
		}
		expect(sawChange).toBe(true);
		expect(await snapshot()).toEqual(before);
	});

	it('default cascade with no scenes still works (act with intervals only)', async () => {
		await writeInterval(currentDb, {
			entityId: ellie,
			startActId: acts.act1,
			endActId: acts.act1
		}, userId);
		const url = new URL(`http://localhost/api/entities/${acts.act1}`);
		await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));

		const intervalsAfter = await currentDb.select().from(intervals);
		expect(intervalsAfter).toHaveLength(0);

		const actsAfter = await currentDb
			.select()
			.from(entities)
			.where(eq(entities.type, 'Act'));
		expect(actsAfter.map((a) => a.id).sort()).toEqual([acts.act0, acts.act2].sort());
	});

	it('moveScenesTo with empty source act behaves as plain delete', async () => {
		const url = new URL(
			`http://localhost/api/entities/${acts.act1}?moveScenesTo=${acts.act2}`
		);
		const res = await idRoute.DELETE(mkEvent({ params: { id: acts.act1 }, url }));
		expect(res.status).toBe(204);

		const [stillThere] = await currentDb
			.select()
			.from(entities)
			.where(eq(entities.id, acts.act1));
		expect(stillThere).toBeUndefined();
	});
});
