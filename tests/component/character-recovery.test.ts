import { get } from 'svelte/store';
import WindowManager from '$lib/os/WindowManager.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { Blob } from 'node:buffer';
import { BroadcastChannel } from 'node:worker_threads';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { GET as list, POST } from '../../src/routes/api/entities/+server.js';
import { GET, PATCH, DELETE } from '../../src/routes/api/entities/[id]/+server.js';
import { GET as edges, POST as link } from '../../src/routes/api/relationships/+server.js';
import { GET as stories, POST as newStory } from '../../src/routes/api/stories/+server.js';
import { closeWorkspaces, startWorkspaceSession } from '$lib/workspace-session.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, requireSavedEntryDrafts } from '$lib/util/pending-commit.js';
import CharacterEditor from '$lib/features/character/CharacterEditor.svelte';
import AccountSettings from '$lib/components/apps/AccountSettings.svelte';
import Wiki from '$lib/components/apps/Wiki.svelte';
import EntryWindow from './EntryWindow.svelte';
import EntryStoryPicker from './EntryStoryPicker.svelte';
import { confirmUndo } from './confirm-undo.js';

vi.mock('$lib/os/preferences-sync.js', async importOriginal => ({
	...await importOriginal<typeof import('$lib/os/preferences-sync.js')>(), flushPendingPreferences: async () => {}
}));
vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: NonNullable<App.Locals['user']>;
let id: string;
function event(body?: unknown, key = id): any {
	return { locals: { db, user }, params: { id: key }, url: new URL('http://localhost/'), request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const patch = vi.fn(async (key: string, body: unknown) => PATCH(event(body, key)));
const offline = () => patch.mockRejectedValueOnce(new TypeError('Offline'));
const remove = vi.fn(async (key: string) => DELETE(event(undefined, key)));

beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	user = { ...await seedTestUser(db), emailVerified: true };
	id = (await (await POST(event({ type: 'Character', name: 'Cass', data: { affiliation: 'Guild', motivation: 'Home' } }))).json()).id;
	remove.mockReset();
	patch.mockReset();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const key = url.split('/').at(-1)!;
		if (init?.method === 'PATCH') return patch(key, JSON.parse(String(init.body)));
		if (init?.method === 'DELETE') return remove(key);
		if (url === '/api/entities') return list(event());
		if (url === '/api/relationships') return edges(event());
		if (url === '/api/stories') return stories(event());
		return Response.json([]);
	});
	await entities.load();
});

afterEach(async () => {
	cleanup();
	await flushPendingWrites().catch(() => {});
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function open(entityId = id) {
	const view = render(EntryWindow, { entityId });
	return { ...view, ...within(view.container) };
}

async function type(input: HTMLElement, value: string) {
	input.focus();
	await fireEvent.input(input, { target: { value } });
	input.blur();
}

it('keeps failed Motivation through minimize, restore, close and reopen for Retry', async () => {
	const view = open();
	offline();
	await type(view.getByLabelText('Motivation'), 'Find the island');
	await view.findByText('Retry');
	await view.rerender({ entityId: id, minimized: true });
	expect(view.queryByLabelText('Motivation')).toBeNull();
	await view.rerender({ entityId: id, minimized: false });
	expect.soft(view.getByLabelText('Motivation')).toHaveValue('Find the island');
	view.unmount();
	const again = open();
	expect.soft(again.getByLabelText('Motivation')).toHaveValue('Find the island');
	expect((await saved()).data.motivation).toBe('Home');
	expect(patch).toHaveBeenCalledOnce();
	await fireEvent.click(again.getByText('Retry'));
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('Find the island');
});

it('a failed value cannot overwrite a second window when editing a third field', async () => {
	const a = open(), b = open();
	offline();
	await type(a.getByLabelText('Motivation'), 'First');
	await a.findByText('Retry');
	await type(b.getByLabelText('Motivation'), 'Second');
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('Second');
	expect.soft(a.getByLabelText('Motivation')).toHaveValue('Second');
	await type(a.getByLabelText('Timeline snippet'), 'Third');
	await flushPendingWrites();
	expect((await saved()).data).toMatchObject({ motivation: 'Second', notes: 'Third' });
	expect(a.getByLabelText('Motivation')).toHaveValue('Second');
});

it('keeps a refused Motivation queued behind committed Affiliation for an explicit retry', async () => {
	const view = open();
	const committed = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, body) => {
		const response = await PATCH(event(body, key));
		committed.resolve();
		await reply.promise;
		return response;
	}).mockResolvedValueOnce(new Response('Refused', { status: 400 }));
	await type(view.getByPlaceholderText('Affiliation'), 'Rebels');
	await committed.promise;
	await type(view.getByLabelText('Motivation'), 'Save the town');
	expect(patch).toHaveBeenCalledOnce();
	reply.resolve();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect((await saved()).data).toMatchObject({ affiliation: 'Rebels', motivation: 'Home' });
	expect(view.getByLabelText('Motivation')).toHaveValue('Save the town');
	view.unmount();
	const again = open();
	expect(again.getByLabelText('Motivation')).toHaveValue('Save the town');
	await fireEvent.click(again.getByText('Retry'));
	await flushPendingWrites();
	expect((await saved()).data).toMatchObject({ affiliation: 'Rebels', motivation: 'Save the town' });
});

it('Cancel keeps the other window’s newer save and explains why', async () => {
	const a = open(), b = open();
	await type(a.getByLabelText('Motivation'), 'First');
	await flushPendingWrites();
	await type(b.getByLabelText('Motivation'), 'Second');
	await flushPendingWrites();
	await fireEvent.click(a.getByText('Cancel'));
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('Second');
	expect(a.getByText(/kept the newer text/i)).toBeVisible();
});

it('typing the saved affiliation again clears a refused edit without another write', async () => {
	const view = open();
	offline();
	const input = view.getByPlaceholderText('Affiliation');
	await type(input, 'Rebels');
	await view.findByText('Retry');
	await type(input, 'Guild');
	await flushPendingWrites();
	expect(view.queryByText('Retry')).toBeNull();
	expect(patch).toHaveBeenCalledOnce();
	expect(requireSavedEntryDrafts).not.toThrow();
});

it.each([['Characters', 'Tab'], ['Characters', 'Done'], ['Details', 'Tab'], ['Details', 'Done']])(
	'keeps an offline rename in %s after %s', async (host, action) => {
		const view = host === 'Characters' ? render(CharacterEditor, { winId: 'w', entityId: id }) : open();
		if (host === 'Characters') await fireEvent.click(view.getByText('Edit'));
		const title = () => view.container.querySelector<HTMLInputElement>('.inline-edit-input')!;
		offline();
		title().focus();
		await fireEvent.input(title(), { target: { value: 'New name' } });
		if (action === 'Tab') view.getByPlaceholderText('Affiliation').focus();
		else await fireEvent.click(view.getByText('Done'));
		await expect(flushPendingWrites()).rejects.toThrow();
		if (action === 'Done') await fireEvent.click(view.getByText('Edit'));
		expect(title()).toHaveValue('New name');
		expect((await saved()).name).toBe('Cass');
		await fireEvent.click(view.getByText('Retry'));
		await flushPendingWrites();
		expect((await saved()).name).toBe('New name');
	}
);

