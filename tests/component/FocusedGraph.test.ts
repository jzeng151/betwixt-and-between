import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import FocusedGraph from '$lib/features/graph/FocusedGraph.svelte';
import { windowStore } from '$lib/os/windows-store.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import EditableField from '$lib/components/EditableField.svelte';
import { failedWrites, flushPendingWrites, trackWrite } from '$lib/stores/pending-writes.js';
import { notesStore } from '$lib/stores/notes.js';
import { closeWorkspaces, startWorkspaceSession } from '$lib/workspace-session.js';
import { flushPositions, positionsSaved } from '$lib/features/graph/position-queue.js';
import { drainPendingCommit } from '$lib/util/pending-commit.js';

vi.mock(import('$lib/os/preferences-sync.js'), async original => ({ ...await original(), flushPendingPreferences: vi.fn() }));
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));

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
		if (init?.method === 'POST' && url.endsWith('/batch')) return Response.json(JSON.parse(String(init.body)).initial ?? []);
		return Response.json([]);
	});
	await Promise.all([entities.load(), relationships.load()]);
});

afterEach(async () => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	await flushPositions();
	await flushPendingWrites();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('saves the final move when closed before the debounce fires', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(writes).toEqual(['PUT', 'POST']);
	await fireEvent.keyDown(card, { key: 'ArrowDown' });
	windowStore.close(windowId);
	view.unmount();
	await drainPendingCommit(true);
	await vi.runAllTimersAsync();
	expect(writes).toEqual(['PUT', 'POST', 'PUT']);
});

function workspace() {
	vi.stubGlobal('navigator', { locks: {
		request: (_name: string, ...args: any[]) => args.at(-1)({}),
		query: async () => ({ held: [] })
	} });
	vi.stubGlobal('BroadcastChannel', class { close() {} postMessage() {} });
	const stop = startWorkspaceSession();
	const revoke = vi.fn(async () => {});
	return { stop, revoke };
}

it('does not retry a refused Wiki body over a newer Act window save on sign-out', async () => {
	const act = { id: 'act', name: 'One', type: 'Act', data: { body: 'start' } };
	const patches: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities/act' && init?.method === 'PATCH') {
			const { data } = JSON.parse(String(init.body));
			patches.push(data.body);
			if (patches.length === 1) return new Response('Refused', { status: 400 });
			act.data = data;
			return Response.json(act);
		}
		return Response.json(url === '/api/entities' ? [act] : []);
	});
	await entities.load();
	for (const label of ['Wiki', 'Act']) render(EditableField, { entityId: act.id, field: 'body', kind: 'textarea', label });
	const [wiki, own] = screen.getAllByRole('textbox');
	async function edit(field: HTMLElement, value: string) {
		await fireEvent.focus(field);
		await fireEvent.input(field, { target: { value } });
		await fireEvent.blur(field);
	}
	await edit(wiki, 'old');
	// Both windows offer Retry once they share one draft (#133).
	await screen.findAllByRole('button', { name: 'Retry' });
	await edit(own, 'new');
	await flushPendingWrites();
	expect(get(failedWrites)).toEqual([]);
	expect(act.data.body).toBe('new');
	const { stop, revoke } = workspace();
	try {
		await closeWorkspaces(revoke);
		expect(revoke).toHaveBeenCalledOnce();
		expect(act.data.body).toBe('new');
		expect(patches).toEqual(['old', 'new']);
	} finally {
		stop();
	}
});

it.each(['text', 'notes', 'graph'] as const)('sends a mounted graph move before sign-out and still waits for %s', async last => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const { release, sent } = holdFirstMove(windowId);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	const { stop, revoke } = workspace();
	let finishText!: () => void, finishNotes!: () => void;
	void trackWrite(new Promise<void>(resolve => { finishText = resolve; }));
	const notes = vi.spyOn(notesStore, 'flushDrafts').mockImplementationOnce(() =>
		new Promise<boolean>(resolve => { finishNotes = () => resolve(true); }));
	const leaving = closeWorkspaces(revoke);
	try {
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toEqual([328]);
		expect(revoke).not.toHaveBeenCalled();
		const saves = { graph: release, notes: finishNotes, text: finishText };
		for (const [key, finish] of Object.entries(saves)) if (key !== last) finish();
		await vi.advanceTimersByTimeAsync(0);
		expect(revoke).not.toHaveBeenCalled();
		saves[last]();
		await leaving;
		expect(revoke).toHaveBeenCalledTimes(1);
	} finally {
		release();
		finishText?.();
		finishNotes?.();
		await leaving;
		notes.mockRestore();
		stop();
	}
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
function layoutKey(id: string) {
	return get(windowStore).find(w => w.id === id)!.layoutKey ?? id;
}

function holdFirstMove(id: string) {
	const respond = fetch;
	const path = `/api/canvas-positions/window/${layoutKey(id)}`;
	const sent: number[] = [];
	const stored = { entityId: 'A', x: 320, y: 200, pinned: 0 };
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url !== path) return respond(url, init);
		if (!init?.method) return Response.json([stored]);
		writes.push(init.method);
		if (init.method === 'PUT') {
			const { x } = JSON.parse(String(init.body));
			sent.push(x);
			if (sent.length === 1) await held;
			stored.x = x;
		}
		return Response.json([]);
	});
	return { release, sent, stored };
}

