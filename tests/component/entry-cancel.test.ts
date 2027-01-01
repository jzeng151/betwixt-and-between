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
import { notesStore } from '$lib/stores/notes.js';
import Account from '$lib/components/apps/AccountSettings.svelte';
vi.mock('$lib/auth-client.js', () => ({ authClient: {} }));
import Wiki from '$lib/components/apps/Wiki.svelte';
import EntryWindow from './EntryWindow.svelte';
import { confirmUndo } from './confirm-undo.js';

vi.mock('$lib/os/preferences-sync.js', async importOriginal => ({
	...await importOriginal<typeof import('$lib/os/preferences-sync.js')>(), flushPendingPreferences: async () => {}
}));
vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));

import { PATCH as renameNote, DELETE as deleteNote } from '../../src/routes/api/notes/entries/[id]/+server.js';
import { _resetPendingCommitRegistry, requireSavedEntryDrafts } from '$lib/util/pending-commit.js';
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

async function openEntry(kind: string, data = {}) {
	const extra = kind === 'Scene' ? { parentId: await add('Act', 'Parent', { position: 0 }), position: 0 }
		: kind === 'Act' ? { position: 0 } : {};
	id = await add(kind, 'Old', { ...extra, data });
	await reload();
	return open();
}

it.each(['Character', 'Act', 'Scene', 'Location', 'Event', 'Note', 'Item', 'Artifact'])(
	'Cancel asks before restoring saved %s prose, title and subtype text', async kind => {
		const view = await openEntry(kind, { body: 'Original' });
		await type(view.container.querySelector('.entity-detail-title input')!, 'New');
		const subtype = view.container.querySelector<HTMLElement>('[data-field="description"] textarea, [data-field="synopsis"] textarea');
		if (['Act', 'Scene', 'Location', 'Event'].includes(kind)) await type(subtype!, 'Changed');
		await type(view.container.querySelector('[data-field="body"] textarea')!, 'Rewritten [[Cass]]');
		const edited = await saved();
		expect(edited).toMatchObject({ name: 'New', data: { body: 'Rewritten [[Cass]]' } });
		if (subtype) expect(edited.data.synopsis ?? edited.data.description).toBe('Changed');
		await undo(view);
		expect(await saved()).toMatchObject({ name: 'Old', data: { body: 'Original' } });
		expect((await saved()).data).not.toHaveProperty('synopsis');
		expect((await saved()).data).not.toHaveProperty('description');
	});

for (const kind of ['Act', 'Scene', 'Location', 'Event']) {
	it.each(['unsent', 'refused', 'stored'])(`Cancel asks about ${kind} prose alone: %s`, async state => {
		const field = kind === 'Act' || kind === 'Location' ? 'synopsis' : 'description';
		const view = await openEntry(kind, { [field]: 'Original' });
		const input = view.container.querySelector<HTMLTextAreaElement>(`[data-field="${field}"] textarea`)!;
		const writing = 'A ship leaves the bay. '.repeat(24).slice(0, 522);
		if (state === 'unsent') {
			input.focus();
			await fireEvent.input(input, { target: { value: writing } });
		} else {
			if (state === 'refused') patch.mockResolvedValueOnce(new Response(null, { status: 422 }));
			await type(input, writing);
		}
		expect(input).toHaveValue(writing);
		expect((await saved()).data[field]).toBe(state === 'stored' ? writing : 'Original');
		await undo(view);
		await flushPendingWrites();
		expect(patch).toHaveBeenCalledTimes(state === 'unsent' ? 0 : state === 'refused' ? 1 : 2);
		expect((await saved()).data[field]).toBe('Original');
	});

	it(`Cancel undoes ${kind} colour alone without asking`, async () => {
		const view = await openEntry(kind);
		const swatch = view.container.querySelector<HTMLElement>('[data-field="color"] [data-swatch-value]')!;
		await fireEvent.click(swatch);
		await flushPendingWrites();
		expect((await saved()).data.color).toBe(swatch.dataset.swatchValue);
		await fireEvent.click(view.getByText('Cancel'));
		expect(view.queryByRole('alertdialog')).toBeNull();
		await view.findByText('Edit');
		expect((await saved()).data).not.toHaveProperty('color');
	});
}

it.each(['unsent', 'refused', 'stored'])('Cancel asks about Motivation alone: %s', async state => {
	const view = await openEntry('Character', { motivation: 'Original' });
	const input = view.getByLabelText('Motivation');
	const writing = 'Find her brother. Then forgive him, whatever the crown says.';
	input.focus();
	await fireEvent.input(input, { target: { value: writing } });
	if (state !== 'unsent') {
		if (state === 'refused') patch.mockResolvedValueOnce(new Response(null, { status: 422 }));
		await fireEvent.blur(input);
		await flushPendingWrites().catch(() => {});
	}
	expect((await saved()).data.motivation).toBe(state === 'stored' ? writing : 'Original');
	await undo(view);
	await flushPendingWrites();
	expect(patch).toHaveBeenCalledTimes(state === 'unsent' ? 0 : state === 'refused' ? 1 : 2);
	expect((await saved()).data.motivation).toBe('Original');
});

it('Cancel undoes the one-line Timeline snippet without asking', async () => {
	const view = await openEntry('Character');
	await type(view.getByLabelText('Timeline snippet'), 'Heir');
	expect((await saved()).data.notes).toBe('Heir');
	await fireEvent.click(view.getByText('Cancel'));
	expect(view.queryByRole('alertdialog')).toBeNull();
	await view.findByText('Edit');
	expect((await saved()).data).not.toHaveProperty('notes');
});

it.each(['mood', 'outcome'])('Cancel undoes Event %s alone without asking', async field => {
	const view = await openEntry('Event');
	if (field === 'mood') await type(view.container.querySelector('[data-field="mood"] input')!, 'Tense');
	else await fireEvent.change(view.container.querySelector('[data-field="outcome"] select')!, { target: { value: 'yes' } });
	await flushPendingWrites();
	expect((await saved()).data[field]).toBe(field === 'mood' ? 'Tense' : 'yes');
	await fireEvent.click(view.getByText('Cancel'));
	expect(view.queryByRole('alertdialog')).toBeNull();
	await view.findByText('Edit');
	expect((await saved()).data).not.toHaveProperty(field);
});

