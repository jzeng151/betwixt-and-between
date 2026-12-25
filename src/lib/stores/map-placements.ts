import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';
/**
 * Client-side store for /api/map-placements. Mirrors the world-map.ts store
 * shape (writable list + load/create/update/delete + JSON-error surfacing).
 *
 * Per the M3 client-projection design, callers that only need a slice (one
 * Location subtree, or one map) should pass filters to load() so the wire
 * payload stays small at scene-change time.
 */
import { writable } from 'svelte/store';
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
	// Per-placement update sequence. update() applies an optimistic merge then
	// installs the PATCH response; without sequencing, two edits to the same row
	// racing on the wire can land out of order — an earlier PATCH resolving after
	// a later one, or failing after the later one succeeded — and revert the newer
	// edit until reload. Track the newest in-flight seq per id and only apply the
	// server row / revert if our call is still the latest for that id (Codex P2).
	let updateSeq = 0;
	const latestUpdate = new Map<string, number>();
	// A queued edit starts from an optimistic row, not a safe rollback target.
	const confirmed = new Map<string, MapPlacement>();
	// Per-placement PATCH chain. Multiple style edits to one placement (e.g. a
	// color pick then a scale/opacity-slider drag) each send a full `data`
	// object; if they raced on the wire they could reach the API out of order
	// and the DATABASE would keep the older `data` even though the store shows
	// the newer — the newer style then disappears on the next reload (Codex P2).
	// Chain each PATCH behind the previous one for the same id so requests are
	// submitted, and thus applied server-side, in call order.
	const updateChains = new Map<string, Promise<unknown>>();

	async function load(filters?: {
		locationId?: string;
		placeableId?: string;
		mapId?: string;
	}): Promise<void> {
		const token = ++loadToken;
		const params = new URLSearchParams();
		if (filters?.locationId) params.set('locationId', filters.locationId);
		if (filters?.placeableId) params.set('placeableId', filters.placeableId);
		if (filters?.mapId) params.set('mapId', filters.mapId);
		const qs = params.toString();
		const res = await storyFetch(`/api/map-placements${qs ? `?${qs}` : ''}`);
		if (!res.ok) throw new Error('Failed to load placements');
		const data: MapPlacement[] = await res.json();
		if (token !== loadToken) return;
		placements.set(data);
	}

	async function create(payload: CreatePlacementPayload): Promise<MapPlacement> {
		// Capture the context token at request start. If a load() or reset()
		// fires before the POST resolves (user switched map/location), drop
		// the new row instead of merging it into a list it doesn't belong to —
		// the next load() of the original context will pick it up server-side.
		const token = loadToken;
		const res = await storyFetch('/api/map-placements', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		});
		if (!res.ok) throw new Error(await errorMessage(res));
		const created: MapPlacement = await res.json();
		if (token === loadToken) {
			placements.update((all) => [created, ...all]);
		}
		return created;
	}

	async function update(id: string, payload: UpdatePlacementPayload, retryKey?: string): Promise<MapPlacement> {
		// Optimistic merge: apply the payload to the matching row before the
		// PATCH resolves so consumers — and the NEXT edit's merge base — see the
		// change immediately. Without this, rapid multi-field edits from the
		// StyleEditor (e.g. pick a color, then move a slider before the first
		// PATCH returns) re-derived from a stale row and dropped the earlier key
		// (Codex P2). Revert on failure so a rejected PATCH doesn't leave the
		// store ahead of the server.
		const seq = ++updateSeq;
		latestUpdate.set(id, seq);
		let optimistic: MapPlacement | undefined;
		placements.update((all) =>
			all.map((p) => {
				if (p.id !== id) return p;
				if (!confirmed.has(id)) confirmed.set(id, p);
				optimistic = { ...p, ...payload };
				return optimistic;
			})
		);

		// Serialize the network write behind any in-flight PATCH for this same
		// placement so requests reach the API in submission order (Codex P2 —
		// see updateChains). The optimistic merge above already ran synchronously,
		// so the UI stays instant; only the fetch is gated.
		const prior = updateChains.get(id) ?? Promise.resolve();
		const run = (async () => {
			await prior.catch(() => {});
			const res = await storyFetch(`/api/map-placements/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			}, { retryKey });
			if (!res.ok) throw new Error(await errorMessage(res));
			return (await res.json()) as MapPlacement;
		})();
		// Navigation and the next edit both wait for the queued PATCH. Leave
		// keyed failure tracking to storyFetch so retries clear the error once.
		updateChains.set(id, trackWrite(run.catch(() => {})));

		try {
			const updated = await run;
			confirmed.set(id, updated);
			// Only install the server row if no newer edit to this row was issued
			// meanwhile — otherwise an earlier queued response would clobber it.
			if (latestUpdate.get(id) === seq) {
				placements.update((all) => all.map((p) => (p.id === id ? updated : p)));
			}
			return updated;
		} catch (err) {
			// A reload may already have replaced the optimistic row.
			const restore = confirmed.get(id);
			if (latestUpdate.get(id) === seq && restore) {
				placements.update((all) => all.map((p) => (p === optimistic ? restore : p)));
			}
			throw err;
		} finally {
			// Whoever is still the latest owns cleanup for this id.
			if (latestUpdate.get(id) === seq) {
				latestUpdate.delete(id);
				confirmed.delete(id);
				updateChains.delete(id);
			}
		}
	}

	async function remove(id: string): Promise<void> {
		const res = await storyFetch(`/api/map-placements/${id}`, { method: 'DELETE' });
		if (!res.ok) throw new Error(await errorMessage(res));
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
		placements.set(rows);
	}

	function reset(): void {
		loadToken++;
		// Do NOT clear updateChains/latestUpdate here. An in-flight PATCH for a
		// placement must keep gating a later edit to that SAME placement even
		// across a context switch (map with no linked location → reset → return
		// and re-edit the same placement), or the newer PATCH would be sent
		// unchained and a stale earlier request could still reach the API last
		// and overwrite the DB until reload (Codex P2). Each entry self-cleans in
		// update()'s finally when its latest update settles.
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
		reset
	};
}

export const mapPlacements = createPlacementsStore();
