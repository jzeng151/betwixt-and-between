import { deletePreview } from './delete-preview.js';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import EntityLink from '$lib/components/EntityLink.svelte';
import { WIKI_NAV } from '$lib/contexts/wiki-nav.js';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import { relationships } from '$lib/stores/relationships.js';
import { entities } from '$lib/stores/entities.js';
import Wiki from '$lib/components/apps/Wiki.svelte';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { drainPendingCommit, _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';

const alpha = { id: 'a', type: 'Location', name: 'Alpha', data: { body: 'Mill', synopsis: 'Upstream' } };
const beta = { id: 'b', type: 'Location', name: 'Beta', data: { body: 'Bridge' } };
const patch = vi.fn<(url: string, change: Partial<typeof alpha>) => Promise<Response>>();
const failure = () => new Response('Unavailable', { status: 503 });

beforeEach(async () => {
  patch.mockReset().mockImplementation(async (_, change) => Response.json({ ...alpha, ...change }));
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('deletePreview')) return deletePreview(alpha.name);
    if (init?.method === 'PATCH') return patch(url, JSON.parse(String(init.body)));
    return Response.json(url === '/api/entities' ? [alpha, beta] : []);
  });
  await entities.load();
});

afterEach(() => {
  cleanup();
  _resetPendingCommitRegistry();
  failedWrites.set([]);
  vi.unstubAllGlobals();
});

function openAlpha() {
  const ui = render(EntityDetail, { entityId: 'a', initialMode: 'edit' });
  return {
    ...ui,
    body: () => ui.container.querySelector<HTMLTextAreaElement>('[data-field="body"] textarea')!,
    title: () => ui.container.querySelector<HTMLInputElement>('.inline-edit-input')!,
    retry: () => ui.findByRole('button', { name: 'Retry' })
  };
}

async function type(input: HTMLElement, value: string) {
  input.focus();
  await fireEvent.input(input, { target: { value } });
}

it('drains the failed body to the original entry after switching to another entry', async () => {
  const ui = openAlpha();
  patch.mockResolvedValueOnce(failure());
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await ui.retry();
  await ui.rerender({ entityId: 'b', initialMode: 'view' });
  await drainPendingCommit(true);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Waterwheel', synopsis: 'Upstream' }, expected: { data: { body: 'Mill' } } });
});

it('keeps a slow save out of the next entry and restores the failure on return', async () => {
  const ui = openAlpha();
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await ui.rerender({ entityId: 'b', initialMode: 'edit' });
  expect.soft(ui.body()).toHaveValue('Bridge');
  ui.body().focus();
  ui.body().blur();
  release(failure());
  await ui.rerender({ entityId: 'a', initialMode: 'edit' });
  await ui.retry();
  expect(ui.body()).toHaveValue('Waterwheel');
  await fireEvent.click(await ui.retry());
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Waterwheel', synopsis: 'Upstream' }, expected: { data: { body: 'Mill' } } });
});

it('retains the second failed draft and retries its text after the first save succeeds', async () => {
  const ui = openAlpha();
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; })).mockResolvedValueOnce(failure());
  await type(ui.body(), 'First');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await type(ui.body(), 'Second');
  ui.body().blur();
  // The rollback read must return the first acknowledged save, not the older Mill.
  const first = { ...alpha, data: { ...alpha.data, body: 'First' } };
  const original = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
    ? Promise.resolve(Response.json([first, beta])) : original(url, init));
  release(Response.json(first));
  const retry = await ui.retry();
  expect.soft(ui.body()).toHaveValue('Second');
  await fireEvent.click(retry);
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Second', synopsis: 'Upstream' }, expected: { data: { body: 'First' } } });
});

it('restores failed text on remount and only offers Retry while editing', async () => {
  const ui = openAlpha();
  patch.mockResolvedValueOnce(failure());
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await ui.retry();
  await fireEvent.click(ui.getByRole('button', { name: 'Done editing' }));
  expect.soft(ui.queryByRole('button', { name: 'Retry' })).toBeNull();
  ui.unmount();
  const reopened = openAlpha();
  expect(reopened.body()).toHaveValue('Waterwheel');
  expect(patch).toHaveBeenCalledOnce();
  await fireEvent.click(await reopened.retry());
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
});