it.each(['Use saved text', 'Save my draft'])('offers %s after the server refuses stale Motivation', async choice => {
	const view = open();
	const input = view.getByLabelText('Motivation');
	await fireEvent.input(input, { target: { value: 'Draft' } });
	expect((await PATCH(event({ data: { affiliation: 'Guild', motivation: 'Other' } }))).ok).toBe(true);
	await fireEvent.blur(input);
	await expect(flushPendingWrites()).rejects.toThrow();
	expect((await saved()).data.motivation).toBe('Other');
	expect(view.getByLabelText('Saved text')).toHaveValue('Other');
	expect(input).toHaveValue('Draft');
	await fireEvent.click(view.getByText(choice));
	await flushPendingWrites();
	expect(requireSavedEntryDrafts).not.toThrow();
	expect((await saved()).data.motivation).toBe(choice === 'Save my draft' ? 'Draft' : 'Other');
});

it.each(['same window', 'second window', 'another tab', 'refused Cancel'])('Cancel only undoes a continuous chain of saves: %s', async scenario => {
	const a = open();
	const motivation = a.getByLabelText('Motivation');
	await type(motivation, 'First');
	await flushPendingWrites();
	if (scenario === 'refused Cancel') {
		patch.mockResolvedValueOnce(new Response('Refused', { status: 400 }));
		await fireEvent.click(a.getByText('Cancel'));
		await confirmUndo();
		await a.findByRole('alert');
	}
	if (scenario === 'another tab') {
		await PATCH(event({ fields: ['motivation'], data: { motivation: 'Second' } }));
		await type(a.getByPlaceholderText('Affiliation'), 'Mine');
	} else {
		const writer = scenario === 'same window' ? a : open();
		await type(writer.getByLabelText('Motivation'), 'Second');
	}
	await vi.waitFor(() => expect(motivation).toHaveValue('Second'));
	await type(motivation, 'Second!');
	await vi.waitFor(async () => expect((await saved()).data.motivation).toBe('Second!'));
	await fireEvent.click(a.getByText('Cancel'));
	await confirmUndo();
	await a.findByText('Edit');
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: scenario === 'same window' ? 'Home' : 'Second' });
});

it.each(['Done', 'Cancel'])('keeps typing enabled and preserves edits made during Cancel until %s', async finish => {
	const view = open();
	await type(view.getByLabelText('Motivation'), 'First');
	await flushPendingWrites();
	const resume = Promise.withResolvers<void>();
	const refresh = entities.refreshAfterMutation;
	const check = vi.spyOn(entities, 'refreshAfterMutation').mockImplementationOnce(async () => {
		await resume.promise;
		await refresh();
	});
	try {
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		expect(check).toHaveBeenCalled();
		const input = view.getByLabelText('Motivation');
		expect(input).toBeEnabled();
		await fireEvent.input(input, { target: { value: 'While waiting' } });
		resume.resolve();
		await flushPendingWrites();
		expect(view.getByLabelText('Motivation')).toHaveValue('While waiting');
		expect(view.queryByText(/changed elsewhere/i)).toBeNull();
		await fireEvent.click(view.getByText(finish));
		if (finish === 'Cancel') await confirmUndo();
		await view.findByText('Edit');
		await flushPendingWrites();
		expect((await saved()).data.motivation).toBe(finish === 'Done' ? 'While waiting' : 'Home');
	} finally {
		resume.resolve();
		check.mockRestore();
	}
});

it.each(['failure', 'clash'])('blocks sign-out and story switching without sending a %s again', async reason => {
	await newStory(event({ name: 'Next' }));
	const view = open();
	if (reason === 'failure') offline();
	else await PATCH(event({ data: { motivation: 'Other' } }));
	await type(view.getByLabelText('Motivation'), 'Unsaved');
	await expect(flushPendingWrites()).rejects.toThrow();
	vi.stubGlobal('navigator', { locks: { request: (_: string, ...args: any[]) => args.at(-1)({}), query: async () => ({ held: [] }) } });
	vi.stubGlobal('BroadcastChannel', BroadcastChannel);
	const stop = startWorkspaceSession();
	try {
		const revoke = vi.fn();
		await expect.soft(closeWorkspaces(revoke)).rejects.toThrow(/Cass.*motivation/i);
		expect(revoke).not.toHaveBeenCalled();
		const stories = render(EntryStoryPicker, { id: user.id });
		const progress = stories.container.querySelector('dialog')!;
		progress.showModal = vi.fn();
		progress.close = vi.fn();
		const next = await stories.findByRole('button', { name: 'Open Next' });
		await fireEvent.click(next);
		await waitFor(() => expect(next).toBeEnabled());
		expect(stories.container.querySelector('[role=alert]')).toHaveTextContent(/Cass.*motivation/i);
		expect(patch).toHaveBeenCalledOnce();
	} finally { stop(); }
});

it('retires a refused note field only after successful removal of the attached note', async () => {
	const note = await (await POST(event({ type: 'Note', name: 'Sketch', data: { body: 'Map' } }))).json();
	await link(event({ type: 'note_of', fromId: note.id, toId: id }));
	await entities.load();
	await relationships.load();
	const view = open();
	await fireEvent.click(view.container.querySelector('.note-summary')!);
	offline();
	await type(view.getByPlaceholderText('Write the note…'), 'Changed');
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(requireSavedEntryDrafts).toThrow(/Sketch/);
	remove.mockResolvedValueOnce(new Response('Offline', { status: 503 }));
	await fireEvent.click(view.getByRole('button', { name: 'Remove note' }));
	await view.findByText("Couldn't remove note.");
	expect(requireSavedEntryDrafts).toThrow(/Sketch/);
	await fireEvent.click(view.getByRole('button', { name: 'Remove note' }));
	await view.findByText('No notes yet.');
	expect((await (await list(event())).json()).map((entry: { id: string }) => entry.id)).not.toContain(note.id);
	await vi.waitFor(() => expect(requireSavedEntryDrafts).not.toThrow());
	await flushPendingWrites();
});

it('saves a selected role immediately and undoes it with Escape from the snippet', async () => {
	const view = open();
	await fireEvent.change(view.getByLabelText('Character role'), { target: { value: 'Ally' } });
	await flushPendingWrites();
	expect((await saved()).data.role).toBe('Ally');
	const snippet = view.getByLabelText('Timeline snippet');
	snippet.focus();
	await fireEvent.input(snippet, { target: { value: 'Discard' } });
	await fireEvent.keyDown(snippet, { key: 'Escape' });
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: 'Home' });
	expect(view.getByText('Edit')).toBeVisible();
});

