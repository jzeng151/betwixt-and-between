import { storyFetch } from '$lib/story-fetch.js';
import { newerRow, pendingRowEdits, removalHistory, rowWriteQueue } from '$lib/stores/pending-writes.js';
import { get, writable } from 'svelte/store';
import type { EntityType } from '$lib/server/db/schema.js';
import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
import { relationships } from '$lib/stores/relationships.js';
import { mapPlacements } from '$lib/stores/map-placements.js';
import { notesStore } from '$lib/stores/notes.js';

export const entityLoadStatus = writable<'idle' | 'loading' | 'ready' | 'error'>('idle');
export const entitySnapshotReady = writable(false);

export type Entity = {
	id: string;
	type: EntityType;
	name: string;
	// jsonb on the server (T8a port). Object shape — no JSON.parse at the
	// boundary anymore. Field schema varies by entity type (Act has goal /
	// stakes / turning point; Event has outcome; Scene has sensory anchor;
	// etc.) — narrowing to a tagged union is a future polish.
	data: Record<string, unknown>;
	parentId: string | null;
	position: number | null;
	createdAt: string | Date;
	updatedAt: string | Date;
};

function createEntityStore() {
	const { subscribe, set, update } = writable<Entity[]>([]);
	let loadPromise: Promise<void> | null = null;
	let rollbackPromise: Promise<void> | null = null;
	let replacementPromise: Promise<void> | null = null;
	let mutationRefreshPromise: Promise<void> | null = null;
	let loadGeneration = 0;
	let published = 0;
	// The workspace's refresh warning has a read-only Retry action. A saved
	// move or deletion must not turn into a failed write if a read fails.
	let snapshotStatus: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
	let relatedRefreshFailed = false;
	let relatedGeneration = 0;
	function setSnapshotStatus(status: typeof snapshotStatus) {
		snapshotStatus = status;
		entityLoadStatus.set(status === 'ready' && relatedRefreshFailed ? 'error' : status);
	}
	async function refreshRelated() {
		const generation = ++relatedGeneration;
		const results = await Promise.allSettled([intervalsStore.load(), relationships.load()]);
		if (generation !== relatedGeneration) return;
		relatedRefreshFailed = results.some((result) => result.status === 'rejected');
		setSnapshotStatus(snapshotStatus);
	}

	// Per-entity update sequence. updateEntity applies an optimistic merge then
	// installs the PATCH response; without sequencing, two edits to the same row
	// racing on the wire can land out of order — e.g. a style save and an
	// adjacent is_asset toggle both send full `data`, and a slow earlier
	// response reinstalls a server row missing the other edit's field until a
	// reload (Codex P2, PR #59). Track the newest in-flight seq per id and only
	// apply the server row / roll back if our call is still the latest for it.
	let updateSeq = 0;
	const latestUpdate = new Map<string, number>();
	const pending = pendingRowEdits<Entity>();
	const removals = removalHistory();
	const deleting = new Set<string>();
	const enqueue = rowWriteQueue();
	function invalidateLoadAfterMutation() {
		loadGeneration++;
		loadPromise = null;
		setSnapshotStatus(get(entitySnapshotReady) ? 'ready' : 'idle');
	}
	function markMutationReady() {
		invalidateLoadAfterMutation();
		entitySnapshotReady.set(true);
		setSnapshotStatus('ready');
	}

	function load({ fresh = false, rollback = false, replacement = false }: {
		fresh?: boolean;
		rollback?: boolean;
		replacement?: boolean;
	} = {}): Promise<void> {
		if (fresh && !rollback && rollbackPromise) {
			return rollbackPromise.catch(() => {}).then(() => load({ fresh: true, replacement }));
		}
		if (fresh && !replacement && replacementPromise) return replacementPromise;
		if (loadPromise && !fresh) return loadPromise;
		const generation = ++loadGeneration;
		setSnapshotStatus('loading');
		const request = (async () => {
			const res = await storyFetch('/api/entities');
			if (!res.ok) throw new Error(`entities.load failed: ${res.status} ${await res.text()}`);
			const data: Entity[] = await res.json();
			if (generation !== loadGeneration) return;
			// Editors build the next full data object from this snapshot. Keep
			// submitted fields visible while accepting unrelated server changes.
			published = generation;
			const current = new Map(get({ subscribe }).map((row) => [row.id, row]));
			set(data.map((row) => pending.refresh(row, current.get(row.id))));
			// A rollback must not reuse this already published snapshot while
			// Retry waits for interval and relationship reads.
			if (generation === loadGeneration) loadPromise = null;
			entitySnapshotReady.set(true);
			if (!fresh && relatedRefreshFailed) await refreshRelated();
			if (generation === loadGeneration) setSnapshotStatus('ready');
		})().catch((error) => {
			if (generation === loadGeneration) setSnapshotStatus('error');
			throw error;
		});
		loadPromise = request;
		return request.finally(() => {
			if (loadPromise === request) loadPromise = null;
		});
	}
	function rollbackSnapshot(): Promise<void> {
		if (rollbackPromise) return rollbackPromise;
		const request = loadPromise ?? load({ fresh: true, rollback: true });
		const pending = request.finally(() => {
			if (rollbackPromise === pending) rollbackPromise = null;
		});
		rollbackPromise = pending;
		return pending;
	}
	function replaceSnapshot(): Promise<void> {
		const request = load({ fresh: true, replacement: true });
		const pending = request.finally(() => {
			if (replacementPromise === pending) replacementPromise = null;
		});
		replacementPromise = pending;
		return pending;
	}
	function refreshAfterMutation(): Promise<void> {
		if (!replacementPromise) return replaceSnapshot();
		if (mutationRefreshPromise) return mutationRefreshPromise;
		const request = replacementPromise.catch(() => {}).then(replaceSnapshot);
		const pending = request.finally(() => {
			if (mutationRefreshPromise === pending) mutationRefreshPromise = null;
		});
		mutationRefreshPromise = pending;
		return pending;
	}
	async function settleSnapshotBeforeCreate(): Promise<boolean> {
		const pendingRollback = rollbackPromise;
		let needsFreshSnapshot = loadPromise !== null && !pendingRollback;
		if (pendingRollback) await pendingRollback.catch(() => { needsFreshSnapshot = true; });
		const pendingReplacement = replacementPromise;
		if (pendingReplacement) {
			needsFreshSnapshot = true;
			await pendingReplacement.catch(() => {});
		}
		if (loadPromise) needsFreshSnapshot = true;
		markMutationReady();
		return needsFreshSnapshot;
	}
	async function settleSnapshotBeforeMutation(): Promise<boolean> {
		const pendingGeneration = loadGeneration;
		let needsFreshSnapshot = false;
		if (rollbackPromise) await rollbackPromise.catch(() => { needsFreshSnapshot = true; });
		while (replacementPromise) {
			needsFreshSnapshot = true;
			await replacementPromise.catch(() => {});
		}
		if (pendingGeneration !== loadGeneration) needsFreshSnapshot = true;
		invalidateLoadAfterMutation();
		return needsFreshSnapshot;
	}
	function upsertEntities(created: Entity[]) {
		const byId = new Map(created.map((entity) => [entity.id, entity]));
		update((all) => {
			const existing = new Set(all.map((entity) => entity.id));
			return [
				...all.map((entity) => byId.get(entity.id) ?? entity),
				...created.filter((entity) => !existing.has(entity.id))
			];
		});
	}

	/** Install confirmed Notes endpoint writes before their best-effort full refresh. */
	async function applyNoteMutation(mutation: { saved: Entity } | { deletedId: string }) {
		// Keep unrelated entities from a pending full snapshot, then overlay the confirmed write.
		while (loadPromise || rollbackPromise || replacementPromise || mutationRefreshPromise) {
			await Promise.allSettled([loadPromise, rollbackPromise, replacementPromise, mutationRefreshPromise]);
		}
		markMutationReady();
		if ('saved' in mutation) {
			const current = get({ subscribe }).find((entity) => entity.id === mutation.saved.id);
			// Another editor may have saved this note while its earlier response waited for a snapshot.
			if (current && new Date(current.updatedAt).getTime() > new Date(mutation.saved.updatedAt).getTime()) return;
			upsertEntities([mutation.saved]);
			return;
		}
		update((all) => {
			// The parent_id foreign key cascades through folders and any nested descendants.
			const deleted = new Set([mutation.deletedId]);
			let previousSize: number;
			do {
				previousSize = deleted.size;
				for (const entity of all) {
					if (entity.parentId && deleted.has(entity.parentId)) deleted.add(entity.id);
				}
			} while (deleted.size !== previousSize);
			for (const id of deleted) removals.record(id);
			return all.filter((entity) => !deleted.has(entity.id));
		});
	}

	function installCreations(created: Entity[], removed: ReadonlySet<string>): boolean {
		const current = get({ subscribe });
		const existing = new Set(current.map((row) => row.id));
		// A refresh may already have shown the new entry and allowed an edit
		// or deletion. Its POST response predates either of those actions.
		const added = created.filter((row) => !existing.has(row.id) && !removed.has(row.id) && !deleting.has(row.id));
		if (added.length) set([...current, ...added]);
		// Only pre-existing siblings can have stale positions. The first act
		// or the first scenes in an empty act need no extra read.
		const ids = new Set(created.map((row) => row.id));
		const parents = new Set(created.filter((row) => row.type === 'Scene').map((row) => row.parentId));
		const addedAct = created.some((row) => row.type === 'Act');
		return current.some((row) => !ids.has(row.id) && (
			(addedAct && row.type === 'Act') || (row.type === 'Scene' && parents.has(row.parentId))
		));
	}

	/**
	 * Create an entity. Locked 2026-04-29 in /plan-eng-review (D19/Issue 13A) —
	 * options form takes `{data, parentId, position}`. The 2-arg form
	 * `createEntity(type, name)` stays backward-compatible.
	 */
	async function createEntity(
		type: EntityType,
		name: string,
		options?: {
			data?: unknown;
			parentId?: string | null;
			position?: number | null;
			notes?: Array<{ name: string; body: string }>;
			draftId?: string;
			retryKey?: symbol;
		}
	): Promise<Entity> {
		const body: Record<string, unknown> = { type, name };
		if (options?.draftId !== undefined) body.draftId = options.draftId;
		if (options?.data !== undefined) body.data = options.data;
		if (options?.notes?.length) body.notes = options.notes;
		if (options?.parentId !== undefined) body.parentId = options.parentId;
		if (options?.position !== undefined) body.position = options.position;

		return removals.during(async (removed) => {
			const res = await storyFetch('/api/entities', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			}, { retryKey: options?.retryKey });
			if (!res.ok) throw new Error(await res.text());
			const created: Entity = await res.json();
			const needsFreshSnapshot = await settleSnapshotBeforeCreate();
			if (created.type === 'Note' || options?.notes?.length) notesStore.invalidateEntries();
			const refreshSiblings = installCreations([created], removed);
			if (options?.notes?.length) {
				// The response is the confirmed character, not its newly attached notes.
				// A failed refresh must not invite a second POST for an already saved draft.
				void Promise.allSettled([refreshAfterMutation(), relationships.load()]);
			} else if (needsFreshSnapshot || refreshSiblings) {
				entitySnapshotReady.set(true);
				await replaceSnapshot().catch(() => {});
			}
			return created;
		});
	}

	/**
	 * Atomic multi-entity create via /api/entities/batch (D21/Issue 20A).
	 * Used by break-into-scenes and any future bulk-create flow. All-or-nothing
	 * server-side; on success, all created entities are appended to the store
	 * in one update().
	 */
	async function createEntities(
		items: Array<{
			type: EntityType;
			name: string;
			data?: unknown;
			parentId?: string | null;
			position?: number | null;
		}>
	): Promise<Entity[]> {
		return removals.during(async (removed) => {
			const res = await storyFetch('/api/entities/batch', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ entities: items })
			});
			if (!res.ok) throw new Error(await res.text());
			const created: Entity[] = await res.json();
			const needsFreshSnapshot = await settleSnapshotBeforeCreate();
			if (created.some((entity) => entity.type === 'Note')) notesStore.invalidateEntries();
			const refreshSiblings = installCreations(created, removed);
			if (needsFreshSnapshot || refreshSiblings) {
				entitySnapshotReady.set(true);
				await replaceSnapshot().catch(() => {});
			}
			return created;
		});
	}

	/**
	 * Patch an entity. Locked 2026-04-29 — patch type now accepts
	 * `parentId` and `position` (D19/Issue 13A). Optimistic update applies
	 * all fields immediately; rollback via load() on !res.ok.
	 */
	async function updateEntity(
		id: string,
		patch: {
			name?: string;
			data?: unknown;
			parentId?: string | null;
			position?: number;
		},
		retryKey?: string
	): Promise<Entity> {
		const seq = ++updateSeq;
		latestUpdate.set(id, seq);
		const optimistic: Partial<Entity> = {
			...(patch.name !== undefined ? { name: patch.name } : {}),
			...(patch.data !== undefined ? { data: patch.data as Entity['data'] } : {}),
			...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
			...(patch.position !== undefined ? { position: patch.position } : {})
		};
		const edit = pending.queue(get({ subscribe }).find((row) => row.id === id), optimistic);
		update((all) => all.map((row) => row.id === id ? { ...row, ...optimistic } : row));

		let sentAfter = loadGeneration;
		const run = enqueue(id, async () => {
			sentAfter = loadGeneration;
			const res = await storyFetch(`/api/entities/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(edit.body())
			}, { retryKey });
			if (!res.ok) throw new Error(await res.text());
			return (await res.json()) as Entity;
		});

		let updated: Entity;
		try {
			updated = await run;
			if (updated.type === 'Note') notesStore.invalidateEntries();
		} catch (err) {
			const restored = edit.finish();
			if (restored) update((rows) => rows.map((row) => row.id === id ? restored : row));
			// Only roll back via load() if a newer edit hasn't superseded ours —
			// otherwise the reload would discard the newer optimistic value too.
			if (latestUpdate.get(id) === seq) {
				latestUpdate.delete(id);
				await rollbackSnapshot();
			}
			throw err;
		}
		// Advance the base before the next queued PATCH can read it, even if
		// a structural refresh still has to settle before publishing this row.
		const confirmed = edit.finish(updated, sentAfter < published) ?? updated;
		// Do not invalidate a later background read: it can contain edits
		// committed in another tab after this request was sent.
		const laterRead = sentAfter < loadGeneration && loadPromise && !rollbackPromise && !replacementPromise;
		const needsFreshSnapshot = laterRead ? false : await settleSnapshotBeforeMutation();
		// Whether THIS patch was a structural Act/Scene change that the server
		// recomputes interval bounds for. Captured before the supersede check so a
		// later non-structural edit (e.g. a rename) can't make us skip the refresh.
		const wasStructural =
			(patch.position !== undefined || patch.parentId !== undefined) &&
			(updated.type === 'Act' || updated.type === 'Scene');

		// If a newer edit to this row was issued meanwhile, don't install our
		// server row (it would clobber the newer optimistic value). But still
		// refresh intervals if our patch was structural — the server already
		// recomputed bounds, and the superseding edit (a rename) won't have, so
		// the timeline would otherwise stay stale until a full reload (Codex P2).
		if (latestUpdate.get(id) !== seq) {
			// Safe to load even if the superseding edit also refreshes: intervals
			// is a global store with its own loadToken, so concurrent loads can't
			// clobber a newer view and the latest response wins. Worst case is one
			// redundant fetch when two structural edits race — never stale data.
			// Relationships ride along: the server recomputes scene-anchored
			// caused_by start/end positions on a scene-within-act mutation too
			// (Slice 5 PR-D), and the graph click-to-jump reads $relationships,
			// so a stale store would jump to the old scene fraction (Codex P2).
			const replacement = needsFreshSnapshot ? replaceSnapshot().catch(() => {}) : null;
			if (wasStructural) await refreshRelated();
			if (replacement) await replacement;
			return updated;
		}
		latestUpdate.delete(id);
		update((all) => all.map((e) => (e.id === id ? newerRow(e, confirmed) : e)));
		if (needsFreshSnapshot) await replaceSnapshot().catch(() => {});
		// Position/parentId changes on Act/Scene cascade to intervals on the
		// server (sibling reorder + recompute, or scene cross-act move) AND to
		// scene-anchored relationship positions (Slice 5 PR-D). Keep both stores
		// in sync so the timeline bars and the graph click-to-jump agree.
		if (wasStructural) {
			await refreshRelated();
		}
		return updated;
	}

	async function deleteEntity(id: string): Promise<void> {
		const current = get({ subscribe });
		const index = current.findIndex((entity) => entity.id === id);
		deleting.add(id);
		const removed = current[index];
		update((all) => all.filter((e) => e.id !== id));
		try {
			const res = await storyFetch(`/api/entities/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await res.text());
		} catch (err) {
			deleting.delete(id);
			// Offline, the rollback read can fail too. Restore just this row,
			// without overwriting changes made while the delete was pending.
			await rollbackSnapshot().catch(() => {
				if (!removed) return;
				update((all) => all.some((row) => row.id === id) ? all : [
					...all.slice(0, index), removed, ...all.slice(index)
				]);
			});
			throw err;
		}
		deleting.delete(id);
		removals.record(id);
		// The server cascades the delete even if a dependent POST response
		// has not arrived yet. A later refresh alone cannot fence that reply.
		intervalsStore.removeEntity(id);
		relationships.removeEntity(id);
		mapPlacements.removeEntity(id);
		if (removed?.type === 'Note') notesStore.invalidateEntries();
		const needsFreshSnapshot = await settleSnapshotBeforeMutation();
		update((all) => all.filter((e) => e.id !== id));
		if (needsFreshSnapshot) await replaceSnapshot().catch(() => {});
		// Server-side delete cascades to intervals (entity_id / start_act_id /
		// end_act_id are all CASCADE) and recomputes survivor positions for
		// Act/Scene deletes. It also cascade-deletes relationships on an endpoint
		// delete and recomputes / re-anchors scene-scoped relationship positions
		// on an Act delete (incl. ?moveScenesTo). Both stores are separate
		// writables, so reload both — otherwise survivor bars render at pre-delete
		// positions and the graph keeps phantom or stale-positioned edges.
		await refreshRelated();
	}

	return { subscribe, load, refreshAfterMutation, applyNoteMutation, createEntity, createEntities, updateEntity, deleteEntity };
}

export const entities = createEntityStore();
