import { getContext, untrack } from 'svelte';
import { fromStore, get } from 'svelte/store';
import { createMapAnchorsStore, mapAnchorsStore } from './map-anchors-store.js';
import { createMapEventsStore, mapEventsStore } from './map-events-store.js';
import { createLayerPrefsStore, layerPrefs } from './layer-prefs-store.js';
import { acquirePlacements, mapPlacements } from '$lib/stores/map-placements.js';
import { createRegionStore } from './store.js';
import { forgetMapQueue, historyViews, mapPending, pendingMaps } from './history-page.js';

const live = new Map<string, MapSession>();
const draining = new Set<MapSession>();
export const liveMap = (id: string) => live.get(id);
export function mapForRegion(locationId: string) {
	return [...live.values()].find(map => get(map.geometry.regions).some(r => r.locationId === locationId))?.id;
}

export class MapSession {
	readonly anchors = createMapAnchorsStore();
	readonly events = createMapEventsStore(this.anchors);
	readonly layers = createLayerPrefsStore();
	geometry = createRegionStore();
	private markers = $state.raw<ReturnType<typeof acquirePlacements>>();
	get placements() { return this.markers?.store ?? mapPlacements; }
	get placementsLoading() { return this.markers?.status.current === 'loading'; }
	private prefs = fromStore(this.layers);
	private current = $state(false);
	get readyToShow() {
		return this.current && this.prefs.current.status === 'loaded' && this.regions === 'loaded' &&
			(!this.markers || this.markers.status.current === 'loaded');
	}
	regions = $state<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
	settled = $state(false);
	healthy = $state(false);
	refreshFailed = $state(false);
	authoredTime = $state<number>();
	private order?: string;
	private generation = 0;
	users = 0;

	constructor(readonly id: string | null = null) {}

	loadMissing() {
		const { id, geometry } = this;
		if (!id) return;
		this.markers?.load();
		if (['idle', 'error'].includes(get(this.layers).status)) {
			void this.layers.load(id).catch(err => console.error('Failed to load layer prefs:', err));
		}
		if (this.regions === 'loading' || this.regions === 'loaded') return;
		this.regions = 'loading';
		void geometry.loadMapRegions(id).then(result => {
			if (geometry === this.geometry) this.regions = result.status === 'loaded' ? 'loaded' : 'failed';
		}, () => { if (geometry === this.geometry) this.regions = 'failed'; });
	}

	locate(id: string | null) {
		if ((this.markers?.id ?? null) === id) return;
		this.markers?.release();
		this.markers = id ? acquirePlacements(id) : undefined;
	}

	// One read per map/order, even when several windows see the same timeline edit.
	async history(order: string, matches: (order?: string) => boolean, retry = false) {
		const id = this.id;
		if (!id || !this.users || (this.order === order && !retry)) return;
		this.order = order;
		this.current = false;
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
				this.current = this.healthy = true;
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
		this.order = undefined;
		this.generation++;
		this.current = this.healthy = this.settled = this.refreshFailed = false;
		this.anchors.reset();
		this.locate(null);
		this.unload();
	}

	// A write still owns its optimistic rows. Invalidate outstanding reads
	// immediately, but don't start a competing read over an unfinished edit.
	writes = 0;
	unload() {
		if (!this.id || this.users) return;
		const busy = this.writes || get(pendingMaps).has(this.id);
		if (!busy || get(this.layers).status === 'loading') this.layers.reset();
		if (!busy || this.regions === 'loading') {
			this.geometry = createRegionStore();
			this.regions = 'idle';
		}
		if (busy) {
			draining.add(this);
			return;
		}
		draining.delete(this);
		this.events.reset([this.id]);
		forgetMapQueue(this.id);
	}
}

export function holdMap<T>(id: string, write: Promise<T>) {
	const map = live.get(id);
	if (!map) return write;
	map.writes++;
	return write.finally(() => { map.writes--; map.unload(); });
}

export function acquireMap(id: string) {
	let map = live.get(id);
	if (!map) live.set(id, map = new MapSession(id));
	draining.delete(map);
	map.users++;
	map.loadMissing();
	return map;
}

export const forgetMap = (id: string) => live.delete(id);
export function clearAuthoredTimes() {
	for (const map of live.values()) map.authoredTime = undefined;
}
export function forgetClosedMaps() {
	// A switch preserves Redo. Closing the last window keeps only unfinished writes.
	if (historyViews.size) return;
	clearAuthoredTimes();
	for (const [id, map] of live) if (!draining.has(map)) live.delete(id);
}
pendingMaps.subscribe(() => untrack(() => {
	for (const map of draining) map.unload();
}));

// Standalone layers have no WorldMap parent (e.g. a snapshot preview).
export function useMap() {
	return getContext<() => MapSession>(MapSession) ?? (() => ({
		events: mapEventsStore, anchors: mapAnchorsStore, layers: layerPrefs, placements: mapPlacements
	}));
}
