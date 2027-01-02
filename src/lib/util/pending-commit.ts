/** Drafts and queued saves drain before navigation changes their context.
 * Story switching requires every commit to succeed before leaving the document. */

import { SvelteMap } from 'svelte/reactivity';
import { fromStore } from 'svelte/store';
import type { Entity, ExpectedText } from '$lib/stores/entities.js';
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
type Saving = { kind: 'saving'; claim: Claim; sender: Draft['owner']; sent: string; done: Promise<void>; refused?: Entity };
interface Draft {
	edit: symbol;
	value: string;
	owner: EditableFieldHandle & {
		entities: EntityStore;
		id: string;
		field?: string;
		released?: boolean;
		history?: Map<string, History>;
		name: string;
		retryKey: string;
	};
	base: string;
	alt?: string; // Only for the server comparison, never an undo target.
	state:
		| { kind: 'typing' | 'kept'; held?: string }
		| Saving
		| { kind: 'failed'; unconfirmed: boolean; sender: Draft['owner']; sent: string }
		| { kind: 'conflict'; sender: Draft['owner']; saved: string };
}
const drafts = new SvelteMap<string, Draft>();
// A different form can cancel a released draft while the sender awaits a reply.
const cancelling = new Set<symbol>();
const unsaved = () => [...drafts.values()].filter(d => d.state.kind !== 'kept');

