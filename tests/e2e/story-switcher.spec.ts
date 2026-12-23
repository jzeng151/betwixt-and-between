import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 1440, height: 900 } });

async function storySettings(page: Page) {
	await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Stories', exact: true }).click();
	return settings;
}

async function openPicker(page: Page) {
	await page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ }).click();
	return page.getByRole('dialog', { name: 'Stories', exact: true });
}

async function createStory(picker: Locator, name: string) {
	await picker.getByLabel('New story name').fill(name);
	await picker.getByRole('button', { name: 'Create story' }).click();
	await expect(picker.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
}

async function createFromPicker(page: Page, name: string) {
	const picker = await openPicker(page);
	await createStory(picker, name);
	await picker.getByRole('button', { name: 'Close stories' }).click();
}

// The dock may already show the expected title before the held response arrives.
async function afterPaint(page: Page) {
	await page.evaluate(() => new Promise<void>(resolve => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	}));
}

async function holdFirstRename(page: Page, api: string, phase: 'request' | 'response') {
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writes: string[] = [];
	page.on('request', r => {
		if (r.url().endsWith(api) && r.method() === 'PATCH') writes.push(r.postDataJSON().name);
	});
	await page.route(`**${api}`, async route => {
		const response = phase === 'response' ? await route.fetch() : undefined;
		if (response) await expect(response).toBeOK();
		held.resolve();
		await release.promise;
		return response ? route.fulfill({ response }) : route.continue();
	}, { times: 1 });
	return { held: held.promise, release: release.resolve, writes };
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

for (const via of ['picker', 'Settings']) {
	test(`switching through ${via} waits for a second rename queued behind a delayed response body`, async ({ page, request }) => {
		const suffix = Date.now();
		const target = await (await request.post('/api/stories', { data: { name: `Next ${suffix}` } })).json();
		const person = await (await request.post('/api/entities', { data: { type: 'Character', name: `Original ${suffix}` } })).json();
		await page.goto('/app');
		await page.getByTitle('Wiki', { exact: true }).click();
		const wiki = page.getByRole('dialog', { name: 'Wiki', exact: true });
		await wiki.locator('.entry', { hasText: person.name }).click();
		await wiki.getByRole('button', { name: 'Edit', exact: true }).click();

		// Let the first PATCH reach the server and return headers, but hold its
		// real JSON body. The second save is queued, not yet visible to fetch.
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.exposeFunction('holdBody', () => { reading.resolve(); return release.promise; });
		await page.evaluate((id: string) => {
			const json = Response.prototype.json;
			Response.prototype.json = async function () {
				if (this.url.endsWith(`/api/entities/${id}`)) {
					Response.prototype.json = json;
					if (!('holdBody' in window) || typeof window.holdBody !== 'function') throw new Error('Missing response gate');
					await window.holdBody();
				}
				return json.call(this);
			};
		}, person.id);
		const input = wiki.locator('.entity-detail-title input');
		try {
			await input.fill(`First ${suffix}`);
			await input.press('Enter');
			await reading.promise;
			await input.fill(`Second ${suffix}`);
			await input.press('Enter');
			await expect(wiki.locator('.entry', { hasText: `Second ${suffix}` })).toBeVisible();
			if (via === 'Settings') await storySettings(page);
			else await openPicker(page);
			await page.getByRole('button', { name: `Open ${target.name}`, exact: true }).click();
			await expect(page.getByRole('dialog', { name: 'Switching stories' })).toBeVisible();
			await expect(page).toHaveURL('/app');
		} finally { release.resolve(); }
		await expect(page).toHaveURL(`/app?story=${target.id}`);
		const saved = await (await request.get('/api/entities')).json();
		expect(saved).toContainEqual(expect.objectContaining({ id: person.id, name: `Second ${suffix}` }));
	});
}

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
	const settings = await storySettings(page);
	const rename = settings.getByLabel('Current story name');
	await rename.fill('Unfinished title');
	await dock.getByRole('button', { name: /Switch stories:/ }).press('Enter');
	const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
	await createStory(picker, name);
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

for (const committed of [true, false]) {
	test(`a lost rename response ${committed ? 'recovers on confirmation' : 'stays blocked without confirmation'}`, async ({ page, request }) => {
		const suffix = Date.now();
		const source = await (await request.post('/api/stories', { data: { name: `Source ${suffix}` } })).json();
		const name = `New title ${suffix}`;
		// Seeing the submitted name on another story is not confirmation.
		const target = await (await request.post('/api/stories', { data: { name } })).json();
		await page.goto(`/app?story=${source.id}`);
		const settings = await storySettings(page);
		const input = settings.getByLabel('Current story name');
		let attempts = 0;
		await page.route(`**/api/stories/${source.id}`, async route => {
			if (++attempts > 1) return route.continue();
			if (committed) await expect(await route.fetch()).toBeOK();
			await route.abort('failed');
		});
		await input.fill(`  ${name}  `);
		await settings.getByRole('button', { name: 'Rename', exact: true }).click();
		await expect(settings.getByRole('alert')).toBeVisible();
		if (committed) await input.fill('A different draft');
		const picker = await openPicker(page);
		await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(committed ? name : source.name);
		if (!committed) {
			await picker.getByRole('button', { name: `Open ${name}` }).click();
			await expect(picker.getByRole('alert')).toContainText('Review them in Account');
		}
		await page.keyboard.press('Escape');
		if (committed) {
			await expect(settings.getByRole('alert')).toHaveCount(0);
			await expect(input).toHaveValue('A different draft');
		} else {
			await settings.getByRole('button', { name: 'Rename', exact: true }).click();
			await expect(input).toHaveValue(name);
		}
		await settings.getByRole('button', { name: `Open ${name}` }).click();
		await expect(page).toHaveURL(`/app?story=${target.id}`);
		expect(attempts).toBe(committed ? 1 : 2);
	});
}

async function openRenameForm(page: Page, request: APIRequestContext, name = 'Initial') {
	// These serial rename cases share one story, not one slot per permutation
	// in the test account's 100-story allowance. Reset it before opening the UI.
	const id = '00000000-0000-4000-8000-00000000a125';
	const api = `/api/stories/${id}`;
	const stories: { id: string }[] = await (await request.get('/api/stories')).json();
	const setup = stories.some(story => story.id === id)
		? await request.patch(api, { data: { name } })
		: await request.post('/api/stories', { data: { id, name } });
	await expect(setup).toBeOK();
	const source = await setup.json();
	await page.goto(`/app?story=${source.id}`);
	const settings = await storySettings(page);
	const input = settings.getByLabel('Current story name');
	const button = (name: string) => settings.getByRole('button', { name, exact: true });
	await expect(input).toBeEnabled();
	const writes: string[] = [];
	page.on('request', r => { if (r.url().endsWith(api) && r.method() === 'PATCH') writes.push(r.postDataJSON().name); });
	return { source, api, settings, input, button, writes };
}

async function holdAlpha(page: Page, request: APIRequestContext) {
	const form = await openRenameForm(page, request);
	const rename = Promise.withResolvers<Route>();
	await page.route(`**${form.api}`, route => rename.resolve(route), { times: 1 });
	await form.input.fill('Alpha');
	await form.button('Rename').click();
	return { ...form, patch: await rename.promise };
}

async function holdRemount(page: Page, button: (name: string) => Locator, { picker = false, offline = false } = {}) {
	const read = Promise.withResolvers<Route>();
	const pickerRead = Promise.withResolvers<Route>();
	const gates: ((route: Route) => void)[] = [];
	const holdNext = () => new Promise<Route>(resolve => gates.push(resolve));
	const reads: string[] = [];
	await page.route('**/api/stories', route => {
		const turn = reads.push(route.request().method());
		if (turn === 1) return read.resolve(route);
		if (picker && turn === 2) return pickerRead.resolve(route);
		if (offline && turn === (picker ? 3 : 2)) return route.fulfill({ status: 503 });
		const gate = gates.shift();
		return gate ? gate(route) : route.continue();
	});
	await button('Account').click();
	await button('Stories').click();
	return { reads, remount: await read.promise, pickerRead: pickerRead.promise, holdNext };
}

// Stop both the first rename and the remounted form's read before they reach storage.
async function holdRenameAndRemount(page: Page, request: APIRequestContext, options: { picker?: boolean; offline?: boolean }) {
	const held = await holdAlpha(page, request);
	return { ...held, ...await holdRemount(page, held.button, options) };
}

for (const submitted of ['Alpha', 'Bravo']) {
	test(`a rejected ${submitted} after a lost receipt reconciles conflicting list reads`, async ({ page, request }) => {
		const { source, api, settings, input, button, writes, patch } = await holdAlpha(page, request);
		const retry = submitted === 'Alpha';
		const second = Promise.withResolvers<Route>();
		await page.route(`**${api}`, route => second.resolve(route), { times: 1 });
		if (!retry) {
			await button('Account').click();
			await button('Stories').click();
			await input.fill(submitted);
			await button('Rename').click();
			expect(writes).toEqual(['Alpha']);
		}
		await expect(await patch.fetch()).toBeOK();
		await patch.abort('failed');
		if (retry) {
			await expect(settings.getByRole('alert')).toBeVisible();
			await button('Rename').click();
		}
		const pending = await second.promise;
		const reject = () => pending.fulfill({ status: 503, json: { message: 'Rename rejected' } });
		const { remount, pickerRead, reads } = await holdRemount(page, button, { picker: true });
		// The picker captures the older title for the retry, the newer one for the queued edit.
		const external = async () => expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
		const first = retry ? undefined : await remount.fetch();
		if (!retry) await external();
		const picker = await openPicker(page);
		const later = await pickerRead;
		const response = await later.fetch();
		expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: submitted }));
		if (retry) await external();
		if (first) await remount.fulfill({ response: first });
		else await remount.continue();
		await expect(page).toHaveTitle(`${retry ? 'Bravo' : 'Alpha'} · Betwixt & Between`);
		if (retry) {
			await reject();
			await expect(page.locator('form:has(#story-name) [role="alert"]')).toHaveText('Rename rejected');
		}
		await later.fulfill({ response });
		await expect(picker.getByLabel('New story name')).toBeEnabled();
		if (!retry) await reject();
		await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
		await page.keyboard.press('Escape');
		await expect(settings.getByRole('alert')).toHaveText('Rename rejected');
		await expect(input).toHaveValue(submitted);
		await expect(button('Rename')).toBeEnabled();
		await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
		await expect(page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ })).toHaveText('Bravo');
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
		// The rejected retry starts its check before the conflicting picker
		// response arrives. Only a fourth GET can observe both outcomes.
		await expect.poll(() => reads).toEqual(Array(retry ? 4 : 3).fill('GET'));
		expect(writes).toEqual(['Alpha', submitted]);
	});
}