it('changing color alone does not submit text before blur', async () => {
	const view = open();
	const input = view.getByLabelText('Motivation');
	input.focus();
	await fireEvent.input(input, { target: { value: 'Still typing' } });
	await fireEvent.click(view.getAllByTestId(/^char-color-#/)[0]);
	await flushPendingWrites();
	expect((await saved()).data).toMatchObject({ motivation: 'Home', color: expect.any(String) });
	expect(input).toHaveValue('Still typing');
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: 'Home', color: '#c8942a' });
});

it('a color picked in a stale window changes only color, including on Retry', async () => {
	const view = open();
	const other = { motivation: 'Lost town', notes: 'New snippet' };
	await PATCH(event({ data: other }));
	await fireEvent.click(view.getByTestId('char-color-#2dd4bf'));
	await flushPendingWrites();
	expect.soft((await saved()).data).toEqual({ ...other, color: '#2dd4bf' });
	offline();
	await fireEvent.click(view.getByTestId('char-color-#818cf8'));
	await view.findByText('Retry');
	await PATCH(event({ data: { ...other, notes: 'Rewritten' } }));
	await fireEvent.click(view.getByText('Retry'));
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ ...other, notes: 'Rewritten', color: '#818cf8' });
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ fields: ['color'] });
});

it('Cancel leaves the second window’s color, Motivation and snippet alone', async () => {
	const a = open(), b = open();
	await fireEvent.click(a.getByTestId('char-color-#2dd4bf'));
	await flushPendingWrites();
	await type(b.getByLabelText('Motivation'), 'Lost town');
	await type(b.getByLabelText('Timeline snippet'), 'New snippet');
	await fireEvent.click(b.getByTestId('char-color-#818cf8'));
	await flushPendingWrites();
	const count = patch.mock.calls.length;
	await fireEvent.click(a.getByText('Cancel'));
	await a.findByText('Edit');
	await flushPendingWrites();
	expect((await saved()).data).toMatchObject({ motivation: 'Lost town', notes: 'New snippet', color: '#818cf8' });
	expect(patch).toHaveBeenCalledTimes(count);
});

it('keeps a failed color retry across a label change but retires it on a new color', async () => {
	const view = open();
	offline();
	await fireEvent.click(view.getByTestId('char-color-#2dd4bf'));
	await view.findByText('Retry');
	await fireEvent.click(view.getByTestId('char-tl-name-only'));
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(view.queryByText('Retry')).not.toBeNull();
	await fireEvent.click(view.getByTestId('char-color-#818cf8'));
	await flushPendingWrites();
	expect(view.queryByText('Retry')).toBeNull();
	expect((await saved()).data).toMatchObject({ color: '#818cf8', timelineLabel: { mode: 'name-only' } });
});

it('named keys merge and remove, while older callers still replace all data', async () => {
	await PATCH(event({ fields: ['color', 'affiliation'], data: { color: '#2dd4bf', motivation: 'Stale' } }));
	expect((await saved()).data).toEqual({ motivation: 'Home', color: '#2dd4bf' });
	await PATCH(event({ data: { motivation: 'Start again' } }));
	expect((await saved()).data).toEqual({ motivation: 'Start again' });
});

it('rejects malformed field lists and validates the merged data before committing', async () => {
	await PATCH(event({ data: { notes: 'x'.repeat(16000) } }));
	const before = await saved();
	for (const body of [
		...[null, {}, [], [''], [1], ['a\0b']].map(fields => ({ fields, data: {} })),
		{ fields: ['x'] }, { fields: ['x'], data: [] }, { fields: ['x'], data: {}, expected: { data: { x: '' } } },
		{ fields: ['x'], data: {}, position: 2 }, { fields: ['style'], data: { style: { color: 'invalid' } } },
		{ fields: ['extra'], data: { extra: 'x'.repeat(400) } }
	]) {
		await expect(PATCH(event(body))).rejects.toMatchObject({ status: 400 });
		expect(await saved()).toEqual(before);
	}
});

async function holdCancel(view: ReturnType<typeof open>, refuse = false) {
	await type(view.getByLabelText('Motivation'), 'Before Cancel');
	await flushPendingWrites();
	const written = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, body) => {
		const result = refuse ? new Response('Refused', { status: 400 }) : await PATCH(event(body, key));
		written.resolve();
		await reply.promise;
		return result;
	});
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await written.promise;
	return reply.resolve;
}

it.each(['Motivation', 'name'])('a delayed Cancel in Cass does not send Escape to Dave’s %s', async field => {
	const dave = await (await POST(event({ type: 'Character', name: 'Dave', data: {} }))).json();
	await entities.load();
	const a = open(), b = open(dave.id);
	const release = await holdCancel(a);
	const input = field === 'name' ? b.container.querySelector<HTMLInputElement>('.inline-edit-input')! : b.getByLabelText(field);
	const keydown = vi.fn();
	input.addEventListener('keydown', keydown);
	input.focus();
	await fireEvent.input(input, { target: { value: 'Keep in Dave' } });
	release();
	await flushPendingWrites();
	await a.findByText('Edit');
	expect.soft(input).toHaveValue('Keep in Dave');
	expect(keydown).not.toHaveBeenCalled();
	input.blur();
	await flushPendingWrites();
	const row = await (await GET(event(undefined, dave.id))).json();
	expect(field === 'name' ? row.name : row.data.motivation).toBe('Keep in Dave');
});

it('Cancel keeps this window editing when the name changes during the restore', async () => {
	const view = open();
	const release = await holdCancel(view);
	const input = view.container.querySelector<HTMLInputElement>('.inline-edit-input')!;
	input.focus();
	await fireEvent.input(input, { target: { value: 'New Cass' } });
	release();
	await flushPendingWrites();
	expect(input).toHaveFocus();
	expect(input).toHaveValue('New Cass');
	await fireEvent.click(view.getByText('Done'));
	await flushPendingWrites();
	expect((await saved()).name).toBe('New Cass');
});

it.each([false, true])('Done waits for a Motivation restore before saving a new snippet (refused: %s)', async refused => {
	const view = open();
	const release = await holdCancel(view);
	const input = view.getByLabelText('Timeline snippet');
	input.focus();
	await fireEvent.input(input, { target: { value: 'New snippet' } });
	if (refused) offline();
	await fireEvent.click(view.getByText('Done'));
	expect.soft(input).toBeInTheDocument();
	release();
	await view.findByText('Edit');
	if (refused) {
		await expect(flushPendingWrites()).rejects.toThrow();
		await fireEvent.click(await view.findByText('Retry'));
	}
	await flushPendingWrites();
	expect((await saved()).data).toMatchObject({ motivation: 'Home', notes: 'New snippet' });
	expect(requireSavedEntryDrafts).not.toThrow();
});

