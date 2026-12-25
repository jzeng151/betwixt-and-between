import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import EntityLink from '$lib/components/EntityLink.svelte';
import { WIKI_NAV } from '$lib/contexts/wiki-nav.js';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';
import { drainPendingCommit, _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';

const alpha = { id: 'a', type: 'Location', name: 'Alpha', data: { body: 'Mill', synopsis: 'Upstream' } };
const beta = { id: 'b', type: 'Location', name: 'Beta', data: { body: 'Bridge' } };
const patch = vi.fn<(url: string, change: Partial<typeof alpha>) => Promise<Response>>();
const failure = () => new Response('Unavailable', { status: 503 });

beforeEach(async () => {
  patch.mockReset().mockImplementation(async (_, change) => Response.json({ ...alpha, ...change }));
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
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
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Waterwheel', synopsis: 'Upstream' } });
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
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Waterwheel', synopsis: 'Upstream' } });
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
  release(Response.json({ ...alpha, data: { body: 'First' } }));
  const retry = await ui.retry();
  expect.soft(ui.body()).toHaveValue('Second');
  await fireEvent.click(retry);
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { data: { body: 'Second', synopsis: 'Upstream' } });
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
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { name: 'Alpha Keep' });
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
  expect(patch).toHaveBeenLastCalledWith('/api/entities/a', { name: 'Alpha Keep' });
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
  expect(patch).toHaveBeenCalledExactlyOnceWith(`/api/entities/${id}`, { name: 'Mara North' });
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
  expect(get(entities)[0].data.body).toBe('New wheel');
  await type(ui.body(), 'New wheel!');
  await type(ui.body(), 'New wheel');
  ui.body().blur();
  expect.soft(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  expect.soft(get(failedWrites)).toHaveLength(1);
  const retry = await ui.retry();
  vi.stubGlobal('fetch', online);
  await fireEvent.click(retry);
  await waitFor(() => expect(patch).toHaveBeenCalledExactlyOnceWith('/api/entities/a', {
    data: { body: 'New wheel', synopsis: 'Upstream' }
  }));
  await waitFor(() => expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true));
  expect(get(failedWrites)).toEqual([]);
});
