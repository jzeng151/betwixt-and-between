import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS, E2E_USER_ID } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 2080, height: 1340 } });

async function openHistory(page: Page, request: APIRequestContext, twoWindows: boolean | 'distinct' = false, times = [0.5, 1.25, 1.75], detail = false, thirdAct = false) {
	await clearAll(request);
	async function post(path: string, data: unknown) {
		const res = await request.post(path, { data });
		expect(res.ok(), await res.text()).toBe(true);
		return res.json();
	}
	const first = await post('/api/entities', { type: 'Act', name: 'First', position: 0 });
	await post('/api/entities', { type: 'Act', name: 'Second', position: 1 });
	if (thirdAct) await post('/api/entities', { type: 'Act', name: 'Third', position: 2 });
	const place = await post('/api/entities', { type: 'Location', name: 'Coast' });
	async function makeMap(name: string, locationId: string | null) {
		const map = await post('/api/maps', { name, locationId });
		const path = `/api/maps/${map.id}`;
		expect((await request.patch(path, { data: {
			baseImageUrl: 'about:blank', width: 640, height: 480
		} })).ok()).toBe(true);
		return path;
	}
	const secondPath = twoWindows === 'distinct' ? await makeMap('Second', place.id) : null;
	const path = await makeMap('Atlas', secondPath ? null : place.id);
	for (const [x, tPosition] of times.entries()) {
		await post(`${path}/events`, { tPosition, kind: 'paint_cells', payloadJsonb: {
			cells: [{ x, y: 0, biome: 'Grass' }]
		} });
	}
	await page.addInitScript(({ userId, locationId }) => {
		localStorage.setItem('tutorial-dismissed', 'true');
		// Open a second view through the location once the desktop map is ready.
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ id: 'world-map', appId: 'world-map', entityId: null,
				x: locationId ? 1110 : 80, y: 10, width: 960, height: 730, minimized: false, maximized: false, zIndex: 100 },
			...(locationId ? [{ id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId,
				x: 80, y: 10, width: 600, height: 730, minimized: false, maximized: false, zIndex: 101 }] : []),
			{ id: 'timeline', appId: 'timeline', entityId: null, x: 10, y: 755, width: 1100, height: 460,
				minimized: false, maximized: false, zIndex: 102 }
		] }));
	}, { userId: E2E_USER_ID, locationId: detail ? first.id : twoWindows ? place.id : null });
	await page.goto('/app');
	const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
	const timeline = page.getByRole('dialog', { name: 'Timeline', exact: true });
	await expect(maps.first().getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
	const redo = maps.getByRole('button', { name: 'Redo', exact: true });
	const events = async () => (await (await request.get(`${path}/events`)).json()).rows;
	const history = { maps, timeline, path, events, redo, first, secondPath };
	if (secondPath || times.length === 1) return history;
	if (twoWindows) await page.getByRole('button', { name: 'Open map', exact: true }).click();
	await expect(maps).toHaveCount(twoWindows ? 2 : 1);
	await expect(timeline.locator('.act-col-header')).toHaveCount(thirdAct ? 3 : 2);
	for (const win of await maps.all()) await expect(win.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
	// Redo now accepts a press before the Undo reply arrives.
	const undone = page.waitForResponse(r => r.url().endsWith(`${path}/events/undo`));
	await maps.first().getByRole('button', { name: 'Undo', exact: true }).click();
	expect((await undone).ok()).toBe(true);
	await expect(redo.first()).toBeEnabled();
	return history;
}

for (const action of ['Undo', 'Redo', 'snapshot']) {
	test(`${action} survives a lost map reply after commit`, async ({ page, request }) => {
		const { maps, path, events, redo } = await openHistory(page, request);
		const before = await events();
		const endpoint = `${path}/${action === 'Undo' ? 'events/undo' : action === 'Redo' ? 'events' : 'anchors'}`;
		const bodies: string[] = [];
		const statuses: number[] = [];
		await page.route(`**${endpoint}`, async route => {
			if (route.request().method() !== 'POST') return route.continue();
			bodies.push(route.request().postData()!);
			const response = await route.fetch();
			statuses.push(response.status());
			if (bodies.length <= (action === 'Undo' ? 2 : 1)) return route.abort('failed');
			await route.fulfill({ response });
		});
		const undo = maps.getByRole('button', { name: 'Undo', exact: true });
		if (action === 'snapshot') {
			const saved = await snapshot(page, maps, path);
			expect(saved.id).toBe(JSON.parse(bodies[0]).id);
			await expect(maps.getByText(/Snapshot saved for/)).toBeVisible();
			const { rows } = await (await request.get(`${path}/anchors`)).json();
			expect(rows.filter((a: { tPosition: number }) => a.tPosition >= 0)).toHaveLength(1);
		} else {
			const received = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'POST');
			if (action === 'Undo') {
				await undo.click();
				const problem = maps.getByRole('alert').filter({ hasText: "Couldn't confirm that this was saved." });
				await expect(problem).toBeVisible();
				await expect(undo).toBeDisabled();
				await expect(redo).toBeDisabled();
				expect(await events()).toEqual(before.slice(0, 1));
				await problem.getByRole('button', { name: 'Try again' }).click();
				await expect(problem).toBeHidden();
			} else await redo.click();
			expect((await received).ok()).toBe(true);
			if (action === 'Redo') {
				await expect(redo).toBeDisabled();
				expect(await events()).toHaveLength(3);
				await undo.click();
			} else await redo.click();
			await expect.poll(events).toHaveLength(2);
			expect((await events())[0]).toEqual(before[0]);
		}
		expect(statuses).toEqual(action === 'Undo' ? [200, 200, 200] : [201, 201]);
		expect(new Set(bodies).size).toBe(1);
	});
}

