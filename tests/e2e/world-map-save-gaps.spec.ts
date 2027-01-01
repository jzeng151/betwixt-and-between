import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS, E2E_USER_ID } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 2080, height: 1340 } });

async function openMap(page: Page, request: APIRequestContext, setup: 'pair' | 'wide' | 'wide pair' | 'hero' | 'port' | 'region' | 'linked' | 'one' = 'one', neighbour?: 'Lake' | 'Village') {
	await clearAll(request);
	async function post(url: string, data: object) {
		const response = await request.post(url, { data });
		expect(response.ok(), await response.text()).toBe(true);
		return response.json();
	}
	const locationId = setup === 'hero' || setup === 'port' || setup === 'linked' ? (await post('/api/entities', { type: 'Location', name: 'Port' })).id : undefined;
	if (setup === 'hero') await post('/api/entities', { type: 'Character', name: 'Scout' });
	async function seed(name: string) {
		const { id } = await post('/api/maps', { name });
		expect((await request.patch(`/api/maps/${id}`, { data: {
			baseImageUrl: 'about:blank', width: 640, height: 480, locationId: name === 'Bay' ? undefined : locationId,
			...(setup.startsWith('wide') ? { gridCellsX: 128, gridCellsY: 96 } : {})
		} })).ok()).toBe(true);
		return id as string;
	}
	if (setup === 'wide pair') await seed('Bay');
	const id = await seed('Atlas');
	if (setup === 'pair' || setup === 'port') await seed('Bay');
	if (setup === 'port') await page.addInitScript(({ userId, locationId }) => {
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId,
				x: 80, y: 10, width: 600, height: 730, minimized: false, maximized: false, zIndex: 101 }
		] }));
	}, { userId: E2E_USER_ID, locationId });
	if (setup === 'linked') {
		const village = await post('/api/entities', { type: 'Location', name: 'Village' });
		const lake = await post('/api/entities', { type: 'Location', name: 'Lake' });
		const act = await post('/api/entities', { type: 'Act', name: 'Act', position: 0 });
		const scene = await post('/api/entities', { type: 'Scene', name: 'Arrival', parentId: act.id, position: 0 });
		const middle = await post('/api/entities', { type: 'Scene', name: 'Middle', parentId: act.id, position: 1 });
		await post('/api/entities', { type: 'Scene', name: 'Departure', parentId: act.id, position: 2 });
		await post('/api/intervals', { entityId: village.id, startActId: act.id, endActId: act.id, startSceneId: scene.id, endSceneId: neighbour === 'Lake' ? middle.id : scene.id });
		if (neighbour) {
			if (neighbour === 'Lake') await post('/api/intervals', { entityId: lake.id, startActId: act.id, endActId: act.id, startSceneId: scene.id, endSceneId: middle.id });
			await post(`/api/maps/${id}/regions`, { locationId: neighbour === 'Lake' ? lake.id : village.id, polygon: [[80,490],[80,635],[400,635],[400,490]] });
		}
		await post(`/api/maps/${id}/regions`, { locationId: village.id, polygon: [[80,160],[80,480],[400,480],[400,160]] });
		await post(`/api/maps/${id}/anchors`, { tPosition: 1 });
	}
	if (setup === 'region') {
		await post('/api/entities', { type: 'Location', name: 'Village' });
		await post(`/api/maps/${id}/regions`, { color: '#004488', polygon: [[80,160],[80,480],[400,480],[400,160]] });
	}
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	await page.goto('/app');
	const dock = page.getByTitle('World Map', { exact: true });
	if (setup === 'port') await page.getByRole('button', { name: 'Open map', exact: true }).click();
	else await dock.click();
	const win = page.getByRole('dialog', { name: 'World Map', exact: true });
	const button = (name: string) => win.getByRole('button', { name, exact: true });
	await button('Maximize').click();
	const canvas = win.locator('.pixi-stage canvas');
	await expect(canvas).toBeVisible(setup === 'wide pair' ? { timeout: 15_000 } : {});
	await expect(button('Draw region')).toBeEnabled();
	const path = `/api/maps/${id}`;
	const detail = async () => (await request.get(path)).json();
	const rows = async () => (await (await request.get(`${path}/events`)).json()).rows;
	const selected = win.getByLabel('Active map');
	return { win, button, path, canvas, rows, detail, selected, dock, locationId };
}

