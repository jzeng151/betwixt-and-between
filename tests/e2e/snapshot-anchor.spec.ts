/**
 * Δ1b-E — right-click "Snapshot world state here" E2E (T11).
 *
 * Right-clicking an empty area of the canvas (Pixi is the only renderer
 * opens a ContextMenu with "Snapshot world state here" (Slice 1b PR 2
 * commit 6). Clicking the item POSTs a new map_anchor row at the
 * current playhead with the rendered region/faction state snapshotted.
 *
 * This test seeds a map + region, opens under Pixi, right-clicks the
 * canvas, clicks the snapshot item, then asserts a new anchor exists
 * in the DB via the API. The baseline anchor at t=-Infinity is created
 * automatically by the region POST; the snapshot lands at t=0 (no
 * playhead set → default).
 */

import { test, expect, type APIRequestContext } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';
import { fillStroke } from '../helpers/map-test-harness.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

async function clearAll(request: APIRequestContext) {
	const ents: Array<{ id: string }> = await (await request.get('/api/entities')).json();
	for (const e of ents) await request.delete(`/api/entities/${e.id}`);
	const maps: Array<{ id: string }> = await (await request.get('/api/maps')).json();
	for (const m of maps) await request.delete(`/api/maps/${m.id}`);
}

test('right-click → Snapshot world state here creates a new anchor', async ({
	page,
	request
}) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));

	// Seed via API: create one map with explicit dimensions + a
	// baseImageUrl so WorldMap.svelte treats it as having an image
	// (otherwise the upload-area overlay intercepts canvas clicks).
	// The URL doesn't need to resolve — only its presence affects the
	// has-image gate.
	// POST /api/maps ignores width/height (those come from the
	// upload-image flow). PATCH them on after creation so hasImage
	// resolves true and the upload-area overlay doesn't intercept clicks.
	const map = await (
		await request.post('/api/maps', { data: { name: 'Snapshot Test' } })
	).json();
	await request.patch(`/api/maps/${map.id}`, {
		data: { baseImageUrl: 'about:blank', width: 600, height: 400 }
	});
	await request.post(`/api/maps/${map.id}/regions`, {
		data: {
			polygon: [
				[10, 10],
				[10, 100],
				[100, 100],
				[100, 10]
			]
		}
	});

	// Baseline anchor: 1 (t=-Infinity, created by region POST fan-out).
	const before: Array<{ id: string; tPosition: number }> = (
		await (await request.get(`/api/maps/${map.id}/anchors`)).json()
	).rows;
	expect(before).toHaveLength(1);

	// Open the world-map app. T13 made Pixi the only renderer.
	await page.goto(`/app`);
	await page.click('button[title="World Map"]');
	const win = page.locator('.window[aria-label="World Map"]');
	await expect(win).toBeVisible();

	// Wait for Pixi canvas to mount.
	const canvas = win.locator('.pixi-stage canvas');
	await expect(canvas).toBeVisible({ timeout: 10000 });

	// Right-click an empty-area position (top-right of the canvas, where
	// no region polygon is drawn — the seeded region occupies the
	// top-left quadrant).
	const box = await canvas.boundingBox();
	if (!box) throw new Error('canvas has no bounding box');
	await canvas.click({
		button: 'right',
		position: { x: box.width * 0.8, y: box.height * 0.2 }
	});

	// ContextMenu appears at the click coords.
	const snapItem = page.locator('text=Snapshot world state here').first();
	await expect(snapItem).toBeVisible({ timeout: 5000 });
	await snapItem.click();

	// Toast confirms. (The component's flashInfo auto-dismisses after
	// 3.5s — assert before that.)
	await expect(win.locator('.action-info')).toContainText(/Snapshot saved/);

	// API: anchor count went up.
	const after: Array<{ id: string; tPosition: number }> = (
		await (await request.get(`/api/maps/${map.id}/anchors`)).json()
	).rows;
	expect(after.length).toBe(before.length + 1);
	// With only a baseline and no playhead, the picture belongs at the story start.
	const newAnchor = after.find((a) => !before.some((b) => b.id === a.id));
	expect(newAnchor?.tPosition).toBe(0);
});

