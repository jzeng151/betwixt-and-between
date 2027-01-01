import { expect, test, type Locator } from '@playwright/test';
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
		return { old: color(150, 110), paint: color(310, 230), again: color(410, 230), background: color(50, 50),
			tile: color(90, 90), symbol: color(490, 350), scout: color(200, 350) };
	});
}

const retry = ['retry events', 'retry anchors', 'retry markers', 'retry layers', 'retry regions'];
const reopen = ['markers', 'regions', 'layers'].flatMap(part => [`join ${part}`, `reselect ${part}`]);
const refresh = ['regions', 'layers', 'markers'].flatMap(part => [`refresh join ${part}`, `refresh switch ${part}`, `refresh auto ${part}`])
	.concat('refresh committed regions', 'refresh unavailable regions');
const away = [...refresh, 'refresh picture', 'Undo then switch', 'snapshot then close', 'keep Redo', 'keep paint time', 'slow marker deletion'];
for (const action of [...retry, ...reopen, ...away, 'restore both', 'two placements', 'same scene', 'delete shared map', 'different maps', 'Undo beside a blank map', 'same map', 'close first', 'shared textures', 'reopen', 'minimize', 'during init', 'offline return', 'return with queued Undo']) {
	test(`map canvas still paints: ${action}`, async ({ page, request }) => {
		await clearAll(request);
		async function post(url: string, data: unknown) {
			const res = await request.post(url, { data });
			expect(res.ok(), await res.text()).toBe(true);
			return res.json();
		}
		const shared = action === 'shared textures';
		const place = await post('/api/entities', { type: 'Location', name: 'Coast' });
		async function makeMap(name: string, locationId: string | null) {
			const { id } = await post('/api/maps', { name, locationId });
			expect((await request.patch(`/api/maps/${id}`, { data: {
				baseImageUrl: shared ? '/sea.png' : 'about:blank', width: 640, height: 480
			} })).ok()).toBe(true);
			return id;
		}
		const restore = action === 'restore both';
		const scene = action === 'same scene';
		const markers = action === 'two placements' || scene;
		const distinct = restore || markers || action === 'different maps' || action === 'Undo beside a blank map';
		const second = action.includes('return') || distinct ? await makeMap('Second', place.id) : null;
		const home = markers ? await post('/api/entities', { type: 'Location', name: 'Village' }) : null;
		const id = await makeMap('Atlas', home?.id ?? (second ? null : place.id));
		const recovery = reopen.includes(action), leaving = away.includes(action);
		const spare = recovery || leaving || action.endsWith('events') || action.endsWith('anchors') || action === 'delete shared map' ? await makeMap('Spare', null) : null;
		const placements = `/api/map-placements?locationId=${place.id}`;
		if (action.endsWith('markers') || action === 'refresh picture' || action === 'slow marker deletion') {
			const hero = await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
			await post('/api/map-placements', { placeableId: hero.id, locationId: place.id, mapId: id, x: 200 / 640, y: 350 / 480 });
		}
		if (action === 'retry regions') {
			const village = await post('/api/entities', { type: 'Location', name: 'Village' });
			await post(`/api/maps/${id}/regions`, { locationId: village.id, polygon: [[80,160],[80,480],[400,480],[400,160]] });
		}
		if (action === 'retry layers') expect((await request.patch('/api/world-map-layer-prefs', {
			data: { worldMapId: id, layerKey: 'grid', visible: 0 }
		})).ok()).toBe(true);
		if (refresh.includes(action) && action.endsWith('regions')) {
			const village = await post('/api/entities', { type: 'Location', name: 'Village' });
			const act = await post('/api/entities', { type: 'Act', name: 'Journey', position: 0 });
			await post('/api/intervals', { entityId: village.id, startActId: act.id, endActId: act.id });
			for (const [left, right] of [[160, 480], [490, 635]]) {
				await post(`/api/maps/${id}/regions`, { locationId: village.id, polygon: [[80,left],[80,right],[400,right],[400,left]] });
			}
		}
		if (action === 'keep paint time') await post('/api/entities', { type: 'Act', name: 'Journey', position: 0 });
		if (recovery || leaving || retry.includes(action)) await page.emulateMedia({ reducedMotion: 'reduce' });
		if (action === 'same map') await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
		if (home) {
			const hero = await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
			const bounds = {};
			if (scene) {
				const act = await post('/api/entities', { type: 'Act', name: 'Journey', position: 0 });
				const first = await post('/api/entities', { type: 'Scene', parentId: act.id, name: 'Arrival', position: 0 });
				await post('/api/intervals', { entity_id: hero.id, start_act_id: act.id, end_act_id: act.id });
				Object.assign(bounds, { startActId: act.id, endActId: act.id, startSceneId: first.id, endSceneId: first.id });
			}
			await post('/api/map-placements', { ...bounds, placeableId: hero.id, locationId: home.id, mapId: id, x: 200 / 640, y: 350 / 480 });
			await post('/api/map-placements', { ...bounds, placeableId: hero.id, locationId: place.id, mapId: second, x: 490 / 640, y: 350 / 480 });
		}
		if (action.includes('return')) {
			await page.emulateMedia({ reducedMotion: 'reduce' });
			await post(`/api/maps/${second}/events`, { tPosition: 0, kind: 'paint_cells', payloadJsonb: { cells: [{ x: 4, y: 4, biome: 'Grass' }] } });
		}
		const events = `/api/maps/${id}/events`;
		await post(events, { tPosition: 0, kind: 'paint_stroke', payloadJsonb: {
			path: [{ x: 0.2, y: 110 / 480 }, { x: 0.3, y: 110 / 480 }],
			brushSize: 0.04, softness: 0.5, mode: 'fill', textureKey: 'Grass'
		} });
		if (shared) {
			await post(events, { tPosition: 0, kind: 'paint_cells', payloadJsonb: { cells: [{ x: 4, y: 4, biome: 'Grass' }] } });
			const hero = await post('/api/entities', { type: 'Character', name: 'Scout', data: { style: { icon: '/scout.png' } } });
			await post('/api/map-placements', { placeableId: hero.id, locationId: place.id, mapId: id, x: 490 / 640, y: 350 / 480 });
		}
		// Distinct solid PNGs make the real sprite, tile and brush paths observable even without the licensed pack.
		for (const [name, color] of [['grass_01_tile_256_01', 'lime'], ['sea', 'blue'], ['scout', 'red']]) {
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
		const target = spare ? { id } : undefined;
		const anchors = `/api/maps/${id}/anchors`;
		if (action === 'keep paint time') await post(anchors, { tPosition: 1 });
		const attempts = action.startsWith('join') ? 1 : 2;
		let calls = 0;
		if (recovery) {
			const path = action.endsWith('markers') ? placements : action.endsWith('regions') ? `/api/maps/${id}` : `/api/world-map-layer-prefs?worldMapId=${id}`;
			await page.route(url => url.pathname + url.search === path, route =>
				++calls <= attempts ? route.fulfill({ status: 503, json: {} }) : route.continue());
		}
		const reads: string[] = [];
		page.on('request', r => {
			if (r.method() === 'GET' && (r.url().endsWith(events) || r.url().endsWith(`/maps/${id}/anchors`))) reads.push(r.url());
		});
		await page.addInitScript(({ userId, locationId, restore, target, scene }) => {
			localStorage.setItem('tutorial-dismissed', 'true');
			sessionStorage.setItem('betwixt-windows-v1', JSON.stringify({ userId, windows: [
				{ id: 'world-map', appId: 'world-map', entityId: null, mapTarget: target, x: 1110, y: 10, width: 960, height: 730, minimized: false, maximized: false, zIndex: 100 },
				restore ? { id: `world-map-${locationId}`, appId: 'world-map', entityId: locationId, x: 80, y: 10, width: 960, height: 730, minimized: false, maximized: false, zIndex: 101 } :
				{ id: `entity-detail-${locationId}`, appId: 'entity-detail', entityId: locationId, x: 80, y: 10, width: 600, height: 730, minimized: false, maximized: false, zIndex: 101 },
				...(scene ? [{ id: 'timeline', appId: 'timeline', entityId: null, x: 10, y: 755, width: 1100, height: 460,
					minimized: false, maximized: false, zIndex: 102 }] : [])
			] }));
		}, { userId: E2E_USER_ID, locationId: place.id, restore, target, scene });
		await page.goto('/app');
		const maps = page.getByRole('dialog', { name: 'World Map', exact: true });
		const canvas = maps.locator('.pixi-stage canvas');
		const picture = { old: 'grass', paint: shared ? 'sea' : 'blank',
			...(shared ? { background: 'sea', tile: 'grass', symbol: 'icon' } : {}) };
		if (restore) {
			await expect(canvas).toHaveCount(2);
			await expect(maps.last().getByRole('button', { name: 'Draw region' })).toBeEnabled();
			await expect(maps.first().getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
			await expect.poll(() => pixels(canvas.first())).toMatchObject(picture);
			await maps.first().getByRole('button', { name: 'Undo', exact: true }).click();
			await expect.poll(() => pixels(canvas.first())).toMatchObject({ old: 'blank' });
			return;
		}
		if (recovery || leaving) await expect(canvas).toBeVisible({ timeout: 15_000 });
		await expect.poll(() => pixels(canvas)).toMatchObject(picture);
		if (retry.includes(action)) {
			const warning = maps.getByRole('alert').filter({ hasText: 'The map could not be refreshed.' });
			if (spare) {
				await page.getByRole('button', { name: 'Open map', exact: true }).click();
				await expect(canvas).toHaveCount(2);
				const pickers = maps.getByLabel('Active map');
				for (const picker of await pickers.all()) await picker.selectOption(spare);
				const path = action === 'retry events' ? events : anchors;
				await page.route(`**${path}`, async route => {
					await route.fulfill({ status: 503, json: {} });
					calls++;
				});
				await pickers.first().selectOption(id);
				await expect(warning).toHaveCount(1);
				await pickers.last().selectOption(id);
				await expect.poll(() => calls).toBe(2);
				await expect(warning).toHaveCount(2);
				await pickers.first().selectOption(spare);
				await expect(warning).toHaveCount(1);
				await page.unroute(`**${path}`);
				reads.length = 0;
				await pickers.first().selectOption(id);
				for (const view of await canvas.all()) await expect.poll(() => pixels(view)).toMatchObject(picture);
				await expect(warning).toHaveCount(0);
				expect(reads.sort()).toEqual([expect.stringContaining(anchors), expect.stringContaining(events)]);
				return;
			}
			await maps.getByRole('button', { name: 'Close', exact: true }).click();
			await expect(canvas).toHaveCount(0);
			const details = `/api/maps/${id}`, layers = `/api/world-map-layer-prefs?worldMapId=${id}`;
			const path = action === 'retry markers' ? placements : action === 'retry layers' ? layers : details;
			const parts = [placements, details, layers];
			const requests: string[] = [];
			reads.length = 0;
			await page.route(url => parts.includes(url.pathname + url.search), async route => {
				const { pathname, search } = new URL(route.request().url());
				requests.push(pathname + search);
				if (pathname + search !== path || ++calls > 1) return route.continue();
				expect((await route.fetch()).ok()).toBe(true);
				await route.abort('failed');
			});
			await page.getByTitle('World Map', { exact: true }).click();
			await expect(warning).toBeVisible();
			await expect.poll(() => pixels(canvas)).toMatchObject(picture);
			expect(calls).toBe(1);
			await warning.getByRole('button', { name: 'Try again' }).click();
			await expect.poll(() => reads.length).toBe(4);
			await expect(warning).toHaveCount(0);
			if (path === placements) {
				await expect.poll(() => pixels(canvas)).toMatchObject({ scout: 'icon' });
				expect(await (await request.get(placements)).json()).toHaveLength(1);
			} else if (path === details) {
				await expect(maps.getByRole('button', { name: 'Draw region' })).toBeEnabled();
				const box = (await canvas.boundingBox())!;
				await canvas.click({ button: 'right', position: { x: box.width / 2, y: box.height / 2 } });
				await expect(page.getByText('Delete region', { exact: true })).toBeVisible();
				expect((await (await request.get(details)).json()).regions).toHaveLength(1);
			} else {
				const grid = maps.locator('.layer-row', { hasText: 'Grid' }).locator('input');
				await expect(grid).toBeEnabled();
				await expect(grid).not.toBeChecked();
				expect(await (await request.get(layers)).json()).toHaveLength(1);
			}
			expect(requests.sort()).toEqual([...parts, path].sort());
			return;
		}
		if (recovery || leaving) {
			const atlas = maps.first(), picker = atlas.getByLabel('Active map');
			const button = (name: string) => atlas.getByRole('button', { name, exact: true });
			const rows = async () => (await (await request.get(events)).json()).rows;
			const idle = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
			async function choose(map: string) {
				await picker.selectOption(map);
				await expect(button('Draw region')).toBeEnabled();
			}
			await expect(button('Undo')).toBeEnabled();
			if (action.startsWith('refresh')) {
				const art = (win: Locator) => win.locator('.layer-row', { hasText: 'Freeform art' }).locator('input');
				const open = () => page.getByRole('button', { name: 'Open map', exact: true }).click();
				const details = `/api/maps/${id}`, layers = `/api/world-map-layer-prefs?worldMapId=${id}`;
				const first = canvas.first();
				await expect(art(atlas)).toBeEnabled();
				if (action === 'refresh picture') {
					const held = Promise.withResolvers<void>();
					const seen: string[] = [];
					const replies = new Set<string>();
					page.on('response', res => { if (res.status() === 503 && seen.includes(res.url())) replies.add(res.url()); });
					await page.route(url => [details, layers, placements].includes(url.pathname + url.search), async route => {
						seen.push(route.request().url());
						await held.promise;
						await route.fulfill({ status: 503, json: {} });
					});
					async function stillUsable() {
						await expect(maps.getByText('The map could not be refreshed.')).toHaveCount(0);
						await expect(atlas.locator('.map-loading-overlay')).toHaveCount(0);
						await expect(button('Draw region')).toBeEnabled();
						await expect(art(atlas)).toBeEnabled();
						await expect.poll(() => pixels(first)).toMatchObject({ old: 'grass', scout: 'icon' });
					}
					await stillUsable();
					try {
						await open();
						await expect.poll(() => new Set(seen).size).toBe(3);
						await stillUsable();
					} finally { held.resolve(); }
					await expect.poll(() => replies.size).toBe(3);
					await stillUsable();
					return;
				}
				const regions = action.endsWith('regions'), layer = action.endsWith('layers');
				const switching = action.includes('switch');
				const unknown = action.includes('unavailable'), committed = unknown || action.includes('committed');
				const automatic = committed || action.includes('auto');
				const path = regions ? details : layer ? layers : placements;
				let recoveries = 0;
				if (automatic) await page.route(u => u.pathname + u.search === path, route => {
					recoveries++;
					return unknown ? route.fulfill({ status: 503, json: {} }) : route.continue();
				});
				async function remove(target: Locator, other = false) {
					const box = (await target.boundingBox())!;
					await target.click({ button: 'right', position: {
						x: box.width * (regions ? other ? 0.87 : 0.5 : 200 / 640), y: box.height * (regions ? 0.5 : 350 / 480)
					} });
					await page.getByText(regions ? 'Delete region' : 'Delete placement', { exact: true }).click();
				}
				if (switching && !regions) {
					await open(); // Keep Atlas in use across the switch.
					await expect(canvas).toHaveCount(2);
					await expect(maps.last().getByRole('button', { name: 'Draw region' })).toBeEnabled();
				}
				if (!layer && !regions) await expect.poll(() => pixels(first)).toMatchObject({ scout: 'icon' });
				const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
				const url = regions ? `**${details}/regions/*` : layer ? '**/api/world-map-layer-prefs' : '**/map-placements/*';
				await page.route(url, async route => {
					if (!regions || committed) expect((await route.fetch()).ok()).toBe(true);
					sent.resolve();
					await release.promise;
					await route.abort('failed');
				}, { times: 1 });
				const failed = page.waitForEvent('requestfailed', req => req.method() === (layer ? 'PATCH' : 'DELETE'));
				try {
					if (layer) await art(atlas).click();
					else await remove(first);
					await sent.promise;
					if (switching && regions) { await choose(spare); await picker.selectOption(id); }
				} finally { release.resolve(); }
				await failed;
				if (automatic) await expect.poll(() => recoveries).toBe(1);
				else if (!switching) await open();
				else if (!regions) { await choose(spare); await choose(id); }
				if (!automatic && (!switching || !regions)) await expect(canvas).toHaveCount(2);
				await page.waitForLoadState('networkidle');
				if (regions) {
					const cleaned = page.waitForResponse(r => r.url().includes('/api/relationships') && r.request().method() === 'GET');
					await remove(canvas.last(), true);
					await cleaned;
					if (unknown) await expect(maps.getByRole('alert')).toContainText(/Village.*Timeline/);
					expect((await (await request.get(details)).json()).regions).toHaveLength(committed ? 0 : 1);
					expect(await (await request.get('/api/intervals')).json()).toHaveLength(committed && !unknown ? 0 : 1);
				} else {
					if (layer) expect(await (await request.get(layers)).json()).toMatchObject([{ layerKey: 'art', visible: 0 }]);
					else expect(await (await request.get(placements)).json()).toEqual([]);
					for (const win of [atlas, maps.last()]) {
						if (layer) await expect(art(win)).not.toBeChecked();
						await expect.poll(() => pixels(win.locator('.pixi-stage canvas'))).toMatchObject(layer ? { old: 'blank' } : { scout: 'blank' });
					}
				}
				return;
			}
			if (recovery) {
				expect(calls).toBe(1);
				await page.getByRole('button', { name: 'Open map', exact: true }).click();
				await expect(canvas).toHaveCount(2);
				await expect(maps.last().getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
				if (attempts === 2) {
					await expect(maps.getByText('The map could not be refreshed.')).toHaveCount(2);
					await choose(spare);
					await picker.selectOption(id);
				}
				const win = attempts === 1 ? maps.last() : atlas;
				if (action.endsWith('markers')) await expect.poll(() => pixels(win.locator('.pixi-stage canvas'))).toMatchObject({ scout: 'icon' });
				else if (action.endsWith('regions')) await expect(win.getByRole('button', { name: 'Draw region' })).toBeEnabled();
				else await expect(win.locator('.layer-row', { hasText: 'Grid' }).locator('input')).toBeEnabled();
				expect(calls).toBeGreaterThan(attempts);
				await expect(maps.getByText('The map could not be refreshed.')).toHaveCount(0);
				return;
			}
			if (action === 'keep Redo' || action === 'keep paint time') {
				const redo = action === 'keep Redo';
				if (redo) await button('Undo').click();
				else await paint(310);
				await expect.poll(idle).toBe(true);
				await expect.poll(rows).toHaveLength(redo ? 0 : 2);
				await expect.poll(() => pixels(canvas)).toMatchObject(redo ? { old: 'blank' } : { paint: 'grass' });
				await choose(spare);
				await choose(id);
				if (redo) {
					await expect(button('Redo')).toBeEnabled();
					await button('Redo').click();
				}
				await expect.poll(rows).toMatchObject(redo ? [{ tPosition: 0 }] : [{ tPosition: 0 }, { tPosition: 0 }]);
				await expect.poll(() => pixels(canvas)).toMatchObject(redo ? { old: 'grass' } : { paint: 'grass' });
				return;
			}
			const remove = action === 'slow marker deletion', snapshot = action === 'snapshot then close';
			const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
			await page.route(remove ? '**/map-placements/*' : snapshot ? `**${anchors}` : `**${events}/undo`, async route => {
				if (route.request().method() === 'GET') return route.continue();
				sent.resolve();
				await release.promise;
				await route.continue();
			});
			try {
				if (remove || snapshot) {
					if (remove) await expect.poll(() => pixels(canvas)).toMatchObject({ scout: 'icon' });
					const box = (await canvas.boundingBox())!;
					await canvas.click({ button: 'right', position: { x: box.width * (remove ? 200 / 640 : 0.5), y: box.height * (remove ? 350 / 480 : 0.5) } });
					await page.getByText(remove ? 'Delete placement' : 'Snapshot world state here', { exact: true }).click();
				} else await button('Undo').click();
				await sent.promise;
				if (snapshot) {
					await button('Close').click();
					await expect(canvas).toHaveCount(0);
				} else await choose(spare);
				if (remove) await choose(id);
			} finally { release.resolve(); }
			if (remove) {
				await expect.poll(async () => (await request.get(placements)).json()).toEqual([]);
				await expect.poll(() => pixels(canvas)).toMatchObject({ scout: 'blank' });
			} else {
				await expect.poll(idle).toBe(true);
				if (snapshot) expect((await (await request.get(anchors)).json()).rows).toHaveLength(2);
				else expect(await rows()).toEqual([]);
				expect(reads).toHaveLength(2);
			}
			return;
		}
		if (action.includes('return')) {
			const undo = maps.getByRole('button', { name: 'Undo', exact: true });
			const again = maps.getByRole('button', { name: 'Try again', exact: true });
			const picker = maps.getByRole('combobox', { name: 'Active map' });
			const queued = action === 'return with queued Undo';
			const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
			const bodies: string[] = [];
			const rows = async () => (await (await request.get(events)).json()).rows;
			const before = await rows();
			await page.route(`**${events}`, async route => {
				if (route.request().method() !== 'POST') return route.continue();
				bodies.push(route.request().postData()!);
				if (bodies.length === 3) return route.continue();
				if (queued) expect((await route.fetch()).status()).toBe(201);
				sent.resolve();
				await release.promise;
				await route.abort('failed');
			});
			async function dab(x: number) {
				const box = (await canvas.boundingBox())!;
				await canvas.click({ position: { x: box.width * x / 640, y: box.height * 230 / 480 } });
				await page.mouse.move(0, 0);
			}
			await maps.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
			await maps.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
			try {
				await dab(310);
				await sent.promise;
				if (queued) await undo.click();
			} finally { release.resolve(); }
			await expect(again).toBeVisible();
			await picker.selectOption(second);
			await expect(again).toBeHidden();
			await expect(undo).toBeEnabled();
			await expect.poll(() => pixels(canvas)).toMatchObject({ old: 'blank', paint: 'blank', tile: 'grass' });
			const saved = page.waitForResponse(r => r.url().endsWith(`/${second}/events`) && r.status() === 201);
			await dab(410);
			await saved;
			await expect.poll(() => pixels(canvas)).toMatchObject({ again: 'grass' });
			await picker.selectOption(id);
			await expect(again).toBeVisible();
			await expect.poll(() => pixels(canvas)).toMatchObject({ old: 'grass', again: 'blank' });
			await again.click();
			await expect.poll(rows).toHaveLength(queued ? 1 : 2);
			expect((await rows())[0]).toEqual(before[0]);
			expect(bodies).toEqual([bodies[0], bodies[0], bodies[0]]);
			await expect.poll(() => pixels(canvas)).toMatchObject({ ...picture, paint: queued ? 'blank' : 'grass', again: 'blank' });
			return;
		}
		if (action === 'reopen' || action === 'minimize') {
			await maps.getByRole('button', { name: action === 'reopen' ? 'Close' : 'Minimize', exact: true }).click();
			await expect(page.locator('.pixi-stage')).toHaveCount(0);
			await page.getByTitle('World Map', { exact: true }).click();
		} else if (action === 'during init') {
			// Pixi calls this hook inside Application.init, before PixiStage can append the view.
			// Canvas renderers never request WebGL extensions or emit a context loss.
			const startup = await page.evaluateHandle(() => {
				const state = { renderer: '', disposed: () => false };
				globalThis.__PIXI_APP_INIT__ = app => {
					globalThis.__PIXI_APP_INIT__ = undefined;
					if (!('stage' in app) || !(app.canvas instanceof HTMLCanvasElement)) return;
					const { stage, canvas } = app;
					if (canvas.parentNode) return;
					state.renderer = app.renderer.name;
					stage.once('destroyed', () => {
						if (!canvas.parentNode) state.disposed = () => app.renderer === null;
					});
					const win = document.querySelector('.pixi-loading')?.closest('.window');
					win?.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.click();
				};
				return state;
			});
			await page.getByRole('button', { name: 'Open map', exact: true }).click();
			await expect.poll(() => startup.evaluate(s => s.disposed())).toBe(true);
			console.log('Interrupted map renderer:', await startup.evaluate(s => s.renderer));
			await startup.dispose();
			await expect(maps).toHaveCount(1);
			await expect(page.locator('.pixi-stage')).toHaveCount(1);
		} else {
			await page.getByRole('button', { name: 'Open map', exact: true }).click();
			await expect(canvas).toHaveCount(2);
			if (scene) {
				const timeline = page.getByRole('dialog', { name: 'Timeline', exact: true });
				await timeline.locator('.scrub-toggle').click();
				const track = timeline.locator('.rows');
				await track.click({ position: { x: await track.evaluate(el => el.clientWidth) / 2, y: 25 } });
			}
			if (markers) {
				await expect.poll(() => pixels(canvas.last())).toMatchObject({ symbol: 'icon', scout: 'blank' });
				await expect.poll(() => pixels(canvas.first())).toMatchObject({ scout: 'icon', symbol: 'blank' });
				await maps.first().getByTestId('map-tool-selector').getByRole('button', { name: 'Move' }).click();
				await canvas.first().click({ position: { x: 200, y: 350 } });
				await page.keyboard.press('Shift+ArrowLeft');
				await page.keyboard.press('Enter');
				await expect.poll(async () => (await (await request.get(events)).json()).rows).toHaveLength(2);
				await expect.poll(() => pixels(canvas.first())).toMatchObject({ scout: 'blank' });
				await expect.poll(() => pixels(canvas.last())).toMatchObject({ symbol: 'icon' });
				return;
			}
			if (action === 'delete shared map') {
				await expect.poll(() => pixels(canvas.last())).toMatchObject(picture);
				await maps.last().getByTitle('Delete map').click();
				await page.getByRole('dialog', { name: 'Delete Atlas?' }).getByRole('button', { name: 'Delete Map' }).click();
				for (const win of await maps.all()) {
					await expect(win.getByRole('combobox', { name: 'Active map' }).locator('option:checked')).toContainText('Spare');
					await expect(win.getByRole('button', { name: 'Draw region' })).toBeEnabled();
					await expect(win.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
				}
				return;
			}
			if (action === 'same map') {
				await expect(maps.last().getByRole('button', { name: 'Draw region' })).toBeEnabled();
				await expect.poll(() => reads.length).toBe(4);
				await paint(310, maps.first());
				await expect.poll(() => pixels(canvas.last())).toMatchObject({ paint: 'grass' });
				await maps.last().getByRole('button', { name: 'Undo', exact: true }).click();
				await expect.poll(() => pixels(canvas.first())).toMatchObject(picture);
				await maps.first().getByTestId('map-tool-selector').getByRole('button', { name: 'Place', exact: true }).click();
				await maps.first().getByTestId('placeable-palette').locator('.chip', { hasText: 'Scout' }).click();
				await canvas.first().click({ position: { x: 490, y: 350 } });
				await expect.poll(() => pixels(canvas.last())).toMatchObject({ symbol: 'icon' });
			}
			if (action === 'Undo beside a blank map') {
				const right = maps.first(), left = maps.last();
				const rows = async () => (await (await request.get(events)).json()).rows;
				const before = await rows();
				await expect(left.getByRole('button', { name: 'Draw region' })).toBeEnabled();
				await paint(310, right);
				const idle = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
				await expect.poll(idle).toBe(true);
				await expect.poll(rows).toHaveLength(2);
				const check = expect.configure({ soft: true });
				await check.poll(() => pixels(canvas.first())).toMatchObject({ paint: 'grass' });
				const undo = right.getByRole('button', { name: 'Undo', exact: true });
				await expect.soft(undo).toBeEnabled();
				await page.keyboard.press('Control+z');
				await expect.poll(rows).toEqual(before);
				await check.poll(() => pixels(canvas.first())).toMatchObject(picture);
				await page.keyboard.press('Control+y');
				await check.poll(() => pixels(canvas.first())).toMatchObject({ paint: 'grass' });
				await expect.poll(rows).toHaveLength(2);
				await undo.click();
				await undo.click();
				await expect.poll(rows).toEqual([]);
				await check.poll(() => pixels(canvas.first())).toMatchObject({ old: 'blank', paint: 'blank' });
				await check(undo).toBeDisabled();
				await expect.poll(idle).toBe(true);
				await expect.poll(() => pixels(canvas.last())).toMatchObject({ old: 'blank', paint: 'blank' });
				await right.getByRole('button', { name: 'Redo', exact: true }).click();
				await expect.poll(rows).toMatchObject([{ payloadJsonb: before[0].payloadJsonb }]);
				expect((await (await request.get(`/api/maps/${second}/events`)).json()).rows).toEqual([]);
			}
			if (action === 'different maps') {
				const grid = (win: Locator) => win.locator('.layer-row', { hasText: 'Grid' }).locator('input[type="checkbox"]');
				await grid(maps.last()).uncheck();
				await expect(grid(maps.first())).toBeChecked();
			}
			if (distinct) await expect(maps.last().getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
			else await expect.poll(() => pixels(canvas.last())).toMatchObject(picture);
			await (action === 'close first' ? maps.first() : maps.last()).getByRole('button', { name: 'Close', exact: true }).click();
		}
		async function paint(x: number, win = maps) {
			const surface = win.locator('.pixi-stage canvas');
			await expect(surface).toHaveCount(1);
			await win.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
			await win.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
			const saved = page.waitForResponse(r => r.url().endsWith(events) && r.request().method() === 'POST');
			const box = (await surface.boundingBox())!;
			await surface.click({ position: { x: box.width * x / 640, y: box.height * 230 / 480 } });
			await page.mouse.move(0, 0);
			expect((await saved).status()).toBe(201);
		}
		await expect(maps.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
		await paint(310);
		await expect.poll(() => pixels(canvas)).toMatchObject({ ...picture, paint: 'grass' });
		if (action === 'during init') {
			await maps.getByRole('button', { name: 'Close', exact: true }).click();
			await expect(page.locator('.pixi-stage')).toHaveCount(0);
			await page.getByTitle('World Map', { exact: true }).click();
			await expect.poll(() => pixels(canvas)).toMatchObject({ old: 'grass', paint: 'grass', again: 'blank' });
			await paint(410);
			await expect.poll(() => pixels(canvas)).toMatchObject({ old: 'grass', paint: 'grass', again: 'grass' });
		}
	});
}
