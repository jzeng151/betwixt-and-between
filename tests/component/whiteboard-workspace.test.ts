import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { worldMapStore } from '$lib/features/map/store.js';
import Whiteboard from '$lib/features/whiteboard/Whiteboard.svelte';
import { activeBoardId, boardDrafts, boardList, editBoard, loadBoard, saveBoard, flushBoards } from '$lib/features/whiteboard/store.js';
import { emptyDocument } from '$lib/features/whiteboard/model.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';

vi.mock('$lib/features/map/store.js', async () => ({
  worldMaps: (await import('svelte/store')).writable([]), worldMapStore: { loadMaps: vi.fn(async () => {}) }
}));
vi.mock('$lib/os/windows-store.js', () => ({ windowStore: { open: vi.fn() } }));

const sticky = { id: crypto.randomUUID(), type: 'sticky' as const, text: 'First', color: '#123456', x: 0, y: 0, width: 200, height: 150 };
const a = { id: crypto.randomUUID(), name: 'Clues', document: { ...emptyDocument(), elements: [sticky] }, revision: 1 };
// Element ids need only be unique within a board.
const b = { ...a, id: crypto.randomUUID(), name: 'Places' };
const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === 'PUT') return Response.json({ ...JSON.parse(init.body as string), revision: 2 });
  return Response.json(url.endsWith('/whiteboards') ? [a, b] : url.endsWith(a.id) ? a : b);
});
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', fetcher);
  activeBoardId.set(a.id);
});
afterEach(() => {
  cleanup(); boardDrafts.set({}); boardList.set([]); activeBoardId.set(null); failedWrites.set([]);
  vi.unstubAllGlobals(); fetcher.mockReset();
});
const button = (name: string) => screen.getByRole('button', { name });
const picker = () => screen.getByLabelText('Current board');
async function open() {
  render(Whiteboard);
  await screen.findByLabelText('Whiteboard canvas');
  await fireEvent.keyDown(button('sticky: First'), { key: 'Enter' });
}
async function conflict() {
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Local' } });
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 }));
  await saveBoard(a.id);
  await fireEvent.click(button('Reload saved board'));
}
async function sendToB() {
  await loadBoard(b.id);
  const target = { kind: 'entity' as const, id: crypto.randomUUID() };
  editBoard(b.id, { ...b.document, elements: [sticky, { ...sticky, id: crypto.randomUUID(), type: 'reference', target }] });
  activeBoardId.set(b.id);
  await waitFor(() => expect(picker()).toHaveValue(b.id));
}

it.each(['delete', 'reload'])('closes the %s prompt and clears the selection when Send activates a different board', async action => {
  await open();
  if (action === 'reload') await conflict();
  else await fireEvent.click(button('Delete board'));
  const confirm = button(`Confirm ${action}`);
  expect.soft(confirm.parentElement).toHaveTextContent(a.name);
  await sendToB();
  expect.soft(confirm).not.toBeInTheDocument();
  await fireEvent.keyDown(screen.getByLabelText('Whiteboard canvas'), { key: 'Delete' });
  expect(get(boardDrafts)[b.id].document.elements.map(e => e.type)).toEqual(['sticky', 'reference']);
  if (action === 'reload') expect(get(boardDrafts)[a.id]).toMatchObject({ dirty: true, conflict: true });
  await saveBoard(b.id);
});

const latest = { ...a, revision: 3, name: 'Final outline', document: { ...a.document, elements: [sticky, { ...sticky, id: crypto.randomUUID(), text: 'Second' }] } };
const deletes = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url);
async function confirmDelete() {
  await fireEvent.click(button('Delete board'));
  await fireEvent.click(button('Confirm delete'));
}

