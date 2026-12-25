import { test, expect, type APIRequestContext } from '@playwright/test';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });

// The first list-population assertion after goto('/app') is gated on the page's
// on-mount Promise.all([entities.load(), relationships.load(), ...,
// worldMapStore.loadMaps()]) (src/routes/app/+page.svelte). On a loaded CI
// runner that 4-way load can exceed a few seconds, so give these initial waits a
// generous budget. Post-interaction assertions stay tight to catch real UI
// regressions fast.
//
// The first window-OPEN after goto belongs to the same class: clicking a
// taskbar button runs windowStore.open(), but the window's render competes for
// the main thread with that on-mount load, so the open can occasionally exceed
// the default 5s on a saturated runner (observed: the Wiki type-filter spec
// flaked once on `expect(win).toBeVisible()`). These open waits therefore use
// LIST_LOAD_TIMEOUT too.
const LIST_LOAD_TIMEOUT = 10_000;

async function clearEntities(request: APIRequestContext) {
	const ents: Array<{ id: string }> = await (await request.get('/api/entities')).json();
	await Promise.all(ents.map((e) => request.delete(`/api/entities/${e.id}`)));
}

test.describe('Wiki', () => {
	test.beforeEach(async ({ page, request }) => {
		await clearEntities(request);
		// app.css gates the desktop on viewports >= 1280px; the default 1280x720 is
		// borderline (Firefox scrollbars + the bottom dock overlap low controls like
		// the type-filter pills). Use the same stable size the slice-7 block uses.
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
		await page.goto('/app');
	});

	test('sidebar groups entities by type and excludes Notes', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Location', name: 'Edoras' } });
		await request.post('/api/entities', { data: { type: 'Note', name: 'Hidden Note' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await expect(win).toBeVisible({ timeout: LIST_LOAD_TIMEOUT });

		await expect(win.locator('.type-divider-label', { hasText: 'Characters' })).toBeVisible();
		await expect(win.locator('.type-divider-label', { hasText: 'Locations' })).toBeVisible();
		await expect(win.locator('.entry', { hasText: 'Aragorn' })).toBeVisible();
		await expect(win.locator('.entry', { hasText: 'Edoras' })).toBeVisible();
		// Notes are deliberately not in the sidebar (Lock 2).
		await expect(win.locator('.entry', { hasText: 'Hidden Note' })).toHaveCount(0);
	});

	test('clicking a sidebar entry shows EntityDetail in the content area', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await expect(win).toBeVisible({ timeout: LIST_LOAD_TIMEOUT });

		await win.locator('.entry', { hasText: 'Aragorn' }).click();
		await expect(
			win.locator('.entity-detail-host[data-entity-type="Character"]')
		).toBeVisible();
		await expect(win.locator('.entity-detail-title-text')).toHaveText('Aragorn');
	});

	test('search filters the sidebar', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await expect(win).toBeVisible({ timeout: LIST_LOAD_TIMEOUT });
		await expect(win.locator('.entry')).toHaveCount(2);

		await win.locator('input[aria-label="Search wiki"]').fill('boro');
		await expect(win.locator('.entry')).toHaveCount(1);
		await expect(win.locator('.entry').first()).toHaveText('Boromir');
	});

	test('type-filter pill toggles a group on and off', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Location', name: 'Edoras' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await expect(win).toBeVisible({ timeout: LIST_LOAD_TIMEOUT });
		await expect(win.locator('.entry')).toHaveCount(2);

		// Toggle Characters off; only Edoras (Location) remains.
		await win.locator('.type-pill', { hasText: 'Characters' }).click();
		await expect(win.locator('.entry')).toHaveCount(1);
		await expect(win.locator('.entry').first()).toHaveText('Edoras');
	});
});