const warns = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

test('the dock restores the chosen map', async ({ page, request }) => {
	const { button, canvas, selected, dock } = await openMap(page, request, 'pair');
	const first = await selected.inputValue();
	const other = (await selected.locator('option').evaluateAll(nodes => nodes.map(n => (n as HTMLOptionElement).value))).find(id => id !== first)!;
	await selected.selectOption(other);
	await expect(button('Draw region')).toBeEnabled();
	await button('Brush').click();
	const saved = page.waitForResponse(r => r.url().endsWith(`/maps/${other}/events`) && r.request().method() === 'POST');
	await canvas.click();
	expect((await saved).status()).toBe(201);
	await button('Minimize').click();
	await expect(canvas).toHaveCount(0);
	await dock.click();
	await expect(canvas).toBeVisible();
	await expect(selected).toHaveValue(other);
	await expect(button('Undo')).toBeEnabled();
	await button('Brush').click();
	const next = page.waitForResponse(r => r.url().endsWith('/events') && r.request().method() === 'POST');
	await canvas.click({ position: { x: 150, y: 200 } });
	expect((await next).url()).toContain(`/maps/${other}/events`);
});

test('rename warns while pending and recovers a lost reply', async ({ page, request }) => {
	const { win, button, path, selected, detail } = await openMap(page, request);
	const gate = Promise.withResolvers<void>(), stored = Promise.withResolvers<void>();
	await page.route(`**${path}`, async route => {
		if (route.request().method() !== 'PATCH') return route.continue();
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		stored.resolve();
		await gate.promise;
		await route.abort();
	}, { times: 1 });
	try {
		await button('Rename map').click();
		const input = win.locator('.map-name-input');
		await input.fill('Northern Bay');
		await input.press('Enter');
		await stored.promise;
		expect.soft(await warns(page)).toBe(true);
	} finally { gate.resolve(); }
	expect((await detail()).name).toBe('Northern Bay');
	await expect(selected.locator('option:checked')).toHaveText('Northern Bay');
	await expect.poll(() => warns(page)).toBe(false);
});

test('a lost grid answer does not strand the next stroke', async ({ page, request }) => {
	const { win, button, canvas, path, rows, detail } = await openMap(page, request);
	await win.getByTitle('Grid settings', { exact: true }).click();
	const panel = win.getByRole('dialog', { name: 'Map grid settings' });
	await panel.getByLabel('Columns').fill('64');
	await page.route(`**${path}`, async route => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		await route.abort();
	}, { times: 1 });
	const read = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'GET');
	await button('Save grid').click();
	await expect.poll(async () => (await detail()).gridCellsX).toBe(64);
	await expect(panel).toBeHidden();
	expect((await (await read).json()).gridCellsX).toBe(64);
	await button('Brush').click();
	const saved = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'POST');
	await canvas.click();
	expect((await saved).status()).toBe(201);
	await expect.poll(rows).toHaveLength(1);
});

test('placing a character recovers its stored row after a lost reply', async ({ page, request }) => {
	const { win, canvas, locationId } = await openMap(page, request, 'hero');
	const placements = async () => (await request.get(`/api/map-placements?locationId=${locationId}`)).json();
	await win.getByTestId('map-tool-selector').locator('button', { hasText: 'Place' }).click();
	const chip = win.getByTestId('placeable-palette').locator('.chip', { hasText: 'Scout' });
	const bodies: string[] = [];
	await page.route('**/api/map-placements', async route => {
		bodies.push(route.request().postData()!);
		if (bodies.length !== 1) return route.continue();
		const response = await route.fetch();
		expect(response.status()).toBe(201);
		await route.abort();
	});
	await chip.click();
	await canvas.click();
	await expect.poll(placements).toHaveLength(1);
	await expect.poll(() => bodies.length).toBe(2);
	await expect.poll(() => warns(page)).toBe(false);
	expect(bodies[1]).toBe(bodies[0]);
	await page.reload();
	expect(await placements()).toMatchObject([{ id: JSON.parse(bodies[0]).id }]);
});

