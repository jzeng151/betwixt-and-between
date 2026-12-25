/** Drafts and queued saves drain before navigation changes their context.
 * Story switching requires every commit to succeed before leaving the document. */

import { SvelteMap } from 'svelte/reactivity';
import { get } from 'svelte/store';
import type { editorEntities } from '$lib/features/character/character-draft.js';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';

export interface EditableFieldHandle {
	/** Commits the current draft (if dirty) to the entity store and
	 *  resolves once the PATCH settles. No-op if draft is clean. Errors
	 *  bubble — caller chooses whether to await or fire-and-forget. */
	commitNow: () => Promise<void>;
}

const REGISTRY = new Set<EditableFieldHandle>();

export function registerDirtyField(handle: EditableFieldHandle): void {
	REGISTRY.add(handle);
}

export function unregisterDirtyField(handle: EditableFieldHandle): void {
	REGISTRY.delete(handle);
}

// Drafts belong to this document, not the lifetime of a particular Wiki window.
interface Draft {
	value: string;
	owner: EditableFieldHandle & {
		entities: EntityStore;
		id: string;
		field?: string;
		name: string;
		cancel: () => void;
	};
	failedValue?: string;
	saving?: Promise<void>;
}
const drafts = new SvelteMap<string, Draft>();
// Cancelling new typing must not cancel an earlier, already submitted save.
const submitted = new Map<string, Draft>();

function warnAboutDrafts(event: BeforeUnloadEvent) {
	event.preventDefault();
	event.returnValue = '';
}

function setDraft(key: string, next?: Draft) {
	const previous = drafts.get(key);
	if (previous) unregisterDirtyField(previous.owner);
	if (next) {
		drafts.set(key, next);
		registerDirtyField(next.owner);
	} else {
		drafts.delete(key);
	}
	if (typeof window !== 'undefined') {
		if (drafts.size) window.addEventListener('beforeunload', warnAboutDrafts);
		else window.removeEventListener('beforeunload', warnAboutDrafts);
	}
}

type EntityStore = ReturnType<typeof editorEntities>;
const storeIds = new WeakMap<EntityStore, number>();
let nextStoreId = 0;

// A new character keeps its draft ID when it becomes a saved entry.
function entryKey(entities: EntityStore, id: string) {
	if (!storeIds.has(entities)) storeIds.set(entities, ++nextStoreId);
	return `${storeIds.get(entities)}:entity:${id}:`;
}

export function retireEntryDrafts(entities: EntityStore, id: string) {
	for (const [key, { owner }] of drafts) {
		if (owner.entities !== entities || owner.id !== id) continue;
		submitted.delete(key);
		owner.cancel();
	}
}

// A missing row alone isn't evidence of deletion. Keep the text reachable
// even when the last snapshot no longer has an editor to show it in.
export function missingEntryDrafts(entities: EntityStore, rows: { id: string }[]) {
	return [...drafts.values()].filter(({ owner, saving }) =>
		owner.entities === entities && !saving && !rows.some(row => row.id === owner.id)
	);
}

export function entityField(entities: EntityStore, id: string, field?: string) {
	const suffix = field === undefined ? 'name' : `data:${field}`;
	const key = entryKey(entities, id) + suffix;
	const retryKey = `entity:${id}:${suffix}`;
	const owner = { entities, id, field, name: '', commitNow, cancel };

	async function write(value: string) {
		// Read siblings at dispatch, even for a retry after the editor has closed.
		const entity = get(entities).find(row => row.id === id);
		if (!entity) throw new Error('Could not find an entry. Open Wiki and choose All entries to recover or discard your draft.');
		if (field === undefined) {
			const name = value.trim();
			if (name) await entities.updateEntity(id, { name }, retryKey);
		} else {
			await entities.updateEntity(id, { data: { ...entity.data, [field]: value } }, retryKey);
		}
	}

	async function commitNow() {
		const draft = drafts.get(key);
		if (!draft || draft.saving) return draft?.saving;
		const attempt = { owner: draft.owner, value: draft.value, saving: write(draft.value) };
		submitted.set(key, attempt);
		setDraft(key, attempt);
		try {
			await attempt.saving;
			if (drafts.get(key) === attempt) setDraft(key);
		} catch (error) {
			// A PATCH can finish after its entry was successfully deleted.
			if (!drafts.has(key)) {
				cancel();
				return;
			}
			if (drafts.get(key) === attempt) setDraft(key, { ...draft, failedValue: attempt.value });
			throw error;
		} finally {
			if (submitted.get(key) === attempt) submitted.delete(key);
		}
	}

	function cancel() {
		setDraft(key, submitted.get(key));
		if (submitted.has(key) || 'id' in entities) return;
		failedWrites.update(errors => errors.filter(failure => failure.retryKey !== retryKey));
	}

	return {
		get draft() { return drafts.get(key); },
		get failed() {
			const draft = drafts.get(key);
			return draft && draft.failedValue === draft.value;
		},
		edit(value: string, current: string) {
			// When the rollback read fails, the store still shows the rejected edit.
			owner.name ||= get(entities).find(row => row.id === id)?.name ?? '';
			const failedValue = drafts.get(key)?.failedValue;
			if (value === current && value !== failedValue) cancel();
			else setDraft(key, { owner, value, failedValue });
		},
		cancel,
		save(retry = false) {
			const draft = drafts.get(key);
			if (!draft || (!retry && (draft.failedValue === draft.value || draft.owner !== owner))) return;
			// Sign-out must wait for failure handling as well as the request.
			void trackWrite(commitNow().catch(() => {}));
		}
	};
}

/** Entity-link navigation tolerates failures; story switching requires success. */
export async function drainPendingCommit(requireSuccess = false): Promise<void> {
	if (REGISTRY.size === 0) return;
	const handles = [...REGISTRY];
	const results = await Promise.allSettled(handles.map((h) => h.commitNow()));
	if (requireSuccess) {
		const failed = results.find((result) => result.status === 'rejected');
		if (failed?.status === 'rejected') throw failed.reason;
	}
}

/** Test helper: clear all registered handles. */
export function _resetPendingCommitRegistry(): void {
	REGISTRY.clear();
	drafts.clear();
	submitted.clear();
	if (typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
}

/** Test helper: how many handles are currently registered. */
export function _pendingCommitSize(): number {
	return REGISTRY.size;
}