for (const via of ['button', 'Ctrl+Y']) {
	test(`Redo via ${via} waits for a slow Undo with an empty stack`, async ({ page, request }) => {
		const { maps, path, events, redo } = await openHistory(page, request);
		await redo.click();
		await expect(redo).toBeDisabled();
		await expect.poll(events).toHaveLength(3);
		const release = Promise.withResolvers<void>();
		await page.route(`**${path}/events/undo`, async route => {
			const response = await route.fetch();
			await release.promise;
			await route.fulfill({ response });
		});
		try {
			await maps.getByRole('button', { name: 'Undo', exact: true }).click();
			await expect.poll(events).toHaveLength(2);
			if (via === 'button') {
				await expect(redo).toBeEnabled();
				await redo.click();
			} else await page.keyboard.press('Control+y');
		} finally { release.resolve(); }
		await expect.poll(events).toHaveLength(3);
		await expect(redo).toBeDisabled();
	});
}

for (const via of ['buttons', 'keyboard']) {
	for (const reply of ['slow', 'lost']) {
		test(`one stripe: Undo, Redo, Undo by ${via} with a ${reply} reply`, async ({ page, request }) => {
			const { maps, path, events, redo } = await openHistory(page, request, false, [0.5]);
			const undo = maps.getByRole('button', { name: 'Undo', exact: true });
			const first = (await events())[0].id;
			const release = Promise.withResolvers<void>();
			const targets: string[] = [];
			await page.route(`**${path}/events/undo`, async route => {
				const response = await route.fetch();
				targets.push(route.request().postDataJSON().eventId);
				if (reply === 'lost' && targets.length === 1) return route.abort('failed');
				await release.promise;
				await route.fulfill({ response });
			});
			const press = (button: Locator, key: string) => via === 'buttons' ? button.click() : page.keyboard.press(key);
			await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
			let restored: string | undefined;
			page.on('request', r => {
				if (r.url().endsWith(`${path}/events`) && r.method() === 'POST') restored = r.postDataJSON().id;
			});
			try {
				await press(undo, 'Control+z');
				await expect.poll(() => targets.length).toBe(reply === 'lost' ? 2 : 1);
				await expect(redo).toBeEnabled();
				await press(redo, 'Control+y');
				if (via === 'buttons') await expect(undo).toBeEnabled();
				await press(undo, 'Control+z');
			} finally { release.resolve(); }
			await expect.poll(() => restored).toBeTruthy();
			expect(restored).not.toBe(first);
			await expect.poll(() => targets).toEqual(reply === 'lost' ? [first, first, restored] : [first, restored]);
			await expect.poll(events).toEqual([]);
			await expect(undo).toBeDisabled();
		});
	}
}

async function brush(maps: Locator) {
	await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
	await maps.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
	return maps.locator('.pixi-stage canvas');
}

test('ordinary and slow strokes never light Redo; repeated presses keep focus', async ({ page, request }) => {
	const { maps, path, events, redo } = await openHistory(page, request, false, [0.5]);
	const undo = maps.getByRole('button', { name: 'Undo', exact: true });
	const canvas = await brush(maps);
	await expect(redo).toBeDisabled();
	await redo.evaluate(button => {
		new MutationObserver(() => button.dataset.changed = 'yes').observe(button, { attributeFilter: ['disabled'] });
	});
	for (let i = 0; i < 5; i++) {
		await canvas.click();
		await expect.poll(events).toHaveLength(i + 2);
	}
	const release = Promise.withResolvers<void>();
	await page.route(`**${path}/events`, async route => {
		const response = await route.fetch();
		await release.promise;
		await route.fulfill({ response });
	}, { times: 1 });
	try {
		await canvas.click();
		await expect.poll(events).toHaveLength(7);
		expect(await redo.isDisabled()).toBe(true);
	} finally { release.resolve(); }
	await expect(redo).toBeDisabled();
	expect(await redo.getAttribute('data-changed')).toBeNull();
	for (const button of [undo, undo, undo, redo, redo]) {
		await button.click();
		await expect(button).toBeFocused();
	}
	await expect.poll(events).toHaveLength(6);
	await expect(redo).toBeFocused();
});

async function account(tab: Page) {
	await tab.getByTitle('Settings', { exact: true }).click();
	const settings = tab.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('button', { name: 'Account', exact: true }).click();
	return settings;
}

