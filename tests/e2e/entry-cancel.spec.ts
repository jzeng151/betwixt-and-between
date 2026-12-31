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
		else await editor.getByLabel('Arrange window').selectOption('left');
		await editor.getByRole('button', { name: 'Aster', exact: true }).click();
		const edit = editor.getByRole('button', { name: 'Edit', exact: true });
		await edit.click();
		await editor.getByPlaceholder('Affiliation').fill('Guild');
		await editor.getByRole('button', { name: action, exact: true }).dblclick({ delay: 80 });
		await expect(edit).toBeVisible();
		expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBeNull();
	});
}

for (const trigger of ['Cancel', 'Motivation', 'Affiliation', 'Timeline snippet']) {
	test(`${trigger === 'Cancel' ? 'Cancel' : `Escape in ${trigger}`} protects unsent character text`, async ({ page, request }) => {
		const { id } = await (await request.post('/api/entities', { data: {
			type: 'Character', name: 'Cass', data: { motivation: 'Home' }
		} })).json();
		await page.goto('/app');
		await page.getByRole('button', { name: /Cass Character/ }).click();
		const win = page.getByRole('dialog', { name: 'Cass', exact: true });
		const edit = win.getByRole('button', { name: 'Edit', exact: true });
		await edit.click();
		const patches: unknown[] = [];
		page.on('request', r => {
			if (r.method() === 'PATCH' && r.url().endsWith(`/api/entities/${id}`)) patches.push(r.postDataJSON().data);
		});
		const motivation = win.getByLabel('Motivation');
		const field = trigger === 'Affiliation' ? win.getByPlaceholder('Affiliation')
			: trigger === 'Timeline snippet' ? win.getByLabel(trigger) : motivation;
		// A small field alone doesn't ask. Save Motivation first, then leave the small field unsent.
		if (field !== motivation) {
			await motivation.fill('Changed');
			const saved = page.waitForResponse(r => r.url().endsWith(`/api/entities/${id}`) && r.request().method() === 'PATCH' && r.ok());
			await field.focus();
			await saved;
		}
		await field.fill('Unsent');
		const ask = () => trigger === 'Cancel' ? win.getByText('Cancel', { exact: true }).click() : page.keyboard.press('Escape');
		const question = win.getByRole('alertdialog');
		const keep = question.getByText('Keep editing');
		await ask();
		await expect(keep).toBeFocused();
		await expect(question).toHaveAccessibleDescription(/Motivation/);
		expect(patches).toEqual(field === motivation ? [] : [{ motivation: 'Changed' }]);
		await keep.click();
		await expect(field).toBeFocused();
		await expect(field).toHaveValue('Unsent');
		await ask();
		await expect(keep).toBeFocused();
		expect(patches).toHaveLength(field === motivation ? 0 : 1);
		await question.getByText('Undo changes', { exact: true }).click();
		await expect(edit).toBeVisible();
		expect(patches).toEqual(field === motivation ? [] : [{ motivation: 'Changed' }, { motivation: 'Home' }]);
		expect((await (await request.get(`/api/entities/${id}`)).json()).data).toEqual({ motivation: 'Home' });
	});
}

test('Cancel borrows focus without saving; Escape and Keep editing return it until Tab or Done', async ({ page, request }) => {
	const { id } = await (await request.post('/api/entities', { data: { type: 'Character', name: 'Cass' } })).json();
	const stored = async () => (await (await request.get(`/api/entities/${id}`)).json()).data.body;
	await page.goto('/app');
	await page.getByRole('button', { name: 'Wiki', exact: true }).click();
	const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
	await wiki.getByRole('button', { name: 'Cass', exact: true }).click();
	await wiki.getByRole('button', { name: 'Edit', exact: true }).click();
	const body = wiki.locator('.entity-detail-body textarea');
	await body.fill('One');
	await wiki.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(page.getByRole('alertdialog').getByText('Keep editing')).toBeFocused();
	expect(await stored()).toBeUndefined();
	await page.keyboard.press('Escape');
	await expect(body).toBeFocused();
	await expect(body).toHaveValue('One');
	await body.press('Tab');
	await expect.poll(stored).toBe('One');
	const writes: string[] = [];
	page.on('request', req => {
		if (req.method() === 'PATCH' && req.url().endsWith(`/api/entities/${id}`)) writes.push(req.postDataJSON().data.body);
	});
	for (const escape of [true, false]) {
		const next = escape ? 'Two' : 'Three';
		await body.fill(next);
		await wiki.getByRole('button', { name: 'Cancel', exact: true }).click();
		const keep = page.getByRole('alertdialog').getByText('Keep editing');
		await expect(keep).toBeFocused();
		expect(await stored()).toBe(escape ? 'One' : 'Two');
		if (escape) await page.keyboard.press('Escape');
		else await keep.click();
		await expect(body).toBeFocused();
		await expect(body).toHaveValue(next);
		expect(writes).toEqual(escape ? [] : ['Two']);
		if (escape) await page.keyboard.press('Tab');
		else await wiki.getByRole('button', { name: 'Done editing' }).click();
		await expect.poll(stored).toBe(next);
	}
	expect(writes).toEqual(['Two', 'Three']);
});

