import { expect, test } from '@playwright/test';

test('the public theme follows the writer into sign-in and back', async ({ page }) => {
	await page.goto('/');
	await page.getByRole('button', { name: 'Switch to light mode' }).first().click();
	await page.getByRole('link', { name: 'Open the workspace' }).first().click();
	await expect(page).toHaveURL(/\/auth\/login$/);
	await page.getByRole('button', { name: 'Switch to dark mode' }).click();
	await page.getByRole('link', { name: 'Betwixt & Between' }).click();
	await expect(page).toHaveURL(/\/$/);
	await expect(page.getByRole('button', { name: 'Switch to light mode' }).first()).toBeVisible();
});

test('a failed request can be retried and the confirmation fits a narrow screen', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto('/auth/login');
	const field = page.getByRole('textbox', { name: 'Email' });
	const send = page.getByRole('button', { name: 'Send magic link' });
	await expect(send).toBeDisabled();
	await field.fill('writer@example.test');
	await page.route('**/api/auth/sign-in/magic-link', route => route.abort(), { times: 1 });
	await send.click();
	await expect(page.getByRole('alert')).toContainText('Try again');
	await expect(field).toHaveValue('writer@example.test');
	const address = 'writer.with.a.long.name.for.a.narrow.screen@example.test';
	await field.fill(address);
	const response = page.waitForResponse('**/api/auth/sign-in/magic-link');
	await field.press('Enter');
	expect((await response).ok()).toBe(true);
	await expect(page.getByRole('status')).toContainText(address);
	await expect(send).not.toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
	await page.getByRole('button', { name: 'Use a different email' }).click();
	await expect(field).toBeFocused();
	await expect(field).toHaveValue(address);
});
