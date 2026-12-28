import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
const url = '/api/canvas-positions';
test.beforeEach(async ({ context, request }) => {
	await clearAll(request);
	await context.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	for (const name of ['Brine', 'Cinder']) {
		expect((await request.post('/api/entities', { data: { type: 'Character', name } })).ok()).toBe(true);
	}
});

async function openStory(page: Page) {
	await page.goto('/app');
	await page.getByTitle('Story Graph', { exact: true }).click();
	return page.locator('.window[aria-label="Story Graph"]');
}

test('a move survives close, reopen, a new entry and reload without covering the new card', async ({ page, request }) => {
	const graph = await openStory(page);
	const card = graph.getByRole('button', { name: 'Open Brine Character' });
	const x = () => card.evaluate(e => e.parentElement!.style.left);
	const start = await x();
	const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
	await card.press('Shift+ArrowRight');
	const moved = await x();
	expect(moved).not.toBe(start);
	await graph.getByRole('button', { name: 'Close', exact: true }).click();
	expect((await saved).ok()).toBe(true);
	await page.getByTitle('Story Graph', { exact: true }).click();
	expect(await x()).toBe(moved);
	await graph.getByRole('button', { name: 'Close', exact: true }).click();
	expect((await request.post('/api/entities', { data: { type: 'Character', name: 'Delta' } })).ok()).toBe(true);
	await page.reload();
	await page.getByTitle('Story Graph', { exact: true }).click();
	await expect(graph.locator('.node')).toHaveCount(3);
	expect(await x()).toBe(moved);
	expect(await graph.locator('.node').evaluateAll(cards => {
		const boxes = cards.map(card => card.getBoundingClientRect());
		return boxes.every((a, i) => boxes.slice(i + 1).every(b => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
	})).toBe(true);
	await page.reload();
	expect(await x()).toBe(moved);
});

test('a failed read never shows a writable grid; retry restores the saved position and Reset is temporary', async ({ page, request }) => {
	const [entry] = await (await request.get('/api/entities')).json();
	expect((await request.put(url, { data: { entityId: entry.id, x: 432, y: 100 } })).ok()).toBe(true);
	const writes: string[] = [];
	page.on('request', r => { if (r.url().endsWith(url) && r.method() !== 'GET') writes.push(r.method()); });
	await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
	const graph = await openStory(page);
	await expect(graph.getByRole('alert')).toContainText("Couldn't load this graph.");
	await expect(graph.locator('.node')).toHaveCount(0);
	await expect(graph.getByRole('button', { name: 'Toggle layout settings' })).toBeDisabled();
	await graph.getByRole('button', { name: 'Try again' }).click();
	const card = graph.locator('.node-shell').filter({ hasText: entry.name });
	await expect(card).toHaveCSS('left', '432px');
	const reset = graph.getByRole('button', { name: 'Reset view' });
	await expect(reset).toHaveAccessibleDescription('Reload brings back your saved layout.');
	await reset.press('Enter');
	await expect(card).not.toHaveCSS('left', '432px');
	await page.reload();
	await expect(card).toHaveCSS('left', '432px');
	expect(writes).toEqual([]);
});

test('saved cards fit when entries arrive last, and Reset fits the grid', async ({ page, request }) => {
	const cards: { id: string }[] = await (await request.get('/api/entities')).json();
	for (const [i, { id }] of cards.entries()) {
		expect((await request.put(url, { data: { entityId: id, x: -450 + 240 * i, y: 0 } })).ok()).toBe(true);
	}
	const graph = await openStory(page);
	const nodes = graph.locator('.node');
	await expect(nodes).toHaveCount(2);
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	await page.route('/api/entities', async route => { await held; await route.continue(); });
	const saved = page.waitForResponse(r => r.url().endsWith(url));
	try {
		await page.reload();
		await (await saved).finished();
		await expect(graph.getByRole('button', { name: 'Reset view' })).toBeEnabled();
	} finally { release(); }
	await expect(nodes).toHaveCount(2);
	for (const node of await nodes.all()) await expect(node).toBeInViewport({ ratio: 1 });
	await graph.getByRole('button', { name: 'Reset view' }).click();
	for (const node of await nodes.all()) await expect(node).toBeInViewport({ ratio: 1 });
});

test('a piled pair stays apart after the first move is refused and retried', async ({ page, request }) => {
	const cards: { id: string; name: string }[] = await (await request.get('/api/entities')).json();
	const [first, second] = cards.sort((a, b) => a.id.localeCompare(b.id));
	for (const { id } of cards) expect((await request.put(url, { data: { entityId: id, x: 0, y: 0 } })).ok()).toBe(true);
	const graph = await openStory(page);
	const card = graph.getByRole('button', { name: `Open ${first.name} Character` });
	const shifted = graph.locator('.node-shell').filter({ hasText: second.name });
	await expect(shifted).toHaveCSS('top', '58px');
	const stored = async () => (await request.get(url)).json();
	expect((await stored()).every((r: { y: number }) => r.y === 0)).toBe(true);
	let refuse = true;
	await page.route(url, route => {
		if (!refuse || route.request().method() !== 'PUT') return route.continue();
		refuse = false;
		return route.fulfill({ status: 400 });
	});
	await card.press('Shift+ArrowRight');
	await expect(graph.getByRole('alert')).toContainText(/save/i);
	const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
	await card.press('Shift+ArrowRight');
	expect((await saved).ok()).toBe(true);
	expect(await stored()).toEqual(expect.arrayContaining([
		expect.objectContaining({ entityId: first.id, x: 64, y: 0 }),
		expect.objectContaining({ entityId: second.id, x: 0, y: 58 })
	]));
	await page.reload();
	await expect(shifted).toHaveCSS('top', '58px');
	await expect(graph.locator('.node-shell').filter({ hasText: first.name })).toHaveCSS('left', '64px');
});

for (const action of ['sign out', 'switch stories']) {
	test(`saving the two cards separately clears a refused pile save before ${action}`, async ({ page, request }) => {
		const cards: { id: string; name: string }[] = await (await request.get('/api/entities')).json();
		const [first, second] = cards.sort((a, b) => a.id.localeCompare(b.id));
		for (const { id } of cards) expect((await request.put(url, { data: { entityId: id, x: 0, y: 0 } })).ok()).toBe(true);
		const graph = await openStory(page);
		const move = async (name: string) => {
			const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
			await graph.getByRole('button', { name: `Open ${name} Character` }).press('Shift+ArrowRight');
			return saved;
		};
		await expect(graph.locator('.node')).toHaveCount(2);
		await page.route(url, route => route.request().method() === 'PUT' ? route.fulfill({ status: 400 }) : route.continue());
		const refused = await move(first.name);
		expect(refused.status()).toBe(400);
		expect(refused.request().postDataJSON()).toHaveLength(2);
		await page.unroute(url);
		await expect(graph.getByRole('alert')).toContainText(/save/i);
		for (const { name } of [second, first]) {
			const saved = await move(name);
			expect(saved.ok()).toBe(true);
			expect(saved.request().postDataJSON()).toHaveLength(1);
			if (name === second.name) await expect(graph.getByRole('alert')).toBeVisible();
		}
		await page.getByTitle('Settings', { exact: true }).click();
		const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
		if (action === 'switch stories') {
			const target = await (await request.post('/api/stories', { data: { name: `Repair ${Date.now()}` } })).json();
			await settings.getByRole('button', { name: 'Stories', exact: true }).click();
			await settings.getByRole('button', { name: `Open ${target.name}` }).click();
			await expect(page).toHaveURL(new RegExp(`story=${target.id}`));
		} else {
			await settings.getByRole('button', { name: 'Account', exact: true }).click();
			await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
			await expect(page).toHaveURL(/\/auth\/login$/);
		}
	});
}

for (const slot of ['saved', 'initial']) test(`${slot} pin after close cannot settle a refused move when switching stories or signing out`, async ({ page, request }) => {
	const entries = await (await request.get('/api/entities')).json();
	const entityId = entries.find((e: { name: string }) => e.name === 'Brine').id;
	const endpoint = `${url}/window/fg-${entityId}`;
	if (slot === 'saved') expect((await request.put(endpoint, { data: { entityId, x: -120, y: 0 } })).ok()).toBe(true);
	const story = await openStory(page);
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const card = focus.getByRole('button', { name: 'Open Brine Character' });
	const open = async () => {
		await story.getByRole('button', { name: 'Open Brine Character' }).press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Open Focused Graph' }).click();
		await expect(card).toBeVisible();
	};
	await open();
	const x = await card.evaluate(el => parseFloat(el.parentElement!.style.left));
	if (slot === 'saved') expect(x).toBe(-120);
	await page.route(`**${endpoint}`, route => route.fulfill({ status: 400 }), { times: 1 });
	const put = () => page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'PUT');
	const refused = put();
	await card.press('Shift+ArrowRight');
	await focus.getByRole('button', { name: 'Close', exact: true }).click();
	expect((await refused).status()).toBe(400);
	expect((await refused).request().postDataJSON()).toMatchObject({ entityId, x: x + 32 });
	await open();
	await expect(card.locator('..')).toHaveCSS('left', `${x}px`);
	await expect(focus.getByRole('alert')).toContainText(/save/i);
	const pinned = put();
	await card.press('Shift+F10');
	await page.getByRole('menuitem', { name: 'Pin to canvas' }).click();
	expect((await pinned).ok()).toBe(true);
	const body = (await pinned).request().postDataJSON();
	if (slot === 'saved') expect(body).toEqual({ entityId, pinned: 1 });
	else expect(body).toMatchObject({ entityId, pinned: 1, initial: true, x });
	expect(await (await request.get(endpoint)).json()).toMatchObject([{ entityId, x, pinned: 1 }]);
	await expectLeavingBlocked(page, request);
});

for (const action of ['Story move', 'Focused move', 'Focused pin']) test(`${action}: an automatic correction cannot settle a refused move after close`, async ({ page, request }) => {
	const cards: { id: string; name: string }[] = await (await request.get('/api/entities')).json();
	const [a, b] = cards.sort((a, b) => a.id.localeCompare(b.id));
	const focused = action.startsWith('Focused');
	const endpoint = focused ? `${url}/window/fg-${a.id}` : url;
	if (focused) expect((await request.post('/api/relationships', { data: { fromId: a.id, toId: b.id, type: 'allied_with' } })).ok()).toBe(true);
	for (const { id } of cards) expect((await request.put(endpoint, { data: { entityId: id, x: 0, y: 0 } })).ok()).toBe(true);
	const story = await openStory(page);
	const graph = focused ? page.locator('.window').filter({ has: page.locator('.fg') }) : story;
	const card = (name: string) => graph.getByRole('button', { name: `Open ${name} Character` });
	const focus = async () => {
		await story.getByRole('button', { name: `Open ${a.name} Character` }).press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Open Focused Graph' }).click();
	};
	if (focused) await focus();
	await expect(card(b.name).locator('..')).toHaveCSS('top', '58px');
	await page.route(endpoint, route => route.request().method() === 'PUT' ? route.fulfill({ status: 400 }) : route.continue());
	const writeB = () => page.waitForResponse(r => r.url().includes(endpoint) && ['PUT', 'POST'].includes(r.request().method()) &&
		[r.request().postDataJSON()].flat().some(row => row.entityId === b.id));
	const refused = writeB();
	await card(b.name).press('Shift+ArrowRight');
	await graph.getByRole('button', { name: 'Close', exact: true }).click();
	expect((await refused).status()).toBe(400);
	expect([(await refused).request().postDataJSON()].flat()).toMatchObject([{ entityId: b.id, x: 32, y: 58 }]);
	await page.unroute(endpoint);
	if (focused) await focus();
	else await page.getByTitle('Story Graph', { exact: true }).click();
	await expect(graph.getByRole('alert')).toContainText(/save/i);
	const correction = writeB();
	if (action === 'Focused pin') {
		await card(a.name).press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Pin to canvas' }).click();
	} else await card(a.name).press('Shift+ArrowRight');
	expect((await correction).ok()).toBe(true);
	expect(await (await request.get(endpoint)).json()).toContainEqual(expect.objectContaining({ entityId: b.id, x: 0, y: 58 }));
	await expectLeavingBlocked(page, request);
});

async function expectLeavingBlocked(page: Page, request: APIRequestContext) {
	const target = await (await request.post('/api/stories', { data: { name: `Pin ${Date.now()}` } })).json();
	const before = page.url();
	await page.getByTitle('Settings', { exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	const button = (name: string) => settings.getByRole('button', { name, exact: true });
	await button('Stories').click();
	await button(`Open ${target.name}`).click();
	await expect(settings.getByText(/Review them in Account/)).toBeVisible();
	await expect(page).toHaveURL(before);
	await button('Account').click();
	await button('Sign out').click();
	await expect(settings.getByRole('alert')).toContainText('Review them in Account');
	await expect(page).toHaveURL(before);
	await button('Acknowledge failed changes').click();
	await button('Sign out').click();
	await expect(page).toHaveURL(/\/auth\/login$/);
}

for (const source of ['Story Graph', 'Wiki', 'Whiteboard']) test(`${source} returns to the same minimised graph with a refused move`, async ({ page }) => {
	const story = await openStory(page);
	let entry = story.getByRole('button', { name: 'Open Brine Character' });
	if (source === 'Wiki') {
		await page.getByTitle('Wiki', { exact: true }).click();
		entry = page.getByRole('dialog', { name: 'Wiki', exact: true }).getByRole('complementary').getByRole('button', { name: 'Brine', exact: true });
	} else if (source === 'Whiteboard') {
		await entry.click({ button: 'right' });
		await page.getByRole('menuitem', { name: /Send (entity )?to whiteboard…/ }).click();
		const dialog = page.getByRole('dialog', { name: 'Send to whiteboard', exact: true });
		await dialog.getByRole('combobox', { name: 'Destination board' }).selectOption('new');
		await dialog.getByRole('textbox', { name: 'New board name' }).fill('Connections');
		await dialog.getByRole('button', { name: 'Add to board', exact: true }).click();
		entry = page.getByRole('button', { name: 'reference: Brine', exact: true });
	}
	const open = async () => {
		await entry.press('Shift+F10');
		await page.getByRole('menuitem', { name: source === 'Whiteboard' ? 'View connections' : /^Open focused graph$/i }).click();
	};
	await open();
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const card = focus.getByRole('button', { name: 'Open Brine Character' });
	const id = await focus.getAttribute('data-window-id');
	const pin = async (name: string) => {
		await card.press('Shift+F10');
		const saved = page.waitForResponse(r => r.url().includes(`${url}/window/`) && r.request().method() === 'PUT');
		await page.getByRole('menuitem', { name }).click();
		expect((await saved).ok()).toBe(true);
		return (await saved).request().postDataJSON();
	};
	const start = await pin('Pin to canvas');
	await page.route('**/api/canvas-positions/window/*', route => route.fulfill({ status: 400 }), { times: 1 });
	await card.press('Shift+ArrowRight');
	await expect(focus.getByRole('alert')).toContainText(/save/i);
	const canvas = focus.locator('.canvas');
	const transform = () => canvas.evaluate(el => el.style.transform);
	const before = await transform();
	await canvas.dispatchEvent('wheel', { deltaY: 100, clientX: 100, clientY: 100 });
	await expect.poll(transform).not.toBe(before);
	const moved = await transform();
	await open();
	await expect(focus).toHaveAttribute('data-window-id', id!);
	await focus.getByRole('button', { name: 'Minimize', exact: true }).click();
	await expect(focus).toBeHidden();
	await open();
	await expect(focus).toBeVisible();
	await expect(focus).toHaveAttribute('data-window-id', id!);
	await expect(focus.getByLabel('Pinned', { exact: true })).toBeVisible();
	await expect(focus.getByRole('alert')).toContainText(/save/i);
	await expect(card.locator('..')).toHaveCSS('left', `${start.x + 32}px`);
	expect(await transform()).toBe(moved);
	expect(await pin('Unpin from canvas')).toMatchObject({ x: start.x + 32, pinned: 0 });
	await expect(focus.getByRole('alert')).toBeHidden();
});

for (const scenario of ['pile repair', 'alias pin', 'concurrent pin']) test(`another tab's move survives a focused ${scenario}`, async ({ page, request }) => {
	const entries: { id: string; name: string }[] = await (await request.get('/api/entities')).json();
	const [a, b] = entries.sort((a, b) => a.id.localeCompare(b.id));
	const endpoint = `${url}/window/fg-${a.id}`;
	const pile = scenario === 'pile repair';
	const alias = scenario === 'alias pin';
	expect((await request.post('/api/relationships', { data: { fromId: a.id, toId: b.id, type: 'allied_with' } })).ok()).toBe(true);
	if (alias) {
		expect((await request.post('/api/entity-aliases', { data: { primaryEntityId: a.id, aliasEntityId: b.id, revealedAtPosition: 0 } })).ok()).toBe(true);
		expect((await request.post('/api/entities', { data: { type: 'Act', name: 'Ebb', position: 0 } })).ok()).toBe(true);
	}
	expect((await request.post(`${endpoint}/batch`, { data: [
		{ entityId: a.id, x: pile ? 0 : 120, y: 0 }, { entityId: b.id, x: pile ? 0 : -120, y: 0 }
	] })).ok()).toBe(true);
	const story = await openStory(page);
	if (alias) {
		await page.getByTitle('Timeline', { exact: true }).click();
		const timeline = page.locator('.window[aria-label="Timeline"]');
		await timeline.locator('.scrub-toggle').click();
		await timeline.getByRole('button', { name: 'Minimize', exact: true }).click();
	}
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const open = async () => {
		await story.getByRole('button', { name: `Open ${a.name} Character` }).press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Open Focused Graph' }).click();
	};
	await open();
	const partner = focus.getByRole('button', { name: `Open ${b.name} Character` }).locator('..');
	await expect(partner).toHaveCSS('left', pile ? '0px' : alias ? '120px' : '-120px');
	const move = { entityId: pile ? b.id : a.id, x: pile ? 32 : 152, y: pile ? 58 : 0 };
	const otherTab = () => request.put(endpoint, { data: pile ? { ...move, pinned: 1 } : move });
	const card = focus.getByRole('button', { name: `Open ${a.name} Character` });
	if (scenario === 'concurrent pin') {
		await page.route(`**${endpoint}`, async route => {
			expect((await otherTab()).ok()).toBe(true);
			await route.continue();
		}, { times: 1 });
	} else expect((await otherTab()).ok()).toBe(true);
	const saved = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'PUT');
	if (pile) await card.press('Shift+ArrowRight');
	else {
		await card.press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Pin to canvas' }).click();
	}
	expect((await saved).ok()).toBe(true);
	if (!pile) expect((await saved).request().postDataJSON()).toEqual({ entityId: a.id, pinned: 1 });
	const moved = pile || alias ? partner : card.locator('..');
	await expect(moved).toHaveCSS('left', `${move.x}px`);
	expect(await (await request.get(endpoint)).json()).toContainEqual(expect.objectContaining({ ...move, pinned: 1 }));
	await focus.getByRole('button', { name: 'Close', exact: true }).click();
	await open();
	await expect(moved).toHaveCSS('left', `${move.x}px`);
	await expect(focus.getByLabel('Pinned', { exact: true })).toHaveCount(1);
});

async function alliedPair(page: Page, request: APIRequestContext) {
	const [from, to] = await (await request.get('/api/entities')).json();
	expect((await request.post('/api/relationships', { data: { fromId: from.id, toId: to.id, type: 'allied_with' } })).ok()).toBe(true);
	const graph = await openStory(page);
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const open = async () => {
		await graph.getByRole('button', { name: 'Open Brine Character' }).click({ button: 'right' });
		await page.getByText('Open Focused Graph', { exact: true }).click();
		await expect(focus.locator('.node')).toHaveCount(2);
	};
	await open();
	return { open, focus };
}

test('dragging only the upper ally keeps the pair side by side after reopening', async ({ page, request }) => {
	const { open, focus } = await alliedPair(page, request);
	await focus.getByRole('button', { name: 'Maximize', exact: true }).click();
	const upper = focus.getByRole('button', { name: 'Open Cinder Character' });
	const lower = focus.getByRole('button', { name: 'Open Brine Character' });
	const place = (card: typeof upper) => card.evaluate(e => {
		const { left, top } = e.parentElement!.style;
		return [Math.round(parseFloat(left)), Math.round(parseFloat(top))];
	});
	await expect.poll(() => place(upper)).toEqual([320, 40]);
	const a = (await upper.boundingBox())!, b = (await lower.boundingBox())!;
	const save = page.waitForResponse(r => r.url().includes(`${url}/window/`) && r.request().method() === 'PUT');
	await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
	await page.mouse.down();
	await page.mouse.move(b.x + b.width * 1.9, b.y + b.height / 2, { steps: 6 });
	await page.mouse.up();
	expect((await save).ok()).toBe(true);
	const pair = () => Promise.all([place(upper), place(lower)]);
	const shown = await pair();
	expect(Math.abs(shown[0][1] - shown[1][1])).toBeLessThanOrEqual(1);
	expect(shown[0][0] - shown[1][0]).toBeGreaterThan(142);
	await focus.getByRole('button', { name: 'Close', exact: true }).click();
	await open();
	expect(await pair()).toEqual(shown);
	await page.reload();
	await expect(focus.locator('.node')).toHaveCount(2);
	expect(await pair()).toEqual(shown);
});

test('a focused pin, move and Apply survive explicit close and opening on the original entry', async ({ page, request }) => {
	const { open, focus } = await alliedPair(page, request);
	const brine = focus.getByRole('button', { name: 'Open Brine Character' });
	await brine.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Pin to canvas' }).click();
	await brine.press('Shift+ArrowDown');
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	const saved = page.waitForResponse(r => r.url().endsWith('/batch') && r.request().method() === 'POST' && Array.isArray(r.request().postDataJSON()));
	await focus.getByRole('button', { name: 'Apply layout' }).click();
	const batch = await saved;
	expect(batch.ok()).toBe(true);
	expect.soft(batch.request().postDataJSON()[0]).not.toHaveProperty('pinned');
	await expect(focus.getByText('Laying out…')).toBeHidden();
	const positions = () => focus.locator('.node-shell').evaluateAll(cards => cards.map(el => [el.textContent, el.style.left, el.style.top]));
	const shown = await positions();
	await focus.getByRole('button', { name: 'Close', exact: true }).click();
	await open();
	await expect(focus.getByLabel('Pinned', { exact: true })).toHaveCount(1);
	expect(await positions()).toEqual(shown);

	// Another tab moved the pinned card since this window read it.
	const endpoint = batch.url().replace(/\/batch$/, '');
	const entries = await (await request.get('/api/entities')).json();
	const entityId = entries.find((entry: { name: string }) => entry.name === 'Brine').id;
	expect((await request.put(endpoint, { data: { entityId, x: -450, y: 32 } })).ok()).toBe(true);
	await focus.getByRole('button', { name: 'Reset view' }).click();
	await brine.click({ button: 'right' });
	const unpin = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT');
	await page.getByRole('menuitem', { name: 'Unpin from canvas' }).click();
	expect((await unpin).ok()).toBe(true);
	expect.soft((await unpin).request().postDataJSON()).toEqual({ entityId, pinned: 0 });
	await expect(brine.locator('..')).toHaveCSS('left', '-450px');
	await expect(brine).toBeInViewport();
	await focus.getByRole('button', { name: 'Close', exact: true }).click();
	await open();
	await expect(brine.locator('..')).toHaveCSS('left', '-450px');
	await expect(focus.getByLabel('Pinned', { exact: true })).toHaveCount(0);
});