it('warns on unload while typing, saving and after failure, but not after Escape or success', async () => {
  const ui = openAlpha();
  const warned = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(warned()).toBe(false);
  await type(ui.body(), 'Cancel');
  expect.soft(warned()).toBe(true);
  await fireEvent.keyDown(ui.body(), { key: 'Escape' });
  expect(warned()).toBe(false);
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  expect.soft(warned()).toBe(true);
  release(failure());
  await ui.retry();
  expect.soft(warned()).toBe(true);
  await drainPendingCommit(true);
  expect(warned()).toBe(false);
});

it('Escape cancels the next edit without dropping the save still in flight', async () => {
  const ui = openAlpha();
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'First');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await type(ui.body(), 'Second');
  await fireEvent.keyDown(ui.body(), { key: 'Escape' });
  expect.soft(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  release(failure());
  await ui.retry();
  expect(ui.body()).toHaveValue('First');
  expect(patch).toHaveBeenCalledOnce();
});

it('waits for the existing save before following an entry link, without another PATCH', async () => {
  const ui = openAlpha();
  const navigate = vi.fn();
  const link = render(EntityLink, {
    props: { id: 'b', name: 'Beta' },
    context: new Map([[WIKI_NAV, { navigate }]])
  });
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await fireEvent.click(link.getByRole('button', { name: 'Beta' }));
  expect(navigate).not.toHaveBeenCalled();
  release(Response.json({ ...alpha, data: { body: 'Waterwheel' } }));
  await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('b'));
  expect(patch).toHaveBeenCalledOnce();
});

it('keeps a focused title when the body save returns, then commits the trimmed rename', async () => {
  const ui = openAlpha();
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'Waterwheel');
  await type(ui.title(), '  Alpha Keep  ');
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  release(Response.json({ ...alpha, data: { body: 'Waterwheel', synopsis: 'Returned' } }));
  await waitFor(() => expect(get(entities)[0].data.synopsis).toBe('Returned'));
  expect(ui.title()).toHaveFocus();
  expect(ui.title()).toHaveValue('  Alpha Keep  ');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await fireEvent.keyDown(ui.title(), { key: 'Enter' });
  ui.title().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { name: 'Alpha Keep', expected: { name: 'Alpha' } });
});

it('explains a failed rename after Done and retries the title only on its own entry', async () => {
  const ui = openAlpha();
  patch.mockResolvedValueOnce(failure());
  await type(ui.title(), 'Alpha Keep');
  ui.title().blur();
  await fireEvent.click(ui.getByRole('button', { name: 'Done editing' }));
  expect(await ui.findByRole('alert')).toHaveTextContent(/title/i);
  expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull();
  await ui.rerender({ entityId: 'b', initialMode: 'edit' });
  expect(ui.title()).toHaveValue('Beta');
  expect(ui.queryByRole('alert')).toBeNull();
  ui.unmount();
  const reopened = openAlpha();
  expect(reopened.title()).toHaveValue('Alpha Keep');
  await fireEvent.click(await reopened.retry());
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { name: 'Alpha Keep', expected: { name: 'Alpha' } });
  await waitFor(() => expect(get(failedWrites)).toEqual([]));
  expect(reopened.queryByRole('alert')).toBeNull();
});