for (const exit of ['switch stories', 'sign out', 'sign out from another tab']) {
	test(`paused map: ${exit} leaves both strokes recoverable when staying`, async ({ page, request, context }) => {
		const { maps, path, events } = await openHistory(page, request, false, [0.5]);
		const canvas = await brush(maps);
		const release = Promise.withResolvers<void>();
		const ids: string[] = [];
		await page.route(`**${path}/events`, async route => {
			if (route.request().method() !== 'POST') return route.continue();
			const response = await route.fetch();
			ids.push(route.request().postDataJSON().id);
			await release.promise;
			if (ids.length <= 2) return route.abort('failed');
			await route.fulfill({ response });
		});
		try {
			await canvas.click();
			await expect.poll(() => ids.length).toBe(1);
			await canvas.click();
		} finally { release.resolve(); }
		const retry = maps.getByRole('button', { name: 'Try again' });
		await expect(retry).toBeVisible();
		const picker = page.getByRole('dialog', { name: 'Stories', exact: true });
		const switcher = page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: /Switch stories:/ });
		const name = `Next ${Date.now()}`;
		const open = picker.getByRole('button', { name: `Open ${name}` });
		if (exit === 'switch stories') {
			expect((await request.post('/api/stories', { data: { name } })).ok()).toBe(true);
			await switcher.click();
			await open.click();
			await expect(picker.getByRole('alert')).toContainText('Account');
			await picker.getByRole('button', { name: 'Close stories' }).click();
		}
		const settings = await account(page);
		const acknowledge = settings.getByRole('button', { name: 'Acknowledge failed changes' });
		await expect(acknowledge).toBeVisible();
		expect.soft(await settings.getByRole('listitem').allTextContents()).toEqual(["Couldn't confirm that this was saved. Try again on the map."]);
		if (exit === 'switch stories') {
			await acknowledge.click();
			await settings.getByRole('button', { name: 'Close', exact: true }).click();
			await switcher.click();
			const warning = page.waitForEvent('dialog');
			const clicked = open.click({ noWaitAfter: true });
			const dialog = await warning;
			expect(dialog.type()).toBe('beforeunload');
			await dialog.dismiss();
			await clicked;
			await expect(page.getByRole('dialog', { name: 'Switching stories' })).toBeHidden();
			await expect(picker).toBeHidden();
		} else {
			const tab = exit === 'sign out' ? page : await context.newPage();
			if (tab !== page) await tab.goto('/app');
			const panel = tab === page ? settings : await account(tab);
			let revocations = 0;
			await tab.route('**/api/auth/sign-out', route => { revocations++; return route.abort(); });
			const message = tab === page ? 'Try again on the map or reload before signing out.'
				: 'Another tab could not save its changes. In that tab, try again on the map or reload before signing out.';
			for (const acknowledged of [false, true]) {
				if (acknowledged) await acknowledge.click();
				await panel.getByRole('button', { name: 'Sign out', exact: true }).click();
				await expect(panel.getByRole('alert')).toBeVisible();
				expect.soft(await panel.getByRole('alert').innerText()).toBe(message);
			}
			expect(revocations).toBe(0);
			await panel.getByRole('button', { name: 'Close', exact: true }).click();
			if (tab !== page) await settings.getByRole('button', { name: 'Close', exact: true }).click();
		}
		expect(await warnsOnReload(page)).toBe(true);
		await retry.click();
		await expect.poll(() => warnsOnReload(page)).toBe(false);
		expect(ids).toHaveLength(4);
		expect(new Set(ids.slice(0, 3)).size).toBe(1);
		expect(ids[0]).not.toBe(ids[3]);
		const saved = await events();
		expect(saved).toHaveLength(3);
		expect(saved.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([ids[0], ids[3]]));
	});
}

test('paused map: resolving the map still leaves the failed note blocking sign-out', async ({ page, request }) => {
	const { maps, path, events } = await openHistory(page, request, false, [0.5]);
	const canvas = await brush(maps);
	await page.route(`**${path}/events`, route => route.abort(), { times: 2 });
	await canvas.click();
	const retry = maps.getByRole('button', { name: 'Try again' });
	await expect(retry).toBeVisible();
	const folder = await (await request.post('/api/notes/folders', { data: { name: 'Map notes' } })).json();
	const entry = await (await request.post('/api/notes/entries', { data: { name: 'Journey', body: '', parentId: folder.id } })).json();
	await page.getByTitle('Notes', { exact: true }).click();
	const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
	await notes.getByRole('button', { name: 'Map notes', exact: true }).click();
	await notes.getByRole('button', { name: /Journey/ }).click();
	await page.route(`**/api/notes/entries/${entry.id}`, route => route.request().method() === 'PATCH'
		? route.fulfill({ status: 503 }) : route.continue());
	await notes.getByPlaceholder('Start writing...').fill('Keep this draft.');
	await expect(notes.getByRole('button', { name: 'Retry saving' })).toBeVisible();
	await notes.getByRole('button', { name: 'Close', exact: true }).click();
	let revocations = 0;
	await page.route('**/api/auth/sign-out', route => { revocations++; return route.abort(); });
	const settings = await account(page);
	const signOut = settings.getByRole('button', { name: 'Sign out', exact: true });
	await signOut.click();
	await expect.soft(settings.getByRole('alert')).toHaveText('Try again on the map or reload before signing out.');
	await settings.getByRole('button', { name: 'Close', exact: true }).click();
	await retry.click();
	await expect.poll(events).toHaveLength(2);
	await account(page);
	await signOut.click();
	await expect(settings.getByRole('alert')).toHaveText("Couldn't save your notes. Retry saving in Notes before signing out.");
	await expect(settings.getByRole('listitem')).toHaveText([/story change \(503\)/]);
	expect(revocations).toBe(0);
});

function warnsOnReload(page: Page) {
	return page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
}