it.each([false, true])('Done waits for Cancel and saves the newer typing (refused: %s)', async refused => {
	const view = open();
	const release = await holdCancel(view);
	const input = view.getByLabelText('Motivation');
	input.focus();
	await fireEvent.input(input, { target: { value: 'After Cancel' } });
	if (refused) offline();
	await fireEvent.click(view.getByText('Done'));
	expect.soft(input).toBeInTheDocument();
	release();
	await view.findByText('Edit');
	if (refused) {
		await expect(flushPendingWrites()).rejects.toThrow();
		await fireEvent.click(await view.findByText('Retry'));
	}
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('After Cancel');
	expect(requireSavedEntryDrafts).not.toThrow();
});

const unknownUndo = "We couldn't confirm whether your changes were undone. Press Cancel to try again, or Done to save what's shown. Check the entry before leaving.";
const undoWarning = "Couldn't undo your changes. Press Cancel to try again, or Done to keep them.";

it.each(['before reply', 'after reply', 'failed Done'])('Done keeps a new snippet after a refused undo: %s', async when => {
	const view = open();
	const release = await holdCancel(view, true);
	const snippet = view.getByLabelText('Timeline snippet');
	if (when === 'before reply') await type(snippet, 'Mine');
	release();
	const alert = await view.findByRole('alert');
	expect.soft(alert).toHaveTextContent(undoWarning);
	expect.soft(view.queryByText('Retry restore')).toBeNull();
	if (when === 'after reply') await type(snippet, 'Mine');
	if (when === 'failed Done') {
		snippet.focus();
		await fireEvent.input(snippet, { target: { value: 'Mine' } });
		offline();
	}
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	expect(view.queryByText(undoWarning)).toBeNull();
	if (when === 'failed Done') {
		await expect(flushPendingWrites()).rejects.toThrow();
		await fireEvent.click(view.getByText('Retry'));
	}
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data).toMatchObject({ motivation: 'Before Cancel', notes: 'Mine' });
	await fireEvent.click(view.getByText('Edit'));
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	expect((await saved()).data).toMatchObject({ motivation: 'Before Cancel', notes: 'Mine' });
});

it('a fresh Cancel after a refused undo also undoes the new snippet', async () => {
	const view = open();
	const release = await holdCancel(view, true);
	release();
	await view.findByText(undoWarning);
	await type(view.getByLabelText('Timeline snippet'), 'Mine');
	await vi.waitFor(async () => expect((await saved()).data.notes).toBe('Mine'));
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: 'Home' });
});

it('a refused restore leaves newer typing based on the last successful save', async () => {
	const view = open();
	const release = await holdCancel(view, true);
	const input = view.getByLabelText('Motivation');
	input.focus();
	await fireEvent.input(input, { target: { value: 'Not lost' } });
	release();
	await view.findByText(undoWarning);
	expect(input).toHaveValue('Not lost');
	expect((await saved()).data.motivation).toBe('Before Cancel');
	input.blur();
	await expect(flushPendingWrites()).rejects.toThrow(); // Restore still failed.
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: 'Before Cancel' } } });
	expect((await saved()).data.motivation).toBe('Not lost');
});

const failures = ['503', 'lost before storing', 'lost after storing'] as const;
async function firstEdit() {
	const view = open();
	await type(view.getByLabelText('Motivation'), 'First');
	await flushPendingWrites();
	return view;
}

function failUndo(reason: string) {
	const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, body) => {
		if (reason === 'lost after storing') expect((await PATCH(event(body, key))).ok).toBe(true);
		started.resolve();
		await reply.promise;
		if (reason === '503') return new Response('Unavailable', { status: 503 });
		throw new TypeError('Offline');
	});
	return { started: started.promise, release: reply.resolve };
}

it.each(['waiting', 'Retry', 'multiple fields'])('Cancel checks a lost submission: %s', async when => {
	const view = open();
	const gate = failUndo('lost after storing');
	try {
		if (when === 'multiple fields') await fireEvent.input(view.getByPlaceholderText('Affiliation'), { target: { value: 'Rebels' } });
		await type(view.getByLabelText('Motivation'), 'First');
		await gate.started;
		expect((await saved()).data).toEqual({ motivation: 'First', affiliation: when === 'multiple fields' ? 'Rebels' : 'Guild' });
		if (when !== 'waiting') {
			gate.release();
			await view.findByText('Retry');
			await vi.waitFor(() => expect(entities.confirmed(id)?.data.motivation).toBe('First'));
		}
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
	} finally { gate.release(); }
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data).toEqual({ motivation: 'Home', affiliation: 'Guild' });
	expect(patch).toHaveBeenCalledTimes(2);
});

it.each(['lost before storing', 'lost after storing'])('Cancel joins a lost submission to the first save: %s', async reason => {
	const view = await firstEdit();
	failUndo(reason).release();
	await type(view.getByLabelText('Motivation'), 'Second');
	await view.findByText('Retry');
	expect((await saved()).data.motivation).toBe(reason === 'lost before storing' ? 'First' : 'Second');
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText('Edit');
	expect((await saved()).data.motivation).toBe('Home');
	expect(view.queryByText(/changed elsewhere/i)).toBeNull();
});

it('Cancel warns when another tab has replaced a lost submission', async () => {
	const view = open();
	failUndo('lost after storing').release();
	await type(view.getByLabelText('Motivation'), 'First');
	await view.findByText('Retry');
	await PATCH(event({ fields: ['motivation'], data: { motivation: 'Theirs' } }));
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText('Edit');
	expect(view.queryByText(/kept the newer text/i)).toBeVisible();
	expect((await saved()).data.motivation).toBe('Theirs');
	expect(patch).toHaveBeenCalledOnce();
});

it.each(['Cancel', 'Done'])('a failed check remembers the lost submission for %s', async action => {
	const view = open();
	failUndo(action === 'Done' ? 'lost before storing' : 'lost after storing').release();
	await type(view.getByLabelText('Motivation'), 'First');
	await view.findByText('Retry');
	const check = vi.spyOn(entities, 'refreshAfterMutation').mockRejectedValueOnce(new TypeError('Offline'));
	try {
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		await expect(flushPendingWrites()).rejects.toThrow(/Account/);
		expect(view.getByText(unknownUndo)).toBeVisible();
		expect(get(failedWrites).map(f => f.message)).toEqual([expect.stringContaining('confirm the undo for Cass')]);
	} finally { check.mockRestore(); }
	await fireEvent.click(view.getByText(action));
	if (action === 'Cancel') await confirmUndo();
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data.motivation).toBe(action === 'Done' ? 'First' : 'Home');
});

