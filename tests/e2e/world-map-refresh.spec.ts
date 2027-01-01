import { expect, test, type Locator, type Page, type APIRequestContext } from '@playwright/test';
import postgres from 'postgres';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS, E2E_USER_ID } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS, viewport: { width: 2080, height: 1340 } });

// Read the live drawing buffer after Pixi's frame, not the window chrome or a brush preview.
async function pixels(canvas: Locator) {
	return canvas.evaluate(async (source: HTMLCanvasElement) => {
		await new Promise<number>(resolve => requestAnimationFrame(resolve));
		const copy = document.createElement('canvas');
		copy.width = source.width;
		copy.height = source.height;
		const ctx = copy.getContext('2d')!;
		ctx.drawImage(source, 0, 0);
		function color(x: number, y: number) {
			const [r, g, b, a] = ctx.getImageData(x, y, 1, 1).data;
			return a && g > 180 && r < 80 ? 'grass' : a && b > 180 ? 'sea' : a && r > 180 ? 'icon' : 'blank';
		}
		return { old: color(150, 110), paint: color(310, 230), scout: color(200, 350), other: color(490, 350) };
	});
}

async function atlas(page: Page, request: APIRequestContext, fromLocation = false, compact = false) {
	await clearAll(request);
	async function post(url: string, data: unknown) {
		const res = await request.post(url, { data });
		expect(res.ok(), await res.text()).toBe(true);
		return res.json();
	}
	const place = await post('/api/entities', { type: 'Location', name: 'Coast' });
	await post('/api/entities', { type: 'Act', name: 'Journey', position: 0 });
	const { id } = await post('/api/maps', { name: 'Atlas', locationId: place.id });
	const detail = `/api/maps/${id}`;
	expect((await request.patch(detail, { data: { baseImageUrl: 'about:blank', width: 640, height: 480 } })).ok()).toBe(true);
	const events = `${detail}/events`;
	const placements = `/api/map-placements?locationId=${place.id}`;
	const hero = await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
	await post('/api/map-placements', { placeableId: hero.id, locationId: place.id, mapId: id, x: 200 / 640, y: 350 / 480 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	for (const [name, color] of [['grass_01_tile_256_01', 'lime'], ['scout', 'red']]) {
		const png = await page.evaluate(fill => {
			const c = document.createElement('canvas');
			c.width = c.height = 32;
			const ctx = c.getContext('2d')!;
			ctx.fillStyle = fill;
			ctx.fillRect(0, 0, 32, 32);
			return c.toDataURL().split(',')[1];
		}, color);
		await page.route(`**/${name}.png`, route => route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') }));
	}
	await page.addInitScript(({ userId, locationId, fromLocation, compact }) => {
		localStorage.setItem('tutorial-dismissed', 'true');
		const frame = { y: 10, height: 730, minimized: false, maximized: false };
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ ...frame, id: fromLocation ? `world-map-${locationId}` : 'world-map', appId: 'world-map',
				entityId: fromLocation ? locationId : null, x: 1110, width: compact ? 435 : 960, height: compact ? 415 : 730, zIndex: 100 },
			{ ...frame, id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId, x: 80, width: 600, zIndex: 101 }
		] }));
	}, { userId: E2E_USER_ID, locationId: place.id, fromLocation, compact });
	const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
	const canvas = maps.locator('.pixi-stage canvas');
	const open = () => page.getByRole('button', { name: 'Open map', exact: true }).click();
	async function start() {
		await page.goto('/app');
		await expect(canvas.first()).toBeVisible({ timeout: 15000 });
		await expect.poll(async () => (await pixels(canvas.first())).scout).toBe('icon');
	}
	return { id, detail, events, placements, post, maps, canvas, start, open };
}