const path = `/api/whiteboards/${a.id}`;
async function openSavedBoard() {
  // PGlite restores its template from a Blob with arrayBuffer(), unlike jsdom's Blob.
  vi.stubGlobal('Blob', (await import('node:buffer')).Blob);
  const { createTestDb, seedTestUser } = await import('../helpers/test-db.js');
  const { whiteboards } = await import('../../src/lib/server/db/schema.js');
  const { GET: list } = await import('../../src/routes/api/whiteboards/+server.js');
  const { GET, PUT, DELETE } = await import('../../src/routes/api/whiteboards/[id]/+server.js');
  const { isHttpError } = await import('@sveltejs/kit');
  const db = await createTestDb(), user = await seedTestUser(db);
  await db.insert(whiteboards).values({ ...a, storyId: user.id });
  async function request(input = path, init?: RequestInit) {
    const url = new URL(input, 'http://localhost');
    const handler = input === '/api/whiteboards' ? list : init?.method === 'PUT' ? PUT : init?.method === 'DELETE' ? DELETE : GET;
    try {
      return await handler({ locals: { db, user }, url, params: { id: a.id }, request: new Request(url.href, init) } as any);
    } catch (error) {
      if (!isHttpError(error)) throw error;
      return Response.json(error.body, { status: error.status });
    }
  }
  fetcher.mockImplementation(request);
  await open();
  return request;
}

it.each(['during autosave', 'after autosave', 'after a rival save'])('uses this tab’s acknowledged revision when confirming %s', async when => {
  const request = await openSavedBoard();
  const held = Promise.withResolvers<void>();
  fetcher.mockImplementationOnce(async (url, init) => { await held.promise; return request(url, init); });
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'My edit' } });
  await fireEvent.click(button('Delete board'));
  await screen.findByText('Saving…');
  if (when === 'during autosave') await fireEvent.click(button('Confirm delete'));
  expect(deletes()).toEqual([]);
  held.resolve();
  if (when !== 'during autosave') {
    await screen.findByText('Saved');
    if (when === 'after a rival save') {
      const rival = await request(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...latest, revision: 2 }) });
      expect(rival.status).toBe(200);
    }
    await fireEvent.click(button('Confirm delete'));
  }
  await waitFor(() => expect(picker()).toBeEnabled());
  expect(deletes()).toEqual([`${path}?revision=2`]);
  if (when === 'after a rival save') {
    expect(screen.getByRole('alert')).toHaveTextContent('Delete “Final outline” and its 2 elements?');
    expect(await (await request()).json()).toMatchObject(latest);
  } else {
    expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
    expect((await request()).status).toBe(404);
  }
}, 20_000);