for (const [prior, pickerFirst] of [['rejected', false], ['saved', true], ['none', false], ['none', true]] as const) {
	const scenario = prior === 'none' ? `without a local rename (${pickerFirst ? 'picker' : 'Settings'} first)` : `after a ${prior} rename`;
	test(`conflicting reads started ${scenario} recheck the current title once`, async ({ page, request }) => {
		const { source, api, settings, input, button, writes, patch } = prior === 'none'
			? { ...await openRenameForm(page, request, 'Alpha'), patch: undefined }
			: await holdAlpha(page, request);
		if (patch) {
			if (prior === 'saved') await patch.continue();
			else await patch.fulfill({ status: 503, json: { message: 'Rename rejected' } });
		}
		await expect(input).toBeEnabled();
		const { remount, pickerRead, reads } = await holdRemount(page, button, { picker: true });
		const picker = await openPicker(page);
		const stale = await pickerRead;
		const response = await stale.fetch();
		expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: prior === 'rejected' ? 'Initial' : 'Alpha' }));
		await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
		// Settings starts first but reaches storage last, in either delivery order.
		if (!pickerFirst) {
			await remount.continue();
			await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		}
		await stale.fulfill({ response });
		await expect(picker.getByLabel('New story name')).toBeEnabled();
		if (pickerFirst) await remount.continue();
		await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
		await page.keyboard.press('Escape');
		await expect(input).toHaveValue(prior === 'rejected' ? 'Alpha' : 'Bravo');
		await expect(settings.getByRole('alert')).toHaveCount(prior === 'rejected' ? 1 : 0);
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		expect(reads).toEqual(['GET', 'GET', 'GET']);
		expect(writes).toEqual(prior === 'none' ? [] : ['Alpha']);
	});
}

