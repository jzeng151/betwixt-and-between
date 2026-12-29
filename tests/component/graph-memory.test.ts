import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import FocusedGraph from '$lib/features/graph/FocusedGraph.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { hideOutOfScope, playhead } from '$lib/features/timeline/playhead-store.js';
import { entityAliases } from '$lib/stores/entity-aliases.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { flushPositions } from '$lib/features/graph/position-queue.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

type Row = { entityId: string; x: number; y: number; pinned?: number };
const rows = new Map<string, Row>();
const writes: Row[][] = [];
const seeds: Row[][] = [];
const reads: string[] = [];
let fail = false;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const position = (name: string) => {
	const { left, top } = button(new RegExp(`Open ${name}`)).parentElement!.style;
	return [parseFloat(left), parseFloat(top)];
};

beforeEach(async () => {
	seeds.length = reads.length = writes.length = 0;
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
		const body = JSON.parse(String(init.body));
		if (Array.isArray(body.initial)) {
			seeds.push(body.initial);
			const added = body.initial.filter((row: Row) => !rows.has(row.entityId));
			for (const row of added) rows.set(row.entityId, { pinned: 0, ...row });
			return Response.json(added);
		}
		const sent: Row[] = [body].flat();
		writes.push(sent);
		if (fail) return new Response('Refused', { status: 400 });
		for (const row of sent) rows.set(row.entityId, { pinned: 0, ...rows.get(row.entityId), ...row });
		const saved = sent.map(row => rows.get(row.entityId));
		return Response.json(init.method === 'PUT' && url.includes('/window/') ? saved[0] : saved);
	});
	await Promise.all([entities.load(), relationships.load()]);
});

afterEach(async () => {
	cleanup();
	playhead.dismiss();
	hideOutOfScope.set(false);
	for (const win of get(windowStore)) windowStore.close(win.id);
	await flushPositions();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

for (const graph of ['story', 'focused']) {
	const open = () => graph === 'story' ? render(StoryGraph) : render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });

	if (graph === 'story') it(`${graph}: a second window cannot repair over the first window's move`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		open();
		await screen.findByRole('button', { name: /Open Brine/ });
		open();
		await vi.waitFor(() => expect(screen.getAllByRole('button', { name: /Open Brine/ })).toHaveLength(2));
		const [first, second] = screen.getAllByRole('button', { name: /Open Cinder/ });
		const brine = screen.getAllByRole('button', { name: /Open Brine/ })[1];
		vi.useFakeTimers();
		try {
			await fireEvent.keyDown(first, { key: 'ArrowRight', shiftKey: true });
			await vi.advanceTimersByTimeAsync(500);
			await flushPositions();
			expect(rows.get('Cinder')).toMatchObject({ x: 32, y: 58 });
			await fireEvent.keyDown(brine, { key: 'ArrowRight', shiftKey: true });
			await vi.advanceTimersByTimeAsync(500);
			await flushPositions();
			expect(writes.at(-1)!.map(row => row.entityId)).toEqual(['Brine']);
			expect(rows.get('Cinder')).toMatchObject({ x: 32, y: 58, pinned: 0 });
			expect(second.parentElement!.style.left).toBe('32px');
			const before = reads.length;
			await fireEvent.keyDown(brine, { key: 'ArrowRight' });
			await vi.advanceTimersByTimeAsync(500);
			expect(reads).toHaveLength(before);
		} finally { vi.useRealTimers(); }
	});

	it(`${graph}: a refused repair read saves just the writer's move and retries the repair later`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		open();
		const card = await screen.findByRole('button', { name: /Open Brine/ });
		const respond = fetch;
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('/api/canvas-positions') && !init?.method
			? Promise.resolve(new Response('Unavailable', { status: 503 })) : respond(url, init));
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await flushPositions();
		expect(writes[0].map(row => row.entityId)).toEqual(['Brine']);
		expect(rows.get('Cinder')!.y).toBe(0);
		vi.stubGlobal('fetch', respond);
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await flushPositions();
		expect(rows.get('Cinder')!.y).toBe(58);
		expect(rows.get('Brine')!.x).toBe(16);
	});

	it(`${graph}: retrying only the move settles a refused move and correction batch`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		open();
		const card = await screen.findByRole('button', { name: /Open Brine/ });
		fail = true;
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await flushPositions();
		expect(writes[0]).toHaveLength(2);
		expect(get(failedWrites)).toHaveLength(1);
		fail = false;
		const respond = fetch;
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) => init?.method ? respond(url, init) : Promise.resolve(new Response(null, { status: 503 })));
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await flushPositions();
		expect(writes[1].map(row => row.entityId)).toEqual(['Brine']);
		expect(rows.get('Brine')!.x).toBe(16);
		expect(get(failedWrites)).toEqual([]);
	});

	it(`${graph}: a refused batch clears only after both separate retries`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		open();
		await screen.findByRole('button', { name: /Open Brine/ });
		const move = async (name: string) => {
			await fireEvent.keyDown(button(new RegExp(`Open ${name}`)), { key: 'ArrowRight' });
			await flushPositions();
		};
		fail = true;
		await move('Brine');
		expect(writes[0]).toHaveLength(2);
		fail = false;
		await move('Cinder');
		expect(get(failedWrites)).toHaveLength(1);
		await move('Brine');
		expect(writes.map(batch => batch.length)).toEqual([2, 1, 1]);
		expect(get(failedWrites)).toEqual([]);
	});

	it(`${graph}: saving a refused separated card with the next move clears its failure`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		open();
		const cinder = await screen.findByRole('button', { name: /Open Cinder/ });
		fail = true;
		await fireEvent.keyDown(cinder, { key: 'ArrowRight' });
		await flushPositions();
		expect(get(failedWrites)).toHaveLength(1);
		fail = false;
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
		await flushPositions();
		expect(rows.get('Cinder')).toMatchObject({ x: 8, y: 58 });
		expect(get(failedWrites)).toEqual([]);
	});

	it(`${graph}: delayed entries fit once without refitting later arrivals`, async () => {
		const respond = fetch;
		vi.stubGlobal('fetch', () => Promise.resolve(Response.json([])));
		await entities.load();
		vi.stubGlobal('fetch', respond);
		rows.set('Brine', { entityId: 'Brine', x: -450, y: 0, pinned: 0 });
		rows.set('Cinder', { entityId: 'Cinder', x: -210, y: 0, pinned: 0 });
		const view = open();
		await vi.waitFor(() => expect(button('Reset view')).toBeEnabled());
		await entities.load();
		await screen.findByRole('button', { name: /Open Brine/ });
		const canvas = view.container.querySelector<HTMLElement>('.canvas')!;
		expect(canvas.style.transform).toContain('scale(0.2)');
		await fireEvent.wheel(canvas, { deltaY: -1, clientX: 50, clientY: 50 });
		const zoomed = canvas.style.transform;
		const respondAgain = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entities'
			? Response.json(['Brine', 'Cinder', 'Delta', 'Elk'].map(id => ({ id, name: id, type: 'Character', data: {} }))) : respondAgain(url, init));
		await entities.load();
		if (graph === 'story') await screen.findByRole('button', { name: /Open Elk/ });
		expect(canvas.style.transform).toBe(zoomed);
	});

	it.each(['Cinder', 'Brine', 'Apply', ...(graph === 'focused' ? ['pin'] : [])])(`${graph}: %s while revealed saves both untraded places`, async action => {
		rows.set('Brine', { entityId: 'Brine', x: 120, y: 0, pinned: 0 });
		rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
		const respond = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (url === '/api/entity-aliases') return Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 1 }]);
			if (url === '/api/intervals') return Response.json([{ entityId: 'Brine', startPosition: 0, endPosition: 1 }]);
			return respond(url, init);
		});
		const pair = () => [position('Brine'), position('Cinder')];
		playhead.scrubTo(0);
		const view = open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await entityAliases.load();
		playhead.scrubTo(1);
		await vi.waitFor(() => expect(pair()).toEqual([[-120, 0], [120, 0]]));
		if (action === 'Apply') {
			await fireEvent.click(button('Toggle layout settings'));
			await fireEvent.click(button('Apply layout'));
		} else if (action === 'pin') {
			await fireEvent.keyDown(button(/Open Cinder/), { key: 'ContextMenu' });
			await fireEvent.click(screen.getByRole('menuitem', { name: 'Pin to canvas' }));
		} else await fireEvent.keyDown(button(new RegExp(`Open ${action}`)), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		const shown = pair();
		const sent = writes.at(-1)!.map(row => row.entityId);
		if (action === 'Apply') expect(sent).toEqual(expect.arrayContaining(['Brine', 'Cinder']));
		else expect(sent).toEqual([action === 'Cinder' ? 'Brine' : 'Cinder']);
		expect(rows.get('Brine')).toMatchObject({ x: shown[1][0], y: shown[1][1], pinned: 0 });
		expect(rows.get('Cinder')).toMatchObject({ x: shown[0][0], y: shown[0][1], pinned: Number(action === 'pin') });
		view.unmount();
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await vi.waitFor(() => expect(pair()).toEqual(shown));
		playhead.scrubTo(0);
		await vi.waitFor(() => expect(pair()).toEqual([shown[1], shown[0]]));
	});

	it.each(graph === 'focused' ? ['move', 'pin'] : ['move'])(`${graph}: %s retries the refused place of a revealed alias partner`, async action => {
		const respond = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entity-aliases'
			? Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 1 }]) : respond(url, init));
		playhead.scrubTo(0);
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await entityAliases.load();
		const place = { entityId: 'Cinder', x: graph === 'focused' ? 352 : 272, y: graph === 'focused' ? 40 : 60 };
		playhead.scrubTo(1);
		await vi.waitFor(() => expect(position('Brine')).toEqual([place.x - 32, place.y]));
		fail = true;
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		expect(writes[0].find(row => row.entityId === 'Cinder')).toMatchObject(place);
		expect(rows.size).toBe(0);
		expect(get(failedWrites)).toHaveLength(1);
		fail = false;
		if (action === 'pin') await toggle(/Open Brine/);
		else await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		expect(rows.get('Cinder')).toMatchObject(place);
		expect(get(failedWrites)).toEqual([]);
	});

	it(`${graph}: seeding a missing alias partner does not settle its refused move`, async () => {
		const respond = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entity-aliases'
			? Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 1 }]) : respond(url, init));
		playhead.scrubTo(0);
		const view = open();
		const brine = await screen.findByRole('button', { name: /Open Brine/ });
		fail = true;
		await fireEvent.keyDown(brine, { key: 'ArrowRight', shiftKey: true });
		view.unmount();
		await flushPositions();
		expect(get(failedWrites)).toHaveLength(1);
		fail = false;
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await entityAliases.load();
		const place = position('Brine');
		playhead.scrubTo(1);
		await vi.waitFor(() => expect(position('Cinder')).toEqual(place));
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
		await flushPositions();
		if (graph === 'focused') {
			expect(writes.at(-1)).toMatchObject([{ entityId: 'Cinder' }]);
			expect(seeds.flat()).toMatchObject([{ entityId: 'Brine' }]);
		} else expect(writes.at(-1)).toHaveLength(2);
		expect(rows.get('Brine')).toMatchObject({ x: Math.round(place[0]), y: Math.round(place[1]) });
		expect(get(failedWrites)).toHaveLength(1);
	});

	it.each(['aliases', 'intervals'])(`${graph}: late %s project a repaired pair without changing saved slots`, async late => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		await Promise.all([entityAliases.load(), intervals.load()]);
		const respond = fetch;
		let release!: () => void;
		const held = new Promise<void>(resolve => { release = resolve; });
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (url === (late === 'aliases' ? '/api/entity-aliases' : '/api/intervals')) await held;
			if (url === '/api/entity-aliases') return Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]);
			if (url === '/api/intervals') return Response.json([{ id: 'c', entityId: 'Cinder', startPosition: 0, endPosition: 1 }]);
			return respond(url, init);
		});
		playhead.scrubTo(1);
		const view = open();
		try {
			await screen.findByRole('button', { name: /Open Cinder/ });
			expect(position('Cinder')).toEqual([0, late === 'aliases' ? 58 : 0]);
		} finally { release(); }
		await vi.waitFor(() => expect(position('Cinder')).toEqual([0, 58]));
		playhead.scrubTo(0);
		await vi.waitFor(() => expect(position('Cinder')).toEqual([0, 0]));
		expect(writes).toEqual([]);
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
		view.unmount();
		await flushPositions();
		expect(rows.get('Brine')).toMatchObject({ x: 0, y: 0 });
		expect(rows.get('Cinder')).toMatchObject({ x: 8, y: 58 });
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await vi.waitFor(() => expect(position('Brine')).toEqual([8, 58]));
	});

	it(`${graph}: after Reset moving a revealed alias leaves its partner's saved slot intact`, async () => {
		rows.set('Brine', { entityId: 'Brine', x: 120, y: 0, pinned: 0 });
		rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
		const respond = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entity-aliases'
			? Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]) : respond(url, init));
		playhead.scrubTo(1);
		const view = open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await vi.waitFor(() => expect(position('Cinder')).toEqual([120, 0]));
		await fireEvent.click(button('Reset view'));
		expect(position('Brine')).not.toEqual([-120, 0]);
		await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight', shiftKey: true });
		const moved = position('Cinder').map(Math.round);
		await flushPositions();
		expect(writes[0].map(row => row.entityId)).toEqual(['Brine']);
		view.unmount();
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		expect(position('Brine')).toEqual([-120, 0]);
		expect(position('Cinder')).toEqual(moved);
	});

	it(`${graph}: Reset and a cancelled drag do not replace a pending pile correction`, async () => {
		for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
		const view = open();
		const card = await screen.findByRole('button', { name: /Open Cinder/ });
		await fireEvent.click(button('Reset view'));
		card.setPointerCapture = vi.fn();
		const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
		await fireEvent.pointerDown(card, pointer);
		await fireEvent.pointerMove(card, { ...pointer, clientX: 25 });
		await fireEvent.pointerCancel(card, pointer);
		await flushPositions();
		expect(writes).toEqual([]);
		// Clear the half-card threshold of the corrected slot at (0,58).
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		expect(rows.get('Cinder')).toMatchObject({ x: 0, y: 58 });
		view.unmount();
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		expect(position('Cinder')).toEqual([0, 58]);
	});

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

