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

async function atlas(page: Page, request: APIRequestContext, fromLocation = false) {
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
	const add = (x: number) => post('/api/map-placements', { placeableId: hero.id, locationId: place.id, mapId: id, x: x / 640, y: 350 / 480 });
	const marker = await add(200);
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
	await page.addInitScript(({ userId, locationId, fromLocation }) => {
		localStorage.setItem('tutorial-dismissed', 'true');
		const frame = { y: 10, height: 730, minimized: false, maximized: false };
		sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
			{ ...frame, id: fromLocation ? `world-map-${locationId}` : 'world-map', appId: 'world-map',
				entityId: fromLocation ? locationId : null, x: 1110, width: 960, zIndex: 100 },
			{ ...frame, id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId, x: 80, width: 600, zIndex: 101 }
		] }));
	}, { userId: E2E_USER_ID, locationId: place.id, fromLocation });
	const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
	const canvas = maps.locator('.pixi-stage canvas');
	const open = () => page.getByRole('button', { name: 'Open map', exact: true }).click();
	async function start() {
		await page.goto('/app');
		await expect(canvas.first()).toBeVisible({ timeout: 15000 });
		await expect.poll(async () => (await pixels(canvas.first())).scout).toBe('icon');
	}
	return { detail, events, placements, marker, post, add, maps, canvas, start, open };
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
