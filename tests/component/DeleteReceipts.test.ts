import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import { drizzle } from 'drizzle-orm/pglite';
import { webcrypto } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Blob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import * as schema from '$lib/server/db/schema.js';
import * as entry from '../../src/routes/api/entities/[id]/+server.js';
import { GET as list } from '../../src/routes/api/entities/+server.js';
import { GET as edges, POST as link } from '../../src/routes/api/relationships/+server.js';
import { notesStore } from '$lib/stores/notes.js';
import { GET as folderPreview, DELETE as deleteFolder } from '../../src/routes/api/notes/folders/[id]/+server.js';
import { PATCH as saveNote, DELETE as deleteNote } from '../../src/routes/api/notes/entries/[id]/+server.js';
import { GET as entries } from '../../src/routes/api/notes/entries/+server.js';
import { GET as folders } from '../../src/routes/api/notes/folders/+server.js';
import { GET as spans, POST as addInterval } from '../../src/routes/api/intervals/+server.js';
import { entities } from '$lib/stores/entities.js';
import { _resetPendingCommitRegistry, requireSavedEntryDrafts } from '$lib/util/pending-commit.js';
import { relationships } from '$lib/stores/relationships.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import Notes from '$lib/components/apps/Notes.svelte';
import NotesSection from '$lib/components/NotesSection.svelte';
import EntityDetail from '$lib/components/EntityDetail.svelte';

let db: TestDb;
let storyId: string, act: string, target: string, scene: string;
const reads = new Set<Promise<Response>>();
async function route(path: string, init: RequestInit = {}) {
	const url = new URL(path, 'http://localhost');
	const method = init.method ?? 'GET';
	const handler = path === '/api/entities' ? list : path === '/api/relationships' ? method === 'POST' ? link : edges
		: url.pathname === '/api/notes/entries' ? entries : path === '/api/notes/folders' ? folders
		: path.startsWith('/api/notes/folders/') ? method === 'DELETE' ? deleteFolder : folderPreview : path.startsWith('/api/notes/entries/') ? method === 'DELETE' ? deleteNote : saveNote
		: path === '/api/intervals' ? method === 'POST' ? addInterval : spans : method === 'DELETE' ? entry.DELETE : method === 'PATCH' ? entry.PATCH : entry.GET;
	try {
		return await handler({ url, request: new Request(url, init), params: { id: url.pathname.split('/').at(-1) },
			locals: { db, user: { id: storyId } } } as never);
	} catch (error) {
		if (isHttpError(error)) return Response.json(error.body, { status: error.status });
		throw error;
	}
}

let send = route;
beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	vi.stubGlobal('crypto', webcrypto);
	db = await createTestDb();
	storyId = (await seedTestUser(db)).id;
	({ act0: act, act1: target } = await seedActs(db, storyId));
	const [child] = await db.insert(schema.entities).values({ storyId, type: 'Scene', name: 'River', parentId: act, position: 0 }).returning();
	scene = child.id;
	send = route;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		const task = send(url, init);
		reads.add(task);
		return task.finally(() => reads.delete(task));
	});
	await Promise.all([entities.load(), relationships.load(), intervals.load()]);
}, 30_000);

