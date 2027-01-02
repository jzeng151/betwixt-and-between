import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';
import { notesStore, noteFolders, noteEntries } from '../../src/lib/stores/notes.js';
import { entities, entityLoadStatus } from '../../src/lib/stores/entities.js';
import { boardImport, sendReferenceToBoard } from '../../src/lib/features/whiteboard/send-to-board.js';

// =============================================================================
// Helpers
// =============================================================================

function makeResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
	} as unknown as Response;
}

// Notes acknowledges a write before the ordered entity store publishes it.
// Check the actual refresh outcome, not the number of intervening microtasks.
async function published(ok: boolean, requests = 2) {
	await vi.waitFor(() => {
		expect(globalThis.fetch).toHaveBeenCalledTimes(requests);
		expect(get(entityLoadStatus)).toBe(ok ? 'ready' : 'error');
	});
}

beforeEach(async () => {
	failedWrites.set([]);
	boardImport.set(null);
	// Reset stores by loading empty
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([])) as unknown as typeof fetch;
	await notesStore.loadFolders();
	await notesStore.loadEntries();
	await entities.load();
});

// =============================================================================
// loadFolders()
// =============================================================================

describe('notesStore.loadFolders', () => {
	it('fetches /api/notes/folders and populates store', async () => {
		const data = [
			{ id: 'f1', name: 'World Lore', type: 'Note', data: { isFolder: true }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 },
			{ id: 'f2', name: 'Characters', type: 'Note', data: { isFolder: true }, parentId: null, position: 1, createdAt: 0, updatedAt: 0 }
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(data)) as unknown as typeof fetch;

		await notesStore.loadFolders();

		expect(get(noteFolders)).toHaveLength(2);
		expect(get(noteFolders)[0]).toEqual({ id: 'f1', name: 'World Lore', position: 0, parentId: null });
	});
});

// =============================================================================
// loadEntries()
// =============================================================================

describe('notesStore.loadEntries', () => {
	it('fetches all entries without folder filter', async () => {
		const data = [
			{ id: 'e1', name: 'Note A', type: 'Note', data: { body: 'hello' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 }
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(data)) as unknown as typeof fetch;

		await notesStore.loadEntries();

		expect(get(noteEntries)).toHaveLength(1);
		expect(get(noteEntries)[0]).toEqual({ id: 'e1', name: 'Note A', body: 'hello', folderId: 'f1', position: 0 });
	});

	it('filters by folderId query param', async () => {
		const data = [
			{ id: 'e2', name: 'Note B', type: 'Note', data: { body: '' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 }
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(data)) as unknown as typeof fetch;

		await notesStore.loadEntries('f1');

		expect(globalThis.fetch).toHaveBeenCalledWith('/api/notes/entries?folderId=f1');
	});
});

// =============================================================================
// createFolder()
// =============================================================================

describe('notesStore.createFolder', () => {
	it.each([true, false])('keeps the created folder cached when entity refresh succeeds: %s', async (refreshOk) => {
		const created = { id: 'f3', name: 'New Folder', type: 'Note', data: { isFolder: true }, parentId: null, position: null, createdAt: 0, updatedAt: 0 };
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse(created, true, 201))
			.mockResolvedValue(makeResponse([created], refreshOk, refreshOk ? 200 : 503)) as unknown as typeof fetch;

		const result = await notesStore.createFolder('New Folder');

		expect(globalThis.fetch).toHaveBeenCalledWith('/api/notes/folders', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'New Folder' })
		});
		expect(result.id).toBe('f3');
		expect(get(noteFolders)).toHaveLength(1);
		await published(refreshOk);
		expect(get(entities)).toEqual([created]);
	});
});

// =============================================================================
// createEntry()
// =============================================================================

describe('notesStore.createEntry', () => {
	it.each([true, false])('keeps the created note available when entity refresh succeeds: %s', async (refreshOk) => {
		const created = { id: 'e3', name: 'Untitled', type: 'Note', data: { body: '' }, parentId: 'f1', position: null, createdAt: 0, updatedAt: 0 };
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse(created, true, 201))
			.mockResolvedValue(makeResponse([created], refreshOk, refreshOk ? 200 : 503)) as unknown as typeof fetch;

		const result = await notesStore.createEntry('Untitled', 'f1');

		expect(globalThis.fetch).toHaveBeenCalledWith('/api/notes/entries', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Untitled', body: '', parentId: 'f1' })
		});
		expect(result.id).toBe('e3');
		expect(get(noteEntries)).toHaveLength(1);
		await published(refreshOk);
		expect(get(entities)).toEqual([created]);
	});
});

