import { test, expect } from '@playwright/test';

test('visitors can preview the story before signing in', async ({ page }) => {
	await page.goto('/prologue');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Give your story\s*a world\./);
	await page.getByRole('link', { name: 'Try an example' }).click();
	await expect(page.getByRole('heading', { name: 'Who can she trust?' })).toBeInViewport();
	await page.getByRole('link', { name: 'Start your story' }).first().click();
	await expect(page).toHaveURL(/\/auth\/login$/);
});

test('a change in the cast or scene order carries through to the meeting place', async ({ page }) => {
	await page.goto('/prologue#characters');
	const rivals = page.getByRole('button', { name: 'Rivals' });
	await expect(rivals).toBeVisible();
	await rivals.click();
	await expect(rivals).toHaveAttribute('aria-pressed', 'true');
	await page.getByRole('button', { name: 'Ring the bell earlier' }).click();
	await expect(page.getByRole('list', { name: 'Scene order' }).getByRole('listitem'))
		.toHaveText(['The letter', 'The alarm', 'The crossing']);
	await page.getByRole('button', { name: 'Citadel', exact: true }).click();
	await expect(page.getByText('The gates are already shut. Ivo hands Mara to the king.')).toBeVisible();
	await page.getByRole('button', { name: 'Allies' }).click();
	await expect(page.getByText('The gates are already shut. Ivo shows Mara a hidden door.')).toBeVisible();
});

test.describe('static story', () => {
	test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 690 } });
	test('a reader can reach the example and the workspace without scripts', async ({ page }) => {
		await page.goto('/prologue');
		await page.getByRole('link', { name: 'Try an example' }).click();
		await expect(page.getByRole('figure', { name: 'Story graph' })).toBeInViewport();
		await expect(page.getByText('The bridge is still empty. Ivo waves Mara through.')).toBeVisible();
		await page.getByRole('link', { name: 'Start your story' }).last().click();
		await expect(page).toHaveURL(/\/auth\/login$/);
	});
});

test.describe('on a phone', () => {
	test.use({ viewport: { width: 320, height: 650 } });

	for (const motion of ['no-preference', 'reduce'] as const) {
		test(`drawings enter with their own scroll position, motion: ${motion}`, async ({ page }) => {
			await page.emulateMedia({ reducedMotion: motion });
			await page.goto('/prologue');
			await expect(page.getByRole('button', { name: 'Rivals' })).toBeEnabled();
			await page.evaluate(() => document.fonts.ready);
			const graph = page.getByRole('figure', { name: 'Story graph' });
			await graph.evaluate((el) => {
				el.addEventListener('animationstart', () => el.setAttribute('data-animated', 'yes'));
				window.scrollBy({ top: el.getBoundingClientRect().top - innerHeight - 5, behavior: 'instant' });
			});
			await expect(page.getByRole('heading', { name: 'Who can she trust?' })).toBeInViewport();
			await expect(graph).not.toBeInViewport();
			await expect(graph).not.toHaveAttribute('data-animated', 'yes');
			await graph.scrollIntoViewIfNeeded();
			await expect(graph).toBeInViewport();
			if (motion === 'no-preference') await expect(graph).toHaveAttribute('data-animated', 'yes');
			else await expect(graph).not.toHaveAttribute('data-animated', 'yes');
			await page.getByRole('button', { name: 'West gate' }).click();
			await expect(page.getByText('The watch is changing shifts. Ivo hides the letter in his coat.')).toBeVisible();
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
		});
	}
});