it('waits for a running save and requires fresh confirmation for a newer rival revision', async () => {
  await open();
  await fireEvent.change(screen.getByLabelText('Board name'), { target: { value: 'Scrap page' } });
  const save = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(save.promise).mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(Response.json(latest));
  const saving = saveBoard(a.id);
  vi.useFakeTimers();
  try {
    await confirmDelete();
    expect(deletes()).toEqual([]);
    save.resolve(Response.json({ ...a, name: 'Scrap page', revision: 2 }));
    await saving; await vi.advanceTimersByTimeAsync(0);
    expect(deletes()).toEqual([`/api/whiteboards/${a.id}?revision=2`]);
    expect(screen.getByRole('alert')).toHaveTextContent('The board changed elsewhere. Nothing was deleted.');
    expect(screen.getByRole('alert')).toHaveTextContent('Delete “Final outline” and its 2 elements?');
    expect(button('Cancel')).toHaveFocus();
    await vi.advanceTimersByTimeAsync(999);
    expect(button('Confirm delete')).toBeDisabled();
    await flushPendingWrites();
    await vi.advanceTimersByTimeAsync(1);
    fetcher.mockResolvedValueOnce(Response.json({ ok: true }));
    await fireEvent.click(button('Confirm delete'));
    await vi.advanceTimersByTimeAsync(0);
    expect(deletes()).toEqual([2, 3].map(revision => `/api/whiteboards/${a.id}?revision=${revision}`));
    expect(get(boardList)).toEqual([b]);
    expect(screen.getByText('Deleted “Final outline”.')).toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

it.each(['offline', 'timeout', 'rival save', 'lost save reply'])('includes the visible unsaved draft when checking again after %s', async mode => {
  const request = await openSavedBoard();
  if (mode === 'lost save reply') fetcher.mockImplementationOnce(async (url: string, init?: RequestInit) => {
    expect((await request(url, init)).status).toBe(200);
    throw new Error('Offline');
  });
  else fetcher.mockRejectedValueOnce(new Error('Offline'));
  await fireEvent.change(screen.getByLabelText('Board name'), { target: { value: 'Local story' } });
  await fireEvent.click(button('Duplicate element'));
  await screen.findByText('Not saved');
  await fireEvent.click(button('Delete board'));
  const warning = 'Delete “Local story” and its 2 elements? This includes unsaved changes.';
  expect.soft(button('Confirm delete').parentElement).toHaveTextContent(warning);
  if (mode === 'timeout') {
    vi.useFakeTimers();
    try {
      fetcher.mockReturnValueOnce(new Promise<Response>(() => {}));
      await fireEvent.click(button('Confirm delete'));
      await vi.advanceTimersByTimeAsync(30_000);
    } finally { vi.useRealTimers(); }
  } else {
    fetcher.mockRejectedValueOnce(new Error('Offline'));
    await fireEvent.click(button('Confirm delete'));
  }
  if (mode === 'rival save') {
    const document = { ...a.document, elements: [{ ...sticky, text: 'Rival edit' }] };
    const rival = await request(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...a, document }) });
    expect(rival.status).toBe(200);
  }
  await fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
  const confirm = await screen.findByRole('button', { name: 'Confirm delete' });
  expect(confirm.parentElement).toHaveTextContent(warning);
  // A higher revision may be this tab's own save whose reply was lost.
  expect(confirm.parentElement).not.toHaveTextContent('changed elsewhere');
  if (mode === 'rival save') expect(confirm.parentElement).toHaveTextContent('A newer version is saved as “Clues” with 1 element.');
  else if (mode === 'lost save reply') expect(confirm.parentElement).toHaveTextContent('A newer version is saved as “Local story” with 2 elements.');
  else expect(confirm.parentElement).not.toHaveTextContent('A newer version');
  expect(get(boardDrafts)[a.id]).toMatchObject({ dirty: true, name: 'Local story' });
  expect(get(boardDrafts)[a.id].document.elements).toHaveLength(2);
  expect((await request()).status).toBe(200);
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });
  await fireEvent.click(confirm);
  await waitFor(() => expect(get(boardDrafts)[a.id]).toBeUndefined());
  expect((await request()).status).toBe(404);
}, 20_000);

