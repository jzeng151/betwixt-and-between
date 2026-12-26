/** Drafts and queued saves drain before navigation changes their context.
 * Story switching requires every commit to succeed before leaving the document. */

import { SvelteMap } from 'svelte/reactivity';
import { fromStore, get } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { notesStore } from '$lib/stores/notes.js';
import type { Entity } from '$lib/stores/entities.js';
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
		compare: () => { saved: string; useSaved: () => void; keepDraft: () => void } | undefined;
	};
	base: string;
	state:
		| { kind: 'typing' }
		| { kind: 'saving'; sent: string; done: Promise<void> }
		| { kind: 'failed'; sent: string }
		| { kind: 'conflict'; saved: string; submitted?: string };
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

const formKey = (id: string) => `entity:${id}:character-form`;

function clearFailure({ entities, id, field }: Draft['owner']) {
	if ('id' in entities) return;
	const retryKey = fieldKey(id, field);
	failedWrites.update(errors => errors.flatMap(failure => {
		if (failure.retryKey === retryKey) return [];
		if (failure.retryKey !== formKey(id) || !field || !failure.fields) return [failure];
		const fields = failure.fields.filter(key => key !== `data.${field}`);
		return fields.length ? [{ ...failure, fields }] : [];
	}));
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
			? [{ owner, value, ...owner.compare()! }] : []
	);
}

class DraftConflict extends Error {
	constructor(readonly saved: string) {
		super('This entry changed elsewhere. Open Wiki and choose which text to keep.');
	}
}

// Match the Notes endpoint's PostgreSQL boolean spellings, including old folders.
function isNoteBody(entry: Entity | undefined, field?: string) {
	return field === 'body' && entry?.type === 'Note' &&
		!/^[ \t\n\v\f\r]*(?:t|tr|tru|true|y|ye|yes|on|1)[ \t\n\v\f\r]*$/i.test(String(entry.data.isFolder ?? ''));
}

type SubmitField = (key: string, value: string) => Promise<void>;

