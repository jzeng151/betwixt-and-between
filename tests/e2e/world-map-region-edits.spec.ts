import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import postgres from 'postgres';
import { E2E_USER_HEADERS, PGLITE_URL } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

async function clearAll(request: APIRequestContext) {
	const ents: Array<{ id: string }> = await (await request.get('/api/entities')).json();
	for (const e of ents) await request.delete(`/api/entities/${e.id}`);
	const maps: Array<{ id: string }> = await (await request.get('/api/maps')).json();
	for (const m of maps) await request.delete(`/api/maps/${m.id}`);
}

async function seedMap(request: APIRequestContext, name: string): Promise<string> {
	const map = await (await request.post('/api/maps', { data: { name } })).json();
	await request.patch(`/api/maps/${map.id}`, {
		data: { baseImageUrl: 'about:blank', width: 640, height: 480 }
	});
	return map.id;
}

async function openMap(page: Page) {
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	await page.goto('/app');
	await page.click('button[title="World Map"]');
	const win = page.locator('.window[aria-label="World Map"]');
	await expect(win.getByRole('button', { name: 'Draw region', exact: true })).toBeEnabled();
	return win;
}

async function openRegion(page: Page, request: APIRequestContext, action = 'Edit region', ranges: 'single' | 'split' | 'coincident' = 'single') {
	await clearAll(request);
	const mapId = await seedMap(request, 'Estuary');
	async function add(url: string, data: object) {
		const res = await request.post(url, { data });
		expect(res.ok()).toBe(true);
		return (await res.json()).id as string;
	}
	const entityId = await add('/api/entities', { type: 'Location', name: 'Port' });
	const acts = [];
	for (let i = 0; i < 4; i++) {
		acts.push(await add('/api/entities', { type: 'Act', name: `Act ${i}`, position: i }));
	}
	const scene = await add('/api/entities', { type: 'Scene', name: 'Landing', parentId: acts[0], position: 0 });
	await add('/api/entities', { type: 'Scene', name: 'Sailing', parentId: acts[0], position: 1 });
	const end = ranges === 'split' ? await add('/api/entities', { type: 'Scene', name: 'Return', parentId: acts[0], position: 2 }) : scene;
	const range = await add('/api/intervals', {
		entityId, startActId: acts[0], endActId: acts[0], startSceneId: scene, endSceneId: end
	});
	const whole = await add('/api/intervals', { entityId, startActId: acts[1], endActId: acts[1] });
	// Scene moves can leave an attached range on the exact dates of a fixed one.
	if (ranges === 'coincident') {
		const sql = postgres(PGLITE_URL, { max: 1, prepare: false });
		try {
			await sql`update intervals as fixed set start_act_id = attached.start_act_id,
				end_act_id = attached.end_act_id, start_position = attached.start_position,
				end_position = attached.end_position from intervals as attached
				where fixed.id = ${whole} and attached.id = ${range}`;
		} finally { await sql.end(); }
	}
	const cross = ranges === 'coincident' ? null : await add('/api/intervals', { entityId, startActId: acts[2], endActId: acts[3] });
	const region = await add(`/api/maps/${mapId}/regions`, {
		locationId: entityId, polygon: [[20, 20], [20, 620], [460, 620], [460, 20]]
	});
	const ids = async () => {
		const rows: { id: string }[] = await (await request.get(`/api/intervals?entity_id=${entityId}`)).json();
		return rows.map((row) => row.id);
	};
	const win = await openMap(page);
	await win.locator('.pixi-stage canvas').click({ button: 'right' });
	await page.getByRole('menuitem', { name: new RegExp(action) }).click();
	const check = win.locator('.scene-check', { hasText: 'Landing' }).getByRole('checkbox');
	if (action === 'Edit region') await expect(check).toBeChecked();
	return { win, check, ids, range, whole, cross, scene, end, url: `/api/maps/${mapId}/regions/${region}` };
}