it.each(['Wiki first', 'popout first'].flatMap(order => ['Retry', 'Cancel', 'closed'].map(action => ({ order, action }))))(
	'Wiki Cancel respects the popout draft: $order, $action', async ({ order, action }) => {
		async function editWiki() {
			const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
			await fireEvent.click(wiki.getByText('Edit'));
			return wiki;
		}
		const earlier = order === 'Wiki first' && await editWiki();
		const popout = open();
		offline();
		await type(popout.getByLabelText('Motivation'), 'Island draft');
		await popout.findByText('Retry');
		await entities.refreshAfterMutation();
		const wiki = earlier || await editWiki();
		if (action === 'closed') popout.unmount();
		const affiliation = wiki.getByPlaceholderText('Affiliation');
		await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
		await fireEvent.keyDown(affiliation, { key: 'Escape' });
		if (action === 'closed') await confirmUndo();
		await wiki.findByText('Edit');
		if (action !== 'closed') {
			expect((popout.getByLabelText('Motivation') as HTMLTextAreaElement).value).toBe('Island draft');
			expect(popout.getByText('Retry')).toBeVisible();
			expect(requireSavedEntryDrafts).toThrow(/Cass.*motivation/);
			await fireEvent.click(popout.getByText(action));
			if (action === 'Cancel') await confirmUndo();
		}
		await flushPendingWrites().finally(requireSavedEntryDrafts);
		expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: action === 'Retry' ? 'Island draft' : 'Home' });
	}
);

async function withHeldSave(run: (sender: ReturnType<typeof open>, answer: () => Promise<void>) => Promise<void>) {
	const sender = open();
	const stored = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
	patch.mockImplementationOnce(async (key, body) => {
		const response = await PATCH(event(body, key));
		stored.resolve();
		await reply.promise;
		return response;
	});
	async function answer() {
		reply.resolve();
		await flushPendingWrites();
	}
	try {
		await type(sender.getByLabelText('Motivation'), 'First');
		await stored.promise;
		expect((await saved()).data.motivation).toBe('First');
		await run(sender, answer);
	} finally {
		cleanup();
		await answer().finally(() => entities.refreshAfterMutation());
	}
}

it.each(['minimize', 'Done and Edit', 'close and open Wiki'].flatMap(action => ['before', 'after'].map(when => ({ action, when }))))(
	'the adopter undoes a held save after $action: Cancel $when the answer', async ({ action, when }) => {
		await withHeldSave(async (sender, answer) => {
			let editor = within(sender.container);
			if (action === 'minimize') {
				await sender.rerender({ entityId: id, minimized: true });
				expect(sender.queryByLabelText('Motivation')).toBeNull();
				await sender.rerender({ entityId: id, minimized: false });
			} else {
				if (action === 'Done and Edit') await fireEvent.click(sender.getByText('Done'));
				else {
					sender.unmount();
					editor = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
				}
				await fireEvent.click(await editor.findByText('Edit'));
			}
			expect(editor.getByLabelText('Motivation')).toHaveValue('First');
			if (when === 'after') await answer();
			await fireEvent.click(editor.getByText('Cancel'));
			await confirmUndo();
			if (when === 'before') await answer();
			await editor.findByText('Edit');
			expect((await saved()).data.motivation).toBe('Home');
			expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: 'First' } } });
			expect(requireSavedEntryDrafts).not.toThrow();
		});
	}
);

it.each(['typing', 'saved'])('an open sender keeps its held save when a second window owns newer text: %s', async state => {
	await withHeldSave(async (sender, answer) => {
		const other = open();
		const input = other.getByLabelText('Motivation');
		await fireEvent.input(input, { target: { value: 'Second' } });
		if (state === 'saved') await fireEvent.blur(input);
		await answer();
		expect(input).toHaveValue('Second');
		expect((await saved()).data.motivation).toBe(state === 'saved' ? 'Second' : 'First');
		await fireEvent.click(other.getByText('Cancel'));
		await confirmUndo();
		await other.findByText('Edit');
		expect((await saved()).data.motivation).toBe('First');
		await fireEvent.click(sender.getByText('Cancel'));
		await confirmUndo();
		await sender.findByText('Edit');
		expect((await saved()).data.motivation).toBe('Home');
	});
});

it.each(['close', 'minimize'].flatMap(action => ['success', '503 then Cancel', '503 then Done'].map(outcome => ({ action, outcome }))))(
	'Cancel handover keeps the held receipt through $action: $outcome', async ({ action, outcome }) => {
		const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
		await withHeldSave(async (sender, answer) => {
			await fireEvent.click(sender.getByText('Cancel'));
			await confirmUndo();
			if (action === 'close') {
				sender.unmount();
				await fireEvent.click(wiki.getByText('Edit'));
			} else {
				await sender.rerender({ entityId: id, minimized: true });
				expect(sender.queryByLabelText('Motivation')).toBeNull();
				await sender.rerender({ entityId: id, minimized: false });
			}
			const editor = action === 'close' ? wiki : sender;
			expect(editor.getByLabelText('Motivation')).toHaveValue('First');
			if (outcome === 'success') {
				await answer();
				expect((await saved()).data.motivation).toBe('Home');
				expect(editor.getByLabelText('Motivation')).toHaveValue('Home');
			} else {
				patch.mockResolvedValueOnce(new Response('Unavailable', { status: 503 }));
				await expect(answer()).rejects.toThrow(/Account/);
				await entities.refreshAfterMutation();
				const account = render(AccountSettings, { user });
				expect(account.getByText("Couldn't confirm the undo for Cass. Open the character to check.")).toBeVisible();
				const later = open();
				await fireEvent.click(later.getByText(outcome === '503 then Cancel' ? 'Cancel' : 'Done'));
				await later.findByText('Edit');
				await flushPendingWrites();
				expect(get(failedWrites)).toEqual([]);
				expect((await saved()).data.motivation).toBe('First');
			}
			expect(patch).toHaveBeenCalledTimes(2);
		});
	}
);

it('Cancel handover leaves newer typing for the first editor mounted after the undo', async () => {
	const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
	await withHeldSave(async (sender, answer) => {
		await fireEvent.click(sender.getByText('Cancel'));
		await confirmUndo();
		await fireEvent.input(sender.getByLabelText('Timeline snippet'), { target: { value: 'Later' } });
		sender.unmount();
		await fireEvent.click(wiki.getByText('Edit'));
		await answer();
		expect((await saved()).data.notes).toBeUndefined();
		const later = open();
		expect(later.getByLabelText('Timeline snippet')).toHaveValue('Later');
		await fireEvent.click(wiki.getByText('Cancel'));
		await wiki.findByText('Edit');
		expect(later.getByLabelText('Timeline snippet')).toHaveValue('Later');
		await fireEvent.click(later.getByText('Done'));
		await later.findByText('Edit');
		await flushPendingWrites().finally(requireSavedEntryDrafts);
		expect((await saved()).data).toMatchObject({ motivation: 'Home', notes: 'Later' });
	});
});

