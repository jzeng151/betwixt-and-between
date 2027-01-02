import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { entities } from '$lib/stores/entities.js';
import Notes from '$lib/components/apps/Notes.svelte';
import { notesStore } from '$lib/stores/notes.js';

const folders = [
  { id: 'drafts', name: 'Drafts', position: 0, parentId: null },
  { id: 'research', name: 'Research', position: 1, parentId: null }
];
let saved: { id: string; name: string; data: { body: string }; parentId: string; position: number };
let failSave: boolean;
let writes: string[];

beforeEach(() => {
  saved = { id: 'note', name: 'Opening', data: { body: 'Original' }, parentId: 'drafts', position: 0 };
  failSave = false;
  writes = [];
  notesStore.drafts.clear();
  notesStore.entries.set([]);
  notesStore.saveState.set('saved');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/entities/note' && init?.method === 'PATCH') {
      saved = { ...saved, ...JSON.parse(init.body as string) };
      return Response.json({ ...saved, type: 'Note' });
    }
    if (init?.method === 'PATCH') {
      const draft = JSON.parse(init.body as string);
      writes.push(draft.body);
      if (failSave) return new Response('', { status: 500 });
      saved = { ...saved, name: draft.name?.trim() ?? saved.name, data: { body: draft.body ?? saved.data.body } };
      return Response.json(saved);
    }
    if (url === '/api/notes/entries/note') return Response.json(saved);
    if (url === '/api/notes/folders/drafts') return Response.json({ notes: [saved.id], folders: [], others: [] });
    return Response.json(url.includes('/folders') ? folders : url.includes('folderId=research') ? [] : [saved]);
  }));
});

afterEach(async () => {
  cleanup();
  failSave = false;
  await notesStore.flushDrafts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openNote() {
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await fireEvent.click(await ui.findByText('Opening'));
  return ui;
}

it('keeps the space between title words when autosave finishes during a pause', async () => {
  const ui = await openNote();
  const title = ui.getByPlaceholderText('Entry title') as HTMLInputElement;
  title.focus();
  await fireEvent.input(title, { target: { value: 'First ' } });
  await notesStore.flushDrafts();
  await tick();
  await fireEvent.input(title, { target: { value: title.value + 'chapter' } });
  await notesStore.flushDrafts();
  expect(saved.name).toBe('First chapter');
});

it('refreshes the open note after an edit in entity details', async () => {
  const ui = await openNote();
  await entities.updateEntity('note', { data: { body: 'Edited elsewhere' } });
  await waitFor(() => expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Edited elsewhere'));
});

it('keeps a draft title and does not send the older body over an entity edit', async () => {
  const ui = await openNote();
  const title = ui.getByPlaceholderText('Entry title');
  await fireEvent.input(title, { target: { value: 'Local title' } });
  await entities.updateEntity('note', { data: { body: 'Edited elsewhere' } });
  await notesStore.loadEntries();
  expect(title).toHaveValue('Local title');
  await notesStore.flushDrafts();
  expect(saved).toMatchObject({ name: 'Local title', data: { body: 'Edited elsewhere' } });
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Edited elsewhere');
});

it('does not resubmit a saved title when the body changes mid-save', async () => {
  const ui = await openNote();
  const patches: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(init.body as string));
      await held;
    }
    return normalFetch(url, init);
  });
  await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: 'New' } });
  const saving = notesStore.flushDrafts();
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Next' } });
  release();
  await saving;
  expect(patches).toEqual([{ name: 'New', expectedName: 'Opening' }, { body: 'Next', expectedBody: 'Original' }]);
});

it('keeps typing in a newly listed note when its creation refresh finishes', async () => {
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await ui.findByText('Opening');
  const create = vi.spyOn(notesStore, 'createEntry');
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      saved = { ...saved, id: 'new', name: 'Untitled', data: { body: '' } };
      return Response.json(saved);
    }
    if (String(url) === '/api/entities') await held;
    return normalFetch(url, init);
  });
  await fireEvent.click(ui.getByTitle('New note'));
  try {
    await fireEvent.click(await ui.findByText('Untitled'));
    await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'First paragraph' } });
    const saving = notesStore.flushDrafts();
    await waitFor(() => expect(saved.data.body).toBe('First paragraph'));
    release();
    await Promise.all([create.mock.results[0].value, saving]);
    await tick();
    const area = ui.getByPlaceholderText('Start writing...') as HTMLTextAreaElement;
    expect(area).toHaveValue('First paragraph');
    await fireEvent.input(area, { target: { value: area.value + '!' } });
    await notesStore.flushDrafts();
    expect(saved.data.body).toBe('First paragraph!');
  } finally {
    release();
  }
});

it.each(['folder', 'note'])('submits one new %s at a time and allows retry after failure', async (kind) => {
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await ui.findByText('Opening');
  const isFolder = kind === 'folder';
  if (isFolder) {
    await fireEvent.click(ui.getByTitle('New folder'));
    await fireEvent.input(ui.getByLabelText('Name'), { target: { value: 'Ideas' } });
  }
  const button = isFolder ? ui.getByText('Create') : ui.getByTitle('New note');
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  const posts: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method !== 'POST') return normalFetch(url, init);
    posts.push(String(url));
    return posts.length === 1 ? pending : Response.json(isFolder
      ? { ...folders[0], id: 'ideas', name: 'Ideas' }
      : { ...saved, id: 'created', name: 'Untitled', data: { body: '' } });
  });
  await fireEvent.click(button);
  if (isFolder) await fireEvent.keyDown(ui.getByLabelText('Name'), { key: 'Enter' });
  else await fireEvent.click(button);
  release(new Response('', { status: 503 }));
  expect(posts).toHaveLength(1);
  expect(await ui.findByRole('alert')).toHaveTextContent(`Couldn't create the ${kind}`);
  if (isFolder) expect(ui.getByLabelText('Name')).toHaveValue('Ideas');
  await fireEvent.click(button);
  if (isFolder) await ui.findByRole('button', { name: 'Ideas' });
  else expect(await ui.findByPlaceholderText('Entry title')).toHaveValue('Untitled');
  expect(posts).toHaveLength(2);
  expect(ui.queryByRole('alert')).not.toBeInTheDocument();
});

describe('Notes editing', () => {
  it('saves the current draft before immediate folder navigation and provides a way back to the list', async () => {
    const ui = await openNote();
    await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Latest text' } });
    await fireEvent.click(ui.getByText('Research'));
    await waitFor(() => expect(writes).toEqual(['Latest text']));
    await fireEvent.click(ui.getByText('Drafts'));
    await fireEvent.click(await ui.findByText('Opening'));
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Latest text');
    await fireEvent.click(ui.getByText('Back to notes'));
    expect(await ui.findByTitle('New note')).toBeInTheDocument();
    await fireEvent.click(ui.getByText('Opening'));
    await fireEvent.click(ui.getByText('Drafts'));
    expect(await ui.findByTitle('New note')).toBeInTheDocument();
    expect(ui.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('keeps the editor and draft on failure, including after closing and reopening Notes', async () => {
    let ui = await openNote();
    failSave = true;
    await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Keep this' } });
    const flush = vi.spyOn(notesStore, 'flushDrafts');
    await fireEvent.click(ui.getByText('Research'));
    expect(await flush.mock.results[0].value).toBe(false);
    await tick();
    expect(ui.getByText('Retry saving')).toBeInTheDocument();
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Keep this');
    cleanup();
    await notesStore.flushDrafts();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    ui = render(Notes);
    await ui.findByText('Retry saving');
    await fireEvent.click(ui.getByText('Drafts'));
    await fireEvent.click(await ui.findByText('Opening'));
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Keep this');
    failSave = false;
    await fireEvent.click(ui.getByText('Retry saving'));
    await waitFor(() => expect(saved.data.body).toBe('Keep this'));
    await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
    await fireEvent.click(ui.getByText('Drafts'));
    await fireEvent.click(await ui.findByText('Opening'));
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Keep this');
  });

  it('flushes edits on unmount and saves an intentionally emptied body', async () => {
    const ui = await openNote();
    await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: '' } });
    cleanup();
    await notesStore.flushDrafts();
    expect(writes).toEqual(['']);
    expect(saved.data.body).toBe('');
  });

  it('serializes a newer draft behind an in-flight save', async () => {
    let finish!: () => void;
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockImplementationOnce(async () => {
      await first;
      return Response.json({ ...saved, data: { body: 'First' } });
    });
    notesStore.editDraft('note', { name: 'Opening', body: 'First' });
    const saving = notesStore.flushDrafts();
    notesStore.editDraft('note', { name: 'Opening', body: 'Second' });
    finish();
    await saving;
    expect(writes).toEqual(['Second']);
    expect(saved.data.body).toBe('Second');
    expect(notesStore.drafts.size).toBe(0);
  });

  it('shows a failed load and retries it', async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error('offline'));
    const ui = render(Notes);
    await fireEvent.click(await ui.findByText('Retry loading'));
    await waitFor(() => expect(ui.queryByText('Retry loading')).not.toBeInTheDocument());
    expect(ui.getByText('Drafts')).toBeInTheDocument();
  });
});