for (const [form, checkFirst] of [['Settings', true], ['Settings', false], ['picker', true], ['picker', false]] as const) {
	test(`a ${form} read reaching storage after reconciliation is rechecked (${checkFirst ? 'check first, offline retry' : 'form first'})`, async ({ page, request }) => {
		const { api, source, settings, input, button, writes, patch } = form === 'Settings'
			? await holdAlpha(page, request)
			: { ...await openRenameForm(page, request, 'Alpha'), patch: undefined };
		const rename = async (name: string) => expect(await request.patch(api, { data: { name } })).toBeOK();
		const capture = async (route: Route, name: string) => {
			const response = await route.fetch();
			expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name }));
			return () => route.fulfill({ response });
		};
		const committed = await patch?.fetch();
		const { remount, reads, holdNext } = await holdRemount(page, button);
		let delayed = remount;
		let visible = settings;
		const trigger = patch ? () => patch.fulfill({ response: committed }) : await capture(remount, 'Alpha');
		if (!patch) {
			// The old Settings response conflicts with the first picker. Reopen
			// the picker before delivering it so its next GET crosses the check.
			await rename('Bravo');
			visible = await openPicker(page);
			await expect(visible.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
			await page.keyboard.press('Escape');
			const reopened = holdNext();
			await openPicker(page);
			delayed = await reopened;
		}
		const check = holdNext();
		await trigger();
		const before = patch ? 'Alpha' : 'Bravo';
		const latest = patch ? 'Bravo' : 'Charlie';
		const deliverCheck = await capture(await check, before);
		await rename(latest);
		const deliverForm = await capture(delayed, latest);
		const readsBeforeRecheck = patch ? 2 : 4;
		const recheck = holdNext();
		await (checkFirst ? deliverCheck : deliverForm)();
		await afterPaint(page);
		expect(reads).toHaveLength(readsBeforeRecheck);
		await (checkFirst ? deliverForm : deliverCheck)();
		await expect.poll(() => reads.length).toBe(readsBeforeRecheck + 1);
		// Neither competing response may replace the displayed title directly.
		await expect(page).toHaveTitle(`${before} · Betwixt & Between`);
		if (checkFirst) {
			await (await recheck).fulfill({ status: 503 });
			await visible.getByRole('button', { name: 'Retry loading stories' }).click();
		} else await (await recheck).continue();
		await expect(visible.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(latest);
		if (!patch) await page.keyboard.press('Escape');
		await expect(input).toHaveValue(latest);
		await expect(settings.getByRole('alert')).toHaveCount(0);
		await expect(page).toHaveTitle(`${latest} · Betwixt & Between`);
		expect(reads).toEqual(Array(readsBeforeRecheck + (checkFirst ? 2 : 1)).fill('GET'));
		expect(writes).toEqual(patch ? ['Alpha'] : []);
	});
}

test('a conflict check before commit cannot replace a read after a lost receipt', async ({ page, request }) => {
	const { api, settings, input, patch, remount, pickerRead, reads, writes } =
		await holdRenameAndRemount(page, request, { picker: true });
	const initial = await remount.fetch();
	await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
	await openPicker(page);
	await remount.fulfill({ response: initial });
	await expect(input).toBeEnabled();
	await (await pickerRead).continue();
	await expect(page).toHaveTitle('Bravo · Betwixt & Between');
	expect(reads).toEqual(['GET', 'GET', 'GET']);
	await expect(await patch.fetch()).toBeOK();
	await patch.abort('failed');
	await expect(page).toHaveTitle('Alpha · Betwixt & Between');
	await page.keyboard.press('Escape');
	await expect(input).toHaveValue('Alpha');
	await expect(settings.getByRole('alert')).toHaveCount(0);
	expect(reads).toEqual(Array(4).fill('GET'));
	expect(writes).toEqual(['Alpha']);
});

