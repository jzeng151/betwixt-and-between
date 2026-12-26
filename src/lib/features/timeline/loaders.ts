// Cross-store reload helpers for timeline mutations.
//
// Most Timeline / ActsHeader mutations (create / delete / reorder Acts and
// Scenes, drop targets, scene-form saves) change BOTH the entity tree AND
// the intervals projection on the server. The server returns OK; the client
// then needs to refresh both stores to see the updated state.
//
// Naming the operation lets callers say "this mutation invalidates the
// timeline view" instead of repeating the two-store reload contract at
// every catch / finally site.

import { derived, get, writable } from 'svelte/store';
import { entities, entityLoadStatus } from '$lib/stores/entities.js';
import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';

type SavedChange =
	| { kind: 'act'; id: string; position: number }
	| { kind: 'scene'; id: string; position: number; parentId: string }
	| { kind: 'delete'; id: string; moveScenesTo: string | null };

// Keep confirmed edits visible until an entity read made after the write succeeds.
// A read already in flight cannot acknowledge a newer edit.
const pending = writable<SavedChange[]>([]);
export const savedChanges = { subscribe: pending.subscribe };

let stopWatching: (() => void) | undefined;
function retire(saved: SavedChange[]) {
	if (!saved.length) return;
	pending.update(changes => changes.filter(edit => !saved.includes(edit)));
	if (!get(pending).length) {
		stopWatching?.();
		stopWatching = undefined;
	}
}

// Follow reads started by any window, including Story Player.
export function showSavedChange(change: SavedChange) {
	if (!stopWatching) {
		stopWatching = entityLoadStatus.subscribe((status) => {
			const saved = get(pending);
			if (status !== 'loading' || !saved.length) return;
			// The store announces loading just before it installs its shared promise.
			// Join that read, not row notifications (also sent for optimistic edits)
			// or the combined ready status (also reflects failures loading links).
			queueMicrotask(() => {
				if (get(entityLoadStatus) !== 'loading') return;
				void entities.load().then(() => retire(saved), () => {});
			});
		});
	}
	pending.update((changes) => [...changes, change]);
}

export const timelineActCount = derived([entities, savedChanges], ([$entities, changes]) => {
	const removed = new Set(changes.filter((change) => change.kind === 'delete').map((change) => change.id));
	return $entities.filter((entry) => entry.type === 'Act' && entry.parentId == null && !removed.has(entry.id)).length;
});

// Shared store reads cannot be cancelled here. Stop waiting so Retry and
// later refreshes (including stale delete prompts) can start a new read.
export function withRefreshLimit<T>(read: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('Timeline refresh timed out.')), 30_000);
	});
	return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

let refreshTail: Promise<void> = Promise.resolve();

/** Reload entities + intervals in mutation order. */
export function refreshTimelineStores(loadRanges = intervalsStore.load): Promise<void> {
	const request = refreshTail.then(async () => {
		// A replacement read can start while the status is already loading.
		const saved = get(pending);
		const snapshot = entities.refreshAfterMutation().then(() => retire(saved));
		const results = await withRefreshLimit(Promise.allSettled([snapshot, loadRanges()]));
		const failure = results.find((result) => result.status === 'rejected');
		if (failure?.status === 'rejected') throw failure.reason;
	});
	refreshTail = request.catch(() => {});
	return request;
}
