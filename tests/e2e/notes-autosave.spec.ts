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
    await expect(notes.getByPlaceholder('Start writing...')).toHaveCount(0);
    const cancel = notes.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeVisible();
    await cancel.press('Enter');
    expect((await request.get(url)).status()).toBe(200);
    await remove.press('Space');
    await notes.getByRole('button', { name: 'Delete', exact: true }).press('Enter');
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

test('a Wiki rename leaves only the Notes title unresolved, including at both exit barriers', async ({ page, request }) => {
  const tag = Date.now();
  const host = await (await request.post('/api/entities', { data: { type: 'Character', name: `Cass ${tag}` } })).json();
  const folder = await (await request.post('/api/notes/folders', { data: { name: `Cases ${tag}` } })).json();
  const hold = Promise.withResolvers<void>();
  try {
    const note = await (await request.post('/api/notes/entries', {
      data: { name: 'Letter', body: 'Ink', parentId: folder.id }
    })).json();
    const path = `/api/notes/entries/${note.id}`;
    const stored = async () => (await request.get(path)).json();
    expect((await request.post('/api/relationships', {
      data: { type: 'note_of', fromId: note.id, toId: host.id }
    })).ok()).toBe(true);
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByTitle('Wiki', { exact: true }).click();
    const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
    await wiki.getByLabel('Arrange window').selectOption('left');
    await wiki.getByRole('button', { name: host.name, exact: true }).click();
    await wiki.getByRole('button', { name: 'Edit', exact: true }).click();
    const attached = wiki.locator(`details[data-entity-id="${note.id}"]`);
    await attached.getByText('Letter', { exact: true }).click();
    await expect(attached.locator('textarea')).toHaveValue('Ink');
    await page.getByTitle('Notes', { exact: true }).click();
    const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
    await notes.getByLabel('Arrange window').selectOption('right');
    await notes.getByText(folder.name, { exact: true }).click();
    await notes.getByText('Letter', { exact: true }).click();
    const patches: unknown[] = [];
    await page.route(`**${path}`, async route => {
      if (route.request().method() === 'PATCH') {
        patches.push(route.request().postDataJSON());
        await hold.promise;
      }
      await route.continue();
    });
    await notes.getByPlaceholder('Entry title').fill('My title');
    await notes.getByPlaceholder('Start writing...').fill('New paragraph');
    await expect.poll(() => patches).toEqual([
      { name: 'My title', expectedName: 'Letter', body: 'New paragraph', expectedBody: 'Ink' }
    ]);
    await attached.getByRole('button', { name: 'Rename' }).click();
    await attached.locator('input').fill('Wiki title');
    await wiki.getByRole('button', { name: 'Done editing' }).click();
    await expect.poll(stored).toMatchObject({ name: 'Wiki title', data: { body: 'Ink' } });
    const conflict = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'PATCH');
    hold.resolve();
    expect((await conflict).status()).toBe(409);
    await expect.poll(stored).toMatchObject({ name: 'Wiki title', data: { body: 'New paragraph' } });
    await expect(notes.getByLabel('Saved title')).toHaveValue('Wiki title');
    await expect(notes.getByPlaceholder('Entry title')).toHaveValue('My title');

    const target = await (await request.post('/api/stories', { data: { name: `Target ${tag}` } })).json();
    await page.getByTitle('Settings', { exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'Stories', exact: true }).click();
    await settings.getByRole('button', { name: `Open ${target.name}`, exact: true }).click();
    await expect(settings.getByRole('alert')).toContainText('retry your notes');
    await settings.getByRole('button', { name: 'Account', exact: true }).click();
    await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(settings.getByRole('alert')).toContainText('Retry saving in Notes');
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(notes.getByPlaceholder('Entry title')).toHaveValue('My title');
    await notes.getByRole('button', { name: 'Use saved text' }).click();
    await expect(notes.getByRole('status')).toHaveText('Saved');
    expect(patches.slice(1)).toEqual([{ body: 'New paragraph', expectedBody: 'Ink' }]);
    const reloaded = page.waitForEvent('load');
    await page.evaluate(() => location.reload());
    await reloaded;
    expect(await stored()).toMatchObject({ name: 'Wiki title', data: { body: 'New paragraph' } });
  } finally {
    hold.resolve();
    await request.delete(`/api/notes/folders/${folder.id}`);
    await request.delete(`/api/entities/${host.id}`);
  }
});