const focused = () => render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
async function toggle(name: RegExp, pinned = false) {
	await fireEvent.keyDown(button(name), { key: 'ContextMenu' });
	await fireEvent.click(screen.getByRole('menuitem', { name: pinned ? 'Unpin from canvas' : 'Pin to canvas' }));
	await flushPositions();
}

it('dragging only the upper ally keeps the pair side by side after reopening', async () => {
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	card.setPointerCapture = vi.fn();
	const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
	await fireEvent.pointerDown(card, pointer);
	await fireEvent.pointerMove(card, { ...pointer, clientX: 50, clientY: 42 });
	await fireEvent.pointerUp(card, pointer);
	expect(position('Cinder')).toEqual([520, 200]);
	expect(position('Brine')).toEqual([320, 200]);
	view.unmount();
	await flushPositions();
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Cinder')).toEqual([520, 200]);
	expect(position('Brine')).toEqual([320, 200]);
});

it.each(['pin', 'unpin', 'Reset then move'])('first places: %s fills visible gaps without replacing an old row', async action => {
	if (action !== 'pin') rows.set('Brine', { entityId: 'Brine', x: -400, y: 0, pinned: 1 });
	const view = focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	if (action === 'Reset then move') await fireEvent.click(button('Reset view'));
	const place = position('Cinder').map(Math.round);
	expect(writes).toEqual([]);
	expect(seeds).toEqual([]);
	if (action === 'Reset then move') {
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
		await flushPositions();
	} else await toggle(/Open Brine/, action === 'unpin');
	expect(seeds.flat().map(row => row.entityId)).toEqual(['Cinder']);
	expect(seeds[0][0]).not.toHaveProperty('pinned');
	if (action === 'unpin') expect(rows.get('Brine')).toMatchObject({ x: -400, pinned: 0 });
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Cinder')).toEqual(place);
});

it('first places: only cards shown at the gesture, including later neighbours on the next save', async () => {
	const respond = fetch;
	let allies = ['Cinder'];
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') return Response.json(allies.map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		if (url === '/api/intervals') return Response.json([{ id: 'c', entityId: 'Cinder', startPosition: 0, endPosition: 1 }]);
		return respond(url, init);
	});
	playhead.scrubTo(3);
	hideOutOfScope.set(true);
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	await vi.waitFor(() => expect(screen.queryByRole('button', { name: /Open Cinder/ })).toBeNull());
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowDown' });
	hideOutOfScope.set(false);
	allies = [...allies, 'Delta'];
	await relationships.load();
	await screen.findByRole('button', { name: /Open Delta/ });
	await flushPositions();
	expect([...rows.keys()]).toEqual(['Brine']);
	await toggle(/Open Brine/);
	expect(seeds.flat().map(row => row.entityId).sort()).toEqual(['Cinder', 'Delta']);
});

it.each(['refused', 'lost'])('first places: a %s reply cannot fail a move or overwrite a later save', async mode => {
	const respond = fetch;
	let attempts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && url.endsWith('/batch') && ++attempts === 1) {
			if (mode === 'refused') return new Response(null, { status: 422 });
			await respond(url, init);
			throw new Error('lost reply');
		}
		return respond(url, init);
	});
	focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: 328 });
	expect(attempts).toBe(1);
	expect(get(failedWrites)).toEqual([]);
	if (mode === 'lost') rows.set('Brine', { entityId: 'Brine', x: 999, y: 0, pinned: 1 });
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await flushPositions();
	expect(attempts).toBe(2);
	expect(rows.get('Brine')).toMatchObject(mode === 'lost' ? { x: 999, pinned: 1 } : { x: 320, y: 200 });
	expect(get(failedWrites)).toEqual([]);
});

const gridPlace = (i: number) => [60 + (i % 4) * 180, 60 + Math.floor(i / 4) * 100];
const gridPositions = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>('.node[data-entity-id]')].map(node => {
	const { left, top } = node.parentElement!.style;
	return [node.dataset.entityId!, [parseFloat(left), parseFloat(top)]];
}));

for (const count of [6, 30]) {
	it.each(['Right', 'Left', 'Up', 'Down', 'drag', 'first', 'middle', 'last'])(`Story grid: %s with ${count} entries moves only a covered card`, async action => {
		const names = ['Gale', 'Flint', 'Elm', ...Array.from({ length: count - 3 }, (_, i) => `Ally${i}`)];
		const respond = fetch;
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entities'
			? Response.json(names.map(id => ({ id, name: id, type: 'Character', data: {} }))) : respond(url, init));
		await entities.load();
		const view = render(StoryGraph);
		const card = await screen.findByRole('button', { name: /Open Flint/ });
		const insert = ['first', 'middle', 'last'].indexOf(action);
		if (action === 'drag') {
			card.setPointerCapture = vi.fn();
			const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
			await fireEvent.pointerDown(card, pointer);
			await fireEvent.pointerMove(card, { ...pointer, clientX: 46 });
			await fireEvent.pointerUp(card, pointer);
		} else await fireEvent.keyDown(card, { key: `Arrow${insert < 0 ? action : 'Right'}`, shiftKey: true });
		await flushPositions();
		const moved = gridPositions().Flint;
		const targets: Record<string, number[]> = { drag: [420, 60], Left: [208, 60], Up: [240, 28], Down: [240, 92] };
		expect(moved).toEqual(targets[action] ?? [272, 60]);
		if (insert >= 0) {
			names.splice([0, count / 2, count][insert], 0, 'Fennel');
			await entities.load();
			await screen.findByRole('button', { name: /Open Fennel/ });
			expect(gridPositions().Fennel).toEqual(gridPlace(count));
		}
		view.unmount();
		render(StoryGraph);
		await screen.findByRole('button', { name: /Open Flint/ });
		const shown = gridPositions();
		expect(shown.Flint).toEqual(moved);
		for (const [i, id] of names.entries()) {
			if (id === 'Flint') continue;
			if ((action === 'drag' && id === 'Elm') || (action === 'first' && i === 1)) {
				expect(Math.abs(shown[id][1] - moved[1])).toBeGreaterThanOrEqual(42);
			} else expect(shown[id]).toEqual(gridPlace(i));
		}
	});
}