it('saves an unrelated note even when a retained draft fails, and clears a locally deleted draft', async () => {
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith('/missing')) {
      return new Response('', { status: init?.method === 'DELETE' ? 200 : 404 });
    }
    return normalFetch(url, init);
  });
  notesStore.editDraft('missing', { name: 'Gone', body: 'Retain for recovery' });
  expect(await notesStore.flushDrafts('missing')).toBe(false);
  const ui = await openNote();
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Independent save' } });
  await fireEvent.click(ui.getByText('Research'));
  expect(await ui.findByTitle('New note')).toBeInTheDocument();
  expect(saved.data.body).toBe('Independent save');
  expect(notesStore.drafts.has('missing')).toBe(true);
  await notesStore.deleteEntry('missing');
  expect(notesStore.drafts.size).toBe(0);
  await waitFor(() => expect(ui.queryByText('Retry saving')).not.toBeInTheDocument());
});

it('waits for the unmount save before loading entries on immediate reopen', async () => {
  const ui = await openNote();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let entryReads = 0;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') await pending;
    else if (String(url).includes('/entries')) entryReads++;
    return normalFetch(url, init);
  });
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Final character!' } });
  cleanup();
  const reopened = render(Notes);
  await reopened.findByText('Drafts');
  expect(entryReads).toBe(0);
  finish();
  await fireEvent.click(reopened.getByText('Drafts'));
  await fireEvent.click(await reopened.findByText('Opening'));
  expect(reopened.getByPlaceholderText('Start writing...')).toHaveValue('Final character!');
});

it('does not let a stale GET overwrite a write completed while that GET was pending', async () => {
  await notesStore.loadEntries();
  let finish!: (response: Response) => void;
  const oldRow = structuredClone(saved);
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  const loading = notesStore.loadEntries();
  await waitFor(() => expect(finish).toBeDefined());
  notesStore.editDraft('note', { name: 'Opening', body: 'Newer than GET' });
  await notesStore.flushDrafts('note');
  finish(Response.json([oldRow]));
  await loading;
  expect(get(notesStore.entries).find((entry) => entry.id === 'note')?.body).toBe('Newer than GET');
  const ui = await openNote();
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Newer than GET');
});

it('keeps the current folder error when an older folder request succeeds later', async () => {
  const ui = await openNote();
  await fireEvent.click(ui.getByText('Back to notes'));
  await ui.findByTitle('New note');
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (String(url).includes('folderId=drafts')) return new Promise<Response>((resolve) => { finish = resolve; });
    if (String(url).includes('folderId=research')) return Promise.resolve(new Response('', { status: 500 }));
    return normalFetch(url, init);
  });
  await fireEvent.click(ui.getByRole('button', { name: 'Drafts' }));
  await waitFor(() => expect(finish).toBeDefined());
  await fireEvent.click(ui.getByText('Research'));
  await ui.findByText('Retry loading');
  finish(Response.json([saved]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ui.getByText('Retry loading')).toBeInTheDocument();
});


it.each(['note', 'folder'])('keeps a remotely deleted %s accessible after reopening so its draft can be recovered', async (deleted) => {
  let ui = await openNote();
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (init?.method === 'PATCH' || init?.method === 'DELETE') return Promise.resolve(new Response('', { status: 404 }));
    if (deleted === 'folder' && String(url).includes('/folders')) return Promise.resolve(Response.json([]));
    if (String(url).includes('/entries')) return Promise.resolve(Response.json([]));
    return normalFetch(url, init);
  });
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Recover this text' } });
  await notesStore.flushDrafts();
  cleanup();
  await notesStore.flushDrafts();
  const loadFolders = vi.spyOn(notesStore, 'loadFolders');
  const loadEntries = vi.spyOn(notesStore, 'loadEntries');
  ui = render(Notes);
  await Promise.all([loadFolders.mock.results[0].value, loadEntries.mock.results[0].value]);
  await tick();
  expect(ui.getByText('Recover draft of Opening')).toBeInTheDocument();
  await fireEvent.click(ui.getByText('Drafts'));
  await loadEntries.mock.results[1].value;
  await tick();
  await fireEvent.click(ui.getByText('Opening'));
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Recover this text');
  if (deleted === 'folder') await notesStore.deleteFolder('drafts');
  else await notesStore.deleteEntry('note');
  expect(notesStore.drafts.size).toBe(0);
  expect(get(notesStore.saveState)).toBe('saved');
  vi.mocked(fetch).mockImplementation(normalFetch);
});

it('does not create a context-menu note after its folder navigation is superseded', async () => {
  const ui = await openNote();
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (String(url).includes('folderId=drafts')) return new Promise<Response>((resolve) => { finish = resolve; });
    return normalFetch(url, init);
  });
  await fireEvent.contextMenu(ui.getByRole('button', { name: 'Drafts' }));
  await fireEvent.click(ui.getByRole('menuitem', { name: 'New Note...' }));
  await waitFor(() => expect(finish).toBeDefined());
  await fireEvent.click(ui.getByRole('button', { name: 'Research' }));
  finish(Response.json([saved]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  expect(ui.getByTitle('New note')).toBeInTheDocument();
  expect(ui.queryByPlaceholderText('Start writing...')).not.toBeInTheDocument();
});


it('keeps the current folder visible when creating a note in the previous folder finishes later', async () => {
  const ui = await openNote();
  await fireEvent.click(ui.getByText('Back to notes'));
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (init?.method === 'POST') return new Promise<Response>((resolve) => { finish = resolve; });
    return normalFetch(url, init);
  });
  await fireEvent.click(await ui.findByTitle('New note'));
  await waitFor(() => expect(finish).toBeDefined());
  await fireEvent.click(ui.getByRole('button', { name: 'Research' }));
  saved = { ...saved, id: 'created', name: 'Untitled' };
  finish(Response.json(saved));
  await waitFor(() => expect(get(notesStore.entries).some((entry) => entry.id === 'created')).toBe(true));
  expect(ui.queryByPlaceholderText('Start writing...')).not.toBeInTheDocument();
  expect(ui.getByTitle('New note')).toBeInTheDocument();
});


it.each([
  [undefined, 'drafts'],
  ['drafts', undefined],
  ['drafts', 'drafts']
])('ignores an older %s load after a newer %s load completes', async (olderFolder, newerFolder) => {
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  const older = notesStore.loadEntries(olderFolder);
  await waitFor(() => expect(finish).toBeDefined());
  saved = { ...saved, name: 'New server title' };
  await notesStore.loadEntries(newerFolder);
  finish(Response.json([{ ...saved, name: 'Stale server title' }]));
  await older;
  expect(get(notesStore.entries).find((entry) => entry.id === 'note')?.name).toBe('New server title');
});

