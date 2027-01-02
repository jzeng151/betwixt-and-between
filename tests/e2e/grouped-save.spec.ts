import { expect, test } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 1000 } });
test.beforeEach(async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

for (const action of ['Done editing', 'Cancel']) {
	test(`a competing Motivation does not strand Affiliation before ${action}`, async ({ page, request }) => {
		const { id } = await (await request.post('/api/entities', { data: {
			type: 'Character', name: 'Cass', data: { motivation: 'Home', affiliation: 'Guild' }
		} })).json();
		const url = `/api/entities/${id}`;
		const stored = async () => (await (await request.get(url)).json()).data;
		await page.goto('/app');
		await page.getByRole('button', { name: /Cass Character/ }).click();
		const win = page.getByRole('dialog', { name: 'Cass', exact: true });
		const edit = win.getByRole('button', { name: 'Edit', exact: true });
		await edit.click();

		// A refused blur leaves a second field to submit on the next real blur.
		await page.route(`**${url}`, route => route.fulfill({ status: 422 }), { times: 1 });
		const motivation = win.getByLabel('Motivation');
		await motivation.fill('Return');
		await win.getByPlaceholder('Affiliation').focus();
		await expect(win.getByText('Retry', { exact: true })).toBeVisible();
		expect((await request.patch(url, { data: { fields: ['motivation'], data: { motivation: 'Outside' } } })).ok()).toBe(true);
		const patches: unknown[] = [];
		page.on('request', r => {
			if (r.method() === 'PATCH' && r.url().endsWith(url)) patches.push(r.postDataJSON());
		});
		const affiliation = win.getByPlaceholder('Affiliation');
		await affiliation.fill('Fleet');
		await affiliation.press('Tab');
		await expect(win.getByLabel('Saved text')).toHaveValue('Outside');
		await expect(motivation).toHaveValue('Return');
		await expect.poll(stored).toEqual({ motivation: 'Outside', affiliation: 'Fleet' });
		await expect(win.getByText('Retry', { exact: true })).toHaveCount(0);
		expect(patches).toEqual([
			{ data: { motivation: 'Return', affiliation: 'Fleet' }, expected: { data: { motivation: 'Home', affiliation: 'Guild' } } },
			{ data: { affiliation: 'Fleet' }, expected: { data: { affiliation: 'Guild' } } }
		]);
		if (action === 'Done editing') await win.getByText('Use saved text').click();
		await win.getByRole('button', { name: action, exact: true }).click();
		if (action === 'Cancel') await win.getByRole('alertdialog').getByRole('button', { name: 'Undo changes', exact: true }).click();
		await expect(edit).toBeVisible();
		const stamp = await page.evaluate(() => performance.timeOrigin);
		await page.evaluate(() => { location.reload(); });
		await page.waitForFunction(old => performance.timeOrigin !== old && document.readyState === 'complete', stamp);
		expect(await stored()).toEqual({ motivation: 'Outside', affiliation: action === 'Cancel' ? 'Guild' : 'Fleet' });
	});
}
