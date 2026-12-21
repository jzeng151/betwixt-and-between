import { expect, test, type Page } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 900 } });

async function storySettings(page: Page) {
	await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Stories', exact: true }).click();
	return settings;
}

async function createFromPicker(page: Page, name: string) {
	await page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ }).click();
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await picker.getByLabel('New story name').fill(name);
	await picker.getByRole('button', { name: 'Create story' }).click();
	await expect(picker.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
	await picker.getByRole('button', { name: 'Close stories' }).click();
}

test('the workspace title creates and switches stories without mixing their windows', async ({ page, request }) => {
	const suffix = Date.now();
	const first = `The crossing ${suffix}`;
	const second = `The return ${suffix}`;
	const source = await (await request.post('/api/stories', { data: { name: first } })).json();
	const url = `/app?story=${source.id}`;
	await page.goto(url);
	const home = page.getByRole('main');
	await expect(home.getByRole('heading', { level: 1 })).toHaveText(first);
	const title = home.getByRole('button', { name: `Switch stories: ${first}` });
	await title.click();
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await expect(picker.getByRole('listitem').filter({ hasText: first })).toContainText('Current story');
	await picker.getByLabel('New story name').fill(second);
	await picker.getByRole('button', { name: 'Create story' }).click();
	await expect(picker.getByRole('button', { name: `Open ${second}` })).toBeEnabled();
	await page.keyboard.press('Escape');
	await expect(title).toBeFocused();

	const dock = page.getByRole('navigation', { name: 'Workspace' });
	await dock.getByRole('button', { name: 'Wiki', exact: true }).click();
	const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
	await expect(wiki).toBeVisible();
	await dock.getByRole('button', { name: `Switch stories: ${first}` }).click();
	await picker.getByRole('button', { name: `Open ${second}` }).click();
	await expect(home.getByRole('heading', { level: 1 })).toHaveText(second);
	await expect(wiki).toHaveCount(0);
	await page.reload();
	await home.getByRole('button', { name: `Switch stories: ${second}` }).click();
	await picker.getByRole('button', { name: `Open ${first}` }).click();
	await expect(page).toHaveURL(url);
	await expect(wiki).toBeVisible();
	await expect(dock.getByRole('button', { name: `Switch stories: ${first}` })).toHaveText(first);
});

test('a minimized character draft blocks switching until the writer resumes and saves it', async ({ page, request }) => {
	const suffix = Date.now();
	const source = await (await request.post('/api/stories', { data: { name: `Source ${suffix}` } })).json();
	const target = await (await request.post('/api/stories', { data: { name: `Target ${suffix}` } })).json();
	const writes: string[] = [];
	page.on('request', r => {
		if (r.url().endsWith('/api/entities') && r.method() === 'POST') writes.push(r.headers()['x-story-id']);
	});
	await page.goto(`/app?story=${source.id}`);
	await page.getByRole('button', { name: 'Create a character' }).click();
	const editor = page.getByRole('dialog', { name: 'New Character', exact: true });
	await editor.locator('.entity-detail-title input').fill('Aster');
	await editor.getByRole('button', { name: '+ Add note' }).click();
	await editor.getByPlaceholder('Write the note…').fill('Look north.');
	await editor.getByRole('button', { name: 'Minimize', exact: true }).click();
	await page.getByRole('main').getByRole('button', { name: `Switch stories: ${source.name}` }).click();
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	const open = picker.getByRole('button', { name: `Open ${target.name}` });
	await expect(open).toBeDisabled();
	await picker.getByRole('button', { name: 'Resume character draft' }).click();
	await expect(editor.getByPlaceholder('Write the note…')).toHaveValue('Look north.');
	expect(writes).toEqual([]);
	await editor.getByRole('button', { name: 'Done editing' }).click();
	await expect(page.getByRole('dialog', { name: 'Aster', exact: true })).toBeVisible();
	await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: `Switch stories: ${source.name}` }).click();
	await open.click();
	await expect(page).toHaveURL(`/app?story=${target.id}`);
	await expect(page.getByRole('button', { name: 'Create a character' })).toBeVisible();
	expect(writes).toEqual([source.id]);
	await page.getByRole('main').getByRole('button', { name: `Switch stories: ${target.name}` }).click();
	await picker.getByRole('button', { name: `Open ${source.name}` }).click();
	const saved = page.getByRole('dialog', { name: 'Aster', exact: true });
	await saved.locator('summary.note-summary').click();
	await expect(saved.locator('.note-body')).toContainText('Look north.');
});