for (const edit of ['color only', 'uncheck scene']) {
	test(`coinciding fixed and scene ranges: ${edit}`, async ({ page, request }) => {
		const { win, check, range, whole, scene, url } = await openRegion(page, request, 'Edit region', 'coincident');
		const rows = async () => (await request.get('/api/intervals')).json();
		const before = await rows();
		expect(before).toHaveLength(2);
		const attached = before.find((iv: { id: string }) => iv.id === range);
		const fixed = before.find((iv: { id: string }) => iv.id === whole);
		expect(attached).toMatchObject({ startSceneId: scene, endSceneId: scene });
		expect(fixed).toMatchObject({
			entityId: attached.entityId, startSceneId: null, endSceneId: null,
			startPosition: attached.startPosition, endPosition: attached.endPosition
		});
		const writes: string[] = [];
		page.on('request', (req) => {
			const path = new URL(req.url()).pathname;
			if ((path.startsWith('/api/intervals') || path === url) && req.method() !== 'GET') writes.push(`${req.method()} ${path}`);
		});
		if (edit === 'color only') await win.getByRole('dialog').getByLabel('Color #3b82f6').click();
		else await check.uncheck();
		await win.getByRole('button', { name: 'Save Region' }).click();
		if (edit === 'color only') await expect(win.getByText(/Region colors come from factions/)).toBeVisible();
		await expect(check).toBeHidden();
		expect(writes).toEqual(edit === 'color only' ? [] : [`DELETE /api/intervals/${range}`]);
		const after = await rows();
		expect(after).toHaveLength(edit === 'color only' ? 2 : 1);
		expect(after).toContainEqual(fixed);
		if (edit === 'color only') expect(after).toContainEqual(attached);
	});
}

test('changing only region color keeps every range intact', async ({ page, request }) => {
	const { win, ids, range, whole, cross } = await openRegion(page, request);
	await win.getByRole('dialog', { name: 'Edit Region' }).getByLabel('Color #3b82f6').click();
	await win.getByRole('button', { name: 'Save Region' }).click();
	await expect(win.getByRole('button', { name: 'Save Region' })).toBeHidden();
	expect(await ids()).toEqual([range, whole, cross]);
});

test('clearing all scenes removes only the editable range', async ({ page, request }) => {
	const { win, check, ids, whole, cross } = await openRegion(page, request);
	await check.uncheck();
	await win.getByRole('button', { name: 'Save Region' }).click();
	await expect(check).toBeHidden();
	expect(await ids()).toEqual([whole, cross]);
});

test('failed region edit keeps the draft and leaves the timeline alone', async ({ page, request }) => {
	const { win, check, ids, range, whole, cross, url } = await openRegion(page, request);
	const dialog = win.getByRole('dialog', { name: 'Edit Region' });
	await dialog.getByRole('button', { name: 'New location' }).click();
	await dialog.getByLabel('Name of new location').fill('Bay');
	await dialog.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(dialog.getByRole('combobox').locator('option:checked')).toHaveText('Bay');
	const bay = await dialog.getByRole('combobox').inputValue();
	await page.route(`**${url}*`, (route) => route.fulfill({ status: 500 }), { times: 1 });
	const second = win.locator('.scene-check', { hasText: 'Sailing' }).getByRole('checkbox');
	await second.check();
	await win.getByRole('button', { name: 'Save Region' }).click();
	await expect(win.getByRole('dialog').getByRole('alert')).toContainText(/try again/i);
	await expect(second).toBeChecked();
	expect(await ids()).toEqual([range, whole, cross]);
	await win.getByRole('button', { name: 'Save Region' }).click();
	await expect(check).toBeHidden();
	expect(await ids()).toEqual([range, whole, cross]);
	const stored = await (await request.get(url.split('/regions/')[0])).json();
	expect(stored.regions).toMatchObject([{ locationId: bay }]);
	expect(await (await request.get(`/api/intervals?entity_id=${bay}`)).json()).toMatchObject([{ entityId: bay }]);
});

test('retrying a split preserves both ends and the untouched ranges', async ({ page, request }) => {
	const { win, ids, range, whole, cross, scene, end } = await openRegion(page, request, 'Edit region', 'split');
	const middle = win.locator('.scene-check', { hasText: 'Sailing' }).getByRole('checkbox');
	await expect(middle).toBeChecked();
	await middle.uncheck();
	await page.route('**/api/intervals/*/split', (route) => route.fulfill({ status: 500 }), { times: 1 });
	const save = win.getByRole('button', { name: 'Save Region' });
	await save.click();
	await expect(win.getByRole('dialog').getByRole('alert')).toContainText(/scenes/i);
	await expect(middle).not.toBeChecked();
	await expect(win.locator('.scene-check', { hasText: 'Return' }).getByRole('checkbox')).toBeChecked();
	await save.click();
	await expect(save).toBeHidden();
	const saved = await ids();
	expect(saved).toHaveLength(4);
	expect(saved).toEqual([range, expect.any(String), whole, cross]);
	const rows = await (await request.get('/api/intervals')).json();
	expect(rows.slice(0, 2)).toMatchObject([
		{ startSceneId: scene, endSceneId: scene }, { startSceneId: end, endSceneId: end }
	]);
});