it.each(['pinned', 'revealed alias'])('Focused grid: %s keeps six pixels of space without moving the other cards', async mode => {
	const respond = fetch;
	const alias = mode === 'revealed alias';
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entity-aliases' && alias
		? Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]) : respond(url, init));
	if (alias) playhead.scrubTo(1);
	await entityAliases.load();
	rows.set('Cinder', { entityId: 'Cinder', x: 272, y: 60, pinned: Number(!alias) });
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine', 'Delta']) });
	await screen.findByRole('button', { name: /Open Delta/ });
	expect(position(alias ? 'Brine' : 'Cinder')).toEqual([272, 60]);
	expect(position(alias ? 'Cinder' : 'Brine')).toEqual([60, 60]);
	expect(position('Delta')).toEqual([420, 60]);
});

it('Story keeps untouched grid slots when only the second card has a row', async () => {
	const view = render(StoryGraph);
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Brine')).toEqual([60, 60]);
	await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowDown', shiftKey: true });
	view.unmount();
	await flushPositions();
	expect([...rows.keys()]).toEqual(['Cinder']);
	render(StoryGraph);
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Cinder')).toEqual([240, 92]);
	expect(position('Brine')).toEqual([60, 60]);
	expect(position('Delta')).toEqual([420, 60]);
});

it('first places: Reset cannot put a newer ally over a saved move, even on the next save', async () => {
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	const nudge = async (card: HTMLElement) => {
		await fireEvent.keyDown(card, { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
	};
	await nudge(card);
	expect(rows.get('Cinder')).toMatchObject({ x: 352, y: 40 });
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Response.json(['Aster', 'Cinder', 'Brine'].map(id => ({ id, name: id, type: 'Character', data: {} })));
		if (url === '/api/relationships') return Response.json(['Aster', 'Cinder'].map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		return respond(url, init);
	});
	await Promise.all([entities.load(), relationships.load()]);
	await screen.findByRole('button', { name: /Open Aster/ });
	await fireEvent.click(button('Reset view'));
	expect(position('Aster')).toEqual([320, 40]);
	expect(position('Cinder')).toEqual([320, 360]);
	await nudge(button(/Open Brine/));
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Aster/ });
	expect.soft(position('Cinder')).toEqual([352, 40]);
	await nudge(button(/Open Brine/));
	expect(rows.get('Cinder')).toMatchObject({ x: 352, y: 40 });
	expect(rows.get('Aster')).not.toMatchObject({ x: 320, y: 40 });
});

it.each(['saved', 'awaiting reply'])('latest move: changing focus and Reset keep both slots (insert %s)', async phase => {
	const held = Promise.withResolvers<void>();
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Response.json(['Cinder', 'Brine'].map((name, i) => ({ id: String(i + 1), name, type: 'Character', data: {} })));
		if (url === '/api/relationships') return Response.json([{ id: 'BC', fromId: '2', toId: '1', type: 'allied_with' }]);
		const response = await respond(url, init);
		if (url.endsWith('/batch') && JSON.parse(String(init?.body)).initial) await held.promise;
		return response;
	});
	await Promise.all([entities.load(), relationships.load()]);
	const open = () => render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['2']) });
	const view = open();
	const right = { key: 'ArrowRight', shiftKey: true };
	await screen.findByRole('button', { name: /Open Brine/ });
	vi.useFakeTimers();
	try {
		if (phase === 'saved') held.resolve();
		await fireEvent.keyDown(button(/Open Brine/), right);
		await vi.advanceTimersByTimeAsync(501);
		expect(rows.get('1')).toMatchObject({ x: 320, y: 40 });
		await fireEvent.keyDown(button(/Open Cinder/), { key: 'ContextMenu' });
		await fireEvent.click(screen.getByRole('menuitem', { name: 'Add to focal set' }));
		await fireEvent.click(button('Remove Brine from focal set'));
		await fireEvent.click(button('Reset view'));
		await fireEvent.keyDown(button(/Open Brine/), right);
		expect(position('Brine')).toEqual([352, 40]);
		expect(position('Cinder')).toEqual([320, 200]);
		await vi.advanceTimersByTimeAsync(501);
		expect(rows.get('2')).toMatchObject({ x: 352, y: 40 });
	} finally {
		held.resolve();
		vi.useRealTimers();
	}
	await flushPositions();
	view.unmount();
	open();
	await screen.findByRole('button', { name: /Open Brine/ });
	expect.soft(position('Brine')).toEqual([352, 40]);
	expect.soft(position('Cinder')).toEqual([320, 200]);
	await fireEvent.keyDown(button(/Open Cinder/), right);
	await flushPositions();
	expect(rows.get('2')).toMatchObject({ x: 352, y: 40 });
});

for (const graph of ['story', 'focused']) {
	const open = () => graph === 'story' ? render(StoryGraph) : focused();
	it.each(graph === 'story' ? ['chosen', 'newer', 'hidden'] : ['chosen', 'newer', 'hidden', 'pinned', 'first pin'])(`${graph} latest move: Reset puts a card on a %s slot`, async mode => {
		const pin = mode === 'first pin';
		const hidden = mode === 'hidden';
		const x = graph === 'story' ? (hidden ? 92 : 272) : 320 + (pin ? 0 : 32);
		const y = graph === 'story' ? 60 : 40;
		const pinned = Number(mode === 'pinned' || (hidden && graph === 'focused'));
		rows.set('Brine', { entityId: 'Brine', x, y, pinned });
		if (hidden) {
			const respond = fetch;
			vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/intervals'
				? Promise.resolve(Response.json([{ id: 'b', entityId: 'Brine', startPosition: 0, endPosition: 1 }])) : respond(url, init));
			await intervals.load();
			playhead.scrubTo(3);
			hideOutOfScope.set(true);
		}
		const view = open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		await fireEvent.click(button('Reset view'));
		if (hidden) expect(screen.queryByRole('button', { name: /Open Brine/ })).toBeNull();
		if (mode === 'newer') rows.get('Brine')!.x = 900;
		if (pin) await toggle(/Open Cinder/);
		else await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		expect(position('Cinder')).toEqual([x, y]);
		const other = hidden ? [x, y] : mode === 'newer' ? [900, y] : graph === 'story' ? [60, 60] : [320, 200];
		expect.soft(rows.get('Brine')).toMatchObject({ x: other[0], y: other[1], pinned });
		if (!hidden && mode !== 'newer' && !pin) expect.soft(writes[0]).toHaveLength(2);
		view.unmount();
		open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		expect(position('Cinder')).toEqual([x, y]);
		if (!hidden) expect(position('Brine')).toEqual(other);
		else {
			await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight' });
			await flushPositions();
			expect(rows.get('Brine')).toMatchObject({ x, y, pinned });
		}
	});
}

for (const graph of ['story', 'focused']) {
	const story = graph === 'story';
	const open = () => story ? render(StoryGraph) : focused();
	const x = story ? 272 : 352, y = story ? 60 : 40;
	const brine = { entityId: 'Brine', x, y, pinned: Number(!story) };
	const nudge = (key: string) => fireEvent.keyDown(button(/Open Cinder/), { key, shiftKey: true });
	async function start(reset = true) {
		rows.set('Brine', { ...brine });
		rows.set('Cinder', { entityId: 'Cinder', x: x - 96, y, pinned: 0 });
		const view = open();
		await screen.findByRole('button', { name: /Open Cinder/ });
		if (reset) await fireEvent.click(button('Reset view'));
		return view;
	}
	it.each(['pass through', 'refused', 'unanswered', 'in flight'])(`${graph} room for one save: %s cannot move Brine`, async path => {
		await start();
		const held = Promise.withResolvers<void>();
		const respond = fetch;
		vi.useFakeTimers();
		try {
			await nudge('ArrowRight');
			expect(position('Cinder')).toEqual([x, y]);
			if (path !== 'pass through') {
				vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
					if (!init?.method) return respond(url, init);
					await held.promise;
					return new Response('Refused', { status: 400 });
				});
				if (path === 'refused') held.resolve();
				await vi.advanceTimersByTimeAsync(path === 'unanswered' ? 30501 : 501);
				if (path === 'refused') {
					expect(get(failedWrites)).toHaveLength(1);
					failedWrites.set([]);
				}
				vi.stubGlobal('fetch', respond);
			}
			await nudge('ArrowDown');
			await nudge('ArrowDown');
			await vi.advanceTimersByTimeAsync(501);
			held.resolve();
			await flushPositions();
			expect(rows.get('Cinder')).toMatchObject({ x, y: y + 64 });
			expect.soft(rows.get('Brine')).toEqual(brine);
			expect(writes.map(batch => batch.map(r => r.entityId))).toEqual([['Cinder']]);
		} finally { held.resolve(); vi.useRealTimers(); }
	});

	it.each(['close', 'leave', 'retry', 'other move', 'Apply', 'Reset'])(`${graph} room for one save: collision on %s`, async path => {
		const view = await start(path !== 'Reset');
		if (path === 'Reset') {
			await nudge('ArrowRight');
			await nudge('ArrowRight');
		}
		await nudge('ArrowRight');
		expect(position('Cinder')).toEqual([x, y]);
		if (path === 'retry') {
			fail = true;
			await flushPositions();
			expect(get(failedWrites)).toHaveLength(1);
			fail = false;
			if (story) {
				await fireEvent.click(button('Reset view'));
				await nudge('ArrowRight');
			} else await toggle(/Open Cinder/);
		}
		if (path === 'close') {
			if (!story) windowStore.close(get(windowStore).find(w => w.layoutKey)!.id);
			view.unmount();
		}
		if (path === 'other move') await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowDown', shiftKey: true });
		if (path === 'Reset') await fireEvent.click(button('Reset view'));
		if (path === 'Apply') {
			await fireEvent.click(button('Toggle layout settings'));
			await fireEvent.click(button('Apply layout'));
			await vi.dynamicImportSettled();
		}
		await flushPositions();
		if (path === 'Apply') {
			expect(writes.length).toBeGreaterThan(1);
			expect(writes[0].find(r => r.entityId === 'Cinder')).toMatchObject({ x, y });
			expect(writes[0].find(r => r.entityId === 'Brine')).toMatchObject({ x: story ? 60 : 320, y: story ? 60 : 200 });
		} else {
			expect(rows.get('Cinder')).toMatchObject({ x, y });
			expect(rows.get('Brine')).toMatchObject({ x: story ? 60 : 320, y: (story ? 60 : 200) + (path === 'other move' ? 32 : 0), pinned: brine.pinned });
		}
	});
}