it('isolates a new character from the saved editor with the same draftId', async () => {
  const saved = vi.fn();
  const local = render(EntityDetail, { entityId: null, characterDraft: true, onDraftSaved: saved });
  const localTitle = local.container.querySelector<HTMLInputElement>('.inline-edit-input')!;
  const originalFetch = fetch;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return originalFetch(url, init);
    const { draftId, name, type, data } = JSON.parse(String(init.body));
    return Response.json({ id: draftId, name, type, data });
  });
  await type(localTitle, 'Mara');
  await fireEvent.click(local.getByRole('button', { name: 'Done editing' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  const id = saved.mock.calls[0][0];
  const real = render(EntityDetail, { entityId: id, initialMode: 'edit' });
  const savedTitle = real.container.querySelector<HTMLInputElement>('.inline-edit-input')!;
  expect(savedTitle).toHaveValue('Mara');
  await type(savedTitle, 'Mara North');
  expect.soft(localTitle).toHaveValue('Mara');
  await fireEvent.input(localTitle, { target: { value: 'Local only' } });
  expect.soft(savedTitle).toHaveValue('Mara North');
  await drainPendingCommit(true);
  expect(patch).toHaveBeenCalledExactlyOnceWith(`/api/entities/${id}`, { name: 'Mara North', expected: { name: 'Mara' } });
  expect(localTitle).toHaveValue('Local only');
});

it('keeps the failed value retryable when offline edits return to the optimistic text', async () => {
  const ui = openAlpha();
  const online = fetch;
  const offline = vi.fn().mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', offline);
  await type(ui.body(), 'New wheel');
  ui.body().blur();
  await ui.retry();
  expect(offline).toHaveBeenCalledWith('/api/entities/a', expect.objectContaining({ method: 'PATCH' }));
  expect(offline).toHaveBeenCalledWith('/api/entities');
  expect(ui.body()).toHaveValue('New wheel');
  expect(get(entities)[0].data.body).toBe('Mill');
  await type(ui.body(), 'New wheel!');
  await type(ui.body(), 'New wheel');
  ui.body().blur();
  expect.soft(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  expect.soft(get(failedWrites)).toHaveLength(1);
  const retry = await ui.retry();
  vi.stubGlobal('fetch', online);
  await fireEvent.click(retry);
  await waitFor(() => expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/a', {
    data: { body: 'New wheel', synopsis: 'Upstream' }, expected: { data: { body: 'Mill' } }
  }));
  await waitFor(() => expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true));
  expect(get(failedWrites)).toEqual([]);
});

async function failBody() {
  const ui = openAlpha();
  patch.mockResolvedValueOnce(failure());
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await ui.retry();
  expect(get(failedWrites)).toHaveLength(1);
  return ui;
}

async function confirmDelete(ui: ReturnType<typeof openAlpha>) {
  await fireEvent.click(ui.getByRole('button', { name: 'Delete location' }));
  await waitFor(() => expect(ui.getByRole('button', { name: 'Delete' })).toBeEnabled());
  await fireEvent.click(ui.getByRole('button', { name: 'Delete' }));
}

it('releases the deleted entry’s drafts for story switching and sign-out only after confirmation', async () => {
  const ui = await failBody();
  const closed = vi.fn();
  await ui.rerender({ entityId: 'a', initialMode: 'edit', onClose: closed });
  const online = fetch;
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    init?.method === 'DELETE' ? pending : online(url, init));
  await type(ui.title(), 'Last edit');
  await confirmDelete(ui);
  await waitFor(() => expect(ui.body()).toHaveAttribute('readonly'));
  expect(get(failedWrites)).toHaveLength(1);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  release(new Response(null, { status: 204 }));
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect.soft(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  expect.soft(get(failedWrites)).toEqual([]);
  await expect(drainPendingCommit(true)).resolves.toBeUndefined();
  await expect(flushPendingWrites()).resolves.toBeUndefined();
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', expect.objectContaining({ name: 'Last edit' }));
});

it('keeps the draft and failure record when deletion rolls back', async () => {
  const ui = await failBody();
  const online = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    init?.method === 'DELETE' ? Promise.resolve(failure()) : online(url, init));
  await confirmDelete(ui);
  await fireEvent.click(await ui.findByText('Close'));
  await waitFor(() => expect(ui.body()).not.toHaveAttribute('readonly'));
  expect(ui.body()).toHaveValue('Waterwheel');
  expect(get(failedWrites).some(failure => failure.retryKey === 'entity:a:data:body')).toBe(true);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await fireEvent.click(await ui.retry());
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
});