test('conflicting reads recover Alpha while the queued Bravo is still pending', async ({ page, request }) => {
	const { source, api, input, button, patch, writes } = await holdAlpha(page, request);
	const bravo = await holdFirstRename(page, api, 'request');
	await button('Account').click();
	await button('Stories').click();
	await input.fill('Bravo');
	await button('Rename').click();
	const { remount, pickerRead, reads } = await holdRemount(page, button, { picker: true });
	const initial = await remount.fetch();
	expect(await initial.json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Initial' }));
	expect(writes).toEqual(['Alpha']);
	await expect(await patch.fetch()).toBeOK();
	await patch.abort('failed');
	await bravo.held;
	try {
		const picker = await openPicker(page);
		const read = await pickerRead;
		const response = await read.fetch();
		expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Alpha' }));
		await remount.fulfill({ response: initial });
		await expect(input).toBeEnabled();
		await read.fulfill({ response });
		await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Alpha');
		await expect(page).toHaveTitle('Alpha · Betwixt & Between');
		expect(reads).toEqual(['GET', 'GET', 'GET']);
	} finally { bravo.release(); }
	await expect(page).toHaveTitle('Bravo · Betwixt & Between');
	await page.keyboard.press('Escape');
	await expect(input).toHaveValue('Bravo');
	expect(reads).toEqual(Array(4).fill('GET'));
	expect(writes).toEqual(['Alpha', 'Bravo']);
});

for (const timing of ['on delivery', 'on read retry', 'before the receipt is lost']) {
	test(`a stale picker confirmation cannot replace a newer Settings title ${timing}`, async ({ page, request }) => {
		const offline = timing !== 'on delivery';
		const pending = timing === 'before the receipt is lost';
		const { source, api, settings, input, patch, remount, pickerRead, reads, writes } =
			await holdRenameAndRemount(page, request, { picker: true, offline });
		await expect(await patch.fetch()).toBeOK();
		if (!pending) {
			await patch.abort('failed');
			await expect(settings.getByRole('alert')).toBeVisible();
		}
		const picker = await openPicker(page);
		const stale = await pickerRead;
		const response = await stale.fetch();
		expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Alpha' }));
		await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
		await remount.continue();
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		await stale.fulfill({ response });
		const draft = picker.getByLabel('New story name');
		await expect(draft).toBeEnabled();
		if (pending) await expect(picker.getByRole('alert')).toHaveText('Could not load stories. Try again.');
		await expect.poll(() => reads.length).toBe(3);
		const row = picker.getByRole('listitem').filter({ hasText: 'Current story' });
		await expect(row).toContainText('Bravo');
		if (offline) {
			await draft.fill('Unfinished story');
			await picker.getByRole('button', { name: 'Retry loading stories' }).click();
			await expect(picker.getByRole('alert')).toHaveCount(0);
			if (pending) {
				// The retry also preceded settlement, so it can't replace a post-save read.
				await patch.abort('failed');
				await expect.poll(() => reads.length).toBe(5);
			}
			await expect(draft).toHaveValue('Unfinished story');
		}
		await page.keyboard.press('Escape');
		await expect(input).toHaveValue('Bravo');
		await expect(settings.getByRole('alert')).toHaveCount(0);
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		await expect(page).toHaveURL(`/app?story=${source.id}`);
		expect(reads).toEqual(Array(pending ? 5 : offline ? 4 : 3).fill('GET'));
		expect(writes).toEqual(['Alpha']);
	});
}

for (const readFirst of [false, true]) {
	test(`a queued rename recovers when earlier reads return ${readFirst ? 'before' : 'after'} its receipt is lost`, async ({ page, request }) => {
		const { source, api, settings, input, button, patch, remount, pickerRead, holdNext, reads, writes } =
			await holdRenameAndRemount(page, request, { picker: true });
		const alpha = await patch.fetch();
		await expect(alpha).toBeOK();
		await remount.continue();
		await expect(input).toHaveValue('Alpha');
		const second = Promise.withResolvers<Route>();
		await page.route(`**${api}`, route => second.resolve(route), { times: 1 });
		await input.fill('Bravo');
		await button('Rename').click();
		const picker = await openPicker(page);
		const list = await pickerRead;
		expect(writes).toEqual(['Alpha']);

		// The picker and Alpha's check both start before Bravo but reach storage after it.
		const check = holdNext();
		await patch.fulfill({ response: alpha });
		const bravo = await second.promise;
		const postAlpha = await check;
		await expect(await bravo.fetch()).toBeOK();
		if (!readFirst) {
			await bravo.abort('failed');
			await expect(input).toBeEnabled();
		}
		await list.continue();
		await postAlpha.continue();
		await expect(picker.getByLabel('New story name')).toBeEnabled();
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
		if (readFirst) await bravo.abort('failed');
		await page.keyboard.press('Escape');
		await expect(input).toBeEnabled();
		await expect(settings.getByRole('alert')).toHaveCount(0);
		const stories = await (await request.get('/api/stories')).json();
		expect(stories).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
		// Require a fresh GET, allowing one follow-up if it overlapped the held reads.
		expect([4, 5]).toContain(reads.length);
		const target = stories.find((story: { id: string }) => story.id !== source.id);
		await button(`Open ${target.name}`).click();
		await expect(page).toHaveURL(`/app?story=${target.id}`);
		expect(writes).toEqual(['Alpha', 'Bravo']);
	});
}

for (const outcome of ['rejected', 'aborted', 'offline', 'neither saved']) {
	test(`a queued rename checks the unconfirmed predecessor when ${outcome}`, async ({ page, request }) => {
		const { source, api, settings, input, button, reads, writes, patch, remount } =
			await holdRenameAndRemount(page, request, { offline: outcome === 'offline' });
		await remount.continue();
		await expect(input).toHaveValue('Initial');
		await page.route(`**${api}`, route => outcome === 'aborted' ? route.abort('failed')
			: route.fulfill({ status: 503, json: { message: 'Bravo rejected' } }));
		await input.fill('Bravo');
		await button('Rename').click();
		await expect(input).toBeDisabled();
		expect(writes).toEqual(['Alpha']);
		const expected = outcome === 'neither saved' ? 'Initial' : 'Alpha';
		if (expected === 'Alpha') await expect(await patch.fetch()).toBeOK();
		await patch.abort('failed');
		await expect(input).toBeEnabled();
		if (outcome === 'offline') {
			await expect(button('Retry loading stories')).toBeVisible();
			await expect(settings.getByText(/saved.*refresh/i)).toHaveCount(0);
			await button('Retry loading stories').click();
		}
		await expect(page).toHaveTitle(`${expected} · Betwixt & Between`);
		await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(expected);
		await expect(settings.getByRole('alert')).toHaveText(outcome === 'aborted' ? /.+/ : 'Bravo rejected');
		await expect(input).toHaveValue('Bravo');
		await expect(button('Rename')).toBeEnabled();
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: expected }));
		expect(reads).toEqual(Array(outcome === 'offline' ? 3 : 2).fill('GET'));
		expect(writes).toEqual(['Alpha', 'Bravo']);
	});
}

for (const pending of [false, true]) {
	test(`a late matching read recovers a lost rename with a stale picker read ${pending ? 'still pending' : 'already published'}`, async ({ page, request }) => {
		// Settings starts first but reaches storage after both the picker and the PATCH.
		const { settings, input, patch, remount: confirmation, pickerRead, reads, writes } =
			await holdRenameAndRemount(page, request, { picker: true, offline: pending });
		const picker = await openPicker(page);
		const row = picker.getByRole('listitem').filter({ hasText: 'Current story' });
		const stale = await pickerRead;
		const response = await stale.fetch();
		if (!pending) {
			await stale.fulfill({ response });
			await expect(row).toContainText('Initial');
			await page.keyboard.press('Escape');
		}
		await expect(await patch.fetch()).toBeOK();
		await patch.abort('failed');
		await expect(page.locator('form:has(#story-name) [role="alert"]')).toBeAttached();
		await confirmation.continue();
		if (pending) {
			await expect(page).toHaveTitle('Alpha · Betwixt & Between');
			await stale.fulfill({ response });
			await expect(row).toContainText('Alpha');
			await expect(picker.getByRole('alert')).toHaveText(/saved.*refresh/i);
			await picker.getByRole('button', { name: 'Retry loading stories' }).click();
			await expect(picker.getByRole('alert')).toHaveCount(0);
			await page.keyboard.press('Escape');
		}
		await expect(page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ })).toHaveText('Alpha');
		await expect(page).toHaveTitle('Alpha · Betwixt & Between');
		await expect(input).toHaveValue('Alpha');
		await expect(settings.getByRole('alert')).toHaveCount(0);
		expect(reads).toEqual(Array(pending ? 4 : 3).fill('GET'));
		expect(writes).toEqual(['Alpha']);
	});
}