function warnAboutDrafts(event: BeforeUnloadEvent) {
	if (!unsaved().length) return;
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

function draftNotice(owner: Draft['owner'], unconfirmed = false) {
	return `${owner.name} – ${draftLabel(owner.field)} ${unconfirmed ? 'save could not be confirmed' : 'is unsaved'}. Open Wiki → All entries to save or discard the draft.`;
}

// Acknowledging a notice doesn't discard a draft. Check after queued writes settle.
export function requireSavedEntryDrafts() {
	const notices = unsaved().map(({ owner, state }) => {
		const unconfirmed = state.kind === 'failed' && state.unconfirmed;
		return { retryKey: owner.retryKey, unconfirmed, message: draftNotice(owner, unconfirmed) };
	});
	if (!notices.length) return;
	failedWrites.update(all => [...all.filter(f => !notices.some(n => n.retryKey === f.retryKey)), ...notices]);
	throw Object.assign(new Error(`${notices[0].message} Review these changes in Account.`), { unconfirmed: notices.some(n => n.unconfirmed) });
}

// All entries is a separate editor. Its decisions must not enter another window’s undo list.
export function recoverableDrafts(entities: EntityStore, rows: { id: string }[]) {
	const notices = fromStore(failedWrites);
	return unsaved().flatMap(({ owner, state, value }) => {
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

export const unconfirmedSave = (error?: { current?: Entity; status?: number }) =>
	!error?.current && (!error?.status || error.status === 408 || error.status >= 500);
type SaveResult = void | { unchanged?: string[] };
type SubmitField = (key: string, value: string, base: Promise<ExpectedText>) => Promise<SaveResult>;

// Submission order matters: a late match can separate earlier edits from queued ones.
type Claim = { text?: string; pending?: Map<string, History> };
type History = { origin: string; absent: boolean; mine: Claim[] };
const owns = (mine: Claim[], text: string) => mine.some(c => c.text === text);

export function entityField(entities: EntityStore, id: string, field?: string,
	history?: Map<string, History>, restoring?: () => Promise<unknown> | undefined) {
	const retryKey = fieldKey(id, field), label = field ?? '';
	const key = `${storeKey(entities)}:${retryKey}`;
	const owner: Draft['owner'] = { entities, id, field, name: '', retryKey: 'id' in entities ? key : retryKey, commitNow, history };
	const storedText = (value: string) => field === undefined ? value.trim() : value;
	function begin(shown: string) {
		const origin = storedText(shown), last = history?.get(label);
		if (last && (last.origin === origin || owns(last.mine, origin))) return;
		history?.set(label, { origin, absent: !!field && row()?.data[field] === undefined, mine: [] });
	}
	function textOf(entry?: Entity) {
		const value = field === undefined ? entry?.name : entry?.data[field];
		return typeof value === 'string' ? value : '';
	}
	const row = confirmedRow(entities, id);

	function restored(text: string, origin: string) {
		// Advance the base after undo, but leave another editor’s draft and Retry intact.
		const draft = drafts.get(key);
		if (!draft || draft.base !== text) return;
		if (draft.owner === owner && draft.value === origin && draft.state.kind !== 'saving') dropDraft(key);
		else setDraft(key, { ...draft, base: origin, alt: undefined });
	}

	async function commitNow(submit?: SubmitField, choosing = false): Promise<void> {
		const draft = drafts.get(key);
		if (!draft || (draft.state.kind === 'kept' && !submit)) return;
		const { state, value, base, alt, owner: author } = draft;
		owner.name ||= draft.owner.name;
		if (state.kind === 'conflict' && !choosing) throw new Error(conflictMessage);
		const sent = storedText(value);
		const pending = state.kind === 'saving' ? state : undefined;
		if (field === undefined && !sent) {
			cancel();
			return pending?.done;
		}
		if (pending && !submit && pending.sent === value) return pending.done;

		// Retry already checks the proposed text, so keep the original single expectation.
		const comparison = ({ base, alt }: Draft): ExpectedText => alt === undefined || (state.kind === 'failed' && sent === alt) ? base : sent === base ? alt : [base, alt];
		const expected = pending ? pending.done.then(() => comparison(drafts.get(key) ?? draft)) : Promise.resolve(comparison(draft));
		const entry = row(), saved = textOf(entry);
		const claim: Claim = { text: sent, pending: history };
		async function write() {
			if (!entry) throw new Error('Could not find an entry. Open Wiki and choose All entries to recover or discard your draft.');
			// Typing changes the draft owner, not who submitted the text being taken over.
			const sender = 'sender' in state ? state.sender : author;
			const previous = sender.history?.get(label);
			if (sender !== owner && previous) previous.mine = previous.mine.filter(c => c.text !== sent);
			if (!pending && (alt === undefined || state.kind === 'failed') && saved !== base && saved !== alt && saved !== sent)
				throw Object.assign(new Error(conflictMessage), { current: entry });
			if (author !== owner || !history?.has(label)) begin(saved);
			const edit = history?.get(label);
			if (history && edit) history.set(label, { ...edit, mine: [...edit.mine, claim] });
			if (field === undefined) return entities.updateEntity(id, { name: sent }, retryKey, undefined, expected.then(name => ({ name })));
			if (submit) return submit(field, sent, expected);
			return entities.updateEntity(id, { data: { ...entry.data, [field]: sent } }, retryKey, [field],
				expected.then(text => ({ data: { [field]: text } })));
		}
		const done = Promise.all([expected, write()]).then(([, row]) => finish(true, undefined, row?.unchanged), error => finish(false, error));
		const attempt: Saving = { kind: 'saving', claim, sender: owner, sent: value, done };
		setDraft(key, { ...draft, owner, state: attempt });
		return trackWrite(done, owner.retryKey);

		function finish(ok: boolean, error?: { current?: Entity; status?: number }, unchanged?: string[]) {
			const unknown = entry && !ok && unconfirmedSave(error);
			const edit = claim.pending?.get(label), index = edit?.mine.indexOf(claim) ?? -1;
			claim.pending = undefined;
			if (edit && index >= 0 && (ok ? unchanged?.includes(label) : !unknown)) {
				claim.text = undefined; // A refusal still needs a fresh read on Cancel.
				if (ok && sent !== edit.origin && !owns(edit.mine.slice(0, index), sent))
					Object.assign(edit, { origin: sent, absent: false, mine: edit.mine.slice(index + 1) });
			}
			const current = drafts.get(key);
			if (!current) return;
			if (current.state !== attempt) {
				attempt.refused = error?.current;
				if (ok) setDraft(key, { ...current, base: sent, alt: undefined });
				else if (unknown) setDraft(key, { ...current, alt: current.alt ?? sent });
				return;
			}
			if (!ok) {
				const latest = error?.current ?? row();
				const text = textOf(latest);
				if (latest && text !== current.base && text !== current.alt && text !== sent) {
					setDraft(key, { ...current, state: { kind: 'conflict', sender: attempt.sender, saved: choosing ? base : text } });
					throw new Error(`${conflictMessage} ${draftNotice(owner)}`);
				}
				setDraft(key, { ...current, alt: current.alt ?? (unknown ? sent : undefined), state: { kind: 'failed', sender: attempt.sender, sent: value, unconfirmed: !!unknown } });
				// Keep plain retry errors, not a parser diagnostic or a misleading HTTP failure.
				const reason = error instanceof Error && (!unknown || (!error.status && error.name === 'Error')) ? `${error.message} ` : '';
				throw Object.assign(new Error(reason + draftNotice(owner, !!unknown)), { unconfirmed: !!unknown });
			}
			if (current.value === value) dropDraft(key);
			else setDraft(key, { ...current, base: sent, alt: undefined, state: { kind: 'typing' } });
		}
	}

	function compare() {
		const draft = drafts.get(key);
		if (draft?.state.kind !== 'conflict') return;
		const saved = textOf(row());
		function choose(keep: boolean) {
			const latest = row();
			if (!draft || drafts.get(key) !== draft || !latest || textOf(latest) !== saved) return;
			if (!keep) return cancel();
			history?.delete(label);
			setDraft(key, { ...draft, base: saved, alt: undefined });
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

	const failed = (d?: Draft) => d?.state.kind === 'failed' && d.value === d.state.sent;

	return {
		prose: field === 'body',
		get draft() { return drafts.get(key); },
		get stored() { return textOf(row()); },
		keep(text: string, alt: string) {
			const draft = drafts.get(key);
			if (!draft) setDraft(key, { owner, edit: Symbol(), value: text, base: text, alt, state: { kind: 'kept' } });
			else if (draft.base === text) setDraft(key, { ...draft, alt });
		},
		get value() {
			const draft = drafts.get(key);
			return draft && (draft.state.kind !== 'kept' || this.owned) ? draft.value : textOf(row());
		},
		get owned() { return drafts.get(key)?.owner === owner; },
		get sending() { const state = this.draft?.state; return state?.kind === 'saving' && state.sender === owner && state.done; },
		set mounted(value: boolean) {
			owner.released = !value;
			const draft = drafts.get(key);
			if (!value && draft?.state.kind === 'kept' && this.owned) dropDraft(key);
			if (value && draft && row()?.type === 'Note') return;
			if (value && draft?.owner.released) {
				if (draft.state.kind === 'saving' && draft.state.sender.released) {
					const previous = draft.state.sender.history?.get(label);
					const pending = previous?.mine.filter(c => c.pending) ?? [draft.state.claim];
					if (previous && draft.alt !== undefined) history?.set(label, previous);
					else { begin(draft.base); history?.get(label)?.mine.push(...pending); }
					for (const c of pending) c.pending = history;
					draft.state.sender = owner;
				}
				owner.name = draft.owner.name;
				setDraft(key, { ...draft, owner });
			}
		},
		get changed() {
			const d = drafts.get(key);
			return d && (d.state.kind === 'typing' || ('sent' in d.state && d.value !== d.state.sent));
		},
		submit: commitNow,
		restored,
		get conflict() { return compare(); },
		get failed() { return failed(drafts.get(key)); },
		get unconfirmed() { const state = this.draft?.state; return state?.kind === 'failed' && state.unconfirmed; },
		emptyName: false,
		edit(value: string) {
			const draft = drafts.get(key);
			const entry = row();
			owner.name ||= entryName(entry);
			this.emptyName = !field && entry?.type === 'Character' && !value.trim();
			const current = textOf(entry);
			const base = draft?.base ?? current;
			const state = draft?.state;
			if (value === base && value === current && draft?.alt === undefined && state?.kind !== 'saving') return cancel();
			if (!this.owned) begin(this.value);
			const typing = !state || state.kind === 'kept' ? { kind: 'typing' as const, held: this.owned ? draft?.value : undefined } : state;
			setDraft(key, { ...draft, owner, edit: Symbol(), value, base, state: typing });
		},
		// Standalone fields have no session; an entry's Escape only cancels its own input.
		cancel() {
			const draft = drafts.get(key);
			this.emptyName = false;
			if ((history && draft?.owner !== owner) || draft?.state.kind === 'kept') return;
			if (draft?.state.kind === 'typing' && draft.state.held !== undefined) setDraft(key, { ...draft, value: draft.state.held, state: { kind: 'kept' } });
			else cancel();
		},
		discardForUndo(recover?: Map<string, Draft>) {
			const draft = drafts.get(key);
			if (draft && draft.state.kind !== 'kept' && draft.state.kind !== 'saving') recover?.set(key, draft);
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

// The draft is shared. Each editor remembers its own starting text and submissions.
export function entityForm(entities: EntityStore, id: string) {
	const fields = new Map<string, ReturnType<typeof entityField>>();
	const history = new Map<string, History>();
	let restoring: Promise<unknown> | undefined;
	const row = confirmedRow(entities, id);
	const inherited = new Set<symbol>();
	// The empty key is the row name, not a data property.
	function field(key = '') {
		if (!fields.has(key)) {
			const editor = entityField(entities, id, key || undefined, history, () => restoring);
			const draft = editor.draft;
			if (draft && draft.state.kind !== 'typing') inherited.add(draft.edit);
			fields.set(key, editor);
		}
		return fields.get(key)!;
	}

	const stored = (key: string) => field(key).stored;
	function save(retry = false, group?: string[], done = false) {
		if (!row()) return; // Deletion hides the row before it retires the drafts.
		const active = (group?.map(field) ?? [...fields.values()]).filter(f =>
			f.draft && (done || f.draft.state.kind !== 'kept') && !cancelling.has(f.draft.edit) &&
			(f.failed ? retry || (group && f.owned) : f.owned && !f.conflict));
		if (!active.some(f => f.changed || f.draft?.state.kind === 'kept' || (retry && f.failed))) return;
		// On blur a lone reversion follows the row (including a late read). Done saves the displayed text.
		const only = !done && !retry && active.length === 1 && active[0].draft;
		if (only && only.state.kind === 'failed' && only.state.sent !== only.value &&
			only.value === only.base && only.value === stored(only.owner.field ?? '')) return active[0].cancel();
		// Include this window’s still-unconfirmed fields in the same PATCH.
		const values: Record<string, string> = {};
		const bases: Record<string, Promise<ExpectedText>> = {};
		const requests = new Map<string, PromiseWithResolvers<SaveResult> & { edit: symbol; prior?: Saving }>();
		const saves = active.map(f => f.submit((key, value, base) => {
			bases[key] = base;
			values[key] = value;
			const request = Promise.withResolvers<SaveResult>();
			const { state, edit } = f.draft!;
			requests.set(key, { ...request, edit, prior: state.kind === 'saving' ? state : undefined });
			return request.promise;
		}));
		const keys = Object.keys(values);
		if (keys.length) {
			const expected = Promise.all(keys.map(async k => [k, await bases[k]] as const)).then(pairs => {
				// A second blur may have submitted the same field before the first
				// reply. Finish its deferred conflict check before sending it again.
				const data = Object.fromEntries(pairs);
				for (const [key, request] of requests) {
					const current = request.prior?.refused;
					if (!current || !disputed(key, data[key], current)) continue;
					request.reject({ current });
					requests.delete(key);
					delete data[key];
				}
				return { data };
			});
			const result = entities.updateEntity(id, { data: { ...row()?.data, ...values } }, undefined, keys, expected, split);
			void Promise.resolve(result).then(
				saved => requests.forEach(request => request.resolve(saved)),
				error => requests.forEach(request => request.reject(error))
			);
		}

		// PATCH compares missing fields as empty text, including for unchanged.
		function dataText(current: Entity, key: string) {
			const text = current.data[key];
			return typeof text === 'string' ? text : '';
		}

		function disputed(key: string, guard: ExpectedText | null, current: Entity) {
			const text = dataText(current, key);
			return text !== values[key] && !(Array.isArray(guard) ? guard.includes(text) : text === (guard ?? ''));
		}

		// A refused group wrote nothing. Settle the excluded fields against that
		// reply, not the outcome of a later, smaller PATCH.
		function split(current: Entity, guards: Record<string, ExpectedText | null>) {
			const changed = (key: string) => disputed(key, guards[key], current);
			if (!Object.keys(guards).some(changed)) return [];
			for (const [key, request] of requests) {
				if (dataText(current, key) === values[key]) request.resolve({ unchanged: [key] });
				else if (changed(key) || field(key).draft?.edit !== request.edit || cancelling.has(request.edit))
					request.reject({ current });
				else continue;
				requests.delete(key);
			}
			return [...requests.keys()];
		}
		return Promise.allSettled(saves);
	}

	const restoreKey = `entity:${id}:restore`;
	let changed = false;
	// A shared note belongs to its writer until this editor types or retries.
	function discardable(f: ReturnType<typeof entityField>) {
		const d = f.draft;
		if (!d || f.owned) return d;
		return row()?.type !== 'Note' && (d.owner.released ?? inherited.has(d.edit)) ? d : undefined;
	}
	async function restore(recover: Map<string, Draft>) {
		if (!row()) return; // Leave missing drafts available to copy in Wiki.
		// Snapshot the submissions before waiting: a later save is not part of this Cancel.
		const undo = new Map([...history].filter(([, edit]) => edit.mine.length));
		const pending: Promise<void>[] = [];
		for (const f of fields.values()) {
			const draft = discardable(f);
			if (!draft) { if (f.sending) pending.push(f.sending.catch(() => {})); continue; }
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
		if (undo.size && 'refreshAfterMutation' in entities) await entities.refreshAfterMutation();
		const latest = row();
		if (!latest) {
			// The read just revealed a deletion. Keep unsaved text in Wiki, not on the missing row.
			for (const [key, draft] of recover) if (!drafts.has(key)) setDraft(key, draft);
			history.clear();
			return;
		}
		const data = { ...latest.data };
		let name: string | undefined;
		const expected: Record<string, string> = {};
		for (const [key, edit] of undo) {
			if (history.get(key) !== edit || field(key).owned) { undo.delete(key); continue; }
			const text = stored(key), { origin, absent, mine } = edit;
			if (text === origin) continue;
			if (!owns(mine, text)) { changed = true; continue; }
			if (!key) { name = origin; continue; }
			if (absent && !origin) delete data[key]; else data[key] = origin;
			expected[key] = text;
		}
		const keys = Object.keys(expected);
		if (keys.length || name !== undefined) {
			const title = name === undefined ? undefined : latest.name;
			await entities.updateEntity(id, { name, data: keys.length ? data : undefined }, undefined, keys,
				{ name: title, data: keys.length ? expected : undefined });
			if (name !== undefined) field().restored(latest.name, name);
			for (const key of keys) field(key).restored(expected[key], undo.get(key)!.origin);
		}
		for (const [key, edit] of undo) if (history.get(key) === edit) history.delete(key);
		if (changed) {
			changed = false;
			return 'Some fields changed elsewhere. We kept the newer text.';
		}
	}
	function cancel() {
		const name = entryName(row());
		const recover = new Map<string, Draft>();
		const result = restore(recover);
		restoring = result;
		const settled = () => { restoring = undefined; };
		void result.then(settled, settled);
		void trackWrite(result.catch(error => {
			const refused = !unconfirmedSave(error);
			if (!refused) for (const [key, { mine, origin }] of history) {
				const text = stored(key), draft = recover.get(`${storeKey(entities)}:${fieldKey(id, key || undefined)}`);
				if (owns(mine, text)) field(key).keep(text, origin);
				else if (draft?.alt !== undefined && owns(mine, draft.alt)) field(key).keep(draft.alt, draft.base);
			}
			const message = refused ? "Couldn't undo your changes to" : "Couldn't confirm the undo for";
			const notice = new Error(`${message} ${name}. Open the ${row()?.type === 'Character' ? 'character' : 'entry'} to check.`);
			throw Object.assign(notice, { unconfirmed: !refused });
		}), restoreKey);
		return result;
	}
	const undoable = (key: string, edit: History) => stored(key) !== edit.origin && owns(edit.mine, stored(key));
	function needsQuestion() {
		return !!row() && [...fields].some(([key, editor]) => {
			if (!editor.prose) return false;
			const draft = discardable(editor);
			const edit = history.get(key);
			return (draft && (draft.alt !== undefined || draft.state.kind !== 'typing' || draft.value !== draft.base)) ||
				(edit && undoable(key, edit));
		});
	}
	function done() {
		failedWrites.update(all => all.filter(f => f.retryKey !== restoreKey));
		save(false, undefined, true);
	}
	return { name: () => entryName(row()), field, value: (key: string) => field(key).value, save, cancel, done, needsQuestion,
		edit: (key: string, text: string) => field(key).edit(text),
		get canUndo() { return [...history].some(([key, edit]) => undoable(key, edit)); },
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
	cancelling.clear();
	if (typeof window !== 'undefined') window.removeEventListener('beforeunload', warnAboutDrafts);
}

/** Test helper: how many handles are currently registered. */
export function _pendingCommitSize(): number {
	return REGISTRY.size + drafts.size;
}
