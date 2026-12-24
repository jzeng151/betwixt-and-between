import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import { boardImport } from '$lib/features/whiteboard/send-to-board.js';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { drainPendingCommit } from '$lib/util/pending-commit.js';

// jsdom has no canvas color conversion; keep the real capture and caption.
vi.mock(import('$lib/features/whiteboard/graph-import.js'), async original => ({
	...await original(), colorHex: () => '#888888'
}));

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const positions: { entityId: string; width: number; height: number }[] = [];

beforeEach(async () => {
	positions.length = 0;
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') {
			return Response.json(['Mara', 'Nell', 'Ivo'].map(name => ({ id: name, name, type: 'Character', data: {} })));
		}
		if (url === '/api/relationships') {
			if (init?.method === 'POST') return Response.json({ id: 'new-link', ...JSON.parse(String(init.body)) });
			return Response.json([{ id: 'allies', fromId: 'Mara', toId: 'Nell', type: 'allied_with' }]);
		}
		if (url === '/api/canvas-positions' && init?.method === 'PUT') positions.push(JSON.parse(String(init.body)));
		return Response.json([]);
	});
	await Promise.all([entities.load(), relationships.load()]);
	render(StoryGraph);
	await screen.findByRole('button', { name: /Open Ivo/ });
});

afterEach(() => {
	cleanup();
	boardImport.set(null);
	for (const win of get(windowStore)) windowStore.close(win.id);
	vi.unstubAllGlobals();
});

it('lays out and saves only visible nodes, preserving a hidden node’s manual position', async () => {
	const ivoPosition = () => button(/Open Ivo/).parentElement!.style.left;
	await fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
	await drainPendingCommit(true);
	const moved = ivoPosition();
	expect(positions.map(p => p.entityId)).toEqual(['Ivo']);
	positions.length = 0;

	await fireEvent.click(button('Connected only'));
	expect(screen.queryByRole('button', { name: /Open Ivo/ })).toBeNull();
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	await drainPendingCommit(true);
	expect(positions.map(p => p.entityId).sort()).toEqual(['Mara', 'Nell']);
	for (const p of positions) expect(p).toMatchObject({ width: 142, height: 42 });
	await fireEvent.click(button('Connected only'));
	expect(ivoPosition()).toBe(moved);
});

async function startConnection(source: RegExp) {
	button(source).focus();
	await fireEvent.click(await screen.findByRole('button', { name: 'Connect node' }), { detail: 0 });
}

it('cancels an in-progress connection when filtering hides the source, restoring Enter to open', async () => {
	await startConnection(/Open Ivo/);
	await fireEvent.click(button('Connected only'));
	await fireEvent.keyDown(button(/Open Mara/), { key: 'Enter' });
	expect(screen.queryByRole('dialog', { name: 'Define relationship' })).toBeNull();
	expect(windowStore.findOpenEditorFor('Mara')).toBeDefined();

	// Starting over with a visible source must still allow saving.
	await startConnection(/Open Mara/);
	await fireEvent.keyDown(button(/Open Nell/), { key: 'Enter' });
	await fireEvent.click(button('Save'));
	await waitFor(() => expect(get(relationships)).toMatchObject([
		{ id: 'allies' }, { id: 'new-link', fromId: 'Mara', toId: 'Nell' }
	]));
});

it('keeps a visible connection but dismisses its form when the legend hides the endpoints', async () => {
	await startConnection(/Open Mara/);
	await fireEvent.click(button('Connected only'));
	await fireEvent.keyDown(button(/Open Nell/), { key: 'Enter' });
	expect(button('Save')).toBeEnabled();
	await fireEvent.click(button('Toggle allied with edges'));
	expect(screen.queryByRole('dialog', { name: 'Define relationship' })).toBeNull();
	await fireEvent.click(button('Connected only'));
	expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});

it('sends just the connected nodes to the whiteboard with the active filter in the caption', async () => {
	await fireEvent.click(button('Connected only'));
	await fireEvent.click(button('Send graph to whiteboard'));
	await fireEvent.click(screen.getByRole('menuitem', { name: /Send editable diagram/ }));
	expect(get(boardImport)).toMatchObject({
		kind: 'diagram', graph: { nodes: [{ id: 'Mara' }, { id: 'Nell' }], edges: [{ id: 'allies' }] },
		caption: expect.stringContaining('Connected only')
	});
});