it('room for one save: an acknowledged refused first pin cannot move Brine on unpin', async () => {
	rows.set('Brine', { entityId: 'Brine', x: 320, y: 40, pinned: 1 });
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.click(button('Reset view'));
	fail = true;
	await toggle(/Open Cinder/);
	expect(get(failedWrites)).toHaveLength(1);
	failedWrites.set([]);
	fail = false;
	await toggle(/Open Brine/, true);
	expect(rows.get('Brine')).toMatchObject({ x: 320, y: 40, pinned: 0 });
	expect(writes.at(-1)).toEqual([{ entityId: 'Brine', pinned: 0 }]);
});

it('room for one save: swapping focus saves the whole cycle, not just the pinned neighbour', async () => {
	const respond = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Promise.resolve(Response.json(['Delta', 'Cinder', 'Brine'].map(id => ({ id, name: id, type: 'Character', data: {} }))));
		if (url === '/api/relationships') return Promise.resolve(Response.json([['Brine', 'Cinder'], ['Brine', 'Delta'], ['Cinder', 'Delta']]
			.map(([fromId, toId]) => ({ id: fromId + toId, fromId, toId, type: 'allied_with' }))));
		return respond(url, init);
	});
	await Promise.all([entities.load(), relationships.load()]);
	const view = focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	await toggle(/Open Brine/);
	expect(rows.get('Cinder')).toMatchObject({ x: 320, y: 360 });
	await fireEvent.keyDown(button(/Open Delta/), { key: 'ContextMenu' });
	await fireEvent.click(screen.getByRole('menuitem', { name: 'Add to focal set' }));
	await fireEvent.click(button('Remove Brine from focal set'));
	await fireEvent.click(button('Reset view'));
	await fireEvent.keyDown(button(/Open Delta/), { key: 'ArrowRight', shiftKey: true });
	expect(position('Cinder')).toEqual([320, 40]);
	await flushPositions();
	expect(rows.get('Brine')).toMatchObject({ x: 320, y: 360, pinned: 1 });
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Cinder')).toEqual([320, 40]);
	expect(position('Delta')).toEqual([352, 200]);
	expect(writes.at(-1)!.map(r => r.entityId).sort()).toEqual(['Brine', 'Cinder', 'Delta']);
});

it.each(['three', 'four', 'cycle'])('story room for one save: %s cards and an unrelated slot', async shape => {
	const ids = ['Brine', 'Cinder', 'Delta', 'Elm', 'Flint'];
	const respond = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === '/api/entities'
		? Promise.resolve(Response.json(ids.map(id => ({ id, name: id, type: 'Character', data: {} })))) : respond(url, init));
	await entities.load();
	const count = shape === 'three' ? 3 : 4;
	const xs = [shape === 'cycle' ? 600 : -300, 60, 240, shape === 'three' ? 800 : 420, 1000];
	ids.forEach((entityId, i) => rows.set(entityId, { entityId, x: xs[i], y: 60 }));
	const view = render(StoryGraph);
	await screen.findByRole('button', { name: /Open Brine/ });
	await fireEvent.click(button('Reset view'));
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect.soft(writes[0].map(r => r.entityId).sort()).toEqual(ids.slice(0, count));
	view.unmount();
	render(StoryGraph);
	await screen.findByRole('button', { name: /Open Brine/ });
	ids.forEach((id, i) => expect(position(id)).toEqual([i < count ? [92, 240, 420, 600][i] : xs[i], 60]));
});

it('fresh chain: the other Story window moved Cinder clear, so Delta stays put', async () => {
	rows.set('Brine', { entityId: 'Brine', x: -400, y: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 92, y: 60 });
	rows.set('Delta', { entityId: 'Delta', x: 240, y: 60 });
	render(StoryGraph);
	await screen.findByRole('button', { name: /Open Cinder/ });
	render(StoryGraph);
	await vi.waitFor(() => expect(screen.getAllByRole('button', { name: /Open Cinder/ })).toHaveLength(2));
	const first = screen.getAllByRole('button', { name: /Open Cinder/ })[0];
	for (let i = 0; i < 2; i++) await fireEvent.keyDown(first, { key: 'ArrowDown', shiftKey: true });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: 92, y: 124 });
	expect(reads).toHaveLength(2);
	await fireEvent.click(screen.getAllByRole('button', { name: 'Reset view' })[1]);
	await fireEvent.keyDown(screen.getAllByRole('button', { name: /Open Brine/ })[1], { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect(reads).toHaveLength(3);
	expect(rows.get('Brine')).toMatchObject({ x: 92, y: 60 });
	expect(screen.getAllByRole('button', { name: /Open Cinder/ })[1].parentElement!.style.top).toBe('60px');
	expect(rows.get('Cinder')).toMatchObject({ x: 92, y: 124 });
	expect.soft(rows.get('Delta')).toMatchObject({ x: 240, y: 60 });
	expect(writes.at(-1)!.map(r => r.entityId)).toEqual(['Brine']);
	cleanup();
	render(StoryGraph);
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Cinder')).toEqual([92, 124]);
});

it.each(['shorter', 'longer'])('fresh chain: a lost Focused move reply makes the chain %s', async mode => {
	const longer = mode === 'longer';
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') return Response.json(['Cinder', 'Delta'].map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		const result = await respond(url, init);
		if (init?.method === 'PUT') throw new Error('lost reply');
		return result;
	});
	await relationships.load();
	rows.set('Brine', { entityId: 'Brine', x: -400, y: 0, pinned: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 352, y: 200, pinned: 0 });
	rows.set('Delta', { entityId: 'Delta', x: 320, y: longer ? -24 : 40, pinned: 1 });
	focused();
	const card = await screen.findByRole('button', { name: longer ? /Open Delta/ : /Open Cinder/ });
	for (let i = 0; i < 2; i++) await fireEvent.keyDown(card, { key: 'ArrowDown', shiftKey: true });
	await flushPositions();
	expect(get(failedWrites)).toHaveLength(1);
	expect(rows.get(longer ? 'Delta' : 'Cinder')!.y).toBe(longer ? 40 : 264);
	vi.stubGlobal('fetch', respond);
	await fireEvent.click(button('Reset view'));
	expect(position('Cinder')).toEqual([320, 40]);
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect(reads).toHaveLength(2);
	expect(rows.get('Brine')).toMatchObject({ x: 352, y: 200 });
	expect(rows.get('Cinder')).toMatchObject(longer ? { x: 320, y: 40 } : { x: 352, y: 264 });
	expect.soft(rows.get('Delta')).toMatchObject({ x: 320, y: longer ? 360 : 40, pinned: 1 });
	expect(writes.at(-1)!.map(r => r.entityId).sort()).toEqual(longer ? ['Brine', 'Cinder', 'Delta'] : ['Brine']);
	expect(get(failedWrites)).toHaveLength(1);
});

it('fresh chain: an old local nudge cannot pull a newer remote place into the save', async () => {
	rows.set('Brine', { entityId: 'Brine', x: -400, y: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 92, y: 28 });
	render(StoryGraph);
	const cinder = await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.keyDown(cinder, { key: 'ArrowDown', shiftKey: true });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: 92, y: 60 });
	rows.get('Cinder')!.x = 100; // The other tab's move is still close enough to cover.
	await fireEvent.click(button('Reset view'));
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: 100, y: 60 });
	expect(writes.at(-1)!.map(r => r.entityId)).toEqual(['Brine']);
});

it.each(['ArrowUp', 'ArrowDown'])('chain picture: Delta moved %s in another Story window stays put during the save', async key => {
	rows.set('Brine', { entityId: 'Brine', x: -400, y: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 92, y: 60 });
	rows.set('Delta', { entityId: 'Delta', x: 240, y: 92 });
	const first = render(StoryGraph);
	const delta = await screen.findByRole('button', { name: /Open Delta/ });
	render(StoryGraph);
	const second = (name: RegExp) => screen.getAllByRole('button', { name })[1];
	await vi.waitFor(() => expect(second(/Open Delta/)).toBeDefined());
	await fireEvent.keyDown(delta, { key, shiftKey: true });
	await flushPositions();
	const collision = key === 'ArrowUp';
	expect(rows.get('Delta')).toMatchObject({ x: 240, y: collision ? 60 : 124 });
	await fireEvent.click(second(/Reset view/));
	await fireEvent.keyDown(second(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
	const picture = () => ['Brine', 'Cinder', 'Delta'].map(id => {
		const { left, top } = second(new RegExp(`Open ${id}`)).parentElement!.style;
		return [parseFloat(left), parseFloat(top)];
	});
	const shown = [[92, 60], [240, 60], [420, 60]];
	expect(picture()).toEqual(shown);
	const respond = fetch, held = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const result = await respond(url, init);
		if (init?.method === 'PUT') await held.promise;
		return result;
	});
	const saving = flushPositions();
	try {
		await vi.waitFor(() => expect(writes).toHaveLength(2));
		expect.soft(picture()).toEqual(shown);
		expect(rows.get('Brine')).toMatchObject({ x: 92, y: 60 });
		expect(rows.get('Cinder')).toMatchObject({ x: 240, y: 60 });
		expect.soft(rows.get('Delta')).toMatchObject(collision ? { x: 420, y: 60 } : { x: 240, y: 124 });
		expect.soft(writes[1].map(r => r.entityId).sort()).toEqual(collision ? ['Brine', 'Cinder', 'Delta'] : ['Brine', 'Cinder']);
	} finally { held.resolve(); await saving; }
	await fireEvent.click(second(/Fit graph/));
	expect(picture()).toEqual(shown);
	first.unmount();
	if (!collision) {
		await fireEvent.keyDown(button(/Open Delta/), { key: 'ArrowRight', shiftKey: true });
		await flushPositions();
		expect(rows.get('Delta')).toMatchObject({ x: 452, y: 60 });
	}
});