it.each(['entry', 'folder'])('does not restore an error when a save retry fails after %s deletion', async (target) => {
  await notesStore.loadFolders();
  await notesStore.loadEntries();
  notesStore.editDraft('note', { name: 'Opening', body: 'Pending deletion' });
  let finishDelete!: (response: Response) => void;
  let finishRetry!: (response: Response) => void;
  let patches = 0;
  vi.mocked(fetch).mockImplementation((_url, init) => {
    if (String(_url).endsWith('/api/entities')) return Promise.resolve(Response.json([]));
    if (init?.method === 'DELETE') return new Promise<Response>((resolve) => { finishDelete = resolve; });
    if (++patches === 1) return Promise.resolve(new Response('', { status: 500 }));
    return new Promise<Response>((resolve) => { finishRetry = resolve; });
  });
  const deleting = target === 'entry' ? notesStore.deleteEntry('note') : notesStore.deleteFolder('drafts');
  await waitFor(() => expect(finishDelete).toBeDefined());
  const retry = notesStore.flushDrafts();
  await waitFor(() => expect(finishRetry).toBeDefined());
  finishDelete(new Response('', { status: 200 }));
  await deleting;
  finishRetry(new Response('', { status: 404 }));
  await retry;
  expect(notesStore.drafts.size).toBe(0);
  expect(get(notesStore.saveState)).toBe('saved');
});

it.each(['folder switch', 'context menu', 'new note'])('a background refresh does not cancel a pending %s', async (action) => {
  const ui = await openNote();
  const direct = action === 'new note';
  if (direct) {
    await fireEvent.click(ui.getByText('Back to notes'));
    await ui.findByTitle('New note');
  }
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const started = vi.fn();
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if ((action === 'folder switch' && init?.method === 'PATCH') ||
        (action === 'context menu' && String(url).includes('folderId=research')) ||
        (direct && init?.method === 'POST')) {
      started();
      await pending;
    }
    if (init?.method === 'POST') {
      saved = { ...saved, id: 'created', name: 'Untitled', parentId: direct ? 'drafts' : 'research' };
      return Response.json(saved);
    }
    return normalFetch(url, init);
  });
  if (direct) await fireEvent.click(ui.getByTitle('New note'));
  else if (action === 'context menu') {
    await fireEvent.contextMenu(ui.getByText('Research'));
    await fireEvent.click(ui.getByRole('menuitem', { name: 'New Note...' }));
  } else {
    await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: 'Save first' } });
    await fireEvent.click(ui.getByText('Research'));
  }
  await waitFor(() => expect(started).toHaveBeenCalledOnce());
  notesStore.invalidateEntries();
  release();
  if (action === 'folder switch') {
    await ui.findByTitle('New note');
    expect(ui.getByRole('button', { name: 'Research' })).toHaveClass('selected');
  } else {
    await waitFor(() => expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Untitled'));
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  }
});

it('refreshes the saved body under a failed title draft before retry', async () => {
  const ui = await openNote();
  failSave = true;
  await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: 'My new title' } });
  expect(await notesStore.flushDrafts()).toBe(false);
  const reload = vi.spyOn(notesStore, 'loadEntries');
  await entities.updateEntity('note', { data: { body: 'New saved text' } });
  await reload.mock.results[0].value;
  await tick();
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('My new title');
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('New saved text');
  expect(ui.getByText('Retry saving')).toBeVisible();
});

it.each(['Use saved text', 'Save my draft'])('keeps both versions after a failed draft collides with a detail save: %s', async (choice) => {
  const ui = await openNote();
  failSave = true;
  const editor = ui.getByPlaceholderText('Start writing...');
  await fireEvent.input(editor, { target: { value: 'My draft' } });
  expect(await notesStore.flushDrafts()).toBe(false);
  const reload = vi.spyOn(notesStore, 'loadEntries');
  await entities.updateEntity('note', { data: { body: 'From details' } });
  await reload.mock.results[0].value;
  failSave = false;
  const flushed = await notesStore.flushDrafts();
  expect(saved.data.body).toBe('From details');
  expect(flushed).toBe(false);
  expect(writes).toEqual(['My draft']);
  expect(editor).toHaveValue('My draft');
  expect(ui.getByLabelText('Saved text')).toHaveValue('From details');
  await fireEvent.input(editor, { target: { value: 'Revised draft' } });
  await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: 'Keep this title' } });
  expect(await notesStore.flushDrafts()).toBe(false);
  await fireEvent.click(ui.getByRole('button', { name: choice }));
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
  const expected = choice === 'Use saved text' ? 'From details' : 'Revised draft';
  expect(saved).toMatchObject({ name: 'Keep this title', data: { body: expected } });
  expect(editor).toHaveValue(expected);
  expect(ui.queryByLabelText('Saved text')).toBeNull();
  expect(await notesStore.flushDrafts()).toBe(true);
});

it('offers both texts when a saved edit beats the background refresh to the server', async () => {
  const ui = await openNote();
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Unsent' } });
  saved = { ...saved, data: { body: 'New version' } };
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  expect(await notesStore.flushDrafts()).toBe(false);
  const patch = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PATCH');
  expect(JSON.parse(patch![1]!.body as string)).toEqual({ body: 'Unsent', expectedBody: 'Original' });
  await tick();
  expect(ui.getByLabelText('Saved text')).toHaveValue('New version');
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Unsent');
  cleanup();
  expect(await notesStore.flushDrafts()).toBe(false);
  const reopened = render(Notes);
  await fireEvent.click(await reopened.findByText('Review changes to Opening'));
  expect(reopened.getByPlaceholderText('Start writing...')).toHaveValue('Unsent');
  await fireEvent.click(reopened.getByText('Use saved text'));
  await waitFor(() => expect(reopened.getByPlaceholderText('Start writing...')).toHaveValue('New version'));
  expect(get(notesStore.saveState)).toBe('saved');
  expect(writes).toEqual([]);
});

it('does not steal focus when a delayed new note opens', async () => {
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await ui.findByText('Opening');
  const elsewhere = document.createElement('input');
  document.body.appendChild(elsewhere);
  let finish!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { finish = resolve; });
  vi.mocked(fetch).mockReturnValueOnce(held);
  try {
    const create = ui.getByTitle('New note');
    create.focus();
    await fireEvent.click(create);
    elsewhere.focus();
    finish(Response.json({ ...saved, id: 'new', name: 'Untitled', data: {} }));
    await ui.findByPlaceholderText('Start writing...');
    await tick();
    expect(elsewhere).toHaveFocus();
  } finally {
    elsewhere.remove();
  }
});

it.each([1, 2])('warns before deleting the folder and its %i notes', async (count) => {
  const notes = Array.from({ length: count }, (_, i) => ({ ...saved, id: `draft-${i}` }));
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (String(url).endsWith('/folders/drafts')) return Response.json({ notes: notes.map(n => n.id), folders: [], others: [] });
    return Response.json(String(url).includes('/folders') ? folders : [...notes, { ...saved, parentId: 'research' }]);
  });
  const ui = render(Notes);
  await waitFor(() => expect(get(notesStore.entries)).toHaveLength(count + 1));
  await fireEvent.contextMenu(await ui.findByText('Drafts'));
  await fireEvent.click(ui.getByRole('menuitem', { name: 'Delete' }));
  expect(await ui.findByText(`Delete "Drafts" and the ${count} ${count === 1 ? 'note' : 'notes'} inside?`)).toBeVisible();
});

// Keep event time independent of the test runner and of the autosave clock.
function chooseAt(button: HTMLElement, timeStamp: number, detail = 1) {
  const click = new MouseEvent('click', { bubbles: true, detail });
  return fireEvent(button, Object.defineProperty(click, 'timeStamp', { value: timeStamp }));
}

it('uses Untitled note for an empty title in a failed body save', async () => {
  const ui = await openNote();
  saved.name = '';
  await notesStore.loadEntries();
  failSave = true;
  notesStore.editDraft('note', { body: 'Unsaved' });
  expect(await notesStore.flushDrafts()).toBe(false);
  expect(ui.getByRole('status')).toHaveTextContent("Couldn't save the body of “Untitled note”.");
  failSave = false;
  await fireEvent.click(ui.getByText('Retry saving'));
  await waitFor(() => expect(saved.data.body).toBe('Unsaved'));
});

