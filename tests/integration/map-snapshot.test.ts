import { isHttpError } from '@sveltejs/kit';
import { eq, sql } from 'drizzle-orm';
import { get } from 'svelte/store';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { mapEventsStore, type MapEvent } from '$lib/features/map/map-events-store.js';
import { worldMapStore } from '$lib/features/map/store.js';
import { projectState } from '$lib/features/map/projection.js';
import { entities, mapAnchors, mapEvents, mapPlacements, stories, worldMaps } from '$lib/server/db/schema.js';
import { mapRetries } from '$lib/features/map/history-page.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { POST as createEntity } from '../../src/routes/api/entities/+server.js';
import { POST as faction } from '../../src/routes/api/factions/+server.js';
import { POST as createMap } from '../../src/routes/api/maps/+server.js';
import { GET as geometry, PATCH as resize, DELETE as deleteMap } from '../../src/routes/api/maps/[id]/+server.js';
import { GET as anchors, POST as snapshot } from '../../src/routes/api/maps/[id]/anchors/+server.js';
import { GET as events, POST as paint } from '../../src/routes/api/maps/[id]/events/+server.js';
import { POST as undo } from '../../src/routes/api/maps/[id]/events/undo/+server.js';
import { POST as draw } from '../../src/routes/api/maps/[id]/regions/+server.js';
import { PATCH as edit, DELETE as remove } from '../../src/routes/api/maps/[id]/regions/[rid]/+server.js';
import { fillStroke, mkEvent, type TestCtx } from '../helpers/map-test-harness.js';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { DELETE as deleteAct, PATCH as moveAct } from '../../src/routes/api/entities/[id]/+server.js';
import { PATCH as editSnapshot } from '../../src/routes/api/maps/[id]/anchors/[anchorId]/+server.js';

let ctx: TestCtx;
beforeAll(async () => {
	const db = await createTestDb();
	ctx = { db, userId: (await seedTestUser(db)).id };
	// Snapshot and Redo fixtures use dates through 3.5.
	await db.insert(entities).values([0, 1, 2, 3].map(position => ({
		storyId: ctx.userId, type: 'Act' as const, name: `Act ${position}`, position
	})));
});
afterAll(async () => { await ctx.db.$client.close(); });

const request = (id: string, body?: unknown) => mkEvent(ctx, { params: { id }, body });
const polygon = [[1, 1], [1, 10], [10, 10]];
const grass = { x: 1, y: 1, biome: 'Grass' };
const stroke = (tPosition: number, brushSize = 0.05) => ({
	tPosition, kind: 'paint_stroke' as const, payloadJsonb: fillStroke({ brushSize })
});
async function newMap(): Promise<string> {
	return (await (await createMap(mkEvent(ctx, { body: { name: 'Coast' } }))).json()).id;
}
async function save(id: string, tPosition: number): Promise<MapAnchor> {
	const response = await snapshot(request(id, { tPosition }));
	expect(response.status).toBe(201);
	return response.json();
}
async function history(id: string) {
	const a: MapAnchor[] = (await (await anchors(request(id))).json()).rows;
	const e: MapEvent[] = (await (await events(request(id))).json()).rows;
	return { a, e };
}
const empty = { allowedRegions: new Set<string>(), allowedFactions: new Map() };
function shown(t: number | null) {
	const a = get(mapAnchorsStore), e = get(mapEventsStore);
	return projectState(t ?? Math.max(0, ...[...a, ...e].map((row) => row.tPosition)), a, e, empty);
}
async function open(id: string) {
	await mapAnchorsStore.load(id);
	await mapEventsStore.load(id);
}

// Exercise the real stores and handlers, including background anchor resyncs.
function dispatch(url: string, init?: RequestInit) {
	// SvelteKit turns a thrown HTTP error into a response, not a lost connection.
	const response = handle(url, init).catch((err: unknown) => {
		if (!isHttpError(err)) throw err;
		return Response.json(err.body, { status: err.status });
	});
	pending.push(response);
	return response;
}
async function handle(url: string, init?: RequestInit) {
	const [, , , id, part, action] = url.split('?')[0].split('/');
	const event = request(id, init?.body ? JSON.parse(String(init.body)) : undefined);
	const post = init?.method === 'POST';
	if (!part && init?.method === 'DELETE') return deleteMap(event);
	if (part === 'anchors') return post ? snapshot(event) : anchors(event);
	if (action === 'undo') {
		event.request = new Request('http://localhost/', init);
		return undo(event);
	}
	return post ? paint(event) : events(event);
}
const pending: Promise<Response>[] = [];
beforeEach(() => { vi.stubGlobal('fetch', dispatch); });
afterEach(async () => {
	// A successful write starts an anchor reload without awaiting it. Finish
	// the queue and any resulting reads before resetting stores or closing PGlite.
	await mapEventsStore.pending;
	while (pending.length) await Promise.allSettled(pending.splice(0));
	mapEventsStore.reset();
	mapAnchorsStore.reset();
	vi.unstubAllGlobals();
});

async function coast() {
	const id = await newMap();
	const region = await (await draw(request(id, { polygon }))).json();
	const owner = await (await faction(mkEvent(ctx, { body: { name: id, color: '#0000ff' } }))).json();
	const regions = [{ region_id: region.id, faction_id: null }];
	const legacy = await snapshot(request(id, { tPosition: 0, stateJsonb: { regions, cells: [grass] } }));
	expect(legacy.status).toBe(201);
	await paint(request(id, stroke(2.25)));
	await paint(request(id, { tPosition: 2.25, kind: 'transfer_region',
		payloadJsonb: { region_id: region.id, new_faction_id: owner.id } }));
	return { id, region, owner };
}

it.each([0, 2.25])('keeps the idle snapshot at %s through refused paint, reload and grid shrink', async (tPosition) => {
	const id = await newMap();
	const cells = [grass, { x: 24, y: 0, biome: 'unset' }];
	await paint(request(id, { tPosition, kind: 'paint_cells', payloadJsonb: { cells } }));
	await open(id);
	const frame = shown(null);
	expect(frame.tPosition).toBe(tPosition);
	expect(frame.cells).toEqual(cells);
	const saved = await mapAnchorsStore.create(id, { tPosition: frame.tPosition });
	expect(saved.stateJsonb.cells).toEqual(cells);
	const before = await history(id);
	await expect(paint(request(id, stroke(tPosition)))).rejects.toMatchObject({ status: 409 });
	await expect(paint(request(id, { tPosition, kind: 'paint_cells',
		payloadJsonb: { cells: [{ ...grass, biome: 'unset' }] } }))).rejects.toMatchObject({ status: 409 });
	await open(id);
	expect(await history(id)).toEqual(before);
	expect(shown(null)).toEqual(frame);
	expect((await resize(request(id, { gridCellsX: 16 }))).status).toBe(200);
	expect((await save(id, tPosition + 1)).stateJsonb.cells).toEqual([grass]);
	await open(id);
	expect(shown(tPosition)).toEqual(frame);
	expect(shown(null).cells).toEqual([grass]);
});

it('preserves projectState before, at and after replacing a same-date checkpoint', async () => {
	const { id, region, owner } = await coast();
	const context = { allowedRegions: new Set([region.id]), allowedFactions: new Map([[owner.id, owner]]) };
	await paint(request(id, { tPosition: 2.25, kind: 'paint_cells',
		payloadJsonb: { cells: [{ ...grass, biome: 'unset' }, { ...grass, x: 2 }] } }));
	await paint(request(id, { ...stroke(2.25), payloadJsonb: fillStroke({ mode: 'erase', textureKey: undefined }) }));
	for (let i = 0; i < 17; i++) await paint(request(id, stroke(2.25)));
	await paint(request(id, stroke(3)));
	const frames = ({ a, e }: Awaited<ReturnType<typeof history>>) =>
		[null, -Number.MAX_VALUE].map((baseline) => {
			const rows = a.map((row) => row.tPosition == null && baseline != null ? { ...row, tPosition: baseline } : row);
			return [0, 1, 2.249, 2.25, 2.251, 3].map((t) => projectState(t, rows, e, context));
		});
	const initial = await history(id);
	expect(initial.a).toContainEqual(expect.objectContaining({ tPosition: 2.25, isSynthetic: true }));
	const before = frames(initial);
	const at = before[0][3];
	expect(at.strokes).toHaveLength(19);
	expect(at.regions[0].factionId).toBe(owner.id);
	expect(at.cells).toEqual([{ ...grass, biome: 'unset' }, { ...grass, x: 2 }]);
	const saved = await save(id, 2.25);
	expect(saved.stateJsonb).toMatchObject({ cells: at.cells, strokes: at.strokes,
		regions: [{ region_id: region.id, faction_id: owner.id, polygon }] });
	expect(frames(await history(id))).toEqual(before);
	await expect(save(id, 2.25)).rejects.toMatchObject({ status: 409 });
	expect(frames(await history(id))).toEqual(before);
});