// =============================================================================
// updateEntry()
// =============================================================================

describe('notesStore.updateEntry', () => {
	it('clears a failed title save when the retry also saves the body', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({}, false, 503));
		notesStore.editDraft('entry', { name: 'Changed' });
		expect(await notesStore.flushDrafts()).toBe(false);
		await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);

		const saved = { id: 'entry', type: 'Note', name: 'Changed', data: { body: 'Both' } };
		globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse(saved)).mockResolvedValue(makeResponse([saved]));
		notesStore.editDraft('entry', { body: 'Both' });
		expect(await notesStore.flushDrafts()).toBe(true);
		expect(globalThis.fetch).toHaveBeenCalledWith('/api/notes/entries/entry', expect.objectContaining({
			body: JSON.stringify({ name: 'Changed', body: 'Both' })
		}));
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	});

	it.each([true, false])('updates both caches when entity refresh succeeds: %s', async (refreshOk) => {
		// Seed an entry
		const seed = [{ id: 'e1', name: 'Old', type: 'Note', data: { body: 'old' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 }];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await notesStore.loadEntries();
		await entities.load();

		const updated = { id: 'e1', name: 'Updated', type: 'Note', data: { body: 'new body' }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse(updated))
			.mockResolvedValue(makeResponse([updated], refreshOk, refreshOk ? 200 : 503)) as unknown as typeof fetch;

		await notesStore.updateEntry('e1', { name: 'Updated', body: 'new body', folderId: null });

		expect(globalThis.fetch).toHaveBeenCalledWith('/api/notes/entries/e1', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Updated', body: 'new body', folderId: null })
		});
		expect(get(noteEntries)[0].name).toBe('Updated');
		expect(get(noteEntries)[0].body).toBe('new body');
		expect(get(noteEntries)[0].folderId).toBeNull();
		await published(refreshOk);
		expect(get(entities)).toEqual([updated]);
	});

	it('sends a saved draft title even when refreshing entity references fails', async () => {
		const seed = { id: 'e1', name: 'Old', type: 'Note', data: { body: 'old' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 };
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([seed])) as unknown as typeof fetch;
		await notesStore.loadEntries();
		await entities.load();
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse({ ...seed, name: 'Saved', data: { body: 'Kept' } }))
			.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

		notesStore.editDraft('e1', { name: 'Saved', body: 'Kept' });
		await sendReferenceToBoard({ kind: 'entity', id: 'e1' }, 'Old');
		expect(get(boardImport)).toMatchObject({ kind: 'reference', name: 'Saved', target: { kind: 'entity', id: 'e1' } });
		expect(get(noteEntries)[0]).toMatchObject({ name: 'Saved', body: 'Kept' });
		expect(get(entities)[0]).toMatchObject({ id: 'e1', name: 'Saved', data: { body: 'Kept' } });
		expect(notesStore.drafts.size).toBe(0);
		expect(get(notesStore.saveState)).toBe('saved');
		await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('error'));
		expect(get(failedWrites)).toHaveLength(0);
	});
});

it('uses the current entity title when Notes still holds an older saved title', async () => {
	const note = { id: 'e1', name: 'Old note title', type: 'Note', data: { body: '' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 };
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([note])) as unknown as typeof fetch;
	await notesStore.loadEntries();
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([{ ...note, name: 'Renamed in Wiki' }])) as unknown as typeof fetch;
	await entities.load();

	await sendReferenceToBoard({ kind: 'entity', id: note.id }, 'Old note title');
	expect(get(boardImport)).toMatchObject({ kind: 'reference', name: 'Renamed in Wiki', target: { kind: 'entity', id: note.id } });
});

// =============================================================================
// deleteEntry()
// =============================================================================