it('ignores all inputs for 500 ms from the accepted choice without extending the interval', async () => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'Mine', body: 'My body' });
  saved = { ...saved, name: 'Wiki title', data: { body: 'Wiki body' } };
  await notesStore.loadEntries();
  const resolve = vi.spyOn(notesStore, 'resolveConflict');
  await chooseAt(ui.getByText('Use saved text for title'), 0);
  const next = await ui.findByText('Save my draft');
  next.focus();
  await chooseAt(next, 190);
  await chooseAt(next, 499, 0);
  expect(resolve).toHaveBeenCalledOnce();
  expect(next).toHaveFocus();
  expect(writes).toEqual([]);
  await chooseAt(next, 500, 0);
  await waitFor(() => expect(saved.data.body).toBe('My body'));
  expect(resolve).toHaveBeenCalledTimes(2);
});

it('starts a new 500 ms interval in each Notes window and on selecting another note', async () => {
  const first = await openNote();
  const load = vi.spyOn(notesStore, 'loadEntries');
  const other = render(Notes, { entryId: 'note' });
  await load.mock.results[0].value;
  const [one] = get(notesStore.entries);
  const two = { ...one, id: 'two' };
  notesStore.entries.set([one, two]);
  notesStore.editDraft('note', { name: 'Mine', body: 'My body' });
  notesStore.editDraft('two', { name: 'Second title' });
  saved = { ...saved, name: 'Wiki', data: { body: 'Wiki body' } };
  notesStore.entries.set([one, two].map(row => ({ ...row, name: 'Wiki', body: 'Wiki body' })));
  await tick();
  await chooseAt(within(first.container).getByText('Use saved text for title'), 10);
  await chooseAt(await within(other.container).findByText('Use saved text'), 20);
  await waitFor(() => expect(notesStore.drafts.has('note')).toBe(false));
  await other.rerender({ entryId: 'two' });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...saved, id: 'two' }));
  await chooseAt(within(other.container).getByText('Use saved text'), 30);
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
});

it.each([
  ['title', 'title'], ['title', 'body'], ['body', 'title'], ['body', 'body']
])('keeps my %s and the saved sibling, deciding %s first', async (mine, first) => {
  const ui = await openNote();
  await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: '  My title  ' } });
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'My body' } });
  saved = { ...saved, name: 'Their title', data: { body: 'Their body' } };
  await notesStore.loadEntries();
  const action = (field: string) => field === mine ? 'Save my draft' : 'Use saved text';
  const second = first === 'title' ? 'body' : 'title';
  await chooseAt(ui.getByRole('button', { name: `${action(first)} for ${first}` }), 0);
  await waitFor(() => expect(ui.queryByLabelText(first === 'title' ? 'Saved title' : 'Saved text')).toBeNull());
  expect(await notesStore.flushDrafts()).toBe(false);
  expect(saved).toMatchObject({ name: mine === first && first === 'title' ? 'My title' : 'Their title',
    data: { body: mine === first && first === 'body' ? 'My body' : 'Their body' } });
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  await chooseAt(ui.getByRole('button', { name: action(second) }), 600);
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
  const name = mine === 'title' ? 'My title' : 'Their title';
  const body = mine === 'body' ? 'My body' : 'Their body';
  expect(saved).toMatchObject({ name, data: { body } });
  expect(writes).toHaveLength(1);
  await expect(flushPendingWrites()).resolves.toBeUndefined();
  cleanup();
  notesStore.entries.set([]);
  await notesStore.loadEntries();
  expect(get(notesStore.entries)).toMatchObject([{ name, body }]);
});

it('checks only the reviewed field, preserving sibling typing during verification', async () => {
  const ui = await openNote();
  await fireEvent.input(ui.getByPlaceholderText('Entry title'), { target: { value: '' } });
  saved.name = 'Their title';
  await notesStore.loadEntries();
  const check = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(check.promise);
  await fireEvent.click(ui.getByText('Use saved text'));
  saved.data.body = 'Their body';
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'My body' } });
  check.resolve(Response.json(saved));
  await waitFor(() => expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Their title'));
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('My body');
  expect(ui.getByLabelText('Saved text')).toHaveValue('Their body');
  expect(writes).toEqual([]);
});

it.each(['name', 'body'] as const)('autosaves just the sibling of a %s conflict after 300 ms', async field => {
  const ui = await openNote();
  vi.useFakeTimers();
  try {
    notesStore.editDraft('note', { name: '', body: 'My body' });
    if (field === 'name') saved.name = 'Elsewhere';
    else saved.data.body = 'Elsewhere';
    await notesStore.loadEntries();
    await vi.advanceTimersByTimeAsync(299);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(1);
    expect(saved).toMatchObject(field === 'name'
      ? { name: 'Elsewhere', data: { body: 'My body' } }
      : { name: '', data: { body: 'Elsewhere' } });
    expect(await notesStore.flushDrafts()).toBe(false);
    expect(writes).toHaveLength(1);
    expect(ui.getByRole('status')).toHaveTextContent('changed elsewhere');
    await fireEvent.click(ui.getByText('Save my draft'));
    await vi.advanceTimersByTimeAsync(300);
    expect(saved).toMatchObject({ name: '', data: { body: 'My body' } });
    expect(writes).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['Save my draft', 'Use saved text'])('honours %s while the body is saving', async choice => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'My title', body: 'One' });
  saved.name = 'Their title';
  await notesStore.loadEntries();
  const hold = Promise.withResolvers<void>();
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const patches: unknown[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(init.body as string));
      await hold.promise;
    }
    return normal(url, init);
  });
  const saving = notesStore.flushDrafts();
  try {
    notesStore.editDraft('note', { name: 'Revised', body: 'Two' });
    await tick();
    await fireEvent.click(ui.getByText(choice));
    expect(patches).toEqual([{ body: 'One', expectedBody: 'Original' }]);
  } finally {
    hold.resolve();
    await saving;
  }
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
  expect(patches.slice(1)).toEqual([
    { body: 'Two', expectedBody: 'One' },
    ...(choice === 'Save my draft' ? [{ name: 'Revised', expectedName: 'Their title' }] : [])
  ]);
  expect(saved).toMatchObject({ name: choice === 'Save my draft' ? 'Revised' : 'Their title', data: { body: 'Two' } });
});

it.each([422, 503])('offers Retry for the body when a Wiki rename follows a grouped %i', async status => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'My title', body: 'My body' });
  vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status }));
  expect(await notesStore.flushDrafts()).toBe(false);
  saved.name = 'Wiki title';
  await notesStore.loadEntries();
  expect(ui.getByLabelText('Saved title')).toHaveValue('Wiki title');
  await fireEvent.click(ui.getByText('Retry saving'));
  await waitFor(() => expect(saved.data.body).toBe('My body'));
  expect(saved.name).toBe('Wiki title');
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('My title');
  await fireEvent.click(ui.getByText('Use saved text'));
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
});

it.each(['name', 'body'] as const)('splits a grouped 409 once, retaining only the disputed %s', async field => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'Mine', body: 'New' });
  if (field === 'name') saved.name = 'Renamed';
  else saved.data.body = 'Rewritten';
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  expect(await notesStore.flushDrafts()).toBe(false);
  expect(await notesStore.flushDrafts()).toBe(false);
  const patches = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
  expect(patches.map(([, init]) => JSON.parse(init!.body as string))).toEqual([
    { name: 'Mine', expectedName: 'Opening', body: 'New', expectedBody: 'Original' },
    field === 'name' ? { body: 'New', expectedBody: 'Original' } : { name: 'Mine', expectedName: 'Opening' }
  ]);
  expect(saved).toMatchObject(field === 'name'
    ? { name: 'Renamed', data: { body: 'New' } }
    : { name: 'Mine', data: { body: 'Rewritten' } });
  expect(get(failedWrites)).toMatchObject([{ retryKey: 'note-draft:note', fields: [field] }]);
  await fireEvent.click(ui.getByText('Use saved text'));
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it.each(['422', '503', 'bad 409', 'no progress', 'wrong row', 'bad success', 'timeout', 'lost reply'])(
  'does not split or forget a grouped save after %s', async failure => {
    await openNote();
    notesStore.editDraft('note', { name: 'Mine', body: 'New' });
    const normal = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce(async (url, init) => {
      switch (failure) {
        case 'timeout': throw new DOMException('Timed out', 'TimeoutError');
        case 'lost reply': await normal(url, init); throw new TypeError('lost');
        case 'bad success': return Response.json({ ...saved, name: 'Mine' });
        case 'wrong row': return Response.json({ ...saved, id: 'other', name: 'Elsewhere' }, { status: 409 });
        case 'bad 409': return Response.json({ id: 'note', name: 'Elsewhere' }, { status: 409 });
        case 'no progress': return Response.json(saved, { status: 409 });
        default: return new Response('', { status: Number(failure) });
      }
    });
    expect(await notesStore.flushDrafts()).toBe(false);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    expect(get(notesStore.entries)).toMatchObject([{ id: 'note', name: 'Opening', body: 'Original' }]);
    expect(notesStore.drafts.get('note')).toMatchObject({ name: 'Mine', body: 'New', expectedName: 'Opening', expectedBody: 'Original' });
    expect(get(notesStore.saveState)).toBe('error');
    expect(await notesStore.flushDrafts()).toBe(true);
    expect(saved).toMatchObject({ name: 'Mine', data: { body: 'New' } });
  }
);