test('a repeated Alpha retry still queues Bravo when a remount reads the first Alpha', async ({ page, request }) => {
	const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
	const api = `/api/stories/${source.id}`;
	await page.goto(`/app?story=${source.id}`);
	const settings = await storySettings(page);
	const button = (name: string) => settings.getByRole('button', { name, exact: true });
	const input = settings.getByLabel('Current story name');
	const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
	const stored = async () => (await (await request.get('/api/stories')).json()).find((s: { id: string }) => s.id === source.id).name;

	// Lose the first acknowledgement, then retry before any list refresh.
	await page.route(`**${api}`, async route => {
		await expect(await route.fetch()).toBeOK();
		await route.abort('failed');
	}, { times: 1 });
	await input.fill('Alpha');
	await button('Rename').click();
	await expect(settings.getByRole('alert')).toBeVisible();
	expect(await stored()).toBe('Alpha');
	const retry = await holdFirstRename(page, api, 'request');
	try {
		await button('Rename').click();
		await retry.held;
		await button('Account').click();
		await button('Stories').click();
		await expect(input).toBeEnabled();
		await expect(dock).toHaveText('Alpha');
		await input.fill('Bravo');
		await button('Rename').click();
		await afterPaint(page);
		expect.soft(retry.writes).toEqual(['Alpha']);
		expect.soft(await input.isDisabled()).toBe(true);
		const settled = page.waitForResponse(r => r.url().endsWith(api) && r.request().postDataJSON().name === 'Alpha');
		retry.release();
		await (await settled).finished();
	} finally { retry.release(); }

	await expect(input).toBeEnabled();
	expect(retry.writes).toEqual(['Alpha', 'Bravo']);
	await expect(input).toHaveValue('Bravo');
	await expect(dock).toHaveText('Bravo');
	expect(await stored()).toBe('Bravo');
	await page.reload();
	await expect(dock).toHaveText('Bravo');
});

for (const scenario of ['matching read', 'malformed error body', 'queued repeat']) {
	test(`a rejected Alpha retry stays actionable after a ${scenario}`, async ({ page, request }) => {
		const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
		const target = await (await request.post('/api/stories', { data: { name: `Next ${source.id}` } })).json();
		const url = `/app?story=${source.id}`;
		const api = `/api/stories/${source.id}`;
		await page.goto(url);
		const settings = await storySettings(page);
		const button = (name: string) => settings.getByRole('button', { name, exact: true });
		const input = settings.getByLabel('Current story name');
		const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		const queued = scenario === 'queued repeat';
		const malformed = scenario === 'malformed error body';
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const writes: string[] = [];
		await page.route(`**${api}`, async route => {
			const attempt = writes.push(route.request().postDataJSON().name);
			if (attempt === 1 && !queued) {
				await expect(await route.fetch()).toBeOK();
				return route.abort('failed');
			}
			if (attempt === (queued ? 1 : 2)) {
				held.resolve();
				await release.promise;
			}
			if (attempt !== 2) return route.continue();
			return route.fulfill(malformed ? { status: 503, body: '{' } : { status: 503, json: { message: 'Retry refused' } });
		});
		try {
			await input.fill('Alpha');
			await button('Rename').click();
			if (!queued) {
				await expect(settings.getByRole('alert')).toBeVisible();
				await button('Rename').click();
			}
			await held.promise;
			await button('Account').click();
			await button('Stories').click();
			await expect(input).toBeEnabled();
			await expect(dock).toHaveText(queued ? 'Initial' : 'Alpha');
			if (queued) {
				await input.fill('Alpha');
				await button('Rename').click();
				await afterPaint(page);
				expect(writes).toEqual(['Alpha']);
			} else {
				await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
				const picker = await openPicker(page);
				await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
				await page.keyboard.press('Escape');
			}
		} finally { release.resolve(); }

		const saved = queued ? 'Alpha' : 'Bravo';
		await expect(dock).toHaveText(saved);
		await expect(page).toHaveTitle(`${saved} · Betwixt & Between`);
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: saved }));
		await expect(settings.getByRole('alert')).toHaveText(malformed ? 'Could not save the story name.' : 'Retry refused');
		await expect(input).toHaveValue('Alpha');
		if (queued) {
			// Reading the first Alpha again cannot dismiss the rejected repeat.
			const picker = await openPicker(page);
			await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Alpha');
			await page.keyboard.press('Escape');
			await expect(settings.getByRole('alert')).toHaveText('Retry refused');
		}
		await expect(button('Rename')).toBeEnabled();
		await button(`Open ${target.name}`).click();
		await expect(settings.getByText(/Review them in Account/)).toBeVisible();
		await expect(page).toHaveURL(url);
		await button('Rename').click();
		await expect(settings.getByRole('alert')).toHaveCount(0);
		await expect(dock).toHaveText('Alpha');
		expect(writes).toEqual(['Alpha', 'Alpha', 'Alpha']);
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Alpha' }));
		await button(`Open ${target.name}`).click();
		await expect(page).toHaveURL(`/app?story=${target.id}`);
	});
}

test('a successful Alpha retry supersedes a stale picker read delivered after settlement', async ({ page, request }) => {
	const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
	const api = `/api/stories/${source.id}`;
	await page.goto(`/app?story=${source.id}`);
	const settings = await storySettings(page);
	const input = settings.getByLabel('Current story name');
	const button = (name: string) => settings.getByRole('button', { name, exact: true });
	const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
	await page.route(`**${api}`, async route => {
		await expect(await route.fetch()).toBeOK();
		await route.abort('failed');
	}, { times: 1 });
	await input.fill('Alpha');
	await button('Rename').click();
	await expect(settings.getByRole('alert')).toBeVisible();
	const retry = await holdFirstRename(page, api, 'request');
	const captured = Promise.withResolvers<void>();
	const deliver = Promise.withResolvers<void>();
	const refresh = Promise.withResolvers<void>();
	try {
		await button('Rename').click();
		await retry.held;
		await button('Account').click();
		await button('Stories').click();
		await expect(input).toBeEnabled();
		await expect(dock).toHaveText('Alpha');
		await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
		let reads = 0;
		await page.route('**/api/stories', async route => {
			// A fast reconciliation could hide a stale publication in the picker.
			if (++reads > 1) {
				await refresh.promise;
				return route.continue();
			}
			const response = await route.fetch();
			expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
			captured.resolve();
			await deliver.promise;
			await route.fulfill({ response });
		});
		const picker = await openPicker(page);
		await captured.promise;
		const settled = page.waitForResponse(`**${api}`);
		retry.release();
		await (await settled).finished();
		await afterPaint(page);
		deliver.resolve();
		await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Alpha');
		await page.keyboard.press('Escape');
	} finally { retry.release(); deliver.resolve(); refresh.resolve(); }
	await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Alpha');
	await expect(input).toHaveValue('Alpha');
	await expect(dock).toHaveText('Alpha');
	await expect(page).toHaveTitle('Alpha · Betwixt & Between');
	await expect(settings.getByRole('alert')).toHaveCount(0);
	expect(retry.writes).toEqual(['Alpha']);
	expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Alpha' }));
});

