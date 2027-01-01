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

async function atlas(page: Page, request: APIRequestContext, fromLocation = false, timeline = false) {
	await clearAll(request);
	async function post(url: string, data: unknown) {
		const res = await request.post(url, { data });
		expect(res.ok(), await res.text()).toBe(true);
		return res.json();
	}
	const place = await post('/api/entities', { type: 'Location', name: 'Coast' });
	const act = await post('/api/entities', { type: 'Act', name: 'Journey', position: 0 });
	if (timeline) for (const position of [0, 1]) {
		await post('/api/entities', { type: 'Scene', name: `Scene ${position}`, parentId: act.id, position });
	}
	const { id } = await post('/api/maps', { name: 'Atlas', locationId: place.id });
	const detail = `/api/maps/${id}`;
	expect((await request.patch(detail, { data: { baseImageUrl: 'about:blank', width: 640, height: 480 } })).ok()).toBe(true);
	const events = `${detail}/events`;
	const placements = `/api/map-placements?locationId=${place.id}`;
	const hero = await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
	const add = (x: number) => post('/api/map-placements', { placeableId: hero.id, locationId: place.id, mapId: id, x: x / 640, y: 350 / 480 });
	const marker = await add(200);
	if (timeline) await post('/api/intervals', { entity_id: hero.id, start_act_id: act.id, end_act_id: act.id });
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
	await page.addInitScript(({ userId, locationId, fromLocation, timeline }) => {
		localStorage.setItem('tutorial-dismissed', 'true');
		const frame = { y: 10, height: 730, minimized: false, maximized: false };
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ ...frame, id: fromLocation ? `world-map-${locationId}` : 'world-map', appId: 'world-map',
				entityId: fromLocation ? locationId : null, x: 1110, width: 960, zIndex: 100 },
			{ ...frame, id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId, x: 80, width: 600, zIndex: 101 },
			...(timeline ? [{ ...frame, id: 'timeline', appId: 'timeline', entityId: null, x: 10, y: 755, width: 1100, height: 460, zIndex: 102 }] : [])
		] }));
	}, { userId: E2E_USER_ID, locationId: place.id, fromLocation, timeline });
	const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
	const canvas = maps.locator('.pixi-stage canvas');
	const open = () => page.getByRole('button', { name: 'Open map', exact: true }).click();
	async function start() {
		await page.goto('/app');
		await expect(canvas.first()).toBeVisible({ timeout: 15000 });
		await expect.poll(async () => (await pixels(canvas.first())).scout).toBe('icon');
	}
	return { id, detail, events, placements, marker, post, add, maps, canvas, start, open };
}

for (const change of ['unchanged', 'another marker', 'moved', 'removed']) {
	test(`Move while refreshing: ${change}`, async ({ page, request }) => {
		const { placements, marker, events, add, maps, canvas, start, open } = await atlas(page, request, true);
		await start();
		const url = `/api/map-placements/${marker.id}`;
		if (change === 'another marker') await add(490);
		if (change === 'moved') expect((await request.patch(url, { data: { x: 490 / 640 } })).ok()).toBe(true);
		if (change === 'removed') expect((await request.delete(url)).ok()).toBe(true);
		const hold = Promise.withResolvers<void>();
		await page.route(u => u.pathname + u.search === placements, async route => {
			const response = await route.fetch();
			await hold.promise;
			await route.fulfill({ response });
		}, { times: 1 });
		const fresh = page.waitForResponse(r => r.url().endsWith(placements));
		await open();
		await maps.getByTestId('map-tool-selector').getByText('Move', { exact: true }).click();
		const box = (await canvas.boundingBox())!;
		const x = box.x + box.width * 200 / 640, y = box.y + box.height * 350 / 480;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 62, y, { steps: 8 });
		hold.resolve();
		await (await fresh).finished();
		await pixels(canvas);
		await pixels(canvas);
		await page.mouse.move(x + 105, y, { steps: 6 });
		await page.mouse.up();
		const moves = async () => (await (await request.get(events)).json()).rows.filter((e: { kind: string }) => e.kind === 'move_entity');
		if (change === 'moved' || change === 'removed') {
			await expect(maps.getByRole('alert')).toContainText('moved or removed');
			expect(await moves()).toHaveLength(0);
		} else {
			await expect.poll(moves).toHaveLength(1);
			expect((await moves())[0].payloadJsonb.position.x).toBeCloseTo(305 / 640, 2);
		}
		await expect.poll(() => pixels(canvas)).toMatchObject({ scout: 'blank',
			other: change === 'another marker' || change === 'moved' ? 'icon' : 'blank' });
		if (change === 'moved') {
			const now = (await canvas.boundingBox())!;
			await page.mouse.move(now.x + now.width * 490 / 640, now.y + now.height * 350 / 480);
			await page.mouse.down();
			await page.mouse.move(now.x + now.width / 2, now.y + now.height / 2, { steps: 5 });
			await page.mouse.up();
			await expect.poll(moves).toHaveLength(1);
			await expect(maps.getByText(/Move cancelled because/)).not.toBeVisible();
		}
	});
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