it('stops at a second 409 and keeps both decisions guarded by the newest saved values', async () => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'Mine', body: 'New' });
  saved.name = 'Their title';
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  saved.data.body = 'Their body';
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  expect(await notesStore.flushDrafts()).toBe(false);
  expect(ui.getByLabelText('Saved text')).toHaveValue('Their body');
  expect(writes).toEqual([]);
  saved.name = 'Third';
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  await chooseAt(ui.getByRole('button', { name: 'Save my draft for title' }), 0);
  await waitFor(() => expect(ui.getByLabelText('Saved title')).toHaveValue('Third'));
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Mine');
  expect(writes).toEqual([]);
  await chooseAt(ui.getByRole('button', { name: 'Use saved text for title' }), 600);
  await chooseAt(await ui.findByRole('button', { name: 'Use saved text' }), 1200);
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
});

it('keeps newer typing through a held 409 and the following guarded body save', async () => {
  const ui = await openNote();
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<void>();
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const patches: unknown[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(init.body as string));
      if (patches.length === 1) return first.promise;
      if (patches.length === 2) await second.promise;
    }
    return normal(url, init);
  });
  notesStore.editDraft('note', { name: 'First', body: 'One' });
  const flushing = notesStore.flushDrafts();
  notesStore.editDraft('note', { name: 'Second' });
  saved.name = 'Elsewhere';
  first.resolve(Response.json(saved, { status: 409 }));
  try {
    await waitFor(() => expect(patches).toHaveLength(2));
    notesStore.editDraft('note', { name: 'Third', body: 'Two' });
  } finally {
    second.resolve();
    await flushing;
  }
  expect(patches).toEqual([
    { name: 'First', expectedName: 'Opening', body: 'One', expectedBody: 'Original' },
    { body: 'One', expectedBody: 'Original' },
    { body: 'Two', expectedBody: 'One' }
  ]);
  expect(saved).toMatchObject({ name: 'Elsewhere', data: { body: 'Two' } });
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Third');
  await fireEvent.click(ui.getByText('Save my draft'));
  await waitFor(() => expect(saved.name).toBe('Third'));
  expect(patches.at(-1)).toEqual({ name: 'Third', expectedName: 'Elsewhere' });
});

it.each(['title', 'both'])('saves the latest body when a 409 for %s outlasts its timer', async initial => {
  const ui = await openNote();
  vi.useFakeTimers();
  const reply = Promise.withResolvers<Response>();
  try {
    notesStore.editDraft('note', initial === 'both' ? { name: 'First', body: 'One' } : { name: 'First' });
    vi.mocked(fetch).mockReturnValueOnce(reply.promise);
    await vi.advanceTimersByTimeAsync(300);
    notesStore.editDraft('note', { name: 'Second', body: 'Two' });
    await vi.advanceTimersByTimeAsync(300);
    saved.name = 'Elsewhere';
    reply.resolve(Response.json(saved, { status: 409 }));
    await vi.advanceTimersByTimeAsync(300);
    expect(writes).toEqual(['Two']);
    expect(saved).toMatchObject({ name: 'Elsewhere', data: { body: 'Two' } });
    expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Second');
    expect(await notesStore.flushDrafts()).toBe(false);
    await fireEvent.click(ui.getByText('Use saved text'));
    await vi.advanceTimersByTimeAsync(1);
    expect(get(notesStore.saveState)).toBe('saved');
  } finally {
    reply.resolve(Response.json(saved, { status: 409 }));
    vi.useRealTimers();
  }
});

it.each(['refusal', 'malformed response', 'lost reply'])('can retry just the body after a %s with the title still disputed', async failure => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'Mine', body: 'New' });
  saved.name = 'Other';
  await notesStore.loadEntries();
  const normal = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementationOnce(async (url, init) => {
    if (failure === 'refusal') return new Response('', { status: 422 });
    if (failure === 'malformed response') return new Response('{');
    await normal(url, init);
    throw new TypeError('lost');
  });
  expect(await notesStore.flushDrafts()).toBe(false);
  expect(ui.getByLabelText('Saved title')).toHaveValue('Other');
  await fireEvent.click(ui.getByText('Retry saving'));
  await waitFor(() => expect(ui.queryByText('Retry saving')).toBeNull());
  expect(await notesStore.flushDrafts()).toBe(false);
  const attempts = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
  expect(attempts.map(([, init]) => JSON.parse(init!.body as string))).toEqual([
    { body: 'New', expectedBody: 'Original' }, { body: 'New', expectedBody: 'Original' }
  ]);
  expect(saved).toMatchObject({ name: 'Other', data: { body: 'New' } });
  expect(ui.getByLabelText('Saved title')).toHaveValue('Other');
  await fireEvent.click(ui.getByText('Use saved text'));
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
});

it.each(['edited', 'deleted'])('lets a later list show a note %s during saved-text verification', async change => {
  await openNote();
  notesStore.editDraft('note', { body: 'Draft' });
  saved.data.body = 'Other';
  await notesStore.loadEntries();
  const check = Promise.withResolvers<Response>();
  const list = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(check.promise).mockReturnValueOnce(list.promise);
  const choice = notesStore.resolveConflict(get(notesStore.entries)[0], 'saved', 'body');
  const loading = notesStore.loadEntries();
  check.resolve(Response.json(saved));
  await choice;
  list.resolve(Response.json(change === 'deleted' ? [] : [{ ...saved, name: 'More recent' }]));
  await loading;
  expect(get(notesStore.entries).map(row => row.name)).toEqual(change === 'deleted' ? [] : ['More recent']);
});

it('treats a null body as empty when checking a title choice', async () => {
  const ui = await openNote();
  notesStore.editDraft('note', { name: 'Mine' });
  saved.name = 'Elsewhere';
  await notesStore.loadEntries();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...saved, data: { body: null } }));
  await notesStore.resolveConflict(get(notesStore.entries)[0], 'saved', 'name');
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('Elsewhere');
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('');
});

