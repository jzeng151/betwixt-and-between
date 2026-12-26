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

// Follow reads started by any window, including Story Player.
export function showSavedChange(change: SavedChange) {
	if (!get(pending).length) {
		let readCount = 0;
		let before = get(entities);
		const stopStatus = entityLoadStatus.subscribe((status) => {
			readCount = status === 'loading' ? get(pending).length : 0;
			if (readCount) before = get(entities);
		});
		// A full entity list is published before related reads (such as links)
		// report their own failures. Do not wait for the combined ready status.
		const stopRows = entities.subscribe((rows) => {
			if (!readCount) return;
			// Optimistic edits to an unrelated row reuse the original objects.
			const ids = new Set(get(pending).slice(0, readCount).map((edit) => edit.id));
			if (rows.some(row => ids.has(row.id) && before.includes(row))) return;
			pending.update((changes) => changes.slice(readCount));
			readCount = 0;
			if (!get(pending).length) {
				stopStatus();
				stopRows();
			}
		});
	}
	pending.update((changes) => [...changes, change]);
}

export const timelineActCount = derived([entities, savedChanges], ([$entities, changes]) => {
	const removed = new Set(changes.filter((change) => change.kind === 'delete').map((change) => change.id));
	return $entities.filter((entry) => entry.type === 'Act' && entry.parentId == null && !removed.has(entry.id)).length;
});

let refreshTail: Promise<void> = Promise.resolve();

/** Reload entities + intervals in mutation order. */
export function refreshTimelineStores(loadRanges = intervalsStore.load): Promise<void> {
	const request = refreshTail.then(async () => {
		const results = await Promise.allSettled([entities.refreshAfterMutation(), loadRanges()]);
		const failure = results.find((result) => result.status === 'rejected');
		if (failure?.status === 'rejected') throw failure.reason;
	});
	refreshTail = request.catch(() => {});
	return request;
}