it.each([true, false])('uses only the target history with a second window (coast first: %s)', async (first) => {
	const { id, owner } = await coast();
	const other = await newMap();
	await paint(request(other, { tPosition: 2.75, kind: 'paint_cells', payloadJsonb: { cells: [{ ...grass, x: 3 }] } }));
	await open(first ? id : other);
	await open(first ? other : id);
	const saved = await mapAnchorsStore.create(id, { tPosition: shown(null).tPosition });
	expect(saved.tPosition).toBe(first ? 2.75 : 2.25);
	expect(saved.stateJsonb).toMatchObject({ cells: [grass], strokes: [fillStroke()], regions: [{ faction_id: owner.id }] });
	const b = await mapAnchorsStore.create(other, { tPosition: shown(3).tPosition });
	expect(b.stateJsonb).toMatchObject({ cells: [{ ...grass, x: 3 }], strokes: [], regions: [] });
});

it('same map twice: blank events arrive before the new anchors', async () => {
	const id = await newMap();
	await paint(request(id, stroke(1)));
	await open(id);
	await open(id);
	await mapEventsStore.load(await newMap());
	expect(shown(1).strokes).toEqual([]);
	const saved = await mapAnchorsStore.create(id, { tPosition: shown(1).tPosition });
	expect(saved.stateJsonb.strokes).toEqual([fillStroke()]);
});

it.each([[true, null], [false, null], [true, 3], [false, 3]] as const)(
	'close B during paint, switch A to B: GET reply first %s, playhead %s', async (getFirst, t) => {
		const a = await newMap(), b = await newMap();
		await paint(request(b, stroke(2.75, 0.1)));
		await open(a);
		await open(b);
		const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (init?.method !== 'POST' || !url.endsWith('/events')) return dispatch(url, init);
			if (getFirst) {
				const result = await dispatch(url, init);
				entered.resolve();
				await release.promise;
				return result;
			}
			entered.resolve();
			await release.promise;
			return dispatch(url, init);
		});
		const post = mapEventsStore.create(b, stroke(2.25));
		await entered.promise;
		mapEventsStore.reset();
		const rows = await mapEventsStore.prefetch(b);
		if (getFirst) mapEventsStore.applyPrefetched(b, rows);
		release.resolve();
		const committed = await post;
		// Replay the old window’s append even on clients that now deduplicate replies.
		expect(rows.some((row) => row.id === committed.id)).toBe(getFirst);
		mapEventsStore.applyPrefetched(b, getFirst ? [...rows, committed] : rows);
		const frame = shown(t);
		expect(frame.strokes).toHaveLength(getFirst ? 3 : 1);
		const saved = await mapAnchorsStore.create(b, { tPosition: frame.tPosition });
		expect(saved.stateJsonb.strokes).toEqual([fillStroke(), fillStroke({ brushSize: 0.1 })]);
	}
);

it('stores paint on another map while a geometry response is stalled', async () => {
	const a = await newMap(), b = await newMap();
	const held = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url !== `/api/maps/${a}`) return dispatch(url, init);
		const response = await geometry(request(a));
		await held.promise;
		return response;
	});
	const loading = worldMapStore.loadMapRegions(a);
	try {
		const row = await mapEventsStore.create(b, stroke(1));
		expect((await history(b)).e.map((event) => event.id)).toEqual([row.id]);
	} finally {
		held.resolve();
		await loading;
	}
});

it('uses a second tab’s paint, undo, region edits and intervening snapshot', async () => {
	const { id, region, owner } = await coast();
	await open(id);
	await undo(request(id));
	await paint(request(id, stroke(2.5, 0.1)));
	await save(id, 2.5);
	const [place] = await ctx.db.insert(entities).values({ storyId: ctx.userId, type: 'Location', name: 'Port' }).returning();
	const shape = [[2, 2], [2, 8], [8, 8]];
	await edit(mkEvent(ctx, { params: { id, rid: region.id }, body: { polygon: shape, locationId: place.id } }));
	const extra = await (await draw(request(id, { polygon }))).json();
	const gone = await (await draw(request(id, { polygon }))).json();
	await remove(mkEvent(ctx, { params: { id, rid: gone.id } }));
	expect(shown(3).strokes).toHaveLength(1);
	const saved = await mapAnchorsStore.create(id, { tPosition: 3 });
	expect(saved.stateJsonb.strokes).toHaveLength(2);
	expect(saved.stateJsonb.regions).toMatchObject([
		{ region_id: region.id, polygon: shape, locationId: place.id, faction_id: null },
		{ region_id: extra.id, polygon }
	]);
	expect(saved.stateJsonb.regions?.some((r) => r.faction_id === owner.id)).toBe(false);
});

const grid = { tPosition: 0, kind: 'paint_cells' as const, payloadJsonb: { cells: [grass] } };

async function checkReload(id: string, picture = () => shown(null)) {
	const screen = picture(), rows = get(mapEventsStore);
	await open(id);
	expect(get(mapEventsStore)).toEqual(rows);
	expect(picture()).toEqual(screen);
}

it.each(['grid', 'ownership', 'dot'])('distinguishes new %s from Redo after a snapshot and two undos', async (kind) => {
	const id = await newMap();
	const region = await (await draw(request(id, { polygon }))).json();
	const owner = async (name: string) => (await (await faction(mkEvent(ctx, {
		body: { name: `${name}-${id}`, color: '#0000ff' }
	}))).json());
	const a = await owner('A'), b = await owner('B');
	const context = { allowedRegions: new Set([region.id]), allowedFactions: new Map([[a.id, a], [b.id, b]]) };
	const picture = () => projectState(0, get(mapAnchorsStore), get(mapEventsStore), context);
	const path = [{ x: 0.2, y: 0.2 }];
	const gesture = (second: boolean) => {
		if (kind === 'grid') return second ? { ...grid, payloadJsonb: { cells: [{ ...grass, biome: 'unset' }] } } : grid;
		if (kind === 'ownership') return { tPosition: 0, kind: 'transfer_region' as const,
			payloadJsonb: { region_id: region.id, new_faction_id: second ? b.id : a.id } };
		return { ...stroke(0), payloadJsonb: fillStroke(second ? { path, mode: 'erase', textureKey: undefined } : { path }) };
	};
	await open(id);
	const first = await mapEventsStore.create(id, gesture(false));
	const second = await mapEventsStore.create(id, gesture(true));
	await mapAnchorsStore.create(id, { tPosition: 0 });
	const saved = picture();
	if (kind === 'grid') expect(saved.cells).toEqual([{ ...grass, biome: 'unset' }]);
	if (kind === 'ownership') expect(saved.regions[0].factionId).toBe(b.id);
	if (kind === 'dot') expect(saved.strokes.map((s) => s.mode)).toEqual(['fill', 'erase']);
	expect((await mapEventsStore.undo(id))?.id).toBe(second.id);
	expect((await mapEventsStore.undo(id))?.id).toBe(first.id);
	const rows = () => ctx.db.select().from(mapEvents).where(eq(mapEvents.worldMapId, id)).orderBy(mapEvents.id);
	const before = await rows();
	await expect(mapEventsStore.create(id, gesture(false))).rejects.toThrow(/snapshot.*Timeline/i);
	expect(await rows()).toEqual(before);
	expect(get(mapEventsStore)).toEqual([]);
	expect(picture()).toEqual(saved);
	await checkReload(id, picture);
	for (const original of [first, second]) {
		const restored = await mapEventsStore.redo(id);
		expect(restored).toMatchObject({ kind: original.kind, payloadJsonb: original.payloadJsonb });
		expect(restored).not.toHaveProperty('redoOf');
	}
	expect(picture()).toEqual(saved);
	await checkReload(id, picture);
});

it.each(['bad-id', null, 42])('rejects malformed redoOf %s even without a snapshot', async (redoOf) => {
	const id = await newMap();
	await expect(paint(request(id, { ...grid, redoOf }))).rejects.toMatchObject({ status: 400 });
	expect((await history(id)).e).toEqual([]);
});