// Start every cancellation with a real Redo, except when the previous move
// itself is being undone or refused. Check the wire, storage and picture separately.
const interruptions = ['Escape', 'Control+z', 'Control+y', 'ArrowRight', 'Enter', 'tool', 'scene',
	'playback', 'hide', 'delete', 'switch', 'Minimize', 'Close', 'outside', 'refusal', 'refresh', 'another', 'ordinary'];
for (const before of ['plain', 'click', 'nudge']) {
	for (const action of interruptions) {
		test(`Drag matrix: ${before} / ${action}`, async ({ page, request }) => {
			const timeline = action === 'scene' || action === 'playback';
			const second = ['delete', 'refresh', 'another'].includes(action);
			const { id, events, placements, marker, post, maps, canvas, start, open } = await atlas(page, request, !second, timeline);
			const spare = action === 'switch' && await post('/api/maps', { name: 'Spare' });
			await page.addInitScript(() => {
				globalThis.__PIXI_APP_INIT__ = app => {
					if ('stage' in app && app.canvas instanceof HTMLCanvasElement) {
						Object.defineProperty(app.canvas, 'panX', { get: () => app.stage.children[0]?.x });
					}
				};
			});
			await start();
			const win = maps.first(), surface = canvas.first();
			const button = (name: string) => win.getByRole('button', { name, exact: true });
			const tool = (name: string) => win.getByTestId('map-tool-selector').getByText(name, { exact: true });
			const picker = win.getByLabel('Active map');
			const spot = page.locator('.scrub-pos');
			const play = page.locator('.window[aria-label="Story Player"] .play-btn');
			const activate = (el: Locator) => el.evaluate((b: HTMLElement) => b.click());
			const held = Promise.withResolvers<void>();
			const prior = action === 'Control+z' || action === 'refusal';
			if (action === 'refusal') await page.route(`**${events}`, async route => {
				await held.promise;
				await route.fulfill({ status: 400, json: { message: 'Move refused' } });
			}, { times: 1 });
			await tool('Move').click();
			const { x, y, grab, drawn, moves } = await dragFixture(page, request, surface, events);
			await grab(200, 310);
			await page.mouse.up();
			await expect.poll(() => drawn(310)).toBe(true);
			if (action !== 'refusal') await expect.poll(moves).toEqual([expect.closeTo(310, -1)]);
			if (!prior) {
				await button('Undo').click();
				await expect(button('Redo')).toBeEnabled();
				await expect.poll(() => drawn(200)).toBe(true);
			}
			if (timeline) {
				await page.locator('.scrub-toggle').click();
				await expect(spot).toBeVisible();
				await tool('Move').click();
				await expect.poll(() => drawn(200)).toBe(true);
			}
			let reply: Promise<unknown> | undefined;
			if (action === 'refresh' || action === 'another') {
				if (action === 'another') {
					const pal = await post('/api/entities', { type: 'Character', name: 'Guide' });
					await post('/api/map-placements', { placeableId: pal.id, locationId: marker.locationId, mapId: marker.mapId, x: 0.1, y: 0.5 });
				}
				await page.route(u => u.pathname + u.search === placements, async route => {
					const response = await route.fetch();
					await held.promise;
					await route.fulfill({ response });
				}, { times: 1 });
				reply = page.waitForResponse(r => r.url().endsWith(placements)).then(r => r.finished());
				await open();
				await expect(canvas).toHaveCount(2);
				await tool('Move').click();
			} else if (action === 'delete') {
				await open();
				await expect(canvas).toHaveCount(2);
				await expect.poll(async () => (await pixels(canvas.last())).scout).toBe('icon');
				const url = `/api/map-placements/${marker.id}`;
				await page.route(`**${url}`, async route => { await held.promise; await route.continue(); });
				reply = page.waitForResponse(r => r.url().endsWith(url)).then(r => r.finished());
				const other = (await canvas.last().boundingBox())!;
				await canvas.last().click({ button: 'right', position: { x: other.width * 200 / 640, y: other.height * 350 / 480 } });
				await page.getByText('Delete placement', { exact: true }).click();
				await tool('Move').click();
			} else if (action === 'refusal') reply = page.waitForResponse(r => r.status() === 400).then(r => r.finished());

			let from = prior ? 310 : 200;
			if (before !== 'plain') {
				await page.mouse.click(x(from), y);
				await expect(win.locator('.map-move-keyboard')).toContainText('Nudging');
				if (before === 'nudge') {
					await page.keyboard.press('Shift+ArrowRight');
					from += 64;
					await expect.poll(() => drawn(from)).toBe(true);
				}
			}
			const sent: string[] = [];
			page.on('request', req => {
				if (req.method() === 'POST' && req.url().includes('/events')) sent.push(req.url().split('/').pop()!);
			});
			await grab(from, 420);
			await expect.poll(() => drawn(420)).toBe(true);
			await expect(win.locator('.map-move-keyboard')).not.toContainText('Nudging');
			if (reply) {
				held.resolve();
				await reply;
			} else if (action === 'tool') await activate(tool('Select'));
			else if (action === 'scene') {
				const old = await spot.textContent();
				await page.locator('.window[aria-label="Timeline"] .rows').evaluate(el => {
					el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: el.getBoundingClientRect().right - 50 }));
				});
				await expect(spot).not.toHaveText(old!);
			} else if (action === 'playback') {
				const old = await spot.textContent();
				await page.getByLabel('Playback speed').selectOption('0.5');
				await activate(play);
				await expect(spot).not.toHaveText(old!);
			} else if (action === 'hide') await activate(win.locator('.layer-row', { hasText: 'Placements' }).locator('input'));
			else if (action === 'switch') await picker.selectOption(spare.id);
			else if (action === 'Close' || action === 'Minimize') {
				await activate(button(action));
				await expect(surface).not.toBeVisible();
			} else if (action !== 'ordinary' && action !== 'outside') {
				await page.keyboard.press(action);
				if (action === 'Control+z') await expect(button('Redo')).toBeEnabled();
				if (action === 'Control+y') await expect.poll(moves).toHaveLength(1);
			}
			await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
			await page.mouse.move(x(action === 'outside' ? -25 : 490), y, { steps: 5 });
			await page.mouse.up();
			if (action === 'Close' || action === 'Minimize') await open();
			if (action === 'switch') await picker.selectOption(id);
			if (action === 'playback' && await play.getAttribute('aria-label') === 'Pause') await activate(play);
			await expect(surface).toBeVisible();
			const target = action === 'outside' ? 0 : action === 'Control+y' ? 310 :
				['ArrowRight', 'Enter', 'ordinary', 'refresh', 'another'].includes(action) ? 490 : null;
			await expect.poll(moves).toEqual(target === null ? [] : [expect.closeTo(target, -1)]);
			const keepRedo = target === null && !['Close', 'Minimize', 'refusal'].includes(action);
			await expect.poll(() => button('Redo').isEnabled()).toBe(keepRedo);
			const points = [0, 200, 264, 310, 374, 490];
			await expect.poll(() => Promise.all(points.map(drawn))).toEqual(
				points.map(at => !['hide', 'delete'].includes(action) && at === (target ?? 200))
			);
			const warning = win.getByText(/Move cancelled because/);
			if (['Control+z', 'Control+y', 'delete'].includes(action)) await expect(warning).toBeVisible();
			else if (action !== 'refusal') await expect(warning).not.toBeVisible();

			// A stranded viewport drag lock prevents even a pan over empty ground.
			const pan = () => surface.evaluate(el => Reflect.get(el, 'panX'));
			const startX = await pan();
			const rect = (await surface.boundingBox())!;
			await page.mouse.move(rect.x + 120, rect.y + 80);
			await page.mouse.down();
			await page.mouse.move(rect.x + 180, rect.y + 80, { steps: 5 });
			await page.mouse.up();
			expect(Math.abs(await pan() - startX)).toBeGreaterThan(20);
			expect(sent).toEqual(action === 'Control+z' ? ['undo'] : target === null ? [] : ['events']);
		});
	}
}

