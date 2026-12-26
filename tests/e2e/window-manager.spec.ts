import { test, expect, type APIRequestContext } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

async function clearEntities(request: APIRequestContext) {
	const ents: Array<{ id: string }> = await (await request.get('/api/entities')).json();
	await Promise.all(ents.map((e) => request.delete(`/api/entities/${e.id}`)));
}

test.describe('Window Manager', () => {
	test.beforeEach(async ({ page, request }) => {
		await clearEntities(request);
		await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
		await page.goto('/app');
	});

	test('open window → appears on screen', async ({ page }) => {
		await page.click('button[title="Characters"]');
		const win = page.locator('.window[aria-label="Characters"]');
		await expect(win).toBeVisible();
		const search = win.getByPlaceholder('Search characters…');
		await search.click();
		await expect(search).toBeFocused();
	});

	test('click taskbar button → window comes to front (z-index check)', async ({ page }) => {
		// Open two windows; Timeline (last opened) gets the higher z-index initially
		await page.click('button[title="Characters"]');
		await page.click('button[title="Timeline"]');

		const charactersWin = page.locator('.window[aria-label="Characters"]');
		const timelineWin = page.locator('.window[aria-label="Timeline"]');

		// Timeline was opened last — it should be on top
		const charZ = await charactersWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		const timeZ = await timelineWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		expect(timeZ).toBeGreaterThan(charZ);

		// Characters is still open but covered. The first click must raise it.
		const button = page.getByTitle('Characters', { exact: true });
		await button.click();
		await expect(charactersWin).toBeVisible();
		await expect(charactersWin).toBeFocused();
		await expect(timelineWin).toBeVisible();
		const charZ2 = await charactersWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		const timeZ2 = await timelineWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		expect(charZ2).toBeGreaterThan(timeZ2);

		await button.click();
		await expect(charactersWin).not.toBeVisible();
		await button.press('Enter');
		await expect(charactersWin).toBeVisible();
		await expect(charactersWin).toBeFocused();
	});

	for (const width of [599, 600, 601, 1280]) {
		test(`keyboard raises a covered window and minimizes only the front one at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 800 });
			if (width < 1280) await page.getByRole('button', { name: 'Continue at this size' }).click();
			const wiki = page.locator('.window[aria-label="Wiki"]');
			const notes = page.locator('.window[aria-label="Notes"]');
			const button = page.getByTitle('Wiki', { exact: true });
			await button.press('Enter');
			await expect(wiki).toBeVisible();
			await page.getByTitle('Notes', { exact: true }).press('Enter');
			await expect(notes).toBeVisible();
			await button.press('Space');
			await expect(wiki).toBeVisible();
			await expect(wiki).toBeFocused();
			await button.press('Enter');
			await expect(wiki).not.toBeVisible();
			await expect(notes).toBeVisible();
		});
	}

	test('a grouped dock picker raises the chosen window and restores a minimized one', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.reload();
		await page.getByRole('button', { name: /Elara/ }).click();
		const detail = page.locator('.window[aria-label="Elara"]');
		await expect(detail).toBeVisible();
		const button = page.getByTitle('Wiki', { exact: true });
		await button.press('Enter');
		const wiki = page.locator('.window[aria-label="Wiki"]');
		await expect(wiki).toBeVisible();
		await button.press('Enter');
		const picker = page.locator('.window-picker');
		await expect(picker.getByRole('button')).toHaveCount(2);
		await page.keyboard.press('Tab');
		const item = picker.getByRole('button', { name: /Elara/ });
		await expect(item).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(detail).toBeFocused();
		await expect(wiki).toBeVisible();
		await detail.getByRole('button', { name: 'Minimize', exact: true }).click();
		await expect(detail).not.toBeVisible();
		await button.hover();
		await item.click();
		await expect(detail).toBeFocused();
		await expect(wiki).toBeVisible();
	});

	test('drag window → position updates', async ({ page }) => {
		await page.click('button[title="Characters"]');
		const win = page.locator('.window[aria-label="Characters"]');
		await expect(win).toBeVisible();

		const box = await win.boundingBox();
		expect(box).not.toBeNull();

		const titlebar = win.locator('.titlebar');
		const tbBox = await titlebar.boundingBox();
		expect(tbBox).not.toBeNull();

		// Drag the title text, away from the titlebar controls.
		const startX = tbBox!.x + 40;
		const startY = tbBox!.y + tbBox!.height / 2;
		const deltaX = 150;
		const deltaY = 80;

		await page.mouse.move(startX, startY);
		await page.mouse.down();
		await page.mouse.move(startX + deltaX, startY + deltaY, { steps: 10 });
		await page.mouse.up();

		const newBox = await win.boundingBox();
		expect(newBox!.x).toBeCloseTo(box!.x + deltaX, -1);
		expect(newBox!.y).toBeCloseTo(box!.y + deltaY, -1);
	});

	test('keyboard movement keeps the window in the viewport', async ({ page }) => {
		await page.click('button[title="Characters"]');
		const win = page.locator('.window[aria-label="Characters"]');
		const titlebar = win.locator('.titlebar');
		await titlebar.focus();
		for (let i = 0; i < 100; i++) await titlebar.press('Alt+ArrowRight');
		for (let i = 0; i < 100; i++) await titlebar.press('Alt+ArrowDown');
		const box = await win.boundingBox();

		expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
		expect(box!.y + box!.height).toBeLessThanOrEqual(720 - 44);
	});

	test('minimize → window hidden, taskbar button still present', async ({ page }) => {
		await page.click('button[title="Characters"]');
		const win = page.locator('.window[aria-label="Characters"]');
		await expect(win).toBeVisible();

		await win.locator('button[aria-label="Minimize"]').click();
		await expect(win).not.toBeVisible();

		// Taskbar button still present with active dot (open but minimized)
		const taskbarBtn = page.locator('button[title="Characters"]');
		await expect(taskbarBtn).toBeVisible();
		await expect(taskbarBtn.locator('.active-dot')).toBeVisible();
	});

	test('opening a character detail window puts it on top of the list window', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.goto('/app'); // reload so store picks up the new entity

		await page.click('button[title="Characters"]');
		const listWin = page.locator('.window[aria-label="Characters"]');
		await expect(listWin.locator('.char-row')).toHaveCount(1, { timeout: 3000 });

		// Click the character row — mousedown focuses the list window first,
		// then the click handler opens the detail window with the next z-index
		await listWin.locator('.char-row').first().click();

		const detailWin = page.locator('.window[aria-label="Elara"]');
		await expect(detailWin).toBeVisible({ timeout: 3000 });

		const listZ = await listWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		const detailZ = await detailWin.evaluate((el) => parseInt(getComputedStyle(el).zIndex));
		expect(detailZ).toBeGreaterThan(listZ);
	});

	test('closing an overview window focuses the remaining window', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.goto('/app');

		await page.getByRole('button', { name: /Elara/ }).click();
		const detailWin = page.locator('.window[aria-label="Elara"]');
		await expect(detailWin).toBeVisible();
		await page.click('button[title="Wiki"]');
		const wikiWin = page.locator('.window[aria-label="Wiki"]');

		await page.keyboard.press('Control+Shift+Tab');
		await expect(detailWin).toBeFocused();
		await detailWin.getByRole('button', { name: 'Close' }).click();

		await expect(wikiWin).toBeFocused();
	});

	test('window shortcuts cycle in both directions, skip minimized windows, and close the focused window', async ({ page }) => {
		for (const app of ['Wiki', 'Notes', 'Settings']) await page.getByTitle(app, { exact: true }).click();
		const wiki = page.locator('.window[aria-label="Wiki"]');
		const notes = page.locator('.window[aria-label="Notes"]');
		const settings = page.locator('.window[aria-label="Settings"]');
		for (const win of [wiki, notes, settings, wiki]) {
			await page.keyboard.press('Control+Tab');
			await expect(win).toBeFocused();
		}
		for (const win of [settings, notes, wiki]) {
			await page.keyboard.press('Control+Shift+Tab');
			await expect(win).toBeFocused();
		}
		await page.keyboard.press('Control+Tab');
		await notes.getByRole('button', { name: 'Minimize', exact: true }).click();
		await expect(notes).not.toBeVisible();
		await wiki.click({ position: { x: 10, y: 10 } });
		await page.keyboard.press('Control+Tab');
		await expect(settings).toBeFocused();
		await page.keyboard.press('Control+w');
		await expect(settings).toHaveCount(0);
		await expect(page.getByTitle('Notes', { exact: true }).locator('.active-dot')).toBeVisible();
		await page.getByTitle('Notes', { exact: true }).click();
		await expect(notes).toBeFocused();
	});

	test('only consumes shortcuts when a window action is available', async ({ page }) => {
		for (const app of [null, 'Wiki']) {
			if (app) await page.getByTitle(app, { exact: true }).click();
			for (const key of app ? ['f', 'Tab'] : ['f', 'w', 'Tab']) {
				const prevented = await page.evaluate((key) => {
					const event = new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true });
					window.dispatchEvent(event);
					return event.defaultPrevented;
				}, key);
				expect(prevented).toBe(false);
			}
		}
	});

});