for (const change of ['stroke', 'Undo', 'blank snapshot', 'lost checkpoint refresh', 'Try again']) {
	test(`A fresh history after ${change}`, async ({ page, request }) => {
		const { detail, events, maps, canvas, start, post, open } = await atlas(page, request);
		const anchors = `${detail}/anchors`;
		const stroke = (x: number, y: number) => post(events, { tPosition: 0, kind: 'paint_stroke', payloadJsonb: {
			path: [{ x: x - 0.05, y }, { x: x + 0.05, y }],
			brushSize: 0.04, softness: 0.5, mode: 'fill', textureKey: 'Grass'
		} });
		const latest = await stroke(0.25, 110 / 480);
		const checkpoint = change === 'lost checkpoint refresh' || change === 'Try again';
		if (checkpoint) {
			// Seed the automatic checkpoint with the server's own projection. The
			// socket test driver doesn't reliably run the automatic checkpoint job.
			const snapshot = await post(anchors, { tPosition: 0 });
			expect(snapshot.stateJsonb.strokes).toHaveLength(1);
			const url = process.env.DATABASE_URL!;
			if (process.env.BETWIXT_E2E_PGLITE !== '1' || new URL(url).hostname !== '127.0.0.1') throw Error('Expected local PGlite');
			const sql = postgres(url, { max: 1, prepare: false });
			try {
				expect(await sql`UPDATE map_anchors SET is_synthetic = true WHERE id = ${snapshot.id} RETURNING id`).toHaveLength(1);
			} finally { await sql.end(); }
		}
		await start();
		await expect.poll(() => pixels(canvas)).toMatchObject({ old: 'grass', paint: 'blank' });
		const warning = maps.getByRole('alert').filter({ hasText: 'The map could not be refreshed.' });
		if (checkpoint) {
			await page.route(`**${anchors}`, route => route.abort(), { times: 1 });
			const failed = page.waitForEvent('requestfailed', r => r.url().endsWith(anchors));
			await maps.getByRole('button', { name: 'Undo', exact: true }).click();
			await failed;
			expect((await (await request.get(events)).json()).rows).toHaveLength(0);
			expect((await (await request.get(anchors)).json()).rows.some((a: { isSynthetic: boolean }) => a.isSynthetic)).toBe(false);
			await expect.soft(warning).toHaveCount(1);
		} else if (change === 'stroke') await stroke(0.5, 230 / 480);
		else if (change === 'Undo') await post(`${events}/undo`, { eventId: latest.id });
		else await post(anchors, { tPosition: 1, stateJsonb: { regions: [], artifacts: [], chains: [], cells: [], strokes: [] } });

		if (change === 'Try again') await warning.getByRole('button', { name: 'Try again' }).click({ timeout: 5000 });
		else {
			await open();
			await expect(canvas).toHaveCount(2);
		}
		const expected = change === 'stroke' ? 'grass' : 'blank';
		for (const view of await canvas.all()) await expect.poll(() => pixels(view)).toMatchObject({ old: expected, paint: expected });
		await expect(warning).toHaveCount(0);
	});
}

for (const overlap of [true, false]) {
	test(`Count map reads: ${overlap ? 'overlapping' : 'separate'} openings and reselect`, async ({ page, request }) => {
		const { detail, events, placements, maps, canvas, start, open } = await atlas(page, request);
		const id = detail.split('/').pop()!;
		const paths = [`${detail}/anchors`, events, detail, `/api/world-map-layer-prefs?worldMapId=${id}`, placements];
		const counts = paths.map(() => 0);
		const held = Promise.withResolvers<void>();
		await page.route(u => paths.includes(u.pathname + u.search), async route => {
			const u = new URL(route.request().url());
			const index = paths.indexOf(u.pathname + u.search);
			counts[index]++;
			if (overlap || index < 2 && counts[index] > 1) await held.promise;
			await route.continue();
		});
		const first = start();
		try {
			await expect.poll(() => counts.slice(), { timeout: 15000 }).toEqual([1, 1, 1, 1, 1]);
			if (!overlap) await first;
			await open();
			await expect(maps).toHaveCount(2);
			if (!overlap) {
				await expect(canvas).toHaveCount(2);
				for (const view of await canvas.all()) await expect.poll(() => pixels(view)).toMatchObject({ scout: 'icon' });
				await expect(maps.locator('.map-loading-overlay')).toHaveCount(0);
				for (const win of await maps.all()) await expect(win.getByRole('button', { name: 'Draw region' })).toBeEnabled();
			}
		} finally { held.resolve(); }
		await first;
		await page.waitForLoadState('networkidle');
		const n = overlap ? 1 : 2;
		expect(counts).toEqual([n, n, n, n, n]);
		await maps.first().getByLabel('Active map').selectOption(id);
		await expect.poll(() => counts.slice()).toEqual([n, n, n + 1, n + 1, n + 1]);
	});
}