it.each(['Cinder', 'Brine'])('remember read: pinning %s restores both newer alias slots without rewriting them', async name => {
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') return Response.json(['Cinder', 'Delta'].map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		if (url === '/api/entity-aliases') return Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]);
		return respond(url, init);
	});
	playhead.scrubTo(1);
	await Promise.all([relationships.load(), entityAliases.load()]);
	rows.set('Brine', { entityId: 'Brine', x: -400, y: 0, pinned: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	rows.set('Delta', { entityId: 'Delta', x: 352, y: 200, pinned: 0 });
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	await fireEvent.click(button('Reset view'));
	expect(position('Brine')).toEqual([320, 40]);
	rows.get('Cinder')!.x = -220;
	await fireEvent.keyDown(button(/Open Cinder/), { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect.soft(position('Brine')).toEqual([320, 40]);
	expect(rows.get('Cinder')).toMatchObject({ x: -220, y: 0 });
	await toggle(new RegExp(`Open ${name}`));
	expect(writes.at(-1)).toEqual([{ entityId: name, pinned: 1 }]);
	expect(position('Brine')).toEqual([-220, 0]);
	expect(position('Cinder')).toEqual([352, 200]);
});

it.each(['reopen', 'Apply'])('first places: a slow reply lets the next move through but holds %s and leaving', async action => {
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	const respond = fetch;
	const held = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const response = await respond(url, init);
		if (url.endsWith('/batch') && JSON.parse(String(init?.body)).initial) await held.promise;
		return response;
	});
	vi.useFakeTimers();
	try {
		await fireEvent.keyDown(card, { key: 'ArrowRight', shiftKey: true });
		await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight', shiftKey: true });
		await vi.advanceTimersByTimeAsync(1150);
		expect(seeds).toHaveLength(1);
		expect(rows.get('Brine')).toMatchObject({ x: 352, y: 200 });
		const before = reads.length;
		if (action === 'reopen') {
			view.unmount();
			focused();
		} else {
			await fireEvent.click(button('Toggle layout settings'));
			await fireEvent.click(button('Apply layout'));
		}
		let left = false;
		const leaving = flushPositions().then(() => { left = true; });
		await vi.advanceTimersByTimeAsync(500);
		await vi.dynamicImportSettled();
		expect(left).toBe(false);
		expect(reads).toHaveLength(before);
		held.resolve();
		await leaving;
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(before + 1);
		if (action === 'reopen') expect(position('Brine')).toEqual([352, 200]);
		else expect(writes.at(-1)?.map(row => row.entityId).sort()).toEqual(['Brine', 'Cinder']);
	} finally {
		held.resolve();
		vi.useRealTimers();
	}
});

it.each(['former neighbour', 'hidden card', 'revealed alias'])('first places: a %s still reserves its stored slot', async mode => {
	const respond = fetch;
	const alias = mode === 'revealed alias';
	const entityId = mode === 'former neighbour' ? 'Delta' : 'Cinder';
	rows.set(entityId, { entityId, x: 320, y: 200, pinned: 0 });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships' && !alias) return Response.json(['Cinder', 'Delta'].filter(id => id !== entityId || mode === 'hidden card').map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		if (url === '/api/intervals' && mode === 'hidden card') return Response.json([{ id: 'c', entityId, startPosition: 0, endPosition: 1 }]);
		if (url === '/api/entity-aliases' && alias) return Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]);
		return respond(url, init);
	});
	await Promise.all([relationships.load(), intervals.load(), entityAliases.load()]);
	playhead.scrubTo(3);
	hideOutOfScope.set(mode === 'hidden card');
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	await fireEvent.click(button('Reset view'));
	if (alias) {
		expect(position('Cinder')).toEqual([320, 200]);
		await toggle(/Open Cinder/);
	} else {
		expect(screen.queryByRole('button', { name: new RegExp(`Open ${entityId}`) })).toBeNull();
		await fireEvent.keyDown(button(mode === 'hidden card' ? /Open Delta/ : /Open Cinder/), { key: 'ArrowRight' });
		await flushPositions();
	}
	expect(rows.get(entityId)).toMatchObject({ x: 320, y: 200 });
	expect(rows.has('Brine')).toBe(false);
});

it('first places: split 2,001 extras at the server limit', async () => {
	const { saveFirstPlaces } = await import('$lib/features/graph/position-queue.js');
	const cards = Array.from({ length: 2001 }, (_, i) => ({ entityId: `ally-${i}`, x: i * 180, y: 0 }));
	const confirmed = new Map<string, Row>();
	await saveFirstPlaces('fg-Brine', cards, confirmed);
	expect(seeds.map(group => group.length)).toEqual([2000, 1]);
	expect(confirmed.size).toBe(cards.length);
	expect(get(failedWrites)).toEqual([]);
});

it('first places: Reset fills only the new focus chip’s slot, not a saved neighbour’s', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -420, y: 60, pinned: 0 });
	const windowId = windowStore.openFocusedGraph(['Brine']);
	render(FocusedGraph, { windowId });
	await screen.findByRole('button', { name: /Open Cinder/ });
	windowStore.setFocalSet(windowId, ['Brine', 'Delta']);
	await screen.findByRole('button', { name: /Open Delta/ });
	await fireEvent.click(button('Reset view'));
	const [x, y] = position('Delta').map(Math.round);
	expect(position('Cinder')).not.toEqual([-420, 60]);
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
	await flushPositions();
	expect(seeds.flat()).toMatchObject([{ entityId: 'Delta', x, y }]);
	expect(rows.get('Cinder')).toMatchObject({ x: -420, y: 60 });
});

it('first places: a cancelled drag is not the place saved by a pin on another card', async () => {
	focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	card.setPointerCapture = vi.fn();
	const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
	await fireEvent.pointerDown(card, pointer);
	await fireEvent.pointerMove(card, { ...pointer, clientX: 35 });
	await toggle(/Open Brine/);
	await fireEvent.pointerCancel(card, pointer);
	expect(rows.get('Cinder')).toMatchObject({ x: 320, y: 40 });
});

it('first places: a silent insert cannot hold the next move past sign-out', async () => {
	const respond = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.endsWith('/batch')
		? new Promise<Response>(() => {}) : respond(url, init));
	focused();
	const card = await screen.findByRole('button', { name: /Open Brine/ });
	vi.useFakeTimers();
	try {
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await vi.advanceTimersByTimeAsync(501);
		expect(rows.get('Brine')?.x).toBe(328);
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		const leaving = flushPositions();
		await vi.advanceTimersByTimeAsync(29_000);
		await leaving;
		expect(rows.get('Brine')?.x).toBe(336);
		expect(get(failedWrites)).toEqual([]);
		expect(screen.queryByRole('alert')).toBeNull();
	} finally {
		await vi.advanceTimersByTimeAsync(60_000);
		vi.useRealTimers();
	}
});

it('a refused correction alone does not block leaving and travels with the next move', async () => {
	for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	const respond = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (init?.method === 'PUT') fail = JSON.parse(String(init.body)).entityId === 'Cinder';
		return respond(url, init);
	});
	await toggle(/Open Brine/);
	expect(writes[1]).toMatchObject([{ entityId: 'Cinder', x: 0, y: 58 }]);
	expect(rows.get('Brine')!.pinned).toBe(1);
	expect(rows.get('Cinder')!.y).toBe(0);
	expect.soft(get(failedWrites)).toEqual([]);
	vi.stubGlobal('fetch', respond);
	fail = false;
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
	await flushPositions();
	expect(rows.get('Cinder')!.y).toBe(58);
});

for (const name of ['Brine', 'Cinder']) it.each(['pin', 'unpin', 'pin after acknowledgement'])(`after Reset, %s ${name} restores both revealed slots without writing either`, async action => {
	const unpin = action === 'unpin';
	for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, {
		entityId, x: entityId === 'Brine' ? 120 : -120, y: 0, pinned: Number(unpin && entityId === name)
	});
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url === '/api/entity-aliases'
		? Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]) : respond(url, init));
	const pair = () => [position('Brine'), position('Cinder')];
	const view = focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	playhead.scrubTo(1);
	await vi.waitFor(() => expect(pair()).toEqual([[-120, 0], [120, 0]]));
	const saved = pair();
	if (action === 'pin after acknowledgement') {
		fail = true;
		await fireEvent.keyDown(button(new RegExp(`Open ${name}`)), { key: 'ArrowRight' });
		await flushPositions();
		expect(get(failedWrites)).toHaveLength(1);
		failedWrites.set([]);
		fail = false;
		writes.length = 0;
	}
	await fireEvent.click(button('Reset view'));
	expect(pair()).not.toEqual(saved);
	await toggle(new RegExp(`Open ${name}`), unpin);
	expect(writes).toEqual([[{ entityId: name, pinned: Number(!unpin) }]]);
	expect(pair()).toEqual(saved);
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	await vi.waitFor(() => expect(pair()).toEqual(saved));
	expect(screen.queryAllByLabelText('Pinned')).toHaveLength(Number(!unpin));
});

it.each(['Reset pin', 'refused pin'])('uses the current saved slot for %s, including after reopening', async action => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	const view = focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	if (action === 'Reset pin') await fireEvent.click(button('Reset view'));
	else fail = true;
	const before = reads.length;
	await toggle(/Open Cinder/);
	if (action === 'refused pin') {
		expect(rows.get('Cinder')?.pinned).toBe(0);
		expect(screen.getByRole('alert')).toHaveTextContent(/save/i);
		expect(screen.queryByLabelText('Pinned')).toBeNull();
		fail = false;
		await toggle(/Open Cinder/);
		expect(screen.queryByRole('alert')).toBeNull();
	}
	expect(reads).toHaveLength(before);
	expect(writes.at(-1)).toEqual([{ entityId: 'Cinder', pinned: 1 }]);
	expect(position('Cinder')).toEqual([-120, 0]);
	await reopenCinder(view, [-120, 0]);
});