describe('notesStore.deleteEntry', () => {
	it.each([200, 404])('removes a confirmed deleted note (%s) even if the entity refresh fails', async (status) => {
		const seed = [{ id: 'e1', name: 'To Delete', type: 'Note', data: { body: '' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 }];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(seed)) as unknown as typeof fetch;
		await notesStore.loadEntries();
		await entities.load();
		expect(get(noteEntries)).toHaveLength(1);

		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse({ ok: true }, status === 200, status))
			.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;
		await notesStore.deleteEntry('e1');

		expect(get(noteEntries)).toHaveLength(0);
		await published(false);
		expect(get(entities)).toHaveLength(0);
	});
});

// =============================================================================
// deleteFolder()
// =============================================================================

describe('notesStore.deleteFolder', () => {
	it('DELETEs folder and removes from store along with its entries', async () => {
		// Seed
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse([{ id: 'f1', name: 'Folder', type: 'Note', data: { isFolder: true }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 }])) as unknown as typeof fetch;
		await notesStore.loadFolders();

		globalThis.fetch = vi.fn()
			.mockResolvedValue(makeResponse([{ id: 'e1', name: 'Entry', type: 'Note', data: { body: '' }, parentId: 'f1', position: 0, createdAt: 0, updatedAt: 0 }])) as unknown as typeof fetch;
		await notesStore.loadEntries('f1');
		await entities.load();

		expect(get(noteFolders)).toHaveLength(1);
		expect(get(noteEntries)).toHaveLength(1);

		// Delete
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse({ ok: true }))
			.mockResolvedValue(makeResponse([])) as unknown as typeof fetch;
		await notesStore.deleteFolder('f1');

		expect(get(noteFolders)).toHaveLength(0);
		expect(get(noteEntries)).toHaveLength(0);
		await published(true);
		expect(get(entities)).toHaveLength(0);
	});

	it('removes the cached folder subtree but keeps unrelated entities when refresh fails', async () => {
		const base = { type: 'Note', data: {}, position: 0, createdAt: 0, updatedAt: 0 };
		const rows = [
			{ ...base, id: 'nested-note', name: 'Nested note', parentId: 'nested-folder' },
			{ ...base, id: 'nested-folder', name: 'Nested folder', parentId: 'folder', data: { isFolder: true } },
			{ ...base, id: 'folder', name: 'Folder', parentId: null, data: { isFolder: true } },
			{ ...base, id: 'keep', name: 'Keep', parentId: null, type: 'Character' }
		];
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse(rows)) as unknown as typeof fetch;
		await entities.load();
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(makeResponse({ ok: true }))
			.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

		await notesStore.deleteFolder('folder');
		await published(false);
		expect(get(entities)).toEqual([rows[3]]);
	});
});

it.each([true, false])('keeps a renamed folder cached when entity refresh succeeds: %s', async (refreshOk) => {
	const folder = { id: 'f1', name: 'Folder', type: 'Note', data: { isFolder: true }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([folder])) as unknown as typeof fetch;
	await notesStore.loadFolders();
	await entities.load();
	const renamed = { ...folder, name: 'Renamed' };
	globalThis.fetch = vi.fn()
		.mockResolvedValueOnce(makeResponse(renamed))
		.mockResolvedValue(makeResponse([renamed], refreshOk, refreshOk ? 200 : 503)) as unknown as typeof fetch;

	await notesStore.renameFolder(folder.id, renamed.name);
	expect(get(noteFolders)[0].name).toBe('Renamed');
	await published(refreshOk);
	expect(get(entities)).toEqual([renamed]);
	expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it.each(['create', 'rename'])('keeps the initial story snapshot after folder %s when refreshing fails', async (mutation) => {
	const character = { id: 'character', name: 'Keep me', type: 'Character', data: {}, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
	const folder = { ...character, id: 'folder', name: 'Saved folder', type: 'Note', data: { isFolder: true } };
	let finishInitial!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishInitial = resolve; }))
		.mockResolvedValueOnce(makeResponse(folder))
		.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

	const initial = entities.load();
	const writing = mutation === 'create' ? notesStore.createFolder(folder.name) : notesStore.renameFolder(folder.id, folder.name);
	await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
	finishInitial(makeResponse(mutation === 'create' ? [character] : [character, { ...folder, name: 'Old folder' }]));
	await Promise.all([initial, writing]);
	await published(false, 3);
	expect(get(entities)).toEqual([character, folder]);
});

