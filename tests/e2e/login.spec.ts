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

test('an unusable sign-in link explains how to get another one', async ({ page }) => {
	await page.goto('/api/auth/magic-link/verify?token=unavailable&callbackURL=/app');
	await expect(page.getByRole('alert')).toContainText(/no longer works.*new link/i);
	await expect(page).toHaveURL(/\/auth\/login\?error=INVALID_TOKEN$/);
	await page.getByRole('textbox', { name: 'Email' }).fill('reader@example.test');
	await expect(page.getByRole('alert')).toHaveCount(0);
	await page.getByRole('button', { name: 'Send magic link' }).click();
	await expect(page.getByRole('status')).toContainText('reader@example.test');
	await page.goto('/app?error=TOKEN_EXPIRED');
	await expect(page.getByRole('alert')).toContainText(/no longer works/i);
});

test('unknown sign-in errors are neither forwarded nor displayed', async ({ page }) => {
	await page.goto('/app?error=untrusted-text');
	await expect(page).toHaveURL(/\/auth\/login$/);
	await page.goto('/auth/login?error=untrusted-text');
	await expect(page.getByRole('heading', { name: 'Welcome to Betwixt' })).toBeVisible();
	await expect(page.getByRole('alert')).toHaveCount(0);
	await expect(page.locator('body')).not.toContainText('untrusted-text');
});

test('resending waits for the server limit and sends to the confirmed address', async ({ page }) => {
	await page.clock.install();
	await page.setViewportSize({ width: 320, height: 640 });
	const requests: { email: string; callbackURL: string }[] = [];
	await page.route('**/api/auth/sign-in/magic-link', async route => {
		requests.push(route.request().postDataJSON());
		if (requests.length === 2) {
			await route.fulfill({ status: 429, headers: { 'X-Retry-After': '90' }, json: { message: 'rate limited' } });
		} else {
			await route.fulfill({ json: { status: true } });
		}
	});
	await page.goto('/auth/login');
	const email = 'reader@example.test';
	const field = page.getByRole('textbox', { name: 'Email' });
	await field.fill(email);
	await field.press('Enter');
	const status = page.getByRole('status');
	await expect(status).toContainText(email);
	const heading = page.getByRole('heading', { name: 'Check your email' });
	await expect(heading).toBeFocused();
	await expect(heading).toHaveAccessibleDescription(/reader@example\.test/);
	await page.keyboard.press('Tab');
	await expect(page.getByRole('button', { name: 'Use a different email' })).toBeFocused();
	const resend = page.getByRole('button', { name: /resend link/i });
	await expect(resend).toBeDisabled();
	await page.clock.fastForward(61_000);
	await resend.click();
	await expect(page.getByRole('alert')).toContainText(/wait/i);
	await expect(status).toContainText(email);
	await page.clock.fastForward(65_000);
	await expect(resend).toBeDisabled();
	await page.clock.fastForward(26_000);
	await resend.click();
	await expect(status).toContainText(/another link/i);
	await expect(heading).toBeFocused();
	await expect(page.getByRole('alert')).toHaveCount(0);
	await page.keyboard.press('Tab');
	await expect(page.getByRole('button', { name: 'Use a different email' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(field).toBeFocused();
	await field.fill('corrected@example.test');
	await field.press('Enter');
	await expect(status).toContainText('corrected@example.test');
	await expect(heading).toBeFocused();
	expect(requests.map(r => r.email)).toEqual([email, email, email, 'corrected@example.test']);
	expect(requests.every(r => r.callbackURL === '/app')).toBe(true);
});
