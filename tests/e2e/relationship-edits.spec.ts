import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { html5Drag } from './helpers/html5-drag.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
test.beforeEach(async ({ context, request }) => {
	await clearAll(request);
	await context.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
});

async function seed(request: APIRequestContext) {
	async function create(path: string, data: object) {
		const response = await request.post(`/api/${path}`, { data });
		expect(response.ok()).toBe(true);
		return (await response.json()).id as string;
	}
	const fromId = await create('entities', { type: 'Character', name: 'Kestrel' });
	const toId = await create('entities', { type: 'Character', name: 'Brine' });
	const ebb = await create('entities', { type: 'Act', name: 'Ebb', position: 0 });
	const home = await create('entities', { type: 'Act', name: 'Return', position: 1 });
	const scene = await create('entities', { type: 'Scene', name: 'Beacon', parentId: ebb, position: 0 });
	const id = await create('relationships', {
		fromId, toId, type: 'allied_with', label: 'Pact', startActId: ebb, startSceneId: scene,
		endActId: ebb, endSceneId: scene
	});
	return { fromId, toId, id, ebb, home, scene };
}

async function openGraph(page: Page) {
	await page.goto('/app');
	if (page.viewportSize()!.width === 390) await page.getByRole('button', { name: 'Continue at this size' }).click();
	await page.getByTitle('Story Graph', { exact: true }).click();
	const graph = page.locator('.window[aria-label="Story Graph"]');
	await expect(graph.getByRole('button', { name: 'Open Kestrel Character' })).toBeVisible();
	await graph.getByRole('button', { name: 'Hide legend' }).click();
	return graph;
}

async function openEdit(page: Page, focused = false) {
	const graph = await openGraph(page);
	if (focused) {
		await graph.getByRole('button', { name: 'Open Kestrel Character' }).click({ button: 'right' });
		await page.getByText('Open Focused Graph', { exact: true }).click();
	}
	const window = focused ? page.locator('.window').filter({ has: page.locator('.fg') }) : graph;
	await window.getByRole('button', { name: 'Pact from Kestrel to Brine' }).press('Enter');
	return window.getByRole('dialog', { name: 'Edit relationship' });
}

async function save(form: Locator) {
	await form.getByRole('button', { name: 'Save' }).click();
	await expect(form).toBeHidden();
}

for (const last of ['date', 'label']) {
	test(`a stale ${last} edit keeps the other tab’s change`, async ({ page, context, request }) => {
		const { id, ebb, home, scene } = await seed(request);
		const label = await openEdit(page);
		const date = await openEdit(await context.newPage(), true);
		await label.getByLabel('Label').fill('Glass promise');
		await date.getByLabel('Ends').selectOption(home);
		await save(last === 'date' ? label : date);
		await save(last === 'date' ? date : label);
		expect(await (await request.get('/api/relationships')).json()).toMatchObject([{
			id, label: 'Glass promise', startActId: ebb, startSceneId: scene, endActId: home, endSceneId: null
		}]);
	});
}

