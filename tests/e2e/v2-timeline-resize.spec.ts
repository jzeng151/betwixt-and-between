import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

async function clearAll(request: APIRequestContext) {
	const ents: Array<{ id: string }> = await (await request.get('/api/entities')).json();
	for (const e of ents) await request.delete(`/api/entities/${e.id}`);
}

async function seedTwoActStory(request: APIRequestContext) {
	await clearAll(request);
	const a0 = await (
		await request.post('/api/entities', { data: { type: 'Act', name: 'Act A', position: 0 } })
	).json();
	const a1 = await (
		await request.post('/api/entities', { data: { type: 'Act', name: 'Act B', position: 1 } })
	).json();
	const ellie = await (
		await request.post('/api/entities', { data: { type: 'Character', name: 'Ellie' } })
	).json();
	await request.post('/api/intervals', {
		data: { entity_id: ellie.id, start_act_id: a0.id, end_act_id: a1.id }
	});
	return { a0, a1, ellie };
}

async function openTimeline(page: Page) {
	await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
	await page.goto('/app');
	await page.click('button[title="Timeline"]');
	const win = page.locator('.window[aria-label="Timeline"]');
	await expect(win).toBeVisible();
	return win;
}

test.describe('Timeline resize', () => {
	test('five 80 ms keyboard steps make one save at 100 ms latency', async ({ page, request }) => {
		await seedTwoActStory(request);
		const sent: number[] = [];
		await page.route('**/api/intervals/*', async route => {
			sent.push(route.request().postDataJSON().startPosition);
			const response = await route.fetch();
			await new Promise(resolve => setTimeout(resolve, 100));
			await route.fulfill({ response });
		});
		const start = (await openTimeline(page)).locator('.resize-handle--left');
		await start.focus();
		for (let i = 0; i < 5; i++) {
			if (i) await page.waitForTimeout(80);
			await page.keyboard.press('ArrowRight');
		}
		await expect(start).toHaveAttribute('aria-valuenow', '0.5');
		await expect.poll(() => sent).toEqual([0.5]);
		await expect(start).toHaveAttribute('aria-disabled', 'false');
		expect(await (await request.get('/api/intervals')).json()).toMatchObject([{ startPosition: 0.5 }]);
	});

	test('a slow save keeps focus and ignores keys until the reply', async ({ page, request }) => {
		await seedTwoActStory(request);
		let release!: () => void;
		const hold = new Promise<void>(resolve => { release = resolve; });
		const sent: number[] = [];
		await page.route('**/api/intervals/*', async route => {
			sent.push(route.request().postDataJSON().endPosition);
			const response = await route.fetch();
			await hold;
			await route.fulfill({ response });
		});
		const win = await openTimeline(page);
		const end = win.locator('.resize-handle--right');
		await end.press('ArrowLeft');
		await page.keyboard.press('Enter');
		try {
			await expect(win.locator('.bar-wrapper')).toHaveAttribute('aria-busy', 'true');
			await page.keyboard.press('ArrowLeft');
			await expect(end).toHaveAttribute('aria-valuenow', '1.9');
			await expect(end).toBeFocused();
		} finally { release(); }
		await expect(end).toHaveAttribute('aria-disabled', 'false');
		await expect(end).toBeFocused();
		expect(sent).toEqual([1.9]);
	});

	test('13 drags including boundaries and cross-act all PATCH 200', async ({ page, request }) => {
		await seedTwoActStory(request);

		const responses: Array<{ status: number; body: string }> = [];
		page.on('response', async (res) => {
			if (res.url().includes('/api/intervals/') && res.request().method() === 'PATCH') {
				responses.push({ status: res.status(), body: await res.text() });
			}
		});

		const win = await openTimeline(page);
		const bar = win.locator('.bar-wrapper').first();
		await expect(bar).toBeVisible();

		const rowsBox = await win.locator('.rows').boundingBox();
		if (!rowsBox) throw new Error('rows box');
		const xAt = (pos: number) => rowsBox.x + (pos / 2) * rowsBox.width;

		async function drag(side: 'left' | 'right', toX: number) {
			const box = await bar.boundingBox();
			if (!box) throw new Error('bar box');
			const fromX = side === 'left' ? box.x + 2 : box.x + box.width - 2;
			const y = box.y + box.height / 2;
			await page.mouse.move(fromX, y);
			await page.waitForTimeout(20);
			await page.mouse.down();
			await page.mouse.move(toX, y, { steps: 8 });
			await page.waitForTimeout(20);
			await page.mouse.up();
			await page.waitForTimeout(150);
		}

		const series: Array<['left' | 'right', number]> = [
			['right', xAt(1.5)],
			['right', xAt(1.0)],
			['right', xAt(1.99)],
			['left', xAt(0.5)],
			['left', xAt(1.0)],
			['left', xAt(0.01)],
			['right', xAt(1.5)],
			['right', xAt(0.5)],
			['left', xAt(0)],
			['right', xAt(2)],
			['right', xAt(1.0)],
			['right', xAt(1) + 0.3],
			['right', xAt(2) + 500]
		];
		for (const [side, x] of series) await drag(side, x);

		const failures = responses.filter((r) => r.status !== 200);
		expect(failures, `non-200 PATCH responses: ${JSON.stringify(failures)}`).toEqual([]);
		expect(responses.length).toBeGreaterThan(0);
	});

	test('default resize is free-fraction; server stores precise position', async ({
		page,
		request
	}) => {
		const { ellie } = await seedTwoActStory(request);

		const win = await openTimeline(page);
		const bar = win.locator('.bar-wrapper').first();

		const rowsBox = await win.locator('.rows').boundingBox();
		if (!rowsBox) throw new Error('rows box');

		// Drag right edge to roughly 1/3 of the way through (position ≈ 2/3 of full extent)
		const targetX = rowsBox.x + rowsBox.width * 0.4;
		const box = await bar.boundingBox();
		if (!box) throw new Error('bar box');
		await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(targetX, box.y + box.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.waitForTimeout(200);

		const ints = await (await request.get('/api/intervals')).json();
		const iv = ints.find((i: any) => i.entityId === ellie.id);
		expect(iv).toBeTruthy();
		// Position should be ~0.8 (40% of 2-act story), free-fraction — NOT snapped to 0 or 1
		expect(iv.endPosition).toBeGreaterThan(0.6);
		expect(iv.endPosition).toBeLessThan(1.0);
		// Free-fraction: not equal to any integer act boundary
		expect(Number.isInteger(iv.endPosition)).toBe(false);
	});

	test('Alt held during resize snaps to act boundary when no scenes', async ({ page, request }) => {
		await seedTwoActStory(request);

		const win = await openTimeline(page);
		const bar = win.locator('.bar-wrapper').first();

		const rowsBox = await win.locator('.rows').boundingBox();
		if (!rowsBox) throw new Error('rows box');
		// Target between act boundaries — without snap this would be ~0.7
		const targetX = rowsBox.x + rowsBox.width * 0.35;

		const box = await bar.boundingBox();
		if (!box) throw new Error('bar box');
		await page.keyboard.down('Alt');
		await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(targetX, box.y + box.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.keyboard.up('Alt');
		await page.waitForTimeout(200);

		const ints = await (await request.get('/api/intervals')).json();
		const iv = ints[0];
		// With Alt + no scenes, smartSnap rounds to nearest integer act boundary
		expect(iv.endPosition).toBe(1);
	});

	test('Alt held during resize snaps to scene boundary when scenes exist', async ({
		page,
		request
	}) => {
		const { a0, ellie } = await seedTwoActStory(request);
		// Break Act A into 4 scenes via API to set up scene boundaries at 0.25, 0.5, 0.75
		for (let i = 0; i < 4; i++) {
			await request.post('/api/entities', {
				data: { type: 'Scene', name: `Scene ${i}`, parentId: a0.id, position: i }
			});
		}
		// Recompute on the act so scene-anchored intervals get refreshed (no-op here since interval has null scene FKs)

		const win = await openTimeline(page);
		const bar = win.locator('.bar-wrapper').first();

		const rowsBox = await win.locator('.rows').boundingBox();
		if (!rowsBox) throw new Error('rows box');
		// Target ~0.4 raw — closest scene boundary is 0.5
		const targetX = rowsBox.x + rowsBox.width * 0.2;

		const box = await bar.boundingBox();
		if (!box) throw new Error('bar box');
		await page.keyboard.down('Alt');
		await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(targetX, box.y + box.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.keyboard.up('Alt');
		await expect.poll(async () => {
			const ints = await (await request.get('/api/intervals')).json();
			return ints.find((i: any) => i.entityId === ellie.id)?.endPosition;
		}).toBe(0.5);
	});
});

for (const [shape, spans] of [
	['identical', [[0.1, 0.8], [0.1, 0.8]]],
	['partial', [[0.1, 0.6], [0.35, 0.85]]],
	['touching', [[0.1, 0.8], [0.2, 0.5], [0.5, 0.7]]],
	['triple', [[0.1, 0.8], [0.1, 0.8], [0.1, 0.8]]]
] as const) {
	test(`overlapping bars: select, resize and delete each ${shape} range by pointer`, async ({ page, request }) => {
		const { a0, ellie } = await seedTwoActStory(request);
		// Keep all siblings after a resize to exercise each hit target independently.
		// An actual PATCH may absorb the other ranges into the edited one.
		let ranges = spans.map(([startPosition, endPosition], i) => ({
			id: `range-${i}`, entityId: ellie.id, startActId: a0.id, endActId: a0.id,
			startSceneId: null, endSceneId: null, startPosition, endPosition
		}));
		await page.route('**/api/intervals**', async route => {
			const req = route.request();
			if (req.method() === 'GET') return route.fulfill({ json: ranges });
			const target = ranges.find(row => req.url().endsWith(`/${row.id}`));
			if (!target) return route.fulfill({ status: 404 });
			if (req.method() === 'PATCH') {
				Object.assign(target, req.postDataJSON());
				return route.fulfill({ json: target });
			}
			if (req.method() !== 'DELETE') return route.abort();
			ranges = ranges.filter(row => row !== target);
			return route.fulfill({ status: 204 });
		});

		const win = await openTimeline(page);
		const bars = win.locator('.bar-wrapper');
		await expect(bars).toHaveCount(spans.length);
		const unreachable = await bars.locator('.resize-handle').evaluateAll(handles => handles.filter(handle => {
			const box = handle.getBoundingClientRect();
			return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== handle;
		}).map(handle => handle.getAttribute('aria-label')));
		expect(unreachable).toEqual([]);
		const labels = await bars.locator('.bar-activate').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
		const ends = await bars.locator('.resize-handle--right').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
		for (const range of ranges) {
			const bar = win.locator(`[data-interval-id="${range.id}"]`);
			const body = bar.locator('.bar-activate');
			const hit = await body.evaluate(node => {
				const box = node.getBoundingClientRect();
				return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
					?.closest('.bar-wrapper')?.getAttribute('data-interval-id');
			});
			expect(hit).toBe(range.id);
			const dates = `${Math.round(range.startPosition * 100)}–${Math.round(range.endPosition * 100)}% of Act A`;
			const label = await body.getAttribute('aria-label');
			expect(label).toContain(dates);
			await expect(bar.getByRole('slider').last()).toHaveAccessibleName(new RegExp(dates));
			await body.click();
			await expect(page.locator('.entity-detail-host')).toBeVisible();
			await page.locator('.window:has(.entity-detail-host) .win-control.close').click();
			await expect(page.locator('.entity-detail-host')).toHaveCount(0);
			const edge = await bar.locator('.resize-handle--right').boundingBox();
			if (!edge) throw new Error('Missing end handle');
			const before = range.endPosition;
			const x = edge.x + edge.width / 2, y = edge.y + edge.height / 2;
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x - 15, y, { steps: 4 });
			await page.mouse.up();
			await expect.poll(() => range.endPosition).toBeLessThan(before);
			await expect(bar.getByRole('slider').last()).toHaveAttribute('aria-valuenow', String(range.endPosition));
		}
		expect(new Set(labels).size).toBe(spans.length);
		expect(new Set(ends).size).toBe(spans.length);
		for (const { id } of [...ranges]) {
			const bar = win.locator(`[data-interval-id="${id}"]`);
			await bar.locator('.bar-activate').click({ button: 'right' });
			page.once('dialog', dialog => dialog.accept());
			await page.getByRole('menuitem', { name: /Delete range/ }).click();
			await expect.poll(() => ranges.some(row => row.id === id)).toBe(false);
			await expect(bar).toHaveCount(0);
			if (ranges.length === 1) {
				await expect(bars.locator('svg.interval-bar')).toHaveAttribute('height', '56');
			}
		}
	});
}
