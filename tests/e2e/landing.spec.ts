import { test, expect } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`landing example is clearly illustrative at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/auth/login');
    const loginBackground = await page.locator('body').evaluate((body) => getComputedStyle(body).backgroundColor);
    await page.goto('/');
    await page.getByRole('link', { name: 'Explore the field guide' }).click();
    await expect(page).toHaveURL(/#field-guide$/);
    await expect(page.getByRole('heading', { name: 'The Ashenveil crossing' })).toBeInViewport();
    for (const name of ['Story Graph', 'Timeline', 'World Map']) {
      await expect(page.getByRole('figure', { name })).toBeVisible();
    }
    await expect(page).toHaveTitle(/Betwixt and Between/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const action = page.getByRole('link', { name: 'Open the workspace', exact: true }).first();
    await expect(action).toBeVisible();
    await action.click();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.locator('body')).toHaveCSS('background-color', loginBackground);
  });
}

test.describe('Static field guide', () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 720 } });
  test('landing guide and workspace link work without JavaScript', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('link', { name: 'Explore the field guide' }).click();
    await expect(page.getByRole('heading', { name: 'The Ashenveil crossing' })).toBeInViewport();
    await page.getByRole('link', { name: 'Open the workspace', exact: true }).last().click();
    await expect(page).toHaveURL(/\/auth\/login$/);
  });
});

test.describe('App route migration', () => {
  test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
  test('/app offers a useful empty workspace', async ({ page, request }) => {
    await clearAll(request);
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/app');
    await expect(page.locator('.app-shell')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Who’s in your story?' })).toBeVisible();

    const createCharacter = page.getByRole('button', { name: 'Create a character' });
    await createCharacter.click();
    const form = page.getByRole('dialog', { name: 'New Character' });
    const name = form.locator('.entity-detail-title input');
    await expect(name).toBeFocused();
    await name.fill('Discard me');
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(createCharacter).toBeFocused();
    await page.reload();
    await expect(createCharacter).toBeVisible();
    await page.getByTitle('Characters', { exact: true }).click();
    await expect(page.getByPlaceholder('Search characters…')).toBeVisible();
    await expect(page.getByText('No characters yet.')).toBeVisible();
  });

  test('/app loads project data after the viewport expands', async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    let entityRequests = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/entities') entityRequests += 1;
    });

    await page.goto('/app');
    await expect(page.getByRole('button', { name: 'Continue at this size' })).toBeVisible();
    expect(entityRequests).toBe(0);

    await page.setViewportSize({ width: 1400, height: 800 });
    await expect.poll(() => entityRequests).toBe(1);
    await expect(page.locator('.app-shell')).toBeVisible();
  });

});
