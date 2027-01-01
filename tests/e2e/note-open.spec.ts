import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 1000 } });
test.beforeEach(async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

async function openCharacter(page: Page, request: APIRequestContext) {
	const create = async (type: string, name: string) =>
		(await (await request.post('/api/entities', { data: { type, name } })).json()).id;
	const host = await create('Character', 'Cass');
	const id = await create('Note', 'Letter');
	await request.post('/api/relationships', { data: { type: 'note_of', fromId: id, toId: host } });
	await page.goto('/app');
	await page.getByRole('button', { name: /Cass Character/ }).click();
	const win = page.getByRole('dialog', { name: 'Cass', exact: true });
	const row = win.locator(`details[data-entity-id="${id}"]`);
	await expect(row).toBeVisible();
	return { win, row, id };
}

// Hold the answer, not the write. Never refocus the textarea after releasing it.
async function duringReply(page: Page, id: string, save: () => Promise<void>, whileHeld: () => Promise<void>) {
	const path = `/api/entities/${id}`;
	let committed = false;
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	await page.route(`**${path}`, async route => {
		if (committed || route.request().method() !== 'PATCH') return route.continue();
		const response = await route.fetch();
		committed = response.ok();
		await gate;
		await route.fulfill({ response });
	});
	try {
		await save();
		await expect.poll(() => committed).toBe(true);
		await whileHeld();
		const delivered = page.waitForEvent('requestfinished', r => r.method() === 'PATCH' && r.url().endsWith(path));
		release();
		await delivered;
	} finally {
		release();
	}
	await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function rename(row: Locator) {
	await row.getByRole('button', { name: 'Rename' }).click();
	const title = row.locator('input');
	await title.fill('Crossing');
	await title.press('Tab');
}

function state(row: Locator) {
	return row.evaluate((el: HTMLDetailsElement) => [el.open, el.querySelector('.caret')?.textContent]);
}

async function finishSentence(
	page: Page, request: APIRequestContext, win: Locator, row: Locator, id: string, prefix: string, name = 'Crossing'
) {
	const body = row.locator('textarea');
	expect.soft(await state(row)).toEqual([true, '▼']);
	expect.soft(await body.evaluate((el: HTMLTextAreaElement) => [el === document.activeElement, el.selectionStart, el.selectionEnd]))
		.toEqual([true, prefix.length, prefix.length]);
	await page.keyboard.type(' crossed the bay');
	await win.getByRole('button', { name: 'Done editing' }).click();
	await expect(win.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
	await page.reload();
	const saved = await (await request.get(`/api/entities/${id}`)).json();
	expect(saved).toMatchObject({ name, data: { body: `${prefix} crossed the bay.` } });
}

async function startSentence(page: Page, row: Locator, prefix: string) {
	await row.locator('textarea').fill(`${prefix}.`);
	await page.keyboard.press('ArrowLeft');
}

for (const via of ['row', 'title', 'arrow', 'Enter', 'Space']) {
	test(`opening by ${via} keeps typing across a late title reply`, async ({ page, request }) => {
		const { win, row, id } = await openCharacter(page, request);
		await win.getByRole('button', { name: 'Edit', exact: true }).click();
		const body = row.locator('textarea');
		await duringReply(page, id, () => rename(row), async () => {
			if (via === 'row') await row.locator('.note-title').click(); // blank space beside the short title
			else if (via === 'title') await row.locator('.inline-edit-text').click();
			else if (via === 'arrow') await row.locator('.caret').click();
			else await row.locator('summary').press(via);
			await expect(body).toBeVisible();
			expect.soft(await state(row)).toEqual([true, '▼']);
			await startSentence(page, row, 'A raven');
		});
		await finishSentence(page, request, win, row, id, 'A raven');
	});
}

test('closing by the blank row stays closed when the title reply arrives', async ({ page, request }) => {
	const { win, row, id } = await openCharacter(page, request);
	await win.getByRole('button', { name: 'Edit', exact: true }).click();
	await row.locator('.caret').click();
	await duringReply(page, id, () => rename(row), async () => {
		await row.locator('.note-title').click();
		expect.soft(await state(row)).toEqual([false, '▶']);
	});
	expect(await state(row)).toEqual([false, '▶']);
});

test('an earlier body save leaves a new edit and a second, auto-opened note alone', async ({ page, request }) => {
	const { win, row, id } = await openCharacter(page, request);
	await win.getByRole('button', { name: 'Edit', exact: true }).click();
	await win.getByText('+ Add note').click();
	const added = win.locator('details.note').filter({ hasText: 'Untitled Note' });
	await expect(added.locator('textarea')).toBeVisible();
	await row.locator('.caret').click();
	const body = row.locator('textarea');
	await duringReply(page, id, async () => {
		await body.fill('First');
		await body.press('Tab');
	}, async () => {
		await row.locator('.caret').click();
		await row.locator('.note-title').click();
		await startSentence(page, row, 'Second');
	});
	expect(await state(added)).toEqual([true, '▼']);
	await finishSentence(page, request, win, row, id, 'Second', 'Letter');
});

async function openWikiBesideEditor(page: Page, win: Locator) {
	await win.getByLabel('Arrange window').selectOption('right');
	await win.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.getByRole('button', { name: 'Wiki', exact: true }).click();
	const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
	await wiki.getByLabel('Arrange window').selectOption('left');
	await wiki.getByRole('button', { name: 'Cass', exact: true }).click();
	return wiki;
}

test('a character window title reply does not interrupt the Wiki writer', async ({ page, request }) => {
	const { win, row, id } = await openCharacter(page, request);
	const wiki = await openWikiBesideEditor(page, win);
	await wiki.getByRole('button', { name: 'Edit', exact: true }).click();
	const attachment = wiki.locator('details.note');
	await duringReply(page, id, () => rename(row), async () => {
		await attachment.locator('.note-title').click();
		await startSentence(page, attachment, 'Wiki');
	});
	expect(await state(row)).toEqual([false, '▶']);
	await finishSentence(page, request, wiki, attachment, id, 'Wiki');
});

for (const field of ['title', 'body']) {
	for (const open of [true, false]) {
		test(`title text in edit and read-only stays ${open ? 'open' : 'closed'} through a ${field} reply`, async ({ page, request }) => {
			const { win, row, id } = await openCharacter(page, request);
			const wiki = await openWikiBesideEditor(page, win);
			const reader = wiki.locator('details.note');
			const expected = open ? [true, '▼'] : [false, '▶'];
			for (const note of [row, reader]) await note.locator('.caret').click();
			await duringReply(page, id, async () => {
				if (field === 'title') return rename(row);
				await row.locator('textarea').fill('Fresh ink');
				await row.locator('textarea').press('Tab');
			}, async () => {
				for (const note of [row, reader]) {
					if (open) await note.locator('.caret').click();
					await note.locator('.inline-edit-text, .note-title-text').click();
					expect.soft(await state(note)).toEqual(expected);
				}
			});
			await expect(row.locator('input')).toHaveCount(0);
			await expect(reader).toContainText(field === 'title' ? 'Crossing' : 'Fresh ink');
			for (const note of [row, reader]) expect(await state(note)).toEqual(expected);
		});
	}
}

test('the pencil and title input never toggle the note', async ({ page, request }) => {
	const { win, row, id } = await openCharacter(page, request);
	await row.getByText('Letter').click();
	expect.soft(await state(row)).toEqual([true, '▼']);
	await win.getByRole('button', { name: 'Edit', exact: true }).click();
	const pencil = row.getByRole('button', { name: 'Rename' });
	const title = row.locator('input');
	await pencil.click();
	expect(await state(row)).toEqual([true, '▼']);
	await title.click();
	await title.press('Control+a');
	expect(await title.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 6]);
	expect(await state(row)).toEqual([true, '▼']);
	await page.keyboard.type('Discard');
	await title.press('Escape');
	await expect(row.locator('.inline-edit-text')).toHaveText('Letter');
	expect(await state(row)).toEqual([true, '▼']);
	await row.locator('.note-title').click();
	expect(await state(row)).toEqual([false, '▶']);
	await pencil.click();
	expect(await state(row)).toEqual([false, '▶']);
	await expect(title).toBeFocused();
	await title.fill('First');
	await title.press('Space');
	expect(await state(row)).toEqual([false, '▶']);
	await page.keyboard.type('letter');
	await expect(title).toHaveValue('First letter');
	await title.press('Enter');
	await expect.poll(async () => (await (await request.get(`/api/entities/${id}`)).json()).name).toBe('First letter');
	expect(await state(row)).toEqual([false, '▶']);
});

test('clicking from the title input to the row saves on blur and toggles once', async ({ page, request }) => {
	const { win, row, id } = await openCharacter(page, request);
	await win.getByRole('button', { name: 'Edit', exact: true }).click();
	await duringReply(page, id, async () => {
		await row.getByRole('button', { name: 'Rename' }).click();
		await row.locator('input').fill('Crossing');
		expect(await state(row)).toEqual([false, '▶']);
		await row.locator('summary').click({ position: { x: 4, y: 4 } }); // padding outside the input
	}, async () => {
		expect(await state(row)).toEqual([true, '▼']);
		await startSentence(page, row, 'A raven');
	});
	await finishSentence(page, request, win, row, id, 'A raven');
});

test('a local note on an uncreated character stays open through rename and saves on Done', async ({ page, request }) => {
	await page.goto('/app');
	await page.getByRole('button', { name: 'Create a character', exact: true }).click();
	const win = page.getByRole('dialog').filter({ has: page.getByRole('region', { name: 'Character details' }) });
	await win.locator('.entity-detail-title input').fill('Aster');
	await win.getByText('+ Add note').click();
	const row = win.locator('details.note');
	await expect(row.locator('textarea')).toBeVisible();
	await row.getByRole('button', { name: 'Rename' }).click();
	expect(await state(row)).toEqual([true, '▼']);
	await row.locator('input').fill('Crossing');
	await row.locator('input').press('Enter');
	expect(await state(row)).toEqual([true, '▼']);
	await row.locator('.note-title').click();
	expect(await state(row)).toEqual([false, '▶']);
	await row.locator('summary').press('Space');
	await row.locator('textarea').fill('Still local');
	expect(await (await request.get('/api/entities')).json()).toEqual([]);
	await win.getByRole('button', { name: 'Done editing' }).click();
	const saved = page.getByRole('dialog', { name: 'Aster', exact: true }).locator('details.note');
	await expect(saved).toContainText('Crossing');
	await page.reload();
	await saved.locator('summary').press('Enter');
	await expect(saved.locator('.note-body')).toHaveText('Still local');
});