it('requires the exact undone id: unknown, live, other-map and other-story ids get the same refusal', async () => {
	const id = await newMap();
	await open(id);
	const live = await mapEventsStore.create(id, grid);
	const valid = await mapEventsStore.create(id, grid);
	await mapAnchorsStore.create(id, { tPosition: 0 });
	expect((await mapEventsStore.undo(id))?.id).toBe(valid.id);
	// Each other row also matches the payload and was undone after this snapshot.
	async function elsewhere(actor: TestCtx) {
		const map = await (await createMap(mkEvent(actor, { body: { name: 'Elsewhere' } }))).json();
		const params = { id: map.id };
		await paint(mkEvent(actor, { params, body: grid }));
		return (await (await undo(mkEvent(actor, { params }))).json())[0].id;
	}
	const otherMap = await elsewhere(ctx);
	const otherStory = await elsewhere({ db: ctx.db, userId: (await seedTestUser(ctx.db)).id });
	const rows = () => ctx.db.select().from(mapEvents).orderBy(mapEvents.id);
	const before = await rows();
	const attempt = (redoOf: string) => dispatch(`/api/maps/${id}/events`, {
		method: 'POST', body: JSON.stringify({ ...grid, redoOf })
	});
	const unknown = await attempt(crypto.randomUUID());
	expect(unknown.status).toBe(409);
	const reason = await unknown.json();
	expect(reason.message).toMatch(/snapshot.*Timeline/i);
	for (const redoOf of [live.id, otherMap, otherStory]) {
		const result = await attempt(redoOf);
		expect(result.status).toBe(409);
		expect(await result.json()).toEqual(reason);
	}
	expect(await rows()).toEqual(before);
	expect(await mapEventsStore.redo(id)).toMatchObject(grid);
	await checkReload(id);
});

it.each(['grid', 'ownership'])('replays %s saved in a snapshot and the later stroke twice', async (kind) => {
	const id = await newMap();
	const region = await (await draw(request(id, { polygon }))).json();
	const owner = await (await faction(mkEvent(ctx, { body: { name: id, color: '#0000ff' } }))).json();
	const [cause] = await ctx.db.insert(entities).values({ storyId: ctx.userId, type: 'Event', name: 'Treaty' }).returning();
	const edit = kind === 'grid' ? grid : {
		tPosition: 2.25, kind: 'transfer_region' as const, sourceEventId: cause.id,
		payloadJsonb: { region_id: region.id, new_faction_id: owner.id }
	};
	const context = { allowedRegions: new Set([region.id]), allowedFactions: new Map([[owner.id, owner]]) };
	const picture = () => projectState(3.5, get(mapAnchorsStore), get(mapEventsStore), context);
	await open(id);
	await mapEventsStore.create(id, edit);
	await mapAnchorsStore.create(id, { tPosition: edit.tPosition });
	await mapEventsStore.create(id, stroke(3.5));
	const original = picture();
	if (kind === 'grid') expect(original.cells).toEqual([grass]);
	else expect(original.regions[0].factionId).toBe(owner.id);
	expect(original.strokes).toEqual([fillStroke()]);
	for (let round = 0; round < 2; round++) {
		expect((await mapEventsStore.undo(id))?.kind).toBe('paint_stroke');
		const undone = await mapEventsStore.undo(id);
		expect(undone?.kind).toBe(edit.kind);
		const changed = kind === 'grid' ? { ...grid, payloadJsonb: { cells: [{ ...grass, x: 2 }] } }
			: { ...edit, sourceEventId: null };
		await expect(paint(request(id, { ...changed, redoOf: undone?.id }))).rejects.toMatchObject({ status: 409 });
		expect(await mapEventsStore.redo(id)).toMatchObject(edit);
		expect(await mapEventsStore.redo(id)).toMatchObject(stroke(3.5));
		expect(picture()).toEqual(original);
		await checkReload(id, picture);
	}
});

it('skips paint undone before a snapshot without blocking the next Redo', async () => {
	const id = await newMap();
	await open(id);
	await mapEventsStore.create(id, grid);
	await mapEventsStore.create(id, stroke(3.5));
	await mapEventsStore.undo(id);
	await mapEventsStore.undo(id);
	await mapAnchorsStore.create(id, { tPosition: 0 });
	await expect(paint(request(id, grid))).rejects.toMatchObject({ status: 409 });
	await expect(mapEventsStore.redo(id)).rejects.toThrow(/snapshot.*Timeline/i);
	expect(get(mapEventsStore.redoStack)).toMatchObject([stroke(3.5)]);
	expect(get(mapEventsStore)).toEqual([]);
	expect(await mapEventsStore.redo(id)).toMatchObject(stroke(3.5));
	expect(shown(null)).toMatchObject({ cells: [], strokes: [fillStroke()] });
	await checkReload(id);
});

it('replays every chunk of a grid stroke that was saved in a snapshot', async () => {
	const id = await newMap(), commandId = crypto.randomUUID();
	const chunks = [1, 2, 3].map((x) => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 3 } }));
	await open(id);
	await mapEventsStore.createCommand(id, chunks);
	await mapAnchorsStore.create(id, { tPosition: 0 });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		return url.endsWith('/undo') ? Response.json((await response.json()).reverse()) : response;
	});
	await mapEventsStore.undo(id);
	expect(get(mapEventsStore)).toEqual([]);
	await mapEventsStore.redo(id);
	const restored = (await history(id)).e;
	expect(restored.map(row => row.payloadJsonb)).toMatchObject(chunks.map(chunk => chunk.payloadJsonb));
	expect(restored[0].commandId).toBeTruthy();
	expect(restored[0].commandId).not.toBe(commandId);
	expect(new Set(restored.map(row => row.commandId)).size).toBe(1);
	expect(get(mapEventsStore.redoStack)).toHaveLength(0);
	expect(shown(null).cells).toEqual(chunks.flatMap((c) => c.payloadJsonb.cells));
	await checkReload(id);
});

it.each([401, 429])('keeps Redo after a temporary %s and retries the same event', async (status) => {
	const id = await newMap();
	await open(id);
	const original = await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	let attempts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
		attempts++;
		if (status === 401) {
			const unauthenticated = request(id, JSON.parse(String(init.body)));
			unauthenticated.locals.user = null;
			try { return await paint(unauthenticated); } catch (err) {
				if (!isHttpError(err, 401)) throw err;
				return Response.json(err.body, { status });
			}
		}
		return new Response(null, { status });
	});
	const reason = status === 401 ? /sign in/i : /too many/i;
	await expect.soft(mapEventsStore.redo(id)).rejects.toThrow(reason);
	expect(attempts).toBe(1);
	expect(get(mapEventsStore.redoStack).map((e) => e.id)).toEqual([original.id]);
	expect(get(mapEventsStore)).toEqual([]);
	vi.stubGlobal('fetch', dispatch);
	expect(await mapEventsStore.redo(id)).toMatchObject(stroke(1));
	expect(shown(null).strokes).toEqual([fillStroke()]);
	await checkReload(id);
});

it.each([403, 400, 404, 422] as const)('rolls back failed Redo (%s) and only keeps retryable entries', async (failure) => {
	const id = await newMap();
	await open(id);
	await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
		return Response.json({ message: 'Cannot use this brush.' }, { status: failure });
	});
	const final = failure !== 403;
	await expect(mapEventsStore.redo(id)).rejects.toThrow(/Cannot use this brush/);
	expect(get(mapEventsStore)).toEqual([]);
	vi.stubGlobal('fetch', dispatch);
	await checkReload(id);
	if (final) expect(await mapEventsStore.redo(id)).toBeNull();
	else {
		expect(await mapEventsStore.redo(id)).toMatchObject(stroke(1));
		expect(shown(null).strokes).toEqual([fillStroke()]);
		await checkReload(id);
	}
});

async function movement(id: string) {
	const [location, actor] = await ctx.db.insert(entities).values([
		{ storyId: ctx.userId, type: 'Location', name: 'Harbor' },
		{ storyId: ctx.userId, type: 'Character', name: 'Pilot' }
	]).returning();
	await ctx.db.update(worldMaps).set({ locationId: location.id }).where(eq(worldMaps.id, id));
	const [placement] = await ctx.db.insert(mapPlacements).values({
		id: crypto.randomUUID(), storyId: ctx.userId, mapId: id, locationId: location.id, placeableId: actor.id, x: 0, y: 0
	}).returning();
	return { tPosition: 0.5, kind: 'move_entity' as const,
		payloadJsonb: { placement_id: placement.id, position: { x: 0.2, y: 0.6 }, tween: 'linear' } };
}

it('a movement receipt survives unlinking; a new movement still needs the location', async () => {
	const id = await newMap(), move = { ...await movement(id), id: crypto.randomUUID() };
	const saved = await (await paint(request(id, move))).json();
	expect((await resize(request(id, { locationId: null }))).ok).toBe(true);
	await expect(paint(request(id, { ...move, id: crypto.randomUUID() }))).rejects.toMatchObject({ status: 400 });
	expect(await (await paint(request(id, move))).json()).toMatchObject({ ...move, createdAt: saved.createdAt });
	await expect(paint(request(id, { ...move, payloadJsonb: { ...move.payloadJsonb, tween: 'ease_in_out' } }))).rejects.toMatchObject({ status: 409 });
	expect((await history(id)).e).toMatchObject([move]);
});