test.describe('Characters', () => {
	test.beforeEach(async ({ page, request }) => {
		await clearEntities(request);
		await page.addInitScript(() => localStorage.setItem('tutorial-dismissed', 'true'));
		await page.goto('/app');
	});

	test('character list shows role badge and affiliation when set', async ({ page, request }) => {
		const char = await (
			await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } })
		).json();
		await request.patch(`/api/entities/${char.id}`, {
			data: { data: { role: 'Protagonist', affiliation: 'The Conclave' } }
		});
		await page.goto('/app');

		await page.click('button[title="Characters"]');
		const win = page.locator('.window[aria-label="Characters"]');
		await expect(win.locator('.char-role-badge').first()).toHaveText('Protagonist', { timeout: LIST_LOAD_TIMEOUT });
		await expect(win.locator('.char-affiliation').first()).toHaveText('The Conclave');
	});

	test('set role via header pencil → badge appears in header', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.goto('/app');

		await page.click('button[title="Characters"]');
		const listWin = page.locator('.window[aria-label="Characters"]');
		await expect(listWin.locator('.char-row')).toHaveCount(1, { timeout: LIST_LOAD_TIMEOUT });
		await listWin.locator('.char-row').first().click();

		const detailWin = page.locator('.window[aria-label="Elara"]');
		await expect(detailWin).toBeVisible();
		// Existing characters open in view mode — toggle to edit to access hfield-select
		await detailWin.locator('.mode-toggle').click();
		await detailWin.locator('.hfield-select').selectOption('Antagonist');
		// Toggle back to view mode to see the role badge
		await detailWin.locator('.mode-toggle').click();

		await expect(detailWin.locator('.role-badge')).toHaveText('Antagonist', { timeout: 3000 });
	});

	test('set affiliation via header pencil → text appears in header', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.goto('/app');

		await page.click('button[title="Characters"]');
		const listWin = page.locator('.window[aria-label="Characters"]');
		await expect(listWin.locator('.char-row')).toHaveCount(1, { timeout: LIST_LOAD_TIMEOUT });
		await listWin.locator('.char-row').first().click();

		const detailWin = page.locator('.window[aria-label="Elara"]');
		await expect(detailWin).toBeVisible();
		// Existing characters open in view mode — toggle to edit to access hfield-input
		await detailWin.locator('.mode-toggle').click();
		await detailWin.locator('.hfield-input').fill('The Conclave');
		await detailWin.locator('.hfield-input').blur();
		// Toggle back to view mode to see the affiliation text
		await detailWin.locator('.mode-toggle').click();

		await expect(detailWin.locator('.hfield-text')).toHaveText('The Conclave', { timeout: 3000 });
	});

	test('details section contains Timeline color, Show on timeline, Timeline snippet, Motivation — not Role', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Elara' } });
		await page.goto('/app');

		await page.click('button[title="Characters"]');
		const listWin = page.locator('.window[aria-label="Characters"]');
		await expect(listWin.locator('.char-row')).toHaveCount(1, { timeout: LIST_LOAD_TIMEOUT });
		await listWin.locator('.char-row').first().click();

		const detailWin = page.locator('.window[aria-label="Elara"]');
		await expect(detailWin).toBeVisible();
		// Existing characters open in view mode — toggle to edit to see full affordances
		await detailWin.locator('.mode-toggle').click();

		// Four label sections in order: Timeline color, Show on timeline,
		// Timeline snippet (was "Notes" — renamed in slice 7's pre-implementation
		// fix to dedup with the new NotesSection), Motivation. The first two
		// use div.field-header > span.field-label; the latter two use
		// label.field-label directly. All share the .field-label class.
		// Role lives in the window header, not here.
		const labels = detailWin.locator('.details .field-label');
		await expect(labels).toHaveCount(4);
		await expect(labels.nth(0)).toContainText('Timeline color');
		await expect(labels.nth(1)).toContainText('Show on timeline');
		await expect(labels.nth(2)).toContainText('Timeline snippet');
		await expect(labels.nth(3)).toContainText('Motivation');

		// New feature affordances actually render (color swatches + radio group)
		await expect(detailWin.locator('.details .swatch')).toHaveCount(8);
		await expect(detailWin.locator('.details .radio-group input[type="radio"]')).toHaveCount(3);

		// Role label is not rendered inside .details (lives in the window header).
		await expect(detailWin.locator('.details')).not.toContainText(/^Role$/);
	});
});