it('saves the newer move last when minimized, and restores it even if reopened during the save', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const { release, sent, stored } = holdFirstMove(windowId);
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await vi.advanceTimersByTimeAsync(0);
	expect(card.parentElement!.style.left).toBe('320px');
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await vi.advanceTimersByTimeAsync(640);
	expect(sent).toEqual([328]);
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await vi.advanceTimersByTimeAsync(160);
	windowStore.minimize(windowId);
	view.unmount();
	windowStore.focus(windowId);
	render(FocusedGraph, { windowId });
	await vi.advanceTimersByTimeAsync(0);
	const early = [...sent];
	const stale = screen.queryByRole('button', { name: /Open A/ })?.parentElement!.style.left;
	release();
	await flushPositions();
	await flushPendingWrites();
	await vi.advanceTimersByTimeAsync(0);
	expect(early).toEqual([328]);
	expect(stale).not.toBe('320px');
	expect(sent).toEqual([328, 336]);
	expect(stored.x).toBe(336);
	expect(screen.getByRole('button', { name: /Open A/ }).parentElement!.style.left).toBe('336px');
});

it('waits for a closed graph’s save on reopen without holding up another graph', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const { release } = holdFirstMove(windowId);
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	const other = windowStore.openFocusedGraph(['D']);
	render(FocusedGraph, { windowId: other });
	const second = await screen.findByRole('button', { name: /Open D/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await vi.advanceTimersByTimeAsync(550);
	windowStore.close(windowId);
	view.unmount();
	render(FocusedGraph, { windowId: windowStore.openFocusedGraph(['A']) });
	await fireEvent.keyDown(second, { key: 'ArrowLeft' });
	await vi.advanceTimersByTimeAsync(500);
	const before = [...writes];
	const stale = screen.queryByRole('button', { name: /Open A/ });
	release();
	await flushPositions();
	await flushPendingWrites();
	await vi.advanceTimersByTimeAsync(0);
	expect(before).toEqual(['PUT', 'PUT', 'POST']);
	expect(stale).toBeNull();
	expect(writes).toEqual(['PUT', 'PUT', 'POST', 'POST']);
	expect(left(graphButton(/Open A/))).toBe(328);
});

it.each(['request', 'body'])('a stalled %s cannot hold a story switch past 30 seconds', async phase => {
	const windowId = windowStore.openFocusedGraph(['A']);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	const respond = fetch;
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	let signal: AbortSignal | null | undefined;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PUT') return respond(url, init);
		signal = init.signal;
		if (phase === 'request') await held;
		return new Response(new ReadableStream({ start(controller) {
			void held.then(() => controller.close());
		} }));
	});
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	const leave = vi.fn();
	const switching = drainPendingCommit(true).then(flushPendingWrites).then(leave);
	try {
		await vi.advanceTimersByTimeAsync(29_999);
		expect(leave).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(leave).toHaveBeenCalledTimes(1);
		expect(signal?.aborted).toBe(true);
	} finally {
		release();
		await switching;
	}
});

it('can leave after sign-out times out while the mounted graph save is stalled', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const { release, sent } = holdFirstMove(windowId);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	const { stop, revoke } = workspace();
	const finished = vi.fn();
	const leaving = closeWorkspaces(revoke).then(finished, finished);
	try {
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toEqual([328]);
		await vi.advanceTimersByTimeAsync(30_001);
		expect(finished).toHaveBeenCalledTimes(1);
		if (!revoke.mock.calls.length) await closeWorkspaces(revoke);
		expect(revoke).toHaveBeenCalledTimes(1);
	} finally {
		release();
		await leaving;
		stop();
	}
});