it('rechecks a failed conflict read without deleting or clearing failed drafts on Cancel', async () => {
  await open();
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Local text' } });
  fetcher.mockRejectedValueOnce(new Error('Offline'));
  await saveBoard(a.id);
  await waitFor(() => expect(get(failedWrites)).toHaveLength(1));
  failedWrites.update(errors => [...errors, { retryKey: `whiteboard:${b.id}`, message: 'Other draft' }]);
  const failures = get(failedWrites);
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockRejectedValueOnce(new Error('Offline'));
  await confirmDelete();
  await screen.findByText(/Couldn't check the saved board/);
  expect(button('Cancel')).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Confirm delete' })).not.toBeInTheDocument();
  fetcher.mockResolvedValueOnce(Response.json(latest));
  await fireEvent.click(button('Check again'));
  const question = (await screen.findByRole('button', { name: 'Confirm delete' })).parentElement;
  expect(question).toHaveTextContent('Delete “Clues” and its 1 element? This includes unsaved changes.');
  expect(question).toHaveTextContent('A newer version is saved as “Final outline” with 2 elements.');
  expect(deletes()).toHaveLength(1);
  await fireEvent.click(button('Cancel'));
  expect(get(failedWrites)).toEqual(failures);
  expect(screen.getByLabelText('Element text')).toHaveValue('Local text');
  expect(get(boardDrafts)[a.id]).toMatchObject({ dirty: true, revision: 1 });
});

it.each(['refused', 'cancelled', 'unanswered', 'discarded'])('resumes only pending autosaves after deletion: %s', async mode => {
  const request = await openSavedBoard();
  vi.useFakeTimers();
  try {
    await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Pending' } });
    if (mode === 'discarded') {
      fetcher.mockRejectedValueOnce(new Error('Offline'));
      await saveBoard(a.id);
      await fireEvent.click(button('Reload saved board'));
      fetcher.mockRejectedValueOnce(new Error('Offline'));
      await fireEvent.click(button('Confirm reload'));
      await vi.advanceTimersByTimeAsync(0);
      expect(get(boardDrafts)[a.id].discarded).toBe(true);
    }
    if (mode === 'unanswered') fetcher.mockReturnValueOnce(new Promise<Response>(() => {}));
    else if (mode === 'cancelled') fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockRejectedValueOnce(new Error('Offline'));
    else fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await confirmDelete();
    await vi.advanceTimersByTimeAsync(mode === 'unanswered' ? 30_000 : 0);
    await fireEvent.click(button(mode === 'cancelled' ? 'Cancel' : 'Close'));
    fetcher.mockClear();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(mode === 'discarded' ? 0 : 1);
  } finally { vi.useRealTimers(); }
  if (mode !== 'discarded') await screen.findByText('Saved');
  const saved = await (await request()).json();
  expect(saved.document.elements[0].text).toBe(mode === 'discarded' ? 'First' : 'Pending');
}, 20_000);

it('stops waiting after 30 seconds, checks without another delete and treats 404 as gone', async () => {
  await open();
  const late = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(late.promise);
  vi.useFakeTimers();
  try {
    await confirmDelete();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(picker()).toBeDisabled();
    await vi.advanceTimersByTimeAsync(1);
    expect(picker()).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't confirm the deletion");
    expect(button('Close')).toBeEnabled();
    await flushPendingWrites();
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await fireEvent.click(button('Check again'));
    await vi.advanceTimersByTimeAsync(0);
    expect(deletes()).toHaveLength(1);
    expect(get(boardList)).toEqual([b]);
    expect(get(boardDrafts)[a.id]).toBeUndefined();
  } finally { late.resolve(Response.json({ ok: true })); vi.useRealTimers(); }
});

it('counts the unsaved elements and retires only that draft on a delete 404', async () => {
  await open();
  await loadBoard(b.id);
  editBoard(b.id, b.document, 'Other draft');
  fetcher.mockRejectedValueOnce(new Error('Offline'));
  await saveBoard(b.id);
  const other = get(boardDrafts)[b.id];
  expect(other).toMatchObject({ name: 'Other draft', dirty: true });
  await fireEvent.click(button('Delete element'));
  await fireEvent.click(button('Delete board'));
  expect(screen.getByRole('alert')).toHaveTextContent('Delete “Clues” and its 0 elements?');
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await fireEvent.click(button('Confirm delete'));
  await waitFor(() => expect(get(boardList)).toEqual([b]));
  expect(deletes()).toEqual([`/api/whiteboards/${a.id}?revision=1`]);
  expect(get(boardDrafts)[a.id]).toBeUndefined();
  expect(get(boardDrafts)[b.id]).toEqual(other);
  await saveBoard(b.id);
  await flushPendingWrites();
});

it.each(['name', 'text'])('retires the question when the local %s changes', async field => {
  const request = await openSavedBoard();
  await fireEvent.click(button('Delete board'));
  expect(button('Confirm delete')).toBeEnabled();
  const change = { target: { value: 'Written after the question' } };
  if (field === 'name') await fireEvent.change(screen.getByLabelText('Board name'), change);
  else await fireEvent.input(screen.getByLabelText('Element text'), change);
  expect(screen.queryByRole('button', { name: 'Confirm delete' })).not.toBeInTheDocument();
  await saveBoard(a.id);
  expect(deletes()).toHaveLength(0);
  expect((await (await request()).json()).revision).toBe(2);
}, 20_000);

it('closes a discard question once Retry save succeeds without reloading the draft', async () => {
  await open();
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Keep this draft' } });
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Offline' }, { status: 503 }));
  await saveBoard(a.id);
  await fireEvent.click(button('Reload saved board'));
  expect(button('Confirm reload')).toBeEnabled();
  await fireEvent.click(button('Retry save'));
  await screen.findByText('Saved');
  expect(screen.queryByText(/Discard your draft/)).not.toBeInTheDocument();
  expect(screen.getByLabelText('Element text')).toHaveValue('Keep this draft');
  expect(fetcher.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2);
});

it('keeps the destination active when the initial board finishes loading late', async () => {
  const late = Promise.withResolvers<Response>();
  fetcher.mockResolvedValueOnce(Response.json([a, b])).mockReturnValueOnce(late.promise);
  render(Whiteboard);
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(`/api/whiteboards/${a.id}`));
  await sendToB();
  late.resolve(Response.json(a));
  await waitFor(() => expect(get(boardDrafts)[a.id]).toBeDefined());
  await screen.findByLabelText('Whiteboard canvas');
  expect(picker()).toHaveValue(b.id);
  await saveBoard(b.id);
});