it('a held save finishes without an adopter and a later editor cannot undo it', async () => {
	await withHeldSave(async (sender, answer) => {
		sender.unmount();
		await answer();
		expect(requireSavedEntryDrafts).not.toThrow();
		const later = open();
		expect(later.getByLabelText('Motivation')).toHaveValue('First');
		await fireEvent.click(later.getByText('Cancel'));
		await later.findByText('Edit');
		expect(patch).toHaveBeenCalledOnce();
		expect((await saved()).data.motivation).toBe('First');
	});
});

it.each(['minimize', 'Done and Edit', 'switch entries'])('the remounted popout owns its failed draft after %s', async action => {
	const dave = await (await POST(event({ type: 'Character', name: 'Dave' }))).json();
	await entities.load();
	const wiki = within(render(Wiki, { windowId: 'wiki', entityId: id }).container);
	await fireEvent.click(wiki.getByText('Edit'));
	const popout = open();
	offline();
	await type(popout.getByLabelText('Motivation'), 'Island draft');
	await popout.findByText('Retry');
	await entities.refreshAfterMutation();
	if (action === 'minimize') {
		await popout.rerender({ entityId: id, minimized: true });
		expect(popout.queryByLabelText('Motivation')).toBeNull();
		await popout.rerender({ entityId: id, minimized: false });
	} else if (action === 'Done and Edit') {
		await fireEvent.click(popout.getByText('Done'));
		await fireEvent.click(await popout.findByText('Edit'));
	} else {
		await popout.rerender({ entityId: dave.id });
		expect(popout.getByLabelText('Motivation')).toHaveValue('');
		await popout.rerender({ entityId: id });
	}
	expect(popout.getByLabelText('Motivation')).toHaveValue('Island draft');
	const affiliation = wiki.getByPlaceholderText('Affiliation');
	await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
	await fireEvent.keyDown(affiliation, { key: 'Escape' });
	await wiki.findByText('Edit');
	expect(popout.getByLabelText('Motivation')).toHaveValue('Island draft');
	expect(popout.getByText('Retry')).toBeVisible();
	expect(requireSavedEntryDrafts).toThrow(/Cass.*motivation/);
	await fireEvent.click(popout.getByText('Cancel'));
	await confirmUndo();
	await popout.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect(patch).toHaveBeenCalledOnce();
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: 'Home' });
});

it.each(['lost before storing', 'lost after storing'].flatMap(loss => ['during', 'after'].map(blur => ({ loss, blur }))))(
	'second Cancel restores Home when Second was $loss and Later blurs $blur the read', async ({ loss, blur }) => {
		const view = await firstEdit();
		const input = view.getByLabelText('Motivation');
		failUndo(loss).release();
		await type(input, 'Second');
		await view.findByText('Retry');
		await entities.refreshAfterMutation();
		const prior = loss === 'lost before storing' ? 'First' : 'Second';
		expect((await saved()).data.motivation).toBe(prior);
		const resume = Promise.withResolvers<void>();
		const refresh = entities.refreshAfterMutation;
		const check = vi.spyOn(entities, 'refreshAfterMutation').mockImplementationOnce(async () => {
			await refresh();
			await resume.promise;
		});
		try {
			await fireEvent.click(view.getByText('Cancel'));
			await confirmUndo();
			expect(check).toHaveBeenCalledOnce();
			await fireEvent.input(input, { target: { value: 'Later' } });
			if (blur === 'during') await fireEvent.blur(input);
			resume.resolve();
			await flushPendingWrites();
			if (blur === 'after') await fireEvent.blur(input);
			await flushPendingWrites();
		} finally {
			resume.resolve();
			check.mockRestore();
		}
		expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: prior } } });
		expect((await saved()).data.motivation).toBe('Later');
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		await view.findByText('Edit');
		expect((await saved()).data.motivation).toBe('Home');
	}
);

async function failedCancel(reason: string) {
	const view = await firstEdit();
	failUndo(reason).release();
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	expect.soft(await view.findByRole('alert')).toHaveTextContent(unknownUndo);
	expect((await saved()).data.motivation).toBe(reason === 'lost after storing' ? 'Home' : 'First');
	return view;
}

it.each(['mouse', 'Escape', 'close'])('Cancel drops the unblurred snippet before a lost undo reply: %s', async action => {
	const view = await firstEdit();
	const snippet = view.getByLabelText('Timeline snippet');
	snippet.focus();
	await fireEvent.input(snippet, { target: { value: 'Do not save' } });
	const gate = failUndo('lost after storing');
	try {
		if (action === 'Escape') await fireEvent.keyDown(snippet, { key: 'Escape' });
		else await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		await gate.started;
		expect.soft(snippet).toHaveValue('');
	} finally { gate.release(); }
	await view.findByRole('alert');
	await vi.waitFor(() => expect(entities.confirmed(id)?.data.motivation).toBe('Home'));
	expect.soft(view.getByLabelText('Motivation')).toHaveValue('First');
	if (action === 'close') {
		view.unmount();
		await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	} else {
		await fireEvent.click(view.getByText('Done'));
		await view.findByText('Edit');
		await flushPendingWrites();
	}
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: action === 'close' ? 'Home' : 'First' });
	expect(requireSavedEntryDrafts).not.toThrow();
});

it.each(failures.flatMap(reason => ['Cancel', 'Done', 'Acknowledge'].map(action => ({ reason, action }))))(
	'Account retains one named failure after closing during $reason until $action', async ({ reason, action }) => {
		const view = await firstEdit();
		const account = render(AccountSettings, { user });
		const gate = failUndo(reason);
		try {
			await fireEvent.click(view.getByText('Cancel'));
			await confirmUndo();
			await gate.started;
			view.unmount();
		} finally { gate.release(); }
		await expect(flushPendingWrites()).rejects.toThrow(/Account/);
		expect(get(failedWrites)).toHaveLength(1);
		expect(account.getByText("Couldn't confirm the undo for Cass. Open the character to check.")).toBeVisible();
		const again = open();
		if (action === 'Acknowledge') await fireEvent.click(account.getByText('Acknowledge notices'));
		else {
			await fireEvent.click(again.getByText(action));
			await again.findByText('Edit');
		}
		await flushPendingWrites().finally(requireSavedEntryDrafts);
		expect(get(failedWrites)).toEqual([]);
		expect((await saved()).data.motivation).toBe(reason === 'lost after storing' ? 'Home' : 'First');
	}
);