it('pinning during Apply cannot undo a newer position discovered by that Apply', async () => {
	rows.set('Brine', { entityId: 'Brine', x: 120, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Brine/ });
	rows.set('Brine', { entityId: 'Brine', x: 152, y: 0, pinned: 0 });
	const respond = fetch;
	const held = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.startsWith('/api/canvas-positions') && !init?.method) await held.promise;
		return respond(url, init);
	});
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	try {
		await fireEvent.keyDown(card, { key: 'ContextMenu' });
		await fireEvent.click(screen.getByRole('menuitem', { name: 'Pin to canvas' }));
	} finally { held.resolve(); }
	await flushPositions();
	expect(rows.get('Brine')).toMatchObject({ x: 152, pinned: 1 });
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Brine')).toEqual([152, 0]);
});

it.each(['refusal', 'timeout'])('a move cannot settle a pin %s, but a pin retry can', async outcome => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	const respond = fetch;
	vi.useFakeTimers();
	try {
		fail = true;
		if (outcome === 'timeout') vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
		await fireEvent.keyDown(card, { key: 'ContextMenu' });
		await fireEvent.click(screen.getByRole('menuitem', { name: 'Pin to canvas' }));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(screen.queryByLabelText('Pinned')).toBeNull();
		expect(screen.getByRole('alert')).toBeVisible();
	} finally { vi.useRealTimers(); vi.stubGlobal('fetch', respond); fail = false; }
	await fireEvent.keyDown(card, { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: -88, pinned: 0 });
	expect.soft(screen.getByRole('alert')).toHaveTextContent(/pin/i);
	expect.soft(get(failedWrites)).toHaveLength(outcome === 'timeout' ? 0 : 1);
	await toggle(/Open Cinder/);
	expect(writes.at(-1)).toEqual([{ entityId: 'Cinder', pinned: 1 }]);
	expect(get(failedWrites)).toEqual([]);
	expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['pin', 'pin with correction'])('a %s after reopening cannot settle a timed-out move', async action => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	if (action === 'pin with correction') rows.set('Brine', { entityId: 'Brine', x: -120, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	const respond = fetch;
	vi.useFakeTimers();
	try {
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) => init?.method === 'PUT' ? new Promise<Response>(() => {}) : respond(url, init));
		await fireEvent.keyDown(card, { key: 'ArrowRight', shiftKey: true });
		view.unmount();
		await vi.advanceTimersByTimeAsync(30_500);
	} finally { vi.useRealTimers(); vi.stubGlobal('fetch', respond); }
	focused();
	const reopened = await screen.findByRole('button', { name: /Open Cinder/ });
	expect(screen.getByRole('alert')).toHaveTextContent(/confirm/);
	await toggle(/Open Cinder/);
	if (action === 'pin with correction') expect(rows.get('Cinder')).toMatchObject({ x: -120, y: 58, pinned: 1 });
	expect.soft(screen.queryByRole('alert')).not.toBeNull();
	await fireEvent.keyDown(reopened, { key: 'ArrowRight', shiftKey: true });
	await flushPositions();
	expect(rows.get('Cinder')).toMatchObject({ x: -88, pinned: 1 });
	expect(screen.queryByRole('alert')).toBeNull();
});

it('a pin carrying the refused move settles both failures', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	fail = true;
	await fireEvent.keyDown(card, { key: 'ArrowRight', shiftKey: true });
	await toggle(/Open Cinder/);
	expect(get(failedWrites)[0].fields).toHaveLength(2);
	fail = false;
	await toggle(/Open Cinder/);
	expect(writes.at(-1)?.[0]).toMatchObject({ x: -88, pinned: 1 });
	expect(get(failedWrites)).toEqual([]);
	expect(screen.queryByRole('alert')).toBeNull();
});

it('a pin retries a refused move from this window rather than restoring the old row', async () => {
	rows.set('Brine', { entityId: 'Brine', x: 120, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Brine/ });
	fail = true;
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await flushPositions();
	expect(get(failedWrites)).toHaveLength(1);
	fail = false;
	await toggle(/Open Brine/);
	expect(rows.get('Brine')).toMatchObject({ x: 128, pinned: 1 });
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Brine')).toEqual([128, 0]);
});

async function pressPin(card: HTMLElement, unpin = false) {
	await fireEvent.keyDown(card, { key: 'ContextMenu' });
	await fireEvent.click(screen.getByRole('menuitem', { name: unpin ? 'Unpin from canvas' : 'Pin to canvas' }));
}

async function reopenCinder(view: ReturnType<typeof focused>, expected: number[], pinned = true) {
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Cinder')).toEqual(expected);
	expect(!!screen.queryByLabelText('Pinned')).toBe(pinned);
}

it('does not retry an acknowledged move when pinning', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	fail = true;
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await flushPositions();
	expect(get(failedWrites)).toHaveLength(1);
	failedWrites.set([]); // Acknowledge failed changes in Account
	fail = false;
	await toggle(/Open Cinder/);
	expect(writes.at(-1)).toEqual([{ entityId: 'Cinder', pinned: 1 }]);
	await reopenCinder(view, [-120, 0]);
});

it('does not retry an old move when a later pin gets a new warning in the same window', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -300, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	fail = true;
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await flushPositions();
	expect(get(failedWrites)).toHaveLength(1);
	fail = false;
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	await flushPositions();
	const saved = position('Cinder');
	expect(get(failedWrites)).toEqual([]);
	fail = true;
	await toggle(/Open Cinder/);
	expect(get(failedWrites)).toHaveLength(1);
	fail = false;
	await toggle(/Open Cinder/);
	expect(writes.at(-1)).toEqual([{ entityId: 'Cinder', pinned: 1 }]);
	await reopenCinder(view, saved);
});

it.each(['pin', 'unpin', 'first pin', 'pin after Reset'])('only refits for a different saved place: %s', async action => {
	const first = action === 'first pin';
	const unpin = action === 'unpin';
	if (!first) {
		rows.set('Brine', { entityId: 'Brine', x: 300, y: 0, pinned: 0 });
		rows.set('Cinder', { entityId: 'Cinder', x: -300, y: 0, pinned: Number(unpin) });
	}
	const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
	const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(420);
	try {
		// Three focal cards give even an untouched card a fractional radial position.
		const view = first ? render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine', 'Cinder', 'Delta']) }) : focused();
		const card = await screen.findByRole('button', { name: /Open Cinder/ });
		const canvas = view.container.querySelector<HTMLElement>('.canvas')!;
		if (action === 'pin after Reset') await fireEvent.click(button('Reset view'));
		else if (first) {
			expect(rows.has('Cinder')).toBe(false);
			expect(Number.isInteger(position('Cinder')[1])).toBe(false);
		} else {
			card.setPointerCapture = vi.fn();
			const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
			await fireEvent.pointerDown(card, pointer);
			await fireEvent.pointerMove(card, { ...pointer, clientX: 32 });
			await fireEvent.pointerUp(card, pointer);
			await flushPositions();
			expect(position('Cinder')[0]).toBeCloseTo(-269.86, 1);
			expect(rows.get('Cinder')?.x).toBe(-270);
		}
		const fitted = canvas.style.transform;
		await fireEvent.wheel(canvas, { deltaY: -1, clientX: 82, clientY: 117 });
		const zoomed = canvas.style.transform;
		expect(zoomed).not.toBe(fitted);
		await toggle(/Open Cinder/, unpin);
		expect(rows.get('Cinder')?.pinned).toBe(Number(!unpin));
		if (action === 'pin after Reset') {
			expect(position('Cinder')).toEqual([-300, 0]);
			expect(canvas.style.transform).not.toBe(zoomed);
		} else expect(canvas.style.transform).toBe(zoomed);
	} finally { width.mockRestore(); height.mockRestore(); }
});

it.each(['pin', 'unpin', 'refused pin', 'fractional drag'])('preserves the correct slot through Apply: %s', async action => {
	const sending = action === 'fractional drag';
	const unpin = action === 'unpin';
	rows.set('Brine', { entityId: 'Brine', x: 300, y: 0, pinned: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: -300, y: 0, pinned: Number(unpin) });
	const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
	const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(420);
	const view = focused();
	const held = Promise.withResolvers<void>();
	let entered = false;
	const respond = fetch;
	try {
		const card = await screen.findByRole('button', { name: /Open Cinder/ });
		if (sending) {
			card.setPointerCapture = vi.fn();
			const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
			await fireEvent.pointerDown(card, pointer);
			await fireEvent.pointerMove(card, { ...pointer, clientX: 32 });
			await fireEvent.pointerUp(card, pointer);
			await flushPositions();
			expect(position('Cinder')[0]).toBeCloseTo(-269.86, 1);
			expect(rows.get('Cinder')?.x).toBe(-270);
		}
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (url.startsWith('/api/canvas-positions') && (sending ? init?.method === 'POST' : !init?.method)) {
				entered = true;
				await held.promise;
			}
			if (init?.method === 'PUT' && action === 'refused pin') return new Response(null, { status: 400 });
			return respond(url, init);
		});
		await fireEvent.click(button('Toggle layout settings'));
		await fireEvent.click(button('Apply layout'));
		await vi.waitFor(() => expect(entered).toBe(true));
		await pressPin(card, unpin);
	} finally {
		held.resolve();
		width.mockRestore();
		height.mockRestore();
	}
	await flushPositions();
	const expected = sending ? -270 : -300;
	const pinned = !unpin && action !== 'refused pin';
	expect(rows.get('Cinder')).toMatchObject({ x: expected, pinned: Number(pinned) });
	if (!sending) expect(writes[0].map(row => row.entityId)).toEqual(['Brine']);
	if (action === 'refused pin') expect(screen.getByRole('alert')).toBeVisible();
	else if (!sending) expect(writes.at(-1)).toEqual([{ entityId: 'Cinder', pinned: Number(pinned) }]);
	expect(position('Cinder')).toEqual([expected, 0]);
	await reopenCinder(view, [expected, 0], pinned);
});