it('warns about identical text saved elsewhere after an unconfirmed save', async () => {
	const { view, note } = await withNote();
	patch.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await type(view.getByPlaceholderText('Write the note…'), 'Autumn rains');
	await entities.refreshAfterMutation();
	expect((await saved(note)).data.body).toBe('Ink');
	expect((await renameNote(event({ body: 'Autumn rains', expectedBody: 'Ink' }, note))).ok).toBe(true);
	await fireEvent.click(view.getByText('Cancel'));
	const question = view.getByRole('alertdialog');
	expect(question).toHaveAccessibleDescription(/descriptions.*couldn't confirm.*identical text saved elsewhere/i);
	await fireEvent.click(within(question).getByText('Keep editing'));
	expect((await saved(note)).data.body).toBe('Autumn rains');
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

it.each(['single', 'group', 'note', 'note group'])('explains what a second Cancel can undo after a 409: %s', async mode => {
	const attached = mode.startsWith('note'), grouped = mode.endsWith('group');
	const { view, note } = attached ? await withNote() : { view: open(), note: id };
	await type(view.getByLabelText('Motivation'), 'First');
	if (attached) await type(view.getByPlaceholderText('Write the note…'), 'Mine');
	if (grouped) {
		if (attached) await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
		await type(view.container.querySelector(attached ? '.note-title input' : '.entity-detail-title input')!, 'Changed');
	}
	const field = attached ? 'body' : 'motivation';
	patch.mockImplementation(async (key, body) => {
		if (key === note) await PATCH(event({ fields: [field], data: { [field]: 'Other' } }, key));
		return PATCH(event(body, key));
	});
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await flushPendingWrites().catch(() => {});
	patch.mockReset();
	expect((await saved(note)).data[field]).toBe('Other');
	if (attached) expect((await saved()).data.motivation).toBe('Home');
	if (grouped) expect((await saved(note)).name).toBe('Changed');
	const message = 'Some text changed elsewhere, and we kept the newer version.';
	expect.soft(view.getByRole('alert').textContent?.trim()).toBe(message + (grouped
		? ' Press Cancel again to undo your other changes, or Done to keep them.' : ''));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	await flushPendingWrites();
	expect(patch).toHaveBeenCalledTimes(grouped ? 1 : 0);
	expect(await saved(note)).toMatchObject({ name: attached ? 'Letter' : 'Cass', data: { [field]: 'Other' } });
});

async function withNote() {
	const note = await add('Note', 'Letter', { data: { body: 'Ink' } });
	await link(event({ type: 'note_of', fromId: note, toId: id }));
	await reload();
	const view = open();
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	return { view, note };
}

it.each(['biography', 'attached note', 'standalone note'])('Cancel asks before discarding unsent %s, but not unchanged typing', async kind => {
	const { view: host, note } = await withNote();
	const view = kind === 'standalone note' ? open(note) : host;
	const input = kind === 'attached note' ? view.getByPlaceholderText('Write the note…')
		: view.container.querySelector<HTMLElement>('.entity-detail-body textarea')!;
	const initial = kind === 'biography' ? '' : 'Ink';
	input.focus();
	await fireEvent.input(input, { target: { value: 'Only copy' } });
	await fireEvent.click(view.getByText('Cancel'));
	const keep = within(view.getByRole('alertdialog')).getByText('Keep editing');
	expect(keep).toHaveFocus();
	await fireEvent.click(keep);
	expect(input).toHaveValue('Only copy');
	input.focus();
	await fireEvent.input(input, { target: { value: initial } });
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	await fireEvent.click(view.getByText('Edit'));
	const again = kind === 'attached note' ? view.getByPlaceholderText('Write the note…')
		: view.container.querySelector<HTMLElement>('.entity-detail-body textarea')!;
	again.focus();
	await fireEvent.input(again, { target: { value: 'Discard this' } });
	await undo(view);
	await flushPendingWrites();
	expect(patch).not.toHaveBeenCalled();
	expect((await saved(kind === 'biography' ? id : note)).data.body ?? '').toBe(initial);
});

it.each([
	['body', '.entity-detail-body textarea'], ['name', '.entity-detail-title input'],
	['motivation', '[placeholder="What drives this character?"]'], ['affiliation', '[placeholder="Affiliation"]'],
	['note title', '.note-title input'], ['note body', '.note-body textarea']
])('the question does not save the focused %s; Done still does', async (field, selector) => {
	const { view, note } = await withNote();
	await type(view.container.querySelector('.entity-detail-body textarea')!, 'One');
	if (field === 'note title') await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	const input = view.container.querySelector<HTMLElement>(selector)!;
	input.focus();
	await fireEvent.input(input, { target: { value: 'Two' } });
	patch.mockClear();
	await fireEvent.click(view.getByText('Cancel'));
	const keep = within(view.getByRole('alertdialog')).getByText('Keep editing');
	expect(keep).toHaveFocus();
	await fireEvent.click(keep);
	await flushPendingWrites();
	expect(patch).not.toHaveBeenCalled();
	expect(input).toHaveValue('Two');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites();
	const row = await saved(field.startsWith('note') ? note : id);
	expect(field === 'note title' || field === 'name' ? row.name : row.data[field === 'note body' ? 'body' : field]).toBe('Two');
});

it('leaving a popout for the Wiki question saves its focused note exactly once', async () => {
	const { view, note } = await withNote();
	const { container } = render(Wiki, { windowId: 'wiki', entityId: id });
	const wiki = within(container);
	await fireEvent.click(wiki.getByText('Edit'));
	await type(container.querySelector('.entity-detail-body textarea')!, 'First');
	const input = view.getByPlaceholderText('Write the note…');
	input.focus();
	await fireEvent.input(input, { target: { value: 'Only copy' } });
	patch.mockClear();
	await fireEvent.click(wiki.getByText('Cancel'));
	const keep = within(wiki.getByRole('alertdialog')).getByText('Keep editing');
	expect(keep).toHaveFocus();
	await fireEvent.click(keep);
	await flushPendingWrites();
	expect(patch).toHaveBeenCalledTimes(1);
	expect((await saved(note)).data.body).toBe('Only copy');
	view.unmount();
	await flushPendingWrites();
	expect(patch).toHaveBeenCalledTimes(1);
	expect((await saved(note)).data.body).toBe('Only copy');
});

it.each(['close', 'navigate', 'undo'])('unsent prose survives the question until %s', async action => {
	const other = await add('Character', 'Lin');
	await reload();
	const view = open();
	const input = view.container.querySelector<HTMLElement>('.entity-detail-body textarea')!;
	await type(input, 'One');
	input.focus();
	await fireEvent.input(input, { target: { value: 'Two' } });
	patch.mockClear();
	await fireEvent.click(view.getByText('Cancel'));
	await flushPendingWrites();
	expect((await saved()).data.body).toBe('One');
	if (action === 'undo') {
		await fireEvent.click(view.getByText('Undo changes'));
		await view.findByText('Edit');
		expect((await saved()).data.body).toBeUndefined();
	} else {
		await fireEvent.click(view.getByText('Keep editing'));
		if (action === 'navigate') await view.rerender({ entityId: other });
		else view.unmount();
		await flushPendingWrites();
		expect((await saved()).data.body).toBe('Two');
		expect((await saved(other)).data.body).toBeUndefined();
	}
	expect(patch).toHaveBeenCalledTimes(1);
});

it.each([
	['biography', 'Retry'], ['biography', 'Cancel'], ['note', 'Retry'], ['note', 'Cancel'], ['note', 'same as original']
])('Wiki undoes its saved %s under a failed popout draft: %s', async (field, action) => {
	const { view, note } = await withNote();
	const attached = field === 'note';
	const target = attached ? note : id;
	const selector = attached ? '.note-body textarea' : '.entity-detail-body textarea';
	const { container } = render(Wiki, { windowId: 'wiki', entityId: id });
	const wiki = within(container);
	await fireEvent.click(wiki.getByText('Edit'));
	if (attached) await fireEvent.click(container.querySelector('.note-summary')!);
	await type(container.querySelector(selector)!, 'First');
	expect((await saved(target)).data.body).toBe('First');
	const draft = action === 'same as original' ? 'Ink' : 'Second';
	offline();
	const input = view.container.querySelector<HTMLElement>(selector)!;
	await type(input, draft);
	await view.findByText('Retry');
	await fireEvent.click(wiki.getByText('Cancel'));
	await fireEvent.click(within(wiki.getByRole('alertdialog')).getByText('Undo changes'));
	await wiki.findByText('Edit');
	await reload();
	const prior = attached ? 'Ink' : undefined;
	expect((await saved(target)).data.body).toBe(prior);
	expect(input).toHaveValue(draft);
	expect(requireSavedEntryDrafts).toThrow(/body/);
	expect(view.getByText('Retry')).toBeVisible();
	if (action === 'Cancel') await undo(view);
	else await fireEvent.click(view.getByText('Retry'));
	await flushPendingWrites();
	expect(requireSavedEntryDrafts).not.toThrow();
	expect((await saved(target)).data.body).toBe(action === 'Cancel' ? prior : draft);
});

it('Wiki Cancel leaves the newly added note and Retry in its popout', async () => {
	const popout = open();
	await fireEvent.click(popout.getByText('+ Add note'));
	const input = await popout.findByPlaceholderText('Write the note…');
	const note = input.closest('details')!.dataset.entityId!;
	offline();
	await type(input, 'Only copy');
	await popout.findByText('Retry');
	const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
	await fireEvent.click(wiki.getByText('Edit'));
	await type(wiki.getByPlaceholderText('Affiliation'), 'Away');
	await fireEvent.click(wiki.getByText('Cancel'));
	await wiki.findByText('Edit');
	expect(input).toHaveValue('Only copy');
	expect(requireSavedEntryDrafts).toThrow(/body/);
	await fireEvent.click(popout.getByText('Retry'));
	await flushPendingWrites();
	expect((await saved(note)).data.body).toBe('Only copy');
	expect(requireSavedEntryDrafts).not.toThrow();
});

it.each(['body', 'title'])('a closed editor’s shared note keeps its failed %s through another host’s Cancel', async field => {
	const { view, note } = await withNote();
	const other = await add('Character', 'Lin');
	await link(event({ type: 'note_of', fromId: note, toId: other }));
	await reload();
	if (field === 'title') await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	offline();
	await type(view.container.querySelector(field === 'title' ? '.note-title input' : '.note-body textarea')!, 'Only copy');
	await view.findByText('Retry');
	view.unmount();
	const next = open(other);
	await fireEvent.click(next.getByText('Cancel'));
	await next.findByText('Edit');
	expect(requireSavedEntryDrafts).toThrow(/Letter/);
	await fireEvent.click(next.getByText('Edit'));
	await fireEvent.click(next.container.querySelector('.note-summary')!);
	await fireEvent.click(next.getByText('Retry'));
	await flushPendingWrites();
	expect(await saved(note)).toMatchObject(field === 'title' ? { name: 'Only copy' } : { data: { body: 'Only copy' } });
	if (field === 'body') await undo(next);
	else { await fireEvent.click(next.getByText('Cancel')); await next.findByText('Edit'); }
	expect(await saved(note)).toMatchObject({ name: 'Letter', data: { body: 'Ink' } });
});

for (const field of ['body', 'title']) {
	it.each(['same host', 'another host', 'note window'])(`Save my draft credits the new editor for a closed note ${field} conflict: %s`, async host => {
		const { view, note } = await withNote();
		const other = await add('Character', 'Lin');
		await link(event({ type: 'note_of', fromId: note, toId: other }));
		await reload();
		const title = field === 'title';
		if (title) await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
		const input = view.container.querySelector<HTMLElement>(title ? '.note-title input' : '.note-body textarea')!;
		input.focus();
		await fireEvent.input(input, { target: { value: 'Mine' } });
		await renameNote(event(title ? { name: 'Outside' } : { body: 'Outside' }, note));
		input.blur();
		await view.findByText('Save my draft');
		view.unmount();
		await flushPendingWrites().catch(() => {});
		await reload();
		const next = open(host === 'note window' ? note : host === 'same host' ? id : other);
		if (host !== 'note window') await fireEvent.click(next.container.querySelector('.note-summary')!);
		await fireEvent.click(next.getByText('Save my draft'));
		await flushPendingWrites();
		const read = async () => title ? (await saved(note)).name : (await saved(note)).data.body;
		expect(await read()).toBe('Mine');
		if (title) { await fireEvent.click(next.getByText('Cancel')); await next.findByText('Edit'); }
		else await undo(next);
		expect(await read()).toBe('Outside');
	});
}

it.each(['Save my draft', 'Use saved text', 'list conflict', 'list retry'])(
	'Cancel in the author window cannot undo a choice finished in Wiki: %s', async choice => {
		const { view, note } = await withNote();
		view.unmount();
		const author = open(note);
		offline();
		await type(author.container.querySelector('.entity-detail-body textarea')!, 'My writing');
		await author.findByText('Retry');
		if (choice !== 'list retry') {
			await renameNote(event({ body: 'Notes copy' }, note));
			await fireEvent.click(author.getByText('Retry'));
			await author.findByText('Save my draft');
		}
		const { container } = render(Wiki, { windowId: 'wiki', entityId: id });
		const wiki = within(container);
		if (choice.startsWith('list')) {
			const region = wiki.getByRole('region', { name: choice === 'list retry' ? 'Unsaved Wiki drafts' : 'Compare Wiki drafts' });
			await fireEvent.click(within(region).getByText('Save my draft'));
		} else {
			await fireEvent.click(wiki.getByText('Edit'));
			await fireEvent.click(container.querySelector('.note-summary')!);
			await fireEvent.click(within(container.querySelector<HTMLElement>('.note-body')!).getByText(choice));
			await fireEvent.click(wiki.getByText('Done'));
			await wiki.findByText('Edit');
		}
		await flushPendingWrites();
		const kept = choice === 'Use saved text' ? 'Notes copy' : 'My writing';
		expect((await saved(note)).data.body).toBe(kept);
		expect(requireSavedEntryDrafts).not.toThrow();
		await fireEvent.click(author.getByText('Cancel'));
		const question = author.queryByRole('alertdialog');
		if (question) await fireEvent.click(within(question).getByText('Undo changes'));
		await author.findByText('Edit');
		expect((await saved(note)).data.body).toBe(kept);
		expect(question).toBeNull();
	});

it('Escape in a second note field does not discard the first editor’s failed text', async () => {
	const { view } = await withNote();
	offline();
	await type(view.getByPlaceholderText('Write the note…'), 'Only copy');
	await view.findByText('Retry');
	const other = open();
	await fireEvent.click(other.container.querySelector('.note-summary')!);
	await fireEvent.keyDown(other.getByPlaceholderText('Write the note…'), { key: 'Escape' });
	expect(view.getByPlaceholderText('Write the note…')).toHaveValue('Only copy');
	expect(view.getByText('Retry')).toBeVisible();
	expect(requireSavedEntryDrafts).toThrow(/Letter/);
});

it.each(['biography', 'attached note'])('asks before undoing %s with a lost reply while recovery is still reading', async kind => {
	const { view, note } = await withNote();
	const key = kind === 'biography' ? id : note;
	const input = view.container.querySelector<HTMLElement>(kind === 'biography' ? '.entity-detail-body textarea' : '.note-body textarea')!;
	const read = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>();
	const real = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') { read.resolve(); await hold.promise; }
		return real(url, init);
	});
	patch.mockImplementationOnce(async (target, body) => { await PATCH(event(body, target)); throw new TypeError('Lost reply'); });
	try {
		await type(input, 'New prose');
		await read.promise;
		await view.findByText('Retry');
		expect((await saved(key)).data.body).toBe('New prose');
		await fireEvent.click(view.getByText('Cancel'));
		const question = view.getByRole('alertdialog');
		expect(within(question).getByText('Keep editing')).toHaveFocus();
		await fireEvent.click(within(question).getByText('Keep editing'));
	} finally { hold.resolve(); await flushPendingWrites().catch(() => {}); await reload(); }
	expect((await saved(key)).data.body).toBe('New prose');
	await undo(view);
	expect((await saved(key)).data.body).toBe(key === note ? 'Ink' : undefined);
});

it('an already open editor asks before discarding a released biography', async () => {
	const next = open(), first = open();
	offline();
	await type(first.container.querySelector('.entity-detail-body textarea')!, 'Only copy');
	await first.findByText('Retry');
	first.unmount();
	await fireEvent.click(next.getByText('Cancel'));
	const question = next.getByRole('alertdialog');
	await fireEvent.click(within(question).getByText('Keep editing'));
	expect(next.getByDisplayValue('Only copy')).toBeVisible();
	expect(next.getByText('Retry')).toBeVisible();
	expect(requireSavedEntryDrafts).toThrow(/Cass/);
});

it('Cancel skips a note deleted in Notes even when its last saved body was empty', async () => {
	const { view, note } = await withNote();
	await type(view.getByPlaceholderText('Write the note…'), '');
	expect((await saved(note)).data.body).toBe('');
	await type(view.getByPlaceholderText('Affiliation'), 'Away');
	await deleteNote(event(undefined, note));
	// Another tab: the undo read is the first time the host sees the deletion.
	patch.mockClear();
	await undo(view);
	expect(patch.mock.calls.map(([key]) => key)).toEqual([id]);
	expect((await saved()).data.affiliation).toBe('Guild');
	await flushPendingWrites();
});

it.each(['Done', 'Cancel', 'Cancel before refresh'])('%s leaves a deleted note’s failed text available to copy in Wiki', async action => {
	const { view, note } = await withNote();
	offline();
	await type(view.getByPlaceholderText('Write the note…'), 'Only copy');
	await view.findByText('Retry');
	await deleteNote(event(undefined, note));
	if (action !== 'Cancel before refresh') {
		await entities.applyNoteMutation({ deletedId: note });
		await reload();
	}
	await type(view.getByPlaceholderText('Affiliation'), 'Away');
	if (action === 'Cancel before refresh') await undo(view);
	else { await fireEvent.click(view.getByText(action)); await view.findByText('Edit'); }
	expect((await saved()).data.affiliation).toBe(action === 'Done' ? 'Away' : 'Guild');
	const recovery = render(Wiki, { windowId: 'wiki', entityId: id }).getByRole('region', { name: 'Unsaved Wiki drafts' });
	expect(within(recovery).getByDisplayValue('Only copy')).toHaveAttribute('readonly');
	expect(requireSavedEntryDrafts).toThrow(/Letter/);
	await fireEvent.click(within(recovery).getByText('Discard draft'));
	expect(requireSavedEntryDrafts).not.toThrow();
});

it('one Done leaves Edit when the note save first discovers a deletion, keeping the copy in Wiki', async () => {
	const { view, note } = await withNote();
	const input = view.getByPlaceholderText('Write the note…');
	input.focus();
	await fireEvent.input(input, { target: { value: 'Only copy' } });
	await deleteNote(event(undefined, note));
	// Convert the real handler’s thrown HTTP error to a response as Kit would.
	patch.mockImplementationOnce(async (key, body) => {
		try { return await PATCH(event(body, key)); }
		catch (error) { return new Response(null, { status: (error as { status: number }).status }); }
	});
	await fireEvent.click(view.getByText('Done'));
	await flushPendingWrites().catch(() => {});
	expect((await patch.mock.results[0].value).status).toBe(404);
	await view.findByText('Edit');
	const wiki = render(Wiki, { windowId: 'wiki', entityId: id });
	const recovery = wiki.getByRole('region', { name: 'Unsaved Wiki drafts' });
	expect(within(recovery).getByDisplayValue('Only copy')).toHaveAttribute('readonly');
	expect(requireSavedEntryDrafts).toThrow(/Letter/);
});

it('uses Untitled note for a blank entry in the question and the draft warning', async () => {
	const note = await add('Note', 'Letter');
	await renameNote(event({ name: '' }, note));
	await reload();
	const view = open(note);
	offline();
	await type(view.container.querySelector('.entity-detail-body textarea')!, 'My draft');
	await fireEvent.click(view.getByText('Cancel'));
	expect(view.getByRole('alertdialog')).toHaveAccessibleName('Undo changes to Untitled note?');
	expect(requireSavedEntryDrafts).toThrow(/Untitled note/);
});

const unknownUndo = (name: string) => `We couldn't confirm whether your changes were undone. Press Cancel to try again, or Done to save what's shown. Check ${name} before leaving.`;

it('names a blank attached note on failure, collapsed, open and in the undo notice', async () => {
	const { view, note } = await withNote();
	await renameNote(event({ name: '' }, note));
	await reload();
	offline();
	await type(view.getByPlaceholderText('Write the note…'), 'Only copy');
	expect(view.getByRole('alert')).toHaveTextContent("Untitled note: Couldn't confirm the body was saved.");
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	expect(view.getByText("Untitled note: Couldn't confirm the body was saved. Open the note to retry.")).toBeVisible();
	await fireEvent.click(view.getByText('Done'));
	await waitFor(() => expect(view.container.querySelector('details.note')).toHaveAttribute('open'));
	disconnected = true;
	await fireEvent.click(view.getByText('Cancel'));
	await fireEvent.click(view.getByText('Undo changes'));
	await view.findByText(unknownUndo("Untitled note"));
});

it('a failed undo read does not count as deletion', async () => {
	const { view, note } = await withNote();
	await type(view.getByPlaceholderText('Write the note…'), '');
	disconnected = true;
	await fireEvent.click(view.getByText('Cancel'));
	await fireEvent.click(within(view.getByRole('alertdialog')).getByText('Undo changes'));
	await view.findByText(unknownUndo("Letter"));
	expect(view.getByText('Done')).toBeVisible();
	disconnected = false;
	await undo(view);
	expect((await saved(note)).data.body).toBe('Ink');
});

it.each([false, true])('restores an originally blank note title (changed body: %s)', async prose => {
	const { view, note } = await withNote();
	await renameNote(event({ name: '' }, note));
	await reload();
	await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	await type(view.container.querySelector('.note-title input')!, 'Named');
	if (prose) await type(view.getByPlaceholderText('Write the note…'), 'New ink');
	expect(await saved(note)).toMatchObject({ name: 'Named', data: { body: prose ? 'New ink' : 'Ink' } });
	if (prose) await undo(view);
	else { await fireEvent.click(view.getByText('Cancel')); await view.findByText('Edit'); }
	expect(await saved(note)).toMatchObject({ name: '', data: { body: 'Ink' } });
});

it('the blank title exception follows the Notes folder check at write time', async () => {
	const note = await add('Note', 'Letter', { data: { isFolder: 'false' } });
	await renameNote(event({ name: '' }, note));
	await reload();
	const view = open(note);
	await type(view.container.querySelector('.entity-detail-title input')!, 'Named');
	expect((await saved(note)).name).toBe('Named');
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect((await saved(note)).name).toBe('');
});

it('empty names remain invalid for unchecked saves, folders and non-notes', async () => {
	const note = await add('Note', 'Letter');
	const folder = await add('Note', 'Folder', { data: { isFolder: true } });
	await expect(PATCH(event({ name: '' }, note))).rejects.toMatchObject({ status: 400 });
	await expect(PATCH(event({ name: '', expected: { name: 'Folder' } }, folder))).rejects.toMatchObject({ status: 400 });
	await expect(PATCH(event({ name: '', expected: { name: 'Cass' } }))).rejects.toMatchObject({ status: 400 });
});

it.each(['row', 'arrow', 'title', 'close row', 'close title'])('the disclosure follows the last click through a title save: %s', async via => {
	const { view, note } = await withNote();
	const row = view.container.querySelector<HTMLDetailsElement>('details.note')!;
	const arrow = row.querySelector('.caret')!;
	const body = row.querySelector('textarea')!;
	const open = !via.startsWith('close');
	if (open) await fireEvent.click(arrow); // withNote starts expanded
	const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, change) => {
		const result = await PATCH(event(change, key));
		sent.resolve();
		await reply.promise;
		return result;
	});
	await fireEvent.click(row.querySelector('.edit-btn')!);
	const title = row.querySelector('input')!;
	await fireEvent.input(title, { target: { value: 'Crossing' } });
	await fireEvent.blur(title);
	await sent.promise;
	try {
		const target = via.endsWith('title') ? '.inline-edit-text' : '.note-title';
		await fireEvent.click(via === 'arrow' ? arrow : row.querySelector(target)!);
		expect.soft([row.open, arrow.textContent]).toEqual(open ? [true, '▼'] : [false, '▶']);
		if (open) {
			body.focus();
			await fireEvent.input(body, { target: { value: 'A raven.' } });
			body.setSelectionRange(7, 7);
		}
	} finally {
		reply.resolve();
		await flushPendingWrites();
	}
	expect([row.open, arrow.textContent]).toEqual(open ? [true, '▼'] : [false, '▶']);
	if (open) {
		expect(body).toHaveFocus();
		expect(body.selectionStart).toBe(7);
		await type(body, 'A raven crossed the bay.');
	}
	expect(await saved(note)).toMatchObject({ name: 'Crossing', data: { body: open ? 'A raven crossed the bay.' : 'Ink' } });
});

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
	await waitFor(() => expect(view.container.querySelector('details.note')).toHaveAttribute('open'));
	expect(view.getByText('Done')).toBeVisible();
	expect(view.getByText(reason === 'offline' ? /Letter.*couldn't confirm the body was saved/i : /Letter.*changed elsewhere/i)).toBeVisible();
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

it.each(['plain', 'label', 'dates', 'reveal', 'different kind'])(
	'Kept compares a removed and re-added link with Edit: %s', async kind => {
		const lin = await add('Character', 'Lin');
		const act = kind === 'dates' ? await add('Act', 'Ebb', { position: 0 }) : undefined;
		const extra = kind === 'label' ? { label: 'Tide patrol' } : act
			? { startActId: act, endActId: act } : kind === 'reveal' ? { revealedAtPosition: 0 } : {};
		await link(event({ type: 'allied_with', fromId: id, toId: lin, ...extra }));
		await reload();
		const view = open();
		const remove = () => view.queryByRole('button', { name: /Remove Lin/ });
		await fireEvent.click(remove()!);
		await waitFor(() => expect(remove()).toBeNull());
		await fireEvent.click(view.getByTitle(kind === 'different kind' ? 'Add Rivals' : 'Add Allies'));
		await fireEvent.click(view.container.querySelector('.picker-item')!);
		await waitFor(() => expect(remove()).toBeVisible());
		await fireEvent.click(view.getByText('Cancel'));
		await view.findByText('Edit');
		expect(await (await edges(event())).json()).toMatchObject([{
			fromId: id, toId: lin, type: kind === 'different kind' ? 'rivals' : 'allied_with', label: null, startActId: null, revealedAtPosition: null
		}]);
		if (kind === 'plain') expect(view.queryByText(/Kept:/)).toBeNull();
		else expect(view.getByText(/Kept:/)).toHaveTextContent(/removed link to Lin.*the link to Lin/);
	});

it.each([
	['Allies', 'allied_with', 'Character', false],
	['Rivals', 'rivals', 'Character', false],
	['Others', 'other', 'Character', false],
	['Locations', 'located_at', 'Location', true],
	['Key Events', 'takes_place_at', 'Event', true]
] as const)('Kept counts a reversal only for directed links: %s', async (group, type, target, directed) => {
	const other = await add(target, 'Dawnreeve');
	await link(event({ type, fromId: other, toId: id }));
	await reload();
	const view = open();
	const chip = () => view.queryByRole('button', { name: 'Remove Dawnreeve' });
	await fireEvent.click(chip()!);
	await waitFor(() => expect(chip()).toBeNull());
	await fireEvent.click(view.getByTitle(`Add ${group}`));
	await fireEvent.click(view.container.querySelector('.picker-item')!);
	await waitFor(() => expect(chip()).toBeVisible());
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await (await edges(event())).json()).toMatchObject([{ type, fromId: id, toId: other }]);
	if (directed) expect(view.getByText(/Kept:/)).toHaveTextContent(`removed link to Dawnreeve (${group}), the link to Dawnreeve (${group})`);
	else expect(view.queryByText(/Kept:/)).toBeNull();
});

it.each([false, true])('Kept counts both copies of a mutual link removed in one edit; restore one: %s', async restore => {
	const lin = await add('Character', 'Lin');
	await link(event({ type: 'allied_with', fromId: lin, toId: id }));
	await link(event({ type: 'allied_with', fromId: id, toId: lin }));
	await reload();
	const view = open();
	const chips = () => view.queryAllByRole('button', { name: /Remove Lin/ });
	expect(chips()).toHaveLength(2);
	for (const remaining of [1, 0]) {
		await fireEvent.click(chips()[0]);
		await flushPendingWrites();
		await waitFor(() => expect(chips()).toHaveLength(remaining));
	}
	if (restore) {
		await fireEvent.click(view.getByTitle('Add Allies'));
		await fireEvent.click(view.container.querySelector('.picker-item')!);
		await waitFor(() => expect(chips()).toHaveLength(1));
	}
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await (await edges(event())).json()).toHaveLength(restore ? 1 : 0);
	expect(view.getByText(/Kept:/).textContent).toBe(restore ? 'Kept: removed link to Lin (Allies).' : 'Kept: removed 2 links to Lin (Allies).');
});