it('lets the writer recover or discard a missing entry’s text even in an empty Wiki', async () => {
  const ui = await failBody();
  ui.unmount();
  const online = fetch;
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json([])));
  await entities.refreshAfterMutation();
  const wiki = render(Wiki, { entityId: null, windowId: 'wiki' });
  await expect(drainPendingCommit(true)).rejects.toThrow(/Wiki/);
  expect(wiki.getByDisplayValue('Waterwheel')).toBeVisible();
  vi.stubGlobal('fetch', online);
  await fireEvent.click(wiki.getByRole('button', { name: 'Reload entries' }));
  await waitFor(() => expect(wiki.queryByRole('button', { name: 'Reload entries' })).toBeNull());
  expect(wiki.getByDisplayValue('Waterwheel')).toBeVisible();
  expect(wiki.getByRole('button', { name: 'Save my draft' })).toBeEnabled();
  const restored = openAlpha();
  expect(restored.body()).toHaveValue('Waterwheel');
  restored.unmount();
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json([beta])));
  await entities.load();
  await fireEvent.click(wiki.getByRole('button', { name: 'Discard draft' }));
  expect(wiki.queryByDisplayValue('Waterwheel')).toBeNull();
  await drainPendingCommit(true);
  await flushPendingWrites();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('ignores a late PATCH failure for a deleted entry without clearing another entry’s failure', async () => {
  const ui = openAlpha();
  const closed = vi.fn();
  await ui.rerender({ entityId: 'a', initialMode: 'edit', onClose: closed });
  let release!: (response: Response) => void;
  patch.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await type(ui.body(), 'Waterwheel');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  const other = { message: 'Another failure', retryKey: 'entity:b:data:body' };
  failedWrites.set([other]);
  await entities.deleteEntity('a');
  await waitFor(() => expect(ui.body()).toBeNull());
  const reload = vi.fn().mockResolvedValue(Response.json([beta]));
  vi.stubGlobal('fetch', reload);
  release(failure());
  await waitFor(() => expect(reload).toHaveBeenCalledWith('/api/entities'));
  await waitFor(() => expect(get(failedWrites)).toEqual([other]));
  await drainPendingCommit(true);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('Escape restores the saved value before a sibling field sends its data after offline failure', async () => {
  const ui = openAlpha();
  const online = fetch;
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')));
  await type(ui.body(), 'Manuscript');
  ui.body().blur();
  await ui.retry();
  await fireEvent.keyDown(ui.body(), { key: 'Escape' });
  expect.soft(ui.body()).toHaveValue('Mill');
  expect.soft(get(entities)[0].data.body).toBe('Mill');
  vi.stubGlobal('fetch', online);
  const synopsis = ui.container.querySelector<HTMLTextAreaElement>('[data-field="synopsis"] textarea')!;
  await type(synopsis, 'North');
  synopsis.blur();
  await drainPendingCommit(true);
  expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/a', { data: { body: 'Mill', synopsis: 'North' }, expected: { data: { synopsis: 'Upstream' } } });
});

it.each(['body', 'title'] as const)('keeps Retry for %s typed through a pending offline failure', async field => {
  const ui = openAlpha();
  const online = fetch;
  const input = ui[field]();
  let reject!: (error: Error) => void;
  const offline = vi.fn().mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
    .mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', offline);
  await type(input, 'Manuscript');
  input.blur();
  await waitFor(() => expect(offline).toHaveBeenCalledOnce());
  await type(input, 'Manuscript!');
  reject(new TypeError('Offline'));
  await waitFor(() => expect(offline).toHaveBeenCalledWith('/api/entities'));
  await expect(flushPendingWrites()).rejects.toThrow();
  expect(input).toHaveValue('Manuscript!');
  await type(input, 'Manuscript');
  input.blur();
  expect.soft(get(failedWrites)).toHaveLength(1);
  expect.soft(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  const retry = await ui.retry();
  vi.stubGlobal('fetch', online);
  await fireEvent.click(retry);
  await flushPendingWrites();
  expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/a', field === 'title'
    ? { name: 'Manuscript', expected: { name: 'Alpha' } }
    : { data: { ...alpha.data, body: 'Manuscript' }, expected: { data: { body: 'Mill' } } });
  expect(get(failedWrites)).toHaveLength(0);
});

it.each(['body', 'title'] as const)('asks before retrying %s over newer saved text', async field => {
  const ui = openAlpha();
  patch.mockResolvedValueOnce(failure());
  await type(ui[field](), 'First');
  ui[field]().blur();
  await ui.retry();
  const current = { ...get(entities)[0], name: 'Second', data: { ...alpha.data, body: 'Second' } };
  await entities.applyNoteMutation({ saved: current });
  await fireEvent.click(await ui.retry());
  await expect.soft(drainPendingCommit(true)).rejects.toThrow(/changed elsewhere/);
  expect.soft(patch).toHaveBeenCalledOnce();
  expect(ui.getByLabelText('Saved text')).toHaveValue('Second');
  expect(ui[field]()).toHaveValue('First');
  await fireEvent.click(ui.getByRole('button', { name: 'Use saved text' }));
  expect(ui[field]()).toHaveValue('Second');
  await drainPendingCommit(true);
  await flushPendingWrites();
  expect(patch).toHaveBeenCalledOnce();
});

const note = { id: 'n', type: 'Note', name: 'Sketch', data: { body: 'Original' } };

async function attachedNote() {
  const original = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (!init?.method && url === '/api/entities') return Promise.resolve(Response.json([alpha, note]));
    if (!init?.method && url === '/api/relationships') {
      return Promise.resolve(Response.json([{ id: 'r', type: 'note_of', fromId: 'n', toId: 'a' }]));
    }
    return original(url, init);
  });
  await Promise.all([entities.load(), relationships.load()]);
  const ui = openAlpha();
  await fireEvent.click(ui.container.querySelector('.note-summary')!);
  const body = ui.getByPlaceholderText('Write the note…');
  await type(body, 'First');
  body.blur();
  return ui;
}