async function stayOnReload(page: Page) {
	// Firefox's protocol reload bypasses beforeunload. Reload from the document.
	const warning = page.waitForEvent('dialog');
	const left = page.waitForEvent('framenavigated').then(() => null);
	const reload = page.evaluate(() => window.location.reload());
	const dialog = await Promise.race([warning, left]);
	expect(dialog?.type()).toBe('beforeunload');
	await dialog!.dismiss();
	await reload;
}

test('Stay during slow paint keeps three stripes and every chunk of a wide stroke', async ({ page, request }) => {
	await clearAll(request);
	const map = await (await request.post('/api/maps', { data: { name: 'Grass' } })).json();
	const path = `/api/maps/${map.id}`;
	expect((await request.patch(path, { data: {
		baseImageUrl: 'about:blank', width: 640, height: 480, gridCellsX: 128, gridCellsY: 96
	} })).ok()).toBe(true);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	await page.goto('/app');
	await page.getByTitle('World Map', { exact: true }).click();
	const win = page.getByRole('dialog', { name: 'World Map', exact: true });
	await win.getByRole('button', { name: 'Maximize', exact: true }).click();
	await win.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
	const canvas = win.locator('.pixi-stage canvas');
	await expect(canvas).toBeVisible();
	await expect(win.locator('.map-loading-overlay')).toBeHidden();
	const box = (await canvas.boundingBox())!;
	async function stripe(row: number, from = 40, to = 52) {
		const x = (column: number) => box.x + box.width * (column + 0.5) / 128;
		const y = box.y + box.height * (row + 0.5) / 96;
		await page.mouse.move(x(from), y);
		await page.mouse.down();
		await page.mouse.move(x(to), y, { steps: to - from });
		await page.mouse.up();
	}
	const rows = async () => (await (await request.get(`${path}/events`)).json()).rows;
	await stripe(24);
	await expect.poll(rows).toHaveLength(1);
	await expect.poll(() => warnsOnReload(page)).toBe(false);
	for (const wide of [false, true]) {
		if (wide) await win.getByTestId('brush-palette').locator('.size-button', { hasText: '5' }).click();
		// Hold the committed reply until the writer answers the real browser prompt.
		const release = Promise.withResolvers<void>();
		await page.route(`**${path}/events`, async route => {
			const response = await route.fetch();
			await release.promise;
			await route.fulfill({ response });
		}, { times: 1 });
		try {
			if (wide) await stripe(60, 7, 120);
			else { await stripe(32); await stripe(40); }
			await expect.poll(rows).toHaveLength(wide ? 4 : 2);
			await stayOnReload(page);
		} finally { release.resolve(); }
		await expect.poll(() => warnsOnReload(page)).toBe(false);
		await expect.poll(rows).toHaveLength(wide ? 6 : 3);
	}
	const history = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'GET');
	await page.reload();
	await expect(win.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
	const saved: { commandId: string; payloadJsonb: { cells: { x: number; y: number }[]; command_complete: boolean } }[] = (await (await history).json()).rows;
	expect(new Set(saved.map(row => row.commandId)).size).toBe(4);
	expect(saved.map(row => row.payloadJsonb.command_complete)).toEqual([true, true, true, false, false, true]);
	expect(saved.map(row => row.payloadJsonb.cells.length)).toEqual([13, 13, 13, 256, 256, 78]);
	const cells = saved.flatMap(row => row.payloadJsonb.cells);
	expect(new Set(cells.map(c => `${c.x},${c.y}`)).size).toBe(cells.length);
});

test('reload warns during a manual retry and until the queued Undo finishes', async ({ page, request }) => {
	const { maps, path, events } = await openHistory(page, request);
	const before = await events();
	const first = Promise.withResolvers<void>(), retry = Promise.withResolvers<void>(), undo = Promise.withResolvers<void>();
	const bodies: string[] = [];
	await page.route(`**${path}/events`, async route => {
		if (route.request().method() !== 'POST') return route.continue();
		const response = await route.fetch();
		const attempt = bodies.push(route.request().postData()!);
		if (attempt === 1) await first.promise;
		if (attempt < 3) return route.abort('failed');
		await retry.promise;
		await route.fulfill({ response });
	});
	await page.route(`**${path}/events/undo`, async route => {
		const response = await route.fetch();
		await undo.promise;
		await route.fulfill({ response });
	});
	try {
		await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
		await maps.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
		await maps.locator('.pixi-stage canvas').click();
		await expect.poll(() => bodies.length).toBe(1);
		await maps.getByRole('button', { name: 'Undo', exact: true }).click();
		expect(await warnsOnReload(page)).toBe(true);
		first.resolve();
		await maps.getByRole('button', { name: 'Try again' }).click();
		await expect.poll(() => bodies.length).toBe(3);
		expect(new Set(bodies).size).toBe(1);
		await stayOnReload(page);
		retry.resolve();
		await expect.poll(events).toEqual(before);
		expect(await warnsOnReload(page)).toBe(true);
	} finally { first.resolve(); retry.resolve(); undo.resolve(); }
	await expect.poll(() => warnsOnReload(page)).toBe(false);
});

