import { cancelQueuedHistory, historyRows, mapCommand, pendingCommands, postHistory, Refusal, type HistoryRows } from './history-page.js';
import { storyFetch } from '$lib/story-fetch.js';
// map_events store. Append-only by design (no PATCH endpoint); "editing"
// an event means delete + insert. Scoped per world_map like the anchors
// store.

import { get, writable } from 'svelte/store';
import { errorMessage } from '$lib/util/api-error-message.js';
import { mapAnchorsStore } from './map-anchors-store.js';
import type { EventKind } from './projection.js';

export type MapEvent = {
	id: string;
	worldMapId: string;
	tPosition: number;
	kind: string;
	payloadJsonb: unknown;
	sourceEventId: string | null;
	createdAt: string;
	createdMicros?: number;
	undoneAt?: string | null;
	// Groups chunked-stroke events under one undo command (map_events.command_id).
	// NULL = standalone event. The server returns it on every row; the client
	// uses it to predict the undo group for optimistic undo.
	commandId?: string | null;
};

export type EventInput = {
	tPosition: number;
	kind: EventKind;
	payloadJsonb: unknown;
	sourceEventId?: string | null;
	// Slice 3 B5 — groups chunked paint_cells events under one undo
	// command. Pass a UUIDv4 shared across all chunks of a brush stroke;
	// omit for standalone events.
	commandId?: string | null;
};

// Projection follows story time. Undo follows commit order even if a
// movement or stroke was added earlier in the story than the previous one.
function compareEvents(a: MapEvent, b: MapEvent): number {
	return a.tPosition - b.tPosition || compareCommit(a, b);
}

