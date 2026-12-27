import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { GET as list, POST } from '../../src/routes/api/entities/+server.js';
import { GET, PATCH, DELETE } from '../../src/routes/api/entities/[id]/+server.js';
import { GET as edges, POST as link } from '../../src/routes/api/relationships/+server.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import Wiki from '$lib/components/apps/Wiki.svelte';
import EntryWindow from './EntryWindow.svelte';

vi.mock('$lib/os/preferences-sync.js', async importOriginal => ({
	...await importOriginal<typeof import('$lib/os/preferences-sync.js')>(), flushPendingPreferences: async () => {}
}));
vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));

import { _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';
import { DELETE as unlink } from '../../src/routes/api/relationships/[id]/+server.js';
let disconnected = false;
let db: Awaited<ReturnType<typeof createTestDb>>;
let user: NonNullable<App.Locals['user']>;
let id: string;
function event(body?: unknown, key = id): any {
	return { locals: { db, user }, params: { id: key }, url: new URL('http://localhost/'), request: { json: async () => body } };
}
const saved = async (key = id) => (await GET(event(undefined, key))).json();
const add = async (type: string, name: string, extra = {}) =>
	(await (await POST(event({ type, name, ...extra }))).json()).id;
const patch = vi.fn(async (key: string, body: unknown) => PATCH(event(body, key)));
const offline = () => patch.mockRejectedValueOnce(new TypeError('Offline'));

beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	user = { ...await seedTestUser(db), emailVerified: true };
	id = (await (await POST(event({ type: 'Character', name: 'Cass', data: { affiliation: 'Guild', motivation: 'Home' } }))).json()).id;
	patch.mockReset();
	disconnected = false;
	HTMLDialogElement.prototype.showModal = function () { this.open = true; };
	HTMLDialogElement.prototype.close = function () { this.open = false; };
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (disconnected) throw new TypeError('Offline');
		const key = url.split('/').at(-1)!;
		if (init?.method === 'PATCH') return patch(key, JSON.parse(String(init.body)));
		if (init?.method === 'DELETE') return (url.includes('relationships') ? unlink : DELETE)(event(undefined, key));
		if (init?.method === 'POST') return (url.includes('relationships') ? link : POST)(event(JSON.parse(String(init.body))));
		if (url === '/api/entities') return list(event());
		if (url === '/api/relationships') return edges(event());
		return Response.json([]);
	});
	await reload();
});

afterEach(async () => {
	cleanup();
	disconnected = false;
	await flushPendingWrites().catch(() => {});
	await reload();
	_resetPendingCommitRegistry();
	vi.restoreAllMocks();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

async function reload() {
	await Promise.all([entities.load(), relationships.load()]);
}

function open(entityId = id) {
	const view = render(EntryWindow, { entityId });
	return { ...view, ...within(view.container) };
}

async function type(input: HTMLElement, value: string) {
	input.focus();
	await fireEvent.input(input, { target: { value } });
	input.blur();
	await flushPendingWrites().catch(() => {});
}

async function undo(view: ReturnType<typeof open>) {
	await fireEvent.click(view.getByText('Cancel'));
	const question = view.getByRole('alertdialog');
	expect(within(question).getByText('Keep editing')).toHaveFocus();
	await fireEvent.click(within(question).getByText('Keep editing'));
	expect(view.getByText('Done')).toBeVisible();
	await fireEvent.click(view.getByText('Cancel'));
	await fireEvent.click(within(view.getByRole('alertdialog')).getByText('Undo changes'));
	await view.findByText('Edit');
}

it.each(['Character', 'Act', 'Scene', 'Location', 'Event', 'Note', 'Item', 'Artifact'])(
	'Cancel asks before restoring saved %s prose, title and subtype text', async kind => {
		const extra = kind === 'Scene' ? { parentId: await add('Act', 'Parent', { position: 0 }), position: 0 }
			: kind === 'Act' ? { position: 0 } : {};
		id = await add(kind, 'Old', { ...extra, data: { body: 'Original' } });
		await reload();
		const view = open();
		await type(view.container.querySelector('.entity-detail-title input')!, 'New');
		const subtype = view.container.querySelector<HTMLElement>('[data-field="description"] textarea, [data-field="synopsis"] textarea');
		if (['Act', 'Scene', 'Location', 'Event'].includes(kind)) await type(subtype!, 'Changed');
		await type(view.container.querySelector('[data-field="body"] textarea')!, 'Rewritten [[Cass]]');
		expect(await saved()).toMatchObject({ name: 'New', data: { body: 'Rewritten [[Cass]]' } });
		await undo(view);
		expect(await saved()).toMatchObject({ name: 'Old', data: { body: 'Original' } });
		expect((await saved()).data).not.toHaveProperty('synopsis');
		expect((await saved()).data).not.toHaveProperty('description');
	});

it('a rename and small fields need no question; another writer keeps their name', async () => {
	const view = open();
	await type(view.container.querySelector('.entity-detail-title input')!, 'Revised');
	await type(view.getByPlaceholderText('Affiliation'), 'New guild');
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await saved()).toMatchObject({ name: 'Cass', data: { affiliation: 'Guild' } });
	expect(view.queryByText(/Kept:/)).toBeNull();
	await fireEvent.click(view.getByText('Edit'));
	await type(view.container.querySelector('.entity-detail-title input')!, 'Mine');
	await PATCH(event({ name: 'Theirs' }));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await saved()).toMatchObject({ name: 'Theirs' });
	expect(view.getByText(/changed elsewhere/)).toBeVisible();
});

