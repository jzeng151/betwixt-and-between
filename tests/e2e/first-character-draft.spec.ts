import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 1000 } });
test.beforeEach(async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

async function openDraft(page: Page) {
	const writes: string[] = [];
	page.on('request', r => {
		const path = new URL(r.url()).pathname;
		if (/^\/api\/(entities|relationships|notes)(\/|$)/.test(path) && r.method() !== 'GET') writes.push(`${r.method()} ${path}`);
	});
	await page.goto('/app');
	const launcher = page.getByRole('button', { name: 'Create a character', exact: true });
	await launcher.click();
	const win = page.getByRole('dialog').filter({ has: page.getByRole('region', { name: 'Character details' }) });
	const name = win.locator('.entity-detail-title input');
	await expect(name).toBeFocused();
	return { win, name, launcher, writes };
}

async function expectEmpty(request: APIRequestContext) {
	for (const path of ['/api/entities', '/api/relationships']) {
		const response = await request.get(path);
		expect(response.ok()).toBe(true);
		expect(await response.json()).toEqual([]);
	}
}

test('a new character draft keeps its controls separate from an editor parked on Home', async ({ page, request }) => {
	const created = await request.post('/api/entities', { data: { type: 'Character', name: 'Aster' } });
	expect(created.ok()).toBeTruthy();
	await page.goto('/app');
	const aster = page.getByRole('region', { name: 'Cast' }).getByRole('button', { name: /Aster/ });
	await aster.click();
	const editor = page.getByRole('dialog', { name: 'Aster', exact: true });
	await editor.getByRole('button', { name: 'Edit', exact: true }).click();
	const originalMode = editor.getByRole('radio', { name: /Name \+ note snippet/ });
	await expect(originalMode).toBeChecked();

	const home = page.getByRole('button', { name: 'Story home' });
	await home.click();
	await page.getByRole('button', { name: 'Create a character' }).click();
	const draft = page.getByRole('dialog', { name: 'New Character', exact: true });
	await draft.getByRole('radio', { name: 'Name only' }).check();
	for (const name of ['Timeline snippet', 'Motivation']) {
		await draft.getByText(name, { exact: true }).click();
		await expect.soft(draft.getByRole('textbox', { name, exact: true })).toBeFocused();
	}

	await home.click();
	await aster.click();
	await expect(originalMode).toBeChecked();
});

test('minimize/restore keeps edit mode and the focused field; Cancel leaves no character', async ({ page, request }) => {
	const { win, launcher, writes } = await openDraft(page);
	const affiliation = win.getByPlaceholder('Affiliation');
	await affiliation.fill('Unblurred text');
	// Invoke the chrome without moving focus first, like a keyboard/programmatic minimize.
	await win.getByRole('button', { name: 'Minimize' }).dispatchEvent('click');
	await expect(win).toBeHidden();
	await page.getByTitle('Characters', { exact: true }).hover();
	await page.getByRole('button', { name: /New Character.*Minimized/ }).click();
	await expect(affiliation).toHaveValue('Unblurred text');
	await win.getByRole('button', { name: 'Cancel' }).click();
	await expect(launcher).toBeFocused();
	await page.reload();
	await expect(launcher).toBeVisible();
	expect(writes).toEqual([]);
	await expectEmpty(request);
});

test('Cancel with a blurred edit and an attached note needs neither autosave nor a successful refresh', async ({ page, request }) => {
	const { win, name, launcher, writes } = await openDraft(page);
	await page.route('**/api/entities/*', r => r.request().method() === 'PATCH' ? r.fulfill({ status: 503 }) : r.continue());
	await page.route('**/api/relationships', r => r.request().method() === 'GET' ? r.fulfill({ status: 503 }) : r.continue());
	await name.fill('Discard me');
	await win.getByLabel('Motivation').fill('Discard this too');
	await win.getByRole('button', { name: '+ Add note' }).click();
	await win.getByPlaceholder('Write the note…').fill('Discard the note too');
	await win.getByRole('button', { name: 'Cancel' }).click();
	await expect(launcher).toBeFocused();
	await expect(win).toHaveCount(0);
	expect(writes).toEqual([]);
	await expectEmpty(request);
	const target = await (await request.post('/api/stories', { data: { name: 'After cancel' } })).json();
	await page.getByTitle('Settings', { exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Stories', exact: true }).click();
	await settings.getByRole('button', { name: `Open ${target.name}`, exact: true }).click();
	await expect(page).toHaveURL(new RegExp(`story=${target.id}`));
});

test('Done after a failed Cancel keeps later text and lets the writer switch stories', async ({ page, request }) => {
	const row = await (await request.post('/api/entities', { data: {
		type: 'Character', name: 'Cass', data: { motivation: 'Home' }
	} })).json();
	const target = await (await request.post('/api/stories', { data: { name: 'Next story' } })).json();
	await page.goto('/app');
	await page.getByRole('button', { name: /Cass Character/ }).click();
	const win = page.getByRole('dialog', { name: 'Cass', exact: true });
	const edit = win.getByRole('button', { name: 'Edit', exact: true });
	await edit.click();
	await win.getByLabel('Motivation').fill('First');
	const saved = page.waitForResponse(r => r.url().endsWith(`/api/entities/${row.id}`) && r.request().method() === 'PATCH' && r.ok());
	await win.getByLabel('Timeline snippet').focus();
	await saved;
	await page.route(`**/api/entities/${row.id}`, r => r.fulfill({ status: 503 }), { times: 1 });
	await win.getByRole('button', { name: 'Cancel', exact: true }).click();
	await win.getByRole('alertdialog').getByText('Undo changes', { exact: true }).click();
	await expect(win.getByRole('alert')).toHaveText("We couldn't confirm whether your changes were undone. Press Cancel to try again, or Done to save what's shown. Check the entry before leaving.");
	await win.getByLabel('Timeline snippet').fill('Mine');
	await win.getByRole('button', { name: 'Done editing' }).click();
	await expect(edit).toBeVisible();
	await page.getByTitle('Settings', { exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Stories', exact: true }).click();
	await settings.getByRole('button', { name: `Open ${target.name}`, exact: true }).click();
	await expect(page).toHaveURL(new RegExp(`story=${target.id}`));
	expect(await (await request.get(`/api/entities/${row.id}`)).json()).toMatchObject({ data: { motivation: 'First', notes: 'Mine' } });
});

test('Tab through character controls to Cancel restores Motivation after a blur save', async ({ page, request }) => {
	const row = await (await request.post('/api/entities', { data: {
		type: 'Character', name: 'Aster', data: { motivation: 'Find home' }
	} })).json();
	await page.goto('/app');
	await page.getByRole('button', { name: /Aster Character/ }).click();
	const win = page.getByRole('dialog', { name: 'Aster', exact: true });
	const edit = win.getByRole('button', { name: 'Edit', exact: true });
	await edit.click();
	const motivation = win.getByLabel('Motivation');
	const cancel = win.getByRole('button', { name: 'Cancel', exact: true });
	await motivation.fill('Change of heart');
	const saved = page.waitForResponse(response => response.url().endsWith(`/api/entities/${row.id}`)
		&& response.request().method() === 'PATCH' && response.ok()
		&& response.request().postDataJSON().data?.motivation === 'Change of heart');
	await page.keyboard.press('Shift+Tab');
	await saved;
	await expect(cancel).not.toBeFocused();
	for (let step = 0; step < 80 && !await cancel.evaluate(el => el === document.activeElement); step++) {
		await page.keyboard.press('Shift+Tab');
	}
	await expect(cancel).toBeFocused();
	const question = win.getByRole('alertdialog');
	await page.keyboard.press('Enter');
	await expect(question.getByText('Keep editing')).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(cancel).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(question.getByText('Keep editing')).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(question.getByText('Undo changes', { exact: true })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(edit).toBeVisible();
	await expect(win.getByText('Find home', { exact: true })).toBeVisible();
	await expect.poll(async () => {
		const rows = await (await request.get('/api/entities')).json();
		return rows.find((e: { id: string }) => e.id === row.id)?.data.motivation;
	}).toBe('Find home');
});

test('Close offers to keep an unfinished character, but closes an untouched draft immediately', async ({ page, request }) => {
	const { win, name, launcher, writes } = await openDraft(page);
	const close = win.getByRole('button', { name: 'Close', exact: true });
	await name.fill('Ephemeral');
	await win.getByRole('button', { name: '+ Add note' }).click();
	const note = win.getByPlaceholder('Write the note…');
	await note.fill('Do not lose me');
	await close.focus();
	await close.press('Enter');
	const prompt = page.getByRole('alertdialog', { name: 'Discard this character draft?' });
	const keep = prompt.getByRole('button', { name: 'Keep editing' });
	await expect(prompt).toHaveAccessibleDescription('Your edits and any attached notes will be lost.');
	await expect(keep).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(close).toBeFocused();
	await close.dispatchEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true });
	await keep.click();
	await expect(name).toHaveValue('Ephemeral');
	await expect(note).toHaveValue('Do not lose me');
	await close.click();
	await prompt.getByRole('button', { name: 'Discard draft' }).click();
	await expect(launcher).toBeFocused();
	await launcher.click();
	await expect(name).toHaveValue('New Character');
	await expect(win.getByText('No notes yet.')).toBeVisible();
	await close.click();
	await expect(launcher).toBeFocused();
	await page.reload();
	await expect(launcher).toBeVisible();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	expect(writes).toEqual([]);
	await expectEmpty(request);
});

test('leaving warns for an unblurred draft and a parked note, but not after Cancel', async ({ page, request }) => {
	const { win, name, launcher, writes } = await openDraft(page);
	const warns = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
	expect(await warns()).toBe(false);
	await name.fill('Aster');
	expect(await warns()).toBe(true);
	await win.getByRole('button', { name: 'Cancel' }).click();
	await expect(launcher).toBeFocused();
	expect(await warns()).toBe(false);
	await launcher.click();
	await win.getByRole('button', { name: '+ Add note' }).click();
	expect(await warns()).toBe(true);
	await win.getByPlaceholder('Write the note…').fill('Keep this too');
	await win.getByRole('button', { name: 'Minimize' }).click();
	await expect(win).toBeHidden();
	expect(await warns()).toBe(true);
	expect(writes).toEqual([]);
	await expectEmpty(request);
});

for (const remote of [false, true]) {
	test(`an unfinished character blocks sign-out in ${remote ? 'another tab' : 'this tab'}`, async ({ page, context, request }) => {
		const { win, name, writes } = await openDraft(page);
		await name.fill('Aster');
		await win.getByRole('button', { name: 'Minimize' }).click();
		const account = remote ? await context.newPage() : page;
		if (remote) await account.goto('/app');
		let revocations = 0;
		await account.route('**/api/auth/sign-out', async route => {
			revocations++;
			await route.fulfill({ json: { success: true } });
		});
		await account.getByTitle('Settings', { exact: true }).click();
		const settings = account.getByRole('dialog', { name: 'Settings', exact: true });
		await settings.getByRole('button', { name: 'Account', exact: true }).click();
		const signOut = settings.getByRole('button', { name: 'Sign out' });
		await signOut.click();
		await expect(settings.getByRole('alert')).toContainText('Finish or cancel your character draft');
		await expect(signOut).toBeEnabled();
		expect(revocations).toBe(0);
		await page.getByTitle('Characters', { exact: true }).hover();
		await page.getByRole('button', { name: /New Character.*Minimized/ }).click();
		await expect(name).toHaveValue('Aster');
		await win.getByRole('button', { name: 'Cancel' }).click();
		await expect(win).toHaveCount(0);
		expect(writes).toEqual([]);
		await expectEmpty(request);
		await signOut.click();
		await expect.poll(() => revocations).toBe(1);
	});
}

test('a minimized draft does not appear in another story or on return', async ({ page, request }) => {
	const { win, name, launcher, writes } = await openDraft(page);
	await name.fill('Only in the first draft');
	await win.getByRole('button', { name: '+ Add note' }).click();
	await win.getByRole('button', { name: 'Minimize' }).click();
	const original = page.url();
	const other = await (await request.post('/api/stories', { data: { name: 'Isolated draft' } })).json();
	const warning = page.waitForEvent('dialog');
	const leaving = page.goto(`/app?story=${other.id}`);
	const dialog = await warning;
	expect(dialog.type()).toBe('beforeunload');
	await dialog.accept();
	await leaving;
	await launcher.click();
	await expect(name).toHaveValue('New Character');
	await expect(win.getByText('No notes yet.')).toBeVisible();
	await page.goto(original);
	await expect(launcher).toBeVisible();
	await expect(page.locator('[data-window-id]')).toHaveCount(0);
	// A restored minimized window may have no DOM at all. Check the layout snapshots too.
	const windows = await page.evaluate(() => Object.keys(sessionStorage)
		.filter(key => key.startsWith('betwixt-windows-v1'))
		.flatMap(key => JSON.parse(sessionStorage.getItem(key)!).windows));
	expect(windows).toEqual([]);
	expect(writes).toEqual([]);
	await expectEmpty(request);
});

test('failed Done retains fields and note; retry saves both and their link once', async ({ page, request }) => {
	const { win, name, writes } = await openDraft(page);
	await name.fill('Aster');
	await win.getByPlaceholder('Affiliation').fill('The watch');
	await win.locator('.entity-detail-body textarea').fill('Find the map.');
	await win.getByRole('button', { name: '+ Add note' }).click();
	await win.getByRole('button', { name: 'Rename', exact: true }).click();
	await win.locator('.note-title input').fill('Clue');
	await win.getByPlaceholder('Write the note…').fill('Look north.');
	expect(writes).toEqual([]);
	await page.route('**/api/entities', r => r.fulfill({ status: 503 }), { times: 1 });
	const done = win.getByRole('button', { name: 'Done editing' });
	await done.click();
	await expect(win.getByRole('alert')).toContainText(/save/i);
	await expect(name).toHaveValue('Aster');
	await expect(win.getByPlaceholder('Write the note…')).toHaveValue('Look north.');
	await expectEmpty(request);
	await done.click();
	const saved = page.getByRole('dialog', { name: 'Aster', exact: true });
	await expect(saved.locator('summary.note-summary')).toContainText('Clue');
	expect(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false);
	await page.reload();
	await expect(saved.locator('.entity-detail-title-text')).toHaveText('Aster');
	await expect(saved.getByText('The watch', { exact: true })).toBeVisible();
	await expect(saved.locator('.entity-detail-body')).toContainText('Find the map.');
	await saved.locator('summary.note-summary').click();
	await expect(saved.locator('.note-body')).toContainText('Look north.');
	expect(writes).toEqual(['POST /api/entities', 'POST /api/entities']);
	expect(await (await request.get('/api/entities')).json()).toHaveLength(2);
	expect(await (await request.get('/api/relationships')).json()).toMatchObject([{ type: 'note_of' }]);
});

test('retry after a lost Done response returns the committed character without duplicating notes', async ({ page, request }) => {
	const { win, name } = await openDraft(page);
	await name.fill('Saved before disconnect');
	await win.getByRole('button', { name: '+ Add note' }).click();
	await win.getByPlaceholder('Write the note…').fill('Only once.');
	let originalId: string;
	await page.route('**/api/entities', async route => {
		const committed = await route.fetch();
		expect(committed.status()).toBe(201);
		originalId = (await committed.json()).id;
		await route.abort('connectionreset');
	}, { times: 1 });
	const done = win.getByRole('button', { name: 'Done editing' });
	await done.click();
	await expect(win.getByRole('alert')).toBeVisible();
	const replay = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/entities');
	await done.click();
	expect(await (await replay).json()).toMatchObject({ id: originalId! });
	await expect(page.getByRole('dialog', { name: 'Saved before disconnect', exact: true })).toBeVisible();
	const rows = await (await request.get('/api/entities')).json();
	expect(rows).toHaveLength(2);
	const note = rows.find((row: { type: string }) => row.type === 'Note');
	expect(note.data.body).toBe('Only once.');
	expect(await (await request.get('/api/relationships')).json()).toMatchObject([{ type: 'note_of', fromId: note.id, toId: originalId! }]);
});

test('Done offers the saved character if it changed after a lost response', async ({ page, request }) => {
	const { win, name } = await openDraft(page);
	await name.fill('Original');
	await page.route('**/api/entities', async route => {
		const committed = await route.fetch();
		expect(committed.status()).toBe(201);
		await route.abort('connectionreset');
	}, { times: 1 });
	const done = win.getByRole('button', { name: 'Done editing' });
	await done.click();
	await expect(win.getByRole('alert')).toContainText('Try Done again');
	const [original] = await (await request.get('/api/entities')).json();
	const rename = await request.patch(`/api/entities/${original.id}`, { data: { name: 'Renamed elsewhere' } });
	expect(rename.ok()).toBe(true);
	await name.fill('My revision');
	const replay = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/entities');
	await done.click();
	expect((await replay).status()).toBe(409);
	await expect(win.getByRole('alert')).toContainText('already saved and has changed since');
	await expect(name).toHaveValue('My revision');
	await win.getByRole('button', { name: 'Open saved character' }).click();
	const saved = page.getByRole('dialog', { name: 'Renamed elsewhere', exact: true });
	await expect(saved.locator('.entity-detail-title-text')).toHaveText('Renamed elsewhere');
	const draft = page.getByRole('dialog', { name: 'New Character', exact: true });
	await expect(draft.locator('.entity-detail-title input')).toHaveValue('My revision');
	await saved.getByRole('button', { name: 'Close', exact: true }).click();
	await draft.getByRole('button', { name: 'Close', exact: true }).click();
	await page.getByRole('alertdialog', { name: 'Discard this character draft?' }).getByRole('button', { name: 'Keep editing' }).click();
	await expect(draft.locator('.entity-detail-title input')).toHaveValue('My revision');
	expect(await (await request.get('/api/entities')).json()).toMatchObject([{ id: original.id, name: 'Renamed elsewhere' }]);
});

test('a refresh failure after Done is not a failed save', async ({ page, request }) => {
	const { win, name, writes } = await openDraft(page);
	await name.fill('Saved once');
	await win.getByRole('button', { name: '+ Add note' }).click();
	await page.route('**/api/relationships', r => r.fulfill({ status: 503 }));
	await win.getByRole('button', { name: 'Done editing' }).click();
	const saved = page.getByRole('dialog', { name: 'Saved once', exact: true });
	await expect(saved.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
	expect(writes).toEqual(['POST /api/entities']);
	expect(await (await request.get('/api/relationships')).json()).toMatchObject([{ type: 'note_of' }]);
});
