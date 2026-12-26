import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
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

test('Apply leaves room for a filtered card between two pins, including after reload', async ({ page, request }) => {
	const { fromId, toId, ebb } = await seed(request);
	async function neighbor(name: string) {
		const { id } = await (await request.post('/api/entities', { data: { type: 'Character', name } })).json();
		expect((await request.post('/api/relationships', { data: { fromId, toId: id, type: 'allied_with' } })).ok()).toBe(true);
		return id;
	}
	const pin = await neighbor('Glimmer');
	const hidden = await neighbor('Cinder');
	expect((await request.post('/api/intervals', {
		data: { entity_id: hidden, start_act_id: ebb, end_act_id: ebb }
	})).ok()).toBe(true);
	const graph = await openGraph(page);
	await graph.getByRole('button', { name: 'Open Kestrel Character' }).click({ button: 'right' });
	await page.getByText('Open Focused Graph', { exact: true }).click();
	const focus = page.locator('.window').filter({ has: page.locator('.fg') });
	const url = `/api/canvas-positions/window/${await focus.getAttribute('data-window-id')}`;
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
	await focus.getByRole('button', { name: 'Maximize' }).click();
	await page.getByTitle('Timeline', { exact: true }).click();
	const timeline = page.locator('.window[aria-label="Timeline"]');
	await expect(timeline.locator('.bar-wrapper')).toHaveCount(1);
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
	const saved = page.waitForResponse(`${url}/batch`);
	await focus.getByRole('button', { name: 'Apply layout' }).click();
	expect((await saved).ok()).toBe(true);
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
