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

const handoffs = ['Close', 'Minimize'].flatMap(action =>
	['Wiki', 'reopened'].flatMap(where =>
		['422', 'late success'].flatMap(first => [2, 3].map(count => ({ action, where, first, count })))
	)
);
for (const { action, where, first, count } of handoffs) {
	test(`${where} Cancel after ${action} prevents a split after ${first} (${count} fields)`, async ({ page, request }) => {
		const { id } = await (await request.post('/api/entities', { data: {
			type: 'Character', name: 'Cass', data: { motivation: 'Home', affiliation: 'Guild' }
		} })).json();
		const url = `/api/entities/${id}`;
		await page.goto('/app');
		await page.getByRole('button', { name: /Cass Character/ }).click();
		const win = page.getByRole('dialog', { name: 'Cass', exact: true });
		await win.getByLabel('Arrange window').selectOption('left');
		await win.getByRole('button', { name: 'Edit', exact: true }).click();
		await page.getByRole('button', { name: 'Wiki', exact: true }).click();
		const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
		await wiki.getByLabel('Arrange window').selectOption('right');
		await wiki.getByRole('button', { name: 'Cass', exact: true }).click();
		await wiki.getByRole('button', { name: 'Edit', exact: true }).click();

		const late = first === 'late success';
		const gates = Array.from({ length: count }, () => Promise.withResolvers<void>());
		const guards: unknown[] = [], replies: number[] = [];
		await page.route(`**${url}`, async route => {
			if (route.request().method() !== 'PATCH') return route.continue();
			const gate = gates[guards.length];
			guards.push(route.request().postDataJSON().expected?.data);
			if (!late && guards.length < count) return route.fulfill({ status: 422 });
			const response = await route.fetch();
			replies.push(response.status());
			await gate?.promise;
			await route.fulfill({ response });
		});
		const target = where === 'Wiki' ? wiki : win;
		try {
			const affiliation = win.getByPlaceholder('Affiliation');
			// For a late success, queue the next blur before delivering the previous reply.
			const edits = [['Motivation', 'Return'], ['Timeline snippet', 'At sea']];
			for (const [i, [label, value]] of edits.slice(0, count - 1).entries()) {
				await win.getByLabel(label).fill(value);
				await affiliation.focus();
				gates[i - 1]?.resolve();
				if (late) await expect.poll(() => replies[i]).toBe(200);
				else {
					await expect.poll(() => guards.length).toBe(i + 1);
					await expect(win.getByText('Retry', { exact: true })).toBeVisible();
				}
			}
			expect((await request.patch(url, { data: { fields: ['motivation'], data: { motivation: 'Outside' } } })).ok()).toBe(true);
			await affiliation.fill('Fleet');
			await affiliation.press('Tab');
			gates[count - 2].resolve();
			await expect.poll(() => replies.at(-1)).toBe(409);
			expect(guards[count - 1]).toEqual({
				motivation: late ? 'Return' : 'Home', affiliation: 'Guild',
				...(count === 3 ? { notes: late ? 'At sea' : '' } : {})
			});
			await win.getByTitle(action, { exact: true }).click();
			await expect(win).toBeHidden();
			if (where === 'reopened') {
				if (action === 'Close') {
					await page.getByTitle('Characters', { exact: true }).click();
					await page.locator(`.char-row[data-entity-id="${id}"]`).click();
				} else {
					await page.getByTitle('Wiki', { exact: true }).hover();
					await page.getByRole('button', { name: /Cass.*Minimized/ }).click();
				}
				await win.getByRole('button', { name: 'Edit', exact: true }).click();
			}
			await expect(target.getByPlaceholder('Affiliation')).toHaveValue('Fleet');
			await target.getByText('Cancel', { exact: true }).click();
			await target.getByRole('alertdialog').getByText('Undo changes', { exact: true }).click();
		} finally {
			for (const gate of gates) gate.resolve();
		}
		await expect(target.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
		const stamp = await page.evaluate(() => performance.timeOrigin);
		await page.evaluate(() => { location.reload(); });
		await page.waitForFunction(old => performance.timeOrigin !== old && document.readyState === 'complete', stamp);
		expect.soft((await (await request.get(url)).json()).data).toEqual({
			motivation: 'Outside', affiliation: 'Guild', ...(late && count === 3 ? { notes: 'At sea' } : {})
		});
		expect(guards.slice(count)).toEqual([]);
	});
}