it('keeps a new move of the same card when an old window delete is still running', async () => {
	const old = windowStore.open('focused-graph');
	windowStore.setFocalSet(old, ['A']);
	const first = render(FocusedGraph, { windowId: old });
	await screen.findByRole('button', { name: /Open A/ });
	const respond = fetch;
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	const saved = new Map<string, number>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'DELETE') {
			await held;
			saved.delete(url);
		}
		if (init?.method === 'PUT') saved.set(url, JSON.parse(String(init.body)).x);
		return respond(url, init);
	});
	windowStore.close(old);
	first.unmount();
	const windowId = windowStore.openFocusedGraph(['A']);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	const expected = Math.round(parseFloat(card.parentElement!.style.left));
	const saving = drainPendingCommit(true);
	await positionsSaved(layoutKey(windowId));
	const path = `/api/canvas-positions/window/${layoutKey(windowId)}`;
	const during = saved.get(path);
	release();
	await saving;
	await flushPendingWrites();
	expect(during).toBe(expected);
	expect(saved.get(path)).toBe(expected);
	expect(writes).toEqual(['PUT', 'POST', 'DELETE']);
});

it('recovers the same card after a refused save without hiding failures in another graph', async () => {
	const first = windowStore.openFocusedGraph(['A']);
	const second = windowStore.openFocusedGraph(['D']);
	render(FocusedGraph, { windowId: first });
	render(FocusedGraph, { windowId: second });
	const card = await screen.findByRole('button', { name: /Open A/ });
	const other = await screen.findByRole('button', { name: /Open D/ });
	const respond = fetch;
	const moves: number[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'PUT') {
			const { x } = JSON.parse(String(init.body));
			if (url.endsWith(layoutKey(first))) moves.push(x);
			if (moves.length < 2) return new Response('Rejected', { status: 400 });
		}
		return respond(url, init);
	});
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await fireEvent.keyDown(other, { key: 'ArrowLeft' });
	await drainPendingCommit(true);
	expect(screen.getAllByRole('alert')).toHaveLength(2);
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(moves[1]).toBe(moves[0] + 8);
	expect(screen.getAllByRole('alert')).toHaveLength(1);
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	await fireEvent.keyDown(other, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	await flushPendingWrites();
	expect(screen.queryByRole('alert')).toBeNull();
});
it('gives all queued moves one deadline when signing out', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	const respond = fetch;
	let stalled = true;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (stalled && init?.method === 'PUT') {
			writes.push('PUT');
			return new Promise<Response>(() => {});
		}
		return respond(url, init);
	});
	vi.useFakeTimers();
	for (let i = 0; i < 5; i++) {
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await vi.advanceTimersByTimeAsync(510);
	}
	expect(writes).toEqual(['PUT']);
	const { stop, revoke } = workspace();
	const leaving = closeWorkspaces(revoke).catch(() => {});
	try {
		await vi.advanceTimersByTimeAsync(30_000);
		expect(revoke).toHaveBeenCalledOnce();
	} finally {
		stalled = false;
		await vi.advanceTimersByTimeAsync(30_000);
		await leaving;
		stop();
	}
});

it('warns on timeout without forgiving an earlier refusal of this card', async () => {
	const windowId = windowStore.openFocusedGraph(['A']);
	render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	const respond = fetch;
	let attempt = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'PUT') {
			if (++attempt === 1) return new Response('Refused', { status: 400 });
			if (attempt === 2) return new Promise<Response>(() => {});
		}
		return respond(url, init);
	});
	vi.useFakeTimers();
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await vi.advanceTimersByTimeAsync(500);
	const refusal = get(failedWrites);
	expect(refusal).toHaveLength(1);
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await vi.advanceTimersByTimeAsync(30_500);
	const warning = screen.queryByRole('alert')?.textContent;
	const remaining = get(failedWrites);
	await fireEvent.keyDown(card, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	await flushPendingWrites();
	expect(screen.queryByRole('alert')).toBeNull();
	expect(remaining).toEqual(refusal);
	expect(warning).toBe("Couldn't confirm that the last card positions were saved. Move the cards again, or reload to check.");
});

