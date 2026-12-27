import { test, expect, type Page } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

async function openWorkspace(page: Page, url = '/app') {
  // Core requests start on mount, after the shortcut listener is installed.
  const mounted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/entities');
  await page.goto(url);
  await mounted;
}

for (const width of [320, 375]) {
  test(`palette launcher label fits its button at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/app');
    await page.getByRole('button', { name: 'Continue at this size' }).click();
    const launcher = page.getByRole('button', { name: 'Search/command palette', exact: true });
    const text = launcher.getByText('Search/command palette', { exact: true });
    await expect(text).toBeVisible();
    const button = (await launcher.boundingBox())!;
    const label = (await text.boundingBox())!;
    expect(label.y).toBeGreaterThanOrEqual(button.y);
    expect(label.y + label.height).toBeLessThanOrEqual(button.y + button.height);
    expect(label.x).toBeGreaterThanOrEqual(button.x);
    expect(label.x + label.width).toBeLessThanOrEqual(button.x + button.width);
    await launcher.click();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  });
}

test('searches names and types, opens the selected entity, and restores focus on dismissal', async ({ page, request }) => {
  const name = `Palette Elara ${Date.now()}`;
  await request.post('/api/entities', { data: { type: 'Character', name } });
  await openWorkspace(page);
  const launcher = page.getByRole('button', { name: 'Search/command palette', exact: true });
  await expect(launcher).toHaveText('Search/command palette');
  await launcher.click();
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  const search = palette.getByRole('combobox');
  await expect(search).toBeFocused();
  await search.fill(`${name} character`);
  await expect(palette.getByRole('option')).toHaveCount(1);
  await search.press('Enter');
  const entity = page.getByRole('dialog', { name, exact: true });
  await expect(entity).toBeVisible();
  await expect(entity).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(palette).not.toBeVisible();
  await expect(entity).toBeFocused();
  await launcher.click();
  await search.fill('no-such-entry-938472');
  await expect(palette.getByRole('status')).toContainText('No matches');
  await search.press('Enter');
  await expect(palette).toBeVisible();
  await search.press('Escape');
  await expect(launcher).toBeFocused();
});

test('launches apps with arrow keys, traps focus, and keeps window shortcuts inside the palette', async ({ page }) => {
  await openWorkspace(page);
  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  const search = palette.getByRole('combobox');
  await expect(search).toBeFocused();
  await search.fill('story');
  await expect(palette.getByRole('option', { selected: true })).toContainText('Story Graph');
  await search.press('ArrowDown');
  await expect(palette.getByRole('option', { selected: true })).toContainText('Story Player');
  await search.press('Enter');
  const player = page.getByRole('dialog', { name: 'Story Player', exact: true });
  await expect(player).toBeVisible();
  await page.keyboard.press('Control+k');
  await search.press('Control+w');
  await expect(player).toBeAttached();
  await search.press('Tab');
  await expect(palette.getByRole('button', { name: 'Close command palette' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  await search.press('Control+k');
  await expect(palette).not.toBeVisible();
});

test('opens notebook notes across folders and preserves an unsaved draft', async ({ page, request }) => {
  const suffix = Date.now();
  const folder = await (await request.post('/api/notes/folders', { data: { name: `Palette folder ${suffix}` } })).json();
  const first = await (await request.post('/api/notes/entries', { data: { name: `Palette note Aster ${suffix}`, body: 'Original A', parentId: folder.id } })).json();
  const second = await (await request.post('/api/notes/entries', { data: { name: `Palette note Birch ${suffix}`, body: 'Original B', parentId: folder.id } })).json();
  await openWorkspace(page);
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  const search = palette.getByRole('combobox');
  async function openNote(name: string) {
    await page.keyboard.press('Control+k');
    await search.fill(name);
    await expect(palette.getByRole('option')).toHaveCount(1);
    await search.press('Enter');
  }
  await openNote(first.name);
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  const editor = notes.getByPlaceholder('Start writing...');
  await expect(editor).toHaveValue('Original A');
  await page.route(`**/api/notes/entries/${first.id}`, route => route.request().method() === 'PATCH' ? route.fulfill({ status: 503, body: 'Unavailable' }) : route.continue());
  await editor.fill('Keep this unfinished draft.');
  await openNote(second.name);
  await expect(editor).toHaveValue('Original B');
  await openNote(first.name);
  await expect(editor).toHaveValue('Keep this unfinished draft.');
});

test('shows load failures with retry while keeping app commands available', async ({ page }) => {
  let fail = true;
  await page.route('**/api/entities', route => fail ? route.fulfill({ status: 503, body: 'Unavailable' }) : route.continue());
  await openWorkspace(page);
  await page.getByRole('button', { name: 'Search/command palette', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  await expect(palette.getByRole('alert')).toContainText("Couldn't load your story.");
  await expect(palette.getByRole('option', { name: 'Settings App', exact: true })).toBeVisible();
  fail = false;
  await palette.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(palette.getByRole('alert')).toHaveCount(0);
});

test('searches only the current story', async ({ page, request }) => {
  const name = `Only original ${Date.now()}`;
  await request.post('/api/entities', { data: { type: 'Location', name } });
  const story = await (await request.post('/api/stories', { data: { name: `Palette isolated ${Date.now()}` } })).json();
  await openWorkspace(page, `/app?story=${story.id}`);
  await page.getByRole('button', { name: 'Search/command palette', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  await palette.getByRole('combobox').fill(name);
  await expect(palette.getByRole('option')).toHaveCount(0);
  await expect(palette.getByText('Loading story entries… Apps are available below.')).toHaveCount(0);
});

test('retries a failed notebook load and reuses it when reopening', async ({ page }) => {
  let loads = 0;
  await page.route('**/api/notes/entries', async route => {
    loads++;
    await route.fulfill(loads === 1
      ? { status: 503, body: 'Unavailable' }
      : { json: [] });
  });
  await openWorkspace(page);
  const launcher = page.getByRole('button', { name: 'Search/command palette', exact: true });
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  await launcher.click();
  await expect(palette.getByRole('alert')).toContainText("Couldn't refresh notebook notes.");
  await palette.getByRole('button', { name: 'Retry notes' }).click();
  await expect(palette.getByRole('alert')).toHaveCount(0);
  await expect(palette.getByText('Loading notebook notes…')).toHaveCount(0);
  await palette.getByRole('combobox').press('Escape');
  await launcher.click();
  await expect(palette.getByText('Loading notebook notes…')).toHaveCount(0);
  await expect(palette.getByRole('combobox')).toBeFocused();
  expect(loads).toBe(2);
});

test('refreshes cached notes after edits from entity details', async ({ page, request }) => {
  const suffix = Date.now();
  const name = `Palette note host ${suffix}`;
  await request.post('/api/entities', { data: { type: 'Location', name } });
  await openWorkspace(page);
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  const search = palette.getByRole('combobox');
  await page.keyboard.press('Control+k');
  await expect(palette.getByText('Loading notebook notes…')).toHaveCount(0);
  await search.fill(name);
  await expect(palette.getByRole('option')).toHaveCount(1);
  await search.press('Enter');
  const detail = page.getByRole('dialog', { name, exact: true });
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  const notes = detail.getByRole('region', { name: 'Notes', exact: true });
  await notes.getByRole('button', { name: '+ Add note', exact: true }).click();
  await expect(notes.getByText('Untitled Note', { exact: true })).toBeVisible();
  await expect(notes.getByRole('button', { name: '+ Add note', exact: true })).toBeEnabled();
  await page.keyboard.press('Control+k');
  await search.fill('Untitled Note');
  await expect(palette.getByRole('option', { name: 'Untitled Note Notebook note', exact: true })).toBeVisible();
  await search.press('Escape');
  await notes.getByRole('button', { name: 'Rename', exact: true }).click();
  const rename = notes.locator('.inline-edit-input');
  const renamed = `Attached palette note ${suffix}`;
  let releaseRename!: () => void;
  const pendingRename = new Promise<void>(resolve => { releaseRename = resolve; });
  await page.route('**/api/entities/*', async route => {
    if (route.request().method() === 'PATCH') await pendingRename;
    await route.continue();
  });
  await rename.fill(renamed);
  const saved = page.waitForResponse(response => response.url().includes('/api/entities/') && response.request().method() === 'PATCH');
  await rename.press('Enter');
  await page.keyboard.press('Control+k');
  await search.fill(renamed);
  await expect(palette.getByRole('option')).toHaveCount(0);
  releaseRename();
  await saved;
  await expect(palette.getByRole('option')).toHaveCount(1);
  await search.press('Enter');
  const notebook = page.getByRole('dialog', { name: 'Notes', exact: true });
  await expect(notebook.getByPlaceholder('Entry title')).toHaveValue(renamed);
  await notebook.getByRole('button', { name: 'Back to notes', exact: true }).click();
  await expect(notebook.getByText('Select a folder to view notes')).toBeVisible();
  await notebook.getByRole('button', { name: 'Close', exact: true }).click();
  const deleted = page.waitForResponse(response => response.url().includes('/api/entities/') && response.request().method() === 'DELETE');
  const remove = notes.getByRole('button', { name: 'Remove note', exact: true });
  await remove.press('Enter');
  const question = notes.getByRole('dialog');
  await expect(question).toContainText(renamed);
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await remove.click();
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  expect((await deleted).ok()).toBe(true);
  await expect(question).toBeHidden();
  await page.keyboard.press('Control+k');
  await search.fill(renamed);
  await expect(palette.getByText('Loading notebook notes…')).toHaveCount(0);
  await expect(palette.getByRole('option')).toHaveCount(0);
});

test('keeps the selected app when notebook results arrive', async ({ page }) => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/notes/entries', async route => {
    await ready;
    await route.fulfill({ json: [{ id: 'late-note', name: 'Story Aardvark', data: {}, parentId: null, position: null }] });
  });
  await openWorkspace(page);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  const search = palette.getByRole('combobox');
  await search.fill('story');
  await search.press('ArrowDown');
  await expect(palette.getByRole('option', { selected: true })).toContainText('Story Player');
  release();
  await expect(palette.getByRole('option', { name: 'Story Aardvark Notebook note' })).toBeVisible();
  await expect(palette.getByRole('option', { selected: true })).toContainText('Story Player');
  await search.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Story Player', exact: true })).toBeVisible();
});
