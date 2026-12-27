import { storyFetch } from '$lib/story-fetch.js';
import { failedWrites, missedReads, pendingRowEdits, rowWriteQueue, sharedList } from '$lib/stores/pending-writes.js';
import { SvelteMap } from 'svelte/reactivity';
import { fromStore, get, writable } from 'svelte/store';
import type { EntityType } from '$lib/server/db/schema.js';
import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
import { relationships } from '$lib/stores/relationships.js';
import { mapPlacements } from '$lib/stores/map-placements.js';
import { notesStore } from '$lib/stores/notes.js';
import { retireEntryDrafts, wikiDraft } from '$lib/util/pending-commit.js';

export const attachedTitles = new SvelteMap<string, { name: string; failed: boolean }>();
export function entryDraft(id: string) {
	const wiki = wikiDraft(entities, id), note = notesStore.drafts.get(id), attached = attachedTitles.get(id);
	if (wiki || note || attached) return { name: note?.name ?? attached?.name ?? wiki?.name };
}

export function retireDrafts(id: string) {
	retireEntryDrafts(entities, id);
	if (notesStore.drafts.has(id)) notesStore.clearDraft(id);
	if (attachedTitles.delete(id)) failedWrites.update(errors => errors.filter(f => f.retryKey !== `attached-title:${id}`));
}

