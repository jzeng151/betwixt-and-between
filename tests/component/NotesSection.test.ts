import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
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
