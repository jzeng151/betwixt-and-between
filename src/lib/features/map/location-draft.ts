import { get } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

// The entity endpoint accepts draftId only for Characters. Never assume a
// same-named Location is ours. Offer a newly appeared row for explicit use
// instead of silently posting another Location after an ambiguous failure.
export function locationDraft() {
	let attempt: { name: string; known: Set<string>; key: symbol; offered?: string | null } | undefined;

	async function save(name: string, confirm: boolean) {
		if (attempt?.name !== name) {
			attempt = { name, known: new Set(get(entities).map((e) => e.id)), key: Symbol() };
		}
		const draft = attempt;
		async function checkSaved(accept: boolean) {
			try {
				await entities.refreshAfterMutation();
			} catch {
				throw new Error('Could not check saved locations. Try again when connected.');
			}
			const matches = get(entities).filter((e) =>
				e.type === 'Location' && !draft.known.has(e.id) && e.name === name
			);
			if (matches.length > 1) {
				throw new Error('Several new locations have this name. Cancel and choose a saved location.');
			}
			const candidate = matches[0];
			if (candidate && accept && candidate.id === draft.offered) {
				attempt = undefined;
				return candidate;
			}
			if (candidate) {
				failedWrites.update((errors) => errors.filter((e) => e.retryKey !== draft.key));
				draft.offered = candidate.id;
				throw new Error(`A new location named “${name}” appeared. Press Enter to use it or cancel to choose another.`);
			}
		}
		if (draft.offered !== undefined) {
			const saved = await checkSaved(confirm);
			if (saved) return saved;
		}
		try {
			const created = await entities.createEntity('Location', name, { retryKey: draft.key });
			attempt = undefined;
			return created;
		} catch {
			draft.offered = null;
			await checkSaved(false);
			throw new Error("Couldn't confirm the new location. Try again.");
		}
	}
	return { save, offered: () => attempt?.offered && attempt.name, reset: () => { attempt = undefined; } };
}