describe('typing past a refused save', () => {
  for (const field of ['name', 'body'] as const) {
    for (const conflict of [true, false]) {
      for (const delay of [100, 500]) {
        it.each(([422, 503, 'lost'] as const).flatMap(outcome => [true, false].map(failAgain => ({ outcome, failAgain }))))(
          `${field}, competing sibling: ${conflict}, reply after ${delay}ms: $outcome; second fails: $failAgain`, async ({ outcome, failAgain }) => {
            const ui = await openNote();
            const first = Promise.withResolvers<void>();
            const normal = vi.mocked(fetch).getMockImplementation()!;
            const attempts: unknown[] = [];
            const payload = (text: string) => field === 'name'
              ? { name: text, expectedName: 'Opening' } : { body: text, expectedBody: 'Original' };
            vi.mocked(fetch).mockImplementation(async (url, init) => {
              if (init?.method === 'PATCH') {
                attempts.push(JSON.parse(init.body as string));
                if (attempts.length === 1) {
                  await first.promise;
                  if (outcome === 'lost') throw new TypeError('connection lost');
                  return new Response('', { status: outcome });
                }
                if (failAgain && attempts.length === 2) return new Response('', { status: 422 });
              }
              return normal(url, init);
            });
            vi.useFakeTimers();
            try {
              if (conflict) {
                notesStore.editDraft('note', field === 'name' ? { body: 'My body' } : { name: 'My title' });
                if (field === 'name') saved.data.body = 'Other';
                else saved.name = 'Other';
                await notesStore.loadEntries();
              }
              notesStore.editDraft('note', { [field]: 'First' });
              await vi.advanceTimersByTimeAsync(300);
              notesStore.editDraft('note', { [field]: 'First revised' });
              await vi.advanceTimersByTimeAsync(delay);
              expect(attempts).toEqual([payload('First')]);
              first.resolve();
              await vi.advanceTimersByTimeAsync(600);
              // An expired timer joined the refused write. No unprompted replay;
              // keep Retry visible until the next normal save opportunity.
              if (delay > 300) {
                expect(attempts).toEqual([payload('First')]);
                expect(ui.getByText('Retry saving')).toBeVisible();
                await fireEvent.click(ui.getByText('Retry saving'));
                await vi.advanceTimersByTimeAsync(1);
              }
              const both = [payload('First'), payload('First revised')];
              expect(attempts).toEqual(both);
              expect(!!ui.queryByText('Retry saving')).toBe(failAgain);
              if (conflict) {
                await fireEvent.click(ui.getByText('Use saved text'));
                await vi.advanceTimersByTimeAsync(1);
              }
              if (failAgain && !conflict) {
                await fireEvent.click(ui.getByText('Retry saving'));
                await vi.advanceTimersByTimeAsync(1);
              }
              expect(attempts).toEqual(failAgain ? [...both, payload('First revised')] : both);
              expect(field === 'name' ? saved.name : saved.data.body).toBe('First revised');
              expect(await notesStore.flushDrafts()).toBe(true);
            } finally {
              first.resolve();
              vi.useRealTimers();
            }
          }
        );
      }
    }
  }
});

it.each(['title', 'body', 'none'])('can retry the latest text of an unselected note (conflict: %s)', async conflict => {
  const ui = render(Notes);
  await ui.findByText('Drafts');
  await waitFor(() => expect(get(notesStore.entries)).toHaveLength(1));
  vi.useFakeTimers();
  const hold = Promise.withResolvers<Response>();
  try {
    if (conflict === 'title') {
      notesStore.editDraft('note', { name: 'Mine' });
      saved.name = 'Other';
    } else if (conflict === 'body') {
      notesStore.editDraft('note', { body: 'Mine' });
      saved.data.body = 'Other';
    }
    await notesStore.loadEntries();
    const field = conflict === 'body' ? 'name' : 'body';
    notesStore.editDraft('note', { [field]: 'First' });
    vi.mocked(fetch).mockReturnValueOnce(hold.promise);
    await vi.advanceTimersByTimeAsync(300);
    notesStore.editDraft('note', { [field]: 'First revised' });
    await vi.advanceTimersByTimeAsync(500);
    hold.resolve(new Response('', { status: 503 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(writes).toEqual([]);
    await fireEvent.click(ui.getByText('Retry saving'));
    await vi.advanceTimersByTimeAsync(1);
    expect(field === 'name' ? saved.name : saved.data.body).toBe('First revised');
    expect(writes).toHaveLength(1);
    expect(await notesStore.flushDrafts()).toBe(conflict === 'none');
    if (conflict !== 'none') {
      await fireEvent.click(ui.getByText(/Review changes to/));
      await fireEvent.click(ui.getByText('Use saved text'));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(get(notesStore.saveState)).toBe('saved');
  } finally {
    hold.resolve(new Response('', { status: 503 }));
    vi.useRealTimers();
  }
});

it.each(['retry', 'edit body', 'keep both saved', 'replace both'])('protects a failed title after an attached rename: %s', async (action) => {
  const ui = await openNote();
  const title = ui.getByPlaceholderText('Entry title');
  const body = ui.getByPlaceholderText('Start writing...');
  const both = action.includes('both');
  failSave = true;
  await fireEvent.input(title, { target: { value: 'Local' } });
  if (both) await fireEvent.input(body, { target: { value: 'My body' } });
  expect(await notesStore.flushDrafts()).toBe(false);
  const reload = vi.spyOn(notesStore, 'loadEntries');
  await entities.updateEntity('note', { name: 'Attached title', data: { body: 'Other body' } });
  await reload.mock.results[0].value;
  await tick();
  failSave = false;
  if (action === 'edit body') await fireEvent.input(body, { target: { value: 'Independent' } });
  const retry = await notesStore.flushDrafts();
  expect(saved.name).toBe('Attached title');
  expect(retry).toBe(false);
  expect(title).toHaveValue('Local');
  expect(ui.getByLabelText('Saved title')).toHaveValue('Attached title');
  if (both) {
    expect(body).toHaveValue('My body');
    expect(ui.getByLabelText('Saved text')).toHaveValue('Other body');
  }
  const replace = action === 'replace both';
  const actionLabel = replace ? 'Save my draft' : 'Use saved text';
  if (both) {
    await chooseAt(ui.getByRole('button', { name: `${actionLabel} for title` }), 0);
    await waitFor(() => expect(ui.queryByLabelText('Saved title')).toBeNull());
    expect(ui.getByLabelText('Saved text')).toHaveValue('Other body');
    expect(body).toHaveValue('My body');
  }
  await chooseAt(ui.getByText(actionLabel), 600);
  await waitFor(() => expect(get(notesStore.saveState)).toBe('saved'));
  expect(saved.name).toBe(replace ? 'Local' : 'Attached title');
  expect(saved.data.body).toBe(replace ? 'My body' : action === 'edit body' ? 'Independent' : 'Other body');
  expect(title).toHaveValue(saved.name);
  if (replace) {
    const calls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/entries/note'));
    expect(calls.slice(-2).map(([, init]) => JSON.parse(init!.body as string))).toEqual([
      { name: 'Local', expectedName: 'Attached title' },
      { body: 'My body', expectedBody: 'Other body' }
    ]);
  }
});

it.each(['Use saved text', 'Save my draft'])('keeps a deleted conflict copyable after %s and clears failed writes on recovery', async (choice) => {
  failedWrites.set([]);
  const ui = await openNote();
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Only copy' } });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...saved, data: { body: 'Other version' } }, { status: 409 }));
  expect(await notesStore.flushDrafts()).toBe(false);
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  const copies: unknown[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith('/entries/note')) return new Response('', { status: 404 });
    if (init?.method === 'POST') {
      const row = JSON.parse(init.body as string);
      copies.push(row);
      if (copies.length === 1) return new Response('', { status: 503 });
      return Response.json({ ...saved, id: 'copy', name: row.name, data: { body: row.body } });
    }
    return normalFetch(url, init);
  });
  await fireEvent.click(ui.getByText(choice));
  await ui.findByText(/This note was deleted/);
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Only copy');
  expect(await notesStore.flushDrafts()).toBe(false);
  if (choice === 'Save my draft') {
    const save = ui.getByText('Save as new note');
    await fireEvent.click(save);
    await ui.findByText(/Couldn't save a new note/);
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Only copy');
    await fireEvent.click(save);
    await waitFor(() => expect(ui.container.querySelector('.content')).toHaveAttribute('data-entity-id', 'copy'));
    expect(get(notesStore.saveState)).toBe('saved');
    expect(copies[1]).toMatchObject({ name: 'Opening', body: 'Only copy', parentId: 'drafts' });
    expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Only copy');
    expect(get(notesStore.entries).find(row => row.id === 'copy')?.body).toBe('Only copy');
  } else {
    await fireEvent.click(ui.getByText('Discard draft'));
    expect(ui.queryByPlaceholderText('Start writing...')).toBeNull();
  }
  expect(get(notesStore.entries).some(row => row.id === 'note')).toBe(false);
  expect(await notesStore.flushDrafts()).toBe(true);
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it('keeps the draft if the saved choice cannot be verified or has changed again', async () => {
  const ui = await openNote();
  const editor = await ui.findByPlaceholderText('Start writing...');
  await fireEvent.input(editor, { target: { value: 'Only copy' } });
  saved.data.body = 'Other version';
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(saved, { status: 409 }));
  expect(await notesStore.flushDrafts()).toBe(false);
  vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 503 }));
  await chooseAt(ui.getByText('Use saved text'), 0);
  await ui.findByText(/Couldn't check the saved note/);
  expect(editor).toHaveValue('Only copy');
  saved.data.body = 'Yet another version';
  await chooseAt(ui.getByText('Use saved text'), 600);
  await waitFor(() => expect(ui.getByLabelText('Saved text')).toHaveValue('Yet another version'));
  expect(editor).toHaveValue('Only copy');
  await chooseAt(ui.getByText('Use saved text'), 1200);
  await waitFor(() => expect(editor).toHaveValue('Yet another version'));
});

it('keeps Drafts when the first full read finishes after selecting empty Research', async () => {
  const loads = vi.spyOn(notesStore, 'loadEntries');
  const normal = vi.mocked(fetch).getMockImplementation()!;
  let release: ((r: Response) => void) | undefined;
  vi.mocked(fetch).mockImplementation((url, init) => String(url) === '/api/notes/entries' && !release
    ? new Promise<Response>(resolve => { release = resolve; }) : normal(url, init));
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Research'));
  await loads.mock.results[1].value;
  release!(Response.json([saved]));
  await loads.mock.results[0].value;
  expect.soft(get(notesStore.entries).map(row => row.id)).toEqual(['note']);
  await fireEvent.contextMenu(ui.getByText('Drafts'));
  await fireEvent.click(ui.getByRole('menuitem', { name: 'Delete' }));
  expect(await ui.findByText('Delete "Drafts" and the 1 note inside?')).toBeVisible();
});

async function promptDelete(ui: Awaited<ReturnType<typeof openNote>>) {
  await fireEvent.contextMenu(ui.getByText('Drafts'));
  await fireEvent.click(ui.getByRole('menuitem', { name: 'Delete' }));
  return ui.getByRole('button', { name: 'Delete' });
}

it('counts again on opening, disables deletion while counting and retries a failed count', async () => {
  const ui = await openNote();
  let release!: (r: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  vi.mocked(fetch).mockReturnValueOnce(held);
  const remove = await promptDelete(ui);
  expect.soft(remove).toBeDisabled();
  expect.soft(ui.queryByText(/1 note inside/)).toBeNull();
  expect.soft(ui.queryByText(/Counting notes/)).toBeVisible();
  release(new Response('', { status: 503 }));
  expect(await ui.findByText(/Couldn't count/)).toBeVisible();
  expect(remove).toBeDisabled();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ notes: ['note', 'new'], folders: [], others: [] }));
  await fireEvent.click(ui.getByText('Try again'));
  expect(await ui.findByText(/2 notes inside/)).toBeVisible();
  expect(remove).toBeEnabled();
});

it('counts notes beneath notes and removes every deleted descendant from the sidebar and store', async () => {
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const preview = { notes: ['note', 'child', 'deep'], folders: ['nested'], others: [] };
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith('/folders/drafts')) return Response.json(init?.method === 'DELETE' ? { ok: true } : preview);
    if (String(url).endsWith('/folders')) return Response.json([...folders, { ...folders[0], name: 'Nested', id: 'nested', parentId: 'drafts' }]);
    if (String(url).endsWith('/entries')) return Response.json([saved,
      { ...saved, id: 'child', parentId: 'note' }, { ...saved, id: 'deep', parentId: 'nested' },
      { ...saved, id: 'keep', parentId: 'research' }]);
    return normal(url, init);
  });
  const ui = render(Notes);
  await ui.findByText('Nested');
  await waitFor(() => expect(get(notesStore.entries)).toHaveLength(4));
  const remove = await promptDelete(ui);
  await waitFor(() => expect(remove).toBeEnabled());
  expect.soft(ui.queryByText(/3 notes inside/)).toBeVisible();
  await fireEvent.click(remove);
  await waitFor(() => expect(ui.queryByText('Drafts')).toBeNull());
  expect.soft(ui.queryByText('Nested')).toBeNull();
  expect(get(notesStore.entries).map(row => row.id)).toEqual(['keep']);
});