it('keeps Retry loading available when the list arrives after the map request failed', async () => {
  activeBoardId.set(null);
  const list = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(list.promise);
  vi.mocked(worldMapStore.loadMaps).mockRejectedValueOnce(new Error('Maps unavailable'));
  render(Whiteboard);
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/whiteboards'));
  list.resolve(Response.json([a]));
  await waitFor(() => expect(picker()).toHaveValue(a.id));
  expect(await screen.findByRole('alert')).toHaveTextContent('Maps unavailable');
  await fireEvent.click(button('Retry loading'));
  await screen.findByLabelText('Whiteboard canvas');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

const warnsOnLeave = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

it('never saves a discarded deletion after the reload fails behind another board', async () => {
  await open();
  vi.useFakeTimers();
  try {
    fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
    await fireEvent.click(button('Delete element'));
    await vi.advanceTimersByTimeAsync(500);
    expect(warnsOnLeave()).toBe(true);
    await fireEvent.click(button('Reload saved board'));
    const read = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(read.promise);
    await fireEvent.click(button('Confirm reload'));
    await fireEvent.change(picker(), { target: { value: b.id } });
    read.reject(new Error('Offline'));
    await vi.advanceTimersByTimeAsync(0);
    expect(picker()).toHaveValue(b.id);
    expect.soft(warnsOnLeave()).toBe(false);
    await expect.soft(flushPendingWrites()).resolves.toBeUndefined();
    await flushBoards();
    expect.soft(get(boardDrafts)[a.id].dirty).toBe(true);
    await fireEvent.keyDown(button('sticky: First'), { key: 'Enter' });
    await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Keep this' } });
    expect(warnsOnLeave()).toBe(true);
    fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
    await expect(flushBoards()).rejects.toThrow(/whiteboard/i);
    expect.soft(get(boardDrafts)[b.id].dirty).toBe(true);
    await expect(flushPendingWrites()).rejects.toThrow(/failed/i);
    cleanup();
    await vi.advanceTimersByTimeAsync(1000);
    await flushBoards(); await flushPendingWrites();
    const puts = fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect.soft(puts.map(([url]) => url)).toEqual([a, b, b].map(board => `/api/whiteboards/${board.id}`));
    expect(JSON.parse(puts.at(-1)![1]!.body as string).document.elements[0].text).toBe('Keep this');
    expect(warnsOnLeave()).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('closing during a confirmed reload never saves the discarded deletion', async () => {
  await open();
  await fireEvent.click(button('Delete element'));
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
  expect(await saveBoard(a.id)).toBe(false);
  await fireEvent.click(button('Reload saved board'));
  const reload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(reload.promise);
  await fireEvent.click(button('Confirm reload'));
  cleanup();
  reload.resolve(Response.json(a));
  await waitFor(() => expect(get(boardDrafts)[a.id].document.elements).toEqual([sticky]));
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
});

it('clears a failed reload message when the next reload succeeds', async () => {
  await open(); await conflict();
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Offline' }, { status: 503 }));
  await fireEvent.click(button('Confirm reload'));
  await screen.findByText(/Couldn't reload the saved board/);
  expect(screen.getByLabelText('Element text')).toBeEnabled();
  expect(button('Download draft')).toBeEnabled();
  expect(button('Retry save')).toBeEnabled();
  await fireEvent.click(button('Reload again'));
  await waitFor(() => expect(get(boardDrafts)[a.id].dirty).toBe(false));
  expect(screen.queryByText(/Couldn't reload the saved board/)).not.toBeInTheDocument();
});

it('keeps autosave off while looking around a failed discard and resumes it on a text edit', async () => {
  await open();
  const text = screen.getByLabelText('Element text');
  await fireEvent.input(text, { target: { value: 'Discard this' } });
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
  await saveBoard(a.id);
  await fireEvent.click(button('Reload saved board'));
  fetcher.mockRejectedValueOnce(new Error('Offline'));
  await fireEvent.click(button('Confirm reload'));
  await screen.findByText(/Couldn't reload the saved board/);
  await fireEvent.wheel(screen.getByLabelText('Whiteboard canvas'), { deltaY: 20 });
  await flushBoards();
  expect.soft(warnsOnLeave()).toBe(false);
  expect.soft(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  await fireEvent.input(text, { target: { value: 'Keep this' } });
  expect(warnsOnLeave()).toBe(true);
  expect(screen.queryByText(/Couldn't reload/)).not.toBeInTheDocument();
  await flushBoards();
  expect(JSON.parse(fetcher.mock.calls.at(-1)![1]!.body as string).document.elements[0].text).toBe('Keep this');
});

it('does not treat selecting an element without moving it as an edit', async () => {
  const kept = { ...sticky, id: crypto.randomUUID(), text: 'Second' };
  const both = { ...a, document: { ...a.document, elements: [sticky, kept] } };
  fetcher.mockResolvedValueOnce(Response.json([a, b])).mockResolvedValueOnce(Response.json(both));
  await open();
  await fireEvent.click(button('Delete element'));
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
  await saveBoard(a.id);
  await fireEvent.click(button('Reload saved board'));
  fetcher.mockRejectedValueOnce(new Error('Offline'));
  await fireEvent.click(button('Confirm reload'));
  await screen.findByText(/Couldn't reload the saved board/);
  const canvas = screen.getByLabelText('Whiteboard canvas');
  Object.assign(canvas, { setPointerCapture() {}, hasPointerCapture: () => false });
  const pointer = (type: string, clientX = 10) =>
    Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 10 }), { pointerId: 1 });
  const drag = async (...stops: number[]) => {
    await fireEvent(button('sticky: Second'), pointer('pointerdown'));
    for (const x of stops) await fireEvent(canvas, pointer('pointermove', x));
    await fireEvent(canvas, pointer('pointerup', stops.at(-1)));
  };
  // A pen reports pressure at the same place. A mouse can wobble back.
  await drag(10); await drag(11, 10);
  await flushBoards();
  expect.soft(get(boardDrafts)[a.id].discarded).toBe(true);
  expect.soft(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  await drag(40);
  expect(get(boardDrafts)[a.id]).toMatchObject({ discarded: false, document: { elements: [{ id: kept.id, x: 30 }] } });
  await flushBoards();
});

it('tries a failed discard once on return and allows the writer to save the visible text instead', async () => {
  await open();
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'My draft' } });
  fetcher.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }));
  await saveBoard(a.id);
  await fireEvent.click(button('Reload saved board'));
  fetcher.mockRejectedValueOnce(new Error('Offline'));
  await fireEvent.click(button('Confirm reload'));
  await fireEvent.change(picker(), { target: { value: b.id } });
  await waitFor(() => expect(screen.getByLabelText('Board name')).toHaveValue('Places'));
  fetcher.mockRejectedValueOnce(new Error('Still offline'));
  await fireEvent.change(picker(), { target: { value: a.id } });
  const reads = () => fetcher.mock.calls.filter(([url, init]) => url.endsWith(a.id) && !init?.method);
  expect(reads()).toHaveLength(3);
  await screen.findByText(/Couldn't reload the saved board/);
  expect(button('sticky: My draft')).toBeEnabled();
  expect(warnsOnLeave()).toBe(false);
  await fireEvent.click(button('Retry save'));
  await screen.findByText('Saved');
  const last = fetcher.mock.calls.at(-1)![1]!;
  expect(last.method).toBe('PUT');
  expect(JSON.parse(last.body as string)).toMatchObject({ revision: 1, document: { elements: [{ text: 'My draft' }] } });
  expect(reads()).toHaveLength(3);
});

it('does not carry a pending rename or story picker to another board', async () => {
  await open();
  await fireEvent.click(button('Add from story'));
  const name = screen.getByLabelText('Board name');
  await fireEvent.input(name, { target: { value: 'Renamed' } });
  await sendToB();
  await fireEvent.change(name, { target: { value: 'Renamed' } });
  expect.soft(get(boardDrafts)[b.id].name).toBe(b.name);
  expect(button('Add from story')).toHaveAttribute('aria-pressed', 'false');
  await saveBoard(b.id);
});

it('offers Download draft before autosave and while a conflict read is pending', async () => {
  await open();
  await fireEvent.input(screen.getByLabelText('Element text'), { target: { value: 'Local' } });
  const download = () => screen.queryByRole('button', { name: 'Download draft' });
  expect.soft(download()).toBeEnabled();
  const read = Promise.withResolvers<Response>();
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockReturnValueOnce(read.promise);
  const saving = saveBoard(a.id);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
  expect.soft(download()).toBeEnabled();
  read.resolve(Response.json(a));
  await saving;
  expect(download()).toBeEnabled();
});

it('unlocks a timed-out reload after thirty seconds and ignores a late result', async () => {
  await open(); await conflict();
  const read = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(read.promise);
  vi.useFakeTimers();
  try {
    await fireEvent.click(button('Confirm reload'));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(screen.getByLabelText('Element text')).toBeDisabled();
    await vi.advanceTimersByTimeAsync(1);
    expect.soft(screen.getByLabelText('Element text')).toBeEnabled();
    expect.soft(button('Reload again')).toBeEnabled();
    expect.soft(screen.queryByText(/too long/i)).toBeInTheDocument();
    read.resolve(Response.json(a));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(boardDrafts)[a.id]).toMatchObject({ dirty: true, document: { elements: [{ text: 'Local' }] } });
  } finally { vi.useRealTimers(); }
  await fireEvent.click(button('Reload again'));
  await screen.findByText('Reloaded “Clues”.');
});

it('only locks the reloading board when Send opens another board', async () => {
  await open(); await conflict();
  const read = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(read.promise);
  await fireEvent.click(button('Confirm reload'));
  expect.soft(picker()).toBeEnabled();
  await sendToB();
  await fireEvent.keyDown(button('sticky: First'), { key: 'Enter' });
  const text = screen.getByLabelText('Element text');
  expect.soft(text).toBeEnabled();
  await fireEvent.input(text, { target: { value: 'Still writing' } });
  read.resolve(Response.json(a));
  await waitFor(() => expect(get(boardDrafts)[a.id].dirty).toBe(false));
  expect(get(boardDrafts)[b.id].document.elements[0].text).toBe('Still writing');
  await saveBoard(b.id);
});

it('blocks editing during confirmed reload and unlocks on success', async () => {
  await open(); await conflict();
  const reload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(reload.promise);
  await fireEvent.click(button('Confirm reload'));
  expect.soft(screen.getByLabelText('Element text')).toBeDisabled();
  expect.soft(screen.getByLabelText('Board name')).toBeDisabled();
  expect.soft(button('Undo')).toBeDisabled();
  expect.soft(button('Connector')).toBeDisabled();
  expect.soft(screen.getByLabelText('Whiteboard canvas').parentElement?.inert).toBe(true);
  reload.resolve(Response.json(a));
  await screen.findByText('Reloaded “Clues”.');
  expect(get(boardDrafts)[a.id].dirty).toBe(false);
  await fireEvent.keyDown(button('sticky: First'), { key: 'Enter' });
  expect(screen.getByLabelText('Element text')).toBeEnabled();
});

it('saves typing and canvas edits made while the image is uploading', async () => {
  await open();
  const upload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(upload.promise);
  await fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['png'], 'photo.png')] } });
  expect.soft(screen.queryByText('Saved')).not.toBeInTheDocument();
  const text = screen.getByLabelText('Element text');
  expect(text).toBeEnabled();
  await fireEvent.input(text, { target: { value: 'New paragraph' } });
  expect.soft(button('Undo')).toBeEnabled();
  expect.soft(button('Connector')).toBeEnabled();
  const canvas = screen.getByLabelText('Whiteboard canvas');
  await fireEvent.keyDown(canvas, { key: 'ArrowRight' });
  await fireEvent.change(screen.getByLabelText('Element width'), { target: { value: '333' } });
  upload.resolve(Response.json({ url: `/api/maps/file/${crypto.randomUUID()}_1790395600000.png`, width: 40, height: 20 }));
  await screen.findByLabelText('image: photo.png');
  await saveBoard(a.id);
  await screen.findByText('Saved');
  const put = fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
  expect(JSON.parse(put[1]!.body as string).document.elements).toMatchObject([
    { type: 'sticky', text: 'New paragraph', x: 10, width: 333 }, { type: 'image' }
  ]);
});

