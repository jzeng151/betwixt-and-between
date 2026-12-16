import { test, expect } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`landing tour opens a preview without leaving the page at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/auth/login');
    const loginBackground = await page.locator('body').evaluate((body) => getComputedStyle(body).backgroundColor);
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('A planner for fiction writers');
    await expect(page).toHaveTitle(/Betwixt and Between/);
    await expect(page.getByRole('button', { name: /^(Play|Pause) animation$/ })).toBeVisible();
    const preview = page.getByRole('button', { name: 'Preview a new story' });
    await preview.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Workspace preview' });
    await expect(dialog.getByText('Create your first character from Home or add a location in the Wiki.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(preview).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const action = page.getByRole('link', { name: 'Open the workspace' }).first();
    await expect(action).toHaveAttribute('href', '/app');
    await expect(action).toBeVisible();
    await action.click();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.locator('body')).toHaveCSS('background-color', loginBackground);
  });
}

test('the preview keeps its controls when reopened before the native close event', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: /^(Play|Pause) animation$/ })).toBeVisible();
  const opener = page.getByRole('button', { name: 'Preview a new story' });
  const preview = page.getByRole('dialog', { name: 'Workspace preview' });
  const close = preview.getByRole('button', { name: 'Close preview' });
  await opener.press('Enter');
  await expect(close).toBeVisible();

  await opener.evaluate(async (button: HTMLButtonElement) => {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    const closed = new Promise<void>(resolve => {
      dialog.addEventListener('close', () => resolve(), { once: true });
    });
    dialog.close();
    button.click();
    await closed;
  });

  await expect(close).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(opener).toBeFocused();
});

test('scene playback keeps the Timeline, Story Graph and World Map in sync across themes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Play animation' })).toBeVisible();
  await page.getByRole('link', { name: 'Explore the Timeline' }).click();
  const scene = page.getByRole('region', { name: 'Scene playback' });
  const player = scene.getByRole('group', { name: 'Timeline preview' });
  const graph = scene.getByRole('button', { name: /^Story Graph/ });
  const map = scene.getByRole('button', { name: /^World Map/ });
  await expect(player).toContainText('Act 1 · Scene 2');
  await expect(scene.getByText(/A and B start on the left bank/)).toBeVisible();
  await expect(graph).toHaveAccessibleName(/Act 1 · Scene 2/);
  const firstMap = await map.locator('img').getAttribute('src');
  const firstGraph = await graph.locator('img').getAttribute('src');
  await player.getByRole('button', { name: 'Next scene' }).click();
  await expect(player).toContainText('Act 2 · Scene 1');
  await expect(scene.getByText(/A moves onto the bridge/)).toBeVisible();
  await expect(map.locator('img')).not.toHaveAttribute('src', firstMap!);
  await expect(graph.locator('img')).not.toHaveAttribute('src', firstGraph!);

  await map.click();
  const preview = page.getByRole('dialog', { name: 'Workspace preview' });
  await preview.getByRole('button', { name: 'Switch to light mode' }).click();
  await expect(preview.getByRole('img')).toHaveAccessibleName(/World Map · Act 2 · Scene 1, light mode/);
  await preview.getByRole('button', { name: 'Story Graph' }).click();
  await page.keyboard.press('ArrowRight');
  await expect(preview.getByRole('img')).toHaveAccessibleName(/Story Graph · Act 2 · Scene 2, light mode/);
  await page.keyboard.press('Escape');
  await expect(map).toBeFocused();
  await expect(scene.getByRole('button', { name: 'Switch to dark mode' })).toBeVisible();
  await expect(scene.getByText(/A joins C on the far bank/)).toBeVisible();
  const finalMap = await map.locator('img').getAttribute('src');
  const finalGraph = await graph.locator('img').getAttribute('src');
  await player.getByRole('button', { name: 'End of scene' }).press('Enter');
  await expect(player.getByRole('button', { name: 'Replay' })).toBeFocused();
  await expect(scene.getByRole('button', { name: /^Timeline · End of scene/ })).toBeVisible();
  await expect(map.locator('img')).toHaveAttribute('src', finalMap!);
  await expect(graph.locator('img')).toHaveAttribute('src', finalGraph!);
  await page.keyboard.press('Enter');
  await expect(player).toContainText('Act 1 · Scene 2');
  await player.getByRole('button', { name: 'Pause' }).click();
  await expect(player.getByRole('button', { name: 'Play preview' })).toBeVisible();
});

test('a short viewport keeps gallery captions and keyboard zoom available', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 256 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Play animation' })).toBeVisible();
  await page.getByRole('button', { name: 'Preview a new story' }).click();
  const preview = page.getByRole('dialog');
  await expect(preview.getByText('Start a story', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(preview.getByText(/Create your first character from Home/)).toBeVisible();
  await preview.getByRole('button', { name: 'Compare light and dark' }).click();
  await preview.getByRole('button', { name: 'View light only' }).press('Enter');
  await expect(preview.getByRole('button', { name: 'View at full size' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(preview.getByRole('button', { name: 'Fit to window' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowRight');
  await expect(preview.getByText(/Give a character a name and a role/)).toBeVisible();
  expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test.describe('App route migration', () => {
  test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
  test('/app offers a useful empty workspace', async ({ page, request }) => {
    await clearAll(request);
    await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
    await page.goto('/');
    await page.getByRole('link', { name: 'Open the workspace' }).last().click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.locator('.app-shell')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Start with one true thing.' })).toBeVisible();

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
