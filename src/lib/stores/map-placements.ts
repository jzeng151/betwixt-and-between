import { storyFetch } from '$lib/story-fetch.js';
import { pendingRowEdits, removalHistory, rowWriteQueue } from '$lib/stores/pending-writes.js';
/**
 * Client-side store for /api/map-placements. Mirrors the world-map.ts store
 * shape (writable list + load/create/update/delete + JSON-error surfacing).
 *
 * Per the M3 client-projection design, callers that only need a slice (one
 * Location subtree, or one map) should pass filters to load() so the wire
 * payload stays small at scene-change time.
 */
import { get, writable } from 'svelte/store';
import type {
	MapPlacement,
	CreatePlacementPayload,
	UpdatePlacementPayload
} from '$lib/types/map-placement.js';
import { errorMessage } from '$lib/util/api-error-message.js';

function createPlacementsStore() {
	const placements = writable<MapPlacement[]>([]);
	// Monotonic load token. WorldMap re-issues load() on every locationId
	// change without cancelling in-flight requests, so a slower earlier
	// response could overwrite a newer one. Drop results whose token no
	// longer matches the latest load(), and treat reset() as a load too so
	// a quick locId → null → locId swap can't be resurrected by a stale fetch.
	let loadToken = 0;
	const pending = pendingRowEdits<MapPlacement>();
	// Writes sent after the read started win ties at millisecond precision.
	let savedDuringLoad: Set<string> | null = null;
	function install(data: MapPlacement[], saved?: Set<string>) {
		const current = new Map(get(placements).map((row) => [row.id, row]));
		placements.set(data.map((row) => pending.refresh(row, current.get(row.id), !saved?.has(row.id))));
	}
	const enqueue = rowWriteQueue();
	const removals = removalHistory();

	async function load(filters?: {
		locationId?: string;
		placeableId?: string;
		mapId?: string;
	}): Promise<void> {
		const saved = new Set<string>();
		savedDuringLoad = saved;
		const token = ++loadToken;
		const params = new URLSearchParams();
		if (filters?.locationId) params.set('locationId', filters.locationId);
		if (filters?.placeableId) params.set('placeableId', filters.placeableId);
		if (filters?.mapId) params.set('mapId', filters.mapId);
		const qs = params.toString();
		return removals.during(async (removed) => {
			const res = await storyFetch(`/api/map-placements${qs ? `?${qs}` : ''}`);
			if (!res.ok) throw new Error('Failed to load placements');
			const data: MapPlacement[] = await res.json();
			if (token !== loadToken) return;
			install(data.filter((row) => !removed.has(row.id) && !removed.has(`entity:${row.placeableId}`)), saved);
		}).finally(() => {
			if (savedDuringLoad === saved) savedDuringLoad = null;
		});
	}

	async function create(payload: CreatePlacementPayload): Promise<MapPlacement> {
		// Capture the context token at request start. If a load() or reset()
		// fires before the POST resolves (user switched map/location), drop
		// the new row instead of merging it into a list it doesn't belong to —
		// the next load() of the original context will pick it up server-side.
		const token = loadToken;
		return removals.during(async (removed) => {
			const res = await storyFetch('/api/map-placements', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			if (!res.ok) throw new Error(await errorMessage(res));
			const created: MapPlacement = await res.json();
			if (token === loadToken && !removed.has(`entity:${created.placeableId}`)) {
				placements.update((all) => [created, ...all]);
			}
			return created;
		});
	}

	async function update(id: string, payload: UpdatePlacementPayload, retryKey?: string): Promise<MapPlacement> {
		const edit = pending.queue(get(placements).find((row) => row.id === id), payload);
		placements.update((all) => all.map((row) => row.id === id ? { ...row, ...payload } : row));

		let sentAfter = loadToken;
		const run = enqueue(id, async () => {
			sentAfter = loadToken;
			const res = await storyFetch(`/api/map-placements/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(edit.body())
			}, { retryKey });
			if (!res.ok) throw new Error(await errorMessage(res));
			return (await res.json()) as MapPlacement;
		});
		let saved: MapPlacement | undefined;
		try {
			saved = await run;
			if (sentAfter === loadToken) savedDuringLoad?.add(id);
			return saved;
		} finally {
			const visible = edit.finish(saved, sentAfter < loadToken);
			if (visible) placements.update((all) => all.map((row) => row.id === id ? visible : row));
		}
	}

	async function remove(id: string): Promise<void> {
		const res = await storyFetch(`/api/map-placements/${id}`, { method: 'DELETE' });
		if (!res.ok) throw new Error(await errorMessage(res));
		removals.record(id);
		placements.update((all) => all.filter((p) => p.id !== id));
	}

	// Cycle staged-prefetch (Codex PR #72 #505). `prefetch` fetches a context's
	// placements WITHOUT touching the store, so the cycling driver can buffer the
	// target map's placements and apply them on commit instead of letting the
	// locationId-keyed load() effect replace the store a beat after the switch (old
	// map's markers over the new map). `applyPrefetched` installs them, bumping the
	// load token so an in-flight load() of another context no-ops.
	async function prefetch(filters?: {
		locationId?: string;
		placeableId?: string;
		mapId?: string;
	}): Promise<MapPlacement[]> {
		const params = new URLSearchParams();
		if (filters?.locationId) params.set('locationId', filters.locationId);
		if (filters?.placeableId) params.set('placeableId', filters.placeableId);
		if (filters?.mapId) params.set('mapId', filters.mapId);
		const qs = params.toString();
		const res = await storyFetch(`/api/map-placements${qs ? `?${qs}` : ''}`);
		if (!res.ok) throw new Error('Failed to load placements');
		return (await res.json()) as MapPlacement[];
	}
	function applyPrefetched(rows: MapPlacement[]): void {
		loadToken++;
		install(rows);
	}

	function removeEntity(id: string) {
		removals.record(`entity:${id}`);
		placements.update((all) => all.filter((row) => row.placeableId !== id));
	}

	function reset(): void {
		loadToken++;
		// A return to the same placement must still queue behind its pending save.
		placements.set([]);
	}

	return {
		subscribe: placements.subscribe,
		load,
		prefetch,
		applyPrefetched,
		create,
		update,
		delete: remove,
		removeEntity,
		reset
	};
}

export const mapPlacements = createPlacementsStore();