it('lets the writer resolve an attached Note conflict from Wiki after deleting its location', async () => {
  patch.mockResolvedValueOnce(failure());
  const ui = await attachedNote();
  await ui.retry();
  await confirmDelete(ui);
  await waitFor(() => expect(ui.body()).toBeNull());
  ui.unmount();
  const second = { ...get(entities).find(row => row.id === note.id)!, data: { body: 'Second' } };
  await entities.applyNoteMutation({ saved: second });
  const wiki = render(Wiki, { entityId: null, windowId: 'wiki' });
  await expect.soft(drainPendingCommit(true)).rejects.toThrow(/changed elsewhere/);
  expect.soft(patch).toHaveBeenCalledOnce();
  expect(wiki.getByLabelText('Saved text')).toHaveValue('Second');
  expect(wiki.getByLabelText('My draft')).toHaveValue('First');
  patch.mockResolvedValueOnce(Response.json({ ...note, data: { body: 'First' } }));
  await fireEvent.click(wiki.getByRole('button', { name: 'Save my draft' }));
  await flushPendingWrites();
  expect(patch).toHaveBeenLastCalledWith('/api/entities/n', { data: { body: 'First' }, expected: { data: { body: 'Second' } } });
  expect(get(entities).find(row => row.id === note.id)?.data.body).toBe('First');
  await drainPendingCommit(true);
});

it('keeps both texts on a note precondition conflict and never drains over the saved text', async () => {
  patch.mockResolvedValueOnce(Response.json({ ...note, data: { body: 'Second' } }, { status: 409 }));
  const ui = await attachedNote();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  expect.soft(patch).toHaveBeenCalledWith('/api/entities/n', { data: { body: 'First' }, expected: { data: { body: 'Original' } } });
  expect(await ui.findByLabelText('Saved text')).toHaveValue('Second');
  expect(ui.getByPlaceholderText('Write the note…')).toHaveValue('First');
  await expect(drainPendingCommit(true)).rejects.toThrow(/changed elsewhere/);
  await fireEvent.click(ui.getByRole('button', { name: 'Use saved text' }));
  await drainPendingCommit(true);
  await flushPendingWrites();
  expect(patch).toHaveBeenCalledOnce();
});

it.each([
  ['title', 'title'], ['body', 'body'], ['title', 'body']
] as const)('shows queued edits immediately and waits for both response bodies: %s then %s', async (first, second) => {
  const ui = openAlpha();
  const wiki = render(Wiki, { entityId: null, windowId: 'wiki' });
  const reading = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let server = alpha;
  patch.mockImplementation(async (_, change) => {
    const index = patch.mock.calls.length - 1;
    server = { ...server, ...change };
    const response = Response.json(server);
    const json = response.json.bind(response);
    response.json = async () => {
      reading[index].resolve();
      await release[index].promise;
      return json();
    };
    return response;
  });
  async function submit(field: 'title' | 'body', text: string) {
    const input = ui[field]();
    await type(input, text);
    if (field === 'title') await fireEvent.keyDown(input, { key: 'Enter' });
    else input.blur();
  }
  await submit(first, 'First');
  await reading[0].promise;
  await submit(second, 'Second');
  const expectedName = second === 'title' ? 'Second' : first === 'title' ? 'First' : 'Alpha';
  const expectedBody = second === 'body' ? 'Second' : 'Mill';
  expect.soft(get(entities)[0]).toMatchObject({ name: expectedName, data: { body: expectedBody } });
  expect.soft(wiki.container.querySelector('.sidebar-list')).toHaveTextContent(expectedName);
  expect.soft(patch).toHaveBeenCalledOnce();
  const switched = vi.fn();
  const switching = drainPendingCommit(true).then(switched);
  release[0].resolve();
  await reading[1].promise;
  expect(switched).not.toHaveBeenCalled();
  expect(get(entities)[0]).toMatchObject({ name: expectedName, data: { body: expectedBody } });
  release[1].resolve();
  await switching;
  expect(switched).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledTimes(2);
  expect(server).toMatchObject({ name: expectedName, data: { body: expectedBody } });
  expect(ui.queryByText(/changed elsewhere/)).toBeNull();
});