export function entityField(entities: EntityStore, id: string, field?: string, onSaved?: (value: string) => void) {
	const retryKey = fieldKey(id, field);
	const key = `${storeKey(entities)}:${retryKey}`;
	const owner = { entities, id, field, name: '', commitNow, cancel, compare };
	const view = fromStore(entities);
	const textOf = (entry: Entity) => field === undefined ? entry.name : String(entry.data[field] ?? '');
	const row = () => get(entities).find(entry => entry.id === id);

	async function write(value: string, base: string, pending?: string, submit?: SubmitField) {
		const before = row();
		if (!before) throw new Error('Could not find an entry. Open Wiki and choose All entries to recover or discard your draft.');
		const saved = textOf(before);
		if (saved !== base && saved !== value && saved !== pending) throw new DraftConflict(saved);
		if (isNoteBody(before, field) && 'applyNoteMutation' in entities) {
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
		const request = submit && field ? submit(field, value)
			: entities.updateEntity(id, patch, retryKey, field === undefined ? undefined : [field]);
		// An incoming snapshot can be replaced by the queued PATCH response.
		// Keep that version for comparison, excluding our own optimistic edits.
		let elsewhere: string | undefined;
		const unsubscribe = pending === undefined ? undefined : entities.subscribe(rows => {
			const entry = rows.find(entry => entry.id === id);
			if (!entry) return;
			const text = textOf(entry);
			if (text !== base && text !== pending && text !== value) elsewhere = text;
		});
		try {
			await request;
		} catch (error) {
			if (elsewhere !== undefined && elsewhere !== drafts.get(key)?.base) throw new DraftConflict(elsewhere);
			throw error;
		} finally {
			unsubscribe?.();
		}
		return elsewhere;
	}

	async function commitNow(submit?: SubmitField): Promise<void> {
		const draft = drafts.get(key);
		if (!draft) return;
		const { state, value } = draft;
		if (state.kind === 'conflict') throw new DraftConflict(state.saved);
		const sent = field === undefined ? value.trim() : value;
		let pending: string | undefined;
		if (state.kind === 'saving') {
			if (!submit && state.sent === value) return state.done;
			// The Notes endpoint needs the previous response for expectedBody.
			// Other fields go straight to the store: it updates the list now and
			// serializes the PATCHes (including reading their response bodies).
			if (isNoteBody(row(), field) && 'applyNoteMutation' in entities) {
				await state.done.catch(() => {});
				if (drafts.get(key)?.value === value) await commitNow();
				return;
			}
			pending = field === undefined ? state.sent.trim() : state.sent;
		}
		if (field === undefined && !sent) {
			cancel();
			if (state.kind === 'saving') return state.done;
			return;
		}
		const done = write(sent, draft.base, pending, submit).then(elsewhere => {
			onSaved?.(sent);
			const current = drafts.get(key);
			if (current?.state.kind !== 'saving') return;
			if (current.state !== attempt) {
				// A queued edit can still fail. Its retry must compare with the
				// last acknowledged value, not with the start of the queue.
				setDraft(key, { ...current, base: sent });
				return;
			}
			if (elsewhere !== undefined && elsewhere !== current.base) {
				setDraft(key, { ...current, base: sent, state: { kind: 'conflict', saved: elsewhere, submitted: sent } });
				throw new DraftConflict(elsewhere);
			}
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
		setDraft(key, { ...draft, owner, state: attempt });
		return done;
	}

	function compare() {
		const draft = drafts.get(key);
		if (draft?.state.kind !== 'conflict') return;
		const entry = view.current.find(e => e.id === id);
		const current = entry && textOf(entry);
		// A queued save may already have replaced the version we observed.
		const saved = current === draft.state.submitted ? draft.state.saved : current ?? draft.state.saved;
		function choose(value: string) {
			const latest = row();
			if (!draft || current === undefined || drafts.get(key) !== draft || !latest || textOf(latest) !== current) return;
			if (value === current) return cancel();
			setDraft(key, { ...draft, value, base: current, state: { kind: 'typing' } });
			void trackWrite(commitNow().catch(() => {}));
		}
		return { saved, useSaved: () => choose(saved), keepDraft: () => choose(draft.value) };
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
		get owned() { return drafts.get(key)?.owner === owner; },
		get changed() {
			const d = drafts.get(key);
			return d && (d.state.kind === 'typing' || ('sent' in d.state && d.value !== d.state.sent));
		},
		submit: commitNow,
		get conflict() { return compare(); },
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

// One edit session per window. Text belongs to the shared field, not to
// this session. Only the list of fields this window can undo is local.
export function entityForm(entities: EntityStore, id: string, original: Entity['data']) {
	const fields = new Map<string, ReturnType<typeof entityField>>();
	const written = new Map<string, string>();
	const row = () => get(entities).find(entry => entry.id === id);
	function field(key: string) {
		if (!fields.has(key)) fields.set(key, entityField(entities, id, key, text => written.set(key, text)));
		return fields.get(key)!;
	}
	function edit(key: string, text: string) {
		field(key).edit(text, String(row()?.data[key] ?? ''));
	}

	function save(retry = false) {
		const active = [...fields.values()].filter(f => f.owned || (retry && f.failed));
		if (!active.some(f => f.changed || (retry && f.failed))) return;
		// Collect the fields that pass their comparison into one PATCH. A
		// second blur includes this window's still-unconfirmed fields, too.
		const values: Record<string, string> = {};
		let request: Promise<void> | undefined;
		function submit(key: string, value: string) {
			values[key] = value;
			return request ??= Promise.resolve().then(async () => {
				await entities.updateEntity(id, { data: { ...row()?.data, ...values } }, formKey(id), Object.keys(values));
			});
		}
		return trackWrite(Promise.allSettled(active.map(f => f.submit(submit))));
	}

	async function restore() {
		for (const f of fields.values()) {
			if (!f.owned) continue;
			const state = f.draft?.state;
			if (state?.kind === 'saving') await state.done.catch(() => {});
			if (f.owned) f.cancel();
		}
		if (!written.size || !('refreshAfterMutation' in entities)) return;
		await entities.refreshAfterMutation();
		const current = row();
		const data = { ...current?.data };
		const keys: string[] = [];
		for (const [key, text] of written) {
			if (!current || data[key] !== text || field(key).draft) continue;
			if (Object.hasOwn(original, key)) data[key] = original[key];
			else delete data[key];
			keys.push(key);
		}
		if (keys.length) await entities.updateEntity(id, { data }, `entity:${id}:restore`, keys);
		const skipped = keys.length < written.size;
		written.clear();
		if (skipped) return 'Some fields changed elsewhere. We kept the newer text.';
	}
	function cancel() {
		const result = restore();
		void trackWrite(result.catch(() => {}));
		return result;
	}
	return { field, edit, save, cancel };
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