test('switching waits for the queued story rename even after a matching list read', async ({ page, request }) => {
	const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
	const target = await (await request.post('/api/stories', { data: { name: `Next ${source.id}` } })).json();
	const api = `/api/stories/${source.id}`;
	const url = `/app?story=${source.id}`;
	await page.goto(url);
	const settings = await storySettings(page);
	const button = (name: string) => settings.getByRole('button', { name, exact: true });
	const input = settings.getByLabel('Current story name');
	const switching = page.getByRole('dialog', { name: 'Switching stories' });
	const first = await holdFirstRename(page, api, 'response');
	try {
		await input.fill('Alpha');
		await button('Rename').click();
		await first.held;
		await button('Account').click();
		await button('Stories').click();
		await expect(input).toHaveValue('Alpha');
		const second = await holdFirstRename(page, api, 'request');
		try {
			await input.fill('Bravo');
			await button('Rename').click();
			const picker = await openPicker(page);
			await picker.getByRole('button', { name: `Open ${target.name}` }).click();
			await expect(switching).toBeVisible();
			expect(first.writes).toEqual(['Alpha']);
			first.release();
			await second.held;
			await afterPaint(page);
			await expect(switching).toBeVisible();
			await expect(page).toHaveURL(url);
			expect(first.writes).toEqual(['Alpha', 'Bravo']);
		} finally { second.release(); }
	} finally { first.release(); }
	await expect(page).toHaveURL(`/app?story=${target.id}`);
	expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
});

for (const external of [false, true]) {
	test(`renames from a remounted form ${external ? 'retain a rejected repeat after another tab saved' : 'commit in submission order'}`, async ({ page, request }) => {
		const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
		const api = `/api/stories/${source.id}`;
		await page.goto(`/app?story=${source.id}`);
		const settings = await storySettings(page);
		const input = settings.getByLabel('Current story name');
		const button = (name: string) => settings.getByRole('button', { name, exact: true });
		let finished = 0;
		page.on('requestfinished', r => { if (r.url().endsWith(api) && r.method() === 'PATCH') finished++; });
		if (external) await page.route(`**${api}`, route => route.fulfill({ status: 503, json: { message: 'Repeat rejected' } }));
		const gate = await holdFirstRename(page, api, external ? 'response' : 'request');
		try {
			await input.fill('Alpha');
			await button('Rename').click();
			await gate.held;
			await button('Account').click();
			if (external) await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
			await button('Stories').click();
			await expect(input).toHaveValue(external ? 'Bravo' : 'Initial');
			await input.fill(external ? 'Alpha' : 'Bravo');
			await button('Rename').click();
			// The second submission must not dispatch before the first settles.
			await afterPaint(page);
			expect(gate.writes).toEqual(['Alpha']);
			await expect(input).toBeDisabled();
		} finally { gate.release(); }

		await expect.poll(() => finished).toBe(2);
		await expect(input).toBeEnabled();
		expect(gate.writes).toEqual(['Alpha', external ? 'Alpha' : 'Bravo']);
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
		if (external) {
			await expect(settings.getByRole('alert')).toHaveText('Repeat rejected');
			await expect(button('Rename')).toBeEnabled();
		}
		await expect(input).toHaveValue(external ? 'Alpha' : 'Bravo');
		await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Bravo');
		await expect(page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ })).toHaveText('Bravo');
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
	});
}

for (const rejected of [true, false]) {
	test(`a late rename response cannot ${rejected ? 'clear a newer failure after Settings remounts' : 'replace the saved title after leaving Stories'}`, async ({ page, request }) => {
		const source = await (await request.post('/api/stories', { data: { name: 'Initial title' } })).json();
		const target = `Destination ${source.id}`;
		if (rejected) await expect(await request.post('/api/stories', { data: { name: target } })).toBeOK();
		const url = `/app?story=${source.id}`;
		const api = `/api/stories/${source.id}`;
		await page.goto(url);
		const settings = await storySettings(page);
		const input = settings.getByLabel('Current story name');
		const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		const button = (name: string) => settings.getByRole('button', { name, exact: true });
		const rename = async (name: string) => {
			await input.fill(name);
			await button('Rename').click();
		};

		// Hold only the acknowledgement. The remounted form reads the committed title.
		const gate = await holdFirstRename(page, api, 'response');
		try {
			await rename('Alpha');
			await gate.held;
			await button('Account').click();
			await button('Stories').click();
			await expect(input).toHaveValue('Alpha');
			await rename('Bravo');
			await expect(input).toBeDisabled();
			if (!rejected) {
				await button('Account').click();
				await expect(input).toHaveCount(0);
			}
			await afterPaint(page);
			expect(gate.writes).toEqual(['Alpha']);
			await expect(dock).toHaveText('Alpha');
		} finally { gate.release(); }

		await expect(dock).toHaveText('Bravo');
		if (rejected) {
			await expect(input).toBeEnabled();
			await page.route(`**${api}`, route => route.fulfill({ status: 503, json: { message: 'Rename rejected' } }), { times: 1 });
			await rename('Alpha');
			await expect(settings.getByRole('alert')).toHaveText('Rename rejected');
		}
		await afterPaint(page);
		expect(gate.writes).toEqual(rejected ? ['Alpha', 'Bravo', 'Alpha'] : ['Alpha', 'Bravo']);
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: 'Bravo' }));
		if (rejected) {
			await button(`Open ${target}`).click();
			await expect(settings.getByText(/Review them in Account/)).toBeVisible();
			await expect(page).toHaveURL(url);
			await expect(settings.locator('form').getByRole('alert')).toHaveText('Rename rejected');
			await expect(input).toHaveValue('Alpha');
			await expect(button('Rename')).toBeEnabled();
		}
		await expect(dock).toHaveText('Bravo');
		await expect(page).toHaveTitle('Bravo · Betwixt & Between');
	});
}

