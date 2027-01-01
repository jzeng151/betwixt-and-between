import { Blob } from 'node:buffer';
import { tick } from 'svelte';
import { notesStore } from '$lib/stores/notes.js';
import { PATCH as notePatch } from '../../src/routes/api/notes/entries/[id]/+server.js';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { GET as list, POST } from '../../src/routes/api/entities/+server.js';
import { BroadcastChannel } from 'node:worker_threads';
import { GET as storiesList, POST as newStory } from '../../src/routes/api/stories/+server.js';
import { GET as edges, POST as link } from '../../src/routes/api/relationships/+server.js';
import { relationships } from '$lib/stores/relationships.js';
import { closeWorkspaces, startWorkspaceSession } from '$lib/workspace-session.js';
import { authClient } from '$lib/auth-client.js';
import Wiki from '$lib/components/apps/Wiki.svelte';
import EntryStoryPicker from './EntryStoryPicker.svelte';
import EntryWindow from './EntryWindow.svelte';
import EditableField from '$lib/components/EditableField.svelte';
import { GET, PATCH, DELETE } from '../../src/routes/api/entities/[id]/+server.js';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import Account from '$lib/components/apps/AccountSettings.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';

vi.mock('$lib/os/preferences-sync.js', async importOriginal => ({
	...await importOriginal<typeof import('$lib/os/preferences-sync.js')>(), flushPendingPreferences: async () => {}
}));
vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));
vi.mock('$lib/auth-client.js', () => ({ authClient: { signOut: vi.fn(async () => ({ error: { message: 'Reached revocation' } })) } }));

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: NonNullable<App.Locals['user']>;
let id: string;
function event(body?: unknown, key = id): any {
	return { locals: { db, user }, params: { id: key }, url: new URL('http://localhost/'), request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const requests = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(async () => {
	vi.clearAllMocks();
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	user = { ...await seedTestUser(db), emailVerified: true };
	id = (await (await POST(event({ type: 'Location', name: 'Mill', data: { body: 'Stream' } }))).json()).id;
	requests.mockReset().mockImplementation(async (url, init) => {
		if (init?.method === 'PATCH' && url.startsWith('/api/notes/entries/')) {
			return notePatch(event(JSON.parse(String(init.body)), url.split('/').at(-1)));
		}
		if (init?.method === 'PATCH') {
			try { return await PATCH(event(JSON.parse(String(init.body)), url.split('/').at(-1))); }
			catch (err: any) { if (err.status) return Response.json(err.body, { status: err.status }); throw err; }
		}
		if (url === '/api/entities') return list(event());
		if (url === '/api/stories') return storiesList(event());
		if (url === '/api/relationships') return edges(event());
		return Response.json([]);
	});
	vi.stubGlobal('fetch', requests);
	await entities.load();
});

afterEach(() => {
	cleanup();
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function open() {
	const ui = render(EntityDetail, { entityId: id, initialMode: 'edit' });
	return { ...ui, body: ui.container.querySelector<HTMLTextAreaElement>('[data-field="body"] textarea')!,
		title: ui.container.querySelector<HTMLInputElement>('.inline-edit-input')! };
}

async function type(input: HTMLElement, value: string) {
	await fireEvent.input(input, { target: { value } });
	await fireEvent.blur(input);
}

it('shows unexpected stored objects as empty text and can replace one after a conflict', async () => {
	const ui = open();
	await PATCH(event({ data: { body: { old: true } } }));
	await type(ui.body, 'Readable');
	const savedText = await ui.findByLabelText('Saved text');
	expect.soft(savedText).toHaveValue('');
	await fireEvent.click(ui.getByRole('button', { name: 'Save my draft' }));
	await expect.soft(flushPendingWrites()).resolves.toBeUndefined();
	expect((await saved()).data.body).toBe('Readable');
	expect(ui.queryByLabelText('Saved text')).toBeNull();
});

const patches = () => requests.mock.calls.filter(([, init]) => init?.method === 'PATCH');

async function unfinished(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
	input.focus();
	await fireEvent.input(input, { target: { value } });
	const caret = Math.min(2, value.length);
	input.setSelectionRange(caret, caret);
	return () => {
		expect(input).toHaveFocus();
		expect(input).toHaveValue(value);
		expect([input.selectionStart, input.selectionEnd]).toEqual([caret, caret]);
	};
}

it('finishing a delayed synopsis PATCH cannot submit a focused, cleared body before Escape', async () => {
	const ui = open();
	const synopsis = ui.container.querySelector<HTMLTextAreaElement>('[data-field="synopsis"] textarea')!;
	const reply = Promise.withResolvers<void>();
	const committed = Promise.withResolvers<void>();
	const send = requests.getMockImplementation()!;
	requests.mockImplementationOnce(async (...args) => {
		const response = await send(...args);
		committed.resolve();
		await reply.promise;
		return response;
	});
	await unfinished(synopsis, 'An old mill');
	ui.body.focus();
	await committed.promise;
	const check = await unfinished(ui.body, '');
	reply.resolve();
	await flushPendingWrites();
	await tick();
	check();
	await fireEvent.keyDown(ui.body, { key: 'Escape' });
	await flushPendingWrites();
	expect.soft(patches()).toHaveLength(1);
	expect.soft((await saved()).data).toMatchObject({ synopsis: 'An old mill', body: 'Stream' });
	expect(ui.body).toHaveValue('Stream');
});

it('a delayed recovery GET cannot submit a focused correction to a refused edit', async () => {
	const ui = open();
	const recovery = Promise.withResolvers<Response>();
	requests.mockResolvedValueOnce(new Response(null, { status: 503 })).mockReturnValueOnce(recovery.promise);
	await type(ui.body, 'Refused');
	await ui.findByRole('button', { name: 'Retry' });
	const read = entities.load();
	const check = await unfinished(ui.body, 'Correcting');
	recovery.resolve(await list(event()));
	await read;
	await tick();
	check();
	await fireEvent.keyDown(ui.body, { key: 'Escape' });
	await flushPendingWrites();
	expect.soft(patches()).toHaveLength(1);
	expect((await saved()).data.body).toBe('Stream');
});

it('a Notes save during story switching must not submit a focused Wiki draft', async () => {
	await newStory(event({ name: 'Next' }));
	const note = await (await POST(event({ type: 'Note', name: 'Sketch' }))).json();
	const picker = render(EntryStoryPicker, { id: user.id });
	const progress = picker.container.querySelector('dialog')!;
	progress.showModal = vi.fn();
	progress.close = vi.fn();
	const next = await picker.findByRole('button', { name: 'Open Next' });
	const ui = open();
	const check = await unfinished(ui.body, 'Not ready');
	notesStore.editDraft(note.id, { body: 'Saved by Notes' });
	await fireEvent.click(next);
	await waitFor(() => expect(next).toBeEnabled());
	await waitFor(() => expect(entities.confirmed(note.id)?.data.body).toBe('Saved by Notes'));
	await entities.load();
	await tick();
	check();
	expect.soft(picker.container.querySelector('[role=alert]')?.textContent).toMatch(/Mill.*Wiki/);
	await fireEvent.keyDown(ui.body, { key: 'Escape' });
	await flushPendingWrites();
	expect.soft(patches().map(([url]) => url)).toEqual([`/api/notes/entries/${note.id}`]);
	expect((await saved()).data.body).toBe('Stream');
});

async function openField(field: string) {
	let editedId = id;
	if (field === 'Wiki note' || field === 'attached note') {
		const note = await (await POST(event({ type: 'Note', name: 'Sketch', data: { body: 'Stream' } }))).json();
		editedId = note.id;
		if (field === 'attached note') await link(event({ type: 'note_of', fromId: note.id, toId: id }));
		else id = note.id;
		await Promise.all([entities.load(), relationships.load()]);
	}
	const ui = render(EntryWindow, { entityId: id });
	if (field === 'attached note') await fireEvent.click(ui.container.querySelector('.note-summary')!);
	const selector = field === 'title' ? '.entity-detail-title input'
		: field === 'attached note' ? '.note-body textarea' : '[data-field="body"] textarea';
	const input = ui.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
	const stored = async () => {
		const row = await (await GET(event(undefined, editedId))).json();
		return field === 'title' ? row.name : row.data.body;
	};
	return { ui, input, editedId, stored };
}

for (const field of ['body', 'title', 'Wiki note', 'attached note']) {
	it(`refresh and outside rename leave the ${field} draft and caret alone until Escape`, async () => {
		const { input, editedId, stored } = await openField(field);
		const check = await unfinished(input, 'Unfinished');
		await entities.load();
		await tick();
		check();
		await PATCH(event({ name: 'Outside' }, editedId));
		await entities.load();
		await tick();
		check();
		await fireEvent.keyDown(input, { key: 'Escape' });
		await flushPendingWrites();
		expect(patches()).toHaveLength(0);
		expect(input).toHaveValue(field === 'title' ? 'Outside' : 'Stream');
		expect(await stored()).toBe(input.value);
	});

	it(`deletion elsewhere keeps an unblurred ${field} draft reachable without a write`, async () => {
		const { input, editedId } = await openField(field);
		await unfinished(input, 'Unfinished');
		await DELETE(event(undefined, editedId));
		await entities.load();
		await tick();
		expect(input).not.toBeInTheDocument();
		const wiki = render(Wiki, { entityId: null, windowId: 'wiki' });
		expect(wiki.getByDisplayValue('Unfinished')).toBeVisible();
		await fireEvent.click(wiki.getByRole('button', { name: 'Discard draft' }));
		await flushPendingWrites();
		expect(patches()).toHaveLength(0);
	});

	it.each(['switch', 'minimize', 'close'])(`%s saves the unblurred ${field} once on the original entry`, async action => {
		const other = await (await POST(event({ type: 'Location', name: 'Bridge' }))).json();
		await entities.load();
		const { ui, input, editedId, stored } = await openField(field);
		await unfinished(input, 'Last words');
		if (action === 'close') ui.unmount();
		else await ui.rerender({ entityId: action === 'switch' ? other.id : id, minimized: action === 'minimize' });
		await flushPendingWrites();
		expect(patches().map(([url]) => url)).toEqual([`/api/entities/${editedId}`]);
		expect(await stored()).toBe('Last words');
		const untouched = await (await GET(event(undefined, other.id))).json();
		expect(untouched.name).toBe('Bridge');
		expect(untouched.data.body).toBeUndefined();
	});
}

it('changing the field key saves the old field, then Enter saves the new one once', async () => {
	const ui = render(EditableField, { entityId: id, field: 'body', kind: 'single-line' });
	const input = ui.container.querySelector('input')!;
	await unfinished(input, 'Body');
	await ui.rerender({ entityId: id, field: 'synopsis', kind: 'single-line' });
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ body: 'Body' });
	await unfinished(input, 'Synopsis');
	await fireEvent.keyDown(input, { key: 'Enter' });
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ body: 'Body', synopsis: 'Synopsis' });
	expect(patches()).toHaveLength(2);
});