test('rejected and successful region deletes both preserve location ranges', async ({ page, request }) => {
	await page.route('**/api/maps/*/regions/*', (route) => route.fulfill({ status: 500 }), { times: 1 });
	const { win, ids, range, whole, cross, url } = await openRegion(page, request, 'Delete region');
	await expect(win.getByRole('alert')).toContainText(/delete region/i);
	expect(await ids()).toEqual([range, whole, cross]);
	await win.locator('.pixi-stage canvas').click({ button: 'right' });
	const deleted = page.waitForResponse((r) => r.url().includes(url) && r.request().method() === 'DELETE');
	await page.getByRole('menuitem', { name: /Delete region/ }).click();
	expect((await deleted).ok()).toBe(true);
	await expect(win.getByText(/couldn't delete region/i)).toBeHidden();
	expect(await ids()).toEqual([range, whole, cross]);
});

test('retry saves the original polygon and color after a rejected create', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Shoals');
	const win = await openMap(page);
	const box = (await win.locator('.pixi-stage canvas').boundingBox())!;
	await win.getByRole('button', { name: 'Draw region', exact: true }).click();
	for (const [x, y] of [[0.3, 0.35], [0.65, 0.35], [0.5, 0.7]]) {
		await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
	}
	await page.keyboard.press('Enter');
	const dialog = win.getByRole('dialog', { name: 'New Region' });
	const blue = dialog.getByLabel('Color #3b82f6');
	await blue.click();
	const url = `/api/maps/${id}/regions`;
	await page.route(`**${url}`, (route) => route.fulfill({ status: 500, json: { message: 'Unavailable' } }), { times: 1 });
	const first = page.waitForRequest(`**${url}`);
	await dialog.getByRole('button', { name: 'Save Region' }).click();
	const draft = (await first).postDataJSON();
	expect(draft.polygon).toHaveLength(3);
	await expect(dialog.getByRole('alert')).toContainText(/try again/i);
	await expect(blue).toHaveClass(/active/);
	const retry = page.waitForRequest(`**${url}`);
	await dialog.getByRole('button', { name: 'Save Region' }).click();
	expect((await retry).postDataJSON()).toEqual(draft);
	await expect(dialog).toBeHidden();
	const map = await (await request.get(`/api/maps/${id}`)).json();
	expect(map.regions.map((r: { polygon: number[][] }) => r.polygon)).toEqual([draft.polygon]);
});

test('retrying a failed map link reuses the new location', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Island');
	const win = await openMap(page);
	await win.getByRole('button', { name: 'New location', exact: true }).click();
	const input = win.getByLabel('Name of new location');
	await input.fill('Atoll');
	await page.route(`**/api/maps/${id}`, (route) => route.fulfill({ status: 500, json: { message: 'Unavailable' } }), { times: 1 });
	await input.press('Enter');
	await expect(win.getByRole('alert')).toBeVisible();
	await input.press('Enter');
	await expect(input).toBeHidden();
	const rows = await (await request.get('/api/entities')).json();
	expect(rows).toHaveLength(1);
	expect((await (await request.get(`/api/maps/${id}`)).json()).locationId).toBe(rows[0].id);
});

test('retry removes a scene even if both delete and recovery were offline', async ({ page, request }) => {
	const { win, check, ids, range, whole, cross } = await openRegion(page, request);
	await check.uncheck();
	await page.route(`**/api/intervals/${range}`, async (route) => {
		await page.route('**/api/intervals', (recovery) => recovery.abort(), { times: 1 });
		await route.abort();
	}, { times: 1 });
	const save = win.getByRole('button', { name: 'Save Region' });
	await save.click();
	await expect(win.getByRole('dialog').getByRole('alert')).toContainText(/scenes/i);
	await expect(check).not.toBeChecked();
	expect(await ids()).toEqual([range, whole, cross]);
	await save.click();
	await expect(save).toBeHidden();
	expect(await ids()).toEqual([whole, cross]);
});