for (const action of ['stroke', 'chunks', 'movement', 'Undo', 'Redo', 'snapshot']) {
	it.each(['reply lost', 'request lost', 'late original', 'both replies lost', 'timeout', 'HTML 502', 'JSON 503', 'JSON 500', 'HTML 409', 'wrong shape', 'other map', 'old server'])(`${action}: %s stores one press once`, async loss => {
		failedWrites.set([]);
		const id = await newMap();
		const move = action === 'movement' ? await movement(id) : null;
		await open(id);
		const a = await mapEventsStore.create(id, stroke(2));
		const b = action === 'Undo' || action === 'Redo' ? await mapEventsStore.create(id, stroke(1)) : null;
		if (action === 'Redo') await mapEventsStore.undo(id);
		const commandId = crypto.randomUUID();
		const parts = [1, 2, 3].map(x => ({ ...grid, commandId, payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 3 } }));
		const attempts: string[] = [];
		let late: (() => Promise<Response>) | undefined;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (init?.method !== 'POST') return dispatch(url, init);
			const body = String(init.body ?? 'null');
			if (action === 'chunks' && JSON.parse(body).payloadJsonb.cells[0].x !== 2) return dispatch(url, init);
			attempts.push(url + body);
			if (loss === 'old server' && attempts.length === 1) {
				// Before client IDs the server chose its own key and Undo ignored the body.
				const legacy = JSON.parse(body);
				delete legacy.id;
				return dispatch(url, { ...init, body: action === 'Undo' ? undefined : JSON.stringify(legacy) });
			}
			if (attempts.length === 1 && loss === 'timeout') return new Response(null, { status: 408 });
			if (attempts.length === 1 && loss === 'late original') late = () => dispatch(url, init);
			if (attempts.length === 1 && (loss === 'request lost' || late)) throw new TypeError('offline');
			const response = await dispatch(url, init);
			if (attempts.length === 1) {
				if (loss.startsWith('HTML')) return new Response('<html>Gateway error</html>', { status: Number(loss.slice(-3)) });
				if (loss.startsWith('JSON')) return Response.json({ message: 'Server error' }, { status: Number(loss.slice(-3)) });
				if (loss === 'other map') {
					const data = await response.json();
					const foreign = { ...(action === 'Undo' ? data[0] : data), worldMapId: crypto.randomUUID() };
					return Response.json(action === 'Undo' ? [...data, foreign] : foreign);
				}
				if (loss === 'wrong shape') return Response.json({ error: 'proxy' }, { status: 404 });
				throw new TypeError('reply lost');
			}
			if (attempts.length === 2 && loss === 'both replies lost') throw new TypeError('reply lost');
			return response;
		});
		const saving = action === 'Undo' ? mapEventsStore.undo(id) : action === 'Redo' ? mapEventsStore.redo(id)
			: action === 'snapshot' ? mapAnchorsStore.create(id, { tPosition: 2 })
			: action === 'chunks' ? mapEventsStore.createCommand(id, parts) : mapEventsStore.create(id, move ?? stroke(1));
		if (loss === 'both replies lost') {
			await vi.waitFor(() => expect(get(mapRetries).has(id)).toBe(true));
			const { retry } = get(mapRetries).get(id)!;
			try {
				expect(attempts).toHaveLength(2);
				expect(get(mapEventsStore)).toHaveLength(action === 'Undo' || action === 'snapshot' ? 1 : action === 'chunks' ? 3 : 2);
				await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
				expect.soft(get(failedWrites).map(failure => failure.message)).toEqual(["Couldn't confirm that this was saved. Try again on the map."]);
			} finally { retry(); }
		}
		await saving;
		vi.stubGlobal('fetch', dispatch);
		expect(attempts).toHaveLength(loss === 'old server' ? 1 : loss === 'both replies lost' ? 3 : 2);
		expect(new Set(attempts).size).toBe(1);
		if (late) expect((await late()).ok).toBe(true);
		await flushPendingWrites();
		const { e, a: anchors } = await history(id);
		expect(e.map(r => r.id)).toEqual(get(mapEventsStore).map(r => r.id));
		expect(e).toContainEqual(a);
		expect(e).toHaveLength(action === 'Undo' || action === 'snapshot' ? 1 : action === 'chunks' ? 4 : 2);
		if (action === 'snapshot') expect(get(mapAnchorsStore).map(row => row.id)).toEqual(anchors.map(row => row.id));
		expect(anchors.filter(row => row.tPosition === 2)).toHaveLength(action === 'snapshot' ? 1 : 0);
		expect(get(mapEventsStore.redoStack).map(r => r.id)).toEqual(action === 'Undo' ? [b!.id] : []);
		if (move) expect(e[0]).toMatchObject(move);
		if (action === 'chunks') {
			expect(e.filter(row => row.commandId === commandId)).toHaveLength(3);
			await mapEventsStore.undo(id);
			expect((await history(id)).e).toEqual([a]);
		}
	});
}

it('old server Undo accepts the rows actually removed and restores the prediction', async () => {
	const id = await newMap();
	await open(id);
	const visible = await mapEventsStore.create(id, stroke(1));
	const newer = await (await paint(request(id, stroke(2)))).json();
	let posts = 0;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (url.endsWith('/undo')) { posts++; return dispatch(url, { method: 'POST' }); }
		return dispatch(url, init);
	});
	expect((await mapEventsStore.undo(id))?.id).toBe(newer.id);
	expect(posts).toBe(1);
	expect(get(mapEventsStore)).toEqual([visible]);
	expect((await history(id)).e).toEqual([visible]);
	expect(get(mapEventsStore.redoStack).map(r => r.id)).toEqual([newer.id]);
});

it('deleting a paused map releases the waiting queue to receive its refusal', async () => {
	const id = await newMap();
	await open(id);
	let offline = true;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (offline) throw new TypeError('offline');
		return dispatch(url, init);
	});
	const saving = mapEventsStore.create(id, stroke(1)).catch(error => error);
	await vi.waitFor(() => expect(get(mapRetries).has(id)).toBe(true));
	offline = false;
	try {
		await worldMapStore.deleteMap(id);
		await vi.waitFor(() => expect(get(mapRetries).has(id)).toBe(false));
	} finally {
		get(mapRetries).get(id)?.retry();
		expect(await saving).toMatchObject({ status: 404 });
		failedWrites.set([]);
	}
});

it('names the last visible commit, not the latest date or a later paint in a second tab', async () => {
	const id = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(2));
	const b = await mapEventsStore.create(id, stroke(1));
	await paint(request(id, stroke(3)));
	const c = (await history(id)).e.at(-1)!;
	expect((await mapEventsStore.undo(id))?.id).toBe(b.id);
	expect((await history(id)).e).toEqual([a, c]);
	const again = await dispatch(`/api/maps/${id}/events/undo`, { method: 'POST', body: JSON.stringify({ eventId: b.id }) });
	expect(await again.json()).toMatchObject([{ id: b.id }]);
	expect((await history(id)).e).toEqual([a, c]);
	expect(await (await undo(request(id))).json()).toMatchObject([{ id: c.id }]);
});

it.each(['same picture', 'close', 'switch', 'newer history'])('three Undos use the history at their turn after a delayed stroke: %s', async change => {
	const id = await newMap(), other = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(3));
	const b = await mapEventsStore.create(id, stroke(2));
	const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	const targets: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (init?.method === 'POST' && url.endsWith('/events')) {
			sent.resolve();
			await release.promise;
		}
		if (url.endsWith('/undo')) targets.push(JSON.parse(String(init?.body)).eventId);
		return response;
	});
	const painting = mapEventsStore.create(id, stroke(1));
	await sent.promise;
	const commandId = crypto.randomUUID();
	const chunks = mapEventsStore.createCommand(id, [1, 2].map(x => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 2 } })));
	const undos = [mapEventsStore.undo(id), mapEventsStore.undo(id), mapEventsStore.undo(id)];
	try {
		await paint(request(id, stroke(0.25)));
		if (change === 'close') mapEventsStore.reset();
		else if (change !== 'same picture') await open(change === 'switch' ? other : id);
	} finally { release.resolve(); }
	const [c, , grouped] = await Promise.all([painting, chunks, ...undos]);
	expect(grouped?.commandId).toBe(commandId);
	// The second tab's stroke is unseen only while we keep the original picture.
	const same = change === 'same picture';
	expect(targets).toHaveLength(3);
	expect(targets.at(-1)).toBe(same ? b.id : c.id);
	await open(id);
	expect(get(mapEventsStore)).toMatchObject([same ? { tPosition: 0.25 } : { id: b.id }, { id: a.id }]);
});

