import { expect, test, type Page } from '@playwright/test';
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

test('a focused pin, move and Apply survive explicit close and opening on the original entry', async ({ page, request }) => {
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
	const brine = focus.getByRole('button', { name: 'Open Brine Character' });
	await brine.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Pin to canvas' }).click();
	await brine.press('Shift+ArrowDown');
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	const saved = page.waitForResponse(r => r.url().endsWith('/batch') && r.request().method() === 'POST');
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
