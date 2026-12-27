/**
 * WM3 freeform-brush /review fixes — regression tests for the validation /
 * persistence behaviors hardened in response to docs/findings/*review*.
 *
 *   F10 — PATCH /maps/[id] artLayersJsonb persists ONLY the known fields
 *         (extra keys stripped, not stored verbatim).
 *   F21 — art layer id (and paint_stroke layerId) capped at ART_LAYER_ID_MAX
 *         so `art:<id>` fits the 64-char pref key.
 *   F18 — validateAnchorStateShape caps strokes count, total points, and
 *         rejects a non-array strokes value.
 *   F19 — PATCH preserves omitted snapshot fields.
 *
 * Calls handler functions directly with a mock RequestEvent (same shape as the
 * sibling slice tests).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { mkEvent as mkEventCtx, readJson, type TestCtx } from '../helpers/map-test-harness.js';
import { mapAnchors } from '../../src/lib/server/db/schema.js';
import { ART_LAYER_ID_MAX } from '../../src/lib/features/map/projection.js';

const ctx: TestCtx = { db: null as unknown as TestCtx['db'], userId: '' };
const mkEvent = (overrides: { params?: Record<string, string>; body?: unknown } = {}) =>
	mkEventCtx(ctx, overrides);

const { POST: CREATE_MAP } = await import('../../src/routes/api/maps/+server.js');
const { PATCH: PATCH_MAP, GET: GET_MAP } = await import('../../src/routes/api/maps/[id]/+server.js');
const { POST: CREATE_EVENT } = await import('../../src/routes/api/maps/[id]/events/+server.js');
const { POST: CREATE_ANCHOR } = await import('../../src/routes/api/maps/[id]/anchors/+server.js');
const { PATCH: PATCH_ANCHOR, DELETE: DELETE_ANCHOR } = await import(
	'../../src/routes/api/maps/[id]/anchors/[anchorId]/+server.js'
);

async function seedMap(): Promise<{ id: string }> {
	return (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })))) as { id: string };
}

beforeEach(async () => {
	ctx.db = await createTestDb();
	ctx.userId = (await seedTestUser(ctx.db)).id;
});

describe('F10 — artLayersJsonb persists only known fields', () => {
	it('strips extra keys on PATCH', async () => {
		const map = await seedMap();
		await PATCH_MAP(
			mkEvent({
				params: { id: map.id },
				body: {
					artLayersJsonb: [
						{
							id: 'layer-1',
							name: 'L1',
							blendMode: 'normal',
							opacity: 1,
							junk: 'x'.repeat(1000),
							nested: { a: 1 }
						}
					]
				}
			})
		);
		const got = (await readJson(await GET_MAP(mkEvent({ params: { id: map.id } })))) as {
			artLayersJsonb: Array<Record<string, unknown>>;
		};
		expect(got.artLayersJsonb).toHaveLength(1);
		expect(Object.keys(got.artLayersJsonb[0]).sort()).toEqual([
			'blendMode',
			'id',
			'name',
			'opacity'
		]);
		expect(got.artLayersJsonb[0].junk).toBeUndefined();
	});
});

describe('F21 — layer id capped to fit the pref key', () => {
	it('rejects an art layer id over the cap', async () => {
		const map = await seedMap();
		const tooLong = 'a'.repeat(ART_LAYER_ID_MAX + 1);
		await expect(
			PATCH_MAP(
				mkEvent({
					params: { id: map.id },
					body: {
						artLayersJsonb: [{ id: tooLong, name: 'L', blendMode: 'normal', opacity: 1 }]
					}
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects a paint_stroke layerId over the cap', async () => {
		const map = await seedMap();
		await expect(
			CREATE_EVENT(
				mkEvent({
					params: { id: map.id },
					body: {
						tPosition: 1,
						kind: 'paint_stroke',
						payloadJsonb: {
							path: [{ x: 0.1, y: 0.1 }],
							brushSize: 0.05,
							softness: 0.5,
							mode: 'fill',
							textureKey: 'Grass',
							layerId: 'a'.repeat(ART_LAYER_ID_MAX + 1)
						}
					}
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});
});

describe('F18 — anchor strokes shape + size caps', () => {
	const anchorBody = (strokes: unknown) => ({
		tPosition: 1,
		stateJsonb: { regions: [], artifacts: [], chains: [], cells: [], strokes }
	});

	it('rejects a non-array strokes', async () => {
		const map = await seedMap();
		await expect(
			CREATE_ANCHOR(mkEvent({ params: { id: map.id }, body: anchorBody({ not: 'array' }) }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects more than the stroke-count cap', async () => {
		const map = await seedMap();
		const strokes = Array.from({ length: 4097 }, () => ({ path: [{ x: 0, y: 0 }] }));
		await expect(
			CREATE_ANCHOR(mkEvent({ params: { id: map.id }, body: anchorBody(strokes) }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects more than the aggregate total-points cap', async () => {
		const map = await seedMap();
		// 17 strokes × 4000 points = 68000 > ANCHOR_MAX_TOTAL_POINTS (65536),
		// under the 4096 stroke-count cap so only the points budget can reject it.
		const strokes = Array.from({ length: 17 }, () => ({
			path: Array.from({ length: 4000 }, () => ({ x: 0, y: 0 }))
		}));
		await expect(
			CREATE_ANCHOR(mkEvent({ params: { id: map.id }, body: anchorBody(strokes) }))
		).rejects.toMatchObject({ status: 400 });
	});
});

describe('F19 — partial snapshot edits', () => {
	it('keeps omitted snapshot fields and clears only explicitly emptied arrays', async () => {
		const map = await seedMap();
		const stroke = {
			path: [
				{ x: 0.1, y: 0.1 },
				{ x: 0.2, y: 0.2 }
			],
			brushSize: 0.05,
			softness: 0.5,
			mode: 'fill',
			textureKey: 'Grass'
		};
		const created = (await readJson(
			await CREATE_ANCHOR(
				mkEvent({
					params: { id: map.id },
					body: {
						tPosition: 1,
						stateJsonb: { regions: [], artifacts: [], chains: [], cells: [], strokes: [stroke] }
					}
				})
			)
		)) as { id: string };

		const params = { id: map.id, anchorId: created.id };
		const cells = [{ x: 1, y: 1, biome: 'Grass' }];
		const stored = async () => (await ctx.db.select().from(mapAnchors).where(eq(mapAnchors.id, created.id)))[0].stateJsonb;
		await PATCH_ANCHOR(mkEvent({ params, body: { stateJsonb: { cells } } }));
		expect(await stored()).toEqual({ regions: [], artifacts: [], chains: [], cells, strokes: [stroke] });
		await PATCH_ANCHOR(mkEvent({ params, body: { stateJsonb: { strokes: [] } } }));
		expect(await stored()).toEqual({ regions: [], artifacts: [], chains: [], cells, strokes: [] });
	});
});

it('strips unknown snapshot keys on both create and update without dropping known state', async () => {
	const map = await seedMap();
	const state = {
		regions: [], artifacts: [], chains: [],
		cells: [{ x: 0, y: 0, biome: 'Grass' }],
		strokes: [{ path: [{ x: 0.1, y: 0.2 }], brushSize: 0.05, softness: 0.5, mode: 'fill', textureKey: 'Grass' }]
	};
	const created = await readJson(await CREATE_ANCHOR(mkEvent({
		params: { id: map.id }, body: { tPosition: 1, stateJsonb: { ...state, junk: 'x'.repeat(1000) } }
	}))) as { id: string };
	const stored = async () => (await ctx.db.select().from(mapAnchors).where(eq(mapAnchors.id, created.id)))[0].stateJsonb;
	expect(await stored()).toEqual(state);
	await PATCH_ANCHOR(mkEvent({
		params: { id: map.id, anchorId: created.id },
		body: { stateJsonb: { ...state, nestedJunk: { unused: true } } }
	}));
	expect(await stored()).toEqual(state);
});

it.each(['edit', 'delete'])('invalidates a checkpoint baked after a concurrent snapshot move before %s', async (action) => {
	const { id } = await seedMap();
	const cells = [{ x: 1, y: 1, biome: 'plains' }];
	const stateJsonb = { regions: [], cells };
	const anchor = await (await CREATE_ANCHOR(mkEvent({ params: { id }, body: { tPosition: 4, stateJsonb } }))).json();
	const params = { id, anchorId: anchor.id };
	// A second editor moves the snapshot earlier and a checkpoint freezes its
	// terrain before our request gets the map lock.
	const transaction = ctx.db.transaction.bind(ctx.db);
	vi.spyOn(ctx.db, 'transaction').mockImplementationOnce(async (fn) => {
		await PATCH_ANCHOR(mkEvent({ params, body: { tPosition: 1 } }));
		await ctx.db.insert(mapAnchors).values({ worldMapId: id, tPosition: 2, isSynthetic: true, stateJsonb });
		return transaction(fn);
	});
	if (action === 'delete') await DELETE_ANCHOR(mkEvent({ params }));
	else await PATCH_ANCHOR(mkEvent({ params, body: { stateJsonb: { cells: [] } } }));
	const rows = await ctx.db.select().from(mapAnchors).where(eq(mapAnchors.worldMapId, id));
	expect(rows.filter((row) => row.isSynthetic)).toEqual([]);
	expect(rows.some((row) => row.id === anchor.id)).toBe(action === 'edit');
});
