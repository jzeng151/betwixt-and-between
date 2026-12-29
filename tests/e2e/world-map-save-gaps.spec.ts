import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 2080, height: 1340 } });

async function openMap(page: Page, request: APIRequestContext, setup: 'pair' | 'wide' | 'hero' | 'one' = 'one') {
	await clearAll(request);
	async function post(url: string, data: object) {
		const response = await request.post(url, { data });
		expect(response.ok(), await response.text()).toBe(true);
		return response.json();
	}
	const locationId = setup === 'hero' ? (await post('/api/entities', { type: 'Location', name: 'Port' })).id : undefined;
	if (locationId) await post('/api/entities', { type: 'Character', name: 'Scout' });
	async function seed(name: string) {
		const { id } = await post('/api/maps', { name });
		expect((await request.patch(`/api/maps/${id}`, { data: {
			baseImageUrl: 'about:blank', width: 640, height: 480, locationId,
			...(setup === 'wide' ? { gridCellsX: 128, gridCellsY: 96 } : {})
		} })).ok()).toBe(true);
		return id as string;
	}
	const id = await seed('Atlas');
	if (setup === 'pair') await seed('Bay');
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	await page.goto('/app');
	const dock = page.getByTitle('World Map', { exact: true });
	await dock.click();
	const win = page.getByRole('dialog', { name: 'World Map', exact: true });
	const button = (name: string) => win.getByRole('button', { name, exact: true });
	await button('Maximize').click();
	const canvas = win.locator('.pixi-stage canvas');
	await expect(canvas).toBeVisible();
	await expect(button('Draw region')).toBeEnabled();
	const path = `/api/maps/${id}`;
	const detail = async () => (await request.get(path)).json();
	const rows = async () => (await (await request.get(`${path}/events`)).json()).rows;
	const selected = win.getByLabel('Active map');
	return { win, button, path, canvas, rows, detail, selected, dock, locationId };
}

const warns = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

test('the dock restores the chosen map', async ({ page, request }) => {
	const { button, canvas, selected, dock } = await openMap(page, request, 'pair');
	const first = await selected.inputValue();
	const other = (await selected.locator('option').evaluateAll(nodes => nodes.map(n => (n as HTMLOptionElement).value))).find(id => id !== first)!;
	await selected.selectOption(other);
	await expect(button('Draw region')).toBeEnabled();
	await button('Brush').click();
	const saved = page.waitForResponse(r => r.url().endsWith(`/maps/${other}/events`) && r.request().method() === 'POST');
	await canvas.click();
	expect((await saved).status()).toBe(201);
	await button('Minimize').click();
	await expect(canvas).toHaveCount(0);
	await dock.click();
	await expect(canvas).toBeVisible();
	await expect(selected).toHaveValue(other);
	await expect(button('Undo')).toBeEnabled();
	await button('Brush').click();
	const next = page.waitForResponse(r => r.url().endsWith('/events') && r.request().method() === 'POST');
	await canvas.click({ position: { x: 150, y: 200 } });
	expect((await next).url()).toContain(`/maps/${other}/events`);
});
