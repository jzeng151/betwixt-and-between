import { deletePreview } from './delete-preview.js';
import { afterEach, expect, it, vi } from 'vitest';
import { deletionChecks, entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import NotesSection from '$lib/components/NotesSection.svelte';
import { _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';

afterEach(() => {
  cleanup();
  _resetPendingCommitRegistry();
  failedWrites.set([]);
  deletionChecks.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('attaches a new note to the character that was open when Add note was pressed', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  const links: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (url === '/api/entities') return pending;
    const link = JSON.parse(init.body);
    links.push(link);
    return Response.json({ ...link, id: 'link' });
  }));
  const ui = render(NotesSection, { entityId: 'first' });
  await fireEvent.click(ui.getByText('+ Add note'));
  await ui.rerender({ entityId: 'second' });
  finish(Response.json({ id: 'note', name: 'Untitled Note', type: 'Note', data: {} }));
  await ui.findByText('+ Add note');
  expect(links).toEqual([expect.objectContaining({ type: 'note_of', fromId: 'note', toId: 'first' })]);
  expect(ui.getByText('No notes yet.')).toBeVisible();
  await ui.rerender({ entityId: 'first' });
  expect(ui.getByText('Untitled Note')).toBeVisible();
});

it('keeps a failed attached title visible after rollback and retries the typed name', async () => {
  const note = { id: 'retry', type: 'Note', name: 'Before', data: {} };
  const names: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (url === '/api/relationships') return Response.json([{ id: 'rel', fromId: note.id, toId: 'host', type: 'note_of' }]);
    if (url === '/api/entities') return Response.json([note]);
    if (url.includes('deletePreview')) return deletePreview(note.name);
    if (init?.method === 'PATCH') {
      names.push(JSON.parse(init.body).name);
      if (names.length === 1) return new Response('', { status: 503 });
      note.name = names[1];
    }
    return Response.json(note);
  }));
  await Promise.all([entities.load(), relationships.load()]);
  const ui = render(NotesSection, { entityId: 'host' });
  await fireEvent.click(ui.getByRole('button', { name: 'Rename' }));
  const title = ui.getByDisplayValue('Before');
  await fireEvent.input(title, { target: { value: 'Keep this' } });
  await fireEvent.keyDown(title, { key: 'Enter' });
  expect(await ui.findByRole('alert')).toHaveTextContent("Couldn't save");
  expect(ui.getByText('Keep this')).toBeVisible();
  expect(note.name).toBe('Before');
  await fireEvent.click(ui.getByRole('button', { name: 'Remove note' }));
  expect(ui.getByRole('dialog')).toHaveAccessibleName('Delete Keep this? It is saved as "Before".');
  await fireEvent.click(ui.getByText('Cancel'));
  await fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(ui.queryByRole('alert')).toBeNull());
  expect(names).toEqual(['Keep this', 'Keep this']);
  expect(note.name).toBe('Keep this');
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

async function openRemoval(outcome: string | Promise<Response> = 'ok') {
  const note = { id: 'rain', type: 'Note', name: 'Rainfall', data: { body: 'Keep this.' } };
  const deletes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('deletePreview')) return deletePreview(note.name);
    if (init?.method === 'PATCH') return new Response(null, { status: 503 });
    if (init?.method === 'DELETE') {
      deletes.push(url);
      if (outcome instanceof Promise && deletes.length === 1) return outcome;
      if (outcome === 'lost') throw new TypeError('offline');
      if (outcome === 'refused') return new Response(null, { status: 403 });
    }
    if (url === '/api/relationships') return Response.json([{ id: 'rel', fromId: note.id, toId: 'Rosabel', type: 'note_of' }]);
    return Response.json(url === '/api/entities' ? [note] : []);
  });
  await Promise.all([entities.load(), relationships.load()]);
  const ui = render(NotesSection, { entityId: 'Rosabel' });
  const remove = ui.getByRole('button', { name: 'Remove note' });
  remove.focus();
  await fireEvent.click(remove);
  await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
  return { ui, remove, deletes };
}

it('warns before removing a character note from the notebook even if editing is cancelled', async () => {
  const { ui, remove, deletes } = await openRemoval();
  expect(deletes).toEqual([]);
  const question = ui.getByRole('dialog');
  expect(question).toHaveTextContent(/Rainfall.*notebook/i);
  expect(question).toHaveTextContent(/Cancel.*won.t restore/i);
  await fireEvent.click(ui.getByText('Cancel'));
  expect(remove).toHaveFocus();
  expect(deletes).toEqual([]);
  expect(ui.getByText('Rainfall')).toBeVisible();
  await fireEvent.click(remove);
  await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
  await fireEvent.click(ui.getByText('Delete'));
  expect(deletes).toEqual(['/api/entities/rain?deleteToken=delete']);
  expect(await ui.findByText('No notes yet.')).toBeVisible();
  expect(ui.getByText('+ Add note')).toHaveFocus();
});

it.each(['refused', 'lost'])('retains the note on a %s reply when the server still has it', async outcome => {
  const { ui, deletes } = await openRemoval(outcome);
  await fireEvent.click(ui.getByText('Delete'));
  expect(await ui.findByRole('alert')).toHaveTextContent(/check|try again/i);
  expect(deletes).toEqual(['/api/entities/rain?deleteToken=delete']);
  expect(ui.getByText('Rainfall')).toBeVisible();
});

it('keeps unsaved prose and Retry in the same editor after a refused deletion', async () => {
  const { ui, remove } = await openRemoval('refused');
  await fireEvent.click(ui.getByText('Cancel'));
  await fireEvent.click(ui.container.querySelector('summary')!);
  const body = ui.getByPlaceholderText('Write the note…');
  await fireEvent.input(body, { target: { value: 'Unpublished prose' } });
  await fireEvent.blur(body);
  expect(await ui.findByText('Retry')).toBeVisible();
  await fireEvent.click(remove);
  await waitFor(() => expect(ui.getByText('Delete')).toBeEnabled());
  await fireEvent.click(ui.getByText('Delete'));
  await fireEvent.click(await ui.findByText('Close'));
  expect(ui.getByPlaceholderText('Write the note…')).toHaveValue('Unpublished prose');
  expect(ui.getByText('Retry')).toBeVisible();
  await expect(flushPendingWrites()).rejects.toThrow();
});

it.each(['Close', 'Escape', 'Try again'])('keeps the note while waiting and allows %s after timeout', async action => {
  let answer!: (reply: Response) => void;
  const pending = new Promise<Response>(resolve => { answer = resolve; });
  const { ui, remove, deletes } = await openRemoval(pending);
  vi.useFakeTimers();
  await fireEvent.click(ui.getByText('Delete'));
  await vi.advanceTimersByTimeAsync(30_001);
  expect(ui.queryByRole('alert')?.textContent).toContain("Couldn't confirm the deletion");
  expect(remove).toBeInTheDocument();
  if (action === 'Escape') await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  else await fireEvent.click(ui.getByText(action));
  if (action === 'Try again') expect(deletes).toHaveLength(2);
  else expect(remove).toHaveFocus();
  expect(ui.queryByRole('dialog')).toBeNull();
  await expect(flushPendingWrites()).resolves.toBeUndefined();
  answer(new Response(null, { status: 204 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.getByText('No notes yet.')).toBeVisible();
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it('returns focus to Remove note on Escape without deleting', async () => {
  const { ui, remove, deletes } = await openRemoval();
  expect(ui.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(ui.queryByRole('dialog')).toBeNull();
  expect(remove).toHaveFocus();
  expect(deletes).toEqual([]);
});