afterEach(async () => {
	vi.useRealTimers();
	send = route;
	cleanup();
	_resetPendingCommitRegistry();
	await notesStore.flushDrafts();
	for (const key of notesStore.drafts.keys()) notesStore.removeLocalEntry(key);
	await Promise.allSettled(reads);
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function edit(id: string) {
	return within(render(EntityDetail, { entityId: id, initialMode: 'edit' }).container);
}
async function openAct() {
	await fireEvent.click(edit(act).getByText('Delete act'));
	const dialog = within(screen.getByRole('dialog'));
	await waitFor(() => expect(dialog.getByText('Delete')).toBeEnabled());
	return dialog;
}

it('keeps a moved scene and its failed draft through a 404 and failed refresh', async () => {
	const editor = edit(scene);
	const prose = editor.getByPlaceholderText(/describing this scene/);
	await fireEvent.input(prose, { target: { value: 'Keep the river' } });
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.blur(prose);
	await editor.findByText('Retry');
	const dialog = await openAct();
	await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	const other = await route(`/api/entities/${act}?moveScenesTo=${target}`, { method: 'DELETE' });
	expect(other.status).toBe(204);
	let status = 0;
	send = async (url, init) => {
		if (url === '/api/entities') throw new Error('refresh offline');
		const response = await route(url, init);
		if (init?.method === 'DELETE') status = response.status;
		return response;
	};
	await fireEvent.click(dialog.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(status).toBe(404);
	expect(get(entities).some(row => row.id === act)).toBe(false);
	expect(prose).toBeInTheDocument();
	send = route;
	await entities.refreshAfterMutation();
	expect(get(entities).find(row => row.id === scene)?.parentId).toBe(target);
	expect(editor.getByPlaceholderText(/describing this scene/)).toBe(prose);
	expect(prose).toHaveValue('Keep the river');
	expect(editor.getByText('Retry')).toBeVisible();
});

it.each(['act', 'scene'])('warns about an unsaved edit in the %s being deleted', async type => {
	const editor = edit(type === 'act' ? act : scene);
	const body = editor.getByPlaceholderText(/Tell .*story/);
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.input(body, { target: { value: 'Not stored yet' } });
	await fireEvent.blur(body);
	await editor.findByText('Retry');
	await fireEvent.click(editor.getByText(`Delete ${type}`));
	expect(await editor.findByText(/This includes unsaved changes/)).toBeVisible();
	await fireEvent.click(editor.getAllByText('Cancel').at(-1)!);
	expect(body).toHaveValue('Not stored yet');
});

it('identifies a failed attached title even though it did not reach storage', async () => {
	const id = await attach(act, 'Before');
	await Promise.all([entities.load(), relationships.load()]);
	const ui = render(NotesSection, { entityId: act });
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.click(ui.getByRole('button', { name: 'Rename' }));
	const title = ui.getByDisplayValue('Before');
	await fireEvent.input(title, { target: { value: 'Unpublished' } });
	await fireEvent.keyDown(title, { key: 'Enter' });
	await ui.findByRole('alert');
	await fireEvent.click(ui.getByRole('button', { name: 'Remove note' }));
	await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
	expect(ui.getByRole('dialog')).toHaveTextContent('This includes unsaved changes.');
	expect((await (await route(`/api/entities/${id}`)).json()).name).toBe('Before');
});

it.each(['rename', 'body only', 'folder', 'Home'])('identifies an unsaved notebook draft after reopening: %s', async choice => {
	const [folder] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Drafts', data: { isFolder: true } }).returning();
	const [note] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Discarded scraps', parentId: folder.id }).returning();
	await entities.load();
	const notebook = render(Notes, { entryId: note.id });
	const body = await notebook.findByLabelText('Note body');
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{"body":false}' } : init);
	if (choice === 'rename') await fireEvent.input(notebook.getByPlaceholderText('Entry title'), { target: { value: 'Final chapter outline' } });
	await fireEvent.input(body, { target: { value: 'This is the only copy' } });
	expect(await notesStore.flushDrafts()).toBe(false);
	await notebook.findByText(/Couldn't save/);
	notebook.unmount();
	await notesStore.flushDrafts();
	if (choice === 'Home') {
		await fireEvent.click(edit(folder.id).getByText('Delete folder'));
		await screen.findByText(/Also deleted: 1 note/);
	} else {
		const ui = render(Notes);
		const folderName = await ui.findByText('Drafts');
		if (choice === 'folder') {
			await fireEvent.contextMenu(folderName);
			await fireEvent.click(ui.getByRole('menuitem', { name: 'Delete' }));
			await ui.findByText(/Delete "Drafts" and the 1 note/);
		} else {
			await fireEvent.click(folderName);
			await fireEvent.click(await ui.findByTitle('Delete entry'));
			const question = ui.getByRole('dialog');
			await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
			expect(question).toHaveTextContent(choice === 'rename'
				? 'Delete "Final chapter outline"? It is saved as "Discarded scraps".' : 'Delete "Discarded scraps"?');
			expect(question).toHaveTextContent('This includes unsaved changes.');
			if (choice !== 'rename') expect(question).not.toHaveTextContent('saved as');
		}
	}
	expect(document.body).toHaveTextContent('This includes unsaved changes.');
	await fireEvent.click(screen.getAllByText('Cancel').at(-1)!);
	expect(notesStore.drafts.get(note.id)?.body).toBe('This is the only copy');
	expect((await (await route(`/api/entities/${note.id}`)).json()).name).toBe('Discarded scraps');
});

async function parkScene() {
	const window = render(EntityDetail, { entityId: scene, initialMode: 'edit' });
	const prose = window.getByPlaceholderText(/describing this scene/);
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.input(prose, { target: { value: 'Only in the parked draft' } });
	await fireEvent.blur(prose);
	await window.findByText('Retry');
	window.unmount();
	await Promise.allSettled(reads);
	send = route;
	expect(requireSavedEntryDrafts).toThrow(/unsaved/);
}

it.each([true, false])('retires the parked scene draft only for a confirmed cascade: %s', async cascade => {
	await parkScene();
	const dialog = await openAct();
	expect(dialog.queryByText(/unsaved changes/i)).toBeNull();
	await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	expect(dialog.getByText('Unsaved changes in "River" are deleted too.')).toBeVisible();
	if (!cascade) {
		await fireEvent.change(dialog.getByRole('combobox'), { target: { value: target } });
		expect(dialog.queryByText(/unsaved changes/i)).toBeNull();
	}
	await fireEvent.click(dialog.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect((await route(`/api/entities/${scene}`)).status).toBe(cascade ? 404 : 200);
	if (cascade) expect(requireSavedEntryDrafts).not.toThrow();
	else expect(requireSavedEntryDrafts).toThrow(/unsaved/);
});

async function attach(parent: string, name: string) {
	const [note] = await db.insert(schema.entities).values({ storyId, type: 'Note', name }).returning();
	await db.insert(schema.relationships).values({ storyId, fromId: note.id, toId: parent, type: 'note_of' });
	return note.id;
}

it.each([true, false])('matches actual removed links and intervals when deleting scenes: %s', async deleting => {
	await attach(act, 'Ledger');
	await attach(scene, 'Rain');
	await attach(target, 'Survivor');
	await db.insert(schema.relationships).values({ storyId, fromId: act, toId: scene, type: 'other' });
	for (const entityId of [scene, act]) {
		await db.insert(schema.intervals).values({ storyId, entityId, startActId: target, endActId: target,
			startPosition: 1, endPosition: 2 });
	}
	await entities.load(); // The Timeline has not been opened.
	const dialog = await openAct();
	const select = dialog.getByRole('combobox');
	const counts = () => ['Relationships removed', 'Timeline intervals affected'].map(label =>
		Number(dialog.getByText(new RegExp(label)).textContent?.match(/\d+/)?.[0]));
	expect(counts()).toEqual([2, 1]);
	await fireEvent.change(select, { target: { value: '' } });
	const cascade = counts();
	if (!deleting) await fireEvent.change(select, { target: { value: target } });
	const shown = counts();
	await fireEvent.click(dialog.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	const removed = [4 - (await db.select().from(schema.relationships)).length, 2 - (await db.select().from(schema.intervals)).length];
	expect(removed).toEqual(deleting ? [3, 2] : [2, 1]);
	expect(shown).toEqual(removed);
	expect(cascade).toEqual([3, 2]);
});

it('waits for both counts from a single preview without moving focus', async () => {
	await attach(act, 'Log');
	const [writer] = await db.insert(schema.entities).values({ storyId, type: 'Character', name: 'Cinders' }).returning();
	await db.insert(schema.intervals).values({ storyId, entityId: writer.id, startActId: act, endActId: act,
		startPosition: 0, endPosition: 1 });
	expect(get(intervals)).toHaveLength(0);
	expect(get(relationships)).toHaveLength(0);
	const hold = gate(), started = gate();
	send = async (url, init) => {
		const reply = await route(url, init);
		if (url.includes('deletePreview')) { started.release(); await hold.ready; }
		return reply;
	};
	await fireEvent.click(edit(act).getByText('Delete act'));
	const dialog = screen.getByRole('dialog');
	const { getByText } = within(dialog);
	const cancel = getByText('Cancel');
	cancel.focus();
	try {
		expect(dialog).toHaveTextContent('Counting…');
		await started.ready;
		expect(dialog).not.toHaveTextContent(/intervals affected|Relationships removed/);
		expect(getByText('Delete')).toBeDisabled();
	} finally { hold.release(); }
	await waitFor(() => expect(getByText('Delete')).toBeEnabled());
	expect(dialog).toHaveTextContent('Timeline intervals affected: 1.');
	expect(dialog).toHaveTextContent('Relationships removed: 1.');
	expect(cancel).toHaveFocus();
});

it.each(['failure', 'timeout', 'cancel'])('does not allow a partial act count: %s', async outcome => {
	const hold = gate();
	send = async (url, init) => {
		const reply = await route(url, init);
		if (url.includes('deletePreview')) {
			if (outcome === 'failure') throw new TypeError('lost reply');
			await hold.ready;
		}
		return reply;
	};
	if (outcome === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		await fireEvent.click(edit(act).getByText('Delete act'));
		const dialog = within(screen.getByRole('dialog'));
		expect(dialog.getByText('Delete')).toBeDisabled();
		if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(30_001);
		vi.useRealTimers();
		if (outcome !== 'cancel') {
			expect(await dialog.findByRole('alert')).toHaveTextContent("Couldn't count what goes with it. Cancel and try again.");
			hold.release();
			await Promise.allSettled(reads);
			expect(dialog.getByText('Delete')).toBeDisabled();
		}
		await fireEvent.click(dialog.getByText('Cancel'));
		expect(screen.queryByRole('dialog')).toBeNull();
	} finally { hold.release(); }
	expect((await route(`/api/entities/${act}`)).status).toBe(200);
});

function gate() {
	let release!: () => void;
	const ready = new Promise<void>(resolve => { release = resolve; });
	return { ready, release };
}

async function questionFor(note: boolean, move: boolean) {
	if (note) {
		const id = await attach(act, 'Rain');
		await Promise.all([entities.load(), relationships.load()]);
		const ui = render(NotesSection, { entityId: act });
		await fireEvent.click(ui.container.querySelector('summary')!);
		const body = ui.getByPlaceholderText('Write the note…');
		await fireEvent.click(ui.getByRole('button', { name: 'Remove note' }));
		await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
		expect(ui.getByRole('dialog')).toHaveTextContent('Relationships removed: 1.');
		return { id, body };
	}
	edit(scene);
	const dialog = await openAct();
	if (!move) await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	return { id: act, body: screen.getByPlaceholderText(/Tell Act 0/) };
}

it.each(['attached note', 'delete scenes', 'move scenes'])('blocks new prose after Close until a delayed delete is checked: %s', async choice => {
	const note = choice === 'attached note';
	const { id, body } = await questionFor(note, choice === 'move scenes');
	const hold = gate(), checked = gate();
	const replies: number[] = [];
	let aborted = false, checks = 0;
	send = async (url, init) => {
		if (init?.method === 'DELETE') {
			await hold.ready;
			aborted = !!init.signal?.aborted;
			if (aborted) throw new DOMException('Stopped', 'AbortError');
		} else if (url === `/api/entities/${id}` && !init?.method) {
			checks++;
			await checked.ready;
		}
		const result = await route(url, init);
		if (init?.method === 'PATCH') replies.push(result.status);
		return result;
	};
	vi.useFakeTimers();
	await fireEvent.click(within(screen.getByRole('dialog')).getByText('Delete'));
	await vi.advanceTimersByTimeAsync(30_001);
	await fireEvent.click(screen.getByText('Close'));
	vi.useRealTimers();
	try {
		expect(screen.queryByRole('dialog')).toBeNull();
		await expect(flushPendingWrites()).resolves.toBeUndefined();
		const field = body as HTMLTextAreaElement;
		if (!field.readOnly && !field.matches(':disabled')) {
			await fireEvent.input(body, { target: { value: 'New after Close' } });
			await fireEvent.blur(body);
			await flushPendingWrites();
		}
		expect.soft(replies).toEqual([]);
		expect.soft(field.readOnly).toBe(true);
		if (!note) expect.soft(screen.getByPlaceholderText(/Tell River/).hasAttribute('readonly')).toBe(choice === 'delete scenes');
		expect.soft(checks).toBe(1);
		if (note) {
			const notebook = within(render(Notes, { entryId: id }).container);
			expect(await notebook.findByLabelText('Note body')).toHaveAttribute('readonly');
			expect(notebook.getByPlaceholderText('Entry title')).toHaveAttribute('readonly');
		}
		expect(edit(target).getByPlaceholderText(/Tell Act 1/)).not.toHaveAttribute('readonly');
		await expect(entities.updateEntity(id, { name: 'Blocked' })).rejects.toThrow(/deletion/);
		expect.soft(document.body).toHaveTextContent("Couldn't confirm the deletion.");
	} finally {
		hold.release();
		checked.release();
		await Promise.allSettled(reads);
	}
	expect(aborted).toBe(true);
	await waitFor(() => expect(body).not.toHaveAttribute('readonly'));
	expect(body).toBeInTheDocument();
	expect((await route(`/api/entities/${id}`)).status).toBe(200);
	await fireEvent.input(body, { target: { value: 'New after check' } });
	await fireEvent.blur(body);
	await flushPendingWrites();
	expect((await (await route(`/api/entities/${id}`)).json()).data.body).toBe('New after check');
});

it('keeps failed prose copyable through Escape and a stalled check, then finds the committed deletion', async () => {
	const id = await attach(act, 'Later');
	await Promise.all([entities.load(), relationships.load()]);
	const ui = render(NotesSection, { entityId: act });
	await fireEvent.click(ui.container.querySelector('summary')!);
	const body = ui.getByPlaceholderText('Write the note…') as HTMLTextAreaElement;
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.input(body, { target: { value: 'Copy this draft' } });
	await fireEvent.blur(body);
	await ui.findByText('Retry');
	const reply = gate(), committed = gate(), read = gate();
	let checks = 0, signal: AbortSignal | null | undefined;
	send = async (url, init) => {
		if (init?.method === 'DELETE') {
			const result = await route(url, init);
			committed.release();
			await reply.ready;
			return result;
		}
		if (url === `/api/entities/${id}` && ++checks === 1) {
			signal = init?.signal;
			await read.ready;
			throw new TypeError('offline');
		}
		return route(url, init);
	};
	await fireEvent.click(ui.getByRole('button', { name: 'Remove note' }));
	await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		expect(ui.getByRole('dialog')).toHaveTextContent('This includes unsaved changes.');
		await fireEvent.click(ui.getByText('Delete'));
		await committed.ready;
		await vi.advanceTimersByTimeAsync(30_001);
		await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		expect(ui.queryByRole('dialog')).toBeNull();
		await vi.advanceTimersByTimeAsync(30_001);
		vi.useRealTimers();
		expect(signal?.aborted).toBe(true);
		expect(body).toHaveAttribute('readonly');
		body.focus();
		body.select();
		expect(body).toHaveFocus();
		expect(body.value.slice(body.selectionStart, body.selectionEnd)).toBe('Copy this draft');
		await fireEvent.click(ui.getByText('Check again'));
		await ui.findByText('No notes yet.');
		expect(checks).toBe(2);
	} finally {
		read.release();
		reply.release();
	}
});

const preview = async (id: string) => (await route(`/api/entities/${id}?deletePreview=1`)).json();
const remove = (id: string, token: string, moveTo?: string) => route(`/api/entities/${id}?deleteToken=${token}` +
	(moveTo ? `&moveScenesTo=${moveTo}` : ''), { method: 'DELETE' });
const patchEntry = (id: string, changes: unknown) => route(`/api/entities/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });

it('checks the entry, story and choice under the story lock, but accepts legacy deletes', async () => {
	const other = await seedTestUser(db);
	const otherAct = (await seedActs(db, other.id)).act0;
	const path = `/api/entities/${otherAct}?deletePreview=1`;
	expect((await route(path)).status).toBe(404);
	const elsewhere = await entry.GET({ url: new URL(path, 'http://localhost'), params: { id: otherAct },
		locals: { db, user: other } } as never);
	const before = await preview(act);
	expect(before.scenes).toEqual([{ id: scene, name: 'River' }]);
	expect((await remove(act, (await elsewhere.json()).cascade.token)).status).toBe(409);
	expect((await remove(target, before.cascade.token)).status).toBe(409);
	expect((await remove(act, before.move.token)).status).toBe(409);
	expect((await remove(otherAct, before.cascade.token)).status).toBe(404);
	expect((await route(`/api/entities/${act}?expectedSceneIds=`, { method: 'DELETE' })).status).toBe(409);
	expect((await route(`/api/entities/${act}?expectedSceneIds=${scene}`, { method: 'DELETE' })).status).toBe(204);
	expect((await route(`/api/entities/${target}`, { method: 'DELETE' })).status).toBe(204);
});

it('compares text of scenes being deleted but not moved, and ignores pure reordering', async () => {
	const [extra] = await db.insert(schema.entities).values({ storyId, type: 'Scene', name: 'Wind', parentId: act, position: 1 }).returning();
	const before = await preview(act);
	expect((await patchEntry(scene, { data: { body: 'New page' } })).status).toBe(200);
	const stale = await remove(act, before.cascade.token);
	expect(stale.status).toBe(409);
	const fresh = await stale.json();
	expect(fresh.move.token).toBe(before.move.token);
	expect((await patchEntry(extra.id, { position: 0 })).status).toBe(200);
	expect((await remove(act, fresh.cascade.token)).status).toBe(204);
});

it('compares link content and fractional ranges, not just their totals or computed positions', async () => {
	const [link] = await db.insert(schema.relationships).values({ storyId, type: 'other', fromId: scene, toId: target }).returning();
	const [span] = await db.insert(schema.intervals).values({ storyId, entityId: target, startActId: act, endActId: act,
		startPosition: 0.25, endPosition: 1 }).returning();
	const before = await preview(act);
	expect(before.cascade).toMatchObject({ links: 1, spans: 1 });
	await db.update(schema.relationships).set({ label: 'New link text' }).where(eq(schema.relationships.id, link.id));
	const response = await remove(act, before.cascade.token);
	expect(response.status).toBe(409);
	const second = await response.json();
	await db.update(schema.intervals).set({ startPosition: 0.5 }).where(eq(schema.intervals.id, span.id));
	const newer = await remove(act, second.cascade.token);
	expect(newer.status).toBe(409);
	const third = await newer.json();
	expect((await patchEntry(act, { position: 1 })).status).toBe(200);
	expect((await remove(act, third.cascade.token)).status).toBe(204);
});

it.each(['save', 'delete'])('never accepts a racing text save and erases it: %s first', async first => {
	const before = await preview(act);
	expect(before.cascade?.token).toBeTruthy();
	const save = () => patchEntry(scene, { name: 'Surviving revision' });
	const del = () => remove(act, before.cascade.token);
	const [a, b] = await Promise.all(first === 'save' ? [save(), del()] : [del(), save()]);
	const [saved, deleted] = first === 'save' ? [a, b] : [b, a];
	const result = await route(`/api/entities/${scene}`);
	if (saved.ok) {
		expect(deleted.status).toBe(409);
		expect((await result.json()).name).toBe('Surviving revision');
	} else {
		expect(saved.status).toBe(404);
		expect(deleted.status).toBe(204);
		expect(result.status).toBe(404);
	}
});

it('rejects an obsolete token before any cascade and locks story, entry, scenes and dependents', async () => {
	const queries: string[] = [];
	const logged = drizzle(db.$client, { schema, logger: { logQuery: q => queries.push(q) } });
	const url = new URL(`/api/entities/${act}?deleteToken=obsolete`, 'http://localhost');
	const result = await entry.DELETE({ url, params: { id: act }, locals: { db: logged, user: { id: storyId } } } as never);
	expect(result.status).toBe(409);
	expect((await route(`/api/entities/${scene}`)).status).toBe(200);
	expect(queries.filter(q => /for update/i.test(q)).map(q => q.match(/from "(\w+)"/)?.[1])).toEqual([
		'stories', 'entities', 'entities', 'relationships', 'intervals'
	]);
	expect(queries.some(q => /^delete/i.test(q))).toBe(false);
});

const changedMessage = 'This changed since you opened the question. Nothing was deleted.';

it.each(['Wiki', 'free note', 'attached note', 'act scene', 'Graph menu', 'Graph node'])('refuses an old question in %s after a second tab writes', async surface => {
	let id = scene;
	if (surface === 'free note') {
		const [folder] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Scraps', data: { isFolder: true } }).returning();
		const [note] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Plan', parentId: folder.id }).returning();
		id = note.id;
		render(Notes);
		await fireEvent.click(await screen.findByText('Scraps'));
		await fireEvent.click(await screen.findByTitle('Delete entry'));
	} else if (surface === 'attached note') {
		id = (await questionFor(true, false)).id;
	} else if (surface === 'act scene') {
		const dialog = await openAct();
		await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	} else {
		const [place] = await db.insert(schema.entities).values({ storyId, type: 'Location', name: 'Gullspine' }).returning();
		id = place.id;
		await entities.load();
		if (surface === 'Wiki') await fireEvent.click(edit(id).getByText('Delete location'));
		else {
			vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
			send = (url, init) => url.startsWith('/api/entities') || url === '/api/intervals' ? route(url, init) : Promise.resolve(Response.json([]));
			render(StoryGraph);
			const node = await screen.findByRole('button', { name: /Open Gullspine/ });
			node.focus();
			if (surface === 'Graph menu') {
				await fireEvent.contextMenu(node);
				await fireEvent.click(await screen.findByText('Delete…'));
			} else await fireEvent.click(await screen.findByRole('button', { name: 'Delete node' }));
		}
	}
	const button = () => screen.getByRole('button', { name: /^Delete( Location)?$/ });
	await waitFor(() => expect(button()).toBeEnabled());
	const saved = surface === 'free note' ? await route(`/api/notes/entries/${id}`, {
		method: 'PATCH', body: JSON.stringify({ name: 'New heading', body: 'Keep this page' })
	}) : await patchEntry(id, { name: 'New heading', data: { body: 'Keep this page' } });
	expect(saved.status).toBe(200);
	await fireEvent.click(button());
	await Promise.allSettled(reads);
	const survivor = await route(`/api/entities/${id}`);
	expect(survivor.status).toBe(200);
	expect((await survivor.json()).data.body).toBe('Keep this page');
	const dialog = await screen.findByRole('dialog');
	expect(dialog).toHaveTextContent(changedMessage);
	expect(dialog).toHaveTextContent('New heading');
	expect(within(dialog).getByText('Cancel')).toHaveFocus();
	expect(button()).toBeDisabled();
	await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
	expect(screen.queryByRole('dialog')).toBeNull();
});

it('renews the preview twice for a new link then a range before allowing the reviewed delete', async () => {
	const [person] = await db.insert(schema.entities).values({ storyId, type: 'Character', name: 'Cinders' }).returning();
	const dialog = await openAct();
	const confirm = dialog.getByText('Delete');
	for (const [path, body, line] of [
		['relationships', { type: 'other', fromId: act, toId: person.id }, 'Relationships removed: 1.'],
		['intervals', { entityId: person.id, startActId: act, endActId: act }, 'Timeline intervals affected: 1.']
	] as const) {
		const added = await route(`/api/${path}`, { method: 'POST', body: JSON.stringify(body) });
		expect(added.status).toBe(201);
		await fireEvent.click(confirm);
		await Promise.allSettled(reads);
		expect((await route(`/api/entities/${act}`)).status).toBe(200);
		expect(await dialog.findByText(line)).toBeVisible();
		expect(dialog.getByText(changedMessage)).toBeVisible();
		expect(dialog.getByText('Cancel')).toHaveFocus();
		expect(confirm).toBeDisabled();
		await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 2000 });
	}
	await fireEvent.click(confirm);
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect((await route(`/api/entities/${act}`)).status).toBe(404);
});

it('waits for this tab’s pending text save before previewing an act', async () => {
	const editor = edit(act);
	const hold = gate(), started = gate();
	let previews = 0;
	send = async (url, init) => {
		if (init?.method === 'PATCH') { started.release(); await hold.ready; }
		if (url.includes('deletePreview')) previews++;
		return route(url, init);
	};
	const body = editor.getByPlaceholderText(/Tell Act 0/);
	await fireEvent.input(body, { target: { value: 'My latest sentence' } });
	await fireEvent.blur(body);
	await started.ready;
	try {
		await fireEvent.click(editor.getByText('Delete act'));
		expect(previews).toBe(0);
		expect(editor.getByText('Delete')).toBeDisabled();
	} finally { hold.release(); }
	await waitFor(() => expect(editor.getByText('Delete')).toBeEnabled());
	expect(previews).toBe(1);
	await fireEvent.click(editor.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect((await route(`/api/entities/${act}`)).status).toBe(404);
});
async function failTitle(editor: ReturnType<typeof edit>, title: string, attached = false) {
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	if (attached) await fireEvent.click(editor.getByRole('button', { name: 'Rename' }));
	const input = editor.getByDisplayValue(title);
	await fireEvent.input(input, { target: { value: 'Harvest' } });
	if (attached) await fireEvent.keyDown(input, { key: 'Enter' });
	else await fireEvent.blur(input);
	await editor.findByText('Retry');
	send = route;
	expect(get(failedWrites)).toHaveLength(1);
}

it.each(['attached to Home', 'attached to Notes', 'folder to Notes', 'Wiki to Notes', 'Wiki to Home folder',
	'notebook to Home', 'notebook to Remove note', 'Wiki to act', 'Wiki to scene'])('names and retires only the discarded draft: %s', async path => {
	const [folder] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Harbour', data: { isFolder: true } }).returning();
	const [note] = await db.insert(schema.entities).values({ storyId, type: 'Note', name: 'Rainfall', parentId: folder.id }).returning();
	const isScene = path.endsWith('act') || path.endsWith('scene');
	const whole = path.includes('folder');
	if (path.startsWith('attached') || path.endsWith('Remove note')) {
		await db.insert(schema.relationships).values({ storyId, fromId: note.id, toId: act, type: 'note_of' });
	}
	await Promise.all([entities.load(), relationships.load()]);
	if (path.startsWith('attached')) {
		await failTitle(within(render(NotesSection, { entityId: act }).container), note.name, true);
	} else if (path.startsWith('notebook')) {
		const book = render(Notes, { entryId: note.id });
		const body = await book.findByLabelText('Note body');
		send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{"body":false}' } : init);
		await fireEvent.input(body, { target: { value: 'Notebook draft' } });
		expect(await notesStore.flushDrafts()).toBe(false);
		await book.findByText(/Couldn't save/);
	} else {
		const row = isScene ? { id: scene, name: 'River' } : path.startsWith('folder') ? folder : note;
		await failTitle(edit(row.id), row.name);
	}
	if (path.endsWith('Notes')) {
		await notesStore.loadFolders();
		const book = within(render(Notes).container);
		const harbour = await book.findByText('Harbour');
		if (whole) {
			await fireEvent.contextMenu(harbour);
			await fireEvent.click(book.getByRole('menuitem', { name: 'Delete' }));
		} else {
			await fireEvent.click(harbour);
			await fireEvent.click(await book.findByTitle('Delete entry'));
		}
	} else if (path.endsWith('Remove note')) {
		const ui = render(NotesSection, { entityId: act });
		await fireEvent.click(ui.getByRole('button', { name: 'Remove note' }));
	} else if (path.endsWith('act')) {
		const dialog = await openAct();
		await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	} else {
		const row = isScene ? scene : whole ? folder.id : note.id;
		await fireEvent.click(edit(row).getByText(/^Delete (scene|folder|note)$/));
	}
	const button = screen.getByRole('button', { name: 'Delete' });
	await waitFor(() => expect(button).toBeEnabled());
	const question = button.closest('[role=dialog], .confirm-delete-bar');
	expect.soft(question).toHaveTextContent(/unsaved changes/i);
	if (!path.startsWith('notebook') && !path.endsWith('Home folder')) {
		expect.soft(question).toHaveTextContent('Harvest');
		expect.soft(question).toHaveTextContent(isScene ? 'River' : whole ? 'Harbour' : 'Rainfall');
	}
	await fireEvent.click(button);
	await waitFor(() => expect(button).not.toBeInTheDocument());
	await Promise.allSettled(reads);
	expect((await route(`/api/entities/${isScene ? scene : note.id}`)).status).toBe(404);
	expect(screen.queryByText('Retry')).toBeNull();
	expect.soft(get(failedWrites)).toEqual([]);
	expect.soft(notesStore.drafts.has(note.id)).toBe(false);
	expect(requireSavedEntryDrafts).not.toThrow();
	await flushPendingWrites();
});

it.each([false, true])('retires the scene draft after Close discovers the timed out cascade committed (refresh fails: %s)', async fails => {
	await parkScene();
	const dialog = await openAct();
	await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	const hold = gate(), committed = gate(), missed = gate();
	send = async (url, init) => {
		if (fails && url === '/api/entities') { missed.release(); throw new Error('offline'); }
		const reply = await route(url, init);
		if (init?.method === 'DELETE') {
			committed.release();
			await hold.ready;
			throw new TypeError('lost reply');
		}
		return reply;
	};
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		await fireEvent.click(dialog.getByText('Delete'));
		await committed.ready;
		await vi.advanceTimersByTimeAsync(30_001);
		vi.useRealTimers();
		expect(requireSavedEntryDrafts).toThrow();
		await fireEvent.click(dialog.getByText('Close'));
		if (fails) {
			await missed.ready;
			expect(requireSavedEntryDrafts).toThrow();
			send = route;
			await entities.refreshAfterMutation();
		}
		await waitFor(() => expect(get(entities).some(row => row.id === scene)).toBe(false));
		expect(requireSavedEntryDrafts).not.toThrow();
		await flushPendingWrites();
	} finally { hold.release(); }
});