it.each(['title', 'body'] as const)('Escape after two queued offline failures restores the confirmed %s', async field => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  const offline = vi.fn().mockReturnValueOnce(first.promise).mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', offline);
  await type(ui[field](), 'First');
  ui[field]().blur();
  await waitFor(() => expect(offline).toHaveBeenCalledOnce());
  await type(ui[field](), 'Second');
  ui[field]().blur();
  first.reject(new TypeError('Offline'));
  await ui.retry();
  expect(ui[field]()).toHaveValue('Second');
  await fireEvent.keyDown(ui[field](), { key: 'Escape' });
  expect(ui[field]()).toHaveValue(field === 'title' ? alpha.name : alpha.data.body);
  await flushPendingWrites();
  expect(get(entities)[0]).toEqual(alpha);
});

it.each(['Second', 'Alpha'])('shows and saves %s even if the first queued title is refused', async value => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  patch.mockReturnValueOnce(first.promise);
  await type(ui.title(), 'First');
  ui.title().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await type(ui.title(), value);
  ui.title().blur();
  expect(get(entities)[0].name).toBe(value);
  const switching = drainPendingCommit(true);
  first.resolve(new Response('Rejected', { status: 422 }));
  await switching;
  await flushPendingWrites();
  expect(patch.mock.calls.map(([, change]) => change.name)).toEqual(['First', value]);
  expect(ui.title()).toHaveValue(value);
  expect(ui.queryByRole('alert')).toBeNull();
});

it('clearing a pending title waits for the valid rename and retains it on refusal', async () => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  patch.mockReturnValueOnce(first.promise);
  await type(ui.title(), 'First');
  ui.title().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await type(ui.title(), '   ');
  await fireEvent.keyDown(ui.title(), { key: 'Enter' });
  expect(ui.title()).toHaveValue('First');
  const switching = drainPendingCommit(true);
  first.resolve(failure());
  await expect(switching).rejects.toThrow();
  await ui.retry();
  expect(ui.title()).toHaveValue('First');
  expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/a', { name: 'First', expected: { name: 'Alpha' } });
});

it('reports a different saved title received while two renames are queued', async () => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  patch.mockReturnValueOnce(first.promise);
  await type(ui.title(), 'First');
  ui.title().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await type(ui.title(), 'Second');
  ui.title().blur();
  expect(get(entities)[0].name).toBe('Second');
  await entities.applyNoteMutation({ saved: { ...get(entities)[0], name: 'Elsewhere' } });
  const switching = drainPendingCommit(true);
  patch.mockResolvedValueOnce(Response.json({ ...alpha, name: 'Elsewhere' }, { status: 409 }));
  first.resolve(Response.json({ ...alpha, name: 'First' }));
  await expect(switching).rejects.toThrow(/changed elsewhere/);
  expect(ui.title()).toHaveValue('Second');
  expect(ui.getByLabelText('Saved text')).toHaveValue('Elsewhere');
  await fireEvent.click(ui.getByRole('button', { name: 'Use saved text' }));
  await drainPendingCommit(true);
  expect(ui.title()).toHaveValue('Elsewhere');
  expect(get(entities)[0].name).toBe('Elsewhere');
});

it('does not restore a refused title when the queued body and rollback read fail', async () => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  const offline = vi.fn().mockReturnValueOnce(first.promise).mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', offline);
  await type(ui.title(), 'Rejected');
  ui.title().blur();
  await waitFor(() => expect(offline).toHaveBeenCalledOnce());
  await type(ui.body(), 'Second');
  ui.body().blur();
  first.resolve(new Response('Rejected', { status: 422 }));
  await expect(flushPendingWrites()).rejects.toThrow();
  expect(ui.getAllByRole('button', { name: 'Retry' })).toHaveLength(2);
  await fireEvent.keyDown(ui.title(), { key: 'Escape' });
  await fireEvent.keyDown(ui.body(), { key: 'Escape' });
  expect(get(entities)[0]).toEqual(alpha);
  await flushPendingWrites();
});