test('failed undo and redo show a retryable error on the map', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Island');
	const url = `/api/maps/${id}/events`;
	const saved = await request.post(url, { data: {
		tPosition: 0, kind: 'paint_cells', payloadJsonb: { cells: [{ x: 0, y: 0, biome: 'water_grass' }] }
	} });
	expect(saved.ok()).toBe(true);
	const win = await openMap(page);
	for (const action of ['Undo', 'Redo']) {
		const button = win.locator('.history-button', { hasText: action });
		const target = action === 'Undo' ? `${url}/undo` : url;
		await page.route(`**${target}`, (route) => route.fulfill({ status: 500 }), { times: 1 });
		await button.click();
		await expect(win.getByRole('alert')).toContainText(new RegExp(`${action}.*try again`, 'i'));
		await expect(button).toBeEnabled();
		await button.click();
		await expect(win.getByRole('alert')).toBeHidden();
		await expect(button).toBeDisabled();
	}
});

async function openDatedMap(page: Page, request: APIRequestContext) {
	await clearAll(request);
	const id = await seedMap(request, 'Estuary');
	for (const [position, name] of ['First', 'Second'].entries()) {
		const act = await request.post('/api/entities', { data: { type: 'Act', name, position } });
		expect(act.ok()).toBe(true);
	}
	const saved = await request.post(`/api/maps/${id}/events`, { data: {
		tPosition: 1.25, kind: 'paint_cells', payloadJsonb: { cells: [{ x: 0, y: 0, biome: 'water_grass' }] }
	} });
	expect(saved.ok()).toBe(true);
	const win = await openMap(page);
	await expect(win.locator('.history-button', { hasText: 'Undo' })).toBeEnabled();
	return { id, win };
}

async function insertAct(page: Page) {
	await page.click('button[title="Timeline"]');
	const timeline = page.locator('.window[aria-label="Timeline"]');
	const second = timeline.locator('.act-col-header').nth(1);
	await second.hover();
	await second.locator('.insert-btn').click();
	await second.locator('.insert-input').fill('Middle');
	await second.locator('.insert-input').press('Enter');
	await expect(timeline.locator('.act-col-header')).toHaveCount(3);
	return timeline;
}

test('open map reloads events and snapshots after act insert, reorder and delete', async ({ page, request }) => {
	const { id } = await openDatedMap(page, request);
	const loaded: string[] = [];
	page.on('response', (res) => {
		const path = new URL(res.url()).pathname;
		if (res.ok() && res.request().method() === 'GET' && path.startsWith(`/api/maps/${id}/`)) {
			loaded.push(path.split('/').pop()!);
		}
	});
	async function expectReload() {
		await expect.poll(() => loaded).toEqual(expect.arrayContaining(['anchors', 'events']));
		loaded.length = 0;
	}
	const timeline = await insertAct(page);
	await expectReload();
	const headers = timeline.locator('.act-col-header');
	await headers.last().locator('.act-grip').press('ArrowLeft');
	await expect(headers.nth(1)).toContainText('Second');
	await expectReload();
	await timeline.locator('button.act-delete-btn[aria-label="Delete Middle"]').click({ force: true });
	await timeline.locator('.delete-confirm button.btn-danger').click();
	await expect(headers).toHaveCount(2);
	await expectReload();
});

test('an act change retires an undone stroke rather than reposting its old date', async ({ page, request }) => {
	const { win, id } = await openDatedMap(page, request);
	await win.locator('.history-button', { hasText: 'Undo' }).click();
	const redo = win.locator('.history-button', { hasText: 'Redo' });
	await expect(redo).toBeEnabled();
	await insertAct(page);
	await expect(redo).toBeDisabled();
	await expect(win.getByRole('alert')).toContainText(/redo.*act/i);
	expect((await (await request.get(`/api/maps/${id}/events`)).json()).rows).toEqual([]);
});

async function location(request: APIRequestContext, name: string): Promise<string> {
	const res = await request.post('/api/entities', { data: { type: 'Location', name } });
	expect(res.ok()).toBe(true);
	return (await res.json()).id;
}