it.each(['Undo', 'first Undo', 'new stroke', 'Undo then close'])('Redo waits for a slow %s to decide the branch', async action => {
	const id = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(1));
	const b = await mapEventsStore.create(id, stroke(2));
	if (action !== 'first Undo') {
		await mapEventsStore.create(id, stroke(3));
		await mapEventsStore.undo(id);
	}
	const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (init?.method === 'POST') { sent.resolve(); await release.promise; }
		return response;
	});
	const branch = action === 'new stroke';
	const slow = branch ? mapEventsStore.create(id, stroke(3.5)) : mapEventsStore.undo(id);
	await sent.promise;
	const redo = mapEventsStore.redo(id);
	if (action.endsWith('close')) mapEventsStore.reset();
	release.resolve();
	const [saved, restored] = await Promise.all([slow, redo]);
	if (branch) {
		expect(restored).toBeNull();
		expect((await history(id)).e).toEqual([a, b, saved]);
	} else {
		expect(restored).toMatchObject(stroke(2));
		expect((await history(id)).e).toEqual([a, restored]);
	}
});

it.each(['close', 'switch'])('Redo keeps its target across %s before the queue runs', async change => {
	const id = await newMap(), other = await newMap();
	await open(id);
	await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	const redo = mapEventsStore.redo(id);
	if (change === 'close') mapEventsStore.reset();
	else mapEventsStore.applyPrefetched(other, []);
	expect(await redo).toMatchObject(stroke(1));
	expect((await history(id)).e).toMatchObject([stroke(1)]);
	expect(get(mapEventsStore)).toEqual([]);
});

it('a window without the shared stores undoes and redoes only its map', async () => {
	const id = await newMap(), other = await newMap();
	await open(id);
	const first = await mapEventsStore.create(id, stroke(1));
	const second = await mapEventsStore.create(id, stroke(0.5));
	await open(other);
	const untouched = await mapEventsStore.create(other, stroke(3));
	const own = await mapEventsStore.create(other, stroke(2));
	await mapEventsStore.undo(other);
	expect((await mapEventsStore.undo(id))?.id).toBe(second.id);
	expect((await history(id)).e).toEqual([first]);
	expect(await mapEventsStore.redo(id)).toMatchObject(stroke(0.5));
	expect((await history(id)).e).toMatchObject([stroke(0.5), first]);
	expect(get(mapEventsStore)).toEqual([untouched]);
	expect(get(mapEventsStore.redoStack).map(e => e.id)).toEqual([own.id]);
	expect((await history(other)).e).toEqual([untouched]);
});

it('names the later paint even if both timestamps round to the same millisecond', async () => {
	const id = await newMap();
	const [b, a] = [crypto.randomUUID(), crypto.randomUUID()].sort();
	await ctx.db.insert(mapEvents).values([
		{ ...stroke(2), worldMapId: id, id: a, createdAt: sql`'2026-01-01 00:00:00.000001Z'` },
		{ ...stroke(1), worldMapId: id, id: b, createdAt: sql`'2026-01-01 00:00:00.000002Z'` }
	]);
	await open(id);
	expect((await mapEventsStore.undo(id))?.id).toBe(b);
	expect((await history(id)).e.map(r => r.id)).toEqual([a]);
});

it('rejects reuse of a checkpoint ID before invalidating the checkpoint', async () => {
	const id = await newMap();
	const [checkpoint] = await ctx.db.insert(mapAnchors).values({
		worldMapId: id, tPosition: 2, isSynthetic: true, stateJsonb: { regions: [] }
	}).returning();
	const before = await history(id);
	await expect(snapshot(request(id, { id: checkpoint.id, tPosition: 2 }))).rejects.toMatchObject({ status: 409 });
	expect(await history(id)).toEqual(before);
});

it.each(['already undone', 'refused'])('queued Undo cannot take the preceding stroke when the target was %s', async reason => {
	const id = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(1));
	let first = true;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && first) {
			first = false;
			if (reason === 'refused') return Response.json({ message: 'The map changed.' }, { status: 409 });
			await dispatch(url, init);
			await undo(request(id));
			throw new TypeError('reply lost');
		}
		return dispatch(url, init);
	});
	const [saved, popped, restored] = await Promise.allSettled([
		mapEventsStore.create(id, stroke(2)), mapEventsStore.undo(id), mapEventsStore.redo(id)
	]);
	expect(restored.status).toBe('rejected');
	expect(saved.status).toBe(reason === 'refused' ? 'rejected' : 'fulfilled');
	expect(popped.status).toBe('rejected');
	expect((await history(id)).e).toEqual([a]);
});

it('keeps a whole stroke undone if another tab undoes it while the last reply is lost', async () => {
	const id = await newMap(), commandId = crypto.randomUUID();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(1));
	let posted = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (init?.method === 'POST' && ++posted === 2) {
			await undo(request(id));
			throw new TypeError('reply lost');
		}
		return response;
	});
	await mapEventsStore.createCommand(id, [1, 2].map(x => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 2 } })));
	expect(posted).toBe(3);
	expect((await history(id)).e).toEqual([a]);
	expect(get(mapEventsStore)).toEqual([a]);
});

it('keeps queued Undo behind an unconfirmed stroke and retries just its own map', async () => {
	const id = await newMap(), other = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(3));
	const b = await mapEventsStore.create(id, stroke(2));
	let failed = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && url === `/api/maps/${id}/events` && failed++ < 2) throw new TypeError('offline');
		return dispatch(url, init);
	});
	const c = mapEventsStore.create(id, stroke(1));
	const first = mapEventsStore.undo(id), second = mapEventsStore.undo(id);
	await vi.waitFor(() => expect(get(mapRetries).has(id)).toBe(true));
	try {
		await mapEventsStore.create(other, stroke(1));
		expect((await history(id)).e).toEqual([b, a]);
	} finally { get(mapRetries).get(id)!.retry(); }
	expect((await first)?.id).toBe((await c).id);
	expect((await second)?.id).toBe(b.id);
	expect((await history(id)).e).toEqual([a]);
});

it.each(['events', 'anchors'])('client IDs for %s reject changed content or a different map or story identically', async part => {
	const id = await newMap(), other = await newMap(), key = crypto.randomUUID();
	const stranger = { db: ctx.db, userId: (await seedTestUser(ctx.db)).id };
	const elsewhere = await (await createMap(mkEvent(stranger, { body: { name: 'Elsewhere' } }))).json();
	const send = (map: string, t: number, actor = ctx, extra = {}) => (part === 'anchors' ? snapshot : paint)(mkEvent(actor, {
		params: { id: map }, body: { id: key, ...(part === 'anchors' ? { tPosition: t } : stroke(t)), ...extra }
	}));
	const saved = await (await send(id, 1)).json();
	expect(saved.id).toBe(key);
	expect(await (await send(id, 1)).json()).toMatchObject({ id: key, createdAt: saved.createdAt });
	const refusal = { status: 409, body: { message: 'This change conflicts with an existing change.' } };
	await expect(send(id, 2)).rejects.toMatchObject(refusal);
	await expect(send(id, 1, ctx, part === 'events' ? { payloadJsonb: fillStroke({ brushSize: 0.2 }) } : { stateJsonb: { regions: [], cells: [grass] } })).rejects.toMatchObject(refusal);
	await expect(send(other, 1)).rejects.toMatchObject(refusal);
	await expect(send(elsewhere.id, 1, stranger)).rejects.toMatchObject(refusal);
});

it('repeated Undo returns the original group; delayed paint never revives it or appends a new sibling', async () => {
	const id = await newMap(), commandId = crypto.randomUUID();
	const chunk = () => ({ ...grid, commandId, id: crypto.randomUUID() });
	const one = chunk(), two = chunk();
	await paint(request(id, one));
	await paint(request(id, two));
	const pop = async () => (await dispatch(`/api/maps/${id}/events/undo`, { method: 'POST', body: JSON.stringify({ eventId: one.id }) })).json();
	const rows = await pop();
	expect(rows).toMatchObject([{ id: two.id }, { id: one.id }]);
	expect(await pop()).toEqual(rows);
	expect(await (await paint(request(id, two))).json()).toMatchObject({ id: two.id, undoneAt: expect.any(String) });
	await expect(paint(request(id, chunk()))).rejects.toMatchObject({ status: 409 });
	expect((await history(id)).e).toEqual([]);
});

it('a leave barrier sees all queued writes, not the gap between two requests', async () => {
	failedWrites.set([]);
	const id = await newMap();
	await open(id);
	const completed: string[] = [];
	const a = mapEventsStore.create(id, stroke(1)).then(() => completed.push('stroke'));
	const b = mapEventsStore.undo(id).then(() => completed.push('undo'));
	const leaving = flushPendingWrites().then(() => completed.push('leave'));
	await Promise.all([a, b, leaving]);
	expect(completed).toEqual(['stroke', 'undo', 'leave']);
});

