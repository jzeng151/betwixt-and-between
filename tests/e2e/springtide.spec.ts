import { test, expect } from '@playwright/test';

test('the workspace shows real, zoomable screens separately from the illustrated example', async ({ page }) => {
	await page.goto('/springtide');
	await page.getByRole('link', { name: 'See the workspace' }).click();
	const tour = page.getByRole('region', { name: 'Inside the workspace' });
	for (const theme of ['Light', 'Dark']) {
		await tour.getByRole('button', { name: theme, exact: true }).click();
		const sources = new Set<string>();
		for (const label of ['Home', 'Wiki', 'Story Graph', 'Timeline', 'World Map', 'Whiteboard']) {
			await tour.getByRole('button', { name: label, exact: true }).click();
			const image = tour.getByRole('img');
			await expect(image).toHaveAccessibleName(new RegExp(label));
			sources.add(await image.evaluate(async (img: HTMLImageElement) => {
				await img.decode();
				return img.currentSrc;
			}));
		}
		expect(sources.size).toBe(6);
	}
	const expand = tour.getByRole('button', { name: /Enlarge Whiteboard/ });
	await expand.click();
	await expect(page.getByRole('dialog', { name: /Whiteboard screenshot/ })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(expand).toBeFocused();
	await page.getByRole('link', { name: 'Try an example' }).click();
	await expect(page.locator('#characters')).toContainText('Illustrated example');
});

test('visitors can follow a character link and keep each note separate', async ({ page }) => {
	await page.goto('/springtide');
	await page.getByRole('link', { name: 'Try an example' }).click();
	const mara = page.getByRole('button', { name: 'Mara Courier' });
	await mara.click();
	const wiki = page.getByRole('dialog');
	await wiki.getByLabel('Attached note').fill('Watch the river.');
	await wiki.getByRole('button', { name: 'Nell' }).click();
	await expect(wiki.getByLabel('Attached note')).toHaveValue(/toll/);
	await wiki.getByRole('button', { name: 'Mara' }).click();
	await expect(wiki.getByLabel('Attached note')).toHaveValue('Watch the river.');
	await page.keyboard.press('Escape');
	await expect(mara).toBeFocused();
});

test('a relationship and scene order together change the ending and the map', async ({ page }) => {
	await page.goto('/springtide#characters');
	await page.getByRole('button', { name: 'Rivals' }).click();
	await page.getByRole('button', { name: 'Ring the bell earlier' }).click();
	const timeline = page.locator('#timeline');
	await expect(timeline.getByRole('listitem')).toHaveText(['The letter', 'The alarm', 'The crossing', 'The gate']);
	await timeline.getByRole('button', { name: 'The gate' }).click();
	await expect(timeline).toContainText('Ivo points the watch toward Mara.');
	const map = page.locator('#map');
	await expect(map).toContainText('Mara is at the Citadel');
	await map.getByRole('button', { name: 'Previous scene' }).click();
	await expect(timeline.getByRole('button', { name: 'The crossing' })).toHaveAttribute('aria-pressed', 'true');
	await expect(map).toContainText('Mara is at Highbridge');
	await map.getByRole('button', { name: 'Night', exact: true }).click();
	await map.getByRole('button', { name: 'Move Mara' }).click();
	await map.getByRole('button', { name: 'West Mills', exact: true }).click();
	await expect(map).toContainText('Mara is at West Mills');
	await map.getByRole('button', { name: 'Undo move' }).click();
	await expect(map).toContainText('Mara is at Highbridge');
});

test('story player can pause, step and finish', async ({ page }) => {
	await page.goto('/springtide#timeline');
	const timeline = page.locator('#timeline');
	await timeline.getByRole('button', { name: 'Play story' }).click();
	await timeline.getByRole('button', { name: 'Pause story' }).click();
	await timeline.getByRole('button', { name: 'The alarm' }).click();
	await timeline.getByRole('button', { name: 'Play story' }).click();
	await expect(timeline.getByRole('button', { name: 'The gate' })).toHaveAttribute('aria-pressed', 'true', { timeout: 6500 });
	await expect(timeline.getByRole('button', { name: 'Play story' })).toBeVisible();
});

test('readers can sketch a region by keyboard and inspect it in both map versions', async ({ page }) => {
	await page.goto('/springtide#map');
	const map = page.locator('#map');
	await map.getByRole('button', { name: 'Regions' }).click();
	await map.getByRole('button', { name: 'Draw region' }).click();
	const drawing = map.getByRole('button', { name: 'Add a corner' });
	await drawing.press('Enter');
	await drawing.press('ArrowRight');
	await drawing.press('Enter');
	const finish = map.getByRole('button', { name: 'Finish region' });
	await expect(finish).toBeDisabled();
	await drawing.press('ArrowDown');
	await drawing.press('Enter');
	await finish.click();
	await map.getByRole('button', { name: 'Night', exact: true }).click();
	await expect(map.getByRole('button', { name: 'Clear region' })).toBeVisible();
	await map.getByRole('button', { name: 'Clear region' }).click();
	await expect(map.getByRole('button', { name: 'Draw region' })).toBeVisible();
});

test('board references and writing stay in the example', async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 760 });
	const writes: string[] = [];
	page.on('request', req => { if (req.method() !== 'GET' && req.url().includes('/api/')) writes.push(req.url()); });
	await page.goto('/springtide#board');
	const board = page.locator('#board');
	await board.getByRole('button', { name: 'Add from story' }).click();
	await board.getByRole('button', { name: 'Nell', exact: true }).click();
	await expect(board.getByRole('button', { name: 'Move Nell' })).toBeVisible();
	await board.getByLabel('Story idea').fill('The key is hidden under the bell.');
	await board.getByRole('button', { name: 'Reset board' }).click();
	await expect(board.getByLabel('Story idea')).not.toHaveValue(/key is hidden/);
	expect(writes).toEqual([]);
});

test.describe('static reading path', () => {
	test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 650 } });
	test('the illustrated story and the real workspace remain reachable', async ({ page }) => {
		await page.goto('/springtide');
		await expect(page.getByRole('heading', { level: 2 })).toHaveCount(6);
		await page.getByRole('link', { name: 'Try an example' }).click();
		await expect(page.locator('#characters')).toBeInViewport();
		await page.getByRole('link', { name: 'Start your story' }).last().click();
		await expect(page).toHaveURL(/\/auth\/login$/);
	});
});
