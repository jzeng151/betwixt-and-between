import { expect, test } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ request }) => clearAll(request));

test('the narrow dock fits above the viewport edge and opens a labeled character editor', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/app');
  await page.getByRole('button', { name: 'Continue at this size' }).click();
  const dock = page.getByRole('navigation', { name: 'Workspace' });
  await expect(dock).toBeVisible();
  for (const button of await dock.getByRole('button').all()) {
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await page.getByRole('button', { name: 'Create a character' }).click();
  const editor = page.getByRole('dialog', { name: 'New Character' });
  await expect(editor.getByRole('combobox', { name: 'Character role' })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Pick icon' })).toBeVisible();
  await editor.getByRole('radio', { name: 'Name only' }).check();
  await expect(editor.getByRole('radio', { name: 'Name only' })).toBeChecked();
});

test('the outline and timeline use story order, not insertion order', async ({ page, request }) => {
  const act = await (await request.post('/api/entities', { data: { type: 'Act', name: 'The crossing', position: 0 } })).json();
  for (const [position, name] of [[1, 'The bridge'], [0, 'The letter']] as const) {
    const created = await request.post('/api/entities', { data: { type: 'Scene', parentId: act.id, name, position } });
    expect(created.ok()).toBeTruthy();
  }
  await page.goto('/app');
  const outline = page.getByRole('region', { name: 'Outline' }).getByRole('button');
  await expect(outline).toContainText(['The crossing', 'The letter', 'The bridge']);
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Timeline', exact: true }).click();
  await expect(page.locator('.scene-cell')).toContainText(['The letter', 'The bridge']);
  await expect(page.getByText('The letter', { exact: true }).filter({ visible: true })).toHaveCount(1);
});

test('Home preserves a local character draft without publishing it', async ({ page, request }) => {
  const writes: string[] = [];
  page.on('request', r => {
    if (new URL(r.url()).pathname.startsWith('/api/entities') && r.method() !== 'GET') writes.push(r.method());
  });
  await page.goto('/app');
  await page.getByRole('button', { name: 'Create a character' }).click();
  await page.getByPlaceholder('Affiliation').fill('Couriers');
  await page.getByRole('button', { name: 'Story home' }).click();
  await page.getByRole('button', { name: 'Resume character draft' }).click();
  await expect(page.getByPlaceholder('Affiliation')).toHaveValue('Couriers');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Create a character' })).toBeFocused();
  expect(writes).toEqual([]);
  expect(await (await request.get('/api/entities')).json()).toEqual([]);
});

test('Home keeps the unfinished story name when returning to Settings', async ({ page }) => {
  await page.goto('/app');
  const dock = page.getByRole('navigation', { name: 'Workspace' });
  const settings = dock.getByRole('button', { name: 'Settings', exact: true });
  await settings.click();
  await page.getByRole('button', { name: 'Stories', exact: true }).click();
  const title = page.getByLabel('Current story name');
  await title.fill('Unsubmitted title');
  await dock.getByRole('button', { name: 'Story home' }).click();
  await expect(page.getByRole('main')).toBeVisible();
  await settings.click();
  await expect(title).toHaveValue('Unsubmitted title');
});

test('narrow Wiki keeps keyboard focus when switching between the list and an entry', async ({ page, request }) => {
  for (const name of ['Ivo Arden', 'Mara']) {
    const created = await request.post('/api/entities', { data: { name, type: 'Character' } });
    expect(created.ok()).toBeTruthy();
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/app');
  await page.getByRole('button', { name: 'Continue at this size' }).click();
  await page.getByRole('button', { name: 'Wiki', exact: true }).click();
  const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
  const item = wiki.getByRole('button', { name: 'Ivo Arden' });
  await item.press('Enter');
  await expect(wiki.getByRole('button', { name: 'All entries' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(item).toBeFocused();

  // Move the selected character past Mara in the alphabetical list.
  await page.keyboard.press('Enter');
  await wiki.getByRole('button', { name: 'Edit', exact: true }).press('Enter');
  const title = wiki.getByPlaceholder('Untitled', { exact: true });
  await title.fill('Zoe Arden');
  const renamed = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/api/entities/'));
  await title.press('Enter');
  expect((await renamed).ok()).toBeTruthy();
  await wiki.getByRole('button', { name: 'Done editing' }).press('Enter');
  await wiki.getByRole('button', { name: 'All entries' }).press('Enter');
  await expect(wiki.getByRole('button', { name: 'Zoe Arden' })).toBeFocused();
});

test('a floating wiki stays reachable as the desk shrinks and restores its desktop bounds', async ({ page }) => {
  await page.goto('/app');
  await page.getByRole('button', { name: 'Wiki', exact: true }).click();
  const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
  const original = await wiki.boundingBox();
  await page.setViewportSize({ width: 1000, height: 660 });
  await page.getByRole('button', { name: 'Continue at this size' }).click();
  for (const width of [1000, 761, 760, 320, 850]) {
    await page.setViewportSize({ width, height: 660 });
    await expect(wiki.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({ ratio: 1 });
    await expect.poll(() => wiki.evaluate(el => {
      const box = el.getBoundingClientRect();
      const dock = document.querySelector('.taskbar')!.getBoundingClientRect();
      return box.x >= 0 && box.y >= 0 && box.right <= innerWidth && box.bottom <= dock.top;
    })).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => wiki.boundingBox()).toEqual(original);
  await wiki.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('main')).toBeVisible();
});

test('Connected only follows visible edges and can always restore the full graph', async ({ page, request }) => {
  const people = [];
  for (const name of ['Mara', 'Nell', 'Ivo']) {
    people.push(await (await request.post('/api/entities', { data: { type: 'Character', name } })).json());
  }
  const rel = await request.post('/api/relationships', { data: { type: 'allied_with', fromId: people[0].id, toId: people[1].id } });
  expect(rel.ok()).toBeTruthy();
  await page.goto('/app');
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Story Graph', exact: true }).click();
  const graph = page.getByRole('dialog', { name: 'Story Graph' });
  const filter = graph.getByRole('button', { name: 'Connected only' });
  await filter.click();
  await expect(graph.getByRole('button', { name: 'Open Mara' })).toBeVisible();
  await expect(graph.getByRole('button', { name: 'Open Ivo' })).toHaveCount(0);
  await graph.getByRole('button', { name: 'Toggle allied with edges' }).click();
  await expect(graph.getByText(/No visible connections/)).toBeVisible();
  await filter.click();
  await expect(graph.getByRole('button', { name: 'Open Ivo' })).toBeVisible();
});

for (const scenario of [
  {
    name: 'retained positions',
    entries: [['Character', 'Zinn'], ['Character', 'Ash'], ['Character', 'Kite'], ['Character', 'Beryl']],
    links: [['rivals', 'Zinn', 'Kite']],
    reset: false
  },
  {
    name: 'positions cleared by Reset view',
    entries: [['Event', 'Race'], ['Character', 'Ash'], ['Location', 'Bay'], ['Location', 'Lake'], ['Character', 'Zinn']],
    links: [['takes_place_at', 'Race', 'Bay'], ['located_at', 'Ash', 'Lake']],
    reset: true
  }
]) {
  test(`applying a filtered layout leaves room for returning nodes: ${scenario.name}`, async ({ page, request }) => {
    const ids = new Map<string, string>();
    for (const [type, name] of scenario.entries) {
      const response = await request.post('/api/entities', { data: { type, name } });
      expect(response.ok()).toBeTruthy();
      ids.set(name, (await response.json()).id);
    }
    for (const [type, from, to] of scenario.links) {
      const rel = await request.post('/api/relationships', { data: { type, fromId: ids.get(from), toId: ids.get(to) } });
      expect(rel.ok()).toBeTruthy();
    }
    await page.goto('/app');
    await page.getByRole('button', { name: 'Story Graph', exact: true }).click();
    const graph = page.getByRole('dialog', { name: 'Story Graph' });
    const button = (name: string) => graph.getByRole('button', { name, exact: true });
    const cards = graph.getByRole('button', { name: /^Open .* (Character|Location|Event)$/ });
    const apply = async () => {
      await button('Toggle layout settings').click();
      const saved = page.waitForResponse(r => r.url().includes('/api/canvas-positions') && r.request().method() === 'PUT');
      await button('Apply layout').click();
      expect((await saved).ok()).toBeTruthy();
      await expect(graph.getByText('Laying out…')).toBeHidden();
      await button('Toggle layout settings').click();
    };

    await button('Maximize').click();
    await expect(cards).toHaveCount(ids.size);
    await apply();
    await button('Connected only').click();
    const linked = new Set(scenario.links.flatMap(([, from, to]) => [from, to]));
    await expect(cards).toHaveCount(linked.size);
    if (scenario.reset) await button('Reset view').click();
    await apply();
    await button('Connected only').click();
    await expect(cards).toHaveCount(ids.size);

    const overlaps = await cards.evaluateAll(nodes => {
      const boxes = nodes.map(n => n.getBoundingClientRect());
      return boxes.some((a, i) => boxes.slice(i + 1).some(b =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
    });
    expect(overlaps).toBe(false);
  });
}