it('repeated 5xx leaves Undo queued and offers recovery or Account acknowledgement', async () => {
	failedWrites.set([]);
	const id = await newMap();
	await open(id);
	const prior = await mapEventsStore.create(id, stroke(1));
	const attempts: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (init?.method !== 'POST' || !url.endsWith('/events')) return response;
		attempts.push(String(init.body));
		if (attempts.length < 4) return new Response('Unavailable', { status: 503 });
		return response;
	});
	const painting = mapEventsStore.create(id, stroke(2)), undoing = mapEventsStore.undo(id);
	const done = Promise.allSettled([painting, undoing]);
	for (const n of [2, 3]) {
		await vi.waitFor(() => expect(get(mapRetries).has(id) && attempts.length).toBe(n));
		try {
			expect((await history(id)).e.map(r => r.id)).toEqual(get(mapEventsStore).map(r => r.id));
			await expect(flushPendingWrites()).rejects.toThrow(/Account/);
			if (n === 3) {
				failedWrites.set([]); // Account: Acknowledge failed changes
				await flushPendingWrites();
			}
		} finally { get(mapRetries).get(id)!.retry(); }
	}
	await done;
	expect((await undoing)?.id).toBe((await painting).id);
	expect(new Set(attempts).size).toBe(1);
	expect((await history(id)).e).toEqual([prior]);
});

it('keeps the same Redo ID if a lost success is followed by a temporary server refusal', async () => {
	failedWrites.set([]);
	const id = await newMap();
	await open(id);
	await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	const posts: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
		posts.push(String(init.body));
		if (posts.length === 2) return new Response(null, { status: 429 });
		const response = await dispatch(url, init);
		if (posts.length === 1) return new Response('{', { status: 201 });
		return response;
	});
	await expect(mapEventsStore.redo(id)).rejects.toThrow(/too many/i);
	await mapEventsStore.redo(id);
	expect(posts).toEqual([posts[0], posts[0], posts[0]]);
	expect((await history(id)).e).toHaveLength(1);
	await flushPendingWrites();
});

it('unknown Undo reads history and never pops the next command', async () => {
	const id = await newMap();
	await open(id);
	const a = await mapEventsStore.create(id, stroke(1));
	const stale = await mapEventsStore.prefetch(id);
	stale[0].id = crypto.randomUUID();
	mapEventsStore.applyPrefetched(id, stale);
	await expect(mapEventsStore.undo(id)).rejects.toMatchObject({ status: 404 });
	expect(get(mapEventsStore)).toEqual([a]);
	expect((await history(id)).e).toEqual([a]);
});

it('includes late paint B missing from the client after C is undone and redone', async () => {
	const id = await newMap();
	await paint(request(id, stroke(1, 0.1)));
	await open(id); // The timeout recovery GET ran before B reached the server.
	await paint(request(id, stroke(1, 0.2)));
	await mapEventsStore.create(id, stroke(1, 0.3));
	expect(await mapEventsStore.undo(id)).not.toBeNull();
	expect(await mapEventsStore.redo(id)).not.toBeNull();
	expect(shown(null).strokes.map((s) => s.brushSize)).toEqual([0.1, 0.3]);
	const saved = await mapAnchorsStore.create(id, { tPosition: shown(null).tPosition });
	expect(saved.stateJsonb.strokes?.map((s) => s.brushSize)).toEqual([0.1, 0.2, 0.3]);
	expect((await history(id)).a).toContainEqual(saved);
});

it('one window: paint, undo, redo and snapshot repeatedly, including consecutive snapshots', async () => {
	const id = await newMap();
	await open(id);
	for (const t of [1, 2, 3]) {
		await mapEventsStore.create(id, stroke(t));
		await mapEventsStore.undo(id);
		expect(shown(t).strokes).toHaveLength(t - 1);
		await mapEventsStore.redo(id);
		const before = [shown(t - 0.1), shown(t), shown(t + 0.1)];
		expect(before[1].strokes).toHaveLength(t);
		const saved = await mapAnchorsStore.create(id, { tPosition: t });
		expect(get(mapAnchorsStore)).toContainEqual(saved);
		await mapAnchorsStore.create(id, { tPosition: t + 0.1 });
		await open(id);
		expect([shown(t - 0.1), shown(t), shown(t + 0.1)]).toEqual(before);
	}
});

it('works without a baseline and still validates an explicitly supplied state', async () => {
	const id = await newMap();
	await ctx.db.delete(mapAnchors).where(eq(mapAnchors.worldMapId, id));
	await paint(request(id, stroke(0)));
	await expect(snapshot(request(id, { tPosition: 0, stateJsonb: null }))).rejects.toMatchObject({ status: 400 });
	expect((await save(id, 0)).stateJsonb).toMatchObject({ regions: [], strokes: [fillStroke()] });
});

it('returns 404 for another story’s map and leaves its rows untouched', async () => {
	const id = await newMap();
	const before = await history(id);
	const [other] = await ctx.db.insert(stories).values({ userId: ctx.userId, name: 'Other' }).returning();
	const event = request(id, { tPosition: 1 });
	event.url.searchParams.set('story', other.id);
	await expect(snapshot(event)).rejects.toMatchObject({ status: 404 });
	expect(await history(id)).toEqual(before);
});

it.each([false, true])('requires the exact undone id before story start (inherited snapshot: %s)', async (covered) => {
	const id = await freshMap(), other = await newMap();
	const act = await (await createEntity(mkEvent(ctx, { body: { type: 'Act', name: 'First', position: 0 } }))).json();
	await paint(request(other, stroke(0.5)));
	await open(id);
	const live = await mapEventsStore.create(id, stroke(0.5));
	const original = await mapEventsStore.create(id, stroke(0.5));
	if (covered) await mapAnchorsStore.create(id, { tPosition: 0.5 });
	expect((await deleteAct(request(act.id))).status).toBe(204);
	await open(id);
	const edit = stroke(-0.5);
	const [foreign] = await (await undo(request(other))).json();
	expect(foreign).toMatchObject(edit);
	expect(await mapEventsStore.undo(id)).toMatchObject({ ...edit, id: original.id });
	const rows = () => ctx.db.select().from(mapEvents).orderBy(mapEvents.id);
	const before = await rows(), screen = shown(0);
	expect(screen.strokes).toHaveLength(covered ? 2 : 1);
	// Both wrong IDs have identical content at exactly the right time.
	for (const redoOf of [live.id, foreign.id]) {
		await expect.soft(paint(request(id, { ...edit, redoOf }))).rejects.toMatchObject({ status: covered ? 409 : 400 });
	}
	await expect.soft(mapEventsStore.create(id, edit)).rejects.toThrow(covered ? /snapshot.*Timeline/i : /before the story starts/);
	expect(await rows()).toEqual(before);
	expect(get(mapEventsStore)).toMatchObject([{ ...edit, id: live.id }]);
	expect(shown(0)).toEqual(screen);
	await checkReload(id);
	expect(await mapEventsStore.redo(id)).toMatchObject(edit);
	expect(get(mapEventsStore)).toHaveLength(2);
	expect(shown(0).strokes).toHaveLength(2);
	await checkReload(id);
});

it('replays only edits captured in an inherited snapshot and rejects a stale redo after the next cut', async () => {
	const id = await freshMap();
	const { act0, act1 } = await seedActs(ctx.db, ctx.userId);
	const [cause] = await ctx.db.insert(entities).values({ storyId: ctx.userId, type: 'Event', name: 'Rain' }).returning();
	async function cut(act: string) {
		expect((await deleteAct(request(act))).status).toBe(204);
		await mapAnchorsStore.load(id);
		await mapEventsStore.load(id);
	}
	await open(id);
	await mapEventsStore.create(id, { ...stroke(0.25), sourceEventId: cause.id });
	await mapEventsStore.create(id, { ...grid, tPosition: 0.5 });
	await mapEventsStore.create(id, stroke(0.5, 0.1));
	const excluded = await mapEventsStore.undo(id);
	await mapAnchorsStore.create(id, { tPosition: 0.5 });
	await cut(act0);
	expect(get(mapEventsStore.redoStack)).toEqual([]);
	expect(get(mapAnchorsStore).at(-1)?.tPosition).toBe(-0.5);
	await expect(paint(request(id, { ...stroke(-0.5, 0.1), redoOf: excluded?.id }))).rejects.toMatchObject({ status: 409 });
	expect(await mapEventsStore.undo(id)).toMatchObject({ ...grid, tPosition: -0.5 });
	expect(await mapEventsStore.redo(id)).toMatchObject({ ...grid, tPosition: -0.5 });
	expect(shown(0)).toMatchObject({ cells: [grass], strokes: [fillStroke()] });
	await checkReload(id);

	const stale = await mapEventsStore.undo(id);
	const earlier = await mapEventsStore.undo(id);
	expect(earlier).toMatchObject({ ...stroke(-0.75), sourceEventId: cause.id });
	// No snapshot at this date: the replay must still match the original cause.
	await expect(paint(request(id, { ...stroke(-0.75), redoOf: earlier?.id }))).rejects.toMatchObject({ status: 400 });
	expect(await mapEventsStore.redo(id)).toMatchObject({ ...stroke(-0.75), sourceEventId: cause.id });
	expect(get(mapEventsStore.redoStack)).toMatchObject([{ id: stale?.id, tPosition: -0.5 }]);
	await cut(act1);
	expect(await mapEventsStore.redo(id)).toBeNull();
	await expect(paint(request(id, { ...grid, tPosition: -0.5, redoOf: stale?.id }))).rejects.toMatchObject({ status: 400 });
	expect(get(mapEventsStore)).toMatchObject([stroke(-1.75)]);
	expect(shown(0)).toMatchObject({ cells: [grass], strokes: [fillStroke()] });
	await checkReload(id);
});