it('two windows failing to undo Cass leave just one notice, separate from Dave', async () => {
	const dave = await (await POST(event({ type: 'Character', name: 'Dave' }))).json();
	await entities.load();
	for (const [key, value] of [[id, 'One'], [id, 'Two'], [dave.id, 'Three']]) {
		const view = open(key);
		await type(view.getByLabelText('Motivation'), value);
		await flushPendingWrites().catch(() => {}); // Earlier failed undos are still in Account.
		failUndo('503').release();
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		await view.findByText(unknownUndo);
		view.unmount();
	}
	expect(get(failedWrites).map(f => f.message)).toEqual([expect.stringContaining('Cass'), expect.stringContaining('Dave')]);
	const again = open();
	await fireEvent.click(again.getByText('Done'));
	await again.findByText('Edit');
	expect(get(failedWrites).map(f => f.message)).toEqual([expect.stringContaining('Dave')]);
});

it('Done replays after a committed undo times out even if the recovery read fails', async () => {
	const view = await firstEdit();
	const online = fetch;
	let reads = 0;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (url === '/api/entities' && ++reads > 1) return Promise.reject(new TypeError('Offline'));
		return online(url, init);
	});
	patch.mockImplementationOnce(async (key, body) => {
		await PATCH(event(body, key));
		throw new DOMException('Timed out', 'TimeoutError');
	});
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText(unknownUndo);
	expect((await saved()).data.motivation).toBe('Home');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect(reads).toBe(2);
	expect((await saved()).data.motivation).toBe('First');
});

it.each(failures)('Done replays the saved edit after %s and keeps a refused replay for Retry', async reason => {
	const view = await failedCancel(reason);
	offline();
	await fireEvent.click(view.getByText('Done'));
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ data: { motivation: 'First' }, expected: { data: { motivation: 'Home' } } });
	await fireEvent.click(await view.findByText('Retry'));
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data.motivation).toBe('First');
});

it.each(failures)('Done offers a choice for another tab’s change after %s', async reason => {
	const view = await failedCancel(reason);
	await PATCH(event({ fields: ['motivation'], data: { motivation: 'Theirs' } }));
	await fireEvent.click(view.getByText('Done'));
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(view.getByLabelText('Saved text')).toHaveValue('Theirs');
	expect(view.getByText('First')).toBeVisible();
	expect((await saved()).data.motivation).toBe('Theirs');
	await fireEvent.click(view.getByText('Use saved text'));
	await flushPendingWrites().finally(requireSavedEntryDrafts);
});

it('Done may reapply First when another tab deliberately put back exactly the original Home', async () => {
	const view = await failedCancel('lost before storing');
	await PATCH(event({ data: { motivation: 'Home' }, expected: { data: { motivation: 'First' } } }));
	expect((await saved()).data.motivation).toBe('Home');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect(view.queryByText('Save my draft')).toBeNull();
	expect((await saved()).data.motivation).toBe('First');
});

it('Cancel twice after a stored undo with a lost reply counts Home as undone, not changed elsewhere', async () => {
	const view = await failedCancel('lost after storing');
	await fireEvent.click(view.getByText('Cancel'));
	await confirmUndo();
	await view.findByText('Edit');
	await flushPendingWrites();
	expect(view.queryByText(/changed elsewhere/i)).toBeNull();
	expect((await saved()).data.motivation).toBe('Home');
});

it.each(['during', 'after', 'back to Home'])('keeps later typing over a stored undo with a lost reply: %s', async when => {
	const view = await firstEdit();
	const input = view.getByLabelText('Motivation');
	const gate = failUndo('lost after storing');
	try {
		await fireEvent.click(view.getByText('Cancel'));
		await confirmUndo();
		await gate.started;
		if (when === 'during') await fireEvent.input(input, { target: { value: 'Later' } });
	} finally { gate.release(); }
	await view.findByRole('alert');
	await vi.waitFor(() => expect(entities.confirmed(id)?.data.motivation).toBe('Home'));
	if (when !== 'during') await fireEvent.input(input, { target: { value: 'Later' } });
	if (when === 'back to Home') await fireEvent.input(input, { target: { value: 'Home' } });
	await fireEvent.blur(input);
	await vi.waitFor(async () => expect((await saved()).data.motivation).toBe(when === 'back to Home' ? 'Home' : 'Later'));
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect((await saved()).data.motivation).toBe(when === 'back to Home' ? 'Home' : 'Later');
});

it('Cancel restores only this form’s stored fields and remembers a discarded conflict', async () => {
	const view = await firstEdit();
	await type(view.getByPlaceholderText('Affiliation'), 'Away');
	await flushPendingWrites();
	await PATCH(event({ fields: ['motivation', 'notes'], data: { motivation: 'Theirs', notes: 'Their note' } }));
	await type(view.getByLabelText('Timeline snippet'), 'My note');
	await expect(flushPendingWrites()).rejects.toThrow();
	await fireEvent.click(view.getByText('Cancel'));
	await view.findByText('Edit');
	await flushPendingWrites().finally(requireSavedEntryDrafts);
	expect(view.getByText(/kept the newer text/i)).toBeVisible();
	expect((await saved()).data).toEqual({ affiliation: 'Guild', motivation: 'Theirs', notes: 'Their note' });
});

it('typing the restored text leaves no draft and Done sends no redundant save', async () => {
	const view = open();
	const release = await holdCancel(view);
	await fireEvent.input(view.getByLabelText('Motivation'), { target: { value: 'Home' } });
	release();
	await flushPendingWrites();
	expect(requireSavedEntryDrafts).not.toThrow();
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites();
	expect(patch).toHaveBeenCalledTimes(2);
	expect((await saved()).data.motivation).toBe('Home');
});

it('compares against empty text when Cancel removed a previously absent key', async () => {
	await PATCH(event({ fields: ['motivation'], data: {} }));
	await entities.load();
	const view = open();
	const release = await holdCancel(view);
	await fireEvent.input(view.getByLabelText('Motivation'), { target: { value: 'After removal' } });
	release();
	await flushPendingWrites();
	expect((await saved()).data).not.toHaveProperty('motivation');
	await fireEvent.click(view.getByText('Done'));
	await view.findByText('Edit');
	await flushPendingWrites();
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: '' } } });
	expect((await saved()).data.motivation).toBe('After removal');
});

it('a second window submitting during the restore can retry without a false conflict', async () => {
	const first = open(), second = open();
	const release = await holdCancel(first);
	await type(second.getByLabelText('Motivation'), 'Second window');
	release();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(second.queryByText('Save my draft')).toBeNull();
	expect(second.getByLabelText('Motivation')).toHaveValue('Second window');
	expect((await saved()).data.motivation).toBe('Home');
	await fireEvent.click(second.getByText('Retry'));
	await flushPendingWrites();
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: 'Home' } } });
	expect((await saved()).data.motivation).toBe('Second window');
	expect(requireSavedEntryDrafts).not.toThrow();
});