it.each(['drag', 'resize'])('keeps a %s that spans image arrival and undoes just the gesture', async mode => {
  await open();
  const upload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(upload.promise);
  await fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['png'], 'photo.png')] } });
  const canvas = screen.getByLabelText('Whiteboard canvas');
  Object.assign(canvas, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
  const target = mode === 'drag' ? button('sticky: First') : canvas.querySelector('[data-resize]')!;
  await fireEvent.pointerDown(target, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
  await fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 50, clientY: 10 });
  upload.resolve(Response.json({ url: `/api/maps/file/${crypto.randomUUID()}_1790395600000.png`, width: 40, height: 20 }));
  await waitFor(() => expect(get(boardDrafts)[a.id].document.elements).toHaveLength(2));
  await fireEvent.pointerUp(canvas, { pointerId: 1 });
  expect(get(boardDrafts)[a.id].document.elements).toMatchObject([mode === 'drag' ? { x: 40 } : { width: 240 }, { type: 'image' }]);
  await fireEvent.click(button('Undo'));
  expect(get(boardDrafts)[a.id].document.elements).toMatchObject([sticky, { type: 'image' }]);
  await saveBoard(a.id);
});

it('can connect, undo and redo while an upload is pending, even if the destination changes', async () => {
  const second = { ...sticky, id: crypto.randomUUID(), text: 'Second', x: 300 };
  fetcher.mockResolvedValueOnce(Response.json([a, b])).mockResolvedValueOnce(Response.json({
    ...a, document: { ...a.document, elements: [sticky, second] }
  }));
  await open();
  const upload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(upload.promise);
  await fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['png'], 'photo.png')] } });
  await fireEvent.click(button('Connector'));
  await fireEvent.keyDown(button('sticky: First'), { key: 'Enter' });
  await fireEvent.keyDown(button('sticky: Second'), { key: 'Enter' });
  const elements = () => get(boardDrafts)[a.id].document.elements;
  expect(elements().at(-1)).toMatchObject({ type: 'connector', fromId: sticky.id, toId: second.id });
  await fireEvent.click(button('Undo'));
  expect(elements()).toHaveLength(2);
  await fireEvent.click(button('Redo'));
  await sendToB();
  upload.resolve(Response.json({ url: `/api/maps/file/${crypto.randomUUID()}_1790395600000.png`, width: 40, height: 20 }));
  await waitFor(() => expect(elements().map(e => e.type)).toEqual(['sticky', 'sticky', 'connector', 'image']));
  expect(get(boardDrafts)[b.id].document.elements.map(e => e.type)).toEqual(['sticky', 'reference']);
  await Promise.all([saveBoard(a.id), saveBoard(b.id)]);
});