for (const outcome of ['another tab renamed it', 'the confirmed response was delayed', 'the confirmed response was lost', 'the read preceded the write']) {
	test(`an overlapping picker read leaves the saved title when ${outcome}`, async ({ page, request }) => {
		const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
		const target = await (await request.post('/api/stories', { data: { name: `Next ${source.id}` } })).json();
		const api = `/api/stories/${source.id}`;
		const earlyRead = outcome === 'the read preceded the write';
		const lost = outcome === 'the confirmed response was lost';
		await page.goto(`/app?story=${source.id}`);
		const settings = await storySettings(page);
		const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		const refresh = async (name: string) => {
			const picker = await openPicker(page);
			await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(name);
			await page.keyboard.press('Escape');
			await expect(picker).toHaveCount(0);
			await expect(dock).toHaveText(name);
		};

		// Delay only the acknowledgement, except in the reverse control where
		// the picker sees the original title before the PATCH even reaches the server.
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.route(`**${api}`, async route => {
			const response = earlyRead ? undefined : await route.fetch();
			if (response) await expect(response).toBeOK();
			held.resolve();
			await release.promise;
			if (!response) return route.continue();
			return lost ? route.abort('failed') : route.fulfill({ response });
		});
		try {
			await settings.getByLabel('Current story name').fill('Alpha');
			await settings.getByRole('button', { name: 'Rename', exact: true }).click();
			await held.promise;
			await settings.getByRole('button', { name: 'Account', exact: true }).click();
			if (lost || outcome === 'the confirmed response was delayed') await refresh('Alpha');
			if (!earlyRead) await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
			await refresh(earlyRead ? 'Initial' : 'Bravo');
			const settled = lost ? page.waitForEvent('requestfailed', r => r.url().endsWith(api))
				: page.waitForResponse(`**${api}`).then(response => response.finished());
			release.resolve();
			await settled;
		} finally { release.resolve(); }

		// No Stories form remains mounted to refresh the label or reconcile a failure.
		await afterPaint(page);
		const expected = earlyRead ? 'Alpha' : 'Bravo';
		expect(await (await request.get('/api/stories')).json()).toContainEqual(expect.objectContaining({ id: source.id, name: expected }));
		await expect(dock).toHaveText(expected);
		await expect(page).toHaveTitle(`${expected} · Betwixt & Between`);
		await expect(settings.getByRole('button', { name: 'Acknowledge failed changes' })).toHaveCount(0);
		const picker = await openPicker(page);
		await picker.getByRole('button', { name: `Open ${target.name}` }).click();
		await expect(page).toHaveURL(`/app?story=${target.id}`);
	});
}