test('Undo follows a queued Redo through a gateway error and closing the last map', async ({ page, request }) => {
	const { path, maps, events, redo } = await openHistory(page, request);
	const before = await events();
	const release = Promise.withResolvers<void>();
	const bodies: string[] = [];
	await page.route(`**${path}/events`, async route => {
		if (route.request().method() !== 'POST') return route.continue();
		bodies.push(route.request().postData()!);
		const response = await route.fetch();
		if (bodies.length > 1) return route.fulfill({ response });
		await release.promise;
		await route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' });
	});
	try {
		await redo.click();
		await expect.poll(events).toHaveLength(3);
		await maps.getByRole('button', { name: 'Undo', exact: true }).click();
		await maps.getByRole('button', { name: 'Close', exact: true }).click();
		await expect(maps).toHaveCount(0);
		expect(await warnsOnReload(page)).toBe(true);
	} finally { release.resolve(); }
	await expect.poll(events).toEqual(before);
	await expect.poll(() => warnsOnReload(page)).toBe(false);
	expect(bodies).toEqual([bodies[0], bodies[0]]);
});

for (const action of ['Undo', 'paint', 'Try again', 'save in Second', 'draw in Atlas']) {
	test(`closing Second keeps Atlas live: ${action}`, async ({ page, request }) => {
		const { maps, timeline, path, secondPath, events } = await openHistory(page, request, 'distinct', [0.1, 1.25]);
		const loaded = page.waitForResponse(r => r.url().endsWith(`${secondPath}/events`));
		await page.getByRole('button', { name: 'Open map', exact: true }).click();
		expect((await loaded).ok()).toBe(true);
		await expect(maps).toHaveCount(2);
		const undo = maps.first().getByRole('button', { name: 'Undo', exact: true });
		const second = maps.last();
		await expect(second.getByRole('button', { name: 'Draw region' })).toBeEnabled();
		await expect(second.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
		await expect(undo).toBeEnabled();
		const close = second.getByRole('button', { name: 'Close', exact: true });
		const reads: string[] = [];
		page.on('request', r => {
			if (r.url().endsWith(`${path}/events`) && r.method() === 'GET') reads.push(r.url());
		});
		async function brush(win: Locator) {
			await win.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
			await win.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
			return win.locator('.pixi-stage canvas');
		}
		if (action === 'save in Second') {
			const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
			await page.route(`**${secondPath}/events`, async route => {
				sent.resolve();
				await release.promise;
				await route.continue();
			}, { times: 1 });
			const saved = page.waitForResponse(r => r.url().endsWith(`${secondPath}/events`));
			try {
				await (await brush(second)).click();
				await sent.promise;
				await close.click();
			} finally { release.resolve(); }
			expect((await saved).status()).toBe(201);
			await expect(maps).toHaveCount(1);
			expect(reads).toEqual([]);
			expect((await (await request.get(`${secondPath}/events`)).json()).rows).toMatchObject([{ kind: 'paint_stroke' }]);
			await expect(undo).toBeEnabled();
			expect((await snapshot(page, maps, path)).stateJsonb.cells).toHaveLength(2);
			return;
		}
		if (action === 'draw in Atlas') {
			const box = (await (await brush(maps.first())).boundingBox())!;
			const move = (x: number) => page.mouse.move(box.x + box.width * x, box.y + box.height / 2, { steps: 8 });
			const posts: number[] = [];
			page.on('request', r => {
				if (r.method() === 'POST' && r.url().endsWith(`${path}/events`)) posts.push(r.postDataJSON().payloadJsonb.path.length);
			});
			await move(0.5);
			await page.mouse.down();
			await move(0.6);
			await close.evaluate((button: HTMLButtonElement) => button.click());
			await expect(maps).toHaveCount(1);
			expect(reads).toEqual([]);
			await expect(undo).toBeEnabled();
			expect(posts).toEqual([]);
			await move(0.7);
			await page.mouse.up();
			await expect.poll(events).toHaveLength(3);
			expect(posts).toHaveLength(1);
			expect(posts[0]).toBeGreaterThan(9);
			return;
		}
		await close.click();
		await expect(maps).toHaveCount(1);
		expect(reads).toEqual([]);
		if (action === 'Undo') {
			await expect(undo).toBeEnabled();
			await undo.click();
			await expect.poll(events).toMatchObject([{ tPosition: 0.1 }]);
			return;
		}
		let failing = false;
		if (action === 'Try again') {
			await expect(undo).toBeEnabled();
			failing = true;
			await page.route(`**${path}/events`, route => failing ? route.fulfill({ status: 503 }) : route.continue());
		}
		const first = timeline.locator('.act-col-header').first();
		await first.hover();
		await first.locator('.insert-btn').click();
		await first.locator('.insert-input').fill('Prologue');
		await first.locator('.insert-input').press('Enter');
		await expect(first).toContainText('Prologue');
		const retry = maps.getByRole('button', { name: 'Try again' });
		if (action === 'Try again') {
			await expect(retry).toBeVisible();
			failing = false;
			const read = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.ok());
			await retry.click();
			await read;
			await expect(retry).toBeHidden();
		}
		const canvas = await brush(maps);
		const saved = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'POST');
		await canvas.click();
		expect((await saved).status()).toBe(201);
		await expect(undo).toBeEnabled();
		// Idle paint reveals time zero. Scrub past the two moved edits to see all three.
		expect(await events()).toMatchObject([{ kind: 'paint_stroke', tPosition: 0 }, { tPosition: 1.1 }, { tPosition: 2.25 }]);
		await timeline.locator('.scrub-toggle').click();
		const rows = (await timeline.locator('.rows').boundingBox())!;
		await page.mouse.click(rows.x + rows.width * 0.94, rows.y + 25);
		const picture = await snapshot(page, maps, path);
		expect(picture.stateJsonb.cells).toHaveLength(2);
		expect(picture.stateJsonb.strokes).toHaveLength(1);
	});
}