it('keeps a pending note-list read when a folder rename updates the entity cache', async () => {
	const entry = { id: 'entry', name: 'Entry', type: 'Note', data: { body: 'Body' }, parentId: 'folder', position: 0, createdAt: 0, updatedAt: 0 };
	const folder = { ...entry, id: 'folder', name: 'Renamed folder', data: { isFolder: true }, parentId: null };
	let finishEntries!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishEntries = resolve; }))
		.mockResolvedValueOnce(makeResponse(folder))
		.mockResolvedValue(makeResponse([folder, entry])) as unknown as typeof fetch;
	const loading = notesStore.loadEntries();
	await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce());
	await notesStore.renameFolder(folder.id, folder.name);
	finishEntries(makeResponse([entry]));
	await loading;
	expect(get(noteEntries)).toEqual([{ id: entry.id, name: entry.name, body: entry.data.body, folderId: folder.id, position: 0 }]);
});

it.each([
	['create', 'load'], ['update', 'load'], ['delete', 'load'],
	['create', 'replacement'], ['update', 'replacement'], ['delete', 'replacement']
])('keeps unrelated entities and the confirmed note %s after a pending %s succeeds but refresh fails', async (mutation, kind) => {
	const old = { id: 'e1', name: 'Old', type: 'Note', data: { body: 'Old body' }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
	const unrelated = { ...old, id: 'character', name: 'Unrelated character', type: 'Character', data: {} };
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([old])) as unknown as typeof fetch;
	await notesStore.loadEntries();
	const saved = { ...old, name: 'Saved', data: { body: 'Saved body' } };
	let finishRead!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishRead = resolve; }))
		.mockResolvedValueOnce(makeResponse(mutation === 'delete' ? { ok: true } : saved))
		.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

	const oldRead = kind === 'load' ? entities.load() : entities.refreshAfterMutation();
	const writing = mutation === 'create' ? notesStore.createEntry(saved.name, null)
		: mutation === 'update' ? notesStore.updateEntry(old.id, { name: saved.name, body: saved.data.body })
			: notesStore.deleteEntry(old.id);
	await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
	finishRead(makeResponse(mutation === 'create' ? [unrelated] : [unrelated, old]));
	await Promise.all([oldRead, writing]);
	await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('error'));
	expect(get(entities)).toEqual(mutation === 'delete' ? [unrelated] : [unrelated, saved]);
});

it('settles an already queued replacement before applying a saved note', async () => {
	const old = { id: 'e1', name: 'Old', type: 'Note', data: { body: 'Old body' }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
	const unrelated = { ...old, id: 'character', name: 'Loaded later', type: 'Character', data: {} };
	const saved = { ...old, name: 'Saved', data: { body: 'Saved body' } };
	let finishActive!: (response: Response) => void;
	let finishQueued!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishActive = resolve; }))
		.mockResolvedValueOnce(makeResponse(saved))
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishQueued = resolve; }))
		.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

	const active = entities.refreshAfterMutation();
	const queued = entities.refreshAfterMutation();
	const writing = notesStore.updateEntry(old.id, { name: saved.name, body: saved.data.body });
	await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
	finishActive(makeResponse([old]));
	await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
	finishQueued(makeResponse([unrelated, old]));
	await Promise.all([active, queued, writing]);
	await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('error'));
	expect(get(entities)).toEqual([unrelated, saved]);
});