it('Kept omits a new note removed again, but counts a replacement as a different note', async () => {
	const { view, note } = await withNote();
	await fireEvent.click(view.getByLabelText('Remove note'));
	await view.findByText('No notes yet.');
	await fireEvent.click(view.getByText('+ Add note'));
	await view.findByPlaceholderText('Write the note…');
	await fireEvent.click(await view.findByText('+ Add note'));
	await view.findByText('+ Add note');
	await waitFor(() => expect(view.getAllByLabelText('Remove note')).toHaveLength(2));
	await fireEvent.click(view.getAllByLabelText('Remove note')[1]);
	await waitFor(() => expect(view.getAllByLabelText('Remove note')).toHaveLength(1));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	await waitFor(() => expect(view.getByText(/Kept:/)).toHaveTextContent('Kept: 1 removed note, 1 added note.'));
	const links = await (await edges(event())).json();
	expect(links).toHaveLength(1);
	expect(links[0].fromId).not.toBe(note);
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

it.each(['Valley', 'Ridge'])('Kept compares Part of with the parent at Edit: %s', async name => {
	id = await add('Location', 'Mill');
	const valley = await add('Location', 'Valley');
	const next = name === 'Valley' ? valley : await add('Location', 'Ridge');
	await link(event({ fromId: id, toId: valley, type: 'part_of' }));
	await reload();
	const view = open();
	const parent = view.getByLabelText('Select parent location');
	await fireEvent.change(parent, { target: { value: '' } });
	await waitFor(async () => expect(await (await edges(event())).json()).toHaveLength(0));
	await fireEvent.change(parent, { target: { value: next } });
	await waitFor(async () => expect(await (await edges(event())).json()).toMatchObject([{ toId: next }]));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.queryByText(/Kept:/)?.textContent).toBe(next === valley ? undefined : 'Kept: Part of.');
});

it.each(['palette', 'color', 'picture', 'style', 'timeline label', 'mixed'])('Kept omits %s changes set back before Cancel', async kind => {
	const view = open();
	const click = async (button: HTMLElement) => { await fireEvent.click(button); await flushPendingWrites(); };
	if (kind === 'mixed') await click(view.getByTestId('char-color-#2dd4bf'));
	if (kind === 'palette' || kind === 'mixed') {
		const toggle = view.getByTestId('is-asset-toggle');
		await click(toggle);
		expect((await saved()).data.is_asset).toBe(false);
		await click(toggle);
	} else if (kind === 'color') {
		await click(view.getByTestId('char-color-#2dd4bf'));
		expect((await saved()).data.color).toBe('#2dd4bf');
		await click(view.getByTestId('char-color-reset'));
	} else if (kind === 'picture') {
		await click(view.getByText('Pick icon'));
		await click(view.container.querySelector('.icon-tile')!);
		expect((await saved()).data.icon).toBeTruthy();
		await click(view.getByText('Change icon'));
		await click(view.getByText('Clear icon'));
	} else if (kind === 'style') {
		await click(view.container.querySelector('.entity-detail-style .swatch')!);
		expect((await saved()).data.style.color).toBeTruthy();
		await click(view.getByTitle('Reset to inherited'));
	} else {
		await click(view.getByTestId('char-tl-name-only'));
		expect((await saved()).data.timelineLabel.mode).toBe('name-only');
		await click(view.getByTestId('char-tl-name-and-note'));
	}
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	const { timelineLabel, ...data } = (await saved()).data;
	expect(timelineLabel?.mode ?? 'name-and-note').toBe('name-and-note');
	expect(data).toEqual({ affiliation: 'Guild', motivation: 'Home', ...(kind === 'mixed' && { color: '#2dd4bf' }) });
	expect(view.queryByText(/Kept:/)?.textContent).toBe(kind === 'mixed' ? 'Kept: appearance.' : undefined);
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

it('Done waits for a refused note title and opens the right note for Retry', async () => {
	const { view, note } = await withNote();
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	const input = view.container.querySelector<HTMLInputElement>('.note-title input')!;
	await fireEvent.input(input, { target: { value: 'Sealed' } });
	offline();
	await fireEvent.click(view.getByText('Done'));
	await flushPendingWrites().catch(() => {});
	expect(await view.findByText(/Letter.*couldn't confirm the title was saved/i)).toBeVisible();
	expect(view.getByText('Done')).toBeVisible();
	expect(view.container.querySelector('details.note')).toHaveAttribute('open');
	expect(await saved(note)).toMatchObject({ name: 'Letter' });
	await fireEvent.click(view.getByText('Retry'));
	await flushPendingWrites();
	expect(await saved(note)).toMatchObject({ name: 'Sealed' });
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
});

it.each([408, 503])('Cancel names the note whose undo is uncertain (%s) and does not replay a restored biography on Done', async status => {
	const { view, note } = await withNote();
	await type(view.container.querySelector('.entity-detail-body textarea')!, 'New life');
	await type(view.getByPlaceholderText('Write the note…'), 'New ink');
	patch.mockImplementation(async (key, body) => key === note ? new Response('', { status }) : PATCH(event(body, key)));
	await fireEvent.click(view.getByText('Cancel'));
	await fireEvent.click(within(view.getByRole('alertdialog')).getByText('Undo changes'));
	await flushPendingWrites().catch(() => {});
	expect(view.getByRole('alert')).toHaveTextContent(unknownUndo('Letter'));
	expect((await saved()).data).not.toHaveProperty('body');
	patch.mockReset();
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites();
	expect((await saved()).data).not.toHaveProperty('body');
	expect((await saved(note)).data.body).toBe('New ink');
});

const replayFields = {
	biography: ['.entity-detail-body textarea', 'body', ''],
	note: ['.note-body textarea', 'body', 'Ink'],
	title: ['.entity-detail-title input', 'name', 'Cass'],
	motivation: ['[placeholder="What drives this character?"]', 'motivation', 'Home']
} as const;

for (const kind of ['biography', 'note', 'title', 'motivation'] as const) {
	it.each(['other tab first', 'rescue after 422'])(`Cancel preserves another writer’s ${kind}: %s`, async timing => {
		const { view, note } = await withNote();
		const [selector, field, prior] = replayFields[kind];
		const target = kind === 'note' ? note : id;
		const read = async () => { const row = await saved(target); return field === 'name' ? row.name : row.data[field] ?? ''; };
		const correct = async () => {
			if (kind === 'note' && timing === 'rescue after 422') {
				patch.mockImplementationOnce(async (key, body) => renameNote(event(body, key)));
				await notesStore.updateEntry(note, { body: 'Rose', expectedBody: prior });
			} else {
				const body = field === 'name' ? { name: 'Rose' } : { data: { [field]: 'Rose' }, fields: [field] };
				expect((await PATCH(event(body, target))).status).toBe(200);
			}
			expect(await read()).toBe('Rose');
		};
		if (timing === 'other tab first') await correct();
		else patch.mockResolvedValueOnce(new Response(null, { status: 422 }));
		const input = view.container.querySelector<HTMLElement>(selector)!;
		expect(input).toHaveValue(prior);
		await type(input, 'Rose');
		expect(patch).toHaveBeenCalledTimes(1);
		if (timing === 'rescue after 422') {
			expect(view.getByRole('alert')).toHaveTextContent(/not saved|couldn't save/i);
			expect(await read()).toBe(prior);
			await entities.load();
			await correct();
		}
		await fireEvent.click(view.getByText('Cancel'));
		if (view.queryByRole('alertdialog')) await fireEvent.click(view.getByText('Undo changes'));
		await view.findByText('Edit');
		await flushPendingWrites();
		expect(await read()).toBe('Rose');
	});
}

it('keeps the draft after a committed rename with an incomplete reply', async () => {
	const view = open();
	patch.mockImplementationOnce(async (key, body) => {
		await PATCH(event(body, key));
		return Response.json({ id: key });
	});
	await type(view.container.querySelector('.entity-detail-title input')!, 'Rose');
	expect(await saved()).toMatchObject({ name: 'Rose' });
	expect(requireSavedEntryDrafts).toThrow();
	await reload();
	await fireEvent.click(view.getByText('Retry'));
	await flushPendingWrites();
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await saved()).toMatchObject({ name: 'Cass' });
});

it.each(['title', 'note', 'note title', 'biography', 'motivation'] as const)('flags an unconfirmed save of %s through local discard', async kind => {
	const { view, note } = await withNote();
	const [selector, field] = kind === 'note title' ? ['.note-title input', 'name'] : replayFields[kind];
	if (kind === 'note title') await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	const target = kind.startsWith('note') ? note : id;
	patch.mockImplementationOnce(async (key, body) => {
		const result = await PATCH(event(body, key));
		if (!result.ok) return result;
		if (kind === 'title') return new Response('{');
		if (kind === 'motivation') return new Response(null, { status: 504 });
		throw new TypeError('Lost save reply');
	});
	await type(view.container.querySelector<HTMLElement>(selector)!, 'Rose');
	const uncertain = /couldn't confirm|could not be confirmed/i;
	expect.soft(view.getByRole('alert')).toHaveTextContent(uncertain);
	const account = render(Account, { user });
	expect.soft(account.container).toHaveTextContent(uncertain);
	expect.soft(account.container).not.toHaveTextContent(/not saved|failed to save|is unsaved/i);
	await expect(flushPendingWrites()).rejects.toThrow(uncertain);
	await expect(flushPendingWrites()).rejects.toMatchObject({ unconfirmed: true });
	expect.soft(() => requireSavedEntryDrafts()).toThrow(uncertain);
	expect(requireSavedEntryDrafts).toThrow(expect.objectContaining({ unconfirmed: true }));
	const recovery = render(Wiki, { windowId: 'wiki', entityId: id }).getByRole('region', { name: 'Unsaved Wiki drafts' });
	expect.soft(recovery).toHaveTextContent(uncertain);
	expect(recovery).toHaveTextContent('only your local copy');
	await fireEvent.click(within(recovery).getByText('Discard draft'));
	await reload();
	expect(requireSavedEntryDrafts).not.toThrow();
	const row = await saved(target);
	expect(field === 'name' ? row.name : row.data[field]).toBe('Rose');
});

it('Account and leaving describe a lost undo reply as unconfirmed', async () => {
	await lostUndo();
	const account = render(Account, { user });
	expect.soft(account.container).toHaveTextContent('Changes to review:');
	expect.soft(account.container).not.toHaveTextContent(/failed to save/i);
	await expect(flushPendingWrites()).rejects.toThrow(/could not be confirmed/i);
	await expect(flushPendingWrites()).rejects.toMatchObject({ unconfirmed: true });
});

async function lostUndo(kind: keyof typeof replayFields = 'biography') {
	const { view, note } = await withNote();
	const [selector, field, prior] = replayFields[kind];
	const target = kind === 'note' ? note : id;
	const input = view.container.querySelector<HTMLElement>(selector)!;
	await type(input, 'Full chapter');
	patch.mockImplementationOnce(async (key, body) => { await PATCH(event(body, key)); throw new TypeError('Lost undo reply'); });
	await fireEvent.click(view.getByText('Cancel'));
	if (field !== 'name') await confirmUndo();
	await view.findByText(/couldn't confirm whether your changes were undone/);
	await flushPendingWrites().catch(() => {});
	const read = (row: ReturnType<typeof entities.confirmed>) => field === 'name' ? row?.name : row?.data[field] ?? '';
	await vi.waitFor(() => expect(read(entities.confirmed(target))).toBe(prior));
	expect(read(await saved(target))).toBe(prior);
	expect(input).toHaveValue('Full chapter');
	patch.mockClear();
	return { view, input, prior, stored: async () => read(await saved(target)) };
}

for (const kind of ['biography', 'note', 'title', 'motivation'] as const) {
	it.each(['Done', 'close', 'switch'])(`restoring ${kind} to the original still sends the checked draft on %s`, async action => {
		const other = await add('Character', 'Lin');
		const { view, input, prior, stored } = await lostUndo(kind);
		input.focus();
		await fireEvent.input(input, { target: { value: '' } });
		if (prior) await fireEvent.input(input, { target: { value: prior } });
		input.blur();
		await flushPendingWrites().catch(() => {});
		if (action === 'Done') {
			await fireEvent.click(view.getByText('Done'));
			await view.findByText('Edit');
		} else if (action === 'switch') await view.rerender({ entityId: other });
		else view.unmount();
		await flushPendingWrites().catch(() => {});
		expect(await stored()).toBe(prior);
		expect(patch).toHaveBeenCalledOnce();
		const pair = ['Full chapter', prior];
		expect(patch.mock.calls[0][1]).toMatchObject({ expected: kind === 'title' ? { name: pair } : { data: { [replayFields[kind][1]]: pair } } });
		expect(requireSavedEntryDrafts).not.toThrow();
	});
}

it('Done submits untouched text after a lost undo reply', async () => {
	const { view, stored } = await lostUndo();
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites();
	expect(await stored()).toBe('Full chapter');
});

it('a newer read cannot answer an undo: Done compares the visible text with Outside', async () => {
	const { view, input, stored } = await lostUndo();
	await PATCH(event({ data: { body: 'Outside' }, fields: ['body'] }));
	await reload();
	expect(input).toHaveValue('Full chapter');
	await fireEvent.click(view.getByText('Done'));
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(await stored()).toBe('Outside');
	expect(requireSavedEntryDrafts).toThrow();
	const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
	const comparison = wiki.getByRole('region', { name: 'Compare Wiki drafts' });
	expect(within(comparison).getByText('Use saved text')).toBeVisible();
});

it.each(['Save my draft', 'Use saved text', 'typing elsewhere'])(
	'Done leaves the decision in another editor alone: %s', async action => {
		const { view, input, stored } = await lostUndo();
		if (action === 'typing elsewhere') {
			const other = open().container.querySelector<HTMLElement>('.entity-detail-body textarea')!;
			await fireEvent.input(other, { target: { value: 'Second' } });
			expect(input).toHaveValue('Second');
			expect(view.getByRole('alert')).toHaveTextContent(/couldn't confirm whether/);
			await type(other, '');
		} else {
			await PATCH(event({ data: { body: 'Outside' }, fields: ['body'] }));
			await type(input, 'Second');
			await view.findByText('Save my draft');
			const { container } = render(Wiki, { windowId: 'wiki', entityId: id });
			const region = within(container).getByRole('region', { name: 'Compare Wiki drafts' });
			await fireEvent.click(within(region).getByText(action));
			await flushPendingWrites().catch(() => {});
		}
		const expected = action === 'typing elsewhere' ? '' : action === 'Save my draft' ? 'Second' : 'Outside';
		expect(await stored()).toBe(expected);
		expect(requireSavedEntryDrafts).not.toThrow();
		patch.mockClear();
		await fireEvent.click(view.getByText('Done'));
		await view.findByText('Edit');
		await flushPendingWrites().catch(() => {});
		expect(await stored()).toBe(expected);
		expect(patch).not.toHaveBeenCalled();
		expect(requireSavedEntryDrafts).not.toThrow();
	});

it('keeps typing begun during the undo after its reply is lost', async () => {
	const view = open();
	const field = view.getByLabelText('Motivation');
	await type(field, 'First');
	patch.mockImplementationOnce(async (key, body) => {
		await PATCH(event(body, key));
		await fireEvent.input(field, { target: { value: 'Lat' } });
		throw new TypeError('Lost undo reply');
	});
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText(/couldn't confirm whether your changes were undone/);
	await vi.waitFor(() => expect(entities.confirmed(id)?.data.motivation).toBe('Home'));
	expect(field).toHaveValue('Lat');
	await type(field, 'Later');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites().catch(() => {});
	expect((await saved()).data.motivation).toBe('Later');
	expect(requireSavedEntryDrafts).not.toThrow();
});

// The undo PATCH has finished. Hold only the snapshot it triggered, including its stale payload.
async function duringRecovery(kind: keyof typeof replayFields, answer: 'First' | 'prior' | 'Outside' | 'offline',
	check: (s: { view: ReturnType<typeof open>; input: HTMLElement; prior: string; read: () => Promise<void>;
		typeIn: (value: string) => Promise<void>; stored: () => Promise<unknown> }) => Promise<void>) {
	const { view, note } = await withNote();
	const [selector, field, prior] = replayFields[kind];
	const target = kind === 'note' ? note : id;
	const input = view.container.querySelector<HTMLElement>(selector)!;
	const stored = async () => {
		const row = await saved(target);
		return field === 'name' ? row.name : row.data[field] ?? '';
	};
	await type(input, 'First');
	const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
	const online = fetch;
	patch.mockImplementationOnce(async (key, body) => {
		if (answer !== 'First') await PATCH(event(body, key));
		if (answer === 'Outside') await PATCH(event({ fields: [field], data: { [field]: 'Outside' } }, key));
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (url !== '/api/entities') return online(url, init);
			vi.stubGlobal('fetch', online);
			const snapshot = await list(event());
			started.resolve();
			await gate.promise;
			if (answer === 'offline') throw new TypeError('Read failed');
			return snapshot;
		});
		throw new TypeError('Undo reply lost');
	});
	try {
		await fireEvent.click(view.getByText('Cancel'));
		if (field !== 'name') await confirmUndo();
		await view.findByRole('alert');
		await started.promise;
		const recovery = entities.load().catch(() => {});
		const read = () => { gate.resolve(); return recovery; };
		const typeIn = async (value: string) => { input.focus(); await fireEvent.input(input, { target: { value } }); };
		expect(input).toHaveValue('First');
		patch.mockClear();
		await check({ view, input, prior, read, typeIn, stored });
	} finally {
		gate.resolve();
		await flushPendingWrites().catch(() => {});
		await entities.load().catch(() => {});
	}
}

it.each(['biography', 'note', 'title', 'motivation'] as const)('open undo: Done sends %s typed back to First before the read', async kind => {
	await duringRecovery(kind, 'prior', async ({ view, input, typeIn, stored, read }) => {
		await typeIn('First!');
		await typeIn('First');
		expect(input).toHaveValue('First');
		await fireEvent.click(view.getByText('Done'));
		await flushPendingWrites();
		expect(await stored()).toBe('First');
		expect(patch).toHaveBeenCalledOnce();
		await read();
		await view.findByText('Edit');
		expect(requireSavedEntryDrafts).not.toThrow();
	});
});

it.each(['biography', 'note', 'title', 'motivation'] as const)('Done saves %s changed again while the first write is pending', async kind => {
	await duringRecovery(kind, 'prior', async ({ view, input, typeIn, read, stored, prior }) => {
		const reply = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
		patch.mockImplementationOnce(async (key, body) => {
			const response = await PATCH(event(body, key));
			sent.resolve();
			await reply.promise;
			return response;
		});
		try {
			await typeIn('First!');
			await typeIn('First');
			input.blur();
			await sent.promise;
			await typeIn(prior);
			await read();
			expect(input).toHaveValue(prior);
			await fireEvent.click(view.getByText('Done'));
		} finally { reply.resolve(); }
		await flushPendingWrites();
		expect(await stored()).toBe(prior);
		expect(requireSavedEntryDrafts).not.toThrow();
	});
});

for (const answer of ['First', 'prior', 'offline'] as const) {
	it.each(['blur', 'Done', 'close', 'Cancel', 'back to prior', 'read then blur'])(`open undo: %s with ${answer}`, async action => {
		await duringRecovery('motivation', answer, async ({ view, input, typeIn, prior, stored, read }) => {
			await typeIn('La');
			if (action === 'read then blur' || answer === 'offline') await read();
			const value = action === 'back to prior' ? prior : 'Later';
			await typeIn(value);
			expect(input).toHaveValue(value);
			if (action === 'close') view.unmount();
			else if (action === 'Cancel') {
				await fireEvent.click(view.getByText('Cancel'));
				await confirmUndo();
			}
			else if (action.includes('blur')) input.blur();
			else await fireEvent.click(view.getByText('Done'));
			if (action === 'Cancel') await read();
			await flushPendingWrites().catch(() => {});
			expect(await stored()).toBe(action === 'Cancel' ? prior : value);
			if (action === 'back to prior') expect(patch).toHaveBeenCalledOnce();
			if (action === 'close') await expect(flushPendingWrites()).rejects.toThrow(/Account/);
			else if (action.includes('blur')) {
				expect(input).toHaveValue('Later');
				await fireEvent.click(view.getByText('Done'));
			}
			await read();
			if (action !== 'close') { await view.findByText('Edit'); await flushPendingWrites(); }
			expect(entities.confirmed(id)?.data.motivation).toBe(action === 'Cancel' ? prior : value);
			expect(requireSavedEntryDrafts).not.toThrow();
		});
	});
}

it.each(['First', 'prior'] as const)('a read of %s never drops equal typing after an unanswered undo', async answer => {
	await duringRecovery('motivation', answer, async ({ view, typeIn, prior, stored, read }) => {
		await read();
		const value = answer === 'First' ? 'First' : prior;
		await typeIn('Later');
		await typeIn(value);
		await fireEvent.click(view.getByText('Done'));
		await view.findByText('Edit');
		await flushPendingWrites();
		expect(patch).toHaveBeenCalledOnce();
		expect(await stored()).toBe(value);
	});
});

it.each(['Save my draft', 'Use saved text'] as const)('open undo: only Outside asks, and Wiki decides: %s', async choice => {
	await duringRecovery('motivation', 'Outside', async ({ view, typeIn, stored, read }) => {
		await typeIn('La');
		if (choice === 'Use saved text') await read();
		await typeIn('Later');
		await fireEvent.blur(view.getByLabelText('Motivation'));
		await flushPendingWrites().catch(() => {});
		expect(await stored()).toBe('Outside');
		expect(requireSavedEntryDrafts).toThrow(/Motivation/i);
		await read();
		const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
		const region = within(wiki.getByRole('region', { name: 'Compare Wiki drafts' }));
		await fireEvent.click(region.getByText(choice));
		await flushPendingWrites().catch(() => {});
		await fireEvent.click(view.getByText('Done'));
		await view.findByText('Edit');
		await flushPendingWrites().finally(requireSavedEntryDrafts);
		expect(await stored()).toBe(choice === 'Save my draft' ? 'Later' : 'Outside');
	});
});

it('even after a read, the exact undo target is still an allowed start', async () => {
	await duringRecovery('motivation', 'First', async ({ view, typeIn, prior, stored, read }) => {
		await typeIn('La');
		await read();
		await PATCH(event({ fields: ['motivation'], data: { motivation: prior } }));
		await reload();
		await typeIn('Later');
		await fireEvent.blur(view.getByLabelText('Motivation'));
		await flushPendingWrites().catch(() => {});
		expect(await stored()).toBe('Later');
		expect(requireSavedEntryDrafts).not.toThrow();
	});
});

it('a third text just before the single checked write wins', async () => {
	await duringRecovery('motivation', 'prior', async ({ view, typeIn, stored, read }) => {
		await typeIn('Later');
		patch.mockImplementationOnce(async (key, body) => {
			await PATCH(event({ fields: ['motivation'], data: { motivation: 'Outside' } }, key));
			return PATCH(event(body, key));
		});
		await fireEvent.blur(view.getByLabelText('Motivation'));
		await flushPendingWrites().catch(() => {});
		await read();
		expect(patch).toHaveBeenCalledOnce();
		expect(await stored()).toBe('Outside');
		expect(entities.confirmed(id)?.data.motivation).toBe('Outside');
		expect(view.getByText('Use saved text')).toBeVisible();
		expect(view.getByLabelText('Motivation')).toHaveValue('Later');
	});
});

it('a refused undo does not authorise overwriting the original if it reappears', async () => {
	const view = open();
	const field = view.getByLabelText('Motivation');
	await type(field, 'First');
	patch.mockResolvedValueOnce(new Response('Refused', { status: 400 }));
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(view.getByRole('alert')).not.toHaveTextContent(/confirm whether/i);
	await PATCH(event({ fields: ['motivation'], data: { motivation: 'Home' } }));
	await type(field, 'Later');
	await view.findByText('Use saved text');
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: 'First' } } });
	expect((await saved()).data.motivation).toBe('Home');
});

it('checks both possible starting texts per field in the same UPDATE, never a third', async () => {
	const change = { name: 'Done', data: { body: 'Later', affiliation: 'Town', motivation: 'Work' },
		expected: { name: ['First', 'Cass'], data: { body: ['Ink', ''], affiliation: 'Guild', motivation: ['Home', 'Away'] } } };
	for (const bad of [[], ['Cass'], ['Cass', 'Lin', 'Ash'], ['Cass', null], ['Cass', 1], ['Cass', ['Lin']], ['Cass', 'a\0b']]) {
		await expect(PATCH(event({ name: 'Done', expected: { name: bad } }))).rejects.toMatchObject({ status: 400 });
		await expect(PATCH(event({ data: {}, expected: { data: { body: bad } } }))).rejects.toMatchObject({ status: 400 });
	}
	expect((await PATCH(event(change))).status).toBe(200);
	expect((await PATCH(event(change))).status).toBe(200); // already applied
	for (const outside of [{ name: 'Outside' }, { data: { body: 'Outside' } }, { data: { body: '["Ink",""]' } }, { data: { affiliation: 'Outside' } }]) {
		await PATCH(event({ name: outside.name ?? 'First', data: { body: 'Ink', motivation: 'Away', affiliation: 'Guild', ...outside.data } }));
		const before = await saved();
		const result = await PATCH(event(change));
		expect(result.status).toBe(409);
		expect(await result.json()).toEqual(before);
		expect(await saved()).toEqual(before);
	}
});

it('counts two indistinguishable removed links to namesakes', async () => {
	for (let n = 0; n < 2; n++) await link(event({ type: 'allied_with', fromId: id, toId: await add('Character', 'Lin') }));
	await reload();
	const view = open();
	for (const chip of view.getAllByRole('button', { name: 'Remove Lin' })) {
		await fireEvent.click(chip);
		await flushPendingWrites();
	}
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.getByText(/Kept:/)).toHaveTextContent('removed 2 links to Lin (Allies)');
});

it('explains the kept character name on Done even if the empty input blurred first', async () => {
	const view = open();
	await type(view.container.querySelector<HTMLElement>('.entity-detail-title input')!, '');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	expect((await saved()).name).toBe('Cass');
	expect(view.getByRole('alert')).toHaveTextContent(/kept.*name.*cannot be empty/i);
});

it('does not send kept text on a sibling blur or show a second recovery draft', async () => {
	const { view, stored } = await lostUndo();
	expect(view.getByRole('alert')).toHaveTextContent(/confirm whether/i);
	expect(requireSavedEntryDrafts).not.toThrow();
	expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
	const other = open();
	expect(other.container.querySelector('.entity-detail-body textarea')).toHaveValue('');
	const wiki = render(Wiki, { windowId: 'wiki', entityId: id });
	expect(within(wiki.container).queryByRole('region', { name: 'Unsaved Wiki drafts' })).toBeNull();
	await type(view.getByLabelText('Motivation'), 'Work');
	expect(await stored()).toBe('');
	await fireEvent.click(view.getByText('Done'));
	await flushPendingWrites();
	expect(await stored()).toBe('Full chapter');
});

it('sends one checked group with an alternative for only the uncertain field and survives a legacy 400', async () => {
	const { view, input, stored } = await lostUndo('motivation');
	await fireEvent.input(input, { target: { value: 'Later' } });
	await fireEvent.input(view.getByPlaceholderText('Affiliation'), { target: { value: 'Town' } });
	patch.mockResolvedValueOnce(new Response('Expected text or null.', { status: 400 }));
	await fireEvent.click(view.getByText('Done'));
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(patch).toHaveBeenCalledOnce();
	expect(patch.mock.calls[0][1]).toMatchObject({ expected: { data: { motivation: ['Full chapter', 'Home'], affiliation: 'Guild' } } });
	expect(requireSavedEntryDrafts).toThrow();
	await fireEvent.click(await view.findByText('Retry'));
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect(await stored()).toBe('Later');
	expect((await saved()).data.affiliation).toBe('Town');
});

it('Kept names both kinds when removing an ally and a rival to the same entry', async () => {
	const lin = await add('Character', 'Lin');
	for (const type of ['allied_with', 'rivals']) await link(event({ type, fromId: id, toId: lin }));
	await reload();
	const view = open();
	for (const chip of view.getAllByRole('button', { name: 'Remove Lin' })) {
		await fireEvent.click(chip);
		await flushPendingWrites();
	}
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.getByText(/Kept:/)).toHaveTextContent(/removed link to Lin \(Allies\).*removed link to Lin \(Rivals\)/);
});