async function wideStroke(page: Page, request: APIRequestContext, pair = false) {
	const png = await page.evaluate(() => {
		const c = document.createElement('canvas'), ctx = c.getContext('2d')!;
		ctx.fillStyle = 'lime';
		ctx.fillRect(0, 0, c.width, c.height);
		return c.toDataURL().split(',')[1];
	});
	await page.route('**/grass_01_tile_256_01.png', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') }));
	const { button, canvas, win, rows } = await openMap(page, request, pair ? 'wide pair' : 'wide');
	if (pair) {
		await win.getByLabel('Active map').selectOption({ label: 'Atlas' });
		await expect(button('Draw region')).toBeEnabled();
	}
	await button('Brush').click();
	await win.getByTestId('brush-palette').locator('.size-button', { hasText: '5' }).click();
	const box = (await canvas.boundingBox())!;
	const x = (column: number) => box.x + box.width * (column + 0.5) / 128;
	const draw = async (row: number) => {
		const y = box.y + box.height * (row + 0.5) / 96;
		await page.mouse.move(x(7), y);
		await page.mouse.down();
		await page.mouse.move(x(120), y, { steps: 113 });
		await page.mouse.up();
		await page.mouse.move(0, 0);
	};
	await draw(60);
	await expect.poll(rows).toHaveLength(3);
	const cells = async () => (await rows()).flatMap((r: { payloadJsonb: { cells: unknown[] } }) => r.payloadJsonb.cells);
	return { draw, button, canvas, rows, cells, win };
}

test('finish a partial Redo across a map switch', async ({ page, request }) => {
	const { button, rows, cells, win } = await wideStroke(page, request, true);
	const painted = await cells();
	await button('Undo').click();
	await expect.poll(rows).toEqual([]);
	let posts = 0;
	await page.route('**/events', route => route.request().method() === 'POST' && ++posts === 2
		? route.fulfill({ status: 429, json: { message: 'Too soon' } }) : route.continue());
	await button('Redo').click();
	await expect(win.getByRole('alert')).toContainText('Retry Redo to finish');
	await expect.poll(cells).toHaveLength(256);
	for (const label of ['Bay', 'Atlas']) {
		await win.getByLabel('Active map').selectOption({ label });
		await expect(button('Draw region')).toBeEnabled();
	}
	await expect(button('Redo')).toBeEnabled();
	await button('Redo').click();
	await expect.poll(cells).toEqual(painted);
	await button('Undo').click();
	await expect.poll(rows).toEqual([]);
});

test('one Redo restores a whole wide stroke after reload', async ({ page, request }) => {
	const { button, canvas, rows, cells } = await wideStroke(page, request);
	const painted = await cells();
	await button('Undo').click();
	await expect.poll(rows).toEqual([]);
	await button('Redo').click();
	await expect.poll(rows).not.toEqual([]);
	await expect.poll(() => warns(page)).toBe(false);
	await expect(button('Redo')).toBeDisabled();
	await page.reload();
	expect((await cells()).length).toBe(painted.length);
	expect(await cells()).toEqual(painted);
	await expect(canvas).toHaveCount(1);
	await expect.poll(() => canvas.evaluate(async (source: HTMLCanvasElement) => {
		await new Promise<number>(resolve => requestAnimationFrame(resolve));
		const copy = document.createElement('canvas');
		copy.width = 640;
		copy.height = 480;
		const ctx = copy.getContext('2d')!;
		ctx.drawImage(source, 0, 0, 640, 480);
		return [52, 312, 582].map(x => {
			const [r, g, b] = ctx.getImageData(x, 302, 1, 1).data;
			return r < 80 && g > 180 && b < 80;
		});
	})).toEqual([true, true, true]);
	await button('Undo').click();
	await expect.poll(rows).toEqual([]);
});

for (const failure of ['refused', 'lost reply', 'two lost replies']) {
	test(`Save Region: ${failure}`, async ({ page, request }) => {
		const { button, canvas, path, detail } = await openMap(page, request);
		await button('Draw region').click();
		const box = (await canvas.boundingBox())!;
		for (const [x, y] of [[0.3, 0.3], [0.7, 0.35], [0.5, 0.7]]) await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
		await page.keyboard.press('Enter');
		const save = button('Save Region');
		const bodies: string[] = [];
		await page.route(`**${path}/regions`, async route => {
			bodies.push(route.request().postData()!);
			if (bodies.length > (failure === 'two lost replies' ? 2 : 1)) return route.continue();
			if (failure === 'refused') return route.fulfill({ status: 422, json: { message: 'Check the outline' } });
			const response = await route.fetch();
			expect(response.status()).toBe(201);
			await route.abort();
		});
		await save.click();
		if (failure === 'refused') {
			await expect(page.getByRole('alert').filter({ hasText: 'Check the outline' })).toBeVisible();
			await save.click();
		} else if (failure === 'two lost replies') {
			const form = page.getByRole('dialog', { name: 'New Region' });
			await expect(form.getByText(/Couldn't confirm/)).toBeVisible();
			expect(await warns(page)).toBe(true);
			await page.keyboard.press('Escape');
			await form.getByRole('button', { name: 'Try again' }).click();
		}
		await expect(save).toBeHidden();
		await expect.poll(() => warns(page)).toBe(false);
		expect(bodies).toEqual(Array(failure === 'two lost replies' ? 3 : 2).fill(bodies[0]));
		await page.reload();
		const { draftId, outline } = JSON.parse(bodies[0]);
		expect((await detail()).regions).toMatchObject([{ id: draftId, polygon: outline }]);
	});
}

test('Port’s Open map overrides a minimised choice before the next stroke', async ({ page, request }) => {
	const { button, canvas, selected, path } = await openMap(page, request, 'port');
	const open = page.getByRole('button', { name: 'Open map', exact: true });
	await expect(selected).toHaveValue(path.split('/').pop()!);
	await selected.selectOption({ label: 'Bay' });
	await expect(button('Draw region')).toBeEnabled();
	await button('Minimize').click();
	await expect(canvas).toHaveCount(0);
	await open.click();
	await button('Brush').click();
	const next = page.waitForResponse(r => r.url().endsWith('/events') && r.request().method() === 'POST');
	await canvas.click();
	expect((await next).url()).toContain(`${path}/events`);
	await selected.selectOption({ label: 'Bay' });
	await expect(button('Draw region')).toBeEnabled();
	// Bring the editor forward without minimising the map this time.
	await open.dispatchEvent('click');
	await expect(selected).toHaveValue(path.split('/').pop()!);
});

test('a dock selection does not override a later choice on reload', async ({ page, request }) => {
	const { button, canvas, selected, dock } = await openMap(page, request, 'pair');
	const initial = await selected.inputValue();
	const other = (await selected.locator('option').evaluateAll(nodes => nodes.map(n => (n as HTMLOptionElement).value))).find(id => id !== initial)!;
	await selected.selectOption(other);
	await expect(button('Draw region')).toBeEnabled();
	await button('Minimize').click();
	await expect(canvas).toHaveCount(0);
	await dock.click();
	await expect(canvas).toBeVisible();
	await selected.selectOption(initial);
	await expect(button('Draw region')).toBeEnabled();
	await page.reload();
	await expect(selected).toHaveValue(initial);
});

test('only minimised windows restore a selection, and a deleted selection falls back', async ({ page, request }) => {
	const { button, canvas, selected, dock } = await openMap(page, request, 'pair');
	const initial = await selected.inputValue();
	const other = await selected.locator(`option:not([value="${initial}"])`).first().getAttribute('value');
	const minimise = async () => {
		await expect(button('Draw region')).toBeEnabled();
		await button('Minimize').click();
		await expect(canvas).toHaveCount(0);
	};
	await minimise();
	await dock.click();
	await selected.selectOption(other!);
	await minimise();
	await page.reload();
	await dock.click();
	await expect(selected).toHaveValue(other!);
	await page.reload();
	await expect(selected).toHaveValue(initial);
	await selected.selectOption(other!);
	await minimise();
	expect((await request.delete(`/api/maps/${other}`)).ok()).toBe(true);
	await dock.click();
	await expect(selected).toHaveValue(initial);
	await expect(button('Draw region')).toBeEnabled();
});

test('a slow map list never replaces the map chosen after a restore', async ({ page, request }) => {
	const { win, button, canvas, selected, dock } = await openMap(page, request, 'pair');
	const initial = await selected.inputValue();
	const other = await selected.locator(`option:not([value="${initial}"])`).first().getAttribute('value');
	await button('Minimize').click();
	await expect(canvas).toHaveCount(0);
	let release!: () => void;
	const held = new Promise<void>(resolve => release = resolve);
	await page.route('**/api/maps', async route => { await held; await route.continue(); });
	const input = win.locator('.map-name-input');
	try {
		const list = page.waitForResponse('**/api/maps');
		await dock.click();
		await selected.selectOption(other!);
		await button('Rename map').click();
		await input.fill('Chosen');
		release();
		await (await list).finished();
	} finally { release(); }
	await expect(button('Draw region')).toBeEnabled();
	await expect(selected).toHaveValue(other!);
	const renamed = page.waitForRequest(r => r.method() === 'PATCH');
	await input.press('Enter');
	expect((await renamed).url()).toContain(`/api/maps/${other}`);
});

test('Save sends None after losing the reply to a stored link', async ({ page, request }) => {
	const { button, canvas, path, detail } = await openMap(page, request, 'region');
	const edit = async () => {
		await canvas.click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Edit region', exact: true }).click();
	};
	await edit();
	const form = page.getByRole('dialog', { name: 'Edit Region' });
	const link = form.getByRole('combobox');
	await link.selectOption({ label: 'Village' });
	await page.route(`**${path}/regions/*`, async route => {
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	}, { times: 1 });
	await button('Save Region').click();
	await expect.poll(async () => (await detail()).regions[0].locationId).toBeTruthy();
	await expect(form.getByRole('alert')).toBeVisible();
	await link.selectOption({ label: 'None (unlinked)' });
	await button('Save Region').click();
	await expect(form).toBeHidden();
	expect((await detail()).regions[0].locationId).toBeNull();
});

test('a relationships read after Save Region does not block leaving or drawing', async ({ page, request }) => {
	const { button, canvas, path, detail } = await openMap(page, request);
	await button('Draw region').click();
	const box = (await canvas.boundingBox())!;
	for (const [x, y] of [[0.3, 0.3], [0.7, 0.35], [0.5, 0.7]]) await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
	await page.keyboard.press('Enter');
	let release!: () => void;
	const held = new Promise<void>(resolve => release = resolve);
	await page.route('**/api/relationships*', async route => { await held; await route.continue(); });
	const refresh = page.waitForRequest('**/api/relationships*');
	try {
		await button('Save Region').click();
		await refresh;
		expect((await detail()).regions).toHaveLength(1);
		expect(await warns(page)).toBe(false);
		await expect(button('Save Region')).toHaveCount(0);
		await button('Brush').click();
		const paint = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'POST');
		await canvas.click();
		expect((await paint).status()).toBe(201);
	} finally { release(); }
});

for (const input of ['button', 'keyboard']) {
	test(`a queued ${input} Redo leaves the partial stroke and its instructions first`, async ({ page, request }) => {
		const { draw, button, rows, cells, win } = await wideStroke(page, request);
		const first = await cells();
		await draw(28);
		await expect.poll(rows).toHaveLength(6);
		const both = await cells();
		const redo = () => input === 'button' ? button('Redo').click() : page.keyboard.press('Control+y');
		await button('Undo').click();
		await button('Undo').click();
		await expect.poll(rows).toEqual([]);
		let release!: () => void, posts = 0;
		const held = new Promise<void>(resolve => release = resolve);
		await page.route('**/events', async route => {
			if (route.request().method() !== 'POST' || ++posts !== 2) return route.continue();
			await held;
			await route.fulfill({ status: 422, json: { message: 'Not yet' } });
		});
		try {
			await redo();
			await expect.poll(() => posts).toBe(2);
			await redo();
		} finally { release(); }
		await expect.poll(() => warns(page)).toBe(false);
		await expect(win.getByRole('alert')).toContainText('Only part of the stroke was restored. Retry Redo to finish.');
		expect(posts).toBe(2);
		await redo();
		await expect.poll(cells).toEqual(first);
		await redo();
		await expect.poll(cells).toEqual(both);
	});
}

async function villageRegion(page: Page, request: APIRequestContext, neighbour?: 'Village' | 'Lake') {
	const map = await openMap(page, request, 'linked', neighbour);
	const intervals = async () => (await request.get('/api/intervals')).json();
	const menu = async (name: string, lake = false) => {
		const box = (await map.canvas.boundingBox())!;
		await map.canvas.click({ button: 'right', position: { x: box.width * (lake ? 0.87 : 0.5), y: box.height / 2 } });
		await page.getByRole('menuitem', { name, exact: true }).click();
	};
	const scene = (name: string) => map.win.locator('.scene-check', { hasText: name }).getByRole('checkbox');
	const save = map.button('Save Region');
	const remove = async () => {
		const deleted = page.waitForResponse(r => r.url().includes(`${map.path}/regions/`) && r.request().method() === 'DELETE');
		await menu('Delete region');
		expect((await deleted).ok()).toBe(true);
		await expect.poll(async () => (await map.detail()).regions).toHaveLength(neighbour ? 1 : 0);
	};
	const slowSave = async () => {
		await menu('Edit region');
		await expect(scene('Arrival')).toBeChecked();
		await scene(neighbour === 'Lake' ? 'Departure' : 'Middle').check();
		const held = Promise.withResolvers<void>();
		const stored = Promise.withResolvers<boolean>();
		let sent = false;
		await page.route('**/api/intervals', async route => {
			if (route.request().method() !== 'POST' || sent) return route.fallback();
			sent = true;
			const response = await route.fetch();
			stored.resolve(response.ok());
			await held.promise;
			await route.fulfill({ response });
		});
		await save.click();
		expect(await stored.promise).toBe(true);
		return held.resolve;
	};
	return { ...map, intervals, menu, scene, remove, slowSave, save };
}

test('the form covers deletion until the last region’s scene reply arrives', async ({ page, request }) => {
	const { save, intervals, remove, slowSave } = await villageRegion(page, request);
	const release = await slowSave();
	try { await expect(save).toBeVisible(); } finally { release(); }
	await expect(save).toBeHidden();
	await remove();
	await expect.poll(intervals).toEqual([]);
});

test('a slow Village save protects Lake’s scenes until the next edit', async ({ page, request }) => {
	const { menu, save, scene, intervals, slowSave } = await villageRegion(page, request, 'Lake');
	const entities = await (await request.get('/api/entities')).json();
	const id = (name: string) => entities.find((e: { name: string }) => e.name === name).id;
	const lake = id('Lake');
	const lakeRows = async () => (await intervals()).filter((i: { entityId: string }) => i.entityId === lake);
	const before = await lakeRows();
	expect(before).toMatchObject([{ startSceneId: id('Arrival'), endSceneId: id('Middle') }]);
	const release = await slowSave();
	try { await expect(save).toBeVisible(); } finally { release(); }
	await expect(save).toBeHidden();
	await menu('Edit region', true);
	await expect(page.getByRole('dialog', { name: 'Edit Region' }).getByRole('combobox')).toHaveValue(lake);
	await expect(scene('Middle')).toBeChecked();
	await scene('Departure').check();
	await save.click();
	await expect(save).toBeHidden();
	const rows = await intervals();
	expect(rows).toHaveLength(2);
	for (const row of rows) expect(row).toMatchObject({ startSceneId: id('Arrival'), endSceneId: id('Departure') });
});

for (const failure of ['refused', 'lost']) {
	test(`a ${failure} region deletion reply does not delete scenes`, async ({ page, request }) => {
		const { path, intervals, menu, win, detail } = await villageRegion(page, request);
		const before = await intervals();
		await page.route(`**${path}/regions/*`, async route => {
			if (failure === 'refused') return route.fulfill({ status: 409 });
			expect((await route.fetch()).ok()).toBe(true);
			await route.abort();
		});
		await menu('Delete region');
		const alert = win.getByRole('alert');
		await expect.poll(async () => await alert.isVisible() || !(await intervals()).length).toBe(true);
		expect(await intervals()).toEqual(before);
		expect((await detail()).regions).toHaveLength(failure === 'lost' ? 0 : 1);
		await expect(alert).toContainText(/region/i);
	});
}

for (const outline of ['new region', 'relink Lake']) {
	test(`a late cleanup check cannot clear Village scenes shown at Save: ${outline}`, async ({ page, request }) => {
		const { path, canvas, button, remove, scene, menu, save, intervals, detail } = await villageRegion(page, request, 'Lake');
		const village = (await detail()).regions.find((r: { polygon: number[][] }) => r.polygon[0][1] === 160).locationId;
		const ranges = async () => (await intervals()).filter((i: { entityId: string }) => i.entityId === village);
		const [before] = await ranges();
		const held = Promise.withResolvers<void>();
		let checking = false;
		await page.route(`**${path}`, async route => {
			const response = await route.fetch();
			checking = true;
			await held.promise;
			await route.fulfill({ response });
		}, { times: 1 });
		try {
			await remove();
			if (outline === 'new region') {
				await button('Draw region').click();
				const box = (await canvas.boundingBox())!;
				for (const [x, y] of [[0.3, 0.3], [0.7, 0.35], [0.5, 0.7]]) await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
				await page.keyboard.press('Enter');
			} else await menu('Edit region', true);
			const link = page.getByRole('dialog', { name: /^(Edit|New) Region$/ }).getByRole('combobox');
			await link.selectOption({ label: 'Village' });
			// Main clears immediately, so set the same ticks there. Never toggle prefilled ticks.
			for (const name of ['Arrival', 'Middle']) {
				if (checking) await expect(scene(name)).toBeChecked();
				else await scene(name).check();
			}
			await save.click();
		} finally { held.resolve(); }
		await expect(save).toBeHidden();
		await expect.poll(() => warns(page)).toBe(false);
		expect((await detail()).regions).toContainEqual(expect.objectContaining({ locationId: village }));
		expect(await ranges()).toMatchObject([{ startSceneId: before.startSceneId, endSceneId: before.endSceneId }]);
	});
}

test('a known interval list needs no read to save Middle when relinking to Lake', async ({ page, request }) => {
	const { menu, scene, save, intervals } = await villageRegion(page, request);
	await menu('Edit region');
	await expect(scene('Arrival')).toBeChecked();
	const link = page.getByRole('dialog', { name: 'Edit Region' }).getByRole('combobox');
	await link.selectOption({ label: 'Lake' });
	const lake = await link.inputValue();
	const middle = (await (await request.get('/api/entities')).json()).find((e: { name: string }) => e.name === 'Middle').id;
	await scene('Middle').check();
	let reads = 0;
	await page.route('**/api/intervals', route => {
		if (route.request().method() !== 'GET') return route.continue();
		reads++;
		return route.fulfill({ status: 503 });
	});
	await save.click();
	await expect(save).toBeHidden();
	expect(await intervals()).toMatchObject([{ entityId: lake, startSceneId: middle, endSceneId: middle }]);
	expect(reads).toBe(0);
});

for (const failure of ['lost', 'refused']) {
	test(`relink to Lake with Departure: ${failure} interval reply`, async ({ page, request }) => {
		const { menu, scene, save, intervals } = await villageRegion(page, request);
		await menu('Edit region');
		await expect(scene('Arrival')).toBeChecked();
		const link = page.getByRole('dialog', { name: 'Edit Region' }).getByRole('combobox');
		const village = await link.inputValue();
		await link.selectOption({ label: 'Lake' });
		const lake = await link.inputValue();
		await scene('Departure').check();
		const departure = (await (await request.get('/api/entities')).json()).find((e: { name: string }) => e.name === 'Departure').id;
		await page.route('**/api/intervals/*', async route => {
			if (failure !== 'lost') return route.fulfill({ status: 422 });
			expect((await route.fetch()).ok()).toBe(true);
			await route.abort();
		});
		await save.click();
		await expect(save).toBeHidden();
		const rows = await intervals();
		expect(rows.filter((i: { entityId: string }) => i.entityId === village)).toHaveLength(failure === 'lost' ? 0 : 1);
		const saved = rows.filter((i: { entityId: string }) => i.entityId === lake);
		expect(saved).toMatchObject([{ startSceneId: departure, endSceneId: departure }]);
	});
}

test('unchanged links preserve relationships and anchors; Cancel allows painting while scenes save', async ({ page, request }) => {
	const { button, canvas, path, win } = await openMap(page, request, 'linked');
	const edit = async () => {
		await canvas.click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Edit region', exact: true }).click();
		await expect(win.getByRole('checkbox', { name: /Arrival/ })).toBeChecked();
	};
	const related = () => Promise.all(['/api/relationships', `${path}/anchors`]
		.map(async url => (await request.get(url)).json()));
	const before = await related();
	expect(before[0]).toHaveLength(1);
	expect(before[1].rows.length).toBeGreaterThan(0);
	await edit();
	await button('Save Region').click();
	await expect(button('Save Region')).toHaveCount(0);
	await expect.poll(() => warns(page)).toBe(false);
	expect(await related()).toEqual(before);
	await edit();
	await win.getByRole('checkbox', { name: 'Departure', exact: true }).check();
	const stored = page.waitForResponse(r => r.url().endsWith('/api/intervals') && r.request().method() === 'POST' && r.ok());
	let release!: () => void, creates = 0;
	const held = new Promise<void>(resolve => release = resolve);
	await page.route('**/api/intervals', async route => {
		if (route.request().method() !== 'POST') return route.continue();
		if (++creates === 1) return route.fulfill({ status: 400, json: { message: 'Check scenes' } });
		await held;
		await route.continue();
	});
	try {
		await button('Save Region').click();
		await expect.poll(() => creates).toBe(2);
		await expect(button('Save Region')).toBeDisabled();
		await expect(win.getByRole('checkbox', { name: 'Departure', exact: true })).toBeDisabled();
		await expect(win.getByText(/Saving scenes/)).toBeVisible();
		await button('Cancel').click();
		await expect(button('Save Region')).toHaveCount(0);
		await button('Brush').click();
		const paint = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'POST');
		await canvas.click();
		expect((await paint).status()).toBe(201);
	} finally { release(); }
	await stored;
	await expect.poll(() => warns(page)).toBe(false);
});

test('a refused interval removal after Save Region releases the form and asks the writer to check scenes', async ({ page, request }) => {
	const { menu, scene, win, save, intervals } = await villageRegion(page, request);
	const errors: string[] = [];
	page.on('pageerror', error => errors.push(error.message));
	const before = await intervals();
	await menu('Edit region');
	await expect(scene('Arrival')).toBeChecked();
	await scene('Middle').check();
	await page.route('**/api/intervals/*', route => route.fulfill({ status: 422, json: { message: 'Cannot remove interval' } }));
	await save.click();
	await expect.poll(async () => errors.length > 0 || !(await save.isVisible())).toBe(true);
	expect(errors).toEqual([]);
	await expect(save).toBeHidden();
	await expect(win.getByRole('alert')).toContainText(/region.*saved.*check.*scenes/i);
	expect(await intervals()).toEqual(before);
});