it('requires a fresh confirmation if the folder changes after counting', async () => {
  failedWrites.set([]);
  const ui = await openNote();
  const remove = await promptDelete(ui);
  await ui.findByText(/1 note inside/);
  vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 409 }));
  await fireEvent.click(remove);
  await ui.findByText(/Folder contents changed/);
  expect(remove).toBeDisabled();
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Original');
  await expect(flushPendingWrites()).resolves.toBeUndefined();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ notes: ['note', 'new'], folders: [], others: [] }));
  await fireEvent.click(ui.getByText('Try again'));
  await ui.findByText(/2 notes inside/);
  expect(remove).toBeEnabled();
});

it.each([200, 503])('keeps title and body read-only until the folder DELETE settles (%i)', async (status) => {
  const ui = await openNote();
  const remove = await promptDelete(ui);
  await waitFor(() => expect(remove).toBeEnabled());
  let release!: (r: Response) => void;
  vi.mocked(fetch).mockImplementationOnce((_url, init) => {
    expect(init?.method).toBe('DELETE');
    expect(JSON.parse(init!.body as string)).toEqual({ notes: ['note'], folders: [], others: [] });
    return new Promise<Response>(resolve => { release = resolve; });
  });
  await fireEvent.click(remove);
  await waitFor(() => expect(release).toBeDefined());
  const body = ui.getByPlaceholderText('Start writing...');
  const title = ui.getByPlaceholderText('Entry title');
  expect.soft(body).toHaveAttribute('readonly');
  expect.soft(title).toHaveAttribute('readonly');
  expect.soft(ui.queryByText(/Deleting folder/)).toBeVisible();
  release(new Response('', { status }));
  if (status === 200) await waitFor(() => expect(body).not.toBeInTheDocument());
  else {
    await ui.findByText(/Couldn't delete the folder/);
    expect(body).not.toHaveAttribute('readonly');
    expect(title).not.toHaveAttribute('readonly');
    expect(body).toHaveValue('Original');
  }
});

it.each(['full first', 'folder first'])('opens one moved note with its newest text: %s', async (order) => {
  const loads = vi.spyOn(notesStore, 'loadEntries');
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const old = { ...saved, updatedAt: 1 };
  const moved = { ...saved, parentId: 'research', name: 'Moved', data: { body: 'New text' }, updatedAt: 2 };
  let full: (() => void) | undefined;
  let folder!: () => void;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (url === '/api/notes/entries') {
      if (full) return Promise.resolve(Response.json([moved]));
      return new Promise<Response>(resolve => { full = () => resolve(Response.json([old])); });
    }
    if (String(url).endsWith('folderId=research')) return new Promise<Response>(resolve => { folder = () => resolve(Response.json([moved])); });
    return normal(url, init);
  });
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Research'));
  const first = order === 'full first' ? 0 : 1;
  [full!, folder][first]();
  await loads.mock.results[first].value;
  [full!, folder][1 - first]();
  await loads.mock.results[1 - first].value;
  await fireEvent.click(await ui.findByText('Moved'));
  expect.soft(get(notesStore.entries).map(row => row.id)).toEqual(['note']);
  expect.soft(ui.getByPlaceholderText('Entry title')).toHaveValue('Moved');
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('New text');
});