it.each(['refused', 'stalled', 'moved while stalled', 'saved'])('preserves moves around a %s layout, including after reopen', async outcome => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const { sent, stored, release } = holdFirstMove(windowId);
	const respond = fetch;
	const posted: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.endsWith('/batch') && init?.method === 'POST') {
			const rows = JSON.parse(String(init.body));
			if (rows.initial) return respond(url, init);
			posted.push(...rows.map((r: { entityId: string }) => r.entityId));
			if (outcome === 'refused') return new Response('Refused', { status: 400 });
			if (outcome.includes('stalled')) return new Promise<Response>(() => {});
			Object.assign(stored, rows.find((r: { entityId: string }) => r.entityId === 'A'));
		}
		return respond(url, init);
	});
	const view = render(FocusedGraph, { windowId });
	const card = await screen.findByRole('button', { name: /Open A/ });
	const button = (name: string | RegExp) => screen.getByRole('button', { name });
	const other = button(/Open B/).parentElement!;
	const before = other.style.left;
	const move = () => fireEvent.keyDown(card, { key: 'ArrowRight' });
	await fireEvent.click(button('Toggle layout settings'));
	vi.useFakeTimers();
	await move();
	await vi.advanceTimersByTimeAsync(outcome === 'saved' ? 640 : 160);
	await fireEvent.click(button('Apply layout'));
	if (outcome === 'saved') {
		await move();
		await vi.advanceTimersByTimeAsync(100);
	}
	release();
	await vi.waitFor(() => expect(posted).toContain('B'));
	if (outcome === 'moved while stalled') await move();
	if (outcome.includes('stalled')) await vi.advanceTimersByTimeAsync(30_000);
	await drainPendingCommit(true);
	const left = card.parentElement!.style.left;
	const otherLeft = other.style.left;
	const warning = screen.queryByRole('alert')?.textContent;
	if (outcome === 'refused') failedWrites.set([]); // Discard the reported failure in Account.
	windowStore.minimize(windowId);
	view.unmount();
	windowStore.focus(windowId);
	render(FocusedGraph, { windowId });
	await vi.advanceTimersByTimeAsync(0);
	const expected = outcome === 'saved' || outcome === 'moved while stalled' ? 336 : 328;
	expect(stored.x).toBe(expected);
	expect(sent).toEqual(expected === 336 ? [328, 336] : [328]);
	expect(left).toBe(`${expected}px`);
	expect(button(/Open A/).parentElement!.style.left).toBe(left);
	if (outcome !== 'saved') {
		expect(otherLeft).toBe(before);
		if (outcome === 'moved while stalled') expect(warning).toBeUndefined();
		else expect(warning).toMatch(/save/i);
	} else expect(otherLeft).not.toBe(before);
});

it.each(['refused', 'stalled'])('blocks layout and edits until retry restores a %s position read', async outcome => {
	const windowId = windowStore.openFocusedGraph(['A']);
	const path = `/api/canvas-positions/window/${layoutKey(windowId)}`;
	const respond = fetch;
	const stored = { entityId: 'A', x: 320, y: 200, pinned: 1 };
	let reads = 0;
	let refuse!: () => void;
	const held = new Promise<Response>(resolve => { refuse = () => resolve(new Response('Refused', { status: 503 })); });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === path && !init?.method) return ++reads === 1 ? held : Response.json([stored]);
		if (url === path && init?.method === 'PUT') Object.assign(stored, JSON.parse(String(init.body)));
		return respond(url, init);
	});
	vi.useFakeTimers();
	render(FocusedGraph, { windowId });
	await vi.advanceTimersByTimeAsync(0);
	const settings = screen.getByRole('button', { name: 'Toggle layout settings' });
	const loading = screen.queryByText('Loading positions…');
	const blocked = settings.hasAttribute('disabled');
	if (!blocked) {
		await fireEvent.click(settings);
		await fireEvent.click(screen.getByRole('button', { name: 'Apply layout' }));
		await drainPendingCommit(true);
	}
	if (outcome === 'refused') refuse();
	await vi.advanceTimersByTimeAsync(30_000);
	const card = () => screen.queryByRole('button', { name: /Open A/ });
	const fallback = card();
	if (fallback) await fireEvent.keyDown(fallback, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(writes).toEqual([]);
	expect(blocked).toBe(true);
	expect(loading).not.toBeNull();
	expect(settings).toBeDisabled();
	expect(fallback).toBeNull();
	expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this graph.");
	await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
	await vi.advanceTimersByTimeAsync(0);
	expect(reads).toBe(2);
	expect(settings).toBeEnabled();
	expect(card()!.parentElement!.style.left).toBe('320px');
	expect(screen.getByLabelText('Pinned')).toBeVisible();
	await fireEvent.keyDown(card()!, { key: 'ArrowRight' });
	await drainPendingCommit(true);
	expect(stored).toMatchObject({ x: 328, pinned: 1 });
	expect(writes).toEqual(['PUT', 'POST']);
});

