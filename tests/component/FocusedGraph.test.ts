import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FocusedGraph from '$lib/features/graph/FocusedGraph.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { flushPendingWrites } from '$lib/stores/pending-writes.js';
import { drainPendingCommit } from '$lib/util/pending-commit.js';

const writes: string[] = [];

beforeEach(async () => {
	writes.length = 0;
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') {
			return Response.json(['A', 'B', 'C', 'D'].map(id => ({ id, name: id, type: 'Character', data: {} })));
		}
		if (url === '/api/relationships') {
			return Response.json(['AB', 'BC', 'CD'].map(id => ({ id, fromId: id[0], toId: id[1], type: 'allied_with' })));
		}
		if (url.startsWith('/api/canvas-positions/window/') && init?.method) writes.push(init.method);
		return Response.json([]);
	});
	await Promise.all([entities.load(), relationships.load()]);
});

afterEach(() => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('does not recreate positions after closing a moved graph before the debounce fires', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(writes).toEqual(['PUT']);
	await fireEvent.keyDown(card, { key: 'ArrowDown' });
	windowStore.close(windowId);
	view.unmount();
	await drainPendingCommit(true);
	await vi.runAllTimersAsync();
	expect(writes).toEqual(['PUT', 'DELETE']);
});

it('saves a moved card before sign-out if the window still exists at unmount', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	view.unmount();
	await drainPendingCommit(true);
	await flushPendingWrites();
	expect(writes).toEqual(['PUT']);
	await vi.runAllTimersAsync();
	expect(writes).toEqual(['PUT']);
});

it('names the two-hop view and stops before a third connection', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	render(FocusedGraph, { windowId });
	await screen.findByRole('button', { name: /Open B/ });
	expect(screen.queryByRole('button', { name: /Open C/ })).toBeNull();
	const view = screen.getByRole('combobox', { name: 'View' });
	await fireEvent.change(view, { target: { value: 'reachable' } });
	expect(view).toHaveDisplayValue('Within two hops');
	expect(screen.getByRole('button', { name: /Open B/ })).toBeVisible();
	expect(screen.getByRole('button', { name: /Open C/ })).toBeVisible();
	expect(screen.queryByRole('button', { name: /Open D/ })).toBeNull();
});
