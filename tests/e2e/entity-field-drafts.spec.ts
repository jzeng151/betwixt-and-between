import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

async function openEntry(page: Page, request: APIRequestContext) {
  const name = `Field shortcut ${Date.now()}`;
  const response = await request.post('/api/entities', { data: { name, type: 'Location' } });
  expect(response.ok()).toBeTruthy();
  const { id } = await response.json();
  await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
  await page.goto('/app');
  await page.getByRole('button', { name: 'Search/command palette', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const search = palette.getByRole('combobox');
  await search.fill(name);
  await expect(palette.getByRole('option')).toHaveCount(1);
  await search.press('Enter');

  const win = page.getByRole('dialog', { name, exact: true });
  await win.getByRole('button', { name: 'Edit', exact: true }).click();
  return { id, win, body: win.locator('[data-field="body"] textarea') };
}

test('Ctrl+W saves a focused entry field even when the browser skips blur', async ({ page, request }) => {
  const { id, win, body } = await openEntry(page, request);
  await body.fill('Above the old mill');
  await expect(body).toBeFocused();
  await body.press('Control+w');
  await expect(win).toHaveCount(0);
  await expect.poll(async () => {
    const entries = await (await request.get('/api/entities')).json();
    return entries.find((entry: { id: string }) => entry.id === id)?.data.body;
  }).toBe('Above the old mill');
});

test('deleting an entry with a failed edit lets Account sign out without acknowledgement', async ({ page, request }) => {
  const { id, win, body } = await openEntry(page, request);
  await page.route(`**/api/entities/${id}`, route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 503, body: 'Unavailable' })
    : route.continue());
  await body.fill('The old mill');
  await body.blur();
  await expect(win.getByRole('button', { name: 'Retry' })).toBeVisible();
  await win.getByRole('button', { name: 'Delete location' }).click();
  const deleted = page.waitForResponse(response => response.url().endsWith(`/api/entities/${id}`)
    && response.request().method() === 'DELETE');
  await win.getByRole('button', { name: 'Delete', exact: true }).click();
  expect((await deleted).ok()).toBe(true);
  await expect(win).toHaveCount(0);
  await page.getByTitle('Settings', { exact: true }).click();
  const settings = page.locator('.window[aria-label="Settings"]');
  await settings.getByRole('button', { name: 'Account', exact: true }).click();
  const signOut = settings.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeEnabled();
  await expect(settings.getByRole('button', { name: 'Acknowledge failed changes' })).toHaveCount(0);
  const leaving = page.waitForRequest(req => req.url().endsWith('/api/auth/sign-out') && req.method() === 'POST');
  await signOut.click();
  await leaving;
});