it('a delayed colour counts only after success and only in the editor that sent it', async () => {
	const view = open();
	const hold = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, body) => { await hold.promise; return PATCH(event(body, key)); });
	try {
		await fireEvent.click(view.getByTestId('char-color-#2dd4bf'));
		await fireEvent.click(view.getByText('Cancel'));
		await view.findByText('Edit');
		expect(view.queryByText(/Kept:/)).toBeNull();
	} finally { hold.resolve(); await flushPendingWrites(); }
	expect(await view.findByText(/Kept: appearance/)).toBeVisible();
	await fireEvent.click(view.getByText('Edit'));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.queryByText(/Kept:/)).toBeNull();
});

it('a failed title is not silently retried on a sibling field save or Done', async () => {
	const view = open();
	offline();
	await type(view.container.querySelector('.entity-detail-title input')!, 'Offline');
	await type(view.getByPlaceholderText('Affiliation'), 'Crew');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites().catch(() => {});
	expect(await saved()).toMatchObject({ name: 'Cass', data: { affiliation: 'Crew' } });
});

it('Cancel restores an Event choice, swatch and empty text without a prose question', async () => {
	id = await add('Event', 'Ebb', { data: { mood: '', outcome: 'mixed' } });
	await reload();
	const view = open();
	await fireEvent.change(view.container.querySelector('[data-field="outcome"] select')!, { target: { value: 'yes' } });
	await fireEvent.click(view.container.querySelector('.swatch')!);
	await type(view.container.querySelector('[data-field="mood"] input')!, 'Dark');
	expect((await saved()).data).toMatchObject({ mood: 'Dark', outcome: 'yes', color: expect.any(String) });
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect((await saved()).data).toMatchObject({ mood: '', outcome: 'mixed' });
	expect((await saved()).data).not.toHaveProperty('color');
});

