import { storyFetch } from '$lib/story-fetch.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { derived, get, writable } from 'svelte/store';
import { entities, retireDrafts } from '$lib/stores/entities.js';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';

export type FolderPreview = { notes: string[]; folders: string[]; others: string[]; revisions?: string[] };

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
	const uncertainDeletes = new SvelteMap<string, FolderPreview>();
	const uncertain = (id: string) => [...uncertainDeletes.values()].some(target => target.notes.includes(id));
	const saving = new Map<string, Promise<boolean>>();
	const saveErrors = new Set<string>();
	const entryVersions = new Map<string, number>();
	let version = 0;
	let folderLoadRequest = 0;
	let entryLoadRequest = 0;
	let reading = 0;
	let writing = 0;
	let readVersion = 0;
	let needsRefresh = false;
	const listStatus = writable<'idle' | 'loaded' | 'error'>('idle');
	const entryRevision = writable(0);

	function invalidateEntries() {
		listStatus.set('idle');
		++entryLoadRequest;
		entryRevision.update((n) => n + 1);
	}

	function warnAboutDrafts(event: BeforeUnloadEvent) {
		if (!drafts.size && !uncertainDeletes.size) return;
		event.preventDefault();
		event.returnValue = '';
	}

	function updateSaveState() {
		if (typeof window !== 'undefined') {
			if (drafts.size || uncertainDeletes.size) window.addEventListener('beforeunload', warnAboutDrafts);
			else window.removeEventListener('beforeunload', warnAboutDrafts);
		}
		saveState.set(saving.size ? 'saving' : saveErrors.size || uncertainDeletes.size ? 'error' : drafts.size ? 'unsaved' : 'saved');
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
			if (uncertain(noteId) || drafts.get(noteId)?.deleted || (current && conflicts(current))) {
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
					void refreshWhenIdle().catch(() => {});
				}
			})();
			saving.set(noteId, task);
			updateSaveState();
			return task;
		}));
		return (id !== undefined || !uncertainDeletes.size) && results.every(Boolean);
	}

	async function fetchFolders(options?: RequestInit): Promise<NoteFolder[]> {
		const res = await storyFetch('/api/notes/folders', options);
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

	function asEntry(row: Record<string, unknown>): NoteEntry {
		return {
			id: row.id as string, name: row.name as string,
			body: ((row.data as Record<string, unknown>)?.body as string) ?? '',
			folderId: row.parentId as string | null, position: row.position as number | null
		};
	}

	// Neither timestamps nor request order prove which snapshot the server read last.
	// Coalesce overlaps into one full read after all the competing work settles.
	async function refreshWhenIdle() {
		if (!needsRefresh || reading || writing || saving.size) return;
		needsRefresh = false;
		await loadEntries();
	}

	async function loadEntries(folderId?: string): Promise<void> {
		const request = ++entryLoadRequest;
		if (!reading) readVersion = version;
		if (reading || writing || saving.size) needsRefresh = true;
		reading++;
		try {
			await Promise.all(saving.values());
			if (request !== entryLoadRequest) return;
			const url = folderId ? `/api/notes/entries?folderId=${folderId}` : '/api/notes/entries';
			const res = await storyFetch(url);
			if (!res.ok) throw new Error('Failed to load entries');
			const rows = await res.json();
			if (request !== entryLoadRequest) return;
			const keep = (id: string) => (entryVersions.get(id) ?? 0) > readVersion ||
				(needsRefresh && drafts.has(id)) || deletingNotes.has(id) || uncertain(id);
			const merged = new Map<string, NoteEntry>();
			for (const row of rows) if (!keep(row.id)) merged.set(row.id, asEntry(row));
			for (const entry of get(entries)) {
				const { id } = entry;
				// A move in a filtered list must replace the old location, not append a duplicate.
				if (merged.has(id)) continue;
				if (keep(id) || (folderId && entry.folderId !== folderId)) merged.set(id, entry);
				else if (drafts.has(id)) {
					merged.set(id, entry);
					if (!folderId && !saving.has(id)) markDeleted(id);
				} else if (writing) entryVersions.set(id, ++version);
			}
			entries.set([...merged.values()]);
			if (!folderId) listStatus.set('loaded');
		} catch (error) {
			// The final full read can belong to a superseded UI request, or to no window at all.
			if (!folderId && request === entryLoadRequest) listStatus.set('error');
			throw error;
		} finally {
			reading--;
			await refreshWhenIdle();
		}
	}

	// Updating the other windows can itself wait on a previous snapshot. Neither
	// that wait nor the follow-up GET is part of saving the writer's changes.
	function publish(mutation: Parameters<typeof entities.applyNoteMutation>[0]) {
		void entities.applyNoteMutation(mutation).then(() => entities.refreshAfterMutation()).catch(() => {});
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
		publish({ saved: data });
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
		publish({ saved: data });
	}

	async function previewFolder(id: string): Promise<FolderPreview> {
		await flushDrafts();
		const res = await storyFetch(`/api/notes/folders/${id}`, { cache: 'no-store' });
		if (!res.ok) throw new Error('Failed to count notes');
		const preview = await res.json();
		if (![preview.notes, preview.folders, preview.others].every(Array.isArray)) throw new Error('Incomplete count');
		return preview;
	}

	async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>) {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => { controller.abort(); reject(new Error('Timed out')); }, ms);
		});
		try {
			return await Promise.race([run(controller.signal), timeout]);
		} finally {
			clearTimeout(timer!);
		}
	}

	// A missing folder doesn't imply a missing note: it may have moved since preview.
	async function reconcileDeletion(id: string, preview: FolderPreview) {
		++entryLoadRequest;
		const [currentFolders, rows] = await withDeadline(5_000, async (signal) => {
			const options = { signal, cache: 'no-store' } as const;
			const [list, response] = await Promise.all([fetchFolders(options), storyFetch('/api/notes/entries', options)]);
			if (!response.ok) throw new Error('Could not check notes');
			const data: Record<string, unknown>[] = await response.json();
			return [list, data.map(asEntry)] as const;
		});
		const live = new Map(rows.map(row => [row.id, row]));
		const remaining = new Set(currentFolders.map(folder => folder.id));
		const merged = new Map(get(entries).map(entry => [entry.id, entry]));
		for (const key of preview.notes) {
			entryVersions.set(key, ++version);
			const row = live.get(key);
			if (row) merged.set(key, row);
			else if (uncertainDeletes.has(id) && drafts.has(key)) {
				// Typing after a timeout wasn't part of the confirmed deletion.
				markDeleted(key);
			} else {
				merged.delete(key);
				retireDrafts(key);
			}
		}
		for (const key of [id, ...preview.folders]) if (!remaining.has(key) && !live.has(key)) retireDrafts(key);
		++folderLoadRequest;
		folders.set(currentFolders);
		entries.set([...merged.values()]);
		void entities.refreshAfterMutation().catch(() => {});
		return remaining.has(id) ? 'present' : 'deleted';
	}

	async function deleteFolder(id: string, preview?: FolderPreview) {
		const pending = uncertainDeletes.get(id);
		const target = pending ?? preview ?? {
			notes: get(entries).filter(entry => entry.folderId === id).map(entry => entry.id), folders: [], others: []
		};
		if (target.notes.some(key => deletingNotes.has(key))) return 'changed';
		for (const key of target.notes) deletingNotes.add(key);
		try {
			const result = await trackWrite(pending ? reconcileDeletion(id, target) : removeFolder(id, target, preview),
				`delete-folder:${id}`);
			uncertainDeletes.delete(id);
			return result;
		} catch (error) {
			uncertainDeletes.set(id, target);
			throw error;
		} finally {
			for (const key of target.notes) deletingNotes.delete(key);
			updateSaveState();
		}
	}

	async function removeFolder(id: string, target: FolderPreview, preview?: FolderPreview) {
		await Promise.all(target.notes.map(key => flushDrafts(key)));
		const res = await withDeadline(30_000, signal => storyFetch(`/api/notes/folders/${id}`, {
			method: 'DELETE', signal,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(preview)
		}, { required: false })).catch(() => null);
		if (res?.status === 409) return 'changed';
		if (!res?.ok) return reconcileDeletion(id, target);
		const removed = new Set([id, ...target.notes, ...target.folders, ...target.others]);
		for (const key of removed) retireDrafts(key);
		for (const key of target.notes) entryVersions.set(key, ++version);
		++folderLoadRequest;
		folders.update((all) => all.filter((f) => !removed.has(f.id)));
		entries.update((all) => all.filter((e) => !removed.has(e.id)));
		publish({ deletedId: id });
		return 'deleted';
	}

	async function writeEntry<T>(write: () => Promise<T>): Promise<T> {
		if (reading) needsRefresh = true;
		writing++;
		try {
			return await write();
		} finally {
			writing--;
			void refreshWhenIdle().catch(() => {});
		}
	}

	async function createEntry(name: string, folderId: string | null, body = '', retryKey?: string): Promise<NoteEntry> {
		return writeEntry(async () => {
			const started = version;
			const res = await storyFetch('/api/notes/entries', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, body, parentId: folderId })
			}, { retryKey });
			if (!res.ok) throw new Error('Failed to create entry');
			const data = await res.json();
			const entry = asEntry(data);
			// A list can expose the new note before its POST reply. The writer
			// may already have edited or deleted it by the time we get here.
			const current = get(entries).find(e => e.id === entry.id);
			if ((entryVersions.get(entry.id) ?? 0) > started) return current ?? entry;
			if (!current) {
				entryVersions.set(entry.id, ++version);
				entries.update(all => [...all, entry]);
			}
			if (current && needsRefresh) void entities.refreshAfterMutation().catch(() => {});
			else publish({ saved: data });
			return current ?? entry;
		});
	}

	async function updateEntry(id: string, updates: PendingDraft & { folderId?: string | null }, retryKey?: string): Promise<void> {
		return writeEntry(() => saveEntry(id, updates, retryKey));
	}

	async function saveEntry(id: string, updates: PendingDraft & { folderId?: string | null }, retryKey?: string): Promise<void> {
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
		const saved = asEntry(data);
		entries.update((all) => all.map(e => e.id === id ? saved : e));
		if (!res.ok) throw new Error('The saved text changed');
		publish({ saved: data });
	}

	async function deleteEntry(id: string): Promise<void> {
		await flushDrafts(id);
		const res = await storyFetch(`/api/notes/entries/${id}`, { method: 'DELETE' });
		if (!res.ok && res.status !== 404) throw new Error('Failed to delete entry');
		retireDrafts(id);
		removeLocalEntry(id);
		publish({ deletedId: id });
	}

	return {
		listStatus,
		entriesLoaded: derived(listStatus, status => status === 'loaded'),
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
		clearDraft,
		removeLocalEntry,
		waitForSave: (id: string) => saving.get(id) ?? (!saveErrors.has(id) && drafts.has(id) ? flushDrafts(id) : undefined),
		flushDrafts,
		loadFolders,
		loadEntries,
		createFolder,
		renameFolder,
		deletingNotes,
		uncertainDeletes,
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