test('creating from the dock updates open Settings without losing an unfinished rename', async ({ page }) => {
	const name = `New story ${Date.now()}`;
	await page.goto('/app');
	const dock = page.getByRole('navigation', { name: 'Workspace' });
	await dock.getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Stories', exact: true }).click();
	const rename = settings.getByLabel('Current story name');
	await rename.fill('Unfinished title');
	await dock.getByRole('button', { name: /Switch stories:/ }).press('Enter');
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await picker.getByLabel('New story name').fill(name);
	await picker.getByRole('button', { name: 'Create story' }).click();
	await expect(picker.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
	await picker.getByRole('button', { name: 'Close stories' }).click();
	await expect(rename).toHaveValue('Unfinished title');
	await expect(settings.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
});

test('opening the picker refreshes a rename from another tab without replacing a draft', async ({ page, context, request }) => {
	const story = await (await request.post('/api/stories', { data: { name: 'Old title' } })).json();
	const url = `/app?story=${story.id}`;
	const other = await context.newPage();
	await page.goto(url);
	await other.goto(url);
	const homeTitle = page.getByRole('main').getByRole('heading', { level: 1 });
	await expect(homeTitle).toHaveText('Old title');
	const settings = await storySettings(page);
	const rename = settings.getByLabel('Current story name');
	await rename.fill('Unfinished title');
	const otherSettings = await storySettings(other);
	await otherSettings.getByLabel('Current story name').fill('New title');
	await otherSettings.getByRole('button', { name: 'Rename', exact: true }).click();
	await expect(other.getByRole('navigation').getByRole('button', { name: /Switch stories:/ })).toHaveText('New title');

	const dockTitle = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
	await dockTitle.click();
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('New title');
	await page.keyboard.press('Escape');
	await expect(rename).toHaveValue('Unfinished title');
	await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('New title');
	await expect(dockTitle).toHaveText('New title');
	await expect(page).toHaveTitle('New title · Betwixt & Between');
	await settings.getByRole('button', { name: 'Minimize', exact: true }).click();
	await expect(homeTitle).toHaveText('New title');
	await expect(page).toHaveURL(url);
});

for (const outcome of ['succeeds', 'fails']) {
	test(`a delayed Settings read respects the latest successful title when the picker ${outcome}`, async ({ page, request }) => {
		const story = await (await request.post('/api/stories', { data: { name: 'Initial title' } })).json();
		await page.goto(`/app?story=${story.id}`);
		const title = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		await expect(title).toHaveText('Initial title');
		const rename = (name: string) => request.patch(`/api/stories/${story.id}`, { data: { name } });
		await expect(await rename('Settings title')).toBeOK();

		const captured = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let first = true;
		await page.route('**/api/stories', async route => {
			if (!first) return outcome === 'fails' ? route.fulfill({ status: 503 }) : route.continue();
			first = false;
			const response = await route.fetch();
			captured.resolve();
			await release.promise;
			await route.fulfill({ response });
		});
		const settings = await storySettings(page);
		await captured.promise;
		await expect(await rename('Picker title')).toBeOK();
		await title.click();
		const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
		if (outcome === 'fails') await expect(picker.getByRole('alert')).toContainText('Could not load stories');
		else await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Picker title');
		release.resolve();
		await page.keyboard.press('Escape');
		const input = settings.getByLabel('Current story name');
		await expect(input).toBeEnabled();
		const expected = outcome === 'fails' ? 'Settings title' : 'Picker title';
		await expect(title).toHaveText(expected);
		await expect(input).toHaveValue(expected);
	});
}

for (const replacement of ['', 'A different story']) {
	test(`a matching picker retry clears the Settings error and ${replacement ? 'keeps replacement text' : 'clears the untouched name'}`, async ({ page }) => {
		const name = `Retry ${Date.now()}`;
		await page.goto('/app');
		const settings = await storySettings(page);
		const input = settings.getByLabel('New story name');
		await input.fill(`  ${name}  `);
		const ids: string[] = [];
		await page.route('**/api/stories', route => {
			if (route.request().method() !== 'POST') return route.continue();
			ids.push(route.request().postDataJSON().id);
			if (ids.length === 1) return route.fulfill({ status: 503, json: { message: 'Not saved' } });
			return route.continue();
		});
		await settings.getByRole('button', { name: 'Create story' }).click();
		await expect(settings.getByRole('alert')).toHaveText('Not saved');
		if (replacement) await input.fill(replacement);

		await createFromPicker(page, name);
		await expect(settings.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
		expect(ids).toEqual([expect.any(String), ids[0]]);
		await expect.soft(settings.getByRole('alert')).toHaveCount(0);
		await expect(input).toHaveValue(replacement);
	});
}

test('a blocked switch warning clears only after the failed write is recovered', async ({ page, request }) => {
	const suffix = Date.now();
	const name = `Retry blocked ${suffix}`;
	const target = await (await request.post('/api/stories', { data: { name: `Destination ${suffix}` } })).json();
	await page.goto('/app');
	const settings = await storySettings(page);
	const input = settings.getByLabel('New story name');
	const alert = settings.getByRole('alert');
	await input.fill(name);
	await page.route('**/api/stories', route => route.fulfill({ status: 503, json: { message: 'Not saved' } }), { times: 1 });
	await settings.getByRole('button', { name: 'Create story' }).click();
	await expect(alert).toHaveText('Not saved');
	const open = settings.getByRole('button', { name: `Open ${target.name}` });
	await open.click();
	await expect(alert).toContainText('Review them in Account');
	await expect(page).toHaveURL('/app');

	await createFromPicker(page, `Unrelated ${suffix}`);
	await expect(open).toBeEnabled();
	await expect(alert).toContainText('Review them in Account');
	await expect(input).toHaveValue(name);
	await createFromPicker(page, name);
	await expect(settings.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
	await expect(input).toHaveValue('');
	await expect(alert).toHaveCount(0);
	await open.click();
	await expect(page).toHaveURL(`/app?story=${target.id}`);
});

test('a successful picker save does not dismiss a Notes switch warning', async ({ page, request }) => {
	const suffix = Date.now();
	const target = await (await request.post('/api/stories', { data: { name: `Notes target ${suffix}` } })).json();
	const folder = await (await request.post('/api/notes/folders', { data: { name: `Folder ${suffix}` } })).json();
	const entry = await (await request.post('/api/notes/entries', { data: { name: `Entry ${suffix}`, body: '', parentId: folder.id } })).json();
	await page.goto('/app');
	await page.getByRole('navigation').getByRole('button', { name: 'Notes', exact: true }).click();
	const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
	await notes.getByRole('button', { name: folder.name, exact: true }).click();
	await notes.getByRole('button', { name: new RegExp(entry.name) }).click();
	await page.route(`**/api/notes/entries/${entry.id}`, route => route.request().method() === 'PATCH'
		? route.fulfill({ status: 503 }) : route.continue());
	await notes.getByPlaceholder('Start writing...').fill('Keep this draft.');
	const settings = await storySettings(page);
	await settings.getByRole('button', { name: `Open ${target.name}` }).click();
	await expect(settings.getByRole('alert')).toContainText('retry your notes');
	await createFromPicker(page, `Other save ${suffix}`);
	await expect(settings.getByRole('alert')).toContainText('retry your notes');
	await expect(page).toHaveURL('/app');
});

test('a failed list refresh can be retried without creating the story again', async ({ page }) => {
	const name = `After refresh ${Date.now()}`;
	await page.goto('/app');
	await page.getByRole('main').getByRole('button', { name: /Switch stories:/ }).click();
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await picker.getByLabel('New story name').fill(name);
	let creates = 0;
	await page.route('**/api/stories', route => {
		if (route.request().method() === 'POST') {
			creates++;
			return route.continue();
		}
		return route.fulfill({ status: 503 });
	}, { times: 2 });
	await picker.getByRole('button', { name: 'Create story' }).click();
	await expect(picker.getByRole('alert')).toContainText('Could not load stories');
	await picker.getByRole('button', { name: 'Retry loading stories' }).click();
	await expect(picker.getByRole('button', { name: `Open ${name}` })).toBeInViewport();
	await expect(picker.getByRole('alert')).toHaveCount(0);
	expect(creates).toBe(1);
});
