/** Drafts and queued saves drain before navigation changes their context.
 * Story switching requires every commit to succeed before leaving the document. */

import { SvelteMap } from 'svelte/reactivity';
import { fromStore } from 'svelte/store';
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
	edit: symbol;
	value: string;
	owner: EditableFieldHandle & {
		entities: EntityStore;
		id: string;
		field?: string;
		released?: boolean;
		onSaved?: (receipt?: Receipt) => void;
		name: string;
		retryKey: string;
	};
	base: string;
	state:
		| { kind: 'typing' }
		| { kind: 'saving'; sent: string; done: Promise<void> }
		| { kind: 'failed'; sent: string; emptyPrior?: boolean }
		| { kind: 'conflict'; saved: string };
}
const drafts = new SvelteMap<string, Draft>();
// Only the editor whose undo failed can replay it, but any editor can supersede it.
const replays = new SvelteMap<string, Receipt & { owner: Draft['owner']; open: boolean }>();

function warnAboutDrafts(event: BeforeUnloadEvent) {
	event.preventDefault();
	event.returnValue = '';
}

function setDraft(key: string, next: Draft) {
	drafts.set(key, next);
	if (typeof window !== 'undefined') window.addEventListener('beforeunload', warnAboutDrafts);
}

function dropDraft(key: string) {
	const draft = drafts.get(key);
	if (!draft) return;
	drafts.delete(key);
	replays.delete(key);
	if (!drafts.size && typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
	const { retryKey } = draft.owner;
	failedWrites.update(all => all.filter(f => f.retryKey !== retryKey));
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

export const entryName = (entry?: Entity) => entry?.name || (entry?.type === 'Note' ? 'Untitled note' : entry?.type ?? 'missing entry');

export function draftLabel(field?: string) {
	return field === 'notes' ? 'Timeline snippet' : field ?? 'title';
}

function draftNotice(owner: Draft['owner']) {
	return `${owner.name} – ${draftLabel(owner.field)} is unsaved. Open Wiki → All entries to save or discard the draft.`;
}

// Acknowledging a notice doesn't discard a draft. Check after queued writes settle.
export function requireSavedEntryDrafts() {
	const notices = [...drafts.values()].map(({ owner }) => ({ retryKey: owner.retryKey, message: draftNotice(owner) }));
	if (!notices.length) return;
	failedWrites.update(all => [...all.filter(f => !notices.some(n => n.retryKey === f.retryKey)), ...notices]);
	throw new Error(`${notices[0].message} Review unsaved changes in Account.`);
}

// All entries is a separate editor. Its decisions must not enter another window’s undo list.
export function recoverableDrafts(entities: EntityStore, rows: { id: string }[]) {
	const notices = fromStore(failedWrites);
	return [...drafts.values()].flatMap(({ owner, state, value }) => {
		if (owner.entities !== entities || state.kind === 'saving') return [];
		const missing = !rows.some(row => row.id === owner.id);
		if (!missing && state.kind === 'conflict') return [];
		if (!missing && state.kind === 'typing' && !notices.current.some(f => f.retryKey === owner.retryKey)) return [];
		return [{ owner, value, missing, editor: entityField(entities, owner.id, owner.field) }];
	});
}

// A note can outlive the location that hosted its editor.
export function conflictingDrafts(entities: EntityStore, rows: { id: string }[]) {
	return [...drafts.values()].flatMap(({ owner, state, value }) =>
		owner.entities === entities && state.kind === 'conflict' && rows.some(row => row.id === owner.id)
			? [{ owner, value, ...entityField(entities, owner.id, owner.field).conflict! }] : []
	);
}

const conflictMessage = 'This entry changed elsewhere. Open Wiki and choose which text to keep.';

// The new-character store has no network queue: its local rows are authoritative.
function confirmedRow(entities: EntityStore, id: string) {
	if (!('id' in entities)) return () => entities.confirmed(id);
	const local = fromStore(entities);
	return () => local.current.find(e => e.id === id);
}

type SubmitField = (key: string, value: string, base: Promise<string>) => Promise<void>;

type Receipt = { text: string; prior: string; emptyPrior?: boolean; unconfirmedBase?: string };

export function entityField(entities: EntityStore, id: string, field?: string, {
	onSaved, restoring
}: {
	onSaved?: (receipt?: Receipt) => void;
	restoring?: () => Promise<unknown> | undefined;
} = {}) {
	const retryKey = fieldKey(id, field);
	const key = `${storeKey(entities)}:${retryKey}`;
	const owner: Draft['owner'] = { entities, id, field, name: '', retryKey: 'id' in entities ? key : retryKey, commitNow, onSaved };
	function textOf(entry?: Entity) {
		const value = field === undefined ? entry?.name : entry?.data[field];
		return typeof value === 'string' ? value : '';
	}
	const row = confirmedRow(entities, id);

	function restored(text: string, prior: string) {
		// Advance the base after undo, but leave another editor’s draft and Retry intact.
		const draft = drafts.get(key);
		if (!draft || draft.base !== text) return;
		if (draft.owner === owner && draft.value === prior) dropDraft(key);
		else setDraft(key, { ...draft, base: prior });
	}

	function supersedeReplay() {
		const receipt = replays.get(key);
		if (!receipt) return;
		// Typing replaces the display, not the unanswered undo underneath it.
		if (receipt.open && textOf(row()) === receipt.text) return receipt;
		replays.delete(key);
		if (textOf(row()) === receipt.prior) restored(receipt.text, receipt.prior);
	}

	async function commitNow(submit?: SubmitField, choosing = false): Promise<void> {
		const undo = drafts.has(key) && supersedeReplay();
		const draft = drafts.get(key);
		if (!draft) return;
		const { state, value, edit } = draft;
		const base = undo && value === undo.text ? undo.prior : draft.base;
		owner.name ||= draft.owner.name;
		if (state.kind === 'conflict') throw new Error(conflictMessage);
		const sent = field === undefined ? value.trim() : value;
		const pending = state.kind === 'saving' ? state : undefined;
		if (field === undefined && !sent) {
			cancel();
			return pending?.done;
		}
		if (pending && !submit && pending.sent === value) return pending.done;

		// Queue the visible change now. Only the previous receipt can advance
		// this draft's starting text, never an intervening list refresh.
		const expected = pending ? pending.done.catch(() => {}).then(() => drafts.get(key)?.base ?? base) : Promise.resolve(base);
		const entry = row();
		const saved = textOf(entry);
		const emptyPrior = field !== undefined && entry?.data[field] === '';
		async function write() {
			if (!entry) throw new Error('Could not find an entry. Open Wiki and choose All entries to recover or discard your draft.');
			if (!pending && saved !== base && saved !== sent) throw new Error(conflictMessage);
			if (field === undefined) await entities.updateEntity(id, { name: sent }, retryKey, undefined, expected.then(name => ({ name })));
			else if (submit) await submit(field, sent, expected);
			else await entities.updateEntity(id, { data: { ...entry.data, [field]: sent } }, retryKey, [field],
				expected.then(text => ({ data: { [field]: text } })));
			return expected;
		}
		const done = write().then(prior => finish(prior), error => finish(undefined, error));
		const attempt = { kind: 'saving' as const, sent: value, done };
		setDraft(key, { ...draft, owner, state: attempt });
		return trackWrite(done, owner.retryKey);

		function finish(prior?: string, error?: { current?: Entity }) {
			const current = drafts.get(key);
			if (!current) return;
			const ok = prior !== undefined;
			if ((ok || error?.current) && undo && replays.get(key) === undo) replays.delete(key);
			// New typing in another window doesn't transfer the sender's undo history.
			if (ok) (owner.released ? current.owner : owner).onSaved?.({ text: sent, prior, emptyPrior });
			if (current.state !== attempt) {
				if (ok) setDraft(key, { ...current, base: sent });
				return;
			}
			if (!ok) {
				const latest = error?.current ?? row();
				const text = textOf(latest);
				// A checked refusal can itself confirm the undo. Retry once against that answer.
				if (error?.current && undo && text === undo.prior && text !== base) {
					setDraft(key, { ...current, base: text, state: { kind: 'typing' } });
					return current.edit === edit ? commitNow() : undefined;
				}
				if (latest && text !== current.base && text !== sent) {
					setDraft(key, { ...current, state: { kind: 'conflict', saved: choosing ? base : text } });
					throw new Error(`${conflictMessage} ${draftNotice(owner)}`);
				}
				setDraft(key, { ...current, state: { kind: 'failed', sent: value, emptyPrior } });
				throw new Error(error instanceof Error ? `${error.message} ${draftNotice(owner)}` : draftNotice(owner));
			}
			if (current.value === value) dropDraft(key);
			else setDraft(key, { ...current, base: sent, state: { kind: 'typing' } });
		}
	}

	function compare() {
		const draft = drafts.get(key);
		if (draft?.state.kind !== 'conflict') return;
		const saved = textOf(row());
		function choose(keep: boolean) {
			const latest = row();
			if (!draft || drafts.get(key) !== draft || !latest || textOf(latest) !== saved) return;
			onSaved?.(undefined);
			if (!keep) return cancel();
			setDraft(key, { ...draft, base: saved, state: { kind: 'typing' } });
			void commitNow(undefined, true).catch(() => {});
		}
		return { saved, changed: saved !== draft.state.saved, useSaved: () => choose(false), keepDraft: () => choose(true) };
	}

	function cancel() {
		const draft = drafts.get(key);
		// Escape cancels typing, not a submitted request.
		if (draft?.state.kind === 'saving') setDraft(key, { ...draft, value: draft.state.sent });
		else dropDraft(key);
	}

	function failed(draft?: Draft) {
		return draft?.state.kind === 'failed' && draft.value === draft.state.sent;
	}

	return {
		get draft() { return drafts.get(key); },
		get replay(): Receipt | undefined {
			const receipt = replays.get(key);
			return receipt?.owner === owner ? receipt : undefined;
		},
		set replay(receipt: Receipt | undefined) {
			if (!receipt) { if (this.replay) replays.delete(key); return; }
			const replay = { ...receipt, owner, open: true };
			replays.set(key, replay);
			if ('recovery' in entities) void entities.recovery?.then(() => {
				replay.open = false;
				if (replays.get(key) === replay && drafts.has(key)) supersedeReplay();
			}, () => {});
		},
		get value() {
			const saved = textOf(row()), receipt = this.replay;
			return drafts.get(key)?.value ?? (receipt?.prior === saved ? receipt.text : saved);
		},
		get owned() { return drafts.get(key)?.owner === owner; },
		set mounted(value: boolean) {
			owner.released = !value;
			const draft = drafts.get(key);
			if (!value && !draft) this.replay = undefined;
			if (value && draft && row()?.type === 'Note') return;
			if (value && draft?.owner.released) { owner.name = draft.owner.name; setDraft(key, { ...draft, owner }); }
		},
		get changed() {
			const d = drafts.get(key);
			return d && (d.state.kind === 'typing' || ('sent' in d.state && d.value !== d.state.sent));
		},
		submit: commitNow,
		restored,
		get conflict() { return compare(); },
		get failed() { return failed(drafts.get(key)); },
		edit(value: string, prior?: string) {
			const undo = supersedeReplay();
			const draft = drafts.get(key);
			const entry = row();
			owner.name ||= entryName(entry);
			const current = textOf(entry);
			const base = draft?.base ?? prior ?? current;
			if (!undo && prior === undefined && value === base && value === current && draft?.state.kind !== 'saving') return cancel();
			setDraft(key, { owner, edit: Symbol(), value, base, state: draft?.state ?? { kind: 'typing' } });
		},
		// Standalone fields have no session; an entry's Escape only cancels its own input.
		cancel() { if (!onSaved || drafts.get(key)?.owner === owner) cancel(); },
		discardForUndo(recover: Map<string, Draft>) {
			const draft = drafts.get(key);
			if (draft && draft.state.kind !== 'saving') recover.set(key, draft);
			if (draft?.state.kind === 'failed') onSaved?.({ text: field ? draft.state.sent : draft.state.sent.trim(), prior: draft.base, emptyPrior: draft.state.emptyPrior, unconfirmedBase: draft.base });
			cancel();
		},
		async save(retry = false) {
			const wait = restoring?.();
			if (wait) await wait.catch(() => {});
			const draft = drafts.get(key);
			if (!draft || !row() || draft.state.kind === 'conflict' || (!retry && (failed(draft) || draft.owner !== owner))) return;
			void commitNow().catch(() => {});
		}
	};
}

// One edit session per window. Text belongs to the shared field, not to
// this session. Only the list of fields this window can undo is local.
export function entityForm(entities: EntityStore, id: string) {
	const fields = new Map<string, ReturnType<typeof entityField>>();
	const written = new Map<string, Receipt>();
	let restoring: Promise<unknown> | undefined;
	const row = confirmedRow(entities, id);
	const inherited = new Set<symbol>();
	// The empty key is the row name, not a data property.
	function field(key = '') {
		if (!fields.has(key)) {
			const editor = entityField(entities, id, key || undefined, {
				restoring: () => restoring,
				onSaved(receipt) {
					const last = written.get(key);
					if (!receipt) written.delete(key);
					else if (last?.text === receipt.prior || last?.unconfirmedBase === receipt.prior) {
						written.set(key, { ...receipt, prior: last.prior, emptyPrior: last.emptyPrior });
					} else written.set(key, receipt);
				}
			});
			const draft = editor.draft;
			if (draft && draft.state.kind !== 'typing') inherited.add(draft.edit);
			fields.set(key, editor);
		}
		return fields.get(key)!;
	}

	const cancelling = new Set<symbol>();
	const stored = (key: string) => (key ? row()?.data[key] : row()?.name) ?? '';
	function save(retry = false, group?: string[]) {
		if (!row()) return; // Deletion hides the row before it retires the drafts.
		const active = (group?.map(field) ?? [...fields.values()]).filter(f =>
			f.draft && !cancelling.has(f.draft.edit) && (f.failed ? retry || (group && f.owned) : f.owned && !f.conflict));
		if (!active.some(f => f.changed || (retry && f.failed))) return;
		// Collect the fields that pass their comparison into one PATCH. A
		// second blur includes this window's still-unconfirmed fields, too.
		const values: Record<string, string> = {};
		const bases: Record<string, Promise<string>> = {};
		const request = Promise.withResolvers<void>();
		const saves = active.map(f => f.submit((key, value, base) => {
			bases[key] = base;
			values[key] = value;
			return request.promise;
		}));
		const keys = Object.keys(values);
		if (keys.length) {
			const expected = Promise.all(keys.map(async k => [k, await bases[k]])).then(pairs => ({ data: Object.fromEntries(pairs) }));
			const result = entities.updateEntity(id, { data: { ...row()?.data, ...values } }, undefined, keys, expected);
			void Promise.resolve(result).then(() => request.resolve(), request.reject);
		}
		return Promise.allSettled(saves);
	}

	const restoreKey = `entity:${id}:restore`;
	let changed = false;
	// A shared note belongs to its writer until this editor types or retries.
	function discardable(f?: ReturnType<typeof entityField>) {
		const d = f?.draft;
		if (!d || f?.owned) return d;
		return row()?.type !== 'Note' && (d.owner.released ?? inherited.has(d.edit)) ? d : undefined;
	}
	async function restore() {
		if (!row()) return; // Leave missing drafts available to copy in Wiki.
		// Discard now, before any wait. Only a submitted save can still earn a receipt.
		const pending: Promise<void>[] = [];
		const recover = new Map<string, Draft>();
		for (const f of fields.values()) {
			const draft = discardable(f);
			if (!draft) continue;
			const { state, edit } = draft;
			changed ||= state.kind === 'conflict';
			f.discardForUndo(recover);
			if (state.kind !== 'saving') continue;
			cancelling.add(edit);
			pending.push(state.done.catch(() => {}).then(() => {
				cancelling.delete(edit);
				if (f.draft?.edit === edit) { changed ||= !!f.conflict; f.discardForUndo(recover); }
			}));
		}
		if (pending.length) await Promise.all(pending);
		const undo = new Map(written);
		if (undo.size && 'refreshAfterMutation' in entities) await entities.refreshAfterMutation();
		const latest = row();
		if (!latest) {
			// The read just revealed a deletion. Keep unsaved text in Wiki, not on the missing row.
			for (const [key, draft] of recover) if (!drafts.has(key)) setDraft(key, draft);
			written.clear();
			return;
		}
		const data = { ...latest.data };
		let name: string | undefined;
		const expected: Record<string, string> = {};
		for (const [key, receipt] of undo) {
			if (written.get(key) !== receipt || field(key).owned) { undo.delete(key); continue; }
			// If the last submission never landed, undo only the earlier confirmed saves.
			if (receipt.unconfirmedBase !== undefined && stored(key) === receipt.unconfirmedBase) receipt.text = receipt.unconfirmedBase;
			delete receipt.unconfirmedBase;
			const { text, prior } = receipt;
			if (stored(key) === prior) continue;
			if (stored(key) !== text) { changed = true; continue; }
			if (!key) { name = prior; continue; }
			if (prior || receipt.emptyPrior) data[key] = prior;
			else delete data[key];
			expected[key] = text;
		}
		const keys = Object.keys(expected);
		if (keys.length || name !== undefined) {
			const title = name !== undefined && undo.get('');
			await entities.updateEntity(id, { name, data: keys.length ? data : undefined }, undefined, keys,
				{ name: title ? title.text : undefined, data: keys.length ? expected : undefined });
			if (title) field().restored(title.text, title.prior);
		}
		for (const key of keys) field(key).restored(expected[key], undo.get(key)!.prior);
		for (const [key, receipt] of undo) if (written.get(key) === receipt) written.delete(key);
		if (changed) {
			changed = false;
			return 'Some fields changed elsewhere. We kept the newer text.';
		}
	}
	function cancel() {
		const name = entryName(row());
		for (const f of fields.values()) f.replay = undefined;
		const result = restore();
		restoring = result;
		const settled = () => { restoring = undefined; };
		void result.then(settled, settled);
		void trackWrite(result.catch(error => {
			for (const [key, { text, prior, unconfirmedBase }] of written) field(key).replay = { text, prior: unconfirmedBase ?? prior };
			const message = error?.status || error?.current ? "Couldn't undo your changes to" : "Couldn't confirm the undo for";
			throw new Error(`${message} ${name}. Open the ${row()?.type === 'Character' ? 'character' : 'entry'} to check.`);
		}), restoreKey);
		return result;
	}
	function needsQuestion() {
		if (!row()) return false;
		const receipt = written.get('body');
		const body = discardable(fields.get('body'));
		return (body && (body.state.kind !== 'typing' || body.value !== body.base)) ||
			(receipt && receipt.text !== receipt.prior && (receipt.unconfirmedBase !== undefined || receipt.text === stored('body')));
	}
	const edit = (key: string, text: string) => field(key).edit(text);
	function done() {
		failedWrites.update(all => all.filter(f => f.retryKey !== restoreKey));
		if (!row()) return;
		for (const [key, f] of fields) {
			const replay = f.replay;
			if (replay && !f.draft && (stored(key) === replay.prior || stored(key) === replay.text)) f.edit(replay.text, replay.prior);
		}
		save();
	}
	return { name: () => entryName(row()), field, value: (key: string) => field(key).value, edit, save, cancel, done, needsQuestion,
		get owned() { return !!row() && [...fields.values()].some(f => f.owned); },
		get pending() {
			return [...fields.values()].flatMap(f => f.owned && f.draft?.state.kind === 'saving' ? [f.draft.state.done] : []);
		},
		set mounted(value: boolean) { for (const f of fields.values()) f.mounted = value; }
	};
}

/** Links commit drafts; leaving waits for submitted writes without submitting text. */
export async function drainPendingCommit(requireSuccess = false, { includeDrafts = true } = {}): Promise<void> {
	const handles = [...REGISTRY];
	if (includeDrafts) handles.push(...Array.from(drafts.values(), d => d.owner));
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
	replays.clear();
	if (typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
}

/** Test helper: how many handles are currently registered. */
export function _pendingCommitSize(): number {
	return REGISTRY.size + drafts.size;
}
