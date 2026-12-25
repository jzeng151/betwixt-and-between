import { getContext, setContext } from 'svelte';
import { get, writable } from 'svelte/store';
import { entities, type Entity } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';
import { registerDraft } from './draft-window.svelte.js';

const key = Symbol('first-character draft');

// Only this editor subtree sees the working copies. In particular the desktop,
// Wiki, export, and session window snapshot never see a draft entity or note.
function createDraft() {
	const markEdited = registerDraft();
	function entry(type: 'Character' | 'Note', name: string): Entity {
		return {
			id: crypto.randomUUID(), type, name, data: {}, parentId: null, position: null,
			createdAt: new Date(), updatedAt: new Date()
		};
	}
	const character = entry('Character', 'New Character');
	const rows = writable([character]);
	const retryKey = Symbol('create character');
	return {
		id: character.id,
		subscribe: rows.subscribe,
		updateEntity(id: string, patch: Partial<Pick<Entity, 'name' | 'data'>>) {
			markEdited?.();
			rows.update(all => all.map(e => e.id === id ? { ...e, ...patch } : e));
		},
		addNote() {
			markEdited?.();
			const note = entry('Note', 'Untitled Note');
			rows.update(all => [...all, note]);
			return note;
		},
		removeNote(id: string) { rows.update(all => all.filter(e => e.id !== id)); },
		save() {
			const [character, ...notes] = get(rows);
			return entities.createEntity('Character', character.name, {
				draftId: character.id,
				data: character.data,
				notes: notes.map(n => ({ name: n.name, body: String(n.data.body ?? '') })),
				retryKey
			});
		},
		dispose() { failedWrites.update(all => all.filter(f => f.retryKey !== retryKey)); }
	};
}

export function provideCharacterDraft() { return setContext(key, createDraft()); }
export function getCharacterDraft() { return getContext<ReturnType<typeof createDraft> | undefined>(key); }
export function editorEntities() { return getCharacterDraft() ?? entities; }