for (const external of [false, true]) {
	test(`a failed refresh after a saved rename retries only the read ${external ? 'across remounts' : 'without losing a new draft'}`, async ({ page, request }) => {
		const source = await (await request.post('/api/stories', { data: { name: 'Initial' } })).json();
		const api = `/api/stories/${source.id}`;
		await page.goto(`/app?story=${source.id}`);
		const settings = await storySettings(page);
		const input = settings.getByLabel('Current story name');
		const dock = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		const gate = await holdFirstRename(page, api, external ? 'response' : 'request');
		const lastRead = external ? 'Bravo' : 'Initial';
		try {
			await input.fill('Alpha');
			await settings.getByRole('button', { name: 'Rename', exact: true }).click();
			await gate.held;
			if (external) {
				await settings.getByRole('button', { name: 'Account', exact: true }).click();
				await expect(await request.patch(api, { data: { name: 'Bravo' } })).toBeOK();
			}
			const picker = await openPicker(page);
			await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(lastRead);
			await page.keyboard.press('Escape');
			await expect(picker).toHaveCount(0);
			// Fail reconciliation, plus the automatic read on remount, not the PATCH.
			await page.route('**/api/stories', route => route.fulfill({ status: 503 }), { times: external ? 2 : 1 });
			const refresh = page.waitForResponse('**/api/stories');
			gate.release();
			expect((await refresh).status()).toBe(503);
		} finally { gate.release(); }
		if (external) {
			await expect(settings.getByRole('button', { name: 'Acknowledge failed changes' })).toHaveCount(0);
			await settings.getByRole('button', { name: 'Stories', exact: true }).click();
		}
		await expect(input).toBeEnabled();
		await expect(settings.getByRole('alert')).toHaveText(/saved.*refresh/i);
		await expect(dock).toHaveText(lastRead);
		await expect(input).toHaveValue(lastRead);
		if (!external) await input.fill('Replacement draft');
		const retry = page.waitForResponse('**/api/stories');
		await settings.getByRole('button', { name: 'Retry loading stories' }).click();
		const response = await retry;
		expect(response.request().method()).toBe('GET');
		const expected = external ? 'Bravo' : 'Alpha';
		expect(await response.json()).toContainEqual(expect.objectContaining({ id: source.id, name: expected }));
		await expect(settings.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText(expected);
		await expect(input).toHaveValue(external ? expected : 'Replacement draft');
		await expect(dock).toHaveText(expected);
		await expect(page).toHaveTitle(`${expected} · Betwixt & Between`);
		await expect(settings.getByRole('alert')).toHaveCount(0);
		await expect(settings.getByRole('button', { name: 'Retry loading stories' })).toHaveCount(0);
		expect(gate.writes).toEqual(['Alpha']);
	});
}

test('a failed refresh for Alpha does not report a rejected Bravo as saved', async ({ page, request }) => {
	const { api, settings, input, button, patch, writes } = await holdAlpha(page, request);
	const picker = await openPicker(page);
	const current = picker.getByRole('listitem').filter({ hasText: 'Current story' });
	await expect(current).toContainText('Initial');
	await page.keyboard.press('Escape');
	const reads: string[] = [];
	await page.route('**/api/stories', route => reads.push(route.request().method()) <= 2
		? route.fulfill({ status: 503 }) : route.continue());
	await patch.continue();
	await expect(settings.getByRole('alert')).toHaveText(/saved.*refresh/i);

	await page.route(`**${api}`, route => route.fulfill({ status: 503, json: { message: 'Bravo rejected' } }));
	await input.fill('Bravo');
	await button('Rename').click();
	await expect(settings.getByRole('alert')).toHaveText([/Could not load stories/, 'Bravo rejected']);
	await openPicker(page);
	await expect(picker.getByRole('alert')).toContainText('Could not load stories');
	await picker.getByRole('button', { name: 'Retry loading stories' }).click();
	await expect(current).toContainText('Alpha');
	await picker.getByRole('button', { name: /^Open / }).first().click();
	await expect(picker.getByRole('alert')).toContainText('Review them in Account');
	await page.keyboard.press('Escape');
	await expect(input).toHaveValue('Bravo');
	await expect(settings.getByRole('alert')).toHaveText('Bravo rejected');
	expect(reads).toEqual(['GET', 'GET', 'GET']);
	expect(writes).toEqual(['Alpha', 'Bravo']);
});

for (const outcome of ['succeeds', 'fails', 'fails twice']) {
	test(`a delayed Settings read respects the latest successful title when the picker ${outcome}`, async ({ page, request }) => {
		const story = await (await request.post('/api/stories', { data: { name: 'Initial title' } })).json();
		await page.goto(`/app?story=${story.id}`);
		const title = page.getByRole('navigation').getByRole('button', { name: /Switch stories:/ });
		await expect(title).toHaveText('Initial title');
		const rename = (name: string) => request.patch(`/api/stories/${story.id}`, { data: { name } });
		await expect(await rename('Settings title')).toBeOK();

		const captured = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let reads = 0;
		await page.route('**/api/stories', async route => {
			if (++reads > 1) return outcome === 'succeeds' ? route.continue() : route.fulfill({ status: 503 });
			const response = await route.fetch();
			captured.resolve();
			await release.promise;
			await route.fulfill({ response });
		});
		const settings = await storySettings(page);
		await captured.promise;
		try {
			await expect(await rename('Picker title')).toBeOK();
			const picker = await openPicker(page);
			if (outcome === 'succeeds') {
				await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Picker title');
			} else {
				await expect(picker.getByRole('alert')).toContainText('Could not load stories');
				if (outcome === 'fails twice') {
					const retry = page.waitForResponse('**/api/stories');
					await picker.getByRole('button', { name: 'Retry loading stories' }).click();
					expect((await retry).status()).toBe(503);
					await expect(picker.getByRole('alert')).toContainText('Could not load stories');
				}
			}
		} finally { release.resolve(); }
		await page.keyboard.press('Escape');
		const input = settings.getByLabel('Current story name');
		await expect(input).toBeEnabled();
		const expected = outcome === 'succeeds' ? 'Picker title' : 'Settings title';
		await expect(title).toHaveText(expected);
		await expect(input).toHaveValue(expected);
		expect(reads).toBe(outcome === 'fails' ? 2 : 3);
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
	await expect(alert).toHaveText(['Not saved', /Review them in Account/]);
	await expect(page).toHaveURL('/app');

	await createFromPicker(page, `Unrelated ${suffix}`);
	await expect(open).toBeEnabled();
	await expect(alert).toHaveText(['Not saved', /Review them in Account/]);
	await expect(input).toHaveValue(name);
	await createFromPicker(page, name);
	await expect(settings.getByRole('button', { name: `Open ${name}` })).toBeEnabled();
	await expect(input).toHaveValue('');
	await expect(alert).toHaveCount(0);
	await open.click();
	await expect(page).toHaveURL(`/app?story=${target.id}`);
});

test('confirming a rename and creating another story do not dismiss an unrelated failed write', async ({ page, request }) => {
	const suffix = Date.now();
	const name = `Retry create ${suffix}`;
	const source = await (await request.post('/api/stories', { data: { name: `Source ${suffix}` } })).json();
	const target = await (await request.post('/api/stories', { data: { name: `Target ${suffix}` } })).json();
	await page.goto(`/app?story=${source.id}`);
	const settings = await storySettings(page);
	await settings.getByLabel('New story name').fill(name);
	await page.route('**/api/stories', route => route.fulfill({ status: 503, json: { message: 'Not saved' } }), { times: 1 });
	await settings.getByRole('button', { name: 'Create story' }).click();
	await expect(settings.getByRole('alert')).toHaveText('Not saved');
	await page.route(`**/api/stories/${source.id}`, async route => {
		await expect(await route.fetch()).toBeOK();
		await route.abort('failed');
	});
	await settings.getByLabel('Current story name').fill('Confirmed title');
	await settings.getByRole('button', { name: 'Rename', exact: true }).click();
	await expect(settings.getByRole('button', { name: 'Rename', exact: true })).toBeEnabled();
	const picker = await openPicker(page);
	await expect(picker.getByRole('listitem').filter({ hasText: 'Current story' })).toContainText('Confirmed title');
	const open = picker.getByRole('button', { name: `Open ${target.name}` });
	await open.click();
	await expect(picker.getByRole('alert')).toContainText('Review them in Account');
	await createStory(picker, `Other ${suffix}`);
	await expect(picker.getByRole('alert')).toContainText('Review them in Account');
	await createStory(picker, name);
	await expect(picker.getByRole('alert')).toHaveCount(0);
	await open.click();
	await expect(page).toHaveURL(`/app?story=${target.id}`);
});

test('a successful picker save does not dismiss Notes switch warnings in either form', async ({ page, request }) => {
	const suffix = Date.now();
	const target = await (await request.post('/api/stories', { data: { name: `Notes target ${suffix}` } })).json();
	const folder = await (await request.post('/api/notes/folders', { data: { name: `Folder ${suffix}` } })).json();
	const entry = await (await request.post('/api/notes/entries', { data: { name: `Entry ${suffix}`, body: '', parentId: folder.id } })).json();
	await page.goto('/app');
	await page.getByRole('navigation').getByRole('button', { name: 'Notes', exact: true }).click();
	const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
	await notes.getByRole('button', { name: folder.name, exact: true }).click();
	await notes.getByRole('button', { name: new RegExp(entry.name) }).click();
	const path = `**/api/notes/entries/${entry.id}`;
	await page.route(path, route => route.request().method() === 'PATCH'
		? route.fulfill({ status: 503 }) : route.continue());
	await notes.getByPlaceholder('Start writing...').fill('Keep this draft.');
	const settings = await storySettings(page);
	await settings.getByRole('button', { name: `Open ${target.name}` }).click();
	await expect(settings.getByRole('alert')).toContainText('retry your notes');
	const picker = await openPicker(page);
	const open = picker.getByRole('button', { name: `Open ${target.name}` });
	await open.click();
	await expect(picker.getByRole('alert')).toContainText('retry your notes');
	await createStory(picker, `Other save ${suffix}`);
	await expect(picker.getByRole('alert')).toContainText('retry your notes');
	await page.keyboard.press('Escape');
	await expect(settings.getByRole('alert')).toContainText('retry your notes');
	await expect(page).toHaveURL('/app');
	await page.unroute(path);
	await openPicker(page);
	await open.click();
	await expect(page).toHaveURL(`/app?story=${target.id}`);
	const saved = await (await request.get('/api/notes/entries')).json();
	expect(saved).toContainEqual(expect.objectContaining({ id: entry.id, data: expect.objectContaining({ body: 'Keep this draft.' }) }));
	expect(await (await request.get('/api/notes/entries', { headers: { 'x-story-id': target.id } })).json()).toEqual([]);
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
