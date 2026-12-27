import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { hideOutOfScope, playhead } from '$lib/features/timeline/playhead-store.js';
import { preferences } from '$lib/os/preferences-store.js';
import { boardImport } from '$lib/features/whiteboard/send-to-board.js';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { drainPendingCommit } from '$lib/util/pending-commit.js';

// jsdom has no canvas color conversion; keep the real capture and caption.
vi.mock(import('$lib/features/whiteboard/graph-import.js'), async original => ({
	...await original(), colorHex: () => '#888888'
}));

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const positions: { entityId: string; width: number; height: number }[] = [];

function holdFirstWrite(path: string, method: 'PUT' | 'POST') {
	const respond = fetch;
	const bodies: unknown[] = [];
	let release!: (response?: Response) => void;
	const gate = new Promise<Response | undefined>(resolve => { release = resolve; });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === path && init?.method === method) {
			bodies.push(JSON.parse(String(init.body)));
			if (bodies.length === 1) return (await gate) ?? respond(url, init);
		}
		return respond(url, init);
	});
	return { bodies, release };
}

beforeEach(async () => {
	positions.length = 0;
	vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') {
			if (init?.method === 'POST') return Response.json({ id: 'act', data: {}, ...JSON.parse(String(init.body)) });
			return Response.json(['Mara', 'Nell', 'Ivo'].map(name => ({ id: name, name, type: 'Character', data: {} })));
		}
		if (url === '/api/relationships') {
			if (init?.method === 'POST') return Response.json({ id: 'new-link', ...JSON.parse(String(init.body)) });
			return Response.json([{ id: 'allies', fromId: 'Mara', toId: 'Nell', type: 'allied_with' }]);
		}
		if (url === '/api/canvas-positions' && init?.method === 'PUT') positions.push(...JSON.parse(String(init.body)));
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

it('coalesces moves of several cards into one save with the last position of each', async () => {
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	release();
	const left = (name: RegExp) => Math.round(parseFloat(button(name).parentElement!.style.left));
	const x = left(/Open Ivo/);
	await fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
	await fireEvent.keyDown(button(/Open Nell/), { key: 'ArrowLeft' });
	await fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(bodies).toMatchObject([[{ entityId: 'Ivo', x: x + 16 }, { entityId: 'Nell', x: left(/Open Nell/) }]]);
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

it.each(['unfilter', 'filter', 'delete', 'unchanged'])('limits queued layout to nodes visible at Apply and execution: %s', async change => {
	const ivoPosition = () => button(/Open Ivo/).parentElement!.style.left;
	const original = ivoPosition();
	if (change === 'unfilter') await fireEvent.click(button('Connected only'));
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	await fireEvent.click(button('Toggle layout settings'));
	const firstCount = change === 'unfilter' ? 2 : 3;
	try {
		await fireEvent.click(button('Apply layout'));
		await waitFor(() => expect(bodies).toHaveLength(1));
		expect(bodies[0]).toHaveLength(firstCount);
		await fireEvent.click(button('Apply layout'));
		if (change === 'unfilter' || change === 'filter') await fireEvent.click(button('Connected only'));
		if (change === 'delete') await entities.deleteEntity('Ivo');
		expect(bodies).toHaveLength(1);
	} finally {
		release();
	}
	await drainPendingCommit(true);
	const expected = change === 'unchanged' ? ['Mara', 'Nell', 'Ivo'] : ['Mara', 'Nell'];
	expect(bodies.slice(1)).toMatchObject([expected.map(entityId => ({ entityId }))]);
	if (change === 'unfilter') expect(ivoPosition()).toBe(original);
});

it('excludes a deleted ghost from queued layouts before the interval refresh arrives', async () => {
	const prefs = get(preferences);
	const respond = fetch;
	let finishRefresh!: (rows: Response) => void;
	const refresh = new Promise<Response>(resolve => { finishRefresh = resolve; });
	let initial = true;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url !== '/api/intervals') return respond(url, init);
		if (!initial) return refresh;
		initial = false;
		return Response.json([{ entityId: 'Ivo', startPosition: 0, endPosition: 1 }]);
	});
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	let deletion: Promise<void> | undefined;
	try {
		await intervals.load();
		preferences.set({ ...prefs, graph: { ...prefs.graph, showGhostTrails: true } });
		hideOutOfScope.set(true);
		playhead.scrubTo(1);
		await fireEvent.click(button('Toggle layout settings'));
		await fireEvent.click(button('Apply layout'));
		await waitFor(() => expect(bodies).toHaveLength(1));
		expect(bodies[0]).toHaveLength(3);
		await fireEvent.click(button('Apply layout'));
		deletion = entities.deleteEntity('Ivo');
		await waitFor(() => expect(screen.queryByRole('button', { name: /Open Ivo/ })).toBeNull());
		expect(get(intervals)).toMatchObject([{ entityId: 'Ivo' }]);
		release();
		await drainPendingCommit(true);
		expect(bodies.slice(1)).toMatchObject([[{ entityId: 'Mara' }, { entityId: 'Nell' }]]);
	} finally {
		release();
		finishRefresh(Response.json([]));
		await deletion;
		playhead.dismiss();
		hideOutOfScope.set(false);
		preferences.set(prefs);
	}
});