test('refused linked location restores the saved choice and explains the conflict', async ({ page, request }) => {
	await clearAll(request);
	const port = await location(request, 'Port');
	const coast = await location(request, 'Coast');
	const first = await seedMap(request, 'Harbour');
	const other = await seedMap(request, 'Shore');
	for (const [id, locationId] of [[first, port], [other, coast]]) {
		expect((await request.patch(`/api/maps/${id}`, { data: { locationId } })).ok()).toBe(true);
	}
	const win = await openMap(page);
	await win.getByLabel('Active map').selectOption(first);
	const picker = win.getByLabel('Linked location', { exact: true });
	await expect(picker).toHaveValue(port);
	const refused = page.waitForResponse((r) => r.url().endsWith(`/api/maps/${first}`) && r.request().method() === 'PATCH');
	await picker.selectOption(coast);
	expect((await refused).status()).toBe(409);
	await expect.soft(picker).toHaveValue(port);
	await expect(win.getByRole('alert')).toContainText(/default.*already|already.*default/i);
	await picker.selectOption('');
	await expect(picker).toHaveValue('');
	await expect(win.getByRole('alert')).toBeHidden();
});

for (const action of ['relink', 'delete']) {
	test(`refreshes parent locations after a successful map ${action}`, async ({ page, request }) => {
		await clearAll(request);
		const port = await location(request, 'Port');
		const id = await seedMap(request, 'Harbour');
		const win = await openMap(page);
		const method = action === 'relink' ? 'PATCH' : 'DELETE';
		let saved = false;
		let refreshed = false;
		page.on('response', (res) => {
			if (res.ok() && res.url().endsWith(`/api/maps/${id}`) && res.request().method() === method) saved = true;
		});
		page.on('request', (req) => {
			if (saved && req.method() === 'GET' && req.url().endsWith('/api/relationships')) refreshed = true;
		});
		if (action === 'relink') {
			await win.getByLabel('Linked location', { exact: true }).selectOption(port);
		} else {
			await win.getByTitle('Delete map').click();
			await page.getByRole('dialog', { name: 'Delete Harbour?' }).getByRole('button', { name: 'Delete Map' }).click();
		}
		await expect.poll(() => saved).toBe(true);
		await expect.poll(() => refreshed).toBe(true);
	});
}

test('cancel after an interrupted split keeps both untouched scenes', async ({ page, request }) => {
	const { win, range, scene, end } = await openRegion(page, request, 'Edit region', 'split');
	await win.locator('.scene-check', { hasText: 'Sailing' }).getByRole('checkbox').uncheck();
	await page.route('**/api/intervals**', (route) => route.request().method() === 'POST'
		? route.fulfill({ status: 500 }) : route.continue());
	await win.getByRole('button', { name: 'Save Region' }).click();
	const dialog = win.getByRole('dialog');
	await expect(dialog.getByRole('alert')).toContainText(/scenes/i);
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(dialog).toBeHidden();
	const rows = await (await request.get('/api/intervals')).json();
	expect(rows).toContainEqual(expect.objectContaining({ id: range, startSceneId: scene, endSceneId: end }));
});

test('cancel after a refused trim following a successful split keeps both untouched scenes', async ({ page, request }) => {
	const { win, range, scene, end } = await openRegion(page, request, 'Edit region', 'split');
	await win.locator('.scene-check', { hasText: 'Sailing' }).getByRole('checkbox').uncheck();
	await page.route(`**/api/intervals/${range}`, (route) => route.request().method() === 'PATCH'
		? route.fulfill({ status: 500 }) : route.continue());
	await win.getByRole('button', { name: 'Save Region' }).click();
	const dialog = win.getByRole('dialog');
	await expect(dialog.getByRole('alert')).toContainText(/scenes/i);
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(dialog).toBeHidden();
	const rows = await (await request.get('/api/intervals')).json();
	expect(rows.slice(0, 2)).toMatchObject([
		{ id: range, startSceneId: scene }, { startSceneId: end, endSceneId: end }
	]);
});

