import { Blob } from 'node:buffer';
import { isHttpError } from '@sveltejs/kit';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import * as route from '../../src/routes/api/preferences/+server.js';
import * as presets from '../../src/routes/api/preferences/presets/+server.js';
import * as profile from '../../src/routes/api/preferences/profiles/[id]/+server.js';
import * as profiles from '../../src/routes/api/preferences/profiles/+server.js';
import * as activate from '../../src/routes/api/preferences/profiles/[id]/activate/+server.js';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import Window from '$lib/os/Window.svelte';
import Settings from '$lib/components/apps/Settings.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { applyPreset } from '$lib/os/preferences-presets-client.js';
import { preferences, __reloadFromStorageForTesting } from '$lib/os/preferences-store.js';
import * as sync from '$lib/os/preferences-sync.js';

vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));

afterEach(() => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	sync.__resetSyncForTesting();
	localStorage.removeItem('btw:preferences');
	localStorage.removeItem('btw:preferences:owner');
	__reloadFromStorageForTesting();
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

const accountWarning = 'You are signed in with another account. Sign in again with the account that made this change, then retry.';

async function writers(scenario = '') {
	vi.stubGlobal('Blob', Blob);
	const db = await createTestDb();
	const a = await seedTestUser(db);
	const b = await seedTestUser(db);
	let user: typeof a | null = a;
	const event = (who: typeof a | null, body?: unknown, headers?: HeadersInit): any => ({
		url: new URL('http://localhost/api/preferences'), params: {}, request: { json: async () => body, headers: new Headers(headers) },
		locals: { db, user: who, session: who && { userId: who.id } }
	});
	const active = async (who: typeof a) => (await route.GET(event(who))).json();
	for (const who of [a, b]) {
		const { profileId, version } = await (await profiles.POST(event(who, { name: who === a ? 'First draft' : 'Second draft' }))).json();
		await route.PATCH(event(who, { version, profileId, set: { schemaVersion: 5, appearance: { theme: 'dark', accentColor: who === a ? '#111111' : '#222222' } } }));
	}
	await presets.POST(event(a, { name: 'Orchid notes', appearance: { theme: 'dark', accentColor: '#aa00bb' } }));
	await presets.POST(event(b, { name: 'Sea notes', appearance: { theme: 'dark', accentColor: '#00bbcc' } }));
	const reads: string[] = [];
	const original = await active(a);
	const untouched = await active(b);
	const changedList = scenario === 'list changed writer' || scenario === 'stale list';
	let switchOnList = false;
	let omitWriter = false;
	const request: typeof fetch = async (url, init) => {
		try {
			if (/\/(profiles|presets)$/.test(String(url))) reads.push(`${user?.id}:${url}`);
			if (String(url).endsWith('/profiles')) {
				if (switchOnList) user = b;
				if (switchOnList && scenario === 'stale list') return await profiles.GET(event(b));
				return await profiles.GET(event(user, undefined, init?.headers));
			}
			if (String(url).endsWith('/presets')) return await presets.GET(event(user));
			if (init?.method === 'PATCH') return await route.PATCH(event(user, JSON.parse(String(init.body)), init.headers));
			const res = await route.GET(event(user, undefined, init?.headers));
			return omitWriter ? Response.json({ ...await res.json(), userId: undefined }) : res;
		} catch (e) {
			if (!isHttpError(e)) throw e;
			return Response.json(e.body, { status: e.status });
		}
	};
	vi.stubGlobal('fetch', request);
	return { a, b, request, active, original, untouched, reads, changedList, event,
		get user() { return user; }, set user(value) { user = value; },
		set switchOnList(value: boolean) { switchOnList = value; },
		set omitWriter(value: boolean) { omitWriter = value; }
	};
}

// Recreate the document's module singletons, but keep the browser storage and database.
async function freshTab(request: typeof fetch) {
	vi.resetModules();
	const tab = await import('$lib/os/preferences-sync.js');
	const store = await import('$lib/os/preferences-store.js');
	const { default: App } = await import('$lib/components/apps/Settings.svelte');
	const { mount, flushSync, unmount } = await import('svelte');
	tab.__setFetchForTesting(request);
	tab.__setDebounceForTesting(100_000);
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(App, { target });
	flushSync();
	const ui = within(target);
	const close = () => { if (target.isConnected) { unmount(app); target.remove(); tab.__resetSyncForTesting(); } };
	onTestFinished(close);
	await ui.findByText(/Orchid notes|Sea notes/);
	await ui.findByText(/Profile: (First|Second) draft/);
	return { tab, store, ui, fireEvent, close };
}

it.each(['slow', 'offline'])('%s first read keeps both changes for the starting owner on reload', async (failure) => {
	const { request, original, active, a } = await writers();
	const online = await freshTab(request);
	await online.tab.hydratePreferences();
	expect(localStorage.getItem('btw:preferences:owner')).toBe(a.id);
	let release!: () => void;
	const delay = new Promise<void>((resolve) => { release = resolve; });
	const offline = await freshTab(async () => {
		if (failure === 'slow') await delay;
		throw new Error('offline');
	});
	const read = offline.tab.hydratePreferences();
	if (failure === 'offline') await read;
	await offline.fireEvent.change(offline.ui.getByLabelText('Accent Color'), { target: { value: '#ab45cd' } });
	await offline.fireEvent.click(offline.ui.getByRole('button', { name: 'Editor' }));
	await offline.fireEvent.click(offline.ui.getByRole('checkbox', { name: /link preview/i }));
	release();
	await read;
	offline.close();
	const next = await freshTab(request);
	expect(next.store.preferences).not.toBe(offline.store.preferences);
	expect.soft(next.ui.getByLabelText('Accent Color')).toHaveValue('#ab45cd');
	await next.fireEvent.click(next.ui.getByRole('button', { name: 'Editor' }));
	expect(next.ui.getByRole('checkbox', { name: /link preview/i })).not.toBeChecked();
	expect(await active(a)).toEqual(original);
}, 20_000);

it.each([
	'retry', 'discard', 'switch on discard', 'reopen', 'signed out', 'list changed writer', 'stale list', 'missing writer', 'deleted then restored'
])('keeps the waiting writer separate in the default workspace: %s', async (scenario) => {
	const session = await writers(scenario);
	const { a, b, request, active, original, untouched, reads, changedList, event } = session;
	sync.__setFetchForTesting(request);
	sync.__setDebounceForTesting(100_000);
	const key = 'btw:preferences';
	const owner = `${key}:owner`;
	let otherCopy: string | null = null;
	if (scenario === 'discard' || scenario === 'retry') {
		// Capture the second tab's real local-only edit for replay after A has loaded.
		session.user = b;
		await sync.hydratePreferences();
		render(Settings);
		await screen.findByText('Sea notes');
		await fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
		await fireEvent.click(screen.getByRole('checkbox', { name: /link preview/i }));
		otherCopy = localStorage.getItem(key);
		expect(localStorage.getItem(owner)).toBe(b.id);
		expect(JSON.parse(otherCopy!)).toMatchObject({ editor: { linkPreviewEnabled: false }, appearance: { accentColor: '#222222' } });
		cleanup();
		sync.__resetSyncForTesting();
		localStorage.removeItem(key);
		localStorage.removeItem(owner);
		__reloadFromStorageForTesting();
		session.user = a;
	}
	await sync.hydratePreferences();
	render(Settings);
	await screen.findByText('Profile: First draft');
	await screen.findByText('Orchid notes');
	reads.length = 0;
	if (changedList || scenario === 'deleted then restored' || scenario === 'switch on discard') {
		await profiles.POST(event(a, { name: 'Other' }));
	} else session.user = b;
	if (otherCopy) {
		localStorage.setItem(key, otherCopy);
		localStorage.setItem(owner, b.id);
	}
	await fireEvent.click(screen.getByRole('radio', { name: 'Light' }));
	if (otherCopy) expect.soft(localStorage.getItem(key)).toBe(otherCopy);
	await expect(sync.flushPendingPreferences()).rejects.toThrow(session.user === b ? accountWarning : /switched profiles/);
	const click = async (name = 'Retry save') => {
		await fireEvent.click(screen.getByRole('button', { name }));
		await vi.waitFor(() => {
			if (get(sync.profileConflict)) expect(screen.getByRole('button', { name: 'Discard my change' })).toBeEnabled();
		});
	};
	if (scenario === 'deleted then restored') {
		await profile.DELETE({ ...event(a), params: { id: original.profileId } });
		await click();
		expect(screen.getByRole('alert')).toHaveTextContent(/deleted/i);
		await profiles.POST(event(a, { name: 'Restored', profileId: original.profileId }));
	} else {
		session.switchOnList = changedList;
		if (scenario === 'missing writer') { session.user = a; session.omitWriter = true; }
		if (scenario === 'switch on discard') session.user = b;
		await click(scenario === 'switch on discard' ? 'Discard my change' : 'Retry save');
		if (changedList) expect(session.user).toBe(b);
		expect(screen.getByRole('alert').textContent?.trim()).toBe(accountWarning);
		expect(screen.queryByText(/First draft|Second draft/)).toBeNull();
		expect(screen.getByRole('button', { name: 'Retry save' })).toBeEnabled();
		expect(screen.getByRole('button', { name: 'Discard my change' })).toBeEnabled();
		session.switchOnList = session.omitWriter = false;
		if (scenario === 'signed out') {
			session.user = null;
			await click();
			expect(screen.getByRole('alert')).toHaveTextContent(/sign in again/i);
		}
		if (changedList || scenario === 'switch on discard') await activate.POST({ ...event(a), params: { id: original.profileId } });
	}
	sync.applyPreferencePatch({ set: { graph: { showGhostTrails: true } } });
	if (scenario === 'discard') {
		// A cancelled navigation leaves the same document alive, still locked to A.
		const reload = vi.fn();
		vi.stubGlobal('location', { href: location.href, reload });
		await click('Discard my change');
		expect(screen.queryByText('Orchid notes')).toBeNull();
		expect(reload).toHaveBeenCalledOnce();
		expect(screen.getByRole('alert')).toHaveTextContent(accountWarning);
		await expect(sync.flushPendingPreferences()).rejects.toThrow(accountWarning);
		expect(await active(a)).toEqual(original);
		expect(await active(b)).toEqual(untouched);
		await click('Discard my change');
		expect(reload).toHaveBeenCalledTimes(2);
		cleanup();
		sync.__resetSyncForTesting();
		__reloadFromStorageForTesting();
		await sync.hydratePreferences();
		render(Settings);
		await screen.findByText('Sea notes');
		expect(screen.queryByText('Orchid notes')).toBeNull();
		await screen.findByText('Profile: Second draft');
		expect(screen.getByLabelText('Accent Color')).toHaveValue('#222222');
		expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
		expect(get(preferences).graph.showGhostTrails).toBe(false);
		await fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
		expect(screen.getByRole('checkbox', { name: /link preview/i })).not.toBeChecked();
	} else {
		if (scenario === 'reopen') {
			cleanup();
			render(Settings);
			expect(screen.getByRole('alert')).toHaveTextContent(accountWarning);
			expect.soft(reads).toEqual([]);
		}
		session.user = a;
		await click();
		if (scenario === 'retry' || scenario === 'reopen') {
			expect(screen.queryByText('Sea notes')).toBeNull();
			expect(reads.sort()).toEqual([`${a.id}:/api/preferences/presets`, `${a.id}:/api/preferences/profiles`]);
			await screen.findByText('Orchid notes');
			await screen.findByText('Profile: First draft');
		}
		expect(await active(a)).toMatchObject({ profileId: original.profileId, data: { appearance: { theme: 'light' }, graph: { showGhostTrails: true } } });
	}
	expect(get(sync.profileConflict)).toBeNull();
	if (otherCopy) {
		expect.soft(localStorage.getItem(owner)).toBe(b.id);
		expect(localStorage.getItem(key)).toBe(otherCopy);
	}
	if (scenario !== 'discard') expect(screen.getByRole('heading', { name: 'Appearance' })).toHaveFocus();
	expect(await active(b)).toEqual(untouched);
}, 20_000);