it('keeps a newer EntityDetail save when an earlier Notes response waits for a snapshot', async () => {
	const original = { id: 'note', name: 'Original', type: 'Note', data: { body: 'Original body' }, parentId: null, position: 0, createdAt: '2026-10-03T12:00:00.000Z', updatedAt: '2026-10-03T12:00:00.000Z' };
	const notesSave = { ...original, name: 'Notes save', data: { body: 'Earlier body' }, updatedAt: '2026-10-03T12:00:01.000Z' };
	const detailSave = { ...original, name: 'EntityDetail save', data: { body: 'Latest body' }, updatedAt: '2026-10-03T12:00:02.000Z' };
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([original])) as unknown as typeof fetch;
	await notesStore.loadEntries();
	await entities.load();
	let finishSnapshot!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockReturnValueOnce(new Promise<Response>(resolve => { finishSnapshot = resolve; }))
		.mockResolvedValueOnce(makeResponse(notesSave))
		.mockResolvedValueOnce(makeResponse(detailSave))
		.mockResolvedValue(makeResponse({}, false, 503)) as unknown as typeof fetch;

	const snapshot = entities.load();
	const notesWriting = notesStore.updateEntry(original.id, { name: notesSave.name, body: notesSave.data.body });
	await vi.waitFor(() => expect(get(noteEntries)[0].name).toBe(notesSave.name));
	await entities.updateEntity(original.id, { name: detailSave.name, data: detailSave.data });
	expect(get(entities)).toEqual([detailSave]);
	finishSnapshot(makeResponse([original]));
	await Promise.all([snapshot, notesWriting]);
	await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('error'));
	expect(get(entities)).toEqual([detailSave]);
});


it.each([true, false])('waits for a pending folder rename before sign-out (success: %s)', async (ok) => {
	let finish!: (response: Response) => void;
	globalThis.fetch = vi.fn()
		.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
		.mockResolvedValue(makeResponse([]));
	const rename = notesStore.renameFolder('f1', 'Renamed');
	const handledRename = rename.catch(() => undefined);
	let drained = false;
	const flush = flushPendingWrites().then(() => { drained = true; return true; }, () => { drained = true; return false; });
	await Promise.resolve();
	expect(drained).toBe(false);
	finish(makeResponse({ id: 'f1', name: 'Renamed', type: 'Note', data: { isFolder: true }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 }, ok, ok ? 200 : 500));
	expect(await flush).toBe(ok);
	await handledRename;
});


it('retains an already-failed rename until the user acknowledges it', async () => {
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({}, false, 500));
	await expect(notesStore.renameFolder('f1', 'Keep this name')).rejects.toThrow('Failed to rename folder');
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	failedWrites.set([]);
	await expect(flushPendingWrites()).resolves.toBeUndefined();
});


it('tracks a failed folder creation once and a successful retry clears it', async () => {
	globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({}, false, 503));
	await expect(notesStore.createFolder('Retry folder')).rejects.toThrow();
	expect(get(failedWrites)).toHaveLength(1);
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	const folder = { id: 'retry-folder', name: 'Retry folder', type: 'Note', data: { isFolder: true }, parentId: null, position: 0, createdAt: 0, updatedAt: 0 };
	globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse(folder)).mockResolvedValue(makeResponse([folder]));
	await notesStore.createFolder('Retry folder');
	await expect(flushPendingWrites()).resolves.toBeUndefined();
	expect(get(failedWrites)).toHaveLength(0);
});

it('merges seeded overlapping reads with independent request, server and delivery order', async () => {
	let seed = 135;
	const random = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2 ** 32;
	const shuffle = () => {
		const pending = [0, 1, 2];
		return [0, 1, 2].map(() => pending.splice(Math.floor(random() * pending.length), 1)[0]);
	};
	for (let run = 0; run < 120; run++) {
		noteEntries.set([]);
		const folders = [undefined, 'drafts', 'research'];
		const requests = shuffle(), server = shuffle(), delivery = shuffle();
		const rows = folders.map((folder, i) => ({
			id: 'moving', name: `Name ${i}`, data: { body: `Text ${i}` },
			parentId: folder ?? 'drafts', updatedAt: run % 2 ? 0 : Math.floor(random() * 3)
		}));
		const current = rows[server[2]];
		const replies: Array<(r: Response) => void> = [];
		const reads: Promise<void>[] = [];
		let started = 0, fresh = 0;
		globalThis.fetch = vi.fn((url) => {
			if (started < 3) return new Promise<Response>(resolve => {
				replies[requests[started++]] = resolve;
			});
			expect(url).toBe('/api/notes/entries');
			fresh++;
			return Promise.resolve(makeResponse([current]));
		});
		for (const i of requests) {
			reads[i] = notesStore.loadEntries(folders[i]);
			await Promise.resolve();
			expect(replies[i]).toBeDefined();
		}
		const snapshots: Response[] = [];
		for (const i of server) snapshots[i] = makeResponse([structuredClone(rows[i])]);
		for (const i of delivery) {
			expect(fresh).toBe(0);
			replies[i](snapshots[i]);
			await reads[i];
			expect(get(noteEntries).length).toBeLessThanOrEqual(1);
		}
		expect(get(noteEntries), `run ${run}: requests ${requests}; server ${server}; delivery ${delivery}`).toMatchObject([{
			id: 'moving', name: current.name, body: current.data.body, folderId: current.parentId
		}]);
		expect.soft(fresh).toBe(1);
	}
});