test('retry after a lost region reply saves only one polygon', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Shoals');
	const win = await openMap(page);
	const box = (await win.locator('.pixi-stage canvas').boundingBox())!;
	await win.getByRole('button', { name: 'Draw region', exact: true }).click();
	for (const [x, y] of [[0.3, 0.35], [0.65, 0.35], [0.5, 0.7]]) {
		await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
	}
	await page.keyboard.press('Enter');
	const dialog = win.getByRole('dialog', { name: 'New Region' });
	const blue = dialog.getByLabel('Color #3b82f6');
	await blue.click();
	const url = `/api/maps/${id}/regions`;
	await page.route(`**${url}`, async (route) => {
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	}, { times: 1 });
	const first = page.waitForRequest(`**${url}`);
	await dialog.getByRole('button', { name: 'Save Region' }).click();
	const draft = (await first).postDataJSON();
	expect(draft.polygon).toHaveLength(3);
	await expect(dialog.getByRole('alert')).toContainText(/try again/i);
	await expect(blue).toHaveClass(/active/);
	const retry = page.waitForRequest(`**${url}`);
	await dialog.getByRole('button', { name: 'Save Region' }).click();
	expect((await retry).postDataJSON()).toEqual(draft);
	await expect(dialog).toBeHidden();
	const map = await (await request.get(`/api/maps/${id}`)).json();
	expect(map.regions.map((r: { polygon: number[][] }) => r.polygon)).toEqual([draft.polygon]);
});

test('recheck after a lost undo reply leaves the previous gesture alone without a second undo', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Strait');
	const url = `/api/maps/${id}/events`;
	const ids = [];
	for (const x of [0, 1]) {
		const saved = await request.post(url, { data: {
			tPosition: 1 - x, kind: 'paint_cells', commandId: crypto.randomUUID(),
			payloadJsonb: { cells: [{ x, y: 0, biome: 'water_grass' }] }
		} });
		expect(saved.ok()).toBe(true);
		ids.push((await saved.json()).id);
	}
	const win = await openMap(page);
	const button = win.locator('.history-button', { hasText: 'Undo' });
	await page.route(`**${url}/undo`, async (route) => {
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	}, { times: 1 });
	const refresh = page.waitForResponse(`**${url}`);
	await button.click();
	expect((await refresh).ok()).toBe(true);
	await expect(win.locator('.history-button', { hasText: 'Redo' })).toBeEnabled();
	await expect(win.getByRole('alert')).toBeHidden();
	const { rows } = await (await request.get(url)).json();
	expect(rows.map((row: { id: string }) => row.id)).toEqual([ids[0]]);
	await expect(button).toBeEnabled();
});

test('retry after a lost location reply creates only one Port', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Island');
	const win = await openMap(page);
	await win.getByRole('button', { name: 'New location', exact: true }).click();
	const input = win.getByLabel('Name of new location');
	await input.fill('Port');
	await page.route('**/api/entities', async (route) => {
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	}, { times: 1 });
	await input.press('Enter');
	await expect(win.getByRole('alert')).toContainText(/press Enter to use/i);
	await input.focus();
	await input.blur();
	await expect(input).toBeVisible();
	await input.press('Enter');
	await expect(input).toBeHidden();
	const rows = await (await request.get('/api/entities')).json();
	expect(rows).toHaveLength(1);
	expect((await (await request.get(`/api/maps/${id}`)).json()).locationId).toBe(rows[0].id);
});

test('region location retry never creates a second place or picks a namesake', async ({ page, request }) => {
	const { win } = await openRegion(page, request);
	const dialog = win.getByRole('dialog');
	await dialog.getByRole('button', { name: 'New location', exact: true }).click();
	const input = dialog.getByLabel('Name of new location');
	await input.fill('Port');
	let committed = '';
	await page.route('**/api/entities', async (route) => {
		const saved = await route.fetch();
		expect(saved.ok()).toBe(true);
		committed = (await saved.json()).id;
		await route.abort();
	}, { times: 1 });
	await input.press('Enter');
	await expect(dialog.getByRole('alert')).toContainText(/press Enter to use/i);
	await input.press('Enter');
	await expect(dialog.getByRole('combobox')).toHaveValue(committed);
	const rows = await (await request.get('/api/entities')).json();
	expect(rows.filter((r: { name: string }) => r.name === 'Port')).toHaveLength(2);
});

