import { Blob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import * as schema from '$lib/server/db/schema.js';
import * as entry from '../../src/routes/api/entities/[id]/+server.js';
import { GET as list } from '../../src/routes/api/entities/+server.js';
import { GET as edges } from '../../src/routes/api/relationships/+server.js';
import { GET as entries } from '../../src/routes/api/notes/entries/+server.js';
import { GET as folders } from '../../src/routes/api/notes/folders/+server.js';
import { GET as spans } from '../../src/routes/api/intervals/+server.js';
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
	const handler = path === '/api/entities' ? list : path === '/api/relationships' ? edges
		: path === '/api/notes/entries' ? entries : path === '/api/notes/folders' ? folders
		: path === '/api/intervals' ? spans : method === 'DELETE' ? entry.DELETE : method === 'PATCH' ? entry.PATCH : entry.GET;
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
	cleanup();
	_resetPendingCommitRegistry();
	await Promise.allSettled(reads);
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function edit(id: string) {
	return within(render(EntityDetail, { entityId: id, initialMode: 'edit' }).container);
}
async function openAct() {
	await fireEvent.click(edit(act).getByText('Delete act'));
	return within(screen.getByRole('dialog'));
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
	if (cascade) await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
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
	await Promise.all([entities.load(), relationships.load(), intervals.load()]);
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
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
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