test('a map refresh picks up the new date without replacing the unfinished label', async ({ page, request }) => {
	const { id, home } = await seed(request);
	const form = await openEdit(page);
	await form.getByLabel('Label').fill('Draft');
	const url = `/api/relationships/${id}`;
	expect((await request.patch(url, { data: { endActId: home, endSceneId: null } })).ok()).toBe(true);
	await page.getByTitle('World Map', { exact: true }).click();
	await expect(form.getByLabel('Ends')).toHaveValue(home);
	await page.getByRole('dialog', { name: 'World Map', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
	await expect(form.getByLabel('Label')).toHaveValue('Draft');
	const sent = page.waitForRequest(url);
	await save(form);
	expect((await sent).postDataJSON()).toEqual({ label: 'Draft' });
});

async function neighbor(request: APIRequestContext, fromId: string, name: string) {
	const { id } = await (await request.post('/api/entities', { data: { type: 'Character', name } })).json();
	expect((await request.post('/api/relationships', { data: { fromId, toId: id, type: 'allied_with' } })).ok()).toBe(true);
	return id;
}

async function focusedLayout(page: Page) {
	const graph = await openGraph(page);
	const reading = page.waitForRequest(/\/api\/canvas-positions\/window\//);
	await graph.getByRole('button', { name: 'Open Kestrel Character' }).click({ button: 'right' });
	await page.getByText('Open Focused Graph', { exact: true }).click();
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const url = new URL((await reading).url()).pathname;
	async function apply() {
		const saved = page.waitForResponse(`${url}/batch`);
		await focus.getByRole('button', { name: 'Apply layout' }).click();
		expect((await saved).ok()).toBe(true);
	}
	return { focus, url, apply };
}

test('Apply leaves room for a filtered card between two pins, including after reload', async ({ page, request }) => {
	const { fromId, toId, ebb } = await seed(request);
	const pin = await neighbor(request, fromId, 'Glimmer');
	const hidden = await neighbor(request, fromId, 'Cinder');
	expect((await request.post('/api/intervals', {
		data: { entity_id: hidden, start_act_id: ebb, end_act_id: ebb }
	})).ok()).toBe(true);
	const { focus, url, apply } = await focusedLayout(page);
	// Cinder is at the midpoint. A position left by a former neighbor must not block the next row.
	const fixed = [
		{ entityId: fromId, x: -300, y: 0, pinned: 1 },
		{ entityId: pin, x: 300, y: 0, pinned: 1 },
		{ entityId: hidden, x: 0, y: 0, pinned: 0 },
		{ entityId: ebb, x: 0, y: 58, pinned: 0 }
	];
	expect((await request.post(`${url}/batch`, { data: [...fixed, { entityId: toId, x: 200, y: 200 }] })).ok()).toBe(true);
	await page.reload();
	await expect(focus.getByLabel('Pinned', { exact: true })).toHaveCount(2);
	const { hide, cinder } = await hideAtReturn(page, focus, 1);
	await apply();
	await hide.uncheck();
	await expect(cinder).toBeVisible();
	const positions = await (await request.get(url)).json();
	for (const row of fixed) expect(positions).toContainEqual(expect.objectContaining(row));
	expect.soft(positions).toContainEqual(expect.objectContaining({ entityId: toId, x: 0, y: 58 }));
	await page.reload();
	await expect(focus.locator('.node')).toHaveCount(4);
	const brine = (await focus.locator('.node').filter({ hasText: 'Brine' }).boundingBox())!;
	const other = (await cinder.boundingBox())!;
	expect(brine.y).toBeGreaterThanOrEqual(other.y + other.height);
});

async function hideAtReturn(page: Page, focus: Locator, appearances: number) {
	await focus.getByRole('button', { name: 'Maximize' }).click();
	await page.getByTitle('Timeline', { exact: true }).click();
	const timeline = page.locator('.window[aria-label="Timeline"]');
	await expect(timeline.locator('.bar-wrapper')).toHaveCount(appearances);
	await timeline.locator('.scrub-toggle').click();
	const rows = timeline.locator('.rows');
	const box = (await rows.boundingBox())!;
	await rows.dispatchEvent('click', { clientX: box.x + box.width * 0.75, clientY: box.y + 30 });
	const cinder = focus.locator('.node').filter({ hasText: 'Cinder' });
	await expect(cinder).toHaveClass(/node-out-of-scope/);
	await timeline.getByRole('button', { name: 'Minimize', exact: true }).click();
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	await focus.getByLabel('Ghost trails').uncheck();
	const hide = focus.getByLabel('Hide out of scope');
	await hide.check();
	await expect(cinder).toHaveCount(0);
	return { hide, cinder };
}

for (const pinned of [false, true]) {
	test(`Apply after Reset respects the saved ${pinned ? 'pin' : 'hidden neighbors'} on reload`, async ({ page, request }) => {
		const { fromId, toId, ebb } = await seed(request);
		const cinder = pinned ? null : await neighbor(request, fromId, 'Cinder');
		const { focus, url, apply } = await focusedLayout(page);
		const settings = focus.getByRole('button', { name: 'Toggle layout settings' });
		const kestrel = focus.locator('.node-shell').filter({ hasText: 'Kestrel' });
		const brine = focus.locator('.node-shell').filter({ hasText: 'Brine' });
		const fixed = pinned ? { entityId: fromId, x: 320, y: 258, pinned: 1 } : { entityId: toId, x: 0, y: 0, pinned: 0 };
		const stored = async () => (await request.get(url)).json();
		if (pinned) {
			expect((await request.post(`${url}/batch`, { data: [fixed, { entityId: toId, x: 50, y: 50 }] })).ok()).toBe(true);
		} else {
			await settings.click();
			await apply();
			for (const entity_id of [toId, cinder]) {
				expect((await request.post('/api/intervals', { data: { entity_id, start_act_id: ebb, end_act_id: ebb } })).ok()).toBe(true);
			}
		}
		expect(await stored()).toContainEqual(expect.objectContaining(fixed));
		await page.reload();
		if (pinned) {
			await expect(kestrel.getByLabel('Pinned')).toBeVisible();
			await focus.getByRole('button', { name: 'Maximize' }).click();
			await settings.click();
		} else {
			await hideAtReturn(page, focus, 2);
			await expect(focus.locator('.node')).toHaveCount(1);
		}
		await focus.getByRole('button', { name: 'Reset view' }).click();
		await expect(kestrel).toHaveCSS('top', '200px');
		expect(await stored()).toContainEqual(expect.objectContaining(fixed));
		await apply();
		if (pinned) {
			await expect(kestrel).toHaveCSS('top', '258px');
			// The first layout must clear both the reset pin and its saved position.
			const y = await brine.evaluate(card => (card as HTMLElement).offsetTop);
			for (const top of [200, 258]) expect(Math.abs(y - top)).toBeGreaterThanOrEqual(42);
			await apply();
		} else await focus.getByLabel('Hide out of scope').uncheck();
		const after = await stored();
		expect(after).toContainEqual(expect.objectContaining(fixed));
		expect.soft(after).not.toContainEqual(expect.objectContaining({ ...fixed, entityId: pinned ? toId : fromId, pinned: 0 }));
		for (const row of after) {
			const card = focus.locator('.node-shell').filter({ has: page.locator(`[data-entity-id="${row.entityId}"]`) });
			await expect.soft(card).toHaveCSS('left', `${row.x}px`);
			await expect.soft(card).toHaveCSS('top', `${row.y}px`);
		}
		await page.reload();
		const a = (await kestrel.boundingBox())!;
		const b = (await brine.boundingBox())!;
		expect(Math.abs(a.y - b.y)).toBeGreaterThanOrEqual(a.height);
	});
}

async function duringLayoutRead(page: Page, focus: Locator, url: string, change: () => Promise<void>) {
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const batches: string[][] = [];
	page.on('request', r => {
		if (r.url().endsWith(`${url}/batch`)) batches.push(r.postDataJSON().map((row: { entityId: string }) => row.entityId).sort());
	});
	await page.route(url, async route => {
		const response = await route.fetch();
		held.resolve();
		await release.promise;
		await route.fulfill({ response });
	}, { times: 1 });
	await focus.getByRole('button', { name: 'Apply layout' }).click();
	try {
		await held.promise;
		await expect(focus.getByText('Laying out…')).toBeVisible();
		await change();
	} finally {
		release.resolve();
	}
	await expect(focus.getByText('Laying out…')).toHaveCount(0);
	return batches;
}

for (const change of ['reveal', 'hide', 'scrub', 'second Apply']) {
	test(`Apply keeps the cards visible at each click during a layout read: ${change}`, async ({ page, request }) => {
		const { fromId, toId, ebb } = await seed(request);
		const id = await neighbor(request, fromId, 'Cinder');
		expect((await request.post('/api/intervals', { data: { entity_id: id, start_act_id: ebb, end_act_id: ebb } })).ok()).toBe(true);
		const { focus, url, apply } = await focusedLayout(page);
		await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
		await apply();
		const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
		for (let i = 0; i < 3; i++) await focus.getByRole('button', { name: 'Open Cinder Character' }).press('Shift+ArrowDown');
		expect((await saved).ok()).toBe(true);
		const cinderRow = async () => (await (await request.get(url)).json()).find((r: { entityId: string }) => r.entityId === id);
		expect(await cinderRow()).toMatchObject({ x: -240, y: 96 });
		await page.reload();
		const { hide, cinder } = await hideAtReturn(page, focus, 1);
		if (change === 'hide') await hide.uncheck();
		const batches = await duringLayoutRead(page, focus, url, async () => {
			if (change === 'scrub') {
				const back = page.getByRole('button', { name: 'Step back', exact: true });
				await back.press('Enter'); // Return boundary
				await back.press('Enter'); // Ebb
			} else await hide.setChecked(change === 'hide');
			await expect(cinder).toHaveCount(change === 'hide' ? 0 : 1);
			if (change === 'second Apply') {
				await focus.getByRole('button', { name: 'Apply layout' }).click();
				await hide.check();
			}
		});
		const pair = [fromId, toId].sort();
		const all = [...pair, id].sort();
		expect.soft(batches).toEqual(change === 'second Apply' ? [pair, all] : [change === 'hide' ? all : pair]);
		expect(await cinderRow()).toMatchObject({ x: -240, y: change === 'hide' || change === 'second Apply' ? 0 : 96 });
	});
}

test('Apply skips former and newly added neighbors when a focal entry changes during a layout read', async ({ page, request }) => {
	const { fromId, toId } = await seed(request);
	await neighbor(request, fromId, 'Cinder');
	await neighbor(request, toId, 'Elk');
	const { focus, url } = await focusedLayout(page);
	await focus.getByRole('button', { name: 'Maximize' }).click();
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	await expect(focus.locator('.node').filter({ hasText: 'Cinder' })).toBeVisible();
	const batches = await duringLayoutRead(page, focus, url, async () => {
		await focus.getByRole('button', { name: 'Open Brine Character' }).press('Shift+F10');
		await page.getByRole('menuitem', { name: 'Add to focal set' }).click();
		await focus.getByRole('button', { name: 'Remove Kestrel from focal set' }).click();
		await expect(focus.locator('.node').filter({ hasText: 'Cinder' })).toHaveCount(0);
		await expect(focus.locator('.node').filter({ hasText: 'Elk' })).toBeVisible();
	});
	expect(batches).toEqual([[fromId, toId].sort()]);
});

test('Apply uses the type order at the click, not a reorder during a layout read', async ({ page, request }) => {
	const { fromId } = await seed(request);
	const { id } = await (await request.post('/api/entities', { data: { type: 'Location', name: 'Harbor' } })).json();
	expect((await request.post('/api/relationships', { data: { fromId, toId: id, type: 'located_at' } })).ok()).toBe(true);
	const { focus, url, apply } = await focusedLayout(page);
	await focus.getByRole('button', { name: 'Maximize' }).click();
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	const items = focus.locator('.type-order-item');
	const harbor = async () => (await (await request.get(url)).json()).find((r: { entityId: string }) => r.entityId === id);
	await duringLayoutRead(page, focus, url, async () => {
		await html5Drag(page, items.filter({ hasText: 'Location' }), items.filter({ hasText: 'Character' }));
		await expect(items.nth(2)).toContainText('Location');
	});
	expect.soft((await harbor()).y).toBeGreaterThan(0);
	await apply();
	expect((await harbor()).y).toBeLessThan(0);
});

for (const action of ['nudge', 'drag', 'pin', 'unpin']) {
	test(`Apply leaves space for a card changed during a layout read: ${action}`, async ({ page, request }) => {
		const { fromId, toId } = await seed(request);
		const other = await neighbor(request, fromId, 'Cinder');
		const { focus, url } = await focusedLayout(page);
		expect((await request.post(`${url}/batch`, { data: [
			{ entityId: fromId, x: 0, y: 0, pinned: action === 'unpin' ? 1 : 0 },
			{ entityId: toId, x: 300, y: 0 }, { entityId: other, x: -300, y: 0 }
		] })).ok()).toBe(true);
		await page.reload();
		await focus.getByRole('button', { name: 'Maximize' }).click();
		await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
		const card = focus.getByRole('button', { name: 'Open Kestrel Character' });
		const saved = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
		const batches = await duringLayoutRead(page, focus, url, async () => {
			if (action === 'nudge') await card.press('ArrowRight');
			else if (action === 'drag') {
				const box = (await card.boundingBox())!;
				await page.mouse.move(box.x + 15, box.y + 15);
				await page.mouse.down();
				await page.mouse.move(box.x + 31, box.y + 15);
				await page.mouse.up();
			} else {
				await card.press('Shift+F10');
				await page.getByRole('menuitem', { name: action === 'pin' ? 'Pin to canvas' : 'Unpin from canvas' }).click();
			}
		});
		expect((await saved).ok()).toBe(true);
		expect.soft(batches).toEqual([[toId, other].sort()]);
		const positions = await (await request.get(url)).json();
		const moved = positions.find((row: { entityId: string }) => row.entityId === fromId);
		expect(moved).toMatchObject({ y: 0, pinned: action === 'pin' ? 1 : 0 });
		if (action === 'drag') expect(moved.x).toBeGreaterThan(0);
		else expect(moved.x).toBe(action === 'nudge' ? 8 : 0);
		for (const row of positions) if (row.entityId !== fromId) expect(Math.abs(row.y)).toBeGreaterThanOrEqual(42);
	});
}

test('Apply refuses to write when it cannot read the saved positions', async ({ page, request }) => {
	await seed(request);
	const { focus, url, apply } = await focusedLayout(page);
	await focus.getByRole('button', { name: 'Toggle layout settings' }).click();
	await page.route(url, route => route.abort(), { times: 1 });
	const writes: string[] = [];
	page.on('request', req => { if (req.url().endsWith(`${url}/batch`)) writes.push(req.method()); });
	await focus.getByRole('button', { name: 'Apply layout' }).click();
	await expect(focus.getByRole('alert')).toContainText('Could not save graph positions');
	expect(writes).toEqual([]);
	expect(await (await request.get(url)).json()).toEqual([]);
	await apply();
	await expect(focus.getByRole('alert')).toHaveCount(0);
});

async function connect(graph: Locator) {
	const source = graph.locator('.node-shell').filter({ hasText: 'Kestrel' });
	await source.getByRole('button', { name: 'Open Kestrel Character' }).focus();
	await source.getByRole('button', { name: 'Connect node' }).press('Space');
	await graph.getByRole('button', { name: 'Open Brine Character' }).press('Enter');
	return graph.getByRole('dialog', { name: 'Define relationship' });
}

for (const mode of ['create', 'edit']) {
	test(`${mode} explains reversed dates, duplicates and offline saves without losing the draft`, async ({ page, request }) => {
		const { fromId, toId, id, ebb, home } = await seed(request);
		expect((await request.post('/api/relationships', { data: { fromId, toId, type: 'rivals' } })).ok()).toBe(true);
		const editing = mode === 'edit';
		const form = editing ? await openEdit(page) : await connect(await openGraph(page));
		const url = editing ? `/api/relationships/${id}` : '/api/relationships';
		const label = form.getByRole('textbox');
		const type = form.getByRole('combobox').first();
		const start = editing ? form.getByLabel('Starts') : form.getByRole('combobox').nth(1);
		const end = editing ? form.getByLabel('Ends') : form.getByRole('combobox').nth(2);
		const button = form.getByRole('button', { name: 'Save' });
		const alert = form.getByRole('alert');
		await label.fill('Glass promise');
		await type.selectOption('allied_with');
		await start.selectOption(home);
		await end.selectOption(ebb);
		const refusal = page.waitForResponse(url);
		await button.click();
		const response = await refusal;
		expect(response.status()).toBe(400);
		await expect.soft(alert).toHaveText((await response.json()).message);
		await start.selectOption('');
		await end.selectOption('');
		await type.selectOption('rivals');
		await button.click();
		await expect.soft(alert).toHaveText('A relationship with these temporal bounds already exists');
		await type.selectOption('allied_with');
		await page.route(url, route => route.abort(), { times: 1 });
		await button.click();
		await expect.soft(alert).toHaveText("Couldn't reach the server. Your entries are still here; try Save again.");
		await expect(label).toHaveValue('Glass promise');
		await save(form);
		expect(await (await request.get('/api/relationships')).json()).toContainEqual(expect.objectContaining({
			...(editing ? { id } : {}), label: 'Glass promise', startActId: null, startSceneId: null,
			endActId: null, endSceneId: null
		}));
	});
}

for (const [width, height] of [[1440, 940], [390, 844]]) {
	test(`a bottom-right connection keeps Save reachable at ${width}x${height}`, async ({ page, request }) => {
		await seed(request);
		await page.setViewportSize({ width, height });
		const graph = await openGraph(page);
		if (width === 1440) await graph.getByRole('button', { name: 'Maximize' }).click();
		const canvas = graph.getByRole('application');
		const target = graph.getByRole('button', { name: 'Open Brine Character' });
		const { x, y, width: w, height: h } = (await canvas.boundingBox())!;
		// The first move seeds and refits the canvas. Place the target after that fit.
		await target.press('ArrowRight');
		await target.hover();
		await page.mouse.down();
		await page.mouse.move(x + w - 60, y + h - 45, { steps: 8 });
		await page.mouse.up();
		const source = graph.locator('.node-shell').filter({ hasText: 'Kestrel' });
		await source.getByRole('button', { name: 'Open Kestrel Character' }).focus();
		await source.getByRole('button', { name: 'Connect node' }).hover();
		await page.mouse.down();
		await page.mouse.move(x + w - 60, y + h - 45, { steps: 8 });
		await page.mouse.up();
		const form = graph.getByRole('dialog', { name: 'Define relationship' });
		await expect(form).toBeVisible();
		const button = form.getByRole('button', { name: 'Save' });
		async function reachable() {
			await expect(form).toBeInViewport({ ratio: 0.99 });
			await expect.poll(() => button.evaluate(el => {
				const r = el.getBoundingClientRect();
				return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
			})).toBe(true);
		}
		await reachable();
		await form.getByText('Advanced').click();
		await reachable();
		await form.getByRole('combobox').nth(1).selectOption({ label: 'Return' });
		await button.click();
		await expect(form.getByRole('alert')).toContainText('Set both');
		await reachable();
		if (width === 1440) {
			await graph.getByRole('button', { name: 'Restore' }).click();
			const edge = graph.locator('.resize-b');
			await edge.hover();
			await page.mouse.down();
			await page.mouse.move(600, 1, { steps: 8 });
			await page.mouse.up();
			await expect.poll(() => form.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
			await button.scrollIntoViewIfNeeded();
			await reachable();
		}
	});
}