it('does not submit unblurred text on switch; Wiki can save it explicitly', async () => {
	await newStory(event({ name: 'Next' }));
	const ui = open();
	await fireEvent.input(ui.body, { target: { value: 'Only on request' } });
	const picker = render(EntryStoryPicker, { id: user.id });
	const progress = picker.container.querySelector('dialog')!;
	progress.showModal = vi.fn();
	progress.close = vi.fn();
	await fireEvent.click(await picker.findByRole('button', { name: 'Open Next' }));
	await waitFor(() => expect(picker.container.querySelector('[role=alert]')).toHaveTextContent(/Mill.*Wiki.*discard/));
	expect(patches()).toHaveLength(0);
	const wiki = render(Wiki, { windowId: 'wiki', entityId: null });
	await fireEvent.click(wiki.getByRole('button', { name: 'Save my draft' }));
	await flushPendingWrites();
	expect(patches()).toHaveLength(1);
	expect((await saved()).data.body).toBe('Only on request');
});

it.each(['body', 'title clash', 'deleted', 'attached note'])('Acknowledge cannot let sign-out or story switching abandon a closed %s draft', async source => {
	await newStory(event({ name: 'Next' }));
	const attached = source === 'attached note';
	if (attached) {
		const note = await (await POST(event({ type: 'Note', name: 'Sketch', data: { body: 'Map' } }))).json();
		await link(event({ type: 'note_of', fromId: note.id, toId: id }));
		await Promise.all([entities.load(), relationships.load()]);
	}
	const ui = open();
	if (attached) await fireEvent.click(ui.container.querySelector('.note-summary')!);
	const title = source === 'title clash';
	if (title) await PATCH(event({ name: 'Other' }));
	else requests.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await type(title ? ui.title : attached ? ui.getByPlaceholderText('Write the note…') : ui.body, 'Keep me');
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	ui.unmount();
	if (attached || source === 'deleted') await DELETE(event());
	await entities.refreshAfterMutation();
	const request = (_: string, ...args: any[]) => args.at(-1)({});
	vi.stubGlobal('navigator', { locks: { request, query: async () => ({ held: [] }) } });
	vi.stubGlobal('BroadcastChannel', BroadcastChannel);
	const stop = startWorkspaceSession();
	try {
		const account = render(Account, { user });
		const acknowledge = async () => {
			await fireEvent.click(account.getByRole('button', { name: title ? 'Acknowledge failed changes' : 'Acknowledge notices' }));
			expect(get(failedWrites)).toHaveLength(0);
		};
		await acknowledge();
		await fireEvent.click(account.getByRole('button', { name: 'Sign out' }));
		await waitFor(() => expect(account.container.querySelector('[role=alert]')).toBeVisible());
		expect.soft(authClient.signOut).not.toHaveBeenCalled();
		const message = attached ? /Sketch.*Wiki.*discard/i : /Mill.*Wiki.*discard/i;
		expect.soft(account.container.querySelector('li')?.textContent ?? '').toMatch(message);
		await acknowledge();
		const stories = render(EntryStoryPicker, { id: user.id });
		const progress = stories.container.querySelector('dialog')!;
		progress.showModal = vi.fn();
		progress.close = vi.fn();
		const next = await stories.findByRole('button', { name: 'Open Next' });
		await fireEvent.click(next);
		await waitFor(() => expect(next).toBeEnabled());
		expect.soft(patches()).toHaveLength(1);
		expect.soft(stories.container.querySelector('[role=alert]')?.textContent ?? '').toMatch(message);
		expect.soft(account.container.querySelector('li')?.textContent ?? '').toMatch(message);
		const wiki = render(Wiki, { windowId: 'wiki', entityId: null });
		expect(wiki.getByDisplayValue('Keep me')).toBeVisible();
		await fireEvent.click(wiki.getByRole('button', { name: title ? 'Use saved text' : 'Discard draft' }));
		await flushPendingWrites();
		expect(stories.container.querySelector('[role=alert]')).toBeNull();
		expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
		expect(patches()).toHaveLength(1);
		if (title) expect((await saved()).name).toBe('Other');
		if (source === 'body') expect((await saved()).data.body).toBe('Stream');
		const original = window;
		const replace = vi.fn();
		vi.stubGlobal('window', { location: { replace } });
		try { await closeWorkspaces(async () => {}); } finally { vi.stubGlobal('window', original); }
		expect(replace).toHaveBeenCalledWith('/auth/login');
	} finally { stop(); }
});

