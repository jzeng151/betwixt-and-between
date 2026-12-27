import { isHttpError } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { get } from 'svelte/store';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mapAnchorsStore, type MapAnchor } from '$lib/features/map/map-anchors-store.js';
import { mapEventsStore, type MapEvent } from '$lib/features/map/map-events-store.js';
import { worldMapStore } from '$lib/features/map/store.js';
import { projectState } from '$lib/features/map/projection.js';
import { entities, mapAnchors, mapEvents, stories } from '$lib/server/db/schema.js';
import { POST as createEntity } from '../../src/routes/api/entities/+server.js';
import { POST as faction } from '../../src/routes/api/factions/+server.js';
import { POST as createMap } from '../../src/routes/api/maps/+server.js';
import { GET as geometry, PATCH as resize } from '../../src/routes/api/maps/[id]/+server.js';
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
	if (part === 'anchors') return post ? snapshot(event) : anchors(event);
	if (action === 'undo') return undo(event);
	return post ? paint(event) : events(event);
}
const pending: Promise<Response>[] = [];
beforeEach(() => { vi.stubGlobal('fetch', dispatch); });
afterEach(async () => {
	// A successful write starts an anchor reload without awaiting it. Finish
	// the queue and any resulting reads before resetting stores or closing PGlite.
	await mapEventsStore.enqueue(async () => {});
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
	await mapEventsStore.undo(id);
	expect(get(mapEventsStore)).toEqual([]);
	for (const chunk of chunks) expect((await mapEventsStore.redo(id))?.payloadJsonb).toMatchObject(chunk.payloadJsonb);
	expect(shown(null).cells).toEqual(chunks.flatMap((c) => c.payloadJsonb.cells));
	await checkReload(id);
});

it.each([401, 408, 429])('keeps Redo after a temporary %s and retries the same event', async (status) => {
	const id = await newMap();
	await open(id);
	const original = await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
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
	const reason = status === 401 ? /sign in/i : status === 408 ? /timed out/i : /too many/i;
	await expect.soft(mapEventsStore.redo(id)).rejects.toThrow(reason);
	expect(get(mapEventsStore.redoStack).map((e) => e.id)).toEqual([original.id]);
	expect(get(mapEventsStore)).toEqual([]);
	vi.stubGlobal('fetch', dispatch);
	expect(await mapEventsStore.redo(id)).toMatchObject(stroke(1));
	expect(shown(null).strokes).toEqual([fillStroke()]);
	await checkReload(id);
});

it.each(['offline', 503, 400, 404, 422] as const)('rolls back failed Redo (%s) and only keeps retryable entries', async (failure) => {
	const id = await newMap();
	await open(id);
	await mapEventsStore.create(id, stroke(1));
	await mapEventsStore.undo(id);
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return dispatch(url, init);
		if (failure === 'offline') throw new TypeError('offline');
		return Response.json({ message: 'Cannot use this brush.' }, { status: failure });
	});
	const final = failure !== 'offline' && failure !== 503;
	await expect(mapEventsStore.redo(id)).rejects.toThrow(final ? /Cannot use this brush/ : /try again/i);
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
