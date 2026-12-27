import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import FocusedGraph from '$lib/features/graph/FocusedGraph.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { flushPositions } from '$lib/features/graph/position-queue.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

type Row = { entityId: string; x: number; y: number; pinned?: number };
const rows = new Map<string, Row>();
const writes: Row[][] = [];
const reads: string[] = [];
let fail = false;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const position = (name: string) => {
	const { left, top } = button(new RegExp(`Open ${name}`)).parentElement!.style;
	return [parseFloat(left), parseFloat(top)];
};

beforeEach(async () => {
	reads.length = writes.length = 0;
	rows.clear();
	fail = false;
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Response.json(['Brine', 'Cinder', 'Delta'].map(id => ({ id, name: id, type: 'Character', data: {} })));
		if (url === '/api/relationships') return Response.json([{ id: 'BC', fromId: 'Brine', toId: 'Cinder', type: 'allied_with' }]);
		if (!url.startsWith('/api/canvas-positions')) return Response.json([]);
		if (!init?.method) {
			reads.push(url);
			return Response.json([...rows.values()].reverse());
		}
		if (init.method === 'DELETE') return Response.json({});
		const sent: Row[] = [JSON.parse(String(init.body))].flat();
		writes.push(sent);
		if (fail) return new Response('Refused', { status: 400 });
		for (const row of sent) rows.set(row.entityId, { pinned: 0, ...rows.get(row.entityId), ...row });
		return Response.json(sent);
	});
	await Promise.all([entities.load(), relationships.load()]);
});

afterEach(async () => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	await flushPositions();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

for (const graph of ['story', 'focused']) {
	it(`${graph}: clicking an unmoved card does not save its fallback position`, async () => {
		if (graph === 'story') render(StoryGraph);
		else render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
		const card = await screen.findByRole('button', { name: /Open Brine/ });
		card.setPointerCapture = vi.fn();
		const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
		await fireEvent.pointerDown(card, pointer);
		await fireEvent.pointerUp(card, pointer);
		await flushPositions();
		expect(writes).toEqual([]);
	});

	it.each([true, false])(`${graph}: moving Brine remembers separated Cinder (first save fails: %s)`, async refused => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		const open = async () => {
			const view = graph === 'story' ? render(StoryGraph) : render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
			await screen.findByRole('button', { name: /Open Brine/ });
			return view;
		};
		const view = await open();
		expect(position('Brine')).toEqual([0, 0]);
		expect(position('Cinder')).toEqual([0, 58]);
		expect(writes).toEqual([]);
		const move = () => fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
		if (refused) {
			fail = true;
			await move();
			await flushPositions();
			expect(rows.get('Cinder')!.y).toBe(0);
			expect(screen.getByRole('alert')).toHaveTextContent(/save/i);
			fail = false;
		}
		for (let i = 0; i < 12; i++) await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
		if (!refused) await move();
		await move();
		await flushPositions();
		expect(screen.queryByRole('alert')).toBeNull();
		expect(writes.at(-1)).toHaveLength(2);
		expect(writes.at(-1)).toContainEqual(expect.objectContaining({ entityId: 'Brine', x: 400, y: 0 }));
		expect(writes.at(-1)).toContainEqual(expect.objectContaining({ entityId: 'Cinder', x: 0, y: 58 }));
		for (const row of writes.flat()) expect(row).not.toHaveProperty('pinned');
		view.unmount();
		await open();
		expect(position('Brine')).toEqual([400, 0]);
		expect(position('Cinder')).toEqual([0, 58]);
	});
}

it.each(['pin', 'unpin', 'Apply'])('preserves the pinned card first and commits the separation on %s', async action => {
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 0, y: 0, pinned: 1 });
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Cinder')).toEqual([0, 0]);
	expect(position('Brine')).toEqual([0, 58]);
	if (action === 'Apply') {
		await fireEvent.click(button('Toggle layout settings'));
		await fireEvent.click(button('Apply layout'));
	} else {
		await fireEvent.keyDown(button(action === 'pin' ? /Open Brine/ : /Open Cinder/), { key: 'ContextMenu' });
		await fireEvent.click(screen.getByRole('menuitem', { name: action === 'pin' ? 'Pin to canvas' : 'Unpin from canvas' }));
	}
	await flushPositions();
	for (const name of ['Brine', 'Cinder']) {
		const [x, y] = position(name);
		expect(rows.get(name)).toMatchObject({ x, y, pinned: name === 'Brine' ? Number(action === 'pin') : Number(action !== 'unpin') });
	}
});

it.each([0, 1])('Apply reserves another window’s newer move (pinned: %s)', async pinned => {
	rows.set('Brine', { entityId: 'Brine', x: 300, y: 0, pinned: 0 });
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
	await screen.findByRole('button', { name: /Open Brine/ });
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned });
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	await flushPositions();
	expect(writes[0].map(row => row.entityId)).toEqual(['Cinder']);
	expect(position('Brine')).toEqual([0, 0]);
	expect(rows.get('Brine')).toMatchObject({ x: 0, y: 0, pinned });
	expect(position('Cinder')).not.toEqual([0, 0]);
});

it('a former neighbour cannot displace a saved card after Apply', async () => {
	rows.set('Delta', { entityId: 'Delta', x: 0, y: 0, pinned: 1 });
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned: 0 });
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Brine')).toEqual([0, 0]);
	await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight' });
	await flushPositions();
	expect(writes[0].map(row => row.entityId)).toEqual(['Cinder']);
});

it('closing before the debounce keeps the whole repaired layout', async () => {
	for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
	const windowId = windowStore.openFocusedGraph(['Brine']);
	const view = render(FocusedGraph, { windowId });
	const brine = await screen.findByRole('button', { name: /Open Brine/ });
	await fireEvent.keyDown(brine, { key: 'ArrowRight' });
	windowStore.close(windowId);
	view.unmount();
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: 0, y: 58 });
	expect(rows.get('Brine')).toMatchObject({ x: 8, y: 0 });
});

it('leaves half-card offsets alone and writes nothing on close', async () => {
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 71, y: 0 });
	rows.set('Delta', { entityId: 'Delta', x: 0, y: 21 });
	const view = render(StoryGraph);
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Cinder')).toEqual([71, 0]);
	expect(position('Delta')).toEqual([0, 21]);
	view.unmount();
	await flushPositions();
	expect(writes).toEqual([]);
});

it('shares a bounded key by original entries, not window or current selection', async () => {
	const ids = ['Brine', 'Cinder', ...Array.from({ length: 55 }, () => crypto.randomUUID())];
	for (const focal of [ids, [...ids].reverse().concat('Brine'), ['Brine']]) {
		const windowId = windowStore.openFocusedGraph(focal);
		const view = render(FocusedGraph, { windowId });
		await screen.findByRole('button', { name: /Open Brine/ });
		windowStore.setFocalSet(windowId, ['Cinder']);
		view.unmount();
		render(FocusedGraph, { windowId });
		await screen.findByRole('button', { name: /Open Brine/ });
		cleanup();
	}
	expect(reads).toHaveLength(6);
	expect(new Set(reads.slice(0, 4)).size).toBe(1);
	expect(reads[0].length).toBeLessThan(256);
	expect(reads[4]).not.toBe(reads[0]);
	expect(reads[4]).toBe(reads[5]);
});
