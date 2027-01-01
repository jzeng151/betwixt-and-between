import { afterEach, expect, it, vi } from 'vitest';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { flushPendingWrites } from '$lib/stores/pending-writes.js';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import NotesSection from '$lib/components/NotesSection.svelte';

afterEach(() => {
  cleanup();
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
  expect(await ui.findByRole('alert')).toHaveTextContent("Couldn't confirm the title was saved.");
  expect(ui.getByText('Keep this')).toBeVisible();
  expect(note.name).toBe('Before');
  await fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(ui.queryByRole('alert')).toBeNull());
  expect(names).toEqual(['Keep this', 'Keep this']);
  expect(note.name).toBe('Keep this');
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});