it.each(['lost', '404'])('keeps the failed draft of a moved note after a %s folder delete reply', async (reply) => {
  failedWrites.set([]);
  const ui = await openNote();
  const remove = await promptDelete(ui);
  await ui.findByText(/1 note inside/);
  const editor = ui.getByPlaceholderText('Start writing...');
  await fireEvent.input(editor, { target: { value: 'Unsent paragraph' } });
  failSave = true;
  saved = { ...saved, name: 'Moved', parentId: 'research' };
  expect(await notesStore.flushDrafts()).toBe(false);
  const normal = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') {
      if (reply === 'lost') throw new TypeError('Connection lost');
      return new Response('', { status: 404 });
    }
    if (url === '/api/notes/folders') return Response.json([folders[1]]);
    return normal(url, init);
  });
  const deleting = vi.spyOn(notesStore, 'deleteFolder');
  await fireEvent.click(remove);
  await deleting.mock.results[0].value.catch(() => {});
  await tick();
  expect.soft(get(notesStore.saveState)).not.toBe('saved');
  expect.soft(notesStore.drafts.get('note')?.body).toBe('Unsent paragraph');
  expect.soft(ui.queryByText('Drafts')).toBeNull();
  expect.soft(get(notesStore.entries)).toMatchObject([{ id: 'note', folderId: 'research', name: 'Moved' }]);
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Unsent paragraph');
  failSave = false;
  expect(await notesStore.flushDrafts()).toBe(true);
  expect(saved.data.body).toBe('Unsent paragraph');
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it('unlocks after a timed-out deletion and checks again without deleting later typing', async () => {
  failedWrites.set([]);
  const ui = await openNote();
  const remove = await promptDelete(ui);
  await ui.findByText(/1 note inside/);
  const editor = ui.getByPlaceholderText('Start writing...');
  const normal = vi.mocked(fetch).getMockImplementation()!;
  let deletes = 0;
  let offline = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') {
      deletes++;
      return new Promise<Response>(() => {});
    }
    if (offline) throw new TypeError('Offline');
    if (url === '/api/notes/entries' || url === '/api/notes/folders') return Response.json([]);
    return normal(url, init);
  });
  vi.useFakeTimers();
  try {
    await fireEvent.click(remove);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(editor).toHaveAttribute('readonly');
    const drain = vi.fn();
    void flushPendingWrites().then(drain, drain);
    await vi.advanceTimersByTimeAsync(2_000);
    expect.soft(drain).toHaveBeenCalledOnce();
    expect(editor).not.toHaveAttribute('readonly');
  } finally {
    vi.useRealTimers();
  }
  expect(ui.getByText(/don't know whether/i)).toBeVisible();
  expect(get(notesStore.saveState)).not.toBe('saved');
  expect(editor).toHaveValue('Original');
  await fireEvent.input(editor, { target: { value: 'After timeout' } });
  expect(await notesStore.flushDrafts()).toBe(false);
  offline = false;
  await fireEvent.click(ui.getByRole('button', { name: 'Check again' }));
  await ui.findByText(/This note was deleted/);
  expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('After timeout');
  expect(deletes).toBe(1);
  await fireEvent.click(ui.getByText('Discard draft'));
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it('checks once after an overlapping save and keeps newer typing through the fresh read', async () => {
  const ui = await openNote();
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const stale = { ...saved, updatedAt: 99 };
  const replies: Array<(r: Response) => void> = [];
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (url === '/api/notes/entries') return new Promise<Response>(resolve => { replies.push(resolve); });
    return normal(url, init);
  });
  const load = notesStore.loadEntries();
  await waitFor(() => expect(replies).toHaveLength(1));
  const editor = ui.getByPlaceholderText('Start writing...');
  await fireEvent.input(editor, { target: { value: 'Just saved' } });
  expect(await notesStore.flushDrafts()).toBe(true);
  expect(replies).toHaveLength(1);
  replies[0](Response.json([stale]));
  await waitFor(() => expect(replies).toHaveLength(2));
  expect(editor).toHaveValue('Just saved');
  await fireEvent.input(editor, { target: { value: 'Still typing' } });
  replies[1](Response.json([{ ...saved, name: 'New title', updatedAt: 1 }]));
  await load;
  await tick();
  expect(editor).toHaveValue('Still typing');
  expect(ui.getByPlaceholderText('Entry title')).toHaveValue('New title');
  expect(replies).toHaveLength(2);
});

it('finishes autosave before counting and confirms the exact preview', async () => {
  const ui = await openNote();
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const preview = { notes: ['note'], folders: [], others: [], revisions: ['current'] };
  const counted: string[] = [];
  let confirmed: unknown;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url !== '/api/notes/folders/drafts') return normal(url, init);
    if (init?.method === 'DELETE') {
      confirmed = JSON.parse(init.body as string);
      return Response.json({ ok: true });
    }
    counted.push(saved.data.body);
    return Response.json(preview);
  });
  await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Before preview' } });
  const remove = await promptDelete(ui);
  await ui.findByText(/1 note inside/);
  expect(counted).toEqual(['Before preview']);
  await fireEvent.click(remove);
  await waitFor(() => expect(confirmed).toEqual(preview));
});

it.each(['saved', 'deleted', 'deleted elsewhere'])('ignores a late New note reply after the listed note was %s', async (action) => {
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await ui.findByText('Opening');
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const create = vi.spyOn(notesStore, 'createEntry');
  let release!: () => void;
  let deleted = false;
  let fullReads = 0;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      saved = { ...saved, id: 'late', name: 'Untitled', data: { body: '' } };
      const receipt = Response.json(saved);
      await new Promise<void>(resolve => { release = resolve; });
      return receipt;
    }
    if (init?.method === 'DELETE') {
      deleted = true;
      return Response.json({ ok: true });
    }
    if (url === '/api/notes/entries') fullReads++;
    if (deleted) return Response.json([]);
    return normal(url, init);
  });
  await fireEvent.click(ui.getByTitle('New note'));
  if (action === 'deleted') await notesStore.loadEntries();
  else {
    await fireEvent.click(ui.getByText('Research'));
    await waitFor(() => expect(ui.queryByText('Opening')).toBeNull());
    await fireEvent.click(ui.getByRole('button', { name: 'Drafts' }));
  }
  await ui.findByText('Untitled');
  if (action === 'saved') {
    await fireEvent.click(ui.getByText('Untitled'));
    await fireEvent.input(ui.getByPlaceholderText('Start writing...'), { target: { value: 'Already saved' } });
    expect(await notesStore.flushDrafts()).toBe(true);
    expect(saved.data.body).toBe('Already saved');
  } else if (action === 'deleted elsewhere') {
    deleted = true;
    await notesStore.loadEntries();
    await tick();
    expect(ui.queryByText('Untitled')).toBeNull();
  } else {
    await fireEvent.click(ui.getByTitle('Delete entry'));
    await fireEvent.click(ui.getByText('Delete'));
    await waitFor(() => expect(ui.queryByText('Untitled')).toBeNull());
  }
  const before = fullReads;
  const seen: string[][] = [];
  const stop = notesStore.entries.subscribe(rows => seen.push(rows.filter(row => row.id === 'late').map(row => row.body)));
  try {
    release();
    await create.mock.results[0].value;
    await tick();
    expect.soft(seen.every(bodies => action === 'saved' ? bodies.length === 1 && bodies[0] === 'Already saved' : !bodies.length)).toBe(true);
    if (action === 'saved') expect(ui.getByPlaceholderText('Start writing...')).toHaveValue('Already saved');
    else {
      expect(ui.queryByText('Untitled')).toBeNull();
      expect(ui.queryByTitle('New note')).toBeInTheDocument();
    }
    await waitFor(() => expect(fullReads).toBe(before + 1));
  } finally {
    stop();
  }
});

it.each(['full first', 'folder first'])('offers Retry loading if the fresh read fails: %s', async (order) => {
  const normal = vi.mocked(fetch).getMockImplementation()!;
  const loads = vi.spyOn(notesStore, 'loadEntries');
  const replies: Array<() => void> = [];
  let full = 0;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '/api/notes/entries' && ++full > 1) {
      if (full === 2) return new Response('', { status: 503 });
      return Response.json([{ ...saved, name: 'Updated' }]);
    }
    if (String(url).startsWith('/api/notes/entries')) {
      await new Promise<void>(resolve => { replies.push(resolve); });
    }
    return normal(url, init);
  });
  const ui = render(Notes);
  await fireEvent.click(await ui.findByText('Drafts'));
  await waitFor(() => expect(replies).toHaveLength(2));
  const first = order === 'full first' ? 0 : 1;
  replies[first]();
  await loads.mock.results[first].value;
  replies[1 - first]();
  await loads.mock.results[1 - first].value.catch(() => {});
  await tick();
  expect(full).toBe(2);
  expect(ui.getByText('Opening')).toBeVisible();
  await fireEvent.click(ui.getByText('Retry loading'));
  expect(await ui.findByText('Updated')).toBeVisible();
  await waitFor(() => expect(ui.queryByText('Retry loading')).toBeNull());
});
