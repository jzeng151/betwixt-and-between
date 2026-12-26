import { storyFetch } from '$lib/story-fetch.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { get, writable } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';

export type FolderPreview = { notes: string[]; folders: string[]; others: string[] };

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

type PendingDraft = NoteDraft & { expectedName?: string; expectedBody?: string; deleted?: boolean; copying?: boolean };

function createNotesStore() {
	const folders = writable<NoteFolder[]>([]);
	const entries = writable<NoteEntry[]>([]);
	// Drafts survive closing Notes until saved or explicitly discarded.
	const drafts = new SvelteMap<string, PendingDraft>();
	const saveState = writable<'saved' | 'unsaved' | 'saving' | 'error'>('saved');
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	const deletingNotes = new SvelteSet<string>();
	const saving = new Map<string, Promise<boolean>>();
	const saveErrors = new Set<string>();
	const entryVersions = new Map<string, number>();
	let version = 0;
	let folderLoadRequest = 0;
	let entryLoadRequest = 0;
	let fullLoad = 0;
	const folderLoads = new Map<string, number>();
	const loadedFolders = new Map<string, number>();
	const entriesLoaded = writable(false);
	const entryRevision = writable(0);

	function invalidateEntries() {
		entriesLoaded.set(false);
		fullLoad = ++entryLoadRequest;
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

	function conflicts(entry: NoteEntry) {
		const draft = drafts.get(entry.id);
		if (!draft || draft.deleted) return null;
		const name = draft.expectedName !== undefined && draft.expectedName !== entry.name && draft.name?.trim() !== entry.name;
		const body = draft.expectedBody !== undefined && draft.expectedBody !== entry.body && draft.body !== entry.body;
		return name || body ? { name, body } : null;
	}

	function clearDraft(id: string) {
		drafts.delete(id);
		saveErrors.delete(id);
		failedWrites.update((errors) => errors.filter((failure) => failure.retryKey !== `note-draft:${id}`));
		updateSaveState();
	}

	function markDeleted(id: string) {
		const draft = drafts.get(id);
		if (!draft || draft.deleted) return;
		drafts.set(id, { ...draft, deleted: true });
		saveErrors.add(id);
		updateSaveState();
	}

	function removeLocalEntry(id: string) {
		entryVersions.set(id, ++version);
		entries.update((all) => all.filter((e) => e.id !== id));
		clearDraft(id);
	}

	async function recoverDraft(entry: NoteEntry, copy: boolean) {
		const draft = drafts.get(entry.id);
		if (!draft?.deleted || draft.copying) return;
		if (!copy) return removeLocalEntry(entry.id);
		const pending = { ...draft, copying: true };
		drafts.set(entry.id, pending);
		try {
			// The sidebar may still include a deleted folder to keep its drafts reachable.
			const folderId = entry.folderId && (await fetchFolders()).some((f) => f.id === entry.folderId)
				? entry.folderId : null;
			const created = await createEntry(draft.name?.trim() || entry.name, folderId,
				draft.body ?? entry.body, `note-draft:${entry.id}`);
			if (drafts.get(entry.id) !== pending) return;
			removeLocalEntry(entry.id);
			return created;
		} finally {
			if (drafts.get(entry.id) === pending) drafts.set(entry.id, draft);
		}
	}

	async function resolveConflict(entry: NoteEntry, choice: 'draft' | 'saved') {
		const conflict = conflicts(entry);
		if (!conflict || saving.has(entry.id)) return;
		const draft = drafts.get(entry.id);
		if (choice === 'saved') {
			// This choice can discard the last copy without a PATCH. Check it still exists.
			const res = await storyFetch(`/api/notes/entries/${entry.id}`);
			if (res.status === 404) return markDeleted(entry.id);
			if (!res.ok) throw new Error('Could not verify saved note');
			const row = await res.json();
			if (drafts.get(entry.id) !== draft || saving.has(entry.id)) return;
			if (row.name !== entry.name || (row.data?.body ?? '') !== entry.body) return loadEntries();
			if (!get(entries).includes(entry)) return;
		}
		const next = { ...draft };
		if (conflict.name) {
			if (choice === 'draft') next.expectedName = entry.name;
			else {
				delete next.name;
				delete next.expectedName;
			}
		}
		if (conflict.body) {
			if (choice === 'draft') next.expectedBody = entry.body;
			else {
				delete next.body;
				delete next.expectedBody;
			}
		}
		if (next.name === undefined && next.body === undefined) return clearDraft(entry.id);
		drafts.set(entry.id, next);
		void flushDrafts(entry.id);
	}

	function editDraft(id: string, draft: NoteDraft) {
		const next = { ...drafts.get(id), ...draft };
		// Each field starts from the saved value visible when typing began.
		const entry = get(entries).find((e) => e.id === id);
		if (draft.name !== undefined) next.expectedName ??= entry?.name;
		if (draft.body !== undefined) next.expectedBody ??= entry?.body;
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
			if (drafts.get(noteId)?.deleted || (current && conflicts(current))) {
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
						if (remaining.name === draft.name) {
							delete remaining.name;
							delete remaining.expectedName;
						}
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

	async function fetchFolders(): Promise<NoteFolder[]> {
		const res = await storyFetch('/api/notes/folders');
		if (!res.ok) throw new Error('Failed to load folders');
		const data = await res.json();
		return data.map((r: Record<string, unknown>) => ({
			id: r.id as string,
			name: r.name as string,
			position: r.position as number | null,
			parentId: r.parentId as string | null
		}));
	}

	async function loadFolders(): Promise<void> {
		const request = ++folderLoadRequest;
		const mapped = await fetchFolders();
		if (request !== folderLoadRequest) return;
		const draftFolders = new Set(get(entries).filter((entry) => drafts.has(entry.id)).map((entry) => entry.folderId));
		mapped.push(...get(folders).filter((folder) => draftFolders.has(folder.id) && !mapped.some((row) => row.id === folder.id)));
		folders.set(mapped);
	}

	async function loadEntries(folderId?: string): Promise<void> {
		const request = ++entryLoadRequest;
		if (folderId) folderLoads.set(folderId, request);
		else fullLoad = request;
		const outdated = () => request < fullLoad || (folderId && folderLoads.get(folderId) !== request);
		await Promise.all(saving.values());
		if (outdated()) return;
		const startedVersion = version;
		const url = folderId ? `/api/notes/entries?folderId=${folderId}` : '/api/notes/entries';
		const res = await storyFetch(url);
		if (!res.ok) throw new Error('Failed to load entries');
		const data = await res.json();
		if (outdated()) return;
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
		// A newer folder read replaces only its slice, not the rest of a full list.
		if (folderId) loadedFolders.set(folderId, request);
		else {
			const newer = (entry: NoteEntry) => (loadedFolders.get(entry.folderId ?? '') ?? 0) > request;
			const keep = get(entries).filter(newer);
			const ids = new Set(keep.map((entry) => entry.id));
			mapped = [...mapped.filter((entry) => !newer(entry) && !ids.has(entry.id)), ...keep];
		}
		const loaded = new Set(mapped.map((entry) => entry.id));
		if (!folderId) {
			for (const id of drafts.keys()) {
				if (!loaded.has(id) && (entryVersions.get(id) ?? 0) <= startedVersion && !saving.has(id)) markDeleted(id);
			}
		}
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

	async function previewFolder(id: string): Promise<FolderPreview> {
		const res = await storyFetch(`/api/notes/folders/${id}`, { cache: 'no-store' });
		if (!res.ok) throw new Error('Failed to count notes');
		const preview = await res.json();
		if (![preview.notes, preview.folders, preview.others].every(Array.isArray)) throw new Error('Incomplete count');
		return preview;
	}

	async function deleteFolder(id: string, preview?: FolderPreview): Promise<boolean> {
		const entryIds = preview?.notes ?? get(entries).filter((entry) => entry.folderId === id).map((entry) => entry.id);
		// Stay read-only even if Notes is closed and reopened during the request.
		if (entryIds.some((key) => deletingNotes.has(key))) return false;
		for (const key of entryIds) deletingNotes.add(key);
		try {
			return await removeFolder(id, entryIds, preview);
		} finally {
			for (const key of entryIds) deletingNotes.delete(key);
		}
	}

	async function removeFolder(id: string, entryIds: string[], preview?: FolderPreview) {
		await Promise.all(entryIds.map((entryId) => flushDrafts(entryId)));
		// A changed preview needs a new confirmation, not a failed-write warning.
		const deletion = storyFetch(`/api/notes/folders/${id}`, {
			method: 'DELETE',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(preview)
		}, { required: false }).then((res) => {
			if (res.status === 409) return false;
			if (!res.ok && res.status !== 404) throw new Error('Failed to delete folder');
			return true;
		});
		if (!await trackWrite(deletion, `delete-folder:${id}`)) return false;
		const removed = new Set([id, ...entryIds, ...(preview?.folders ?? [])]);
		for (const entryId of entryIds) {
			clearDraft(entryId);
			entryVersions.set(entryId, ++version);
		}
		++folderLoadRequest;
		folders.update((all) => all.filter((f) => !removed.has(f.id)));
		entries.update((all) => all.filter((e) => !removed.has(e.id)));
		await entities.applyNoteMutation({ deletedId: id });
		// A failed reference refresh must not turn a successful note write into an unsaved draft.
		await entities.refreshAfterMutation().catch(() => {});
		return true;
	}

	async function createEntry(name: string, folderId: string | null, body = '', retryKey?: string): Promise<NoteEntry> {
		const res = await storyFetch('/api/notes/entries', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, body, parentId: folderId })
		}, { retryKey });
		if (!res.ok) throw new Error('Failed to create entry');
		const data = await res.json();
		const entry: NoteEntry = {
			id: data.id,
			name: data.name,
			body,
			folderId: data.parentId,
			position: data.position
		};
		entryVersions.set(entry.id, ++version);
		entries.update((all) => [...all, entry]);
		await entities.applyNoteMutation({ saved: data });
		await entities.refreshAfterMutation().catch(() => {});
		return entry;
	}

	async function updateEntry(id: string, updates: PendingDraft & { folderId?: string | null }, retryKey?: string): Promise<void> {
		const payload: Record<string, unknown> = {};
		if (updates.name !== undefined) {
			payload.name = updates.name;
			payload.expectedName = updates.expectedName;
		}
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
		if (res.status === 404) markDeleted(id);
		if (!res.ok && res.status !== 409) throw new Error('Failed to update entry');
		const data = await res.json();
		// Typing during this save starts from our own acknowledged text. A 409
		// supplies the competing saved row instead, even if the list is stale.
		const draft = drafts.get(id);
		if (res.ok && draft && retryKey) {
			const next = { ...draft };
			if (updates.name !== undefined) next.expectedName = data.name;
			if (updates.body !== undefined) next.expectedBody = updates.body;
			drafts.set(id, next);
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
		removeLocalEntry(id);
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
		conflicts,
		resolveConflict,
		recoverDraft,
		flushDrafts,
		loadFolders,
		loadEntries,
		createFolder,
		renameFolder,
		deletingNotes,
		previewFolder,
		deleteFolder,
		createEntry,
		updateEntry,
		deleteEntry
	};
}

export const notesStore = createNotesStore();
export const noteFolders = notesStore.folders;
export const noteEntries = notesStore.entries;
