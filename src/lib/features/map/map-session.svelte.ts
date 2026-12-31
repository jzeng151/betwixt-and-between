import { getContext, untrack } from 'svelte';
import { get } from 'svelte/store';
import { createMapAnchorsStore, mapAnchorsStore, type MapAnchor } from './map-anchors-store.js';
import { createMapEventsStore, mapEventsStore, type MapEvent } from './map-events-store.js';
import { createLayerPrefsStore, layerPrefs } from './layer-prefs-store.js';
import { acquirePlacements, mapPlacements } from '$lib/stores/map-placements.js';
import { createRegionStore } from './store.js';
import { mapPending, pendingMaps } from './history-page.js';
import type { MapPlacement } from '$lib/types/map-placement.js';
import type { MapRegion } from './types.js';

export type CycleBundle = {
	regions: MapRegion[];
	anchors: MapAnchor[];
	events: MapEvent[];
	placements: MapPlacement[];
	layerPrefs: Map<string, boolean>;
	locationId: string | null;
};

const live = new Map<string, MapSession>();
export const liveMap = (id: string) => live.get(id);
export function mapForRegion(locationId: string) {
	return [...live.values()].find(map => get(map.geometry.regions).some(r => r.locationId === locationId))?.id;
}

export class MapSession {
	readonly anchors = createMapAnchorsStore();
	readonly events = createMapEventsStore(this.anchors);
	readonly layers = createLayerPrefsStore();
	readonly geometry = createRegionStore();
	private markers = $state.raw<ReturnType<typeof acquirePlacements>>();
	get placements() { return this.markers?.store ?? mapPlacements; }
	placementsLoading = $state(false);
	regions = $state<'loading' | 'loaded' | 'failed'>('loading');
	settled = $state(false);
	healthy = $state(false);
	refreshFailed = $state(false);
	authoredTime = $state<number>();
	private order?: string;
	private generation = 0;
	users = 0;

	constructor(readonly id: string | null = null, bundle?: CycleBundle, order?: string) {
		if (!id) return;
		if (bundle) {
			this.geometry.applyPrefetchedRegions(id, bundle.regions);
			this.regions = 'loaded';
			this.anchors.applyPrefetched(id, bundle.anchors);
			this.events.applyPrefetched(id, bundle.events);
			this.layers.applyPrefetched(id, bundle.layerPrefs);
			this.locate(bundle.locationId, bundle.placements);
			this.order = order;
			this.healthy = this.settled = true;
		} else {
			void this.layers.load(id).catch(err => console.error('Failed to load layer prefs:', err));
			void this.geometry.loadMapRegions(id).then(result => {
				this.regions = result.status === 'loaded' ? 'loaded' : 'failed';
			}, () => { this.regions = 'failed'; });
		}
	}

	locate(id: string | null, rows?: MapPlacement[]) {
		if (this.markers?.id === id) return;
		this.markers?.release();
		const markers = this.markers = id ? acquirePlacements(id, rows) : undefined;
		this.placementsLoading = !!markers && !rows;
		void markers?.ready.catch(err => console.error('Failed to load placements:', err)).finally(() => {
			if (markers === this.markers) this.placementsLoading = false;
		});
	}

	// One read per map/order, even when several windows see the same timeline edit.
	async history(order: string, matches: (order?: string) => boolean, retry = false) {
		const id = this.id;
		if (!id || (this.order === order && !retry)) return;
		this.order = order;
		const generation = ++this.generation;
		try {
			// Don't hold the command queue. Repeat if a write overtook the read.
			for (;;) {
				const pending = mapPending(id);
				await pending;
				if (generation !== this.generation) return;
				const [anchors, events] = await Promise.all([this.anchors.prefetch(id), this.events.prefetch(id)]);
				if (generation !== this.generation) return;
				if (pending !== mapPending(id)) continue;
				if (anchors.actOrder !== events.actOrder || !matches(events.actOrder)) throw new Error('Acts changed during load');
				const changed = events.actOrder !== this.events.actOrder;
				const cleared = changed && get(this.events.redoStack).length > 0;
				if (changed) this.authoredTime = undefined;
				this.anchors.applyPrefetched(id, anchors);
				this.events.applyPrefetched(id, events);
				this.healthy = true;
				this.refreshFailed = false;
				return cleared;
			}
		} catch (err) {
			if (generation !== this.generation) return;
			console.error('Failed to load anchors/events:', err);
			this.refreshFailed = true;
		} finally {
			if (generation === this.generation) this.settled = true;
		}
	}

	release() {
		if (!this.id || --this.users) return;
		// Reopening a paused save must still read what the server received.
		this.order = undefined;
		this.generation++;
		if (!get(pendingMaps).has(this.id)) this.drop();
	}

	drop() {
		this.markers?.release();
		live.delete(this.id!);
	}
}

export function acquireMap(id: string, bundle?: CycleBundle, order?: string) {
	let map = live.get(id);
	if (!map) live.set(id, map = new MapSession(id, bundle, order));
	map.users++;
	return map;
}

pendingMaps.subscribe(pending => untrack(() => {
	for (const [id, map] of live) if (!map.users && !pending.has(id)) map.drop();
}));

// Standalone layers have no WorldMap parent (e.g. a snapshot preview).
export function useMap() {
	return getContext<() => MapSession>(MapSession) ?? (() => ({
		events: mapEventsStore, anchors: mapAnchorsStore, layers: layerPrefs, placements: mapPlacements
	}));
}