it.each(['missing', 'correction', 'timeout'])('includes the position on pin and reopens it: %s', async action => {
	if (action !== 'missing') rows.set('Cinder', { entityId: 'Cinder', x: 0, y: 0, pinned: 0 });
	if (action === 'correction') rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	if (action === 'timeout') {
		const respond = fetch;
		vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
		vi.useFakeTimers();
		try {
			await fireEvent.keyDown(card, { key: 'ArrowRight' });
			await vi.advanceTimersByTimeAsync(30_500);
			expect(screen.getByRole('alert')).toHaveTextContent(/confirm/);
		} finally { vi.useRealTimers(); vi.stubGlobal('fetch', respond); }
	}
	const expected = position('Cinder').map(Math.round);
	const before = reads.length;
	await toggle(/Open Cinder/);
	expect(writes.at(-1)?.[0]).toMatchObject({ x: expected[0], y: expected[1], pinned: 1 });
	if (action === 'missing') expect(writes.at(-1)?.[0]).toHaveProperty('initial', true);
	expect(reads.length - before).toBe(Number(action === 'correction'));
	expect(screen.queryByRole('alert')).toBeNull();
	await reopenCinder(view, expected);
});

it('does not let a stalled correction read run past the sign-out deadline', async () => {
	for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: 0 });
	focused();
	const card = await screen.findByRole('button', { name: /Open Brine/ });
	const respond = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => !init?.method ? new Promise<Response>(() => {}) : respond(url, init));
	vi.useFakeTimers();
	try {
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		const leaving = flushPositions();
		await vi.advanceTimersByTimeAsync(28_000);
		expect.soft(rows.get('Brine')?.x).toBe(8);
		await vi.advanceTimersByTimeAsync(2_000);
		await leaving;
	} finally { vi.useRealTimers(); }
});

it('keeps the last badge when the first of three rapid pin presses fails', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -120, y: 0, pinned: 0 });
	const view = focused();
	const card = await screen.findByRole('button', { name: /Open Cinder/ });
	const held = Promise.withResolvers<void>();
	const respond = fetch;
	let first = true;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (first && init?.method === 'PUT') {
			first = false;
			await held.promise;
			return new Response(null, { status: 400 });
		}
		return respond(url, init);
	});
	try {
		await pressPin(card);
		await pressPin(card, true);
		await pressPin(card);
	} finally { held.resolve(); }
	await flushPositions();
	expect(screen.getByLabelText('Pinned')).toBeVisible();
	await reopenCinder(view, [-120, 0]);
});

it.each(['another read', 'timeout'])('a stalled relationship read yields to %s and reopens with the pinned neighbour', async action => {
	for (const entityId of ['Brine', 'Cinder']) rows.set(entityId, { entityId, x: 0, y: 0, pinned: Number(entityId === 'Cinder') });
	const respond = fetch;
	const held = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') await held.promise;
		return respond(url, init);
	});
	const pending = relationships.load();
	vi.useFakeTimers();
	try {
		const view = focused();
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(1);
		expect(button('Reset view')).toBeDisabled();
		vi.stubGlobal('fetch', respond);
		if (action === 'timeout') {
			await vi.advanceTimersByTimeAsync(30_000);
			await fireEvent.click(button('Try again'));
		} else await relationships.load();
		await vi.advanceTimersByTimeAsync(0);
		expect(button('Reset view')).toBeEnabled();
		expect(position('Cinder')).toEqual([0, 0]);
		view.unmount();
		focused();
		await vi.advanceTimersByTimeAsync(0);
		expect(position('Brine')).toEqual([0, 58]);
	} finally {
		held.resolve();
		await pending;
		vi.useRealTimers();
	}
});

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

it('centres Apply on the saved pin after Reset and a move', async () => {
	rows.set('Cinder', { entityId: 'Cinder', x: -300, y: 0, pinned: 1 });
	focused();
	await screen.findByRole('button', { name: /Open Brine/ });
	await fireEvent.click(button('Reset view'));
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	await flushPositions();
	expect(position('Cinder')).toEqual([-300, 0]);
	expect(position('Brine')).toEqual([-300, 58]);
});

it.each([0, 1])('Apply reserves another tab’s newer move (pinned: %s)', async pinned => {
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

it.each(['relationships first', 'positions first', 'retry'])('a pinned neighbour wins a pile: %s', async order => {
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned: 0 });
	rows.set('Cinder', { entityId: 'Cinder', x: 0, y: 0, pinned: 1 });
	const respond = fetch;
	if (order !== 'relationships first') {
		vi.stubGlobal('fetch', () => Promise.resolve(Response.json([])));
		await relationships.load();
	}
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') {
			await held;
			if (order === 'retry') return new Response('Unavailable', { status: 503 });
		}
		return respond(url, init);
	});
	const pending = order !== 'relationships first' && relationships.load().catch(() => {});
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
	try { await vi.waitFor(() => expect(reads).toHaveLength(1)); } finally { release(); }
	await pending;
	vi.stubGlobal('fetch', respond);
	if (order === 'retry') await fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect(position('Cinder')).toEqual([0, 0]);
	expect(position('Brine')).toEqual([0, 58]);
	await fireEvent.keyDown(button(/Open Brine/), { key: 'ArrowRight' });
	await flushPositions();
	expect(writes[0].map(row => row.entityId)).toEqual(['Brine']);
	expect(rows.get('Cinder')).toMatchObject({ x: 0, y: 0, pinned: 1 });
});

it.each([0, -120])('a former neighbour at x=%s cannot displace a saved card after Apply', async x => {
	rows.set('Delta', { entityId: 'Delta', x, y: 0, pinned: 1 });
	rows.set('Brine', { entityId: 'Brine', x: 0, y: 0, pinned: 0 });
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['Brine']) });
	await screen.findByRole('button', { name: /Open Brine/ });
	expect(position('Brine')).toEqual([0, 0]);
	await fireEvent.click(button('Toggle layout settings'));
	await fireEvent.click(button('Apply layout'));
	await flushPositions();
	expect(writes[0].map(row => row.entityId).sort()).toEqual(['Brine', 'Cinder']);
	expect(position('Brine')[1]).toBe(0);
	expect(position('Cinder')[1]).toBe(0);
	expect(rows.get('Delta')).toMatchObject({ x, y: 0, pinned: 1 });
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

async function thirdAlly(alias = false) {
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/relationships') return Response.json(['Cinder', 'Delta'].map(toId => ({ id: toId, fromId: 'Brine', toId, type: 'allied_with' })));
		if (alias && url === '/api/entity-aliases') return Response.json([{ id: 'bc', primaryEntityId: 'Brine', aliasEntityId: 'Cinder', revealedAtPosition: 0 }]);
		return respond(url, init);
	});
	if (alias) playhead.scrubTo(1);
	await Promise.all([relationships.load(), entityAliases.load()]);
}

const putSlot = (entityId: string, x: number, y: number, pinned = 0) => rows.set(entityId, { entityId, x, y, pinned });
const nudge = (name: string, key: string) => fireEvent.keyDown(button(new RegExp(`Open ${name}`)), { key, shiftKey: true });

it.each(['keyboard', 'button', 'unpin', 'retry'])('returning slot: %s after two saved drags and Reset', async action => {
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	async function drag(card: HTMLElement, clientX: number, clientY: number) {
		card.setPointerCapture = vi.fn();
		const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
		await fireEvent.pointerDown(card, pointer);
		await fireEvent.pointerMove(card, { ...pointer, clientX, clientY });
		await fireEvent.pointerUp(card, pointer);
		await flushPositions();
	}
	await drag(button(/Open Cinder/), 62, 10);
	await drag(button(/Open Brine/), 10, -22);
	expect(rows.get('Cinder')).toMatchObject({ x: 580, y: 40 });
	expect(rows.get('Brine')).toMatchObject({ x: 320, y: 40 });
	if (action === 'unpin') await toggle(/Open Brine/);
	await fireEvent.click(button('Reset view'));
	expect(position('Cinder')).toEqual([320, 40]);
	if (action === 'retry') {
		fail = true;
		await toggle(/Open Brine/);
		expect(get(failedWrites)).toHaveLength(1);
		fail = false;
	}
	writes.length = 0;
	if (action === 'button') {
		await fireEvent.contextMenu(button(/Open Brine/));
		await fireEvent.click(screen.getByRole('menuitem', { name: 'Pin to canvas' }));
		await flushPositions();
	} else await toggle(/Open Brine/, action === 'unpin');
	expect(writes).toEqual([[{ entityId: 'Brine', pinned: Number(action !== 'unpin') }]]);
	expect(position('Brine')).toEqual([320, 40]);
	expect(position('Cinder')).toEqual([580, 40]);
});

it.each([false, true])('returning slot: three slots, revealed alias %s', async alias => {
	await thirdAlly(alias);
	putSlot('Brine', 320, 40);
	putSlot('Cinder', 320, 360);
	putSlot('Delta', 580, 40);
	focused();
	await screen.findByRole('button', { name: /Open Delta/ });
	await fireEvent.click(button('Reset view'));
	expect(position('Delta')).toEqual([320, 360]);
	await toggle(/Open Brine/);
	expect(position('Brine')).toEqual([320, alias ? 360 : 40]);
	expect(position('Cinder')).toEqual([320, alias ? 40 : 360]);
	expect(position('Delta')).toEqual([580, 40]);
	expect(writes).toEqual([[{ entityId: 'Brine', pinned: 1 }]]);
});