test('recheck scenes after a split refresh fails, even across Cancel', async ({ page, request }) => {
	const { win, ids, whole, cross } = await openRegion(page, request, 'Edit region', 'split');
	await win.locator('.scene-check', { hasText: 'Sailing' }).getByRole('checkbox').uncheck();
	await page.route('**/api/intervals/*/split', async route => {
		await page.route('**/api/intervals', refresh => refresh.fulfill({ status: 503 }));
		await route.continue();
	});
	const split = page.waitForResponse('**/api/intervals/*/split');
	const save = win.getByRole('button', { name: 'Save Region' });
	await save.click();
	expect((await split).ok()).toBe(true);
	const again = win.getByRole('button', { name: 'Check again' });
	await expect.soft(again).toBeVisible();
	await win.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
	await win.locator('.pixi-stage canvas').click({ button: 'right' });
	await page.getByRole('menuitem', { name: /Edit region/ }).click();
	await expect.soft(save).toBeHidden();
	await page.unroute('**/api/intervals');
	if (await again.isVisible()) await again.click();
	for (const name of ['Landing', 'Sailing', 'Return']) {
		const box = win.locator('.scene-check', { hasText: name }).getByRole('checkbox');
		await expect(box).toBeChecked();
		await box.uncheck();
	}
	await save.click();
	await expect(save).toBeHidden();
	expect(await ids()).toEqual([whole, cross]);
});

for (const action of ['switch', 'cancel']) {
	test(`recheck location: ${action} retires a confirmed place without linking it`, async ({ page, request }) => {
		await clearAll(request);
		const other = await seedMap(request, 'Hill');
		const first = await seedMap(request, 'Island');
		const win = await openMap(page);
		await win.getByLabel('Active map', { exact: true }).selectOption(first);
		await win.getByRole('button', { name: 'New location', exact: true }).click();
		const input = win.getByLabel('Name of new location');
		await input.fill('Port');
		await page.route('**/api/entities', async route => {
			expect((await route.fetch()).ok()).toBe(true);
			await route.abort();
		}, { times: 1 });
		await input.press('Enter');
		await expect(win.getByRole('alert')).toContainText(/press Enter to use/i);
		if (action === 'switch') {
			await win.getByLabel('Active map', { exact: true }).selectOption(other);
			if (await input.isVisible()) await input.press('Enter');
		} else await input.press('Escape');
		await expect(input).toBeHidden();
		expect((await (await request.get('/api/entities')).json()).map((e: { name: string }) => e.name)).toEqual(['Port']);
		for (const map of [first, other]) expect((await (await request.get(`/api/maps/${map}`)).json()).locationId).toBeNull();
		if (action === 'switch') await expect(win.getByText(/Port.*saved/i)).toBeVisible();
		await page.getByTitle('Settings', { exact: true }).click();
		const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
		await settings.getByRole('button', { name: 'Account', exact: true }).click();
		await expect(settings.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
		await expect(settings.getByRole('button', { name: 'Acknowledge failed changes' })).toHaveCount(0);
	});
}

test('recheck duplicate labels describe the actual copy before and after', async ({ page, request }) => {
	await clearAll(request);
	const id = await seedMap(request, 'Island');
	const win = await openMap(page);
	const duplicate = win.getByRole('button', { name: /^Duplicate map/ });
	const description = /layout.*regions.*image.*grid settings.*not.*painted terrain.*ownership changes.*history/i;
	await expect.soft(duplicate).toHaveAccessibleName(description);
	await expect.soft(duplicate).toHaveAttribute('title', description);
	await duplicate.click();
	await expect(win.getByLabel('Active map', { exact: true })).not.toHaveValue(id);
	await expect(win.getByRole('status').filter({ hasText: description })).toBeVisible();
});

test('recheck history after a conflicting undo and block it while the check fails', async ({ page, request }) => {
	const { id, win } = await openDatedMap(page, request);
	const url = `/api/maps/${id}/events`;
	const newer = await request.post(url, { data: {
		tPosition: 2, kind: 'paint_cells', commandId: crypto.randomUUID(),
		payloadJsonb: { cells: [{ x: 1, y: 0, biome: 'water_grass' }] }
	} });
	expect(newer.ok()).toBe(true);
	const button = win.locator('.history-button', { hasText: 'Undo' });
	await page.route(`**${url}`, route => route.fulfill({ status: 503 }));
	const conflict = page.waitForResponse(`**${url}/undo`);
	await button.click();
	expect((await conflict).status()).toBe(409);
	const again = win.getByRole('button', { name: 'Check again' });
	await expect(again).toBeVisible();
	await expect(button).toBeDisabled();
	await page.unroute(`**${url}`);
	await again.click();
	await expect(button).toBeEnabled();
	const retry = page.waitForResponse(`**${url}/undo`);
	await button.click();
	expect((await retry).ok()).toBe(true);
	expect((await (await request.get(url)).json()).rows).toMatchObject([{ tPosition: 1.25 }]);
});