it('Location shows both dated links to the same character', async () => {
	const location = await add('Location', 'Bay');
	for (const [position, label] of ['Arrival', 'Departure'].entries()) {
		const startActId = await add('Act', position ? 'Flood' : 'Ebb', { position });
		await link(event({ type: 'located_at', fromId: id, toId: location, label, startActId, endActId: startActId }));
	}
	await reload();
	const view = open(location);
	expect(view.getByText(/Cass.*Arrival.*Ebb/)).toBeVisible();
	expect(view.getByText(/Cass.*Departure.*Flood/)).toBeVisible();
});

it('Cancel restores the biography and a note title, not a new note body from elsewhere', async () => {
	const { view, note } = await withNote();
	await type(view.container.querySelector('.entity-detail-body textarea')!, 'New life');
	await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	await type(view.container.querySelector('.note-title input')!, 'Mine');
	await type(view.getByPlaceholderText('Write the note…'), 'Changed');
	await PATCH(event({ data: { body: 'Theirs' } }, note));
	await undo(view);
	expect((await saved()).data).not.toHaveProperty('body');
	expect(await saved(note)).toMatchObject({ name: 'Letter', data: { body: 'Theirs' } });
	expect(view.getByText(/changed elsewhere/)).toBeVisible();
});

it('a note rename checks the old name and never overwrites a newer saved title', async () => {
	const { view, note } = await withNote();
	await fireEvent.click(view.container.querySelector('.note-title .edit-btn')!);
	await PATCH(event({ name: 'Other' }, note));
	await type(view.container.querySelector('.note-title input')!, 'My title');
	await fireEvent.click(view.getByText('Done'));
	expect(view.getByText(/Other.*title.*changed elsewhere/)).toBeVisible();
	expect(await saved(note)).toMatchObject({ name: 'Other' });
	await fireEvent.click(view.getByText('Use saved text'));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(await saved(note)).toMatchObject({ name: 'Other' });
});