async function withNote() {
	const note = await add('Note', 'Letter', { data: { body: 'Ink' } });
	await link(event({ type: 'note_of', fromId: note, toId: id }));
	await reload();
	const view = open();
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	return { view, note };
}

it('restores the saved title and body of a collapsed attached note', async () => {
	const { view, note } = await withNote();
	await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	await type(view.container.querySelector('.note-title input')!, 'New title');
	await type(view.getByPlaceholderText('Write the note…'), 'New body');
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	expect(await saved(note)).toMatchObject({ name: 'New title', data: { body: 'New body' } });
	await undo(view);
	expect(await saved(note)).toMatchObject({ name: 'Letter', data: { body: 'Ink' } });
});

it.each(['offline', 'conflict'])('Done names a collapsed note with an unsaved body: %s', async reason => {
	const { view, note } = await withNote();
	if (reason === 'offline') offline();
	else await PATCH(event({ data: { body: 'Outside' } }, note));
	await type(view.getByPlaceholderText('Write the note…'), 'Keep me');
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	expect(view.getByText(reason === 'offline' ? /Letter.*not saved/i : /Letter.*changed elsewhere/i)).toBeVisible();
	expect((await saved(note)).data.body).toBe(reason === 'offline' ? 'Ink' : 'Outside');
});

it('Wiki recovery calls the failed Timeline snippet by its label', async () => {
	const view = open();
	offline();
	await type(view.getByLabelText('Timeline snippet'), 'Sunset');
	await view.findByText('Retry');
	view.unmount();
	const wiki = render(Wiki, { windowId: 'wiki', entityId: id });
	expect(wiki.getByRole('region', { name: 'Unsaved Wiki drafts' })).toHaveTextContent('Cass – Timeline snippet');
});

async function allies() {
	const toId = await add('Character', 'Lin');
	for (const [position, label] of ['Tide patrol', 'Mutiny'].entries()) {
		const startActId = await add('Act', position ? 'Flood' : 'Ebb', { position });
		await link(event({ type: 'allied_with', fromId: id, toId, label, startActId, endActId: startActId }));
	}
	await reload();
	return open();
}

it('a failed removal and failed refresh keep both chips', async () => {
	const view = await allies();
	const chips = () => view.container.querySelectorAll('.entity-chip-remove');
	expect(chips()).toHaveLength(2);
	disconnected = true;
	await fireEvent.click(chips()[0]);
	await view.findByText(/Couldn't remove relationship/);
	expect(chips()).toHaveLength(2);
});

it('distinguishes two links and says what Cancel kept', async () => {
	const view = await allies();
	expect(view.getByRole('button', { name: /Remove Lin.*Tide patrol/ })).toBeVisible();
	await fireEvent.click(view.getByRole('button', { name: /Remove Lin.*Mutiny/ }));
	await fireEvent.click(view.getByTestId('char-color-#2dd4bf'));
	await fireEvent.click(view.getByText('+ Add note'));
	await view.findByPlaceholderText('Write the note…');
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	const kept = view.getByText(/Kept:/);
	for (const item of ['Lin', 'Mutiny', 'appearance', '1 added note']) expect(kept).toHaveTextContent(item);
	expect((await (await edges(event())).json()).map((r: any) => r.label)).toEqual(expect.arrayContaining(['Tide patrol']));
});

it('reports a cleared Part of link without undoing it', async () => {
	id = await add('Location', 'Mill');
	await link(event({ fromId: id, toId: await add('Location', 'Valley'), type: 'part_of' }));
	await reload();
	const view = open();
	await fireEvent.change(view.getByLabelText('Select parent location'), { target: { value: '' } });
	await waitFor(async () => expect(await (await edges(event())).json()).toHaveLength(0));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.getByText(/Kept:.*Part of/)).toBeVisible();
});