it('keeps the newer Motivation available for comparison if Done meets a conflict after Cancel', async () => {
	const view = open();
	const release = await holdCancel(view);
	const input = view.getByLabelText('Motivation');
	input.focus();
	await fireEvent.input(input, { target: { value: 'After Cancel' } });
	await fireEvent.click(view.getByText('Done'));
	expect.soft(input).toBeInTheDocument();
	await PATCH(event({ fields: ['motivation'], data: { motivation: 'Other tab' } }));
	release();
	await view.findByText('Edit');
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(patch.mock.calls.at(-1)?.[1]).toMatchObject({ expected: { data: { motivation: 'Home' } } });
	expect(view.getByText('After Cancel')).toBeVisible();
	expect(view.getByLabelText('Saved text')).toHaveValue('Other tab');
	expect((await saved()).data.motivation).toBe('Other tab');
	await fireEvent.click(view.getByText('Save my draft'));
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('After Cancel');
	expect(requireSavedEntryDrafts).not.toThrow();
});

function openWithLostResponse() {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	const fetchOther = fetch;
	let creates = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'POST' || url !== '/api/entities') return fetchOther(url, init);
		try {
			const response = await POST(event(JSON.parse(String(init.body))));
			if (++creates === 1) throw new TypeError('Lost response');
			return response;
		} catch (err: any) {
			if (err.status) return Response.json(err.body, { status: err.status });
			throw err;
		}
	});
	windowStore.openCharacterDraft();
}

it('opens the saved Mira and note beside the revised draft after a lost Done response', async () => {
	openWithLostResponse();
	try {
		const ui = render(WindowManager);
		const draft = await ui.findByRole('dialog', { name: 'New Character' });
		const name = await within(draft).findByDisplayValue('New Character');
		await type(name, 'Mira');
		await fireEvent.click(within(draft).getByText('+ Add note'));
		const note = within(draft).getByPlaceholderText('Write the note…');
		await type(note, 'First note');
		const done = within(draft).getByText('Done');
		await fireEvent.click(done);
		await within(draft).findByText(/Try Done again/);
		await type(name, 'Mira revised');
		await type(note, 'Revised note');
		await fireEvent.click(done);
		await fireEvent.click(await within(draft).findByText('Open saved character'));
		const original = await ui.findByRole('dialog', { name: 'Mira' });
		expect(draft).toBeInTheDocument();
		expect(name).toHaveValue('Mira revised');
		expect(note).toHaveValue('Revised note');
		await fireEvent.click(original.querySelector('.note-summary')!);
		expect(within(original).getByText('First note')).toBeVisible();
		expect(get(windowStore)).toHaveLength(2);
		expect((await (await list(event())).json()).map((e: { name: string }) => e.name).sort()).toEqual(['Cass', 'Mira', 'Untitled Note']);
	} finally {
		for (const win of get(windowStore)) windowStore.close(win.id);
	}
});

it.each(['success', 'failed refresh', 'late write', 'pending edit'])('finishing a compared draft shows the stored revision: %s', async scenario => {
	openWithLostResponse();
	try {
		const ui = render(WindowManager);
		const draft = await ui.findByRole('dialog', { name: 'New Character' });
		const edit = within(draft);
		await type(await edit.findByDisplayValue('New Character'), 'Mira');
		const motivation = edit.getByLabelText('Motivation');
		await type(motivation, 'Original');
		const done = edit.getByText('Done');
		await fireEvent.click(done);
		await edit.findByText(/Try Done again/);
		await type(motivation, 'Second version');
		await fireEvent.click(edit.getByText('+ Add note'));
		await type(edit.getByPlaceholderText('Write the note…'), 'Temporary');
		await fireEvent.click(done);
		await fireEvent.click(await edit.findByText('Open saved character'));
		const original = await ui.findByRole('dialog', { name: 'Mira' });
		expect(within(original).getByText('Original')).toBeVisible();
		await fireEvent.click(edit.getByRole('button', { name: 'Remove note' }));
		const mira = get(entities).find(e => e.name === 'Mira')!;
		const read = async () => (await GET(event(undefined, mira.id))).json();
		const online = fetch;
		const reply = Promise.withResolvers<void>();
		const edited = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const order: string[] = [];
		let failed = false;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (url === '/api/entities' && !init?.method) order.push('read');
			if (scenario === 'failed refresh' && !failed && url === '/api/entities' && !init?.method) {
				failed = true;
				return new Response('Offline', { status: 503 });
			}
			const response = await online(url, init);
			if (init?.method === 'POST' && (scenario === 'late write' || scenario === 'pending edit')) await reply.promise;
			if (scenario === 'pending edit' && init?.method === 'PATCH') {
				edited.resolve();
				await answer.promise;
				order.push('edit answered');
			}
			return response;
		});
		await fireEvent.click(done);
		await vi.waitFor(async () => expect((await read()).data.motivation).toBe('Second version'));
		if (scenario === 'late write') {
			// Another write overtakes the saved revision while its response is travelling.
			await PATCH(event({ fields: ['motivation'], data: { motivation: 'Newer version' } }, mira.id));
			reply.resolve();
		}
		if (scenario === 'pending edit') {
			const write = entities.updateEntity(mira.id, { data: { color: '#112233' } }, undefined, ['color']);
			await edited.promise;
			reply.resolve();
			await PATCH(event({ fields: ['motivation'], data: { motivation: 'Newer version' } }, mira.id));
			answer.resolve();
			await write;
		}
		if (scenario === 'failed refresh') {
			await edit.findByText(/saved.*refresh/i);
			expect(motivation).toHaveValue('Second version');
			expect(get(windowStore)).toHaveLength(2);
			await fireEvent.click(done);
		}
		await waitFor(() => expect(draft).not.toBeInTheDocument());
		if (scenario === 'pending edit') expect(order).toEqual(['edit answered', 'read']);
		const expected = scenario === 'late write' || scenario === 'pending edit' ? 'Newer version' : 'Second version';
		expect((await read()).data.motivation).toBe(expected);
		expect(get(entities).find(e => e.id === mira.id)?.data.motivation).toBe(expected);
		expect(within(original).getByText(expected)).toBeVisible();
		expect(get(windowStore)).toHaveLength(1);
	} finally {
		for (const win of get(windowStore)) windowStore.close(win.id);
	}
});

it('finishing a compared draft reuses its saved window rather than duplicating it', () => {
	windowStore.openCharacterDraft();
	const draft = get(windowStore).find(win => win.characterDraft)!;
	const saved = windowStore.openForEntity(id, 'Character');
	try {
		windowStore.finishCharacterDraft(draft.id, id);
		expect(get(windowStore).map(win => win.id)).toEqual([saved]);
		expect(windowStore.focusedWindow()?.id).toBe(saved);
	} finally {
		for (const win of get(windowStore)) windowStore.close(win.id);
	}
});