test('clicking Wiki Cancel leaves the popout field and saves its note before undo', async ({ page, request }) => {
	const act = await (await request.post('/api/entities', { data: { type: 'Act', name: 'Departure', position: 0 } })).json();
	const note = await (await request.post('/api/entities', { data: { type: 'Note', name: 'Letter' } })).json();
	await request.post('/api/relationships', { data: { type: 'note_of', fromId: note.id, toId: act.id } });
	const stored = async (id: string) => (await (await request.get(`/api/entities/${id}`)).json()).data.body;
	await page.goto('/app');
	await page.locator('button[title="Timeline"]').click();
	await page.locator(`.act-col-header[data-entity-id="${act.id}"]`).click();
	const popout = page.getByRole('dialog', { name: 'Departure', exact: true });
	await popout.getByLabel('Arrange window').selectOption('right');
	await popout.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.getByRole('button', { name: 'Wiki', exact: true }).click();
	const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
	await wiki.getByLabel('Arrange window').selectOption('left');
	await wiki.getByRole('button', { name: 'Departure', exact: true }).click();
	const edit = wiki.getByRole('button', { name: 'Edit', exact: true });
	await edit.click();
	await wiki.locator('.entity-detail-body textarea').fill('First');
	await popout.locator('.note-summary').click();
	await expect.poll(() => stored(act.id)).toBe('First');
	await popout.getByPlaceholder('Write the note…').fill('Only copy');
	expect(await stored(note.id)).toBeUndefined();
	await wiki.getByRole('button', { name: 'Cancel', exact: true }).click();
	const question = page.getByRole('alertdialog');
	await expect(question.getByText('Keep editing')).toBeFocused();
	await expect.poll(() => stored(note.id)).toBe('Only copy');
	await question.getByText('Undo changes', { exact: true }).click();
	await expect(edit).toBeVisible();
	expect(await stored(act.id)).toBeUndefined();
	expect(await stored(note.id)).toBe('Only copy');
});

test('Keep editing is the safe keyboard choice before undoing saved prose', async ({ page, request }) => {
	const { id } = await (await request.post('/api/entities', { data: {
		type: 'Location', name: 'Watermill', data: { body: 'Original [[River]]' }
	} })).json();
	const stored = async () => (await (await request.get(`/api/entities/${id}`)).json()).data.body;
	await page.goto('/app');
	await page.getByRole('button', { name: 'Wiki', exact: true }).click();
	const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
	await wiki.getByRole('button', { name: 'Watermill', exact: true }).click();
	const edit = wiki.getByRole('button', { name: 'Edit', exact: true });
	await edit.click();
	const body = wiki.locator('.entity-detail-body textarea');
	await body.fill('Changed');
	await body.press('Tab');
	await expect.poll(stored).toBe('Changed');
	const cancel = wiki.getByRole('button', { name: 'Cancel', exact: true });
	await cancel.click();
	const question = page.getByRole('alertdialog', { name: /Watermill/ });
	await expect(question).toHaveAccessibleName('Undo changes to Watermill?');
	await expect(question).toHaveAccessibleDescription("This includes writing in descriptions, synopses, Motivation, the body and attached notes, even if already saved. If we couldn't confirm a save here, undo may also remove identical text saved elsewhere.");
	await expect(question.getByText('Keep editing')).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(question).not.toBeVisible();
	await expect(body).toHaveValue('Changed');
	await cancel.click();
	await question.getByRole('button', { name: 'Undo changes', exact: true }).click();
	await expect(edit).toBeVisible();
	expect(await stored()).toBe('Original [[River]]');
});
