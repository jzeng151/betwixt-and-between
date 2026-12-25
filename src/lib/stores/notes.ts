import { storyFetch } from '$lib/story-fetch.js';
import { SvelteMap } from 'svelte/reactivity';
import { get, writable } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

type NoteFolder = {
	id: string;
	name: string;
	position: number | null;
	parentId: string | null;
};

export type NoteEntry = {
	id: string;
	name: string;
	body: string;
	folderId: string | null;
	position: number | null;
};

type NoteDraft = Partial<Pick<NoteEntry, 'name' | 'body'>>;

function createNotesStore() {
	const folders = writable<NoteFolder[]>([]);
	const entries = writable<NoteEntry[]>([]);
	// Drafts survive closing Notes until saved or explicitly discarded.
	const drafts = new SvelteMap<string, NoteDraft & { expectedBody?: string }>();
	const saveState = writable<'saved' | 'unsaved' | 'saving' | 'error'>('saved');
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	const saving = new Map<string, Promise<boolean>>();
	const saveErrors = new Set<string>();
	const entryVersions = new Map<string, number>();
	let version = 0;
	let entryLoadRequest = 0;
	const entriesLoaded = writable(false);
	const entryRevision = writable(0);

	function invalidateEntries() {
		entriesLoaded.set(false);
		++entryLoadRequest;
		entryRevision.update((n) => n + 1);
	}

	function warnAboutDrafts(event: BeforeUnloadEvent) {
		if (!drafts.size) return;
		event.preventDefault();
		event.returnValue = '';
	}

	function updateSaveState() {
		if (typeof window !== 'undefined') {
			if (drafts.size) window.addEventListener('beforeunload', warnAboutDrafts);
			else window.removeEventListener('beforeunload', warnAboutDrafts);
		}
		saveState.set(saving.size ? 'saving' : saveErrors.size ? 'error' : drafts.size ? 'unsaved' : 'saved');
	}

	function hasBodyConflict(entry: NoteEntry) {
		const draft = drafts.get(entry.id);
		return draft?.expectedBody !== undefined && draft.expectedBody !== entry.body && draft.body !== entry.body;
	}

	function resolveBody(entry: NoteEntry, choice: 'draft' | 'saved') {
		const draft = drafts.get(entry.id);
		if (!draft || saving.has(entry.id) || !hasBodyConflict(entry)) return;
		if (choice === 'draft') {
			drafts.set(entry.id, { ...draft, expectedBody: entry.body });
		} else if (draft.name !== undefined) {
			drafts.set(entry.id, { name: draft.name });
		} else {
			drafts.delete(entry.id);
			saveErrors.delete(entry.id);
			failedWrites.update((errors) => errors.filter((failure) => failure.retryKey !== `note-draft:${entry.id}`));
			updateSaveState();
		}
		void flushDrafts(entry.id);
	}

	function editDraft(id: string, draft: NoteDraft) {
		const next = { ...drafts.get(id), ...draft };
		// Remember the body the writer started with, not the one visible at retry.
		if (draft.body !== undefined) next.expectedBody ??= get(entries).find((e) => e.id === id)?.body;
		drafts.set(id, next);
		saveErrors.delete(id);
		updateSaveState();
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void flushDrafts(), 300);
	}

	async function flushDrafts(id?: string): Promise<boolean> {
		if (!id) clearTimeout(saveTimer);
		const ids = id ? [id] : [...drafts.keys()];
		const results = await Promise.all(ids.map((noteId) => {
			const active = saving.get(noteId);
			if (active) return active;
			if (!drafts.has(noteId)) return true;
			const current = get(entries).find((e) => e.id === noteId);
			if (current && hasBodyConflict(current)) {
				saveErrors.add(noteId);
				updateSaveState();
				return false;
			}
			const task = (async () => {
				try {
					while (drafts.has(noteId)) {
						const draft = drafts.get(noteId)!;
						// A retry can include another field as well as the failed edit.
						await updateEntry(noteId, draft, `note-draft:${noteId}`);
						// Keep only edits that weren't in this successful PATCH.
						const remaining = { ...drafts.get(noteId) };
						if (remaining.name === draft.name) delete remaining.name;
						if (remaining.body === draft.body) {
							delete remaining.body;
							delete remaining.expectedBody;
						}
						if (remaining.name !== undefined || remaining.body !== undefined) drafts.set(noteId, remaining);
						else drafts.delete(noteId);
					}
					saveErrors.delete(noteId);
					return true;
				} catch {
					if (drafts.has(noteId)) saveErrors.add(noteId);
					return false;
				} finally {
					saving.delete(noteId);
					updateSaveState();
				}
			})();
			saving.set(noteId, task);
			updateSaveState();
			return task;
		}));
		return results.every(Boolean);
	}

	async function loadFolders(): Promise<void> {
		const res = await storyFetch('/api/notes/folders');
		if (!res.ok) throw new Error('Failed to load folders');
		const data = await res.json();
		const mapped: NoteFolder[] = data.map((r: Record<string, unknown>) => ({
			id: r.id as string,
			name: r.name as string,
			position: r.position as number | null,
			parentId: r.parentId as string | null
		}));
		const draftFolders = new Set(get(entries).filter((entry) => drafts.has(entry.id)).map((entry) => entry.folderId));
		mapped.push(...get(folders).filter((folder) => draftFolders.has(folder.id) && !mapped.some((row) => row.id === folder.id)));
		folders.set(mapped);
	}

	async function loadEntries(folderId?: string): Promise<void> {
		const request = ++entryLoadRequest;
		await Promise.all(saving.values());
		if (request !== entryLoadRequest) return;
		const startedVersion = version;
		const url = folderId ? `/api/notes/entries?folderId=${folderId}` : '/api/notes/entries';
		const res = await storyFetch(url);
		if (!res.ok) throw new Error('Failed to load entries');
		const data = await res.json();
		if (request !== entryLoadRequest) return;
		let mapped: NoteEntry[] = data.map((r: Record<string, unknown>) => ({
			id: r.id as string,
			name: r.name as string,
			body: ((r.data as Record<string, unknown>)?.body as string) ?? '',
			folderId: r.parentId as string | null,
			position: r.position as number | null
		}));
		// The editor overlays only dirty fields. Keep an older row only if its draft
		// would disappear entirely, or if a write finished during this read.
		mapped = mapped.filter((entry) => (entryVersions.get(entry.id) ?? 0) <= startedVersion);
		const loaded = new Set(mapped.map((entry) => entry.id));
		mapped.push(...get(entries).filter((entry) =>
			!loaded.has(entry.id) && (!folderId || entry.folderId === folderId) &&
			(drafts.has(entry.id) || (entryVersions.get(entry.id) ?? 0) > startedVersion)
		));

		if (folderId) {
			// Merge: replace entries for this folder, keep others
			entries.update((all) => {
				const others = all.filter((e) => e.folderId !== folderId);
				return [...others, ...mapped];
			});
		} else {
			entries.set(mapped);
			entriesLoaded.set(true);
		}
	}

	async function createFolder(name: string): Promise<NoteFolder> {
		const res = await storyFetch('/api/notes/folders', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name })
		});
		if (!res.ok) throw new Error('Failed to create folder');
		const data = await res.json();
		const folder: NoteFolder = {
			id: data.id,
			name: data.name,
			position: data.position,
			parentId: data.parentId
		};
		folders.update((all) => [...all, folder]);
		await entities.applyNoteMutation({ saved: data });
		await entities.refreshAfterMutation().catch(() => {});
		return folder;
	}

	async function renameFolder(id: string, name: string): Promise<void> {
		const res = await storyFetch(`/api/notes/folders/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name })
		});
		if (!res.ok) throw new Error('Failed to rename folder');
		const data = await res.json();
		folders.update((all) => all.map((f) => (f.id === id ? { ...f, name: data.name } : f)));
		await entities.applyNoteMutation({ saved: data });
		await entities.refreshAfterMutation().catch(() => {});
	}

	async function deleteFolder(id: string): Promise<void> {
		const entryIds = get(entries).filter((entry) => entry.folderId === id).map((entry) => entry.id);
		await Promise.all(entryIds.map((entryId) => flushDrafts(entryId)));
		const res = await storyFetch(`/api/notes/folders/${id}`, { method: 'DELETE' });
		if (!res.ok && res.status !== 404) throw new Error('Failed to delete folder');
		for (const entryId of entryIds) {
			drafts.delete(entryId);
			saveErrors.delete(entryId);
			entryVersions.set(entryId, ++version);
		}
		updateSaveState();
		folders.update((all) => all.filter((f) => f.id !== id));
		entries.update((all) => all.filter((e) => e.folderId !== id));
		await entities.applyNoteMutation({ deletedId: id });
		// A failed reference refresh must not turn a successful note write into an unsaved draft.
		await entities.refreshAfterMutation().catch(() => {});
	}

	async function createEntry(name: string, folderId: string | null): Promise<NoteEntry> {
		const res = await storyFetch('/api/notes/entries', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, body: '', parentId: folderId })
		});
		if (!res.ok) throw new Error('Failed to create entry');
		const data = await res.json();
		const entry: NoteEntry = {
			id: data.id,
			name: data.name,
			body: '',
			folderId: data.parentId,
			position: data.position
		};
		entryVersions.set(entry.id, ++version);
		entries.update((all) => [...all, entry]);
		await entities.applyNoteMutation({ saved: data });
		await entities.refreshAfterMutation().catch(() => {});
		return entry;
	}

	async function updateEntry(id: string, updates: NoteDraft & { expectedBody?: string; folderId?: string | null }, retryKey?: string): Promise<void> {
		const payload: Record<string, unknown> = {};
		if (updates.name !== undefined) payload.name = updates.name;
		if (updates.body !== undefined) {
			payload.body = updates.body;
			payload.expectedBody = updates.expectedBody;
		}
		if (updates.folderId !== undefined) payload.folderId = updates.folderId;

		const res = await storyFetch(`/api/notes/entries/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		}, { retryKey });
		if (!res.ok && res.status !== 409) throw new Error('Failed to update entry');
		const data = await res.json();
		// Typing during this save starts from our own acknowledged text. A 409
		// supplies the competing saved row instead, even if the list is stale.
		const draft = drafts.get(id);
		if (res.ok && draft && updates.body !== undefined && retryKey) {
			drafts.set(id, { ...draft, expectedBody: updates.body });
		}
		entryVersions.set(id, ++version);
		entries.update((all) =>
			all.map((e) =>
				e.id === id
					? {
							...e,
							name: data.name ?? e.name,
							body: ((data.data as Record<string, unknown>)?.body as string) ?? e.body,
							folderId: data.parentId
						}
					: e
			)
		);
		if (!res.ok) throw new Error('The saved text changed');
		await entities.applyNoteMutation({ saved: data });
		await entities.refreshAfterMutation().catch(() => {});
	}

	async function deleteEntry(id: string): Promise<void> {
		await flushDrafts(id);
		const res = await storyFetch(`/api/notes/entries/${id}`, { method: 'DELETE' });
		if (!res.ok && res.status !== 404) throw new Error('Failed to delete entry');
		drafts.delete(id);
		saveErrors.delete(id);
		entryVersions.set(id, ++version);
		updateSaveState();
		entries.update((all) => all.filter((e) => e.id !== id));
		await entities.applyNoteMutation({ deletedId: id });
		await entities.refreshAfterMutation().catch(() => {});
	}

	return {
		entriesLoaded,
		entryRevision,
		invalidateEntries,
		folders,
		entries,
		drafts,
		saveState,
		editDraft,
		hasBodyConflict,
		resolveBody,
		flushDrafts,
		loadFolders,
		loadEntries,
		createFolder,
		renameFolder,
		deleteFolder,
		createEntry,
		updateEntry,
		deleteEntry
	};
}

export const notesStore = createNotesStore();
export const noteFolders = notesStore.folders;
export const noteEntries = notesStore.entries;
