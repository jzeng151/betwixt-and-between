import { test, expect } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 1000 } });

test('Notes keeps the latest edit when immediately returning to the folder list', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Autosave regression' } })).json();
  try {
    const entry = await (await request.post('/api/notes/entries', {
      data: { name: 'Opening scene', body: 'Original', parentId: folder.id }
    })).json();
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    await notes.getByText('Autosave regression', { exact: true }).click();
    await notes.getByText('Opening scene', { exact: true }).click();
    await notes.getByPlaceholder('Start writing...').fill('Mara arrives at the harbor.');
    await notes.getByRole('button', { name: 'Back to notes' }).click();
    await expect(notes.getByTitle('New note')).toBeVisible();
    await notes.getByText('Opening scene', { exact: true }).click();
    await expect(notes.getByPlaceholder('Start writing...')).toHaveValue('Mara arrives at the harbor.');
    await notes.getByRole('button', { name: 'Back to notes' }).click();
    await notes.getByTitle('New note').click();
    await expect(notes.getByPlaceholder('Entry title')).toHaveValue('Untitled');
    await expect(notes.getByPlaceholder('Start writing...')).toBeFocused();
    await page.keyboard.type('A fresh start');
    await expect(notes.getByPlaceholder('Start writing...')).toHaveValue('A fresh start');
    await notes.getByRole('button', { name: 'Back to notes' }).click();
    await expect(notes.getByTitle('New note')).toBeVisible();
    const rows = await (await request.get(`/api/notes/entries?folderId=${folder.id}`)).json();
    expect(rows.find((row: { id: string }) => row.id === entry.id).data.body).toBe('Mara arrives at the harbor.');
  } finally {
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

test('New folder keeps keyboard focus off the note and returns it to the opener', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Focus' } })).json();
  try {
    await request.post('/api/notes/entries', { data: { name: 'Safe text', body: 'Original', parentId: folder.id } });
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    await notes.getByText(folder.name, { exact: true }).click();
    await notes.getByText('Safe text').click();
    const open = notes.getByTitle('New folder');
    await open.press('Enter');
    const name = notes.getByLabel('Name', { exact: true });
    await expect.soft(name).toBeFocused();
    await name.fill('First draft');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.type('x');
    await expect(notes.getByPlaceholder('Start writing...')).toHaveValue('Original');
    await expect(notes.getByRole('button', { name: 'Create', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(name).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    await open.press('Enter');
    await name.fill('New ideas');
    await name.press('Enter');
    await expect(notes.getByRole('button', { name: 'New ideas' })).toBeVisible();
    await expect(open).toBeFocused();
    const rows = await (await request.get('/api/notes/folders')).json();
    const created = rows.find((row: { name: string }) => row.name === 'New ideas');
    await request.delete(`/api/notes/folders/${created.id}`);
  } finally {
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

test('Escape cancels a folder rename and Enter commits just once', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Keyboard folder' } })).json();
  try {
    const renames: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'PATCH' && req.url().endsWith(`/api/notes/folders/${folder.id}`)) {
        renames.push(req.postDataJSON().name);
      }
    });
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    const row = notes.getByRole('button', { name: 'Keyboard folder' });
    for (const [name, key] of [['Cancelled', 'Escape'], ['Final name', 'Enter']]) {
      await row.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
      const input = notes.locator('.rename-input');
      await input.fill(name);
      await input.press(key);
      await expect(input).toHaveCount(0);
      expect(renames).not.toContain('Cancelled');
    }
    await expect(notes.getByText('Final name')).toBeVisible();
    expect(renames).toEqual(['Final name']);
  } finally {
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

test('keyboard deletion shows the focused button and asks before removing the note', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Delete by keyboard' } })).json();
  try {
    const entry = await (await request.post('/api/notes/entries', {
      data: { name: 'Keep until confirmed', parentId: folder.id }
    })).json();
    const url = `/api/notes/entries/${entry.id}`;
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    await notes.getByText(folder.name, { exact: true }).click();
    const remove = notes.getByTitle('Delete entry');
    await page.mouse.move(0, 0);
    await remove.focus();
    await expect.soft(remove).toHaveCSS('opacity', '1');
    await remove.press('Enter');
    await expect(remove).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(remove).toHaveAttribute('aria-expanded', 'false');
    await expect(remove).toBeFocused();
    await remove.press('Enter');
    await expect(notes.getByPlaceholder('Start writing...')).toHaveCount(0);
    const cancel = notes.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeVisible();
    await cancel.press('Enter');
    expect((await request.get(url)).status()).toBe(200);
    await remove.press('Space');
    const confirm = notes.getByRole('button', { name: 'Delete', exact: true });
    await expect(confirm).toBeEnabled();
    await confirm.press('Enter');
    await expect(notes.getByText(entry.name, { exact: true })).toHaveCount(0);
    expect((await request.get(url)).status()).toBe(404);
  } finally {
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

test('a conflicting retry keeps both versions until the writer chooses a body', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Versions' } })).json();
  try {
    const entry = await (await request.post('/api/notes/entries', {
      data: { name: 'Compare drafts', body: 'Original', parentId: folder.id }
    })).json();
    const url = `/api/notes/entries/${entry.id}`;
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    await notes.getByText(folder.name, { exact: true }).click();
    await notes.getByText(entry.name, { exact: true }).click();
    await page.route(`**${url}`, route => route.fulfill({ status: 503 }), { times: 1 });
    const editor = notes.getByPlaceholder('Start writing...');
    await editor.fill('My draft');
    const retry = notes.getByText('Retry saving');
    await expect(retry).toBeVisible();
    expect((await request.patch(`/api/entities/${entry.id}`, { data: { data: { body: 'From details' } } })).ok()).toBe(true);
    await retry.click();
    await expect(notes.getByLabel('Saved text', { exact: true })).toHaveValue('From details');
    await expect(editor).toHaveValue('My draft');
    expect((await (await request.get(url)).json()).data.body).toBe('From details');
    await editor.fill('My draft plus details');
    await notes.getByRole('button', { name: 'Save my draft' }).click();
    await expect(notes.getByRole('status')).toHaveText('Saved');
    expect((await (await request.get(url)).json()).data.body).toBe('My draft plus details');
  } finally {
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

test('folder deletion counts nested notes and stops typing while the DELETE reply is held', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: 'Folder to remove' } })).json();
  const url = `/api/notes/folders/${folder.id}`;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const note = await (await request.post('/api/notes/entries', {
      data: { name: 'Open note', body: 'Original', parentId: folder.id }
    })).json();
    const child = await (await request.post('/api/notes/entries', { data: { name: 'Child', parentId: note.id } })).json();
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    const notes = page.locator('.notes-app');
    await notes.getByText(folder.name).click();
    await notes.getByText(note.name).click();
    await notes.getByText(folder.name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(notes.getByText(/2 notes inside/)).toBeVisible();
    await page.route(`**${url}`, async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    await notes.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.poll(async () => (await request.get(`/api/notes/entries/${child.id}`)).status()).toBe(404);
    const body = notes.getByPlaceholder('Start writing...');
    await body.press('x');
    await expect(body).toHaveValue('Original');
    await expect(body).not.toBeEditable();
    release();
    await expect(body).toHaveCount(0);
    await expect(notes.getByText(folder.name)).toHaveCount(0);
  } finally {
    release();
    await request.delete(url);
  }
});