async function dragFixture(page: Page, request: APIRequestContext, surface: Locator, events: string) {
	const box = (await surface.boundingBox())!;
	const x = (px: number) => box.x + box.width * px / 640;
	const y = box.y + box.height * 350 / 480;
	async function grab(from: number, to: number) {
		await page.mouse.move(x(from), y);
		await page.mouse.down();
		await page.mouse.move(x(to), y, { steps: 5 });
	}
	const drawn = (x: number) => surface.evaluate(async (c: HTMLCanvasElement, at) => {
		await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		const ctx = document.createElement('canvas').getContext('2d')!;
		ctx.drawImage(c, -at, -350);
		const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
		return r > 180 && g < 80 && b < 80;
	}, x);
	const moves = async () => (await (await request.get(events)).json()).rows
		.filter((e: { kind: string }) => e.kind === 'move_entity')
		.map((e: { payloadJsonb: { position: { x: number } } }) => Math.round(640 * e.payloadJsonb.position.x));
	return { x, y, grab, drawn, moves };
}

for (const action of ['Escape after click', 'Undo prior move', 'Undo stroke', 'second click at 435x415']) {
	test(`Scout: ${action} keeps Redo`, async ({ page, request }) => {
		const compact = action.startsWith('second');
		const { events, post, maps, canvas, start } = await atlas(page, request, false, compact);
		const prior = action === 'Undo prior move';
		if (!prior) await post(events, { tPosition: 0, kind: 'paint_stroke', payloadJsonb: {
			path: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.2 }],
			brushSize: 0.04, softness: 0.5, mode: 'fill', textureKey: 'Grass'
		} });
		await start();
		const button = (name: string) => maps.getByRole('button', { name, exact: true });
		if (compact || action.startsWith('Escape')) {
			await button('Undo').click();
			await expect(button('Redo')).toBeEnabled();
		}
		await maps.getByTestId('map-tool-selector').getByText('Move', { exact: true }).click();
		const { x, y, drawn, grab } = await dragFixture(page, request, canvas, events);
		if (prior) {
			await grab(200, 310);
			await page.mouse.up();
			await expect(maps.locator('.map-move-announcer')).toContainText('Moved');
		}
		const from = prior ? 310 : 200;
		await expect.poll(() => drawn(from)).toBe(true);
		let writes = 0;
		page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith(events)) writes++; });
		if (action !== 'Undo stroke') {
			await page.mouse.click(x(from), y);
			await expect(maps.locator('.map-move-keyboard')).toContainText('Nudging');
		}
		// The hint can wrap. Measure again, then hold the pointer still through layout.
		const drag = await dragFixture(page, request, canvas, events);
		if (compact) {
			await page.mouse.move(drag.x(from), drag.y);
			await page.mouse.down();
			await drawn(from);
		} else {
			await drag.grab(from, 490);
			expect(await drawn(490)).toBe(true);
			await page.keyboard.press(prior || action === 'Undo stroke' ? 'Control+z' : 'Escape');
			await expect(button('Redo')).toBeEnabled();
		}
		await page.mouse.up();
		await drawn(from);
		expect(writes).toBe(0);
		expect((await (await request.get(events)).json()).rows).toHaveLength(0);
		await expect(button('Redo')).toBeEnabled();
		await button('Redo').click();
		await expect.poll(async () => (await (await request.get(events)).json()).rows[0]?.kind)
			.toBe(prior ? 'move_entity' : 'paint_stroke');
	});
}

