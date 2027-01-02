import { storyFetch } from '$lib/story-fetch.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { derived, get, writable } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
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

const fields = ['name', 'body'] as const;
const expected = { name: 'expectedName', body: 'expectedBody' } as const;
type PendingDraft = NoteDraft & {
	expectedName?: string; expectedBody?: string; deleted?: boolean; copying?: boolean;
	edits?: Partial<Record<keyof NoteDraft, symbol>>;
	paused?: keyof NoteDraft;
};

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

	function conflicts(entry: NoteEntry, draft = drafts.get(entry.id)) {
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

	function checkedEntry(id: string, row: Record<string, unknown>) {
		if (row?.id !== id || typeof row.name !== 'string' || !row.data || typeof row.data !== 'object' ||
			Array.isArray(row.data) || ('body' in row.data && row.data.body != null && typeof row.data.body !== 'string')) {
			throw new Error('Invalid note response');
		}
		return asEntry(row);
	}

	function install(entry: NoteEntry) {
		entryVersions.set(entry.id, ++version);
		entries.update(all => all.map(e => e.id === entry.id ? entry : e));
	}

	async function resolveConflict(entry: NoteEntry, choice: 'draft' | 'saved', field: keyof NoteDraft) {
		const { id } = entry;
		if (!conflicts(entry)?.[field]) return;
		const edit = drafts.get(id)?.edits?.[field];
		// A sibling PATCH can replace both the entry and the draft. Wait for it,
		// but invalidate this choice only if the reviewed field changed.
		while (saving.has(id)) await saving.get(id);
		const current = () => get(entries).find(e => e.id === id);
		if (choice === 'saved') {
			const before = current();
			const res = await storyFetch(`/api/notes/entries/${id}`, { cache: 'no-store' });
			if (res.status === 404) return markDeleted(id);
			if (!res.ok) throw new Error('Could not verify saved note');
			const row = checkedEntry(id, await res.json());
			if (before && current() === before && !saving.has(id) && !reading) install(row);
			else if (row[field] !== entry[field]) return loadEntries();
		}
		const draft = drafts.get(id);
		if (!draft || draft.edits?.[field] !== edit || current()?.[field] !== entry[field] ||
			!conflicts(entry)?.[field] || uncertain(id)) return;
		const next = { ...draft };
		if (next.paused === field) delete next.paused;
		if (choice === 'draft') {
			next[expected[field]] = entry[field];
			drafts.set(id, next);
			await flushDrafts(id);
		} else {
			delete next[field];
			delete next[expected[field]];
			if (next.name === undefined && next.body === undefined) clearDraft(id);
			else drafts.set(id, next);
		}
	}

	function editDraft(id: string, draft: NoteDraft) {
		const next = { ...drafts.get(id), ...draft };
		// Each field starts from the saved value visible when typing began.
		const entry = get(entries).find((e) => e.id === id);
		next.edits = { ...next.edits };
		for (const field of fields) {
			if (draft[field] === undefined) continue;
			next[expected[field]] ??= entry?.[field];
			next.edits[field] = Symbol();
			if (next.paused === field) delete next.paused;
		}
		drafts.set(id, next);
		if (!next.paused) saveErrors.delete(id);
		updateSaveState();
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void flushDrafts(), 300);
	}

	function eligible(id: string, disputed?: keyof NoteDraft) {
		const draft = drafts.get(id);
		if (!draft || draft.deleted || uncertain(id)) return;
		const current = get(entries).find(e => e.id === id);
		const conflict = current && conflicts(current);
		const patch = { ...draft };
		for (const field of fields) {
			if (field === disputed || conflict?.[field] || field === draft.paused) {
				delete patch[field];
				delete patch[expected[field]];
			}
		}
		if (patch.name !== undefined || patch.body !== undefined) return patch;
	}

	async function flushDrafts(id?: string, retry = false): Promise<boolean> {
		if (!id) clearTimeout(saveTimer);
		const ids = id ? [id] : [...drafts.keys()];
		const results = await Promise.all(ids.map((noteId) => {
			const active = saving.get(noteId);
			if (active) return active;
			const draft = drafts.get(noteId);
			if (!draft) return true;
			if (retry && draft.paused) drafts.set(noteId, { ...draft, paused: undefined });
			let patch = eligible(noteId);
			if (!patch) {
				saveErrors.add(noteId);
				updateSaveState();
				return false;
			}
			const task = (async () => {
				try {
					while (patch) {
						const disputed = await updateEntry(noteId, patch, `note-draft:${noteId}`);
						// Re-select from the live draft: typing can outlast another debounce.
						patch = eligible(noteId, disputed);
					}
					return !drafts.has(noteId);
				} catch {
					// A failed partial save needs Retry or fresh input in that field.
					// Neither a sibling decision nor its timer is a retry.
					const live = drafts.get(noteId);
					const row = get(entries).find(e => e.id === noteId);
					const conflict = row && conflicts(row);
					if (live && patch && conflict && conflict.name !== conflict.body) {
						const field = conflict.name ? 'body' : 'name';
						if (patch[field] !== undefined && patch[field] === live[field]) {
							drafts.set(noteId, { ...live, paused: field });
						}
					}
					return false;
				} finally {
					if (drafts.has(noteId)) saveErrors.add(noteId);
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
				clearDraft(key);
			}
		}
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
		const removed = new Set([id, ...target.notes, ...target.folders]);
		for (const key of target.notes) {
			clearDraft(key);
			entryVersions.set(key, ++version);
		}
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

	async function updateEntry(id: string, updates: PendingDraft & { folderId?: string | null }, retryKey?: string) {
		return writeEntry(() => saveEntry(id, updates, retryKey));
	}

	async function saveEntry(id: string, updates: PendingDraft & { folderId?: string | null }, retryKey?: string): Promise<keyof NoteDraft | undefined> {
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
		}, { retryKey, fields: fields.filter(field => updates[field] !== undefined) });
		if (res.status === 404) markDeleted(id);
		if (!res.ok && res.status !== 409) throw new Error('Failed to update entry');
		const data = await res.json();
		const saved = checkedEntry(id, data);
		if (!res.ok) {
			install(saved);
			// Only split a guarded pair into one field. After a single-field
			// refusal the sibling can run only if newly edited during this PATCH.
			const changed = conflicts(saved, updates);
			if (retryKey && changed && changed.name !== changed.body) {
				const sibling = changed.name ? 'body' : 'name';
				const grouped = updates[expected[sibling]] !== undefined;
				if (grouped || drafts.get(id)?.edits?.[sibling] !== updates.edits?.[sibling]) {
					return changed.name ? 'name' : 'body';
				}
			}
			throw new Error('The saved text changed');
		}
		if ((updates.name !== undefined && saved.name !== updates.name.trim()) ||
			(updates.body !== undefined && saved.body !== updates.body)) throw new Error('Unconfirmed note update');
		const draft = drafts.get(id);
		if (draft && retryKey) {
			const next = { ...draft };
			for (const field of fields) {
				if (updates[field] === undefined) continue;
				if (next[field] === updates[field]) {
					delete next[field];
					delete next[expected[field]];
				} else next[expected[field]] = saved[field];
			}
			if (next.name === undefined && next.body === undefined) clearDraft(id);
			else drafts.set(id, next);
		}
		install(saved);
		publish({ saved: data });
	}

	async function deleteEntry(id: string): Promise<void> {
		await flushDrafts(id);
		const res = await storyFetch(`/api/notes/entries/${id}`, { method: 'DELETE' });
		if (!res.ok && res.status !== 404) throw new Error('Failed to delete entry');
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