it('reconciles seeded moves, stale reads, lost DELETE replies and 404s without losing drafts', async () => {
	let seed = 4242;
	const roll = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) < 0x80000000;
	const preview = { notes: ['n'], folders: [], others: [] };
	for (let run = 0; run < 100; run++) {
		const old = { id: 'n', name: 'Old', data: { body: 'Old' }, parentId: 'a', updatedAt: 1 };
		const moved = { ...old, name: 'Moved', data: { body: 'New' }, parentId: 'b', updatedAt: 2 };
		const lost = roll();
		const exists = lost && roll();
		const survives = exists || roll();
		const current = exists ? old : moved;
		const typed = `Typed ${run}`;
		globalThis.fetch = vi.fn().mockResolvedValue(makeResponse([old]));
		noteEntries.set([]);
		await notesStore.loadEntries();
		let release!: () => void;
		let checking = false;
		globalThis.fetch = vi.fn(async (url, init) => {
			if (init?.method === 'DELETE') {
				checking = true;
				if (lost) throw new TypeError('lost');
				return makeResponse({}, false, 404);
			}
			if (init?.method === 'PATCH') return makeResponse({}, false, 503);
			if (url === '/api/entities') return makeResponse([]);
			if (!checking) return new Promise<Response>(resolve => { release = () => resolve(makeResponse([old])); });
			if (url === '/api/notes/folders') return makeResponse([{ id: exists ? 'a' : 'b' }]);
			return makeResponse(survives ? [current] : []);
		});
		const delayed = notesStore.loadEntries(roll() ? 'a' : undefined);
		await Promise.resolve();
		notesStore.editDraft('n', { name: typed });
		await notesStore.deleteFolder('a', preview);
		release();
		await delayed;
		if (survives) {
			expect(get(noteEntries), `run ${run}`).toMatchObject([{ id: 'n', body: current.data.body, folderId: current.parentId }]);
			expect(notesStore.drafts.get('n')?.name).toBe(typed);
			globalThis.fetch = vi.fn().mockResolvedValue(makeResponse({ ...current, name: typed, updatedAt: 3 }));
			if (!exists) {
				expect(await notesStore.flushDrafts()).toBe(false);
				await notesStore.resolveConflict(get(noteEntries)[0], 'draft', 'name');
			}
			expect(await notesStore.flushDrafts()).toBe(true);
			expect(get(noteEntries)[0].name).toBe(typed);
		} else {
			expect(get(noteEntries)).toEqual([]);
			expect(notesStore.drafts.has('n')).toBe(false);
		}
		await expect(flushPendingWrites()).resolves.toBeUndefined();
	}
});

it.each(['folder delete', 'autosave'])('drains a confirmed %s while the entity refresh is still pending', async (action) => {
	const row = { id: 'n', name: 'Saved', data: { body: 'Text' }, parentId: 'f' };
	let release!: (response: Response) => void;
	globalThis.fetch = vi.fn(async (url) => {
		if (url === '/api/entities') return new Promise<Response>(resolve => { release = resolve; });
		return makeResponse(action === 'autosave' ? row : { ok: true });
	});
	if (action === 'autosave') notesStore.editDraft('n', { body: 'Text' });
	const writing = action === 'autosave' ? notesStore.flushDrafts() : notesStore.deleteFolder('f');
	const drained = vi.fn();
	const leaving = notesStore.flushDrafts().then(flushPendingWrites).then(drained);
	try {
		await vi.waitFor(() => expect(release).toBeDefined());
		await vi.waitFor(() => expect(drained).toHaveBeenCalledOnce());
		expect(get(notesStore.saveState)).toBe('saved');
	} finally {
		release(makeResponse([]));
		await Promise.all([writing, leaving]);
		await vi.waitFor(() => expect(get(entityLoadStatus)).toBe('ready'));
	}
});
