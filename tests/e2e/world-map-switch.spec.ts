import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { watchLoading } from './helpers/map-loading.js';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS, E2E_USER_ID } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1600, height: 1000 } });

// Sample the centres of both painted runs, including the frame Pixi holds behind the overlay.
async function picture(win: Locator) {
	return win.locator('.pixi-stage canvas').evaluate(async (source: HTMLCanvasElement) => {
		await new Promise(requestAnimationFrame);
		const copy = document.createElement('canvas');
		copy.width = 32;
		copy.height = 24;
		const ctx = copy.getContext('2d')!;
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(source, 0, 0, 32, 24);
		function grass(x: number, y: number, count: number) {
			return ctx.getImageData(x, y, count, 1).data.filter((g, i) => i % 4 === 1 && g > 65).length;
		}
		return [grass(5, 11, 5), grass(12, 13, 3)];
	});
}

async function pair(page: Page, request: APIRequestContext) {
	await clearAll(request);
	async function post(url: string, data: unknown) {
		const response = await request.post(url, { data });
		expect(response.ok(), await response.text()).toBe(true);
		return response.json();
	}
	await post('/api/entities', { type: 'Act', name: 'Departure', position: 0 });
	async function make(name: string, x: number, y: number, count: number) {
		const locationId = (await post('/api/entities', { type: 'Location', name })).id;
		const { id } = await post('/api/maps', { name, locationId });
		const data = { width: 1024, height: 768, gridCellsX: 32, gridCellsY: 24 };
		expect((await request.patch(`/api/maps/${id}`, { data })).ok()).toBe(true);
		const cells = Array.from({ length: count }, (_, i) => ({ x: x + i, y, biome: 'Grass' }));
		await post(`/api/maps/${id}/events`, { tPosition: 0, kind: 'paint_cells', payloadJsonb: { cells } });
		return { id, locationId };
	}
	const hill = await make('Hill', 5, 11, 5);
	const bay = await make('Bay', 12, 13, 3);
	await page.addInitScript(({ userId, hillId, locationId }) => {
		localStorage.setItem('tutorial-dismissed', 'true');
		if (sessionStorage.getItem('betwixt-windows-v1')) return;
		const frame = { appId: 'world-map', width: 800, height: 920, y: 0, minimized: false, maximized: false };
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ ...frame, x: 0, id: 'world-map', entityId: null, mapTarget: { id: hillId }, zIndex: 100 },
			{ ...frame, x: 800, id: `world-map-${locationId}`, entityId: locationId, zIndex: 101 }
		] }));
	}, { userId: E2E_USER_ID, hillId: hill.id, locationId: bay.locationId });
	await page.goto('/app');
	const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
	const left = maps.first(), right = maps.last();
	await expect(maps).toHaveCount(2);
	await expect.poll(() => picture(left)).toEqual([5, 0]);
	await expect.poll(() => picture(right)).toEqual([0, 3]);
	await right.getByLabel('Active map').selectOption(hill.id);
	await expect.poll(() => picture(right)).toEqual([5, 0]);
	await left.getByLabel('Active map').selectOption(bay.id);
	await expect.poll(() => picture(left)).toEqual([0, 3]);
	return { left, right, bay, hill };
}

for (const delay of ['none', 'all reads', 'image only']) {
	test(`switch to a map visible next door: ${delay}`, async ({ page, request }) => {
		// As in a dev checkout without the tile pack: flat Grass is visible, but
		// there is no cached texture. The next window will try the sprite again.
		await page.route('**/api/sprites/**', route => route.fulfill({ status: 404 }));
		const { left, right, bay } = await pair(page, request);
		if (delay === 'none') {
			for (const win of [right, left]) await win.getByRole('button', { name: 'Minimize', exact: true }).click();
			await expect(page.locator('.map-switcher')).toHaveCount(0);
			await page.reload();
			for (const label of ['Bay', 'World Map']) {
				await page.getByTitle('World Map', { exact: true }).hover();
				await page.locator('.picker-item.minimized').filter({ hasText: label }).click();
			}
			await expect.poll(() => picture(left)).toEqual([0, 3]);
			await expect.poll(() => picture(right)).toEqual([5, 0]);
		}
		for (const win of [left, right]) await expect(win.getByRole('button', { name: 'Draw region' })).toBeEnabled();
		const stay = await watchLoading(left);
		const switching = await watchLoading(right);
		const gate = Promise.withResolvers<void>();
		if (delay !== 'none') await page.route('**/api/**', async route => {
			if (route.request().method() === 'GET' && (delay === 'all reads' || route.request().url().includes('/sprites/'))) {
				await gate.promise;
			}
			await route.continue(); // Let the held texture succeed.
		});
		const sprite = page.waitForRequest('**/api/sprites/Grass/**');
		try {
			await right.getByLabel('Active map').selectOption(bay.id);
			await sprite;
			await expect(right.locator('.map-switcher option:checked')).toHaveText('Bay');
			if (delay !== 'none') {
				expect(await picture(right)).toEqual([5, 0]);
				await expect(right.getByText('Loading map…')).toBeVisible();
				expect(await picture(left)).toEqual([0, 3]);
			}
		} finally {
			gate.resolve();
		}
		await expect(right.locator('.map-loading-overlay')).toBeHidden();
		await expect.poll(() => picture(right)).toEqual([0, 3]);
		expect(await switching.jsonValue()).toContain('Loading map…');
		expect(await stay.jsonValue()).toEqual([]);
	});
}

test('painting and Undo never cover the active canvas', async ({ page, request }) => {
	const { left, bay } = await pair(page, request);
	await expect(left.getByRole('button', { name: 'Draw region' })).toBeEnabled();
	const messages = await watchLoading(left);
	await left.getByTestId('map-tool-selector').getByText('Brush', { exact: true }).click();
	const painted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/maps/${bay.id}/events`));
	await left.locator('.pixi-stage canvas').click();
	await painted;
	await left.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect(left.getByRole('button', { name: 'Redo', exact: true })).toBeEnabled();
	expect(await messages.jsonValue()).toEqual([]);
});

test('superseded, imageless, hex and broken image destinations release the overlay', async ({ page, request }) => {
	const gate = Promise.withResolvers<void>();
	await page.route('**/broken.png', async route => {
		await gate.promise;
		await route.fulfill({ status: 404 });
	});
	const { right, bay, hill } = await pair(page, request);
	const picker = right.getByLabel('Active map');
	const overlay = right.locator('.map-loading-overlay');
	const draw = right.getByRole('button', { name: 'Draw region' });
	const make = async (name: string, data: object) => {
		const { id } = await (await request.post('/api/maps', { data: { name } })).json();
		expect((await request.patch(`/api/maps/${id}`, { data: { width: 640, height: 480, ...data } })).ok()).toBe(true);
		return id;
	};
	const broken = await make('Broken', { baseImageUrl: '/broken.png' });
	const hex = await make('Hex', { gridType: 'hex' });
	await page.reload();
	await picker.selectOption(hill.id);
	await expect(draw).toBeEnabled();
	const fetching = page.waitForRequest('**/broken.png');
	try {
		await picker.selectOption(broken);
		await fetching;
		await picker.selectOption(bay.id);
		await expect(overlay).toBeHidden();
		await expect.poll(() => picture(right)).toEqual([0, 3]);
	} finally {
		gate.resolve();
	}
	for (const id of [hex, broken, hill.id]) {
		await picker.selectOption(id);
		await expect(overlay).toBeHidden();
		await expect(draw).toBeEnabled();
	}
});