async function freshMap() {
	ctx = { db: ctx.db, userId: (await seedTestUser(ctx.db)).id };
	return newMap();
}

it.each([0, 2])('accepts the ending at %i but refuses later paint, Redo and snapshots with a current order', async end => {
	const id = await freshMap();
	if (end) {
		const { act0 } = await seedActs(ctx.db, ctx.userId);
		expect((await deleteAct(request(act0))).status).toBe(204);
	}
	const { actOrder } = await (await events(request(id))).json();
	const late = end + 0.697;
	// Older clients can still save beyond the ending. Even a real Undo of that edit cannot authorize its date.
	const old = await (await paint(request(id, stroke(late)))).json();
	await open(id);
	expect((await mapEventsStore.undo(id))?.id).toBe(old.id);
	const before = await history(id);
	const refused = { status: 409, body: { message: 'This moment is after the end of the story. Choose a moment on the Timeline and try again.' } };
	await expect(paint(request(id, { ...stroke(late), actOrder }))).rejects.toMatchObject(refused);
	await expect(paint(request(id, { ...stroke(late), actOrder, redoOf: old.id }))).rejects.toMatchObject(refused);
	await expect(snapshot(request(id, { tPosition: late, actOrder }))).rejects.toMatchObject(refused);
	expect(await history(id)).toEqual(before);
	await mapEventsStore.create(id, stroke(end));
	const saved = await mapAnchorsStore.create(id, { tPosition: end });
	await expect(editSnapshot(mkEvent(ctx, { params: { id, anchorId: saved.id }, body: { actOrder, tPosition: late } }))).rejects.toMatchObject(refused);
	await checkReload(id);
	expect(shown(end).strokes).toHaveLength(1);
});

it.each(['first', 'insert', 'append', 'move', 'delete'])('refuses dated writes from before an act change: %s', async (action) => {
	const id = await freshMap();
	const acts = action === 'first' ? null : await seedActs(ctx.db, ctx.userId);
	const anchor = await save(id, 0.5);
	const { actOrder } = await (await events(request(id))).json();
	expect(actOrder).toBeTypeOf('string');
	expect((await (await anchors(request(id))).json()).actOrder).toBe(actOrder);
	const change = action === 'delete' ? deleteAct(request(acts!.act0))
		: action === 'move' ? moveAct(request(acts!.act1, { position: 0 }))
		: createEntity(mkEvent(ctx, { body: { type: 'Act', name: action, position: action === 'append' ? 3 : 0 } }));
	expect((await change).ok).toBe(true);
	const before = await history(id);
	const stale = { tPosition: 1.25, actOrder };
	const refused = { status: 409, body: { message: expect.stringMatching(/acts changed.*reload/i) } };
	await expect(paint(request(id, { ...stroke(1.25), actOrder }))).rejects.toMatchObject(refused);
	await expect(snapshot(request(id, stale))).rejects.toMatchObject(refused);
	await expect(editSnapshot(mkEvent(ctx, { params: { id, anchorId: anchor.id }, body: stale }))).rejects.toMatchObject(refused);
	expect(await history(id)).toEqual(before);
	// An older tab does not send the order.
	expect((await paint(request(id, stroke(1.25)))).status).toBe(201);
});

it('round trips the server order through cycle prefetch even with tied position and creation time', async () => {
	const id = await freshMap();
	await ctx.db.insert(entities).values(['A', 'B', 'C'].map(name => ({ name, position: 1, type: 'Act' as const, storyId: ctx.userId })));
	const staged = await mapEventsStore.prefetch(id);
	mapEventsStore.applyPrefetched(id, staged);
	await mapEventsStore.create(id, stroke(1.25));
	await mapEventsStore.undo(id);
	await mapEventsStore.redo(id);
	expect((await history(id)).e).toMatchObject([stroke(1.25)]);
	await createEntity(mkEvent(ctx, { body: { type: 'Act', name: 'First', position: 0 } }));
	await expect(mapEventsStore.create(id, stroke(1.25))).rejects.toThrow(/acts changed/i);
	mapEventsStore.applyPrefetched(id, await mapEventsStore.prefetch(id));
	await mapEventsStore.create(id, stroke(1.25));
	expect((await history(id)).e).toHaveLength(2);
});

it.each(['slow DELETE', 'slow Redo POST', 'snapshot', 'second tab'])('does not write the old date: %s', async (action) => {
	const id = await freshMap();
	const { act0 } = await seedActs(ctx.db, ctx.userId);
	await open(id);
	await mapEventsStore.create(id, stroke(0.1));
	await mapEventsStore.create(id, stroke(1.25));
	await mapEventsStore.undo(id);
	const cut = () => deleteAct(request(act0));
	const statuses: number[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
		if (action === 'slow Redo POST') expect((await cut()).status).toBe(204);
		const response = await dispatch(url, init);
		statuses.push(response.status);
		return response;
	});
	if (action !== 'slow Redo POST') expect((await cut()).status).toBe(204);
	const write = action === 'snapshot' ? mapAnchorsStore.create(id, { tPosition: 1.25 })
		: action === 'second tab' ? mapEventsStore.create(id, stroke(1.25)) : mapEventsStore.redo(id);
	await expect(write).rejects.toThrow(/acts changed.*reload/i);
	expect(statuses).toEqual([409]);
	await open(id);
	expect((await history(id)).e).toMatchObject([stroke(-0.9)]);
	expect(shown(0).strokes).toHaveLength(1);
	expect((await history(id)).a.every(a => a.tPosition < 0)).toBe(true);
});

it('a delayed Undo receipt cannot restore an old date after a new act order has loaded', async () => {
	const id = await freshMap();
	const { act0 } = await seedActs(ctx.db, ctx.userId);
	await open(id);
	await mapEventsStore.create(id, stroke(1.25));
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (url.endsWith('/undo')) {
			await deleteAct(request(act0));
			await open(id);
		}
		return response;
	});
	await mapEventsStore.undo(id);
	await expect(mapEventsStore.redo(id)).rejects.toMatchObject({ status: 409 });
	expect((await history(id)).e).toEqual([]);
});

it.each([false, true])('an act cut between attempts refuses only a new write (first committed: %s)', async committed => {
	const id = await freshMap();
	const { act0 } = await seedActs(ctx.db, ctx.userId);
	await open(id);
	const calls: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST') {
			calls.push(String(init.body));
			if (calls.length === 1) {
				if (committed) await dispatch(url, init);
				await deleteAct(request(act0));
				throw new TypeError('lost reply');
			}
		}
		return dispatch(url, init);
	});
	const result = mapEventsStore.create(id, stroke(1.25));
	if (committed) await expect(result).resolves.toMatchObject({ tPosition: 0.25, actsChanged: true });
	else await expect(result).rejects.toThrow(/acts changed/i);
	expect(calls).toEqual([calls[0], calls[0]]);
	await open(id);
	expect(get(mapEventsStore).map(e => e.tPosition)).toEqual(committed ? [0.25] : []);
});

it('recognizes a supplied snapshot before trimming eraser marks for a smaller grid', async () => {
	const id = await newMap();
	const change = { id: crypto.randomUUID(), tPosition: 1,
		stateJsonb: { regions: [], cells: [{ x: 24, y: 0, biome: 'unset' }] } };
	const saved = await (await snapshot(request(id, change))).json();
	expect(saved.stateJsonb.cells).toEqual(change.stateJsonb.cells);
	expect((await resize(request(id, { gridCellsX: 16 }))).ok).toBe(true);
	expect(await (await snapshot(request(id, change))).json()).toEqual(saved);
});

