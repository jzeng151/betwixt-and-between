import { mapCommand, saveMapWrite } from '$lib/features/map/history-page.js';
import { storyFetch } from '$lib/story-fetch.js';
import { pendingRowEdits, sharedList, rowWriteQueue } from '$lib/stores/pending-writes.js';
/**
 * Client-side store for /api/map-placements. Mirrors the world-map.ts store
 * shape (writable list + load/create/update/delete + JSON-error surfacing).
 *
 * Per the M3 client-projection design, callers that only need a slice (one
 * Location subtree, or one map) should pass filters to load() so the wire
 * payload stays small at scene-change time.
 */
import { fromStore, get, writable } from 'svelte/store';
import type {
	MapPlacement,
	CreatePlacementPayload,
	UpdatePlacementPayload
} from '$lib/types/map-placement.js';
import { errorMessage } from '$lib/util/api-error-message.js';

function createPlacementsStore() {
	type Filters = { locationId?: string; placeableId?: string; mapId?: string };
	const enqueue = rowWriteQueue();
	const pending = pendingRowEdits<MapPlacement>();
	let context: Filters | undefined;
	const placements = sharedList<MapPlacement>(() => load(context), pending.refresh, (row) => [row.placeableId]);

	function select(filters?: Filters) {
		if (filters?.locationId === context?.locationId && filters?.placeableId === context?.placeableId &&
			filters?.mapId === context?.mapId) return;
		placements.reset();
		context = filters;
		// Only preserve overlapping edits that belong to this map's slice.
		placements.update((rows) => rows.filter((row) => (!filters?.locationId || filters.locationId === row.locationId)
			&& (!filters?.mapId || filters.mapId === row.mapId) && (!filters?.placeableId || filters.placeableId === row.placeableId)));
	}
	function load(filters?: Filters): Promise<void> {
		select(filters);
		return placements.read(() => fetchRows(filters));
	}

	async function create(payload: CreatePlacementPayload): Promise<MapPlacement> {
		const target = context;
		const finish = placements.begin();
		return placements.observe(async (removed) => {
			const { mapId, x, y, ...fields } = payload;
			const url = '/api/map-placements';
			let created: MapPlacement;
			if (mapId) {
				const id = crypto.randomUUID();
				created = await mapCommand(mapId, () => saveMapWrite<MapPlacement>(mapId, `placement:${id}`, url,
					{ ...fields, id, mapId, position: { x, y } }, row => row.id === id && row.mapId === mapId));
			} else {
				const res = await storyFetch(url, {
					method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
				});
				if (!res.ok) throw new Error(await errorMessage(res));
				created = await res.json();
			}
			if (target === context && !removed.has(created.id) && !removed.has(`entity:${created.placeableId}`)) {
				placements.protect(created.id);
				placements.update((all) => all.some((p) => p.id === created.id) ? all : [created, ...all]);
			}
			return created;
		}).finally(() => { void finish(); });
	}

	async function update(id: string, payload: UpdatePlacementPayload, retryKey?: string): Promise<MapPlacement> {
		const edit = pending.queue(get(placements).find((row) => row.id === id), payload);
		placements.update((all) => all.map((row) => row.id === id ? { ...row, ...payload } : row));

		const finish = placements.begin(id);
		const run = enqueue(id, async () => {
			const res = await storyFetch(`/api/map-placements/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(edit.body())
			}, { retryKey, fields: edit.fields });
			if (!res.ok) throw new Error(await errorMessage(res));
			return (await res.json()) as MapPlacement;
		});
		let saved: MapPlacement | undefined;
		try {
			saved = await run;
			return saved;
		} finally {
			const visible = edit.finish(saved);
			if (visible) placements.update((all) => all.map((row) => row.id === id ? visible : row));
			void finish();
		}
	}

	async function remove(id: string): Promise<void> {
		const finish = placements.begin(id);
		try {
			const res = await storyFetch(`/api/map-placements/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await errorMessage(res));
			placements.remove(id);
			placements.update((all) => all.filter((p) => p.id !== id));
		} finally {
			void finish();
		}
	}

	// Cycling buffers another map's rows until the map switch commits.
	async function fetchRows(filters?: Filters): Promise<MapPlacement[]> {
		const params = new URLSearchParams();
		if (filters?.locationId) params.set('locationId', filters.locationId);
		if (filters?.placeableId) params.set('placeableId', filters.placeableId);
		if (filters?.mapId) params.set('mapId', filters.mapId);
		const qs = params.toString();
		const res = await storyFetch(`/api/map-placements${qs ? `?${qs}` : ''}`);
		if (!res.ok) throw new Error('Failed to load placements');
		return (await res.json()) as MapPlacement[];
	}
	const staged = new WeakMap<MapPlacement[], { filters?: Filters; changes: ReadonlySet<string> }>();
	function prefetch(filters?: Filters): Promise<MapPlacement[]> {
		return placements.observe(async (changes) => {
			const rows = await fetchRows(filters);
			staged.set(rows, { filters, changes });
			return rows;
		});
	}
	function applyPrefetched(rows: MapPlacement[]): void {
		const snapshot = staged.get(rows);
		select(snapshot ? snapshot.filters : { locationId: rows[0]?.locationId ?? undefined });
		placements.applyStaged(rows, snapshot?.changes ?? new Set());
	}

	function reset(): void {
		placements.reset();
		context = {};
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
		removeEntity: placements.removeEntity,
		reset
	};
}

// Variants of a Location share markers, but not their move keyframes.
const statusStore = () => writable<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
const locations = new Map<string, { store: ReturnType<typeof createPlacementsStore>; state: ReturnType<typeof statusStore>; users: number }>();
export function acquirePlacements(id: string) {
	let entry = locations.get(id);
	if (!entry) locations.set(id, entry = { store: createPlacementsStore(), state: statusStore(), users: 0 });
	entry.users++;
	const { store, state } = entry;
	function load() {
		if (get(state) === 'loaded' || get(state) === 'loading') return;
		state.set('loading');
		void store.load({ locationId: id }).then(() => state.set('loaded'), err => {
			state.set('failed');
			console.error('Failed to load placements:', err);
		});
	}
	load();
	return { id, store, load, status: fromStore(state), release() {
		if (--entry.users) return;
		store.reset();
		entry.state = statusStore(); // Late replies still belong to the old read.
	} };
}

const standalone = createPlacementsStore();
export const mapPlacements = {
	...standalone,
	removeEntity(id: string) {
		standalone.removeEntity(id);
		for (const { store } of locations.values()) store.removeEntity(id);
	}
};
