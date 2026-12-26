/**
 * Integration tests for POST /api/entities/batch — Decision D21 / Issue 20A
 * (locked 2026-04-29 in /plan-eng-review).
 *
 * Body: { entities: [{ type, name, parentId?, position?, data? }, ...] }
 *
 * Behavior:
 *   - All inserts in one db.transaction. If any fails, zero rows persist.
 *   - Returned ids preserve input order.
 *   - Validates each payload (missing name → 400 for the whole batch).
 *   - recomputeIntervalsForAct is called once per affected parent act
 *     (deduped, not N times).
 *
 * Tests are RED until the implementation lands.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals } from '../../src/lib/server/db/schema.js';
import { writeInterval } from '../../src/lib/server/intervals.js';
import * as intervalsModule from '../../src/lib/server/intervals.js';

let currentDb: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

// vi.mock removed — routes now read event.locals.db (T8b S5' A1)

const batchRoute = await import('../../src/routes/api/entities/batch/+server.js');

function mkEvent(overrides: { url?: URL; params?: Record<string, string>; body?: unknown } = {}): any {
	return {
		url: overrides.url ?? new URL('http://localhost/api/entities/batch'),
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

async function readJson(res: Response): Promise<any> {
	return JSON.parse(await res.text());
}

describe('POST /api/entities/batch — atomic multi-entity creation (D21)', () => {
	let acts: { act0: string; act1: string; act2: string };

	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
		acts = await seedActs(currentDb, userId);
	});

	it('inserts acts by index and recomputes the timeline after the whole batch', async () => {
		const [c] = await currentDb.insert(entities).values({ storyId: userId, type: 'Character', name: 'Ellie' }).returning();
		await writeInterval(currentDb, { entityId: c.id, startActId: acts.act2, endActId: acts.act2 }, userId);
		const res = await batchRoute.POST(mkEvent({ body: { entities: [
			{ type: 'Act', name: 'Intro', position: 0 },
			{ type: 'Act', name: 'Before intro', position: 0 }
		] } }));
		expect(await currentDb.select().from(intervals)).toMatchObject([{ startPosition: 4, endPosition: 5 }]);
		expect(await res.json()).toMatchObject([{ name: 'Intro', position: 1 }, { name: 'Before intro', position: 0 }]);
		const ordered = await currentDb.select().from(entities).where(eq(entities.type, 'Act')).orderBy(entities.position);
		expect(ordered.map(a => a.position)).toEqual([0, 1, 2, 3, 4]);
	});

	it('happy path: 5 scenes inserted, returned in order with ids', async () => {
		const payload = {
			entities: [
				{ type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 },
				{ type: 'Scene', name: 'S1', parentId: acts.act1, position: 1 },
				{ type: 'Scene', name: 'S2', parentId: acts.act1, position: 2 },
				{ type: 'Scene', name: 'S3', parentId: acts.act1, position: 3 },
				{ type: 'Scene', name: 'S4', parentId: acts.act1, position: 4 }
			]
		};
		const res = await batchRoute.POST(mkEvent({ body: payload }));
		expect(res.status).toBe(201);
		const body = await readJson(res);

		expect(Array.isArray(body)).toBe(true);
		expect(body).toHaveLength(5);
		expect(body.map((r: any) => r.name)).toEqual(['S0', 'S1', 'S2', 'S3', 'S4']);
		for (const r of body) expect(r.id).toBeTruthy();

		const persisted = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.type, 'Scene'), eq(entities.parentId, acts.act1)));
		expect(persisted).toHaveLength(5);
	});

	it('validates each payload: any missing name → 400 with zero inserts', async () => {
		const beforeCount = (await currentDb.select().from(entities)).length;

		await expect(
			batchRoute.POST(
				mkEvent({
					body: {
						entities: [
							{ type: 'Scene', name: 'OK', parentId: acts.act1, position: 0 },
							{ type: 'Scene', name: '', parentId: acts.act1, position: 1 },
							{ type: 'Scene', name: 'Also OK', parentId: acts.act1, position: 2 }
						]
					}
				})
			)
		).rejects.toMatchObject({ status: 400 });

		const afterCount = (await currentDb.select().from(entities)).length;
		expect(afterCount).toBe(beforeCount);
	});

	// REACTIVATED 2026-06-08: originally skipped on better-sqlite3 (sync-only
	// db.transaction couldn't wrap the async helper chain). The Postgres port
	// (docs/adr/0004-neon-postgres-better-auth.md) retired that constraint — the
	// batch handler wraps in db.transaction(async tx => ...), so a failure inside
	// the tx rolls the whole batch back.
	//
	// NOTE: the original FK-violation input (parentId: 'nonexistent-parent') can
	// no longer exercise the transaction. assertParentsOwned (auth-gate.ts) runs a
	// preflight ownership check BEFORE db.transaction and rejects any unknown
	// parentId there, so a bad parentId never produces a partial insert to roll
	// back — the rejection happens before the tx opens. To genuinely test the
	// wrapper we force a failure AFTER the inserts succeed: recomputeIntervalsForAct
	// runs inside the same tx (once per affected Act), so making it throw must roll
	// back the already-inserted scenes. If the db.transaction wrapper were removed,
	// the scenes would persist and this test would fail. (codex P2, 2026-06-08.)
	it('atomic on mid-transaction failure: post-insert throw rolls the whole batch back', async () => {
		const beforeCount = (await currentDb.select().from(entities)).length;

		const spy = vi
			.spyOn(intervalsModule, 'recomputeIntervalsForAct')
			.mockRejectedValue(new Error('boom: simulated post-insert failure'));
		try {
			await expect(
				batchRoute.POST(
					mkEvent({
						body: {
							// Both Scenes pass validation + the ownership preflight (act1 is
							// owned) and insert successfully; the per-Act recompute then throws
							// inside the tx → the inserts must roll back.
							entities: [
								{ type: 'Scene', name: 'S0', parentId: acts.act1, position: 0 },
								{ type: 'Scene', name: 'S1', parentId: acts.act1, position: 1 }
							]
						}
					})
				)
			// 2026-06 audit parity: a non-HttpError post-insert failure now re-throws
			// verbatim (→ opaque 500 at the HTTP layer) instead of being relabeled as a
			// 400 that echoes the raw driver message. The rollback assertion below is
			// the load-bearing check; here we just confirm the error propagates.
			).rejects.toThrow('boom: simulated post-insert failure');
		} finally {
			spy.mockRestore();
		}

		const afterCount = (await currentDb.select().from(entities)).length;
		expect(afterCount).toBe(beforeCount);
	});

	it('rejects a non-integer position with 400 (parity with POST/PATCH /api/entities)', async () => {
		await expect(
			batchRoute.POST(
				mkEvent({
					body: { entities: [{ type: 'Scene', name: 'S0', parentId: acts.act1, position: 1.5 }] }
				})
			)
		).rejects.toMatchObject({ status: 400 });
		// Validation runs before the tx opens → nothing inserted.
		const scenes = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.parentId, acts.act1), eq(entities.type, 'Scene')));
		expect(scenes).toHaveLength(0);
	});

	it('scene insert-between: a batch scene at an occupied position shifts the occupant up', async () => {
		const [pre] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'Occupant', parentId: acts.act1, position: 0 })
			.returning();

		const res = await batchRoute.POST(
			mkEvent({
				body: { entities: [{ type: 'Scene', name: 'Inserted', parentId: acts.act1, position: 0 }] }
			})
		);
		expect(res.status).toBe(201);

		const scenes = await currentDb
			.select({ id: entities.id, position: entities.position })
			.from(entities)
			.where(and(eq(entities.parentId, acts.act1), eq(entities.type, 'Scene')))
			.orderBy(entities.position);
		// Occupant bumped 0 → 1; the new scene took the freed slot 0.
		expect(scenes.map((s) => s.position)).toEqual([0, 1]);
		expect(scenes[1].id).toBe(pre.id);
	});

	it('calls recomputeIntervalsForAct once per affected parent (deduped)', async () => {
		// Plant a scene-anchored interval in act1 BEFORE the batch — adding more
		// scenes changes m, so this interval's positions must shift.
		const [s0] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', name: 'PreS0', parentId: acts.act1, position: 0 })
			.returning();
		const [ellie] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Ellie' })
			.returning();
		await writeInterval(currentDb, {
			entityId: ellie.id,
			startActId: acts.act1,
			startSceneId: s0.id,
			endActId: acts.act1,
			endSceneId: s0.id
		}, userId);
		// Baseline: m=1, s0 → [1.0, 2.0).
		let [row] = await currentDb.select().from(intervals);
		expect(row.startPosition).toBeCloseTo(1.0, 9);
		expect(row.endPosition).toBeCloseTo(2.0, 9);

		// Insert 3 more scenes in act1 in one batch → m becomes 4.
		// All for the SAME parent → recompute should run exactly once for act1.
		await batchRoute.POST(
			mkEvent({
				body: {
					entities: [
						{ type: 'Scene', name: 'B1', parentId: acts.act1, position: 1 },
						{ type: 'Scene', name: 'B2', parentId: acts.act1, position: 2 },
						{ type: 'Scene', name: 'B3', parentId: acts.act1, position: 3 }
					]
				}
			})
		);

		// After batch: m=4 in act1. s0 is still scene index 0 → [1.0, 1.25).
		[row] = await currentDb.select().from(intervals);
		expect(row.startPosition).toBeCloseTo(1.0, 9);
		expect(row.endPosition).toBeCloseTo(1.25, 9);
	});

	it('heterogeneous batch: scenes for different acts handled correctly', async () => {
		const res = await batchRoute.POST(
			mkEvent({
				body: {
					entities: [
						{ type: 'Scene', name: 'A0', parentId: acts.act0, position: 0 },
						{ type: 'Scene', name: 'A1', parentId: acts.act1, position: 0 },
						{ type: 'Scene', name: 'A2', parentId: acts.act2, position: 0 }
					]
				}
			})
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body).toHaveLength(3);

		const inAct0 = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.type, 'Scene'), eq(entities.parentId, acts.act0)));
		expect(inAct0).toHaveLength(1);
		const inAct1 = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.type, 'Scene'), eq(entities.parentId, acts.act1)));
		expect(inAct1).toHaveLength(1);
		const inAct2 = await currentDb
			.select()
			.from(entities)
			.where(and(eq(entities.type, 'Scene'), eq(entities.parentId, acts.act2)));
		expect(inAct2).toHaveLength(1);
	});

	it('empty batch returns empty array and persists nothing', async () => {
		const beforeCount = (await currentDb.select().from(entities)).length;
		const res = await batchRoute.POST(mkEvent({ body: { entities: [] } }));
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body).toEqual([]);
		const afterCount = (await currentDb.select().from(entities)).length;
		expect(afterCount).toBe(beforeCount);
	});

	it('rejects when entities field is missing or non-array', async () => {
		await expect(
			batchRoute.POST(mkEvent({ body: {} }))
		).rejects.toMatchObject({ status: 400 });

		await expect(
			batchRoute.POST(mkEvent({ body: { entities: 'oops' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects unknown entity type in batch with 400 (no rows persist)', async () => {
		const beforeCount = (await currentDb.select().from(entities)).length;
		await expect(
			batchRoute.POST(
				mkEvent({
					body: {
						entities: [
							{ type: 'Scene', name: 'OK', parentId: acts.act1, position: 0 },
							{ type: 'Dragon', name: 'Smaug' }
						]
					}
				})
			)
		).rejects.toMatchObject({ status: 400 });
		const afterCount = (await currentDb.select().from(entities)).length;
		expect(afterCount).toBe(beforeCount);
	});
});