test('a refusal after the next timer leaves the revised paragraph retryable beside the title conflict', async ({ page, request }) => {
  const folder = await (await request.post('/api/notes/folders', { data: { name: `Revision ${Date.now()}` } })).json();
  const hold = Promise.withResolvers<void>();
  try {
    const note = await (await request.post('/api/notes/entries', {
      data: { name: 'Letter', body: 'Ink', parentId: folder.id }
    })).json();
    const path = `/api/notes/entries/${note.id}`;
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await page.getByTitle('Notes', { exact: true }).click();
    const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
    await notes.getByText(folder.name, { exact: true }).click();
    await notes.getByText('Letter', { exact: true }).click();
    await expect(notes.getByPlaceholder('Entry title')).toHaveValue('Letter');
    expect((await request.patch(path, { data: { name: 'Renamed' } })).ok()).toBe(true);
    await notes.getByPlaceholder('Entry title').fill('My title');
    await expect(notes.getByLabel('Saved title')).toHaveValue('Renamed');

    const patches: unknown[] = [];
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patches.push(route.request().postDataJSON());
      if (patches.length === 1) {
        await hold.promise;
        return route.fulfill({ status: 422 });
      }
      if (patches.length <= 3) return route.fulfill({ status: 503 });
      await route.continue();
    });
    const body = notes.getByPlaceholder('Start writing...');
    await body.fill('First');
    await expect.poll(() => patches).toEqual([{ body: 'First', expectedBody: 'Ink' }]);
    await body.press('End');
    await page.keyboard.type(' revised');
    // Let the second 300 ms timer fire while the first PATCH is still pending.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 500)));
    expect(patches).toHaveLength(1);
    hold.resolve();
    const revised = { body: 'First revised', expectedBody: 'Ink' };
    await expect(notes.getByText('Retry saving')).toBeVisible();
    expect(patches).toHaveLength(1);
    await expect(body).toHaveValue('First revised');

    const target = await (await request.post('/api/stories', { data: { name: `Target ${Date.now()}` } })).json();
    await page.getByTitle('Settings', { exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'Stories', exact: true }).click();
    await settings.getByRole('button', { name: `Open ${target.name}`, exact: true }).click();
    await expect(settings.getByRole('alert')).toContainText('retry your notes');
    await settings.getByRole('button', { name: 'Account', exact: true }).click();
    await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(settings.getByRole('alert')).toContainText('Retry saving in Notes');
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    expect(patches).toEqual([{ body: 'First', expectedBody: 'Ink' }, revised, revised]);
    await notes.getByRole('button', { name: 'Use saved text' }).click();
    await expect(notes.getByPlaceholder('Entry title')).toHaveValue('Renamed');
    await expect(notes.getByRole('status')).toHaveText('Saved');
    expect(patches.slice(1)).toEqual([revised, revised, revised]);
    const load = page.waitForEvent('load');
    await page.evaluate(() => location.reload());
    await load;
    expect(await (await request.get(path)).json()).toMatchObject({ name: 'Renamed', data: { body: 'First revised' } });
  } finally {
    hold.resolve();
    await request.delete(`/api/notes/folders/${folder.id}`);
  }
});

const choiceCases = ['default', 'wide'].flatMap(width => ['title', 'body'].flatMap(field => [
  { width, field, action: 'Save my draft', delay: 0 },
  { width, field, action: 'Use saved text', delay: 0 },
  { width, field, action: 'Use saved text', delay: 300 }
]));

