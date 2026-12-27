import { expect, test } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 1000 } });
test.beforeEach(async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

for (const action of ['Done editing', 'Cancel']) {
	test(`double-click ${action} once: stay in view without copying`, async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aster' } });
		await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: {
			writeText: async () => sessionStorage.setItem('copied', 'yes')
		} }));
		await page.goto('/app');
		await page.getByRole('button', { name: 'Wiki', exact: true }).click();
		const editor = page.getByRole('dialog', { name: 'Wiki', exact: true });
		if (action === 'Cancel') await editor.getByTitle('Maximize', { exact: true }).click();
		await editor.getByRole('button', { name: 'Aster', exact: true }).click();
		const edit = editor.getByRole('button', { name: 'Edit', exact: true });
		await edit.click();
		await editor.getByPlaceholder('Affiliation').fill('Guild');
		await editor.getByRole('button', { name: action, exact: true }).dblclick({ delay: 80 });
		await expect(edit).toBeVisible();
		expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBeNull();
	});
}