it.each(['refused', 'unanswered', 'unsent', 'dragging', 'missing'])('returning slot: leave occupant alone (%s)', async mode => {
	putSlot('Brine', 320, 40);
	if (mode !== 'missing') putSlot('Cinder', 580, 40);
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.click(button('Reset view'));
	const card = button(/Open Cinder/);
	const respond = fetch, held = Promise.withResolvers<void>();
	const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
	if (mode === 'unanswered' || mode === 'refused') {
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			if (init?.method) {
				if (mode === 'unanswered') throw new TypeError('NetworkError');
				return new Response(null, { status: 400 });
			}
			return respond(url, init);
		});
		await nudge('Cinder', 'ArrowRight');
		await flushPositions();
		vi.stubGlobal('fetch', respond);
	}
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		const result = await respond(url, init);
		if (init?.method === 'PUT') await held.promise;
		return result;
	});
	try {
		await pressPin(button(/Open Brine/));
		await vi.waitFor(() => expect(writes).toHaveLength(1));
		if (mode === 'unsent') await nudge('Cinder', 'ArrowRight');
		if (mode === 'dragging') {
			card.setPointerCapture = vi.fn();
			await fireEvent.pointerDown(card, pointer);
			await fireEvent.pointerMove(card, { ...pointer, clientX: 15 });
		}
		const occupant = position('Cinder');
		if (mode === 'dragging') expect(occupant[0]).toBeGreaterThan(320);
		held.resolve();
		await vi.dynamicImportSettled();
		expect(position('Cinder')).toEqual(occupant);
		expect(writes[0]).toEqual([{ entityId: 'Brine', pinned: 1 }]);
		expect(position('Brine')).toEqual([320, 98]);
		if (mode === 'dragging') {
			await fireEvent.pointerCancel(card, pointer);
			expect(position('Cinder')).toEqual([320, 40]);
			expect(position('Brine')).toEqual([320, 98]);
			expect(writes).toHaveLength(1);
		}
		if (mode === 'missing') {
			await fireEvent.click(button('Toggle layout settings'));
			await fireEvent.click(button('Apply layout'));
			await flushPositions();
			expect(writes.flat().filter(r => r.entityId === 'Brine')).toEqual([{ entityId: 'Brine', pinned: 1 }]);
			expect(position('Brine')).toEqual([320, 40]);
		}
		if (mode === 'unanswered' || mode === 'refused') {
			const collision = mode === 'refused';
			await nudge('Cinder', collision ? 'ArrowLeft' : 'ArrowDown');
			await flushPositions();
			expect(writes.at(-1)!.map(r => r.entityId).sort()).toEqual(collision ? ['Brine', 'Cinder'] : ['Cinder']);
			expect(rows.get('Brine')).toMatchObject({ x: 320, y: collision ? 98 : 40, pinned: 1 });
			await toggle(/Open Brine/, true);
			expect(writes.at(-1)).toEqual([{ entityId: 'Brine', pinned: 0 }]);
		}
	} finally { held.resolve(); await flushPositions(); }
});

for (const story of [false, true]) {
	const graph = story ? 'Story' : 'Focused';
	it(`returning slot: ${graph} stale pile repair`, async () => {
		if (!story) await thirdAlly();
		putSlot('Brine', -400, 0);
		putSlot('Cinder', -400, 0);
		putSlot('Delta', 580, 40);
		if (story) render(StoryGraph); else focused();
		await screen.findByRole('button', { name: /Open Delta/ });
		await fireEvent.click(button('Reset view'));
		const [x, y] = position('Delta');
		putSlot('Cinder', x, y);
		await nudge('Brine', 'ArrowRight');
		await flushPositions();
		expect(writes.flat().map(r => r.entityId)).toEqual(['Brine']);
		expect(position('Cinder')).toEqual([x, y]);
		expect(position('Delta')).toEqual([580, 40]);
	});

	it(`returning slot: ${graph} Apply answer does not cover a newer move`, async () => {
		putSlot('Brine', 320, 40, Number(!story));
		putSlot('Cinder', story ? -272 : 580, story ? 0 : 40);
		if (story) render(StoryGraph); else focused();
		await screen.findByRole('button', { name: /Open Cinder/ });
		if (!story) await fireEvent.click(button('Reset view'));
		const respond = fetch, held = Promise.withResolvers<void>();
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			const result = await respond(url, init);
			if (init?.method) await held.promise;
			return result;
		});
		try {
			await fireEvent.click(button('Toggle layout settings'));
			await fireEvent.click(button('Apply layout'));
			await vi.waitFor(() => expect(writes).toHaveLength(1));
			await nudge('Cinder', 'ArrowRight');
			held.resolve();
			await vi.dynamicImportSettled();
			expect(position('Cinder')).toEqual(story ? [-240, 0] : [352, 40]);
			expect(rows.get('Brine')).toMatchObject(story ? { x: -240, y: 0 } : { x: 320, y: 40 });
			expect(position('Brine')).toEqual(story ? [-240, 58] : [320, 98]);
		} finally { held.resolve(); await flushPositions(); }
	});

	it(`remember read: ${graph} checks a subsequent collision with a newer row`, async () => {
		if (!story) await thirdAlly();
		const x = story ? 240 : 320, y = story ? 60 : 40;
		putSlot('Brine', -400, 0);
		putSlot('Cinder', story ? 92 : 352, story ? 60 : 200);
		putSlot('Delta', 580, 40);
		if (story) render(StoryGraph); else focused();
		await screen.findByRole('button', { name: /Open Delta/ });
		await fireEvent.click(button('Reset view'));
		putSlot('Delta', x, y + 32);
		await nudge('Brine', 'ArrowRight');
		await flushPositions();
		expect(writes[0].map(r => r.entityId).sort()).toEqual(['Brine', 'Cinder']);
		await nudge('Cinder', 'ArrowDown');
		await flushPositions();
		expect(writes[1].map(r => r.entityId).sort()).toEqual(['Cinder', 'Delta']);
		expect(rows.get('Delta')).toMatchObject(story ? { x: 420, y: 60 } : { x: 320, y: 360 });
	});
}

it.each(['pending pin', 'no row', 'refused move'])('temporary landing: only a real collision saves the offset (%s)', async mode => {
	putSlot('Brine', 320, 40);
	if (mode !== 'no row') putSlot('Cinder', 580, 40);
	const view = focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.click(button('Reset view'));
	if (mode === 'no row') {
		await toggle(/Open Brine/);
		expect(rows.has('Cinder')).toBe(false);
		expect(position('Brine')).toEqual([320, 98]);
		await nudge('Cinder', 'ArrowRight');
		await flushPositions();
	} else {
		const respond = fetch, held = Promise.withResolvers<void>();
		vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
			const result = await respond(url, init);
			if (init?.method === 'PUT') await held.promise;
			return result;
		});
		try {
			await pressPin(button(/Open Brine/));
			await vi.waitFor(() => expect(writes).toHaveLength(1));
			fail = mode === 'refused move';
			await nudge('Cinder', 'ArrowRight');
		} finally { held.resolve(); await flushPositions(); }
	}
	expect(writes[0]).toEqual([{ entityId: 'Brine', pinned: 1 }]);
	expect(position('Brine')).toEqual([320, 98]);
	expect(position('Cinder')).toEqual([352, 40]);
	if (mode === 'refused move') {
		expect(get(failedWrites)).toHaveLength(1);
		expect(rows.get('Brine')).toMatchObject({ x: 320, y: 40, pinned: 1 });
		expect(rows.get('Cinder')).toMatchObject({ x: 580, y: 40 });
		fail = false;
		await toggle(/Open Cinder/);
	}
	expect(get(failedWrites)).toEqual([]);
	expect.soft(rows.get('Brine')).toMatchObject({ x: 320, y: 98, pinned: 1 });
	expect(rows.get('Cinder')).toMatchObject({ x: 352, y: 40 });
	view.unmount();
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	expect.soft(position('Brine')).toEqual([320, 98]);
	expect.soft(position('Cinder')).toEqual([352, 40]);
	await nudge('Brine', 'ArrowRight');
	await flushPositions();
	expect.soft(rows.get('Cinder')).toMatchObject({ x: 352, y: 40 });
	expect(rows.get('Brine')).toMatchObject({ x: 352, y: 98, pinned: 1 });
	expect(writes.at(-1)!.map(r => r.entityId)).toEqual(['Brine']);
});

it('temporary landing: make room through the next stored slot in the chain', async () => {
	await thirdAlly();
	putSlot('Brine', 320, 40);
	putSlot('Delta', 320, 98);
	focused();
	await screen.findByRole('button', { name: /Open Delta/ });
	await fireEvent.click(button('Reset view'));
	await toggle(/Open Brine/);
	expect(position('Brine')).toEqual([320, 98]);
	expect(position('Delta')).toEqual([320, 360]);
	await nudge('Cinder', 'ArrowRight');
	await flushPositions();
	expect(writes.at(-1)!.map(r => r.entityId).sort()).toEqual(['Brine', 'Cinder', 'Delta']);
	expect(rows.get('Brine')).toMatchObject({ x: 320, y: 98, pinned: 1 });
	expect(rows.get('Delta')).toMatchObject({ x: 320, y: 360 });
});

it('temporary landing: the whiteboard captures the picture without saving the offset', async () => {
	const { boardImport } = await import('$lib/features/whiteboard/send-to-board.js');
	putSlot('Brine', 320, 40);
	focused();
	await screen.findByRole('button', { name: /Open Cinder/ });
	await fireEvent.click(button('Reset view'));
	await toggle(/Open Brine/);
	// jsdom lacks the pixel sampler used to convert CSS colours to hex.
	const colors = await import('$lib/features/whiteboard/graph-import.js');
	const color = vi.spyOn(colors, 'colorHex').mockReturnValue('#000000');
	try {
		await fireEvent.click(button('Send graph to whiteboard'));
		await fireEvent.click(screen.getByRole('menuitem', { name: /Send editable diagram to whiteboard/ }));
		expect(get(boardImport)).toMatchObject({ kind: 'diagram', graph: { nodes: expect.arrayContaining([
			expect.objectContaining({ id: 'Brine', x: 320, y: 98 }),
			expect.objectContaining({ id: 'Cinder', x: 320, y: 40 })
		]) } });
		expect(writes).toEqual([[{ entityId: 'Brine', pinned: 1 }]]);
		expect(rows.get('Brine')).toMatchObject({ x: 320, y: 40 });
	} finally { color.mockRestore(); boardImport.set(null); }
});