test('Redo explains a refused edit and retries the next stroke after losing the connection', async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	// The stroke that should succeed on retry is in the fourth act.
	for (const position of [0, 1, 2, 3]) {
		const data = { type: 'Act', name: `Act ${position}`, position };
		expect((await request.post('/api/entities', { data })).status()).toBe(201);
	}
	const map = await (await request.post('/api/maps', { data: { name: 'History' } })).json();
	const path = `/api/maps/${map.id}`;
	await request.patch(path, { data: { baseImageUrl: 'about:blank', width: 640, height: 480 } });
	for (const data of [
		{ tPosition: 0, kind: 'paint_cells', payloadJsonb: { cells: [{ x: 1, y: 1, biome: 'Grass' }] } },
		{ tPosition: 3.5, kind: 'paint_stroke', payloadJsonb: fillStroke() }
	]) expect((await request.post(`${path}/events`, { data })).status()).toBe(201);
	await page.goto('/app');
	await page.click('button[title="World Map"]');
	const win = page.getByRole('dialog', { name: 'World Map', exact: true });
	await win.getByRole('button', { name: 'Maximize', exact: true }).click();
	await expect(win.locator('.pixi-stage canvas')).toBeVisible();
	await expect(win.locator('.map-loading-overlay')).toBeHidden();
	const button = (name: string) => win.getByTestId('map-tool-selector').locator('.history-button', { hasText: name });
	const alert = win.locator('.placement-error[role="alert"]');
	await page.route(`**${path}/events/undo`, (route) => route.abort(), { times: 1 });
	for (let i = 0; i < 2; i++) {
		const response = page.waitForResponse((r) => new URL(r.url()).pathname === `${path}/events/undo`);
		await button('Undo').click();
		expect(await (await response).json()).toMatchObject([{ tPosition: i === 0 ? 3.5 : 0 }]);
		await expect(alert).toBeHidden();
	}
	expect((await request.post(`${path}/anchors`, { data: { tPosition: 0 } })).status()).toBe(201);
	await button('Redo').click();
	await expect(alert).toContainText(/redo failed:.*snapshot.*Timeline/i);
	await alert.getByRole('button').click();
	for (const [status, reason] of [[401, /sign in/i], [429, /too many/i]] as const) {
		await page.route(`**${path}/events`, (route) => route.fulfill({ status }), { times: 1 });
		await button('Redo').click();
		await expect(alert).toContainText(reason);
		await expect(alert).not.toContainText(/lost/i);
		await expect(button('Redo')).toBeEnabled();
	}
	const attempts: string[] = [];
	await page.route(`**${path}/events`, route => {
		attempts.push(route.request().postData()!);
		if (attempts.length === 1) return route.abort();
		if (attempts.length === 2) return route.fulfill({ status: 408 });
		return route.continue();
	});
	await button('Redo').click();
	await expect(alert).toContainText("Couldn't confirm that this was saved.");
	await expect(button('Redo')).toBeDisabled();
	const confirmed = page.waitForResponse(r => r.url().endsWith(`${path}/events`) && r.request().method() === 'POST');
	await alert.getByRole('button', { name: 'Try again' }).click();
	expect((await confirmed).status()).toBe(201);
	expect(attempts).toEqual([attempts[0], attempts[0], attempts[0]]);
	await expect(alert).toBeHidden();
	await expect(button('Redo')).toBeDisabled();
	expect((await (await request.get(`${path}/events`)).json()).rows).toMatchObject([
		{ kind: 'paint_stroke', tPosition: 3.5 }
	]);
});

test('a story-start snapshot explains how to retry a duplicate, ownership change and stroke', async ({ page, request }) => {
	await clearAll(request);
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	const map = await (await request.post('/api/maps', { data: { name: 'Coast' } })).json();
	const path = `/api/maps/${map.id}`;
	const name = `Harbor ${map.id.slice(0, 6)}`;
	const owner = await (await request.post('/api/factions', { data: { name, color: '#0000ff' } })).json();
	try {
		expect((await request.patch(path, { data: { baseImageUrl: 'about:blank', width: 640, height: 480 } })).ok()).toBe(true);
		expect((await request.post(`${path}/regions`, {
			data: { polygon: [[220, 140], [220, 340], [420, 340], [420, 140]] }
		})).ok()).toBe(true);
		await page.goto('/app');
		await page.click('button[title="World Map"]');
		const win = page.getByRole('dialog', { name: 'World Map', exact: true });
		await win.getByRole('button', { name: 'Maximize', exact: true }).click();
		const canvas = win.locator('.pixi-stage canvas');
		await expect(canvas).toBeVisible();
		await expect(win.locator('.map-loading-overlay')).toBeHidden();
		const box = (await canvas.boundingBox())!;
		const post = (part: string) => page.waitForResponse((r) =>
			r.request().method() === 'POST' && new URL(r.url()).pathname === `${path}/${part}`);
		async function snapshot() {
			await canvas.click({ button: 'right', position: { x: box.width * 0.8, y: box.height * 0.2 } });
			const result = post('anchors');
			await page.getByText('Snapshot world state here', { exact: true }).click();
			return (await result).status();
		}
		expect(await snapshot()).toBe(201);
		await expect(win.locator('.action-info')).toContainText('Snapshot saved for the story start');
		expect(await snapshot()).toBe(409);
		const alert = win.locator('.action-error[role="alert"]');
		await expect(alert).toContainText('A snapshot already exists for the story start. Add an act');
		await alert.getByRole('button').click();

		await canvas.click({ button: 'right', position: { x: box.width / 2, y: box.height / 2 } });
		const transfer = post('events');
		await page.getByText(`Change owner → ${name}`, { exact: true }).click();
		expect((await transfer).status()).toBe(409);
		await expect(alert).toContainText('A snapshot already exists');
		expect.soft(await alert.innerText()).toMatch(/Timeline.*add an act/i);
		await alert.getByRole('button').click();

		await win.getByTestId('map-tool-selector').getByRole('button', { name: 'Brush', exact: true }).click();
		await win.locator('.brush-mode-toggle button', { hasText: 'Freeform' }).click();
		await expect(win.getByTestId('freeform-brush-palette')).toBeVisible();
		const brush = (await canvas.boundingBox())!;
		const stroke = post('events');
		await page.mouse.move(brush.x + brush.width * 0.3, brush.y + brush.height / 2);
		await page.mouse.down();
		await page.mouse.move(brush.x + brush.width / 2, brush.y + brush.height / 2, { steps: 10 });
		await page.mouse.up();
		expect((await stroke).status()).toBe(409);
		const failed = win.getByRole('alert').filter({ hasText: 'Stroke failed' });
		await expect(failed).toContainText('A snapshot already exists');
		expect(await failed.innerText()).toMatch(/Timeline.*add an act/i);
		expect((await (await request.get(`${path}/events`)).json()).rows).toEqual([]);
	} finally {
		await request.delete(`/api/factions/${owner.id}`);
	}
});