it.each([false, true])('Escape after a refusal never sends the cancelled body with a sibling (second refusal: %s)', async again => {
  const ui = openAlpha();
  const body = Promise.withResolvers<Response>();
  const rename = Promise.withResolvers<Response>();
  patch.mockReturnValueOnce(body.promise).mockReturnValueOnce(rename.promise);
  const original = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
    ? Promise.reject(new Error('Refresh unavailable')) : original(url, init));
  await type(ui.body(), 'Cancelled');
  await type(ui.title(), 'Renamed');
  ui.title().blur();
  body.resolve(failure());
  await ui.retry();
  const renamed = { ...alpha, name: 'Renamed' };
  if (again) {
    patch.mockResolvedValueOnce(failure());
    await type(ui.body(), 'Cancelled twice');
    ui.body().blur();
    rename.resolve(Response.json(renamed));
    await expect(flushPendingWrites()).rejects.toThrow();
    await ui.retry();
  }
  await fireEvent.keyDown(ui.body(), { key: 'Escape' });
  expect.soft(ui.body()).toHaveValue('Mill');
  const synopsis = ui.container.querySelector<HTMLTextAreaElement>('[data-field="synopsis"] textarea')!;
  await type(synopsis, 'North');
  synopsis.blur();
  rename.resolve(Response.json(renamed));
  await drainPendingCommit(true);
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Mill', synopsis: 'North' }, expected: { data: { synopsis: 'Upstream' } } });
});

it.each([true, ' TrU\t', ' Y ', 'ye', 'on', 1])('saves a note folder body as an entity (isFolder: %s)', async isFolder => {
  const folder = { ...note, data: { ...note.data, isFolder } };
  const original = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
    ? Promise.resolve(Response.json([folder])) : original(url, init));
  await entities.load();
  patch.mockImplementation(async (url, change) => url === '/api/entities/n'
    ? Response.json({ ...folder, ...change }) : new Response(null, { status: 404 }));
  const ui = render(EntityDetail, { entityId: 'n', initialMode: 'edit' });
  const body = ui.container.querySelector<HTMLTextAreaElement>('[data-field="body"] textarea')!;
  await type(body, 'Folder notes');
  body.blur();
  await flushPendingWrites().catch(() => {});
  expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/n', { data: { body: 'Folder notes', isFolder }, expected: { data: { body: 'Original' } } });
  expect(get(entities)[0].data.body).toBe('Folder notes');
  expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('offers Retry, not a conflict, when only One of three queued edits succeeds', async () => {
  const ui = openAlpha();
  const one = Promise.withResolvers<Response>();
  const saved = { ...alpha, data: { ...alpha.data, body: 'One' } };
  const original = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
    ? Promise.resolve(Response.json([saved])) : original(url, init));
  patch.mockReturnValueOnce(one.promise).mockResolvedValueOnce(failure()).mockResolvedValueOnce(failure());
  for (const text of ['One', 'Two', 'Three']) {
    await type(ui.body(), text);
    ui.body().blur();
  }
  one.resolve(Response.json(saved));
  await expect(flushPendingWrites()).rejects.toThrow();
  expect(ui.queryByText(/changed elsewhere/)).toBeNull();
  expect(ui.body()).toHaveValue('Three');
  await fireEvent.click(await ui.retry());
  await flushPendingWrites();
  expect(patch.mock.calls.map(([, change]) => change.data?.body)).toEqual(['One', 'Two', 'Three', 'Three']);
});

it('updates a comparison when Notes saves again before Use saved text', async () => {
  patch.mockResolvedValueOnce(Response.json({ ...note, data: { body: 'Second' } }, { status: 409 }));
  const ui = await attachedNote();
  expect(await ui.findByLabelText('Saved text')).toHaveValue('Second');
  const saved = { ...get(entities).find(e => e.id === 'n')!, data: { body: 'Third' } };
  await entities.applyNoteMutation({ saved });
  await waitFor(() => expect(ui.getByLabelText('Saved text')).toHaveValue('Third'));
  expect(ui.getByRole('alert')).toHaveTextContent(/changed again/i);
  await fireEvent.click(ui.getByRole('button', { name: 'Use saved text' }));
  await drainPendingCommit(true);
  expect(ui.getByPlaceholderText('Write the note…')).toHaveValue('Third');
  expect(patch).toHaveBeenCalledOnce();
});

