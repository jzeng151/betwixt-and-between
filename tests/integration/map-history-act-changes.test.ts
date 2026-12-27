import { beforeEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { drizzle } from 'drizzle-orm/pglite';
import * as schema from '$lib/server/db/schema.js';
import { jumpToCause } from '../../src/lib/features/timeline/jump-to-cause.js';
import { playhead } from '../../src/lib/features/timeline/playhead-store.js';
import { traceRegionProvenance } from '../../src/lib/server/world-map-v3-provenance.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import { fillStroke, mkEvent } from '../helpers/map-test-harness.js';
import { entities, mapAnchors, mapEvents, relationships, worldMaps } from '../../src/lib/server/db/schema.js';
import { projectState, type ProjectionAnchor } from '../../src/lib/features/map/projection.js';
import { createMapEvent, deleteMapAnchor, updateMapAnchor, undoLatestMapEvent } from '../../src/lib/server/world-map-v3.js';
import { GET as getAnchors } from '../../src/routes/api/maps/[id]/anchors/+server.js';
import { POST as batchPost } from '../../src/routes/api/entities/batch/+server.js';
import { POST } from '../../src/routes/api/entities/+server.js';
import { DELETE, PATCH } from '../../src/routes/api/entities/[id]/+server.js';

let db: TestDb;
let storyId: string;
let worldMapId: string;
let acts: Awaited<ReturnType<typeof seedActs>>;

function request(id: string, body?: unknown, query = ''): Parameters<typeof DELETE>[0] {
	const event = mkEvent({ db, userId: storyId }, { params: { id }, body });
	event.url = new URL(`http://localhost/api/entities/${id}${query}`);
	return event;
}

const cell = (x: number) => ({ x, y: 0, biome: 'Grass' });
const paint = (tPosition: number, x: number) => ({
	worldMapId, tPosition, kind: 'paint_cells' as const, payloadJsonb: { cells: [cell(x)] }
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

async function addAct(position: number) {
	const response = await POST(mkEvent({ db, userId: storyId }, {
		body: { type: 'Act', name: 'New act', position }
	}));
	expect(response.status).toBe(201);
	return (await response.json()).id as string;
}

// PlayheadOverlay’s leftmost scrub is just above the idle paint time.
const left = 9.313225746154785e-10;

describe('Map history across act changes', () => {
	it('locks the story then all maps before the first write, even for a first act with idle paint', async () => {
		await db.delete(entities).where(eq(entities.storyId, storyId));
		await db.insert(worldMaps).values({ storyId, name: 'Second' });
		await db.insert(mapEvents).values(paint(0, 1));
		const queries: string[] = [];
		const logged = drizzle(db.$client, { schema, logger: { logQuery: q => queries.push(q) } });
		const change = async (handler: typeof POST | typeof PATCH, id: string, body?: unknown) => {
			queries.length = 0;
			const event = mkEvent({ db: logged, userId: storyId }, { params: { id }, body });
			const response = await handler(event);
			expect(response.ok).toBe(true);
			const story = queries.findIndex(q => /from "stories".*for update/is.test(q));
			const maps = queries.findIndex(q => /from "world_maps" where .*order by id for update/is.test(q));
			const write = queries.findIndex(q => /^\s*(insert|delete|update)\b/i.test(q));
			expect(story).toBeGreaterThanOrEqual(0);
			expect(maps).toBeGreaterThan(story);
			expect(write).toBeGreaterThan(maps);
			return response;
		};
		const first = await (await change(POST, '', { type: 'Act', name: 'A' })).json();
		expect((await history()).events.map(e => e.tPosition)).toEqual([0]);
		await change(POST, '', { type: 'Act', name: 'B' });
		await change(POST, '', { type: 'Act', name: 'Prologue', position: 0 });
		await change(PATCH, first.id, { position: 0 });
		await change(DELETE, first.id);
	});

	it('traces a prehistory transfer at zero and jumps to the surviving opening, not the negative date', async () => {
		const [source, cause] = await db.insert(entities).values([
			{ storyId, type: 'Event', name: 'Transfer' }, { storyId, type: 'Event', name: 'Cause' }
		]).returning();
		await db.insert(relationships).values({
			storyId, type: 'caused_by', fromId: source.id, toId: cause.id,
			startActId: acts.act1, endActId: acts.act1, startPosition: 1, endPosition: 2
		});
		await db.insert(mapEvents).values({
			worldMapId, kind: 'transfer_region', sourceEventId: source.id, tPosition: 0.5,
			payloadJsonb: { region_id: 'province', new_faction_id: 'new' }
		});
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		expect((await history()).events[0].tPosition).toBe(-0.5);
		const result = await traceRegionProvenance(db, storyId, worldMapId, 'province', 0);
		expect(result).toMatchObject({ status: 'found', jumpPosition: 0 });
		if (result.status !== 'found') throw new Error('Missing cause');
		try {
			expect(jumpToCause({ type: 'caused_by', startPosition: result.jumpPosition })).toBe(true);
			expect(get(playhead)).toBe(0);
		} finally {
			playhead.dismiss();
		}
	});

	it('keeps the sole act’s endpoint before new paint on a replacement first act', async () => {
		await DELETE(request(acts.act2));
		await DELETE(request(acts.act1));
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 1, stateJsonb: { cells: [cell(1)] } });
		await DELETE(request(acts.act0));
		const idle = await history();
		expect(idle.anchors[1].tPosition).toBeLessThan(0);
		await addAct(0);
		await createMapEvent(db, storyId, worldMapId, { kind: 'paint_stroke', tPosition: 0, payloadJsonb: fillStroke() });
		const opening = (await history()).frame(0);
		expect(opening.cells).toEqual([cell(1)]);
		expect(opening.strokes).toHaveLength(1);
	});

	it('matches numeric replay for a randomized story with no act edits', async () => {
		let seed = 138;
		const dates = [0, left, 0.5, 1, 1 + left, 1.5, 2, 2 + left, 2.5, 3];
		const strokes = Array.from({ length: 60 }, (_, i) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return {
				worldMapId, tPosition: dates[seed % dates.length], kind: 'paint_stroke',
				createdAt: new Date(1000 * i), payloadJsonb: fillStroke({ brushSize: (i + 1) / 100 })
			};
		});
		await db.insert(mapEvents).values(strokes);
		const { frame } = await history();
		strokes.sort((a, b) => a.tPosition - b.tPosition);
		for (const at of dates) {
			expect(frame(at).strokes.map((s) => s.brushSize)).toEqual(
				strokes.filter((s) => s.tPosition <= at).map((s) => s.payloadJsonb.brushSize)
			);
		}
	});

	it('shows a freeform stroke dragged fully left after deleting the first act with a snapshot', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 0.5, stateJsonb: { cells: [cell(1)] } });
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', tPosition: left, payloadJsonb: fillStroke()
		});
		const after = await history();
		expect(after.frame(0).strokes).toHaveLength(0);
		expect(after.frame(left).strokes).toHaveLength(1);
		expect(after.frame(1).strokes).toHaveLength(1);
		expect(after.anchors[1].tPosition).toBe(-0.5);
	});

	it('keeps an idle stroke erased after dragging fully left, before and after an unrelated cut', async () => {
		const erased = { ...cell(1), biome: 'unset' };
		await createMapEvent(db, storyId, worldMapId, paint(0, 1));
		await createMapEvent(db, storyId, worldMapId, { ...paint(left, 1), payloadJsonb: { cells: [erased] } });
		const before = await history();
		expect(before.frame(0).cells).toEqual([cell(1)]);
		expect(before.frame(left).cells).toEqual([erased]);
		expect((await DELETE(request(acts.act2))).status).toBe(204);
		const after = await history();
		expect(after.events).toEqual(before.events);
		expect(after.frame(1).cells).toEqual([erased]);
	});

	it('keeps distinct dates and exact ties through repeated cuts after a dense middle delete', async () => {
		const more = await db.insert(entities).values(Array.from({ length: 24 }, (_, i) => ({
			storyId, name: 'Next', position: i + 3, type: 'Act' as const
		}))).returning();
		const snaps = await db.insert(mapAnchors).values([1.2, 1.4, 1.6, 1.8].map((tPosition, x) => ({
			worldMapId, tPosition, stateJsonb: { cells: [cell(x)] }
		}))).returning();
		await db.insert(mapEvents).values([paint(1.3, 4), paint(1.6, 5), paint(1.9, 6)]);
		expect((await DELETE(request(acts.act1))).status).toBe(204);
		for (const id of [acts.act0, acts.act2, ...more.slice(0, -1).map((a) => a.id)]) {
			expect((await DELETE(request(id))).status).toBe(204);
			const { anchors, events, frame } = await history();
			expect(anchors.slice(1).map((a) => a.id)).toEqual(snaps.map((a) => a.id));
			expect(events[0].tPosition).toBeGreaterThan(anchors[1].tPosition);
			expect(events[0].tPosition).toBeLessThan(anchors[2].tPosition);
			expect(events[1].tPosition).toBe(anchors[3].tPosition);
			expect(events[2].tPosition).toBeGreaterThan(anchors[4].tPosition);
			expect(events[2].tPosition).toBeLessThan(0);
			expect(frame(0).cells).toEqual([cell(3), cell(6)]);
		}
	}, 15_000);

	it('preserves interpolation at the opening between inherited and surviving keyframes', async () => {
		await db.insert(mapEvents).values([0.5, 1.5].map((tPosition, x) => ({
			worldMapId, kind: 'move_entity', tPosition,
			payloadJsonb: { placement_id: 'marker', position: { x, y: 0.5 }, tween: 'linear' }
		})));
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		const after = await history();
		expect(after.frame(0).artifactOverrides.get('marker')).toEqual({ x: 0.5, y: 0.5 });
		expect(after.frame(0.5).artifactOverrides.get('marker')).toEqual({ x: 1, y: 0.5 });
	});

	it('never parks a moving snapshot on an existing prehistory date', async () => {
		await db.insert(mapAnchors).values([-1_000_000, 0.5, 1.5].map((tPosition) => ({
			worldMapId, tPosition, stateJsonb: { cells: [] }
		})));
		expect((await PATCH(request(acts.act1, { position: 0 }))).status).toBe(200);
		expect((await history()).anchors.map((a) => a.tPosition)).toEqual([-Infinity, -1_000_000, 0.5, 1.5]);
	});

	it('allows redo at an undone prehistory date but not new negative dates', async () => {
		const replay = { kind: 'paint_stroke' as const, tPosition: -1.25, payloadJsonb: fillStroke() };
		await expect(createMapEvent(db, storyId, worldMapId, replay)).rejects.toMatchObject({ status: 400 });
		const [undone] = await db.insert(mapEvents).values({ worldMapId, ...replay, undoneAt: new Date() }).returning();
		await expect(createMapEvent(db, storyId, worldMapId, { ...replay, redoOf: undone.id, tPosition: -Infinity }))
			.rejects.toMatchObject({ status: 400 });
		await createMapEvent(db, storyId, worldMapId, { ...replay, redoOf: undone.id });
		expect((await history()).frame(0).strokes).toHaveLength(1);
	});

	it('edits a prehistory snapshot in place and deletes it without touching the baseline', async () => {
		const [snapshot] = await db.insert(mapAnchors).values({
			worldMapId, tPosition: -1.5, stateJsonb: { cells: [] }
		}).returning();
		await expect(updateMapAnchor(db, storyId, worldMapId, snapshot.id, { tPosition: -2 }))
			.rejects.toMatchObject({ status: 400 });
		await updateMapAnchor(db, storyId, worldMapId, snapshot.id, {
			tPosition: -1.5, stateJsonb: { regions: [], artifacts: [], chains: [], cells: [cell(1)] }
		});
		expect((await history()).frame(0).cells).toEqual([cell(1)]);
		await deleteMapAnchor(db, storyId, worldMapId, snapshot.id);
		expect((await history()).anchors.map((a) => a.tPosition)).toEqual([-Infinity]);
	});

	it.each(['single', 'batch'])('keeps a saved endpoint erasure with its act on %s append and reorder', async (mode) => {
		const erased = { ...cell(1), biome: 'unset' };
		await createMapEvent(db, storyId, worldMapId, paint(2.25, 1));
		await createMapEvent(db, storyId, worldMapId, {
			...paint(3, 1), payloadJsonb: { cells: [erased] }
		});
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 2.5, isSynthetic: true, stateJsonb: { cells: [cell(1)] } });
		const added = mode === 'single' ? await addAct(3) : (await (await batchPost(mkEvent(
			{ db, userId: storyId }, { body: { entities: [{ type: 'Act', name: 'D', position: 3 }] } }
		))).json())[0].id;
		const appended = await history();
		expect.soft(appended.anchors.some((a) => a.isSynthetic)).toBe(false);
		expect.soft(appended.events[1].tPosition).toBeLessThan(3);
		expect((await PATCH(request(added, { position: 0 }))).status).toBe(200);
		expect((await history()).frame(4).cells).toEqual([erased]);
	});

	it('can append after a first cut leaves a snapshot in the first parking slot', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 0, stateJsonb: { cells: [cell(1)] } });
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 2, stateJsonb: { cells: [cell(2)] } });
		await addAct(3);
		const { anchors, frame } = await history();
		expect(anchors.map((a) => a.tPosition)).toEqual([-Infinity, -1, 1.9999999999999998]);
		expect(frame(0).cells).toEqual([cell(1)]);
		expect(frame(2).cells).toEqual([cell(2)]);
	});

	it('makes room for an endpoint snapshot without splitting ties on append', async () => {
		const snapshots = await db.insert(mapAnchors).values([2.9999999999999996, 3].map((tPosition, x) => ({
			worldMapId, tPosition, stateJsonb: { cells: [cell(x)] }
		}))).returning();
		await db.insert(mapEvents).values([paint(3, 2), paint(2.9999999999999996, 3)]);
		await addAct(3);
		const { anchors, events, frame } = await history();
		expect(anchors.slice(1).map((a) => a.id)).toEqual(snapshots.map((a) => a.id));
		expect(events.map((e) => e.tPosition)).toEqual(anchors.slice(1).map((a) => a.tPosition));
		expect(anchors[2].tPosition).toBeLessThan(3);
		expect(frame(3).cells).toEqual([cell(1)]);
	});

	it('pages the baseline before negative snapshots without hiding them at zero', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: -2, stateJsonb: { cells: [cell(1)] } });
		async function page(query: string) {
			const event = mkEvent({ db, userId: storyId }, { params: { id: worldMapId } });
			event.url = new URL(`http://localhost/api/maps/${worldMapId}/anchors?${query}`);
			return (await getAnchors(event)).json();
		}
		const first = await page('limit=1');
		expect(first.next_cursor).toBeTruthy();
		const second = await page(`after=${first.next_cursor}`);
		const anchors = [...first.rows, ...second.rows];
		expect(anchors.map((row) => row.tPosition)).toEqual([-Number.MAX_VALUE, -2]);
		for (const at of [-2, 0]) {
			expect(projectState(at, anchors, [], { allowedFactions: new Map(), allowedRegions: new Set() }).cells)
				.toEqual([cell(1)]);
		}
	});

	it('does not retime an unrelated opening when deleting the last act', async () => {
		await db.insert(mapEvents).values([paint(0, 0), paint(1, 1)]);
		const before = await history();
		expect((await DELETE(request(acts.act2))).status).toBe(204);
		expect((await history()).events).toEqual(before.events);
	});

	// Reference model: ordered commands owned by acts, with symbolic start
	// and end slots. It deliberately knows nothing about floating-point dates.
	it.each([138, 1151])('matches every act opening and interior after mixed edits (seed %i)', async (seed) => {
		let state = seed;
		const pick = (n: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor(state / 2 ** 32 * n);
		};
		type Mark = { at: number; size: number };
		const order = [acts.act0, acts.act1, acts.act2];
		const log = new Map<string, Mark[]>();
		const past: Mark[] = [];
		let serial = 0;
		async function populate(index: number) {
			const marks = [0, left, 0.25, 0.75, ...(index === order.length - 1 ? [1] : [])].map((at) => ({ at, size: ++serial / 1000 }));
			log.set(order[index], marks);
			await db.insert(mapEvents).values(marks.map(({ at, size }) => ({
				worldMapId, kind: 'paint_stroke', tPosition: index + at, payloadJsonb: fillStroke({ brushSize: size })
			})));
		}
		async function check(step: number, undone?: number) {
			const { frame } = await history();
			const expected = past.filter((m) => m.size !== undone).map((m) => m.size);
			for (const [i, id] of order.entries()) {
				const marks = log.get(id)!;
				for (const fraction of [0, left, 0.25, 0.5, 0.75, 0.999]) {
					const visible = marks.filter((m) => m.at <= fraction && m.size !== undone);
					const got = frame(i + fraction).strokes.map((s) => s.brushSize);
					expect(got, `step ${step}, act ${i}, fraction ${fraction}`).toEqual([...expected, ...visible.map((m) => m.size)]);
				}
				expected.push(...marks.filter((m) => m.size !== undone).map((m) => m.size));
			}
			expect(frame(order.length).strokes.map((s) => s.brushSize)).toEqual(expected);
		}
		for (let i = 0; i < order.length; i++) await populate(i);
		for (let step = 0; step < 24; step++) {
			const rows = await db.select().from(entities).where(eq(entities.storyId, storyId)).orderBy(entities.position);
			expect(rows.map((r) => r.id)).toEqual(order);
			const index = pick(order.length);
			const op = pick(6);
			if (order.length === 1 || op < 2) {
				const at = op === 0 ? order.length : index;
				const position = at === order.length ? rows.at(-1)!.position! + 1 : rows[at].position!;
				order.splice(at, 0, await addAct(position));
				await populate(at);
			} else if (op < 4) {
				const [removed] = order.splice(index, 1);
				expect((await DELETE(request(removed))).status).toBe(204);
				const moved = log.get(removed)!.map((m) => ({ ...m, at: index === 0 ? 0 : 1 }));
				if (index === 0) past.push(...moved);
				else log.get(order[index - 1])!.push(...moved);
			} else if (op === 4) {
				const to = (index + 1 + pick(order.length - 1)) % order.length;
				expect((await PATCH(request(order[index], { position: rows[to].position }))).status).toBe(200);
				order.splice(to, 0, ...order.splice(index, 1));
			} else {
				const [event] = await undoLatestMapEvent(db, storyId, worldMapId);
				await check(step, (event.payloadJsonb as { brushSize: number }).brushSize);
				await createMapEvent(db, storyId, worldMapId, {
					kind: 'paint_stroke', redoOf: event.id, tPosition: event.tPosition, payloadJsonb: event.payloadJsonb
				});
			}
			await check(step);
		}
	}, 30_000);

	it('keeps new idle paint visible through a checkpoint and another cut', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 0.5, stateJsonb: { cells: [cell(1)] } });
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		for (let i = 0; i < 20; i++) {
			await createMapEvent(db, storyId, worldMapId, {
				kind: 'paint_stroke', tPosition: i === 0 ? 0 : 0.5, payloadJsonb: fillStroke()
			});
		}
		const baked = await history();
		expect(baked.anchors.some((a) => a.isSynthetic)).toBe(true);
		expect(baked.frame(0.5).strokes).toHaveLength(20);
		expect((await DELETE(request(acts.act1))).status).toBe(204);
		expect((await history()).frame(0).strokes).toHaveLength(20);
	});

	it('keeps positions at the surviving opening and later movement keyframes', async () => {
		await db.insert(mapEvents).values([0.2, 0.6, 1, 1.5].map((tPosition, i) => ({
			worldMapId, kind: 'move_entity', tPosition,
			payloadJsonb: { placement_id: 'marker', position: { x: i / 4, y: 0.5 }, tween: 'linear' }
		})));
		const before = await history();
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		const after = await history();
		for (const t of [0, 0.25, 0.5]) {
			expect(after.frame(t).artifactOverrides).toEqual(before.frame(t + 1).artifactOverrides);
		}
	});

	it('keeps an erasure with the paint after deleting the last act, appending and moving the new act first', async () => {
		const erased = { ...cell(1), biome: 'unset' };
		await db.insert(mapEvents).values([
			paint(2.25, 1), { ...paint(2.5, 1), payloadJsonb: { cells: [erased] } }
		]);
		expect((await history()).frame(3).cells).toEqual([erased]);
		expect((await DELETE(request(acts.act2))).status).toBe(204);
		const added = await addAct(2);
		expect((await PATCH(request(added, { position: 0 }))).status).toBe(200);
		const after = await history();
		expect(after.frame(3).cells).toEqual([erased]);
		expect(after.frame(2).cells).toEqual([]);
		expect(after.events.every((e) => e.tPosition > 2 && e.tPosition < 3)).toBe(true);
	});

	it('lets the writer paint at zero over a snapshot inherited from a deleted first act', async () => {
		await db.insert(mapAnchors).values({ worldMapId, tPosition: 0.5, stateJsonb: { cells: [cell(1)] } });
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', tPosition: 0, payloadJsonb: fillStroke()
		});
		const after = await history();
		expect(after.frame(0).cells).toEqual([cell(1)]);
		expect(after.frame(0).strokes).toHaveLength(1);
		expect(after.frame(0.5).strokes).toHaveLength(1);
	});

	it('shows all inherited strokes at the exact opening, including the successor’s first stroke', async () => {
		await db.insert(mapEvents).values([0.2, 0.6, 1].map((tPosition, i) => ({
			worldMapId, tPosition, kind: 'paint_stroke', payloadJsonb: fillStroke({ brushSize: 0.01 * (i + 1) })
		})));
		const opening = (await history()).frame(1).strokes;
		expect(opening).toHaveLength(3);
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		expect((await history()).frame(0).strokes).toEqual(opening);
		await addAct(0);
		const shifted = await history();
		expect(shifted.frame(0).strokes).toEqual(opening.slice(0, 2));
		expect(shifted.frame(0.99999).strokes).toEqual(opening.slice(0, 2));
		expect(shifted.frame(1).strokes).toEqual(opening);
	});

	it('can undo and replay paint between prehistory snapshots after a further reorder', async () => {
		await db.insert(mapAnchors).values([0.1, 0.2, 0.3, 1].map((tPosition) => ({
			worldMapId, tPosition, stateJsonb: { cells: [] }
		})));
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', tPosition: 0.25, payloadJsonb: fillStroke()
		});
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		expect((await PATCH(request(acts.act2, { position: 0 }))).status).toBe(200);
		const after = await history();
		const t = after.events[0].tPosition;
		expect(t).toBeGreaterThan(after.anchors[2].tPosition);
		expect(t).toBeLessThan(after.anchors[3].tPosition);
		expect(t).toBe(-0.75);
		// Remove later snapshots to expose the intermediate paint.
		expect(after.frame(1).strokes).toHaveLength(0);
		expect(after.frame(1.5).strokes).toHaveLength(0);
		for (const anchor of after.anchors.slice(3)) {
			await deleteMapAnchor(db, storyId, worldMapId, anchor.id);
		}
		const exposed = (await history()).frame(1).strokes;
		expect(exposed).toHaveLength(1);
		const [undone] = await undoLatestMapEvent(db, storyId, worldMapId);
		expect((await history()).frame(t).strokes).toHaveLength(0);
		await createMapEvent(db, storyId, worldMapId, {
			kind: 'paint_stroke', redoOf: undone.id, tPosition: undone.tPosition, payloadJsonb: undone.payloadJsonb
		});
		expect((await history()).frame(1).strokes).toEqual(exposed);
	});

	it('keeps idle paint made at zero when moving scenes out of the first act, including undo and redo', async () => {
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
		const tPosition = after.events[0].tPosition;
		expect(tPosition).toBe(-1);
		expect(after.events).toEqual(before.events.map((row) => ({ ...row, tPosition })));
		expect(await db.select().from(mapEvents).where(eq(mapEvents.id, undone.id))).toEqual([{ ...undone, tPosition }]);
		const [moved] = await db.select().from(entities).where(eq(entities.id, scene.id));
		expect(moved.parentId).toBe(acts.act2);
		const stroke = await undoLatestMapEvent(db, storyId, worldMapId);
		expect(stroke.map((e) => e.id).sort()).toEqual([first.id, second.id].sort());
		expect((await history()).frame(0).cells).toEqual([]);
		for (const event of stroke.reverse()) {
			await createMapEvent(db, storyId, worldMapId, {
				kind: 'paint_cells', redoOf: event.id, tPosition: event.tPosition, payloadJsonb: event.payloadJsonb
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
		expect(last.events[2].tPosition).toBeLessThan(1);
		expect(last.events[2].tPosition).toBeCloseTo(1, 12);
		expect((await DELETE(request(acts.act0))).status).toBe(204);
		const idle = await history();
		expect(idle.anchors.map((a) => a.id)).toEqual(before.anchors.map((a) => a.id));
		expect(idle.events.map((e) => e.id)).toEqual(before.events.map((e) => e.id));
		expect(idle.frame(idle.events[2].tPosition).cells).toEqual([cell(2), cell(5)]);
		expect(idle.events[2].tPosition).toBeLessThan(0);
		await addAct(0);
		expect((await history()).frame(0).cells).toEqual([cell(2), cell(5)]);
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
		expect(after.anchors[1].tPosition).toBeLessThan(2);
		expect(after.anchors[1].tPosition).toBeCloseTo(2, 12);
		expect(after.events[0].tPosition).toBe(after.anchors[1].tPosition);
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