it('uses the type order at Apply, not a subsequent unapplied reorder', async () => {
	await entities.createEntity('Act', 'Opening');
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	await fireEvent.click(button('Toggle layout settings'));
	try {
		await fireEvent.click(button('Apply layout'));
		await waitFor(() => expect(bodies).toHaveLength(1));
		expect(bodies[0]).toHaveLength(4);
		const act = screen.getByText('Act', { selector: 'li span' });
		const character = screen.getByText('Character', { selector: 'li span' });
		await fireEvent.dragStart(act);
		await fireEvent.drop(character);
		await fireEvent.click(button('Apply layout'));
		await fireEvent.dragStart(character);
		await fireEvent.drop(act);
	} finally {
		release();
	}
	await drainPendingCommit(true);
	expect(bodies).toHaveLength(2);
	expect(bodies[0]).toHaveProperty('0.entityId', 'Mara');
	expect(bodies[1]).toHaveProperty('0.entityId', 'act');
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

async function draftConnection() {
	await startConnection(/Open Ivo/);
	await fireEvent.keyDown(button(/Open Mara/), { key: 'Enter' });
	await fireEvent.input(screen.getByPlaceholderText('Label (optional)'), { target: { value: 'Unsaved text' } });
}

it('keeps a rejected draft through filtering and sends exactly one identical retry when visible', async () => {
	await entities.createEntity('Act', 'Opening');
	await draftConnection();
	const [type, start, end] = screen.getAllByRole('combobox');
	await fireEvent.change(type, { target: { value: 'rivals' } });
	for (const field of [start, end]) await fireEvent.change(field, { target: { value: 'act' } });
	const { bodies, release } = holdFirstWrite('/api/relationships', 'POST');
	try {
		await fireEvent.click(button('Save'));
		expect(bodies).toEqual([{
			fromId: 'Ivo', toId: 'Mara', type: 'rivals', label: 'Unsaved text', startActId: 'act', endActId: 'act'
		}]);
		await fireEvent.click(button('Connected only'));
	} finally {
		release(new Response('Rejected', { status: 400 }));
	}
	expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save.*show both nodes/i);
	expect(button('Save')).toBeDisabled();
	const label = screen.getByDisplayValue('Unsaved text');
	await fireEvent.keyDown(label, { key: 'Enter' });
	button(/Open Nell/).focus();
	expect(await screen.findByRole('button', { name: 'Connect node' })).toBeDisabled();
	await fireEvent.click(button('Connected only'));
	expect(button('Save')).toBeEnabled();
	expect(screen.getByRole('alert')).toHaveTextContent(/couldn't save/i);
	await fireEvent.click(button('Connected only'));
	expect(button('Save')).toBeDisabled();
	await fireEvent.click(button('Connected only'));
	expect(label).toHaveValue('Unsaved text');
	expect(button('Save')).toBeEnabled();
	expect(bodies).toHaveLength(1);
	await fireEvent.click(button('Save'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(bodies).toEqual([bodies[0], bodies[0]]);
	expect(get(relationships)).toMatchObject([{ id: 'allies' }, { id: 'new-link', label: 'Unsaved text' }]);
});

it('protects a pending Enter save, then closes on success while filtered', async () => {
	await draftConnection();
	const { bodies, release } = holdFirstWrite('/api/relationships', 'POST');
	try {
		await fireEvent.keyDown(screen.getByDisplayValue('Unsaved text'), { key: 'Enter' });
		expect(bodies).toHaveLength(1);
		await fireEvent.click(button('Connected only'));
		await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
		expect(button('Cancel')).toBeDisabled();
		expect(screen.getByDisplayValue('Unsaved text')).toBeDisabled();
		button(/Open Nell/).focus();
		expect(await screen.findByRole('button', { name: 'Connect node' })).toBeDisabled();
	} finally {
		release();
	}
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(button(/Open Ivo/)).toBeInTheDocument();
	await fireEvent.click(button('Connected only'));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(bodies).toHaveLength(1);
});

it('does not submit when Enter activates Cancel', async () => {
	await draftConnection();
	const cancel = button('Cancel');
	// jsdom does not dispatch the native click after an uncancelled Enter.
	expect(await fireEvent.keyDown(cancel, { key: 'Enter' })).toBe(true);
	await fireEvent.click(cancel);
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(get(relationships)).toHaveLength(1);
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

it('bounds a stalled Story Graph batch without dropping the next move', async () => {
	const { release, bodies } = holdFirstWrite('/api/canvas-positions', 'PUT');
	vi.useFakeTimers();
	try {
		await fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
		await vi.advanceTimersByTimeAsync(500);
		expect(bodies).toHaveLength(1);
		await fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
		const done = vi.fn();
		const leaving = drainPendingCommit(true).then(done);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(bodies).toHaveLength(2);
		expect(done).toHaveBeenCalledOnce();
		await leaving;
	} finally {
		release();
		vi.useRealTimers();
	}
});

it('shows a refused batch in the graph and saves the next move', async () => {
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	const move = () => fireEvent.keyDown(button(/Open Ivo/), { key: 'ArrowRight' });
	await move();
	release(new Response('Rejected', { status: 400 }));
	await drainPendingCommit(true);
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	const warning = screen.queryByRole('alert')?.textContent;
	await move();
	await drainPendingCommit(true);
	await flushPendingWrites();
	expect(bodies).toHaveLength(2);
	expect(positions).toMatchObject([{ entityId: 'Ivo', x: Math.round(parseFloat(button(/Open Ivo/).parentElement!.style.left)) }]);
	expect(warning).toMatch(/save graph positions/i);
	expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['refused', 'stalled', 'saved'])('keeps manual moves around a %s Story Graph layout', async outcome => {
	const card = button(/Open Ivo/);
	const move = () => fireEvent.keyDown(card, { key: 'ArrowRight' });
	const left = () => Math.round(parseFloat(card.parentElement!.style.left));
	const before = left();
	const other = button(/Open Nell/).parentElement!;
	const original = other.style.left;
	const { bodies, release } = holdFirstWrite('/api/canvas-positions', 'PUT');
	const respond = fetch;
	const batch = vi.fn();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/canvas-positions' && init?.method === 'PUT' && JSON.parse(String(init.body)).length > 1) {
			batch();
			if (outcome === 'refused') return new Response('Rejected', { status: 400 });
			if (outcome === 'stalled') return new Promise<Response>(() => {});
		}
		return respond(url, init);
	});
	await fireEvent.click(button('Toggle layout settings'));
	vi.useFakeTimers();
	try {
		await move();
		await vi.advanceTimersByTimeAsync(outcome === 'saved' ? 640 : 160);
		await fireEvent.click(button('Apply layout'));
		if (outcome === 'saved') await move();
		release();
		await vi.waitFor(() => expect(batch).toHaveBeenCalledOnce());
		if (outcome === 'stalled') {
			await move();
			await vi.advanceTimersByTimeAsync(30_000);
		}
		await drainPendingCommit(true);
		const expected = before + (outcome === 'refused' ? 8 : 16);
		expect(bodies[0]).toMatchObject([{ entityId: 'Ivo', x: before + 8 }]);
		expect(positions.filter(row => row.entityId === 'Ivo').at(-1)).toMatchObject({ x: expected });
		expect(left()).toBe(expected);
		if (outcome !== 'saved') expect(other.style.left).toBe(original);
		else expect(other.style.left).not.toBe(original);
	} finally {
		release();
		failedWrites.set([]);
		vi.useRealTimers();
	}
});

it('gives a 4,001-card layout one story-switch deadline, not one per batch', async () => {
	// Exercise the actual batching loop without mounting thousands of DOM nodes.
	const layout = vi.spyOn(await import('$lib/features/graph/type-layout.js'), 'layoutByType')
		.mockReturnValueOnce(Array.from({ length: 4001 }, (_, x) => ({ id: `card-${x}`, x, y: 0 })));
	const batches: number[] = [];
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/canvas-positions' && init?.method === 'PUT') {
			batches.push(JSON.parse(String(init.body)).length);
			return new Promise<Response>(() => {});
		}
		return respond(url, init);
	});
	vi.useFakeTimers();
	try {
		await fireEvent.click(button('Toggle layout settings'));
		await fireEvent.click(button('Apply layout'));
		await vi.waitFor(() => expect(batches).toEqual([2000]));
		const leave = vi.fn();
		const switching = drainPendingCommit(true).then(flushPendingWrites).then(leave);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(leave).toHaveBeenCalledOnce();
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't confirm that the last card positions were saved. Move the cards again, or reload to check.");
		await switching;
	} finally {
		await vi.advanceTimersByTimeAsync(90_000);
		layout.mockRestore();
		vi.useRealTimers();
	}
	expect(batches).toEqual([2000, 2000, 1]);
});