it('a retimed snapshot returns the stored row without taking another picture', async () => {
	const id = await freshMap();
	const { act0 } = await seedActs(ctx.db, ctx.userId);
	await open(id);
	const change = { id: crypto.randomUUID(), tPosition: 1.25, actOrder: mapEventsStore.actOrder };
	const saved = await (await snapshot(request(id, change))).json();
	await deleteAct(request(act0));
	expect(await (await snapshot(request(id, change))).json()).toMatchObject({ id: change.id, tPosition: 0.25, createdAt: saved.createdAt, actsChanged: true });
	await expect(snapshot(request(id, { ...change, id: crypto.randomUUID() }))).rejects.toMatchObject({ status: 409 });
	expect((await history(id)).a.filter(a => a.tPosition >= 0)).toHaveLength(1);
});

it('keeps only the first chunk in B when A is cut during a 300-cell stroke; Undo removes it', async () => {
	const id = await freshMap();
	const { act0 } = await seedActs(ctx.db, ctx.userId);
	await open(id);
	const commandId = crypto.randomUUID();
	const cells = Array.from({ length: 300 }, (_, i) => ({ ...grass, x: i % 20, y: Math.floor(i / 20) }));
	const chunks = [cells.slice(0, 256), cells.slice(256)].map((cells, i) => ({
		tPosition: 1.25, commandId, kind: 'paint_cells' as const, payloadJsonb: { cells, command_complete: i === 1 }
	}));
	const statuses: number[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await dispatch(url, init);
		if (init?.method === 'POST' && url.endsWith('/events')) {
			statuses.push(response.status);
			if (statuses.length === 1) expect((await deleteAct(request(act0))).status).toBe(204);
		}
		return response;
	});
	await expect(mapEventsStore.createCommand(id, chunks)).rejects.toThrow(/part of the stroke.*Undo/i);
	expect(statuses).toEqual([201, 409]);
	const [anchors, events] = await Promise.all([mapAnchorsStore.prefetch(id), mapEventsStore.prefetch(id)]);
	expect(anchors.actOrder).toBe(events.actOrder);
	mapAnchorsStore.applyPrefetched(id, anchors);
	mapEventsStore.applyPrefetched(id, events);
	expect(shown(0.25).cells).toHaveLength(256);
	await checkReload(id, () => shown(0.25));
	expect(shown(1.25).cells).toHaveLength(256);
	expect((await history(id)).e).toMatchObject([{ commandId, tPosition: 0.25 }]);
	await mapEventsStore.undo(id);
	expect(shown(1.25).cells).toEqual([]);
	await checkReload(id);
});

it.each(['Grass', 'unset'])('Redo replays the entire %s brush and survives a missing middle receipt', async biome => {
	const id = await newMap(), commandId = crypto.randomUUID();
	await open(id);
	const chunks = [1, 2, 3].map(x => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, biome, x }], command_complete: x === 3 } }));
	await mapEventsStore.createCommand(id, chunks);
	await mapEventsStore.undo(id);
	const sent: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST' || !url.endsWith('/events')) return dispatch(url, init);
		sent.push(String(init.body));
		const response = await dispatch(url, init);
		if (sent.length === 2) throw new TypeError('reply lost');
		return response;
	});
	await mapEventsStore.redo(id);
	expect(sent).toHaveLength(4);
	expect(sent[1]).toBe(sent[2]);
	expect((await history(id)).e.map(row => row.payloadJsonb)).toMatchObject(chunks.map(c => c.payloadJsonb));
	await checkReload(id);
	await mapEventsStore.undo(id);
	expect((await history(id)).e).toHaveLength(0);
});

it('a region receipt never fans out twice or resets ownership in a newer snapshot', async () => {
	const id = await newMap(), draftId = crypto.randomUUID();
	const input = { draftId, outline: polygon };
	const region = await (await draw(request(id, input))).json();
	expect(region).toMatchObject({ id: draftId, mapId: id, polygon });
	const owner = await (await faction(mkEvent(ctx, { body: { name: `New-${id}`, color: '#0000ff' } }))).json();
	await paint(request(id, { tPosition: 0, kind: 'transfer_region', payloadJsonb: { region_id: draftId, new_faction_id: owner.id } }));
	await save(id, 1);
	const before = await history(id);
	expect(before.a.at(-1)?.stateJsonb).toMatchObject({ regions: [{ region_id: draftId, faction_id: owner.id }] });
	expect(await (await draw(request(id, input))).json()).toEqual(region);
	await expect(draw(request(id, { ...input, outline: [[2, 2], [2, 8], [8, 8]] }))).rejects.toMatchObject({ status: 409 });
	expect(await history(id)).toEqual(before);
});

it('Undo of a rate-limited partial Redo does not strand the remaining chunks', async () => {
	const id = await newMap(), commandId = crypto.randomUUID();
	await open(id);
	const chunks = [1, 2, 3].map(x => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 3 } }));
	await mapEventsStore.createCommand(id, chunks);
	await mapEventsStore.undo(id);
	let posts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && url.endsWith('/events') && ++posts === 2) return new Response(null, { status: 429 });
		return dispatch(url, init);
	});
	await expect(mapEventsStore.redo(id)).rejects.toThrow(/Only part.*Retry Redo/i);
	expect((await history(id)).e).toHaveLength(1);
	await mapEventsStore.undo(id);
	await mapEventsStore.redo(id);
	const restored = (await history(id)).e;
	expect(restored.map(r => r.payloadJsonb)).toMatchObject(chunks.map(c => c.payloadJsonb));
	expect(new Set(restored.map(r => r.commandId)).size).toBe(1);
	await mapEventsStore.undo(id);
	expect((await history(id)).e).toHaveLength(0);
});

it('keeps a temporarily refused chunk ahead of a second stroke and cancels the queued press', async () => {
	const id = await newMap();
	await open(id);
	for (const y of [1, 2]) {
		const commandId = crypto.randomUUID();
		await mapEventsStore.createCommand(id, [1, 2, 3].map(x => ({ ...grid, commandId,
			payloadJsonb: { cells: [{ ...grass, x, y }], command_complete: x === 3 } })));
	}
	await mapEventsStore.undo(id);
	await mapEventsStore.undo(id);
	let posts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && url.endsWith('/events') && ++posts === 2) {
			return Response.json({ message: 'Not yet' }, { status: 422 });
		}
		return dispatch(url, init);
	});
	const [first, queued] = await Promise.allSettled([mapEventsStore.redo(id), mapEventsStore.redo(id)]);
	expect(first.status).toBe('rejected');
	expect(queued.status).toBe('rejected');
	expect(posts).toBe(2);
	expect(get(mapEventsStore.redoStack)).toHaveLength(5);
	await mapEventsStore.redo(id);
	expect(shown(null).cells.map(c => c.y)).toEqual([1, 1, 1]);
	await mapEventsStore.redo(id);
	expect((await history(id)).e).toHaveLength(6);
});

it.each(['lost then refused', 'two stops', 'undone elsewhere'])('reconciles a partial replay: %s', async reason => {
	const id = await newMap(), commandId = crypto.randomUUID();
	await open(id);
	const chunks = [1, 2, 3].map(x => ({ ...grid, commandId,
		payloadJsonb: { cells: [{ ...grass, x }], command_complete: x === 3 } }));
	await mapEventsStore.createCommand(id, chunks);
	await mapEventsStore.undo(id);
	let posts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST' || !url.endsWith('/events')) return dispatch(url, init);
		posts++;
		if (reason === 'two stops' && (posts === 2 || posts === 4)) return new Response(null, { status: 429 });
		if (reason === 'lost then refused' && posts === 3) return new Response(null, { status: 429 });
		const response = await dispatch(url, init);
		if (reason !== 'two stops' && posts === 2) {
			if (reason === 'undone elsewhere') await undo(request(id));
			throw new TypeError('reply lost');
		}
		return response;
	});
	if (reason === 'undone elsewhere') {
		await expect(mapEventsStore.redo(id)).rejects.toThrow(/undone/i);
		expect(posts).toBe(3);
		expect((await history(id)).e).toEqual([]);
		return;
	}
	await expect(mapEventsStore.redo(id)).rejects.toThrow(/Retry Redo/);
	if (reason === 'two stops') await expect(mapEventsStore.redo(id)).rejects.toThrow(/Retry Redo/);
	await Promise.all([mapEventsStore.undo(id), mapEventsStore.redo(id)]);
	expect((await history(id)).e.map(r => r.payloadJsonb)).toMatchObject(chunks.map(c => c.payloadJsonb));
	await mapEventsStore.undo(id);
	expect((await history(id)).e).toHaveLength(0);
});
