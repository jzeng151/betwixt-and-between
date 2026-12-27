import { getContext, setContext, untrack } from 'svelte';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { entityForm } from './pending-commit.js';

const key = Symbol('entry editor');
export const editingEntry = () => getContext<ReturnType<typeof entrySession> | undefined>(key);

// Each Edit owns its receipts, even when two windows share the same drafts.
export function entrySession(entities: Parameters<typeof entityForm>[0], target: () => string | null | undefined,
	editing: () => boolean, view: () => void) {
	let revision = 0;
	let notice = $state('');
	let kept = $state.raw<string[]>([]);
	const id = $derived(target());
	const active = $derived(editing());
	const current = $derived.by(() => ({ id, active, rows: new Map<string, ReturnType<typeof entityForm>>(),
		kept: new Map<string, number>(),
		keep(what: string) { this.kept.set(what, (this.kept.get(what) ?? 0) + 1); }, cancelling: undefined as Promise<boolean> | undefined }));
	function row(id: string) {
		const { rows } = current;
		if (!rows.has(id)) rows.set(id, entityForm(entities, id));
		return rows.get(id)!;
	}
	$effect(() => {
		const edit = current;
		if (!edit.active) return;
		notice = '';
		kept = [];
		untrack(() => { for (const form of edit.rows.values()) form.mounted = true; });
		return () => {
			const release = () => { for (const form of edit.rows.values()) form.mounted = false; };
			if (edit.cancelling) void edit.cancelling.then(release);
			else { for (const form of edit.rows.values()) form.save(); release(); }
		};
	});
	async function undo(edit: typeof current) {
		const results = await Promise.allSettled([...edit.rows.values()].map(form => form.cancel()));
		if (current !== edit) return false;
		if (results.some(r => r.status === 'rejected')) {
			notice = "Couldn't undo your changes. Press Cancel to try again, or Done to keep them.";
			return false;
		}
		notice = results.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : [])[0] ?? '';
		kept = [...edit.kept].map(([what, count]) => what.endsWith(' note') ? `${count} ${what}${count > 1 ? 's' : ''}` : what);
		return ![...edit.rows.values()].some(form => form.owned);
	}
	const session = {
		row, get current() { return current; },
		get notice() { return notice; },
		get kept() { return kept.length ? `Kept: ${kept.join(', ')}.` : ''; },
		button: undefined as HTMLButtonElement | undefined,
		question: undefined as HTMLDialogElement | undefined,
		typed() { revision++; },
		async cancel(confirmed = false) {
			const edit = current, before = revision;
			if (edit.cancelling) return;
			if (!confirmed && session.question && [...edit.rows.values()].some(form => form.needsQuestion())) {
				session.question.showModal();
				session.question.querySelector('button')?.focus();
				return;
			}
			edit.cancelling = trackWrite(undo(edit));
			const ok = await edit.cancelling;
			edit.cancelling = undefined;
			if (ok && current === edit && before === revision) view();
		},
		async done() {
			const edit = current;
			if (edit.cancelling) await edit.cancelling;
			if (current !== edit) return;
			for (const form of edit.rows.values()) form.done();
			notice = '';
			view();
		}
	};
	return setContext(key, session);
}
