/** Drafts and queued saves drain before navigation changes their context.
 * Story switching requires every commit to succeed before leaving the document. */

import { SvelteMap } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { notesStore } from '$lib/stores/notes.js';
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
		keepDraft: () => void;
	};
	base: string;
	state:
		| { kind: 'typing' }
		| { kind: 'saving'; sent: string; done: Promise<void> }
		| { kind: 'failed'; sent: string }
		| { kind: 'conflict'; saved: string };
}
const drafts = new SvelteMap<string, Draft>();
function warnAboutDrafts(event: BeforeUnloadEvent) {
	event.preventDefault();
	event.returnValue = '';
}

function setDraft(key: string, next: Draft) {
	const previous = drafts.get(key);
	if (previous) unregisterDirtyField(previous.owner);
	drafts.set(key, next);
	registerDirtyField(next.owner);
	if (typeof window !== 'undefined') window.addEventListener('beforeunload', warnAboutDrafts);
}

function dropDraft(key: string) {
	const draft = drafts.get(key);
	if (!draft) return;
	unregisterDirtyField(draft.owner);
	drafts.delete(key);
	if (!drafts.size && typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
	clearFailure(draft.owner);
}

function clearFailure({ entities, id, field }: Draft['owner']) {
	if ('id' in entities) return;
	const retryKey = fieldKey(id, field);
	failedWrites.update(errors => errors.filter(failure => failure.retryKey !== retryKey));
}

type EntityStore = ReturnType<typeof editorEntities>;
const storeIds = new WeakMap<EntityStore, number>();
let nextStoreId = 0;

// A new character keeps its draft ID when it becomes a saved entry.
function storeKey(entities: EntityStore) {
	if (!storeIds.has(entities)) storeIds.set(entities, ++nextStoreId);
	return storeIds.get(entities);
}

function fieldKey(id: string, field?: string) {
	return `entity:${id}:${field === undefined ? 'name' : `data:${field}`}`;
}

export function retireEntryDrafts(entities: EntityStore, id: string) {
	for (const [key, { owner }] of drafts) {
		if (owner.entities !== entities || owner.id !== id) continue;
		dropDraft(key);
	}
}

// A missing row alone isn't evidence of deletion. Keep the text reachable
// even when the last snapshot no longer has an editor to show it in.
export function missingEntryDrafts(entities: EntityStore, rows: { id: string }[]) {
	return [...drafts.values()].filter(({ owner, state }) =>
		owner.entities === entities && state.kind !== 'saving' && !rows.some(row => row.id === owner.id)
	);
}

// A note can outlive the location that hosted its editor.
export function conflictingDrafts(entities: EntityStore, rows: { id: string }[]) {
	return [...drafts.values()].flatMap(({ owner, state, value }) =>
		owner.entities === entities && state.kind === 'conflict' && rows.some(row => row.id === owner.id)
			? [{ owner, value, saved: state.saved }] : []
	);
}

class DraftConflict extends Error {
	constructor(readonly saved: string) {
		super('This entry changed elsewhere. Open Wiki and choose which text to keep.');
	}
}

export function entityField(entities: EntityStore, id: string, field?: string) {
	const retryKey = fieldKey(id, field);
	const key = `${storeKey(entities)}:${retryKey}`;
	const owner = { entities, id, field, name: '', commitNow, cancel, keepDraft };
	const row = () => get(entities).find(entry => entry.id === id);

	async function write(value: string, base: string) {
		const before = row();
		if (!before) throw new Error('Could not find an entry. Open Wiki and choose All entries to recover or discard your draft.');
		const saved = field === undefined ? before.name : String(before.data[field] ?? '');
		if (saved !== base && saved !== value) throw new DraftConflict(saved);
		if (before.type === 'Note' && field === 'body' && 'applyNoteMutation' in entities) {
			const response = await storyFetch(`/api/notes/entries/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ body: value, expectedBody: base })
			}, { retryKey });
			if (!response.ok && response.status !== 409) throw new Error('Could not save the note.');
			const note = await response.json();
			if (!drafts.has(key)) return;
			notesStore.invalidateEntries();
			await entities.applyNoteMutation({ saved: note });
			if (!response.ok) throw new DraftConflict(String(note.data.body ?? ''));
			return;
		}
		const patch = field === undefined ? { name: value } : { data: { ...before.data, [field]: value } };
		const request = entities.updateEntity(id, patch, retryKey);
		const optimistic = row();
		try {
			await request;
		} catch (error) {
			// A failed rollback read can leave our optimistic row in the store.
			// Restore only that exact row, never a refresh or someone else's edit.
			if ('applyNoteMutation' in entities && optimistic !== before && row() === optimistic) {
				await entities.applyNoteMutation({ saved: before });
			}
			throw error;
		}
	}

	async function commitNow(): Promise<void> {
		const draft = drafts.get(key);
		if (!draft) return;
		const { state, value } = draft;
		if (state.kind === 'saving') {
			if (state.sent === value) return state.done;
			// Wait for the previous outcome, but never send text typed since blur.
			await state.done.catch(() => {});
			if (drafts.get(key)?.value === value) await commitNow();
			return;
		}
		if (state.kind === 'conflict') throw new DraftConflict(state.saved);
		const sent = field === undefined ? value.trim() : value;
		if (field === undefined && !sent) return dropDraft(key);
		const done = write(sent, draft.base).then(() => {
			const current = drafts.get(key);
			if (current?.state !== attempt) return;
			if (current.value === value) dropDraft(key);
			else setDraft(key, { ...current, base: sent, state: { kind: 'typing' } });
		}, error => {
			const current = drafts.get(key);
			if (!current) return clearFailure(owner); // Deleted while saving.
			if (current.state === attempt) {
				const state = error instanceof DraftConflict
					? { kind: 'conflict' as const, saved: error.saved }
					: { kind: 'failed' as const, sent: value };
				setDraft(key, { ...current, state });
			}
			throw error;
		});
		const attempt = { kind: 'saving' as const, sent: value, done };
		setDraft(key, { ...draft, state: attempt });
		return done;
	}

	function keepDraft() {
		const draft = drafts.get(key);
		if (draft?.state.kind !== 'conflict') return;
		// A further change since the comparison needs a new decision.
		setDraft(key, { ...draft, base: draft.state.saved, state: { kind: 'typing' } });
		void trackWrite(commitNow().catch(() => {}));
	}

	function cancel() {
		const draft = drafts.get(key);
		if (draft?.state.kind === 'saving') {
			// Escape cancels only typing after submission, not the request.
			setDraft(key, { ...draft, value: draft.state.sent });
		} else dropDraft(key);
	}

	function failed(draft?: Draft) {
		return draft?.state.kind === 'failed' && draft.value === draft.state.sent;
	}

	return {
		get draft() { return drafts.get(key); },
		get conflict() {
			const state = drafts.get(key)?.state;
			return state?.kind === 'conflict' ? state : undefined;
		},
		keepDraft,
		get failed() { return failed(drafts.get(key)); },
		edit(value: string, current: string) {
			const draft = drafts.get(key);
			owner.name ||= row()?.name ?? '';
			const base = draft?.base ?? current;
			if (value === base && value === current && draft?.state.kind !== 'saving') return cancel();
			setDraft(key, { owner, value, base, state: draft?.state ?? { kind: 'typing' } });
		},
		cancel,
		save(retry = false) {
			const draft = drafts.get(key);
			if (!draft || draft.state.kind === 'conflict' || (!retry && (failed(draft) || draft.owner !== owner))) return;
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
	if (typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
}

/** Test helper: how many handles are currently registered. */
export function _pendingCommitSize(): number {
	return REGISTRY.size;
}