type Row = { entityId: string; x: number; y: number; pinned?: number };
const graphButton = (name: string | RegExp) => screen.getByRole('button', { name });
const left = (card: HTMLElement) => Math.round(parseFloat(card.parentElement!.style.left));

async function pendingLayout(graph: string, pinned = 0, stall = false) {
	const respond = fetch;
	const stored = new Map<string, Row>([['A', { entityId: 'A', x: 320, y: 200, pinned }]]);
	let release!: (ok?: boolean) => void;
	const held = new Promise<boolean>(resolve => { release = (ok = true) => resolve(ok); });
	const layouts: Row[][] = [];
	const moves: Row[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (!url.startsWith('/api/canvas-positions') || init?.method === 'DELETE') return respond(url, init);
		if (!init?.method) return Response.json([...stored.values()]);
		const body = JSON.parse(String(init.body));
		if (Array.isArray(body.initial)) return respond(url, init);
		const rows: Row[] = Array.isArray(body) ? body : [body];
		if (init.method === 'POST' || rows.length > 1) {
			layouts.push(rows);
			if (layouts.length === 1 && !await held) return new Response('Rejected', { status: 400 });
		} else moves.push(...rows);
		if (!init.signal?.aborted) for (const row of rows) stored.set(row.entityId, { pinned: 0, ...stored.get(row.entityId), ...row });
		return Response.json(Array.isArray(body) ? rows : stored.get(body.entityId));
	});
	const windowId = graph === 'focused' ? windowStore.openFocusedGraph(['A']) : '';
	const view = windowId ? render(FocusedGraph, { windowId }) : render(StoryGraph);
	const card = await screen.findByRole('button', { name: /Open A/ });
	card.setPointerCapture = vi.fn();
	await fireEvent.click(graphButton('Toggle layout settings'));
	const apply = () => fireEvent.click(graphButton('Apply layout'));
	if (stall) vi.useFakeTimers();
	await apply();
	await vi.waitFor(() => expect(layouts).toHaveLength(1));
	return { card, apply, release, layouts, stored, moves, view, windowId };
}