for (const gesture of ['double tap', 'double click', 'triple click']) {
  test.describe(gesture, () => {
    test.use({ hasTouch: gesture === 'double tap' });
    for (const { width, field, action, delay } of choiceCases) {
      test(`${action} for ${field} decides only that field (${width}, check ${delay} ms)`, async ({ page, request }) => {
        const folder = await (await request.post('/api/notes/folders', { data: { name: 'Choices' } })).json();
        try {
          const note = await (await request.post('/api/notes/entries', {
            data: { name: 'Letter', body: 'Ink', parentId: folder.id }
          })).json();
          const path = `/api/notes/entries/${note.id}`;
          const stored = async () => (await request.get(path)).json();
          await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
          await page.goto('/app');
          await page.getByTitle('Notes', { exact: true }).click();
          const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
          if (width === 'wide') await notes.getByLabel('Arrange window').selectOption('right');
          else expect(await notes.boundingBox()).toMatchObject({ width: 320, height: 450 });
          await notes.getByText(folder.name, { exact: true }).click();
          await notes.getByText('Letter', { exact: true }).click();
          const title = notes.getByPlaceholder('Entry title');
          const body = notes.getByPlaceholder('Start writing...');
          await expect(body).toHaveValue('Ink');
          expect((await request.patch(path, { data: { name: 'Wiki title', body: 'Wiki body' } })).ok()).toBe(true);
          await title.fill('My title');
          await body.fill('My body');
          const target = notes.getByRole('button', { name: `${action} for ${field}` });
          await target.scrollIntoViewIfNeeded();
          const box = (await target.boundingBox())!;
          const mine = action === 'Save my draft';
          const isTitle = field === 'title';
          const choices: string[] = [];
          await page.route(`**${path}`, async route => {
            choices.push(route.request().method());
            if (!delay || route.request().method() !== 'GET') return route.continue();
            const response = await route.fetch();
            await new Promise(resolve => setTimeout(resolve, delay));
            await route.fulfill({ response });
          });
          // Keep the pointer fixed as the remaining pair moves under it.
          const x = box.x + box.width / 2;
          const y = box.y + (mine ? box.height / 2 : box.height - 5);
          if (gesture === 'double tap') {
            await page.touchscreen.tap(x, y);
            await page.waitForTimeout(190);
            await page.touchscreen.tap(x, y);
          } else if (gesture === 'double click') await page.mouse.dblclick(x, y, { delay: 110 });
          else await page.mouse.click(x, y, { clickCount: 3, delay: 80 });

          await page.waitForTimeout(600);
          await expect(notes.getByLabel(isTitle ? 'Saved title' : 'Saved text')).toHaveCount(0);
          expect(choices).toEqual([mine ? 'PATCH' : 'GET']);
          await expect(notes.getByLabel(isTitle ? 'Saved text' : 'Saved title')).toBeVisible();
          await expect(isTitle ? body : title).toHaveValue(isTitle ? 'My body' : 'My title');
          await expect.poll(stored).toMatchObject({ name: mine && isTitle ? 'My title' : 'Wiki title',
            data: { body: mine && !isTitle ? 'My body' : 'Wiki body' } });
          const remaining = notes.getByRole('button', { name: mine ? 'Use saved text' : 'Save my draft' });
          if (gesture === 'double tap') await remaining.tap();
          else if (gesture === 'triple click') await remaining.click();
          else await remaining.press(width === 'default' ? 'Enter' : 'Space');
          await expect(notes.getByRole('status')).toHaveText('Saved');
          expect(choices).toEqual(mine ? ['PATCH', 'GET'] : ['GET', 'PATCH']);
          const expected = { name: mine === isTitle ? 'My title' : 'Wiki title',
            data: { body: mine === isTitle ? 'Wiki body' : 'My body' } };
          expect(await stored()).toMatchObject(expected);
          const load = page.waitForEvent('load');
          await page.evaluate(() => location.reload());
          await load;
          expect(await stored()).toMatchObject(expected);
        } finally {
          await request.delete(`/api/notes/folders/${folder.id}`);
        }
      });
    }
  });
}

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