it('a stuck recovery read expires, releases future refreshes and cannot publish late', async () => {
	const ui = open();
	const delayed = Promise.withResolvers<Response>();
	const old = await list(event());
	requests.mockResolvedValueOnce(new Response(null, { status: 503 })).mockReturnValueOnce(delayed.promise);
	vi.useFakeTimers();
	try {
		await type(ui.body, 'Draft');
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.mock.calls.at(-1)?.[0]).toBe('/api/entities');
		const settled = vi.fn();
		const read = entities.load().then(settled, settled);
		await vi.advanceTimersByTimeAsync(30000);
		expect.soft(settled).toHaveBeenCalledOnce();
		expect.soft(get(failedWrites)).toHaveLength(1);
		delayed.resolve(old);
		await read;
	} finally {
		vi.useRealTimers();
		delayed.resolve(old);
		await flushPendingWrites().catch(() => {});
	}
	await entities.refreshAfterMutation();
	expect(ui.body).toHaveValue('Draft');
});

it.each([400, 503])('reports a %i immediately even if the recovery list stalls and arrives after a new save', async status => {
	const ui = open();
	const account = render(Account, { user });
	const delayed = Promise.withResolvers<Response>();
	const old = await list(event());
	requests.mockClear();
	if (status === 503) requests.mockResolvedValueOnce(new Response(null, { status }));
	else requests.mockImplementationOnce(requests.getMockImplementation()!);
	requests.mockReturnValueOnce(delayed.promise);
	try {
		await type(ui.body, status === 400 ? 'x'.repeat(20000) : 'Rejected');
		await waitFor(() => expect(requests.mock.calls[1]?.[0]).toBe('/api/entities'));
		expect((await requests.mock.results[0].value as Response).status).toBe(status);
		const recovery = entities.load();
		await waitFor(() => expect(get(failedWrites).length).toBe(1));
		expect(account.container.querySelector('li')).toBeVisible();
		expect(ui.getByRole('button', { name: 'Retry' })).toBeVisible();
		await type(ui.body, 'Shorter');
		await flushPendingWrites();
		expect((await saved()).data.body).toBe('Shorter');
		delayed.resolve(old);
		await recovery;
	} finally {
		delayed.resolve(old);
		await flushPendingWrites().catch(() => {});
	}
	expect(ui.body).toHaveValue('Shorter');
	expect(entities.confirmed(id)?.data.body).toBe('Shorter');
});

it('keeps unfinished text local when a parent passes the same props again', async () => {
	const props = { entityId: id, field: 'body', kind: 'textarea' as const };
	const view = render(EditableField, props);
	const input = view.container.querySelector('textarea')!;
	input.focus();
	await fireEvent.input(input, { target: { value: '' } });
	await view.rerender({ ...props });
	await flushPendingWrites();
	expect((await saved()).data.body).toBe('Stream');
	await fireEvent.keyDown(input, { key: 'Escape' });
	expect(input).toHaveValue('Stream');
});