it('new body typing blurred while the restore is in flight saves against the restored text', async () => {
	const view = open();
	const body = view.container.querySelector<HTMLTextAreaElement>('.entity-detail-body textarea')!;
	await type(body, 'First');
	const sent = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, change) => {
		const response = await PATCH(event(change, key));
		sent.resolve();
		await hold.promise;
		return response;
	});
	try {
		await fireEvent.click(view.getByText('Cancel'));
		await fireEvent.click(within(view.getByRole('alertdialog')).getByText('Undo changes'));
		await sent.promise;
		body.focus();
		await fireEvent.input(body, { target: { value: 'Newer' } });
		body.blur();
	} finally { hold.resolve(); await flushPendingWrites().catch(() => {}); }
	expect(view.getByText('Done')).toBeVisible();
	expect((await saved()).data.body).toBe('Newer');
	expect(view.queryByText(/changed elsewhere/)).toBeNull();
});

it('a failed Part of removal keeps the original parent visible without a Kept line', async () => {
	id = await add('Location', 'Mill');
	const parent = await add('Location', 'Valley');
	await link(event({ fromId: id, toId: parent, type: 'part_of' }));
	await reload();
	const view = open();
	disconnected = true;
	await fireEvent.change(view.getByLabelText('Select parent location'), { target: { value: '' } });
	expect(await view.findByRole('alert')).toHaveTextContent(/Part of/);
	expect(view.getByLabelText('Select parent location')).toHaveValue(parent);
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect(view.queryByText(/Kept:/)).toBeNull();
});
