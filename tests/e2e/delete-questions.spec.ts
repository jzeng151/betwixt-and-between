import { test, expect } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
test.beforeEach(async ({ request }) => clearAll(request));

for (const kind of ['act', 'folder'] as const) {
	test(`Home asks again if another writer adds to the ${kind} before Delete`, async ({ page, request }) => {
		const act = kind === 'act';
		const parent = await (await request.post(act ? '/api/entities' : '/api/notes/folders', {
			data: act ? { type: 'Act', name: 'Ledger', position: 0 } : { name: 'Harbour' }
		})).json();
		async function add(name: string, position: number) {
			const reply = await request.post(act ? '/api/entities' : '/api/notes/entries', {
				data: { name, parentId: parent.id, ...(act ? { type: 'Scene', position } : { body: 'Keep this' }) }
			});
			expect(reply.ok()).toBe(true);
		}
		await add('River', 0);
		await page.goto('/app');
		await page.getByRole('button', { name: act ? /Ledger/ : /Harbour/ }).click();
		const editor = page.locator('.entity-detail-host');
		await editor.getByRole('button', { name: 'Edit', exact: true }).click();
		const opener = editor.getByRole('button', { name: `Delete ${kind}`, exact: true });
		await opener.press('Enter');
		const question = editor.getByRole('dialog');
		await expect(question).toContainText(act ? '1 scene' : '1 note');
		await add('Hidden', 1);
		const response = page.waitForResponse(r => r.request().method() === 'DELETE');
		await question.getByRole('button', { name: 'Delete' }).click();
		expect((await response).status()).toBe(409);
		await expect(question).toContainText(act ? '2 scenes' : '2 notes');
		await page.keyboard.press('Escape');
		await expect(opener).toBeFocused();
		const rows: { parentId: string; name: string }[] = await (await request.get('/api/entities')).json();
		expect(rows.filter(row => row.parentId === parent.id).map(row => row.name).sort()).toEqual(['Hidden', 'River']);
	});
}