function compareCommit(a: MapEvent, b: MapEvent): number {
	const am = Date.parse(a.createdAt);
	const bm = Date.parse(b.createdAt);
	if (am !== bm) return am - bm;
	const micros = (a.createdMicros ?? 0) - (b.createdMicros ?? 0);
	if (micros) return micros;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function createMapEventsStore() {
	const store = writable<MapEvent[]>([]);
	// See map-anchors-store.ts for the rationale. Codex P1 on PR #55.
	let lastLoadedMapId: string | null = null;
	// Monotonic load token (mirrors map-anchors-store). lastLoadedMapId alone has an
	// A→B→A ABA hole: a slow load(A) resolving after an applyPrefetched(A) commit
	// passes the map-id check and clobbers the committed bundle. applyPrefetched bumps
	// this so any older in-flight load is dropped regardless of map (Codex PR #72 #949).
	let loadToken = 0;

	// Each map has its own Redo entries even when another holds the display.
	const redoStore = writable<MapEvent[]>([]);
	const redoIds = new WeakMap<MapEvent, string>();
	const gridVersion = new Map<string, number>();
	type Target = Pick<MapEvent, 'worldMapId' | 'id' | 'commandId'>;
	const issued = new Set<Target & { redo?: MapEvent }>();
	const reserved = new Set<string>();
	const key = (r: Target) => `${r.worldMapId}:${r.commandId ?? r.id}`;

	// Register the gesture even before its optimistic row reaches the screen.
	function submit<T>(mapId: string, input: EventInput, task: (id: string) => Promise<T>, redo?: MapEvent) {
		const id = (redo && redoIds.get(redo)) ?? crypto.randomUUID();
		const target = { worldMapId: mapId, id, commandId: input.commandId, redo };
		issued.add(target);
		return mapCommand(mapId, () => task(id), !!redo).finally(() => issued.delete(target));
	}

	let actOrder: string | undefined;
	const prefetch = (id: string) => historyRows<MapEvent>(id, 'events');
	async function load(mapId: string): Promise<void> {
		lastLoadedMapId = mapId;
		const token = ++loadToken;
		const rows = await prefetch(mapId);
		if (lastLoadedMapId === mapId && token === loadToken) applyPrefetched(mapId, rows);
	}

	// Keep the whole stroke ahead of any queued Undo. IDs belong to individual
	// rows: two chunks can have identical payloads and share one commandId.
	function create(mapId: string, input: EventInput, order = actOrder): Promise<MapEvent> {
		return submit(mapId, input, id => createImpl(mapId, input, order, id));
	}
	function createCommand(mapId: string, inputs: EventInput[], order = actOrder): Promise<void> {
		if (!inputs.length) return Promise.resolve();
		return submit(mapId, inputs[0], async id => {
			const ids = inputs.map((_, i) => i ? crypto.randomUUID() : id);
			let saved = 0;
			try {
				for (const input of inputs) {
					const row = await createImpl(mapId, input, order, ids[saved]);
					if (row.undoneAt) return;
					saved++;
				}
			} catch (err) {
				if (!saved) throw err;
				throw new Error(`Only part of the stroke was saved. Undo removes that part. ${err instanceof Error ? err.message : ''}`);
			}
		});
	}
	async function createImpl(mapId: string, input: EventInput, order: string | undefined, id: string, redoOf?: string): Promise<MapEvent> {
		const optimistic: MapEvent = {
			id,
			worldMapId: mapId,
			tPosition: input.tPosition,
			kind: input.kind,
			payloadJsonb: input.payloadJsonb,
			sourceEventId: input.sourceEventId ?? null,
			createdAt: new Date().toISOString(),
			commandId: input.commandId ?? null
		};
		if (lastLoadedMapId === mapId) {
			store.update((rows) => [...rows, optimistic].sort(compareEvents));
		}
		const saved = await postHistory<MapEvent & { invalidatedAnchorIds?: string[]; checkpointCreated?: boolean; replayed?: boolean }>(
			mapId, 'events', { ...input, id, actOrder: order, redoOf }
		).catch(err => {
			if (lastLoadedMapId === mapId) store.update(rows => rows.filter(r => r.id !== id));
			throw err;
		});
		const { invalidatedAnchorIds, checkpointCreated, replayed, ...created } = saved;
		if (created.undoneAt) cancelQueuedHistory(mapId);
		if (!redoOf) redoStore.update(stack => stack.filter(r => r.worldMapId !== mapId));
		if (lastLoadedMapId !== mapId || actOrder !== order) return created;
		if (invalidatedAnchorIds?.length) mapAnchorsStore.dropLocal(mapId, invalidatedAnchorIds);
		else if (checkpointCreated || replayed) mapAnchorsStore.resyncAfterWrite(mapId);
		// A retry can return a row that another window has already undone.
		store.update(rows => {
			const others = rows.filter(r => r.id !== id && r.id !== created.id);
			if (!created.undoneAt) return [...others, created].sort(compareEvents);
			return created.commandId ? others.filter(r => r.commandId !== created.commandId) : others;
		});
		return created;
	}

	async function remove(mapId: string, eventId: string): Promise<void> {
		const res = await storyFetch(`/api/maps/${mapId}/events/${eventId}`, { method: 'DELETE' });
		if (!res.ok) throw new Error(`Failed to delete event: ${await errorMessage(res)}`);
		if (lastLoadedMapId !== mapId) return;
		store.update((rows) => rows.filter((r) => r.id !== eventId));
		// codex P2 (PR #58): deleteMapEvent soft-deletes the event AND invalidates
		// synthetic anchors that folded it (same invalidation as undo). The 204
		// response carries nothing, so refetch the anchor set to drop the stale
		// synthetic snapshot — else projectState keeps rendering the deleted
		// terrain/ownership until a reload. Best-effort (mirrors undo()).
		void mapAnchorsStore.load(mapId, true).catch((err) => {
			console.error('anchor re-sync after event delete failed; projection may be stale until reload', err);
		});
	}

	function undo(mapId: string): Promise<MapEvent | null> {
		// Reserve now: the queue may outlive the window or its display may refresh.
		const available = (r: Target) => r.worldMapId === mapId && !reserved.has(key(r));
		if (lastLoadedMapId !== mapId) return mapCommand(mapId, async () =>
			undoImpl(mapId, (await prefetch(mapId)).sort(compareCommit).at(-1)), true);
		const target = [...issued].findLast(available) ?? get(store).filter(available).sort(compareCommit).at(-1);
		if (!target) return Promise.resolve(null);
		reserved.add(key(target));
		return mapCommand(mapId, () => undoImpl(mapId, target), true).finally(() => reserved.delete(key(target)));
	}
	async function undoImpl(mapId: string, target?: Target): Promise<MapEvent | null> {
		if (!target) return null;
		const gridGeneration = gridVersion.get(mapId);
		const current = lastLoadedMapId === mapId ? get(store) : [];
		const predicted = current.filter(r => target.commandId ? r.commandId === target.commandId : r.id === target.id);
		const ids = new Set(predicted.map(r => r.id));
		if (predicted.length) store.set(current.filter(r => !ids.has(r.id)));
		let undone: MapEvent[];
		try {
			undone = await postHistory<MapEvent[]>(mapId, 'events/undo', { eventId: target.id });
		} catch (err) {
			if (lastLoadedMapId === mapId) {
				store.update(rows => [...rows.filter(r => !ids.has(r.id)), ...predicted].sort(compareEvents));
				if (err instanceof Refusal && err.status === 404) {
					const token = loadToken;
					const [events, anchors] = await Promise.all([prefetch(mapId), mapAnchorsStore.prefetch(mapId)]);
					if (token === loadToken && lastLoadedMapId === mapId) {
						if (events.actOrder !== anchors.actOrder || events.actOrder !== actOrder) {
							throw new Refusal(409, 'The acts changed since this map was loaded. Reload the map.');
						}
						mapAnchorsStore.applyPrefetched(mapId, anchors);
						applyPrefetched(mapId, events);
					}
				}
			}
			if (err instanceof Refusal && err.status === 422) return null;
			throw err;
		}
		if (lastLoadedMapId === mapId) {
			const undoneIds = new Set(undone.map(e => e.id));
			store.update(rows => rows.filter(r => !undoneIds.has(r.id)));
			mapAnchorsStore.resyncAfterWrite(mapId);
		}
		// Redo still replays individual rows, oldest chunk first.
		const redoable = undone.filter(row => row.kind !== 'paint_cells' || gridGeneration === gridVersion.get(mapId));
		redoStore.update(stack => [...stack, ...redoable]);
		return undone[0];
	}

	function redo(mapId: string): Promise<MapEvent | null> {
		const order = actOrder, gridGeneration = gridVersion.get(mapId);
		const row = get(redoStore).findLast(r => r.worldMapId === mapId && ![...issued].some(p => p.redo === r));
		if (!row) return Promise.resolve(null);
		const input = { tPosition: row.tPosition, kind: row.kind as EventKind,
			payloadJsonb: row.payloadJsonb, sourceEventId: row.sourceEventId };
		return submit(mapId, input, async id => {
			redoStore.update(stack => stack.filter(r => r !== row));
			try {
				return await createImpl(mapId, input, order, id, row.id);
			} catch (err) {
				if (!(err instanceof Refusal)) throw err;
				if (![400, 404, 409, 422].includes(err.status) && actOrder === order &&
					(row.kind !== 'paint_cells' || gridGeneration === gridVersion.get(mapId))) {
					redoIds.set(row, id);
					redoStore.update(stack => [...stack, row]);
				}
				if (err.status === 401) throw new Error('Sign in again, then try Redo.');
				throw err;
			}
		}, row);
	}

	function applyPrefetched(mapId: string, rows: HistoryRows<MapEvent>): void {
		lastLoadedMapId = mapId;
		++loadToken;
		if (actOrder !== rows.actOrder) redoStore.set([]);
		actOrder = rows.actOrder;
		store.set(rows.slice());
	}

	function reset(openMaps: (string | null)[] = []): void {
		lastLoadedMapId = null;
		redoStore.update(stack => stack.filter(r => openMaps.includes(r.worldMapId)));
		store.set([]);
	}
	function clearGridRedo(mapId: string): void {
		gridVersion.set(mapId, (gridVersion.get(mapId) ?? 0) + 1);
		redoStore.update(rows => rows.filter(row => row.worldMapId !== mapId || row.kind !== 'paint_cells'));
	}

	return {
		subscribe: store.subscribe,
		get loadedMapId() { return lastLoadedMapId; },
		get actOrder() { return actOrder; },
		get pending() { return pendingCommands(); },
		load,
		prefetch,
		applyPrefetched,
		create,
		createCommand,
		delete: remove,
		undo,
		redo,
		clearGridRedo,
		redoStack: { subscribe: redoStore.subscribe },
		reset
	};
}

export const mapEventsStore = createMapEventsStore();