for (const via of [300, 600, 1000, 3000, 'second window', 'switch', 'dock']) {
	test(`Scout: equal refresh during drag via ${via}`, async ({ page, request }) => {
		const here = typeof via === 'number';
		const { id, post, placements, events, maps, canvas, start, open } = await atlas(page, request, here);
		await start();
		const spare = via === 'switch' && await post('/api/maps', { name: 'Spare' });
		const picker = maps.last().getByLabel('Active map');
		if (spare || via === 'dock') {
			await open();
			await expect(canvas).toHaveCount(2);
			await expect.poll(async () => (await pixels(canvas.last())).scout).toBe('icon');
			if (spare) {
				await picker.selectOption(spare.id);
				await expect(picker).toHaveValue(spare.id);
			} else {
				await maps.last().getByRole('button', { name: 'Minimize', exact: true }).click();
				await expect(canvas).toHaveCount(1);
			}
		}
		const win = maps.first();
		const move = win.getByTestId('map-tool-selector').getByText('Move', { exact: true });
		await move.click();
		const { grab, moves, drawn } = await dragFixture(page, request, canvas.first(), events);
		if (!here) {
			// A projected position exercises the non-empty marker overrides on a full join.
			await grab(200, 310);
			await page.mouse.up();
			await expect(win.locator('.map-move-announcer')).toContainText('Moved');
		}
		const hold = Promise.withResolvers<void>();
		const replies: Promise<unknown>[] = [];
		await page.route('**/api/**', async route => {
			const req = route.request();
			if (req.method() !== 'GET' || (here && !req.url().endsWith(placements))) return route.continue();
			replies.push(req.response().then(r => r?.finished()));
			await hold.promise;
			await route.continue();
		});
		const fresh = page.waitForResponse(r => r.url().endsWith(placements));
		if (spare) await picker.selectOption(id);
		else if (via === 'dock') {
			await page.getByTitle('World Map', { exact: true }).hover();
			await page.locator('.picker-item.minimized').click();
		} else await open();
		await move.click();
		await grab(here ? 200 : 310, 490);
		if (here) await page.waitForTimeout(via); // reproduce the delayed reply during the grab
		hold.resolve();
		await (await fresh).finished();
		await Promise.all(replies);
		expect(await drawn(490)).toBe(true);
		await page.mouse.up();
		const expected = here ? [490] : [310, 490];
		await expect.poll(moves).toEqual(expected.map(at => expect.closeTo(at, -1)));
	});
}

for (const count of [3, 5]) {
	test(`Scout: ${count} quick drags before a slow reply`, async ({ page, request }) => {
		const { events, placements, maps, canvas, start, open } = await atlas(page, request);
		await start();
		const move = maps.first().getByTestId('map-tool-selector').getByText('Move', { exact: true });
		await move.click();
		const { grab, drawn, moves } = await dragFixture(page, request, canvas.first(), events);
		const hold = Promise.withResolvers<void>();
		await page.route(`**${events}`, async route => {
			const response = await route.fetch();
			await hold.promise;
			await route.fulfill({ response });
		}, { times: 1 });
		const targets = [270, 340, 410, 480, 550].slice(0, count);
		const refresh = Promise.withResolvers<void>();
		try {
			for (const to of targets) {
				await grab(to - 70, to);
				if (count === 5 && to === 340) {
					const fresh = page.waitForResponse(r => r.url().endsWith(placements));
					refresh.resolve(); // unchanged GET during drag two; move one still awaits its reply
					await (await fresh).finished();
					expect(await drawn(to)).toBe(true);
				}
				await page.mouse.up();
				if (count === 5 && to === 270) {
					await page.route(r => r.pathname + r.search === placements, async route => {
						await refresh.promise;
						await route.continue();
					}, { times: 1 });
					await open();
					await move.click();
				}
				await page.waitForTimeout(100); // writer's pace, not waiting for the reply
				expect.soft(await drawn(to)).toBe(true);
			}
		} finally { refresh.resolve(); hold.resolve(); }
		await expect.poll(moves).toEqual(targets.map(at => expect.closeTo(at, -1)));
		await expect.poll(() => drawn(targets[count - 1])).toBe(true);
	});
}
