import { Blob } from 'node:buffer';
import { isHttpError } from '@sveltejs/kit';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import * as route from '../../src/routes/api/preferences/+server.js';
import * as presets from '../../src/routes/api/preferences/presets/+server.js';
import * as profiles from '../../src/routes/api/preferences/profiles/+server.js';
import * as activate from '../../src/routes/api/preferences/profiles/[id]/activate/+server.js';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import Window from '$lib/os/Window.svelte';
import Settings from '$lib/components/apps/Settings.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { applyPreset } from '$lib/os/preferences-presets-client.js';
import { preferences } from '$lib/os/preferences-store.js';
import * as sync from '$lib/os/preferences-sync.js';

vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));

afterEach(() => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	sync.__resetSyncForTesting();
	vi.unstubAllGlobals();
});

it.each(['Retry save', 'Discard my change'])('%s covers graph, window and preset changes made outside Settings', async (choice) => {
	vi.stubGlobal('Blob', Blob); // PGlite uses arrayBuffer(), missing from jsdom's Blob.
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const event = (body?: unknown, id?: string): any => ({
		url: new URL('http://localhost/api/preferences'), params: { id },
		request: { json: async () => body, headers: new Headers() }, locals: { db, user, session: { userId: user.id } }
	});
	const active = async () => (await route.GET(event())).json();
	const a = await active();
	await route.PATCH(event({ version: a.version, set: { schemaVersion: 5, appearance: { accentColor: '#aaaaaa' } } }));
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string) => {
		if (url.endsWith('/profiles')) return profiles.GET(event());
		if (url.endsWith('/presets')) return presets.GET(event());
		return Response.json([]);
	});
	const destinations: string[] = [];
	let release!: () => void;
	let recovering = false;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let waiting = false;
	sync.__setFetchForTesting(async (_, init) => {
		if (recovering && (init?.method === 'PATCH') === (choice === 'Retry save')) {
			waiting = true;
			await gate;
		}
		if (init?.method !== 'PATCH') return route.GET(event());
		const patch = JSON.parse(String(init.body));
		destinations.push(patch.profileId);
		try { return await route.PATCH(event(patch)); }
		catch (e) {
			if (!isHttpError(e)) throw e;
			return Response.json(e.body, { status: e.status });
		}
	});
	sync.__setDebounceForTesting(100_000);
	await sync.hydratePreferences();
	const button = (name: string) => screen.getByRole('button', { name });
	render(StoryGraph);
	const id = windowStore.open('wiki');
	windowStore.resize(id, 650, 500);
	render(Window, { props: { ...get(windowStore).find((w) => w.id === id)!, title: 'Wiki' } });
	await profiles.POST(event({ name: 'Other' }));
	const b = await active();
	await fireEvent.click(button('Set default'));
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(screen.getByLabelText('Ghost trails'));
	await expect(sync.flushPendingPreferences()).rejects.toThrow(/switched profiles/);
	await fireEvent.change(screen.getByLabelText(/Scrubbing/), { target: { value: 'soft' } });
	windowStore.resize(id, 740, 500);
	await fireEvent.click(button('Set default'));
	applyPreset(get(preferences).appearance, { theme: 'light', accentColor: '#abcdef' });
	const expected = {
		graph: { showGhostTrails: true, hardFilter: false }, windows: { defaults: { wiki: { width: 740 } } },
		appearance: { accentColor: '#abcdef', theme: 'light' }
	};
	expect(get(preferences)).toMatchObject(expected);
	render(Settings);
	const alert = screen.getByRole('alert');
	for (const name of [/ghost trails/i, /dim edges/i, /wiki/i, /accent color/i]) expect(alert).toHaveTextContent(name);
	expect(destinations).toEqual([a.profileId]);
	if (choice === 'Retry save') await activate.POST(event(undefined, a.profileId));
	recovering = true;
	await fireEvent.click(button(choice));
	await vi.waitFor(() => expect(waiting).toBe(true));
	windowStore.resize(id, 760, 500);
	await fireEvent.click(button('Set default'));
	release();
	if (choice === 'Discard my change') {
		// Do not discard an edit made after the confirmation.
		await vi.waitFor(() => expect(button(choice)).toBeEnabled());
		expect(get(preferences).windows.defaults.wiki?.width).toBe(760);
		await fireEvent.click(button(choice));
	}
	await vi.waitFor(() => expect(get(sync.profileConflict)).toBeNull());
	if (choice === 'Retry save') {
		expected.windows.defaults.wiki.width = 760;
		expect((await active()).data).toMatchObject(expected);
		await activate.POST(event(undefined, b.profileId));
	} else {
		expect(get(preferences).appearance.accentColor).toBe('#aaaaaa');
		expect(get(preferences).windows.defaults.wiki).toBeUndefined();
		expect(get(preferences).graph).toEqual({ showGhostTrails: false, hardFilter: true });
	}
	expect(destinations).not.toContain(b.profileId);
	expect(await active()).toEqual(b);
}, 20_000);
