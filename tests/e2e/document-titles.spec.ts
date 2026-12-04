import { expect, test } from '@playwright/test';

const login = 'Sign in — Betwixt & Between';
const unconfirmed = 'Sign-out not confirmed — Betwixt & Between';
const warningUrl = '/auth/login?signOut=unconfirmed';

test.describe('server-rendered document titles', () => {
	test.use({ javaScriptEnabled: false });

	for (const [path, status, title] of [
		['/auth/login', 200, login],
		[warningUrl, 200, unconfirmed],
		['/missing-title-test-page', 404, '404: Page not found — Betwixt & Between'],
		// An anonymous HTML request to an endpoint exercises the static error template.
		['/api/entities', 401, '401: Authentication required — Betwixt & Between']
	] as const) {
		test(`${path} has its own title and preserves its status`, async ({ page }) => {
			const response = await page.goto(path);
			expect(response?.status()).toBe(status);
			await expect(page.locator('head > title')).toHaveCount(1);
			await expect(page).toHaveTitle(title);
		});
	}
});

test('login title follows the workspace redirect and back/forward without reloading', async ({ page }) => {
	await Promise.all([
		page.waitForRequest(request => new URL(request.url()).pathname === '/api/preferences'),
		page.goto(warningUrl)
	]);
	await expect(page).toHaveTitle(unconfirmed);
	await page.evaluate(() => document.documentElement.dataset.navigationProbe = 'present');
	await page.getByRole('link', { name: 'Return to the workspace' }).click();
	await expect(page).toHaveURL(/\/auth\/login$/);
	await expect(page).toHaveTitle(login);
	await page.goBack();
	await expect(page).toHaveTitle(unconfirmed);
	await expect(page.getByRole('alert')).toContainText('sign-out could not be confirmed');
	await page.goForward();
	await expect(page).toHaveTitle(login);
	await expect(page.locator('html')).toHaveAttribute('data-navigation-probe', 'present');
});