// Removed: test.describe('World Map') — the card-based World Map (.loc-card /
// .loc-name / .entity-chip / empty-state 'create location') was replaced by
// World Map v3, a per-Location polygon map (WorldMap.svelte, 'No maps yet').
// Those flows no longer exist; v3 map coverage is a separate spec, not a port.

// ── Slice 7: Body field, in-window chip nav, edit-mode preview, Settings toggle ──
test.describe('Wiki — body + in-window navigation (slice 7)', () => {
	test.beforeEach(async ({ page, request }) => {
		await clearEntities(request);
		// app.css gates the desktop on viewports >= 1280px (the TooSmall
		// notice covers narrower windows). Default Playwright 1280x720 is
		// borderline — Firefox scrollbars can consume a few pixels and trip
		// the gate intermittently. Set explicitly above the threshold for
		// stable dock visibility across the slice 7 block.
		await page.setViewportSize({ width: 1440, height: 900 });
		// Tutorial-dismissed is the only init we need; the test fixture's
		// empty storageState already guarantees no stale preferences.
		// (Earlier draft cleared 'btw:preferences' here, which broke the
		// reload-persistence test because addInitScript runs on every
		// navigation including reload.)
		await page.addInitScript(() => {
			localStorage.setItem('tutorial-dismissed', 'true');
		});
		await page.goto('/app');
	});

	test('Wiki labels character prose Biography and location prose Body below the structured fields', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Location', name: 'Edoras' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		for (const [name, label] of [['Aragorn', 'Biography'], ['Edoras', 'Body']]) {
			await win.locator('.entry', { hasText: name }).click();
			const bodySection = win.locator('.entity-detail-body');
			await expect(bodySection).toBeVisible();
			await expect(bodySection).not.toHaveClass(/no-divider/);
			await expect(bodySection.locator('.body-eyebrow')).toHaveText(label);
			await expect(bodySection.locator('.body-divider')).toBeVisible();
		}
	});

	test('saving Markdown in Body preserves formatting and entity chips after reload', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await win.locator('.entry', { hasText: 'Aragorn' }).click();

		// Switch to edit mode.
		await win.locator('.mode-toggle').click();

		// Type into Body textarea. The body field is the textarea inside
		// .entity-detail-body that doesn't have a label header.
		const bodyTextarea = win.locator('.entity-detail-body textarea.field-textarea');
		await bodyTextarea.fill('# Departure\n\nAragorn rode with **[[Boromir]]** through *Edoras*.\n\n- Bring supplies\n\n`[[Boromir]]`\n\n<script>window.markdownExecuted = true</script>');
		await bodyTextarea.blur();

		// Toggle back to view mode.
		await win.locator('.mode-toggle').click();

		// Body view-mode renders WikiLinkText → EntityLink chip for Boromir.
		const bodyView = win.locator('.entity-detail-body .readonly-textarea');
		await expect(bodyView).toContainText('rode with');
		await expect(bodyView.locator('strong .entity-chip-name', { hasText: 'Boromir' })).toBeVisible();
		await expect(bodyView.getByRole('heading', { name: 'Departure' })).toBeVisible();
		await page.reload();
		await expect(bodyView.getByRole('heading', { name: 'Departure' })).toBeVisible();
		await expect(bodyView.locator('em')).toHaveText('Edoras');
		await expect(bodyView.getByRole('listitem')).toHaveText('Bring supplies');
		await expect(bodyView.locator('code')).toHaveText('[[Boromir]]');
		await expect(bodyView.locator('script')).toHaveCount(0);
		await bodyView.getByRole('button', { name: 'Boromir', exact: true }).click();
		await expect(win.locator('.entity-detail-title-text')).toHaveText('Boromir');
	});

	test('clicking a [[Name]] chip in Body swaps Wiki content in-window (no new window)', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		await page.goto('/app');

		// Pre-seed Aragorn's body via API so the test is fast + deterministic.
		const aragorn = await (await request.get('/api/entities')).json();
		const aragornEntity = aragorn.find((e: { name: string }) => e.name === 'Aragorn');
		await request.patch(`/api/entities/${aragornEntity.id}`, {
			data: { data: { body: 'Aragorn rode with [[Boromir]] through Edoras.' } }
		});
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await win.locator('.entry', { hasText: 'Aragorn' }).click();
		await expect(win.locator('.entity-detail-title-text')).toHaveText('Aragorn');

		// Count windows before clicking the chip.
		const allWindowsBefore = await page.locator('.window').count();

		// Click the Boromir chip in the body view.
		await win
			.locator('.entity-detail-body .readonly-textarea .entity-chip-name', {
				hasText: 'Boromir'
			})
			.click();

		// Wiki window now shows Boromir; window count unchanged (in-window swap).
		await expect(win.locator('.entity-detail-title-text')).toHaveText('Boromir');
		const allWindowsAfter = await page.locator('.window').count();
		expect(allWindowsAfter).toBe(allWindowsBefore);
	});

	test('copied ID links survive renames, support labels, and navigate to the intended duplicate', async ({ page, request }) => {
		const target = await (await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } })).json();
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await page.goto('/app');
		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await win.locator('.entry', { hasText: 'Boromir' }).first().click();
		// Select the intended duplicate through a seeded ID link, independent of sidebar order.
		const source = (await (await request.get('/api/entities')).json()).find((e: { name: string }) => e.name === 'Aragorn');
		await request.patch(`/api/entities/${source.id}`, { data: { data: { body: `[[#${target.id}|the captain]]` } } });
		await page.reload();
		await win.locator('.entry', { hasText: 'Aragorn' }).click();
		const windowCount = await page.locator('.window').count();
		await win.getByRole('button', { name: 'the captain', exact: true }).click();
		await expect(win.locator('.entity-detail-host')).toHaveAttribute('data-entity-id', target.id);
		expect(await page.locator('.window').count()).toBe(windowCount);

		await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
			writeText: async () => { throw new Error('Clipboard denied'); }
		} }));
		await win.getByRole('button', { name: 'Copy Wiki link' }).click();
		const fallback = win.getByRole('textbox', { name: 'Wiki link', exact: true });
		await expect(fallback).toHaveValue(`[[#${target.id}]]`);
		await fallback.click();
		expect(await fallback.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0))).toBe(`[[#${target.id}]]`);

		await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
			writeText: async (text: string) => { sessionStorage.setItem('copied-wiki-link', text); }
		} }));
		await win.getByRole('button', { name: 'Copy Wiki link' }).click();
		await expect(win.getByRole('status')).toHaveText('Wiki link copied.');
		const copied = await page.evaluate(() => sessionStorage.getItem('copied-wiki-link'));
		expect(copied).toBe(`[[#${target.id}]]`);
		await win.locator('.entry', { hasText: 'Aragorn' }).click();
		await expect(win.getByRole('status')).toBeEmpty();
		await win.locator('.mode-toggle').click();
		const body = win.locator('.entity-detail-body textarea');
		await body.fill(`${copied} [[#${target.id}|the captain]] [[Boromir|my companion]]`);
		await expect(win.locator('.preview-chip')).toHaveText(['Boromir', 'the captain', 'my companion']);
		await body.blur();
		await win.locator('.mode-toggle').click();
		await request.patch(`/api/entities/${target.id}`, { data: { name: 'Captain Boromir' } });
		await page.reload();
		await win.locator('.entity-detail-body').getByRole('button', { name: 'Captain Boromir', exact: true }).click();
		await expect(win.locator('.entity-detail-title-text')).toHaveText('Captain Boromir');
		await expect(win.locator('.entity-detail-host')).toHaveAttribute('data-entity-id', target.id);
	});

	test('preview pane appears in edit mode when Body draft contains a resolved [[Name]]', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		// Default Playwright viewport (1280x720) is comfortably above the
		// 480px mobile gate, so the preview pane is enabled by default.
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await win.locator('.entry', { hasText: 'Aragorn' }).click();
		await win.locator('.mode-toggle').click();

		const bodyTextarea = win.locator('.entity-detail-body textarea.field-textarea');
		const preview = win.locator('.entity-detail-body .wiki-link-preview');

		// Empty draft → no preview pane.
		await expect(preview).toHaveCount(0);

		// Partial bracket → still no preview (gate evaluates parsed segments,
		// not raw '[[' inclusion).
		await bodyTextarea.fill('rode with [[Cha');
		await expect(preview).toHaveCount(0);

		// Full resolved marker → preview pane appears with one decorative chip.
		await bodyTextarea.fill('rode with [[Boromir]] all the way');
		await expect(preview).toBeVisible();
		await expect(preview.locator('.preview-chip', { hasText: 'Boromir' })).toBeVisible();

		// Unknown name → no chip, no pane.
		await bodyTextarea.fill('rode with [[Faramir]]');
		await expect(preview).toHaveCount(0);
	});

	test('Settings → Editor section toggle disables the preview pane', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await request.post('/api/entities', { data: { type: 'Character', name: 'Boromir' } });
		await page.goto('/app');

		// Open Settings → Editor and uncheck the toggle.
		await page.click('button[title="Settings"]');
		const settings = page.locator('.window[aria-label="Settings"]');
		await expect(settings).toBeVisible();
		await settings.locator('.sidebar-item', { hasText: 'Editor' }).click();
		await expect(settings.locator('h2', { hasText: 'Editor' })).toBeVisible();

		const checkbox = settings.locator('input[type="checkbox"]');
		await expect(checkbox).toBeChecked();
		await checkbox.uncheck();
		await expect(checkbox).not.toBeChecked();

		// Now open Wiki and confirm the preview pane stays hidden.
		await page.click('button[title="Wiki"]');
		const wiki = page.locator('.window[aria-label="Wiki"]');
		await wiki.locator('.entry', { hasText: 'Aragorn' }).click();
		await wiki.locator('.mode-toggle').click();
		const bodyTextarea = wiki.locator('.entity-detail-body textarea.field-textarea');
		await bodyTextarea.fill('Aragorn rode with [[Boromir]].');

		// Preference is off — pane should NOT render even though [[Boromir]] resolves.
		await expect(wiki.locator('.entity-detail-body .wiki-link-preview')).toHaveCount(0);
	});

	test('linkPreviewEnabled preference persists across reload', async ({ page, request }) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await page.goto('/app');

		// Toggle the preference off.
		await page.click('button[title="Settings"]');
		const settings = page.locator('.window[aria-label="Settings"]');
		await settings.locator('.sidebar-item', { hasText: 'Editor' }).click();
		await settings.locator('input[type="checkbox"]').uncheck();

		// Reload the page.
		await page.reload();

		// Select Editor in the restored Settings window and verify the checkbox is still off.
		await expect(settings).toBeVisible();
		await settings.locator('.sidebar-item', { hasText: 'Editor' }).click();
		await expect(settings.locator('input[type="checkbox"]')).not.toBeChecked();
	});

	test('Body textarea is below the structured editor branch (placement order)', async ({
		page,
		request
	}) => {
		await request.post('/api/entities', { data: { type: 'Character', name: 'Aragorn' } });
		await page.goto('/app');

		await page.click('button[title="Wiki"]');
		const win = page.locator('.window[aria-label="Wiki"]');
		await win.locator('.entry', { hasText: 'Aragorn' }).click();

		// CharacterEditorBody renders the avatar + role + relationships + details.
		// The Body section sits AFTER it (Pass 1 placement decision).
		// Use bounding boxes to verify visual order (top-down).
		const charBody = win.locator('.char-detail').first();
		const wikiBody = win.locator('.entity-detail-body').first();
		const charBox = await charBody.boundingBox();
		const wikiBox = await wikiBody.boundingBox();
		expect(charBox).not.toBeNull();
		expect(wikiBox).not.toBeNull();
		if (charBox && wikiBox) {
			expect(wikiBox.y).toBeGreaterThan(charBox.y);
		}
	});
});