it.each([['focused', 'move'], ['focused', 'layout'], ['story', 'move'], ['story', 'layout']])(
	'%s: keeps the warning until a %s saves the card that timed out', async (graph, retry) => {
	const { card, apply, release, layouts } = await pendingLayout(graph);
	release();
	await flushPositions();
	const other = graphButton(/Open B/);
	const respond = fetch;
	let stalled = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'PUT' && !stalled) {
			stalled = true;
			return new Promise<Response>(() => {});
		}
		return respond(url, init);
	});
	vi.useFakeTimers();
	try {
		await fireEvent.keyDown(card, { key: 'ArrowRight' });
		await vi.advanceTimersByTimeAsync(30_500);
		expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't confirm/);
		await fireEvent.keyDown(other, { key: 'ArrowRight' });
		await flushPositions();
		expect(screen.queryByRole('alert')).not.toBeNull();
		if (retry === 'move') await fireEvent.keyDown(card, { key: 'ArrowRight' });
		else {
			await apply();
			await vi.waitFor(() => expect(layouts).toHaveLength(2));
		}
		await flushPositions();
		expect(screen.queryByRole('alert')).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

for (const graph of ['focused', 'story']) {
	it.each(['before', 'pressed', 'during', 'after', 'two cards', 'second Apply', 'Escape', 'pointercancel', 'refused', 'timeout'])(
		`${graph}: respects a drag across a layout reply (%s)`, async phase => {
			const { card, apply, release, layouts, stored, moves } = await pendingLayout(graph, 0, phase === 'timeout');
			const other = graphButton(/Open B/);
			const original = left(other);
			const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
			const finishLayout = async () => {
				if (phase === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
				else release(phase !== 'refused');
				await flushPositions();
			};
			try {
				if (phase === 'before') await finishLayout();
				if (phase === 'two cards') await fireEvent.keyDown(other, { key: 'ArrowLeft' });
				const start = left(card);
				await fireEvent.pointerDown(card, pointer);
				if (phase === 'pressed') {
					await finishLayout();
					expect(left(card)).toBe(start);
				}
				await fireEvent.pointerMove(card, { ...pointer, clientX: 25 });
				const dragged = left(card);
				expect(dragged).toBe(start + 75);
				if (phase === 'second Apply') await apply();
				if (!['before', 'pressed', 'after'].includes(phase)) await finishLayout();
				if (phase === 'Escape' || phase === 'pointercancel') {
					expect(left(card)).toBe(dragged);
					if (phase === 'Escape') await fireEvent.keyDown(window, { key: 'Escape' });
					else await fireEvent.pointerCancel(card, pointer);
				}
				if (phase === 'timeout') expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't confirm/);
				const atRelease = left(card);
				await fireEvent.pointerUp(card, pointer);
				if (phase === 'after') release();
				await flushPositions();
				const cancelled = phase === 'Escape' || phase === 'pointercancel';
				const expected = cancelled ? layouts[0].find(row => row.entityId === 'A')!.x : dragged;
				if (phase === 'timeout') expect(screen.queryByRole('alert')).toBeNull();
				expect(stored.get('A')?.x).toBe(expected);
				expect(atRelease).toBe(expected);
				expect(left(card)).toBe(expected);
				expect(moves).toHaveLength(cancelled ? 0 : phase === 'two cards' ? 2 : 1);
				expect(layouts).toHaveLength(phase === 'second Apply' ? 2 : 1);
				if (phase === 'refused' || phase === 'timeout') expect(left(other)).toBe(original);
				else {
					if (phase === 'two cards') expect(left(other)).toBe(original - 8);
					else expect(left(other)).not.toBe(original);
					expect(left(other)).toBe(stored.get('B')?.x);
				}
			} finally {
				release();
				if (phase === 'refused') failedWrites.set([]);
			}
		}
	);
}

it.each(['pin', 'unpin', 'pin then unpin'])('keeps the shown and reopened position after %s during Apply', async action => {
	const { card, release, stored, view, windowId } = await pendingLayout('focused', action === 'unpin' ? 1 : 0);
	try {
		for (const step of action.split(' then ')) {
			await fireEvent.keyDown(card, { key: 'ContextMenu' });
			await fireEvent.click(screen.getByRole('menuitem', { name: step === 'pin' ? 'Pin to canvas' : 'Unpin from canvas' }));
		}
	} finally {
		release();
	}
	await flushPositions();
	const shown = left(card);
	expect(stored.get('A')).toMatchObject({ x: 320, pinned: action === 'pin' ? 1 : 0 });
	windowStore.minimize(windowId);
	view.unmount();
	windowStore.focus(windowId);
	render(FocusedGraph, { windowId });
	expect(left(await screen.findByRole('button', { name: /Open A/ }))).toBe(shown);
});

it.each(['move', 'Apply'])('saves the latest %s across Story Graph windows before sign-out', async action => {
	const saved: number[] = [];
	const respond = fetch;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/canvas-positions' && init?.method === 'PUT') {
			const rows: Row[] = JSON.parse(String(init.body));
			saved.push(rows.find(row => row.entityId === 'A')!.x);
		}
		return respond(url, init);
	});
	render(StoryGraph);
	render(StoryGraph);
	const [first, second] = await screen.findAllByRole('button', { name: /Open A/ });
	vi.useFakeTimers();
	const { stop, revoke } = workspace();
	const atSignOut: number[] = [];
	revoke.mockImplementation(async () => { atSignOut.push(...saved); });
	try {
		await fireEvent.keyDown(second, { key: 'ArrowRight' });
		expect(left(second)).toBe(68);
		await vi.advanceTimersByTimeAsync(180);
		if (action === 'move') await fireEvent.keyDown(first, { key: 'ArrowLeft' });
		else {
			await fireEvent.click(screen.getAllByRole('button', { name: 'Toggle layout settings' })[0]);
			await fireEvent.click(graphButton('Apply layout'));
		}
		await closeWorkspaces(revoke);
		expect(revoke).toHaveBeenCalledOnce();
		if (action === 'move') expect(left(first)).toBe(52);
		else expect(left(first)).not.toBe(68);
		expect(atSignOut.at(-1)).toBe(left(first));
		await vi.advanceTimersByTimeAsync(500);
		expect(saved).toEqual(atSignOut);
	} finally {
		stop();
	}
});
