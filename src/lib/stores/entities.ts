import { storyFetch } from '$lib/story-fetch.js';
import { missedReads, pendingRowEdits, rowWriteQueue, sharedList } from '$lib/stores/pending-writes.js';
import { fromStore, get, writable } from 'svelte/store';
import type { EntityType } from '$lib/server/db/schema.js';
import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
import { relationships } from '$lib/stores/relationships.js';
import { mapPlacements } from '$lib/stores/map-placements.js';
import { notesStore } from '$lib/stores/notes.js';

export const entityLoadStatus = writable<'idle' | 'loading' | 'ready' | 'error'>('idle');
export const entitySnapshotReady = writable(false);

export class CharacterRefreshFailed extends Error {}

export type ExpectedText = string | [string, string];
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
		setSnapshotStatus('loading');
		async function readRows() {
			const res = await storyFetch('/api/entities');
			if (!res.ok) throw new Error(`entities.load failed: ${res.status} ${await res.text()}`);
			return res.json();
		}
		const request = list.read(() => replacement ? bounded(readRows()) : readRows()).then(async () => {
			if (request !== loadPromise) return;
			loadPromise = null;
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
		let compared = false;
		const result = await list.observe(async (removed) => {
			const res = await storyFetch('/api/entities', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			}, { retryKey: options?.retryKey });
			if (!res.ok) throw new Error(await res.text(), { cause: res.status });
			const created: Entity = await res.json();
			if (created.type === 'Note' || options?.notes?.length) notesStore.invalidateEntries();
			compared = !!options?.draftId && get({ subscribe }).some(row => row.id === created.id);
			siblings = installCreations([created], removed);
			if (options?.notes?.length) {
				// The response is the confirmed character, not its newly attached notes.
				// A failed refresh must not invite a second POST for an already saved draft.
				siblings = true;
				void relationships.load().catch(() => {});
			}
			return created;
		}).finally(() => finish(siblings));
		if (compared) {
			// The saved window can receive edits while the POST reply is travelling.
			// Request a fresh list after those edits, not a read already in flight.
			try {
				await enqueue(result.id, replaceSnapshot);
			} catch (cause) {
				throw new CharacterRefreshFailed("Character saved, but we couldn't refresh the saved window.", { cause });
			}
		}
		return result;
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

	type Expected = { name?: ExpectedText; data?: Record<string, ExpectedText | null> };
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
		expected?: Expected | Promise<Expected>,
		split?: (current: Entity, guards: NonNullable<Expected['data']>) => string[]
	): Promise<Entity & { unchanged?: string[] }> {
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
		let waitForRefresh = !expected;
		const controller = expected && new AbortController();
		function send(body: unknown) {
			const request = storyFetch(`/api/entities/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body), signal: controller?.signal
			}, { retryKey, fields: edit.fields, required: !expected }).then(async res => {
				conflict = !!expected && res.status === 409;
				if (res.status === 404) waitForRefresh = true;
				if (!res.ok && !conflict) throw Object.assign(new Error(expected ? 'Could not save this entry. Retry in Wiki.' : await res.text()), { status: res.status });
				const row = await res.json();
				if (expected && (row?.id !== id || typeof row.name !== 'string' || !row.data || typeof row.data !== 'object' ||
					(conflict && split && (Array.isArray(row.data) || row.unchanged !== undefined || row.type !== pending.saved(id)?.type)) ||
					(row.unchanged !== undefined && !Array.isArray(row.unchanged)))) throw new Error('Incomplete save reply.');
				return row as Entity;
			});
			// Text editors track the whole save per field, not just receipt of headers.
			return controller ? bounded(request, controller) : request;
		}
		// Keep every subset inside this row's queue slot: another submission
		// may already be queued waiting for these fields to settle.
		const run = enqueue(id, async () => {
			const base = expected && await expected;
			let guards = base?.data;
			const body = edit.body();
			const subset = <T>(data: Record<string, T>, keys: string[]) => Object.fromEntries(keys.map(k => [k, data[k]]));
			if (split && guards && Object.keys(guards).length !== dataKeys?.length) {
				const keys = Object.keys(guards);
				if (!keys.length) throw Object.assign(new Error('This entry changed elsewhere.'), { current: confirmed(id) });
				body.data = subset(body.data!, keys);
			}
			let result = await send({ ...body, expected: base, fields: expected ? undefined : dataKeys });
			while (conflict && split && guards && Object.keys(guards).length > 1 && !deleting.has(id) && confirmed(id)) {
				const keys = split(result, guards);
				if (!keys.length || keys.length >= Object.keys(guards).length) break;
				pending.refresh(result);
				list.protect(id);
				guards = subset(guards, keys);
				result = await send({ data: subset(edit.body().data!, keys), expected: { data: guards } });
			}
			return result;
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
			// Only a missing row needs the recovery read before Done checks for unsaved notes.
			if (!updated && waitForRefresh) await recovery;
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
		// An act disappearing tells open maps to reload their dated history.
		const remove = () => update((all) => all.filter((e) => e.id !== id));
		if (removed?.type !== 'Act') remove();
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
		if (removed?.type === 'Act') remove();
		list.remove(id);
		// The server cascades the delete even if a dependent POST response
		// has not arrived yet. A later refresh alone cannot fence that reply.
		intervalsStore.removeEntity(id);
		relationships.removeEntity(id);
		mapPlacements.removeEntity(id);
		if (removed?.type === 'Note') notesStore.invalidateEntries();
		void finish();
		await refreshRelated();
	}

	return { subscribe, confirmed, load, refreshAfterMutation, applyNoteMutation, createEntity, createEntities, updateEntity, deleteEntity };
}

export const entities = createEntityStore();
