import { getContext, setContext, untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { entityForm, unconfirmedSave } from './pending-commit.js';

const key = Symbol('entry editor');
export const editingEntry = () => getContext<ReturnType<typeof entrySession> | undefined>(key);

// Each Edit owns its history, even when two windows share the same drafts.
export function entrySession(entities: Parameters<typeof entityForm>[0], target: () => string | null | undefined,
	editing: () => boolean, view: () => void) {
	let revision = 0, keptName: string | undefined;
	let notice = $state('');
	let checkNote = $state.raw<{ id: string }>();
	const id = $derived(target());
	const active = $derived(editing());
	const current = $derived.by(() => ({
		id, active, closed: false,
		rows: new Map<string, ReturnType<typeof entityForm>>(),
		cancelling: undefined as Promise<boolean> | undefined,
		kept: new SvelteMap<string, string>(),
		initial: untrack(() => active && id && 'confirmed' in entities ? entities.confirmed(id)?.data : undefined),
		// Adding and removing the same membership cancel out; settings compare with Edit.
		keep(what: string, key: string, changed?: boolean) {
			if (changed ?? !this.kept.has(key)) this.kept.set(key, what);
			else this.kept.delete(key);
		},
		// Both directions of one mutual link can exist at Edit.
		linkCounts: new Map<string, number>(),
		keepLink(key: string, name: string, change: 1 | -1) {
			const n = (this.linkCounts.get(key) ?? 0) + change;
			this.linkCounts.set(key, n);
			const action = n > 0 ? 'the link' : n < -1 ? `removed ${-n} links` : 'removed link';
			this.keep(`${action} to ${name}`, key, n !== 0);
		},
		appearance(key: string, value: unknown) {
			// Style and timeline label are flat objects; property order is not a change.
			const before = this.initial?.[key] ?? (key === 'timelineLabel' ? { mode: 'name-and-note' } : undefined);
			const compare = (v: unknown) => typeof v === 'object' && v ? JSON.stringify(v, Object.keys(v).sort()) : v;
			this.keep('appearance', key, compare(before) !== compare(value));
		}
	}));
	// A write can be acknowledged after Cancel returned to view.
	let cancelled = $state.raw<typeof current>();
	function row(id: string) {
		const { rows } = current;
		if (!rows.has(id)) rows.set(id, entityForm(entities, id));
		return rows.get(id)!;
	}
	$effect(() => {
		const edit = current;
		if (!edit.active && untrack(() => cancelled?.id) === edit.id) return;
		notice = keptName && keptName === edit.id && !edit.active ? 'Kept the name because it cannot be empty.' : '';
		keptName = undefined;
		cancelled = checkNote = undefined;
		if (!edit.active) return;
		untrack(() => { for (const form of edit.rows.values()) form.mounted = true; });
		return () => {
			edit.closed = true;
			const release = () => { for (const form of edit.rows.values()) form.mounted = false; };
			if (edit.cancelling) void edit.cancelling.then(release);
			else { for (const form of edit.rows.values()) form.save(); release(); }
		};
	});
	async function undo(edit: typeof current) {
		const rows = [...edit.rows.values()];
		const results = await Promise.allSettled(rows.map(form => form.cancel()));
		if (edit.closed || current !== edit) return false;
		const failures = results.flatMap((r, i) => r.status === 'rejected' ? [rows[i].name()] : []);
		const unconfirmed = results.some(r => r.status === 'rejected' && unconfirmedSave(r.reason));
		if (failures.length) {
			notice = unconfirmed
				? `We couldn't confirm whether your changes were undone. Press Cancel to try again, or Done to save what's shown. Check ${rows.length === 1 ? 'the entry' : failures.join(', ')} before leaving.`
				: rows.length === 1 ? "Couldn't undo your changes. Press Cancel to try again, or Done to keep them."
				: `Couldn't undo changes to ${failures.join(', ')}. Check the other fields. Press Cancel to try again or Done to keep the remaining changes.`;
			const conflicts = results.filter(r => r.status === 'rejected' && r.reason?.current).length;
			if (conflicts) notice = 'Some text changed elsewhere, and we kept the newer version.' + (conflicts < failures.length
				? ' ' + notice : rows.some(r => r.canUndo) ? ' Press Cancel again to undo your other changes, or Done to keep them.' : '');
			return false;
		}
		notice = results.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : [])[0] ?? '';
		cancelled = edit;
		return ![...edit.rows.values()].some(form => form.owned);
	}
	const controls = $state<{ button?: HTMLButtonElement; question?: HTMLDialogElement }>({});
	const session = {
		row, get current() { return current; },
		get notice() { return notice; },
		get checkNote() { return checkNote; },
		get kept() {
			if (!cancelled || cancelled.id !== id) return '';
			const actions = [...cancelled.kept.values()];
			const kept = [...new Set(actions)].map(what => {
				const n = actions.filter(a => a === what).length;
				if (n > 1 && what.startsWith('removed link to ')) return what.replace('removed link', `removed ${n} links`);
				return what.endsWith(' note') ? `${n} ${what}${n > 1 ? 's' : ''}` : what;
			});
			return kept.length ? `Kept: ${kept.join(', ')}.` : '';
		},
		controls,
		typed() { revision++; },
		async cancel(confirmed = false) {
			const edit = current, before = revision;
			if (edit.cancelling) return;
			if (!confirmed && controls.question && [...edit.rows.values()].some(form => form.needsQuestion())) {
				controls.question.showModal();
				controls.question.querySelector('button')?.focus();
				return;
			}
			edit.cancelling = trackWrite(undo(edit));
			const ok = await edit.cancelling;
			edit.cancelling = undefined;
			if (ok && !edit.closed && current === edit && before === revision) view();
		},
		async done() {
			const edit = current;
			if (edit.cancelling) await edit.cancelling;
			if (edit.closed || current !== edit) return;
			const before = revision;
			for (const form of edit.rows.values()) form.done();
			const notes = [...edit.rows].filter(([key]) => key !== edit.id);
			if (notes.length) {
				await Promise.allSettled(notes.flatMap(([, form]) => form.pending));
				if (edit.closed || current !== edit || before !== revision || edit.cancelling) return;
				const failed = notes.find(([, form]) => form.owned);
				if (failed) { checkNote = { id: failed[0] }; return; }
			}
			cancelled = undefined;
			if (edit.id && edit.rows.get(edit.id)?.field().emptyName) keptName = edit.id;
			notice = '';
			view();
		}
	};
	return setContext(key, session);
}