for (const status of [409, 503]) {
	test(`Entity detail: refused delete (${status}) keeps the picture and Redo`, async ({ page, request }) => {
		const { maps, timeline, first, redo, events } = await openHistory(page, request, false, [0.1, 1.25], true);
		await page.route(`**/api/entities/${first.id}*`, route => route.fulfill({ status, body: 'Delete refused' }));
		const detail = page.getByRole('dialog', { name: 'First', exact: true });
		await detail.getByRole('button', { name: 'Edit', exact: true }).click();
		await detail.getByRole('button', { name: 'Delete act', exact: true }).click();
		const refused = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes(first.id));
		await detail.getByRole('button', { name: 'Delete', exact: true }).click();
		expect((await refused).status()).toBe(status);
		await expect(timeline.locator('.act-col-header')).toHaveCount(2);
		await expect(redo).toBeEnabled();
		await expect(maps.getByRole('alert')).toHaveCount(0);
		await redo.click();
		await expect.poll(events).toMatchObject([{ tPosition: 0.1 }, { tPosition: 1.25 }]);
	});
}

test('a failed history refresh preserves paint and Undo until Try again succeeds', async ({ page, request }) => {
	const { maps, timeline, redo, path, events } = await openHistory(page, request, false, [0.2, 0.6, 1]);
	await redo.click();
	await expect.poll(events).toHaveLength(3);
	await page.route(`**${path}/events`, route => route.fulfill({ status: 503 }), { times: 1 });
	// The creation receipt arrives before the siblings' updated positions.
	// Don't let that second notification recover the map before we can retry.
	const siblings = Promise.withResolvers<void>();
	await page.route('**/api/entities', async route => {
		if (route.request().method() === 'GET') await siblings.promise;
		await route.continue();
	});
	const first = timeline.locator('.act-col-header').first();
	const retry = maps.getByRole('button', { name: 'Try again' });
	try {
		await first.hover();
		await first.locator('.insert-btn').click();
		await first.locator('.insert-input').fill('Prologue');
		await first.locator('.insert-input').press('Enter');
		await expect(retry).toBeVisible();
		await expect(maps.locator('.map-loading-overlay')).toBeHidden();
		await expect(maps.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
		await retry.click();
	} finally {
		siblings.resolve();
	}
	await expect(first).toContainText('Prologue');
	await expect(retry).toBeHidden();
	const saved = await snapshot(page, maps, path);
	expect(saved.tPosition).toBe(2);
	expect(saved.stateJsonb.cells).toHaveLength(3);
});

for (const before of [2.697, 1.6]) {
	test(`paint after shortening the story at ${before} stays in the last act through append and reload`, async ({ page, request }) => {
		const { maps, timeline, redo, events, path } = await openHistory(page, request, false, [0.1, 1.25], false, true);
		await timeline.locator('.scrub-toggle').click();
		const track = timeline.locator('.rows');
		await track.click({ position: { x: await track.evaluate(el => el.clientWidth) * before / 3, y: 25 } });
		const cursor = () => timeline.locator('.playhead').getAttribute('aria-valuenow').then(Number);
		await expect.poll(cursor).toBeCloseTo(before, 1);
		const start = await cursor();
		await timeline.locator('.act-delete-btn').first().click({ force: true });
		await timeline.locator('.delete-confirm .btn-danger').click();
		await expect(timeline.locator('.act-col-header')).toHaveCount(2);
		await expect(redo).toBeDisabled();
		const expected = before > 2 ? 2 : start;
		expect.soft(await cursor()).toBe(expected);
		await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
		await maps.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
		const painted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${path}/events`));
		await maps.locator('.pixi-stage canvas').click();
		expect((await painted).status()).toBe(201);
		expect.soft((await events()).at(-1)).toMatchObject({ kind: 'paint_stroke', tPosition: expected });
		await timeline.getByRole('button', { name: 'Add act', exact: true }).click();
		await expect(timeline.locator('.act-col-header')).toHaveCount(3);
		await page.reload();
		await expect(maps.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
		const date = (await events()).at(-1).tPosition;
		expect(date).toBeLessThan(2);
		expect(date).toBeCloseTo(expected, 12);
		const saved = await snapshot(page, maps, path);
		expect(saved.tPosition).toBe(date);
		expect(saved.stateJsonb.strokes).toHaveLength(1);
	});
}

for (const slow of ['DELETE reply', 'Redo POST']) {
	test(`Timeline: a slow ${slow} cannot move Redo into the following act`, async ({ page, request }) => {
		const { maps, timeline, path, first, redo, events } = await openHistory(page, request, false, [0.1, 1.25], false, true);
		const paused = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${path}/events`));
		const slowDelete = slow === 'DELETE reply';
		await page.route(slowDelete ? `**/api/entities/${first.id}*` : `**${path}/events`, async route => {
			const result = slowDelete ? await route.fetch() : null;
			paused.resolve();
			await release.promise;
			if (result) await route.fulfill({ response: result });
			else await route.continue();
		}, { times: 1 });
		try {
			if (!slowDelete) {
				await redo.click();
				await paused.promise;
			}
			await timeline.locator('.act-delete-btn').first().click({ force: true });
			await timeline.locator('.delete-confirm .btn-danger').click();
			if (slowDelete) {
				await paused.promise;
				await redo.click();
				await response;
			} else await expect(timeline.locator('.act-col-header')).toHaveCount(2);
		} finally { release.resolve(); }
		expect((await response).status()).toBe(409);
		await expect(maps.getByRole('alert').filter({ hasText: /acts changed since/i })).toBeVisible();
		await expect(timeline.locator('.act-col-header')).toHaveCount(2);
		expect(await events()).toMatchObject([{ tPosition: -0.9 }]);
	});
}