it('on a conflicting Done retry shows the server message and opens only the saved character', async () => {
  const onDraftSaved = vi.fn();
  const message = 'This character was already saved and has changed since. Open the saved character to review your changes.';
  let savedId: string | undefined;
  const create = vi.spyOn(entities, 'createEntity').mockRejectedValueOnce(new Error('Lost response'))
    .mockImplementationOnce(async (_, __, options) => {
      savedId = options?.draftId;
      throw Object.assign(new Error(message), { name: 'CharacterDraftConflict', characterId: savedId });
    });
  try {
    const ui = render(EntityDetail, { entityId: null, characterDraft: true, onDraftSaved });
    const done = ui.getByRole('button', { name: 'Done editing' });
    await fireEvent.click(done);
    expect(await ui.findByRole('alert')).toHaveTextContent('Try Done again');
    expect(ui.queryByRole('button', { name: 'Open saved character' })).toBeNull();
    await fireEvent.click(done);
    expect(ui.getByRole('alert')).toHaveTextContent(message);
    expect(onDraftSaved).not.toHaveBeenCalled();
    const original = fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
      ? Promise.resolve(Response.json([{ id: savedId, type: 'Character', name: 'Updated', data: {} }])) : original(url, init));
    await fireEvent.click(ui.getByRole('button', { name: 'Open saved character' }));
    await waitFor(() => expect(onDraftSaved).toHaveBeenCalledOnce());
    expect(get(entities).find(e => e.id === savedId)?.name).toBe('Updated');
    expect(savedId).toBeTruthy();
    expect(onDraftSaved).toHaveBeenCalledExactlyOnceWith(savedId);
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    create.mockRestore();
  }
});

it('keeps both outside versions when a title and a body change underneath queued edits', async () => {
  const ui = openAlpha();
  const first = Promise.withResolvers<Response>();
  const saved = { ...get(entities)[0], name: 'Their title', data: { ...alpha.data, body: 'Their body' } };
  patch.mockReturnValueOnce(first.promise).mockImplementation(async () => Response.json(saved, { status: 409 }));
  await type(ui.title(), 'My title');
  await type(ui.body(), 'My body');
  ui.body().blur();
  await waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await entities.applyNoteMutation({ saved });
  expect(get(entities)[0]).toMatchObject({ name: 'My title', data: { body: 'My body' } });
  const switching = drainPendingCommit(true);
  first.resolve(Response.json(saved, { status: 409 }));
  await expect(switching).rejects.toThrow(/changed elsewhere/);
  expect(ui.getAllByLabelText('Saved text').map(el => (el as HTMLInputElement).value))
    .toEqual(['Their title', 'Their body']);
  await fireEvent.click(ui.getAllByRole('button', { name: 'Use saved text' })[0]);
  await expect(flushPendingWrites()).rejects.toThrow(/Account/);
  expect(get(failedWrites)).toHaveLength(1);
  await fireEvent.click(ui.getByRole('button', { name: 'Use saved text' }));
  await drainPendingCommit(true);
  await flushPendingWrites();
  expect(entities.confirmed('a')).toMatchObject(saved);
});

it.each(['title', 'body'] as const)('Escape shows the confirmed %s rather than another editor’s unconfirmed change', async key => {
  const ui = openAlpha();
  const held = Promise.withResolvers<Response>();
  patch.mockReturnValueOnce(held.promise);
  const request = entities.updateEntity('a', { name: 'Pending', data: { ...alpha.data, body: 'Pending' } });
  await type(ui[key](), 'Undo');
  await fireEvent.keyDown(ui[key](), { key: 'Escape' });
  expect.soft(ui[key]()).toHaveValue(key === 'title' ? alpha.name : alpha.data.body);
  expect(get(entities)[0].name).toBe('Pending');
  held.resolve(failure());
  await expect(request).rejects.toThrow();
  await drainPendingCommit(true);
  expect(patch).toHaveBeenCalledOnce();
});