export const deletionChecks = new SvelteMap<string, { readonly check?: () => Promise<void> }>();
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
	const pending = pendingRowEdits<Entity>();
	const list = sharedList<Entity>(replaceSnapshot, pending.refresh);
	const { subscribe, set, update } = list;
	const view = fromStore(list);
	// An incoming list can change the saved title without changing the draft.
	function confirmed(id: string): Readonly<Entity> | undefined {
		const visible = view.current.find((row) => row.id === id);
		return visible && structuredClone(pending.saved(id) ?? visible);
	}
	const deleting = new Set<string>();
	// A missing act alone cannot tell us which scenes moved. Keep checking through failed refreshes.
	const verifyScenes = new Set<string>();
	const enqueue = rowWriteQueue();
	let loadPromise: Promise<void> | null = null;
	let replacementPromise: Promise<void> | null = null;
	let mutationRefreshPromise: Promise<void> | null = null;
	// The workspace's refresh warning has a read-only Retry action. A saved
	// move or deletion must not turn into a failed write if a read fails.
	let snapshotStatus: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
	let relatedRefreshFailed = false;
	let relatedGeneration = 0;
	function setSnapshotStatus(status: typeof snapshotStatus) {
		snapshotStatus = status;
		entityLoadStatus.set(status === 'ready' && (relatedRefreshFailed || get(missedReads).size) ? 'error' : status);
	}
	missedReads.subscribe(() => setSnapshotStatus(snapshotStatus));
	async function refreshRelated() {
		const generation = ++relatedGeneration;
		const results = await Promise.allSettled([intervalsStore.load(), relationships.load()]);
		if (generation !== relatedGeneration) return;
		relatedRefreshFailed = results.some((result) => result.status === 'rejected');
		setSnapshotStatus(snapshotStatus);
	}

	function markMutationReady() {
		entitySnapshotReady.set(true);
		setSnapshotStatus('ready');
	}

	function bounded<T>(request: Promise<T>, controller?: AbortController) {
		let timer: ReturnType<typeof setTimeout>;
		const result = Promise.race([request, new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new Error(controller ? 'Saving took too long. Retry your edit in Wiki.' : 'Reloading entries took too long. Try again.'));
				controller?.abort();
			}, 30_000);
		})]);
		const clear = () => clearTimeout(timer);
		void result.then(clear, clear);
		return result;
	}

	function load({ fresh = false, rollback = false, replacement = false } = {}): Promise<void> {
		if (!replacement && replacementPromise) return replacementPromise;
		if (loadPromise && !fresh) return loadPromise;
		const checking = [...verifyScenes];
		setSnapshotStatus('loading');
		async function readRows() {
			const res = await storyFetch('/api/entities');
			if (!res.ok) throw new Error(`entities.load failed: ${res.status} ${await res.text()}`);
			return res.json();
		}
		const request = list.read(() => replacement ? bounded(readRows()) : readRows()).then(async () => {
			if (request !== loadPromise) return;
			loadPromise = null;
			for (const key of checking) {
				if (verifyScenes.delete(key) && !get(list).some(row => row.id === key)) retireDrafts(key);
			}
			markMutationReady();
			if (!fresh) {
				const retry = [...get(missedReads)].filter((read) => read !== replaceSnapshot);
				if (relatedRefreshFailed) retry.push(refreshRelated);
				await Promise.allSettled(retry.map((read) => read()));
			}
		}, (error) => {
			if (request === loadPromise) {
				loadPromise = null;
				setSnapshotStatus('error');
			}
			throw error;
		});
		loadPromise = request;
		return request;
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
	/** Notes asks for a fresh list after applying its receipt. Preserve any
	 * EntityDetail write answered while queued reads were settling. */
	async function applyNoteMutation(mutation: { saved: Entity } | { deletedId: string }) {
		const changed = await list.observe(async (changed) => {
			await Promise.allSettled([loadPromise, replacementPromise, mutationRefreshPromise]);
			return changed;
		});
		markMutationReady();
		if ('saved' in mutation) {
			if (changed.has(mutation.saved.id) || changed.has(`edit:${mutation.saved.id}`)) return;
			const row = pending.refresh(mutation.saved);
			list.protect(row.id);
			update((all) => all.some((e) => e.id === row.id)
				? all.map((e) => e.id === row.id ? row : e) : [...all, row]);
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
			for (const id of deleted) list.remove(id);
			return all.filter((entity) => !deleted.has(entity.id));
		});
	}

	function installCreations(created: Entity[], removed: ReadonlySet<string>): boolean {
		const current = get({ subscribe });
		const existing = new Set(current.map((row) => row.id));
		// A refresh may already have shown the new entry and allowed an edit
		// or deletion. Its POST response predates either of those actions.
		const added = created.filter((row) => !existing.has(row.id) && !removed.has(row.id) && !deleting.has(row.id));
		for (const row of created) list.protect(row.id);
		if (added.length) set([...current, ...added]);
		markMutationReady();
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

		const finish = list.begin();
		let siblings = false;
		return list.observe(async (removed) => {
			const res = await storyFetch('/api/entities', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			}, { retryKey: options?.retryKey });
			if (!res.ok) throw new Error(await res.text(), { cause: res.status });
			const created: Entity = await res.json();
			if (created.type === 'Note' || options?.notes?.length) notesStore.invalidateEntries();
			siblings = installCreations([created], removed);
			if (options?.notes?.length) {
				// The response is the confirmed character, not its newly attached notes.
				// A failed refresh must not invite a second POST for an already saved draft.
				siblings = true;
				void relationships.load().catch(() => {});
			}
			return created;
		}).finally(() => finish(siblings));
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
		const finish = list.begin();
		let siblings = false;
		return list.observe(async (removed) => {
			const res = await storyFetch('/api/entities/batch', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ entities: items })
			});
			if (!res.ok) throw new Error(await res.text(), { cause: res.status });
			const created: Entity[] = await res.json();
			if (created.some((entity) => entity.type === 'Note')) notesStore.invalidateEntries();
			siblings = installCreations(created, removed);
			return created;
		}).finally(() => finish(siblings));
	}

	type Expected = { name?: string; data?: Record<string, string | null> };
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
		retryKey?: string,
		dataKeys?: readonly string[],
		expected?: Expected | Promise<Expected>
	): Promise<Entity> {
		if (deletionChecks.has(id)) throw new Error("Couldn't confirm the deletion. Check again before editing.");
		const finish = list.begin(id);
		const optimistic: Partial<Entity> = {
			...(patch.name !== undefined ? { name: patch.name } : {}),
			...(patch.data !== undefined ? { data: patch.data as Entity['data'] } : {}),
			...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
			...(patch.position !== undefined ? { position: patch.position } : {})
		};
		const edit = pending.queue(get({ subscribe }).find((row) => row.id === id), optimistic, dataKeys);
		update((all) => all.map((row) => row.id === id ? { ...row, ...edit.optimistic } : row));

		let conflict = false;
		const controller = expected && new AbortController();
		const run = enqueue(id, async () => {
			const base = expected && await expected;
			const body = { ...edit.body(), expected: base };
			const request = storyFetch(`/api/entities/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body), signal: controller?.signal
			}, { retryKey, fields: edit.fields, required: !expected }).then(async res => {
				conflict = !!expected && res.status === 409;
				if (!res.ok && !conflict) throw new Error(expected ? 'Could not save this entry. Retry in Wiki.' : await res.text());
				return (await res.json()) as Entity;
			});
			// Text editors track the whole save per field, not just receipt of headers.
			return controller ? bounded(request, controller) : request;
		});

		let updated: Entity | undefined;
		try {
			updated = await run;
			if (updated.type === 'Note') notesStore.invalidateEntries();
			if (conflict) throw Object.assign(new Error('This entry changed elsewhere.'), { current: updated });
		} finally {
			const visible = edit.finish(updated);
			if (visible) update((all) => all.map((row) => row.id === id ? visible : row));
			const recovery = finish(!updated && !edit.queued());
			// A refused text edit is already rolled back. Its list refresh is not a write.
			if (!updated && !expected) await recovery;
		}
		// A structural edit recomputes bars and scene-anchored links even
		// when the writer immediately follows it with a rename.
		if ((patch.position !== undefined || patch.parentId !== undefined) &&
			(updated.type === 'Act' || updated.type === 'Scene')) {
			await list.beforeRelatedRead(id);
			await refreshRelated();
		}
		return updated;
	}

	async function deleteEntity(id: string): Promise<void> {
		const current = get({ subscribe });
		const index = current.findIndex((entity) => entity.id === id);
		const finish = list.begin(id);
		deleting.add(id);
		const removed = current[index];
		update((all) => all.filter((e) => e.id !== id));
		try {
			const res = await storyFetch(`/api/entities/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await res.text());
		} catch (err) {
			deleting.delete(id);
			if (removed) update((all) => all.some((row) => row.id === id) ? all : [
				...all.slice(0, index), removed, ...all.slice(index)
			]);
			await finish(true);
			throw err;
		}
		deleting.delete(id);
		await confirmRemoval(id, removed?.type, { finish });
	}

	function confirmRemoval(id: string, type: EntityType | undefined, { scenes = [], moveTo, finish, verify = [] }: {
		scenes?: string[]; verify?: string[]; moveTo?: string; finish?: () => void;
	}) {
		const gone = new Set(moveTo ? [id] : [id, ...scenes]);
		// Fence reads and dependent POSTs started before the deletion.
		for (const key of gone) {
			list.remove(key);
			retireDrafts(key);
			intervalsStore.removeEntity(key);
			relationships.removeEntity(key);
			mapPlacements.removeEntity(key);
		}
		if (moveTo) for (const key of scenes) list.protect(key);
		if (type === 'Note') { notesStore.removeLocalEntry(id); notesStore.invalidateEntries(); }
		if (finish) finish();
		else {
			update(rows => rows.filter(row => !gone.has(row.id)).map(row =>
				moveTo && row.parentId === id && row.type === 'Scene' ? { ...row, parentId: moveTo } : row));
			for (const key of verify) verifyScenes.add(key);
			if (type === 'Act') void refreshAfterMutation().catch(() => {});
		}
		return refreshRelated();
	}

	return { subscribe, waitForSave: (id: string) => enqueue(id, async () => {}), confirmed, load, refreshAfterMutation, applyNoteMutation, createEntity, createEntities, updateEntity, deleteEntity, confirmRemoval };
}

export const entities = createEntityStore();