test('a delete acknowledged mid-drag refuses one complete stroke, not a prefix', async ({ page, request }) => {
	const { maps, timeline, first, path, redo, events } = await openHistory(page, request);
	const release = Promise.withResolvers<void>();
	const committed = Promise.withResolvers<void>();
	await page.route(`**/api/entities/${first.id}*`, async route => {
		const response = await route.fetch();
		committed.resolve();
		await release.promise;
		await route.fulfill({ response });
	});
	const posts: number[] = [];
	page.on('request', req => {
		if (req.method() === 'POST' && req.url().endsWith(`${path}/events`)) posts.push(req.postDataJSON().payloadJsonb.path.length);
	});
	await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
	await maps.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
	await timeline.locator('.act-delete-btn').first().click({ force: true });
	await timeline.locator('.delete-confirm .btn-danger').click();
	await committed.promise;
	const box = (await maps.locator('.pixi-stage canvas').boundingBox())!;
	const move = (ratio: number) => page.mouse.move(box.x + box.width * ratio, box.y + box.height / 2, { steps: 8 });
	await move(0.3);
	await page.mouse.down();
	await move(0.4);
	release.resolve();
	await expect(timeline.locator('.act-col-header')).toHaveCount(1);
	await expect(redo).toBeDisabled();
	expect(posts).toEqual([]);
	await move(0.65);
	const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${path}/events`));
	await page.mouse.up();
	expect((await response).status()).toBe(409);
	await expect(maps.getByRole('alert').filter({ hasText: /Stroke failed:.*acts changed/ })).toBeVisible();
	expect(posts).toHaveLength(1);
	expect(posts[0]).toBeGreaterThan(8);
	expect(await events()).toMatchObject([{ tPosition: -0.5 }, { tPosition: 0.25 }]);
});

test('a stale snapshot from a second tab can refresh the timeline without resending the write', async ({ page, request }) => {
	const { maps, timeline, path, first, redo } = await openHistory(page, request);
	const other = await page.context().newPage();
	await other.addInitScript(userId => sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
		{ id: 'timeline', appId: 'timeline', entityId: null, x: 10, y: 10, width: 1100, height: 460, minimized: false, maximized: false, zIndex: 100 }
	] })), E2E_USER_ID);
	await other.goto('/app');
	const otherTimeline = other.getByRole('dialog', { name: 'Timeline', exact: true });
	await otherTimeline.locator('.act-delete-btn').first().click({ force: true });
	await otherTimeline.locator('.delete-confirm .btn-danger').click();
	await expect(otherTimeline.locator('.act-col-header')).toHaveCount(1);
	await other.close();
	await expect(timeline.locator('.act-col-header')).toHaveCount(2);
	await snapshot(page, maps, path, 409);
	const alert = maps.getByRole('alert').filter({ hasText: /acts changed since/i });
	await expect(alert).toBeVisible();
	await alert.getByRole('button', { name: 'Try again' }).click();
	await expect(timeline.locator('.act-col-header')).toHaveCount(1);
	await expect(timeline.locator('.act-col-header')).not.toContainText(first.name);
	await expect(redo).toBeDisabled();
	expect((await (await request.get(`${path}/anchors`)).json()).rows.filter((a: { tPosition: number }) => a.tPosition >= 0)).toEqual([]);
	expect((await snapshot(page, maps, path)).tPosition).toBe(0.25);
});

async function snapshot(page: Page, win: Locator, path: string, expected = 201) {
	await expect(win.locator('.map-loading-overlay')).toBeHidden();
	const canvas = win.locator('.pixi-stage canvas');
	await expect(canvas).toBeVisible();
	const box = (await canvas.boundingBox())!;
	await canvas.click({ button: 'right', position: { x: box.width / 2, y: box.height / 2 } });
	const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${path}/anchors`));
	await page.getByText('Snapshot world state here', { exact: true }).click();
	const result = await saved;
	expect(result.status(), await result.text()).toBe(expected);
	return result.json();
}