// A later drop waits in the write queue, but the next grab must hit it immediately.
for (const alternating of [false, true]) {
	for (const timing of ['500ms', '3000ms', 'open', 'reply during', 'refuse during', 'refuse after', 'undo']) {
		test(`Drag matrix pending: ${alternating ? 'two' : 'one'} / ${timing}`, async ({ page, request }) => {
			const { events, marker, post, maps, canvas, start, open } = await atlas(page, request);
			if (alternating) {
				const pal = await post('/api/entities', { type: 'Character', name: 'Guide', data: { style: { icon: '/scout.png' } } });
				await post('/api/map-placements', { placeableId: pal.id, mapId: marker.mapId, locationId: marker.locationId,
					x: 100 / 640, y: 350 / 480 });
			}
			await start();
			const win = maps.first(), surface = canvas.first();
			const move = win.getByTestId('map-tool-selector').getByText('Move', { exact: true });
			await move.click();
			const { grab, drawn, moves } = await dragFixture(page, request, surface, events);
			const refuse = timing.startsWith('refuse'), during = timing.endsWith('during');
			const held = Promise.withResolvers<void>();
			const first = page.waitForResponse(r => r.url().endsWith(events) && r.request().method() === 'POST');
			await page.route(`**${events}`, async route => {
				const response = refuse ? null : await route.fetch();
				if (timing.endsWith('ms')) await new Promise(resolve => setTimeout(resolve, parseInt(timing)));
				else await held.promise;
				if (response) await route.fulfill({ response });
				else await route.fulfill({ status: 400, json: { message: 'Move refused' } });
			}, { times: 1 });
			const undo = timing === 'undo';
			const triple = timing.endsWith('ms') || timing === 'open';
			try {
				await grab(200, 310);
				await page.mouse.up();
				await expect.poll(() => drawn(310)).toBe(true);
				if (triple) await page.waitForTimeout(100);
				if (timing === 'open') {
					await open();
					await expect(canvas).toHaveCount(2);
					await move.click();
				}
				if (!undo || alternating) {
					await grab(alternating ? 100 : 310, 370);
					if (during) {
						held.resolve();
						await (await first).finished();
						if (refuse) await expect(win.getByRole('alert')).toContainText('Move refused');
						else await expect(win.locator('.map-move-announcer')).toContainText('Moved');
						expect.soft(await drawn(refuse && !alternating ? 200 : 370)).toBe(true);
					}
					// The refusal banner resizes the canvas during the grab.
					const now = (await surface.boundingBox())!;
					await page.mouse.move(now.x + now.width * 410 / 640, now.y + now.height * 350 / 480);
					await page.mouse.up();
					if (triple) await page.waitForTimeout(100); // writer’s pace, not a wait for the reply
					if (!during) expect.soft(await drawn(410)).toBe(true);
					if (alternating && !during) expect.soft(await drawn(310)).toBe(true);
				}
				if (triple) {
					await grab(alternating ? 310 : 410, 490);
					await page.mouse.up();
					expect.soft(await drawn(490)).toBe(true);
				}
				if (undo) await page.keyboard.press('Control+z');
			} finally { held.resolve(); }
			await (await first).finished();
			const stored = triple ? [310, 410, 490] : undo ? (alternating ? [310] : []) :
				refuse ? (during && !alternating ? [] : [410]) : [310, 410];
			await expect.poll(moves).toEqual(stored.map(at => expect.closeTo(at, -1)));
			if (undo) await expect(win.getByRole('button', { name: 'Redo', exact: true })).toBeEnabled();
			const scout = triple ? 490 : alternating ? (refuse ? 200 : 310) : stored.at(-1) ?? 200;
			await expect.poll(() => drawn(scout)).toBe(true);
			if (alternating) await expect.poll(() => drawn(undo ? 100 : 410)).toBe(true);
			if (refuse) await expect(win.getByRole('alert')).toContainText('Move refused');
			if (!refuse || alternating || !during) await expect(win.getByText(/Move cancelled because/)).not.toBeVisible();
		});
	}
}