import { cancelQueuedHistory, historyRows, mapCommand, pendingCommands, pendingMaps, postHistory, Refusal, type HistoryRows } from './history-page.js';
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

export function createMapEventsStore(anchorsStore = mapAnchorsStore) {
	const store = writable<MapEvent[]>([]);
	// See map-anchors-store.ts for the rationale. Codex P1 on PR #55.
	let lastLoadedMapId: string | null = null;
	// Monotonic load token (mirrors map-anchors-store). lastLoadedMapId alone has an
	// A→B→A ABA hole: a slow load(A) resolving after an applyPrefetched(A) commit
	// passes the map-id check and clobbers the committed bundle. applyPrefetched bumps
	// this so any older in-flight load is dropped regardless of map (Codex PR #72 #949).
	let loadToken = 0;

	// Each map has its own Redo entries even when another holds the display.
	const redoStore = writable<(MapEvent & { actOrder?: string })[]>([]);
	const redoIds = new WeakMap<MapEvent, { id: string; commandId?: string }>();
	const gridVersion = new Map<string, number>();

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
		return mapCommand(mapId, () => createImpl(mapId, input, order, crypto.randomUUID()), 'edit');
	}
	function createCommand(mapId: string, inputs: EventInput[], order = actOrder): Promise<void> {
		if (!inputs.length) return Promise.resolve();
		return mapCommand(mapId, async () => {
			const ids = inputs.map(() => crypto.randomUUID());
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
		}, 'edit');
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
		if (invalidatedAnchorIds?.length) anchorsStore.dropLocal(mapId, invalidatedAnchorIds);
		else if (checkpointCreated || replayed) anchorsStore.resyncAfterWrite(mapId);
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
		void anchorsStore.load(mapId, true).catch((err) => {
			console.error('anchor re-sync after event delete failed; projection may be stale until reload', err);
		});
	}

	function undo(mapId: string): Promise<MapEvent | null> {
		return mapCommand(mapId, () => undoImpl(mapId), 'undo');
	}
	async function undoImpl(mapId: string): Promise<MapEvent | null> {
		// Earlier presses can change the branch, and the window may have closed.
		const remote = lastLoadedMapId === mapId ? null : await prefetch(mapId);
		const order = remote ? remote.actOrder : actOrder;
		const target = (remote ?? get(store)).filter(row => row.worldMapId === mapId).sort(compareCommit).at(-1);
		if (!target) return null;
		const gridGeneration = gridVersion.get(mapId);
		const current = lastLoadedMapId === mapId ? get(store) : [];
		const predicted = current.filter(r => target.commandId ? r.commandId === target.commandId : r.id === target.id);
		const ids = new Set(predicted.map(r => r.id));
		const restore = () => store.update(rows => [...rows.filter(r => !ids.has(r.id)), ...predicted].sort(compareEvents));
		if (predicted.length) store.set(current.filter(r => !ids.has(r.id)));
		let undone: MapEvent[];
		try {
			undone = await postHistory<MapEvent[]>(mapId, 'events/undo', { eventId: target.id });
		} catch (err) {
			if (lastLoadedMapId === mapId) {
				restore();
				if (err instanceof Refusal && err.status === 404) {
					const token = loadToken;
					const [events, anchors] = await Promise.all([prefetch(mapId), anchorsStore.prefetch(mapId)]);
					if (token === loadToken && lastLoadedMapId === mapId) {
						if (events.actOrder !== anchors.actOrder || events.actOrder !== actOrder) {
							throw new Refusal(409, 'The acts changed since this map was loaded. Reload the map.');
						}
						anchorsStore.applyPrefetched(mapId, anchors);
						applyPrefetched(mapId, events);
					}
				}
			}
			if (err instanceof Refusal && err.status === 422) return null;
			throw err;
		}
		const undoneIds = new Set(undone.map(e => e.id));
		if (lastLoadedMapId === mapId) {
			// A legacy server may have popped a different command. Restore the prediction then.
			if (!undoneIds.has(target.id) && order === actOrder) restore();
			store.update(rows => rows.filter(r => !undoneIds.has(r.id)));
			anchorsStore.resyncAfterWrite(mapId);
		}
		// Stack in reverse commit order so Redo starts at the oldest chunk.
		undone.sort((a, b) => compareCommit(b, a));
		const redoable = undone.filter(row => row.kind !== 'paint_cells' || gridGeneration === gridVersion.get(mapId));
		// A lost success followed by 429 can leave a now-undone row on the stack.
		redoStore.update(stack => [...stack.filter(r => !undoneIds.has(redoIds.get(r)?.id ?? '')),
			...redoable.map(row => ({ ...row, actOrder: order }))]);
		return undone[0];
	}

	function redo(mapId: string): Promise<MapEvent | null> {
		return mapCommand(mapId, () => redoImpl(mapId), 'redo');
	}
	async function redoImpl(mapId: string): Promise<MapEvent | null> {
		const stack = get(redoStore);
		const first = stack.findLast(row => row.worldMapId === mapId);
		if (!first) return null;
		const order = first.actOrder, gridGeneration = gridVersion.get(mapId);
		const pending = stack.filter(row => row.worldMapId === mapId &&
			(first.commandId ? row.commandId === first.commandId : row === first));
		redoStore.set(stack.filter(row => !pending.includes(row)));
		// An undone command cannot receive new chunks. Give its replay a fresh
		// group, retained with the row ID across temporary refusals.
		const commandId = first.commandId ? redoIds.get(first)?.commandId ?? crypto.randomUUID() : undefined;
		let created: MapEvent | null = null;
		try {
			while (pending.length) {
				const row = pending[pending.length - 1];
				const prior = redoIds.get(row);
				const id = prior && prior.commandId === commandId ? prior.id : crypto.randomUUID();
				redoIds.set(row, { id, commandId });
				created = await createImpl(mapId, {
					tPosition: row.tPosition, kind: row.kind as EventKind, commandId,
					payloadJsonb: row.payloadJsonb, sourceEventId: row.sourceEventId
				}, order, id, row.id);
				if (created.undoneAt) throw new Error('This edit was already undone. Check the map before trying again.');
				pending.pop();
			}
			return created;
		} catch (err) {
			if (!(err instanceof Refusal)) throw err;
			// A 422 cannot invalidate a chunk: event POST uses 400/404/409 for permanent refusals.
			const retry = ![400, 404, 409].includes(err.status) && (err.status !== 422 || !!commandId) && actOrder === order &&
				(first.kind !== 'paint_cells' || gridGeneration === gridVersion.get(mapId));
			if (retry) {
				// Continue this replay, or reunite the suffix with its prefix if Undo intervenes.
				if (commandId) for (const row of pending) row.commandId = commandId;
				redoStore.update(rows => [...rows, ...pending]);
			}
			const message = err.status === 401 ? 'Sign in again, then try Redo.' : err.message;
			if (created) throw new Error(`Only part of the stroke was restored. ${retry ? 'Retry Redo to finish.' : 'Undo removes that part.'} ${message}`);
			if (err.status === 401) throw new Error(message);
			throw err;
		}
	}

	function applyPrefetched(mapId: string, rows: HistoryRows<MapEvent>): void {
		lastLoadedMapId = mapId;
		++loadToken;
		if (actOrder !== rows.actOrder) keepRedo([]);
		actOrder = rows.actOrder;
		const prior = get(store);
		if (prior.length !== rows.length || rows.some((row, i) => prior[i] !== row)) store.set(rows.slice());
	}

	function keepRedo(openMaps: (string | null)[]) {
		const pending = get(pendingMaps);
		redoStore.update(stack => stack.filter(r => openMaps.includes(r.worldMapId) || pending.has(r.worldMapId)));
	}
	function reset(openMaps: (string | null)[] = []): void {
		lastLoadedMapId = null;
		keepRedo(openMaps);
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