for (const action of ['delete', 'move', 'delete with two windows']) {
	test(`${action}: snapshot, redo and paint use the new act order in an open map`, async ({ page, request }) => {
		const { maps, timeline, path, events, redo } = await openHistory(page, request, action.includes('two'));
		const headers = timeline.locator('.act-col-header');
		const reads: string[] = [];
		page.on('response', r => {
			if (r.ok() && r.request().method() === 'GET' && r.url().includes(`${path}/`)) reads.push(new URL(r.url()).pathname);
		});
		if (action === 'move') {
			await headers.first().locator('.act-grip').press('ArrowRight');
			await expect(headers.last()).toContainText('First');
		} else {
			await headers.first().locator('.act-delete-btn').click({ force: true });
			await timeline.locator('.delete-confirm .btn-danger').click();
			await expect(headers).toHaveCount(1);
		}
		const win = maps.last();
		await expect(redo.first()).toBeDisabled();
		for (const window of await maps.all()) await expect(window.locator('.map-loading-overlay')).toBeHidden();
		expect.soft(reads).toEqual(expect.arrayContaining([`${path}/anchors`, `${path}/events`]));
		const snap = await snapshot(page, win, path);
		expect.soft(snap.tPosition).toBe(action === 'move' ? 1.5 : 0.25);
		expect.soft(snap.stateJsonb.cells.map((c: { x: number }) => c.x).sort()).toEqual([0, 1]);
		await expect(maps.getByRole('alert').filter({ hasText: /Redo cleared because the acts changed/ }).first()).toBeVisible();
		for (const button of await redo.all()) await expect(button).toBeDisabled();
		await page.keyboard.press('Control+y');
		// A brush command goes through the same queue, so it also drains any accidental redo.
		await timeline.locator('.scrub-toggle').click();
		const rows = (await timeline.locator('.rows').boundingBox())!;
		await page.mouse.click(rows.x + rows.width * 0.94, rows.y + 25);
		await expect.poll(async () => Number(await timeline.locator('.playhead').getAttribute('aria-valuenow')))
			.toBeGreaterThan(action === 'move' ? 1.5 : 0.25);
		await win.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
		await win.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
		await expect(win.getByTestId('freeform-brush-palette')).toBeVisible();
		const box = (await win.locator('.pixi-stage canvas').boundingBox())!;
		await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
		await page.mouse.up();
		await expect.poll(async () => (await events()).at(-1)?.kind).toBe('paint_stroke');
		const saved = await events();
		expect(saved).toHaveLength(3);
		await page.reload();
		await expect(win.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
		const reloaded = await snapshot(page, maps.first(), path);
		expect(reloaded.tPosition).toBe(saved.at(-1).tPosition);
		expect(reloaded.stateJsonb.cells).toEqual(snap.stateJsonb.cells);
		expect(reloaded.stateJsonb.strokes).toHaveLength(1);
	});
}

test('inserting an act drains a pending undo before reloading history', async ({ page, request }) => {
	const { maps, timeline, path, events, redo } = await openHistory(page, request);
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	await page.route(`**${path}/events/undo`, async route => {
		const response = await route.fetch();
		await held;
		await route.fulfill({ response });
	});
	const map = maps.first();
	try {
		await map.getByRole('button', { name: 'Undo', exact: true }).click();
		await expect.poll(async () => (await events()).length).toBe(1);
		const first = timeline.locator('.act-col-header').first();
		await first.hover();
		await first.locator('.insert-btn').click();
		await first.locator('.insert-input').fill('Prologue');
		await first.locator('.insert-input').press('Enter');
		await expect(first).toContainText('Prologue');
		await expect(map.locator('.map-loading-overlay')).toBeHidden();
		await expect(redo).toBeEnabled();
	} finally { release(); }
	await expect(map.locator('.map-loading-overlay')).toBeHidden();
	await expect(redo).toBeDisabled();
	expect((await snapshot(page, map, path)).tPosition).toBe(1.5);
});

test('one alert explains a refused redo and why the remaining redo was cleared', async ({ page, request }) => {
	const { maps, timeline, path, redo, events } = await openHistory(page, request);
	const undo = maps.getByRole('button', { name: 'Undo', exact: true });
	const undone = page.waitForResponse(r => r.url().endsWith(`${path}/events/undo`));
	await undo.click();
	expect(await (await undone).json()).toMatchObject([{ tPosition: 1.25 }]);
	expect((await request.post(`${path}/anchors`, { data: { tPosition: 1.25 } })).status()).toBe(201);
	await redo.click();
	const alert = maps.getByRole('alert');
	await expect(alert).toContainText(/Redo failed:.*snapshot.*Timeline/);
	await expect(redo).toBeEnabled();
	await timeline.locator('.act-delete-btn').first().click({ force: true });
	await timeline.locator('.delete-confirm .btn-danger').click();
	await expect(alert).toContainText(/Redo failed:.*snapshot.*remaining Redo entries were cleared because the acts changed/);
	await expect(redo).toBeDisabled();
	await expect(maps.locator('.map-loading-overlay')).toBeHidden();
	const saved = await events();
	expect(saved).toMatchObject([{ tPosition: -0.5 }]);
	await alert.getByRole('button').click();
	await expect(alert).toBeHidden();
	await page.reload();
	await expect(undo).toBeEnabled();
	await expect(redo).toBeDisabled();
	expect(await events()).toEqual(saved);
});

test('a refused deletion leaves the open map and its redo at the original date', async ({ page, request }) => {
	const { timeline, first, redo, events } = await openHistory(page, request);
	// Supply a stale scene list to exercise the real server refusal.
	await page.route(`**/api/entities/${first.id}*`, route => {
		const url = new URL(route.request().url());
		url.searchParams.set('expectedSceneIds', first.id);
		return route.continue({ url: url.href });
	});
	await timeline.locator('.act-delete-btn').first().click({ force: true });
	const refused = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes(first.id));
	await timeline.locator('.delete-confirm .btn-danger').click();
	expect((await refused).status()).toBe(409);
	await expect(timeline.locator('.act-col-header')).toHaveCount(2);
	await redo.click();
	await expect.poll(async () => (await events()).map((row: { tPosition: number }) => row.tPosition)).toEqual([0.5, 1.25, 1.75]);
});
