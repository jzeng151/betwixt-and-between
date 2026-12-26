import { get } from 'svelte/store';
import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { entities as entityStore } from '$lib/stores/entities.js';
import { intervals as intervalStore } from '$lib/features/timeline/intervals-store.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { drainPendingCommit } from '$lib/util/pending-commit.js';
import { workspaceClosing } from '$lib/workspace-session.js';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals } from '$lib/server/db/schema.js';
import { GET as listEntities } from '../../src/routes/api/entities/+server.js';
import { PATCH as moveAct } from '../../src/routes/api/entities/[id]/+server.js';
import { GET as listRanges } from '../../src/routes/api/intervals/+server.js';
import { PATCH as resize, DELETE as remove } from '../../src/routes/api/intervals/[id]/+server.js';
import { POST as split } from '../../src/routes/api/intervals/[id]/split/+server.js';

vi.mock('$lib/components/EntityDetail.svelte', () => ({ pendingEditMode: new Set() }));

beforeEach(() => {
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(600);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	workspaceClosing.set(false);
	failedWrites.set([]);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function gate() {
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	return { wait, release };
}

const key = (el: Element, key = 'ArrowRight') => fireEvent.keyDown(el, { key });

it.each(['merge', 'resize', 'lost'])('never replays keys or drags across a reorder during a save: %s', async kind => {
	vi.stubGlobal('Blob', Blob);
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const [a, b, ellie] = await db.insert(entities).values([
		{ storyId, name: 'Setup', type: 'Act', position: 0 },
		{ storyId, name: 'Return', type: 'Act', position: 1 },
		{ storyId, name: 'Ellie', type: 'Character' }
	]).returning();
	const [setup, part] = await db.insert(intervals).values([
		{ storyId, entityId: ellie.id, startActId: a.id, endActId: a.id, startPosition: 0.1, endPosition: 0.4 },
		{ storyId, entityId: ellie.id, startActId: b.id, endActId: b.id, startPosition: 1, endPosition: 1.4 },
		...(kind === 'merge' ? [{ storyId, entityId: ellie.id, startActId: b.id, endActId: b.id,
			startPosition: 1.55, endPosition: 1.9 }] : [])
	]).returning();
	const first = gate(), committed = gate();
	const edits: unknown[] = [];
	let moves = 0;
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		const url = new URL(path, 'http://localhost');
		const event = { url, locals: { user, db }, params: { id: path.split('/').pop() },
			request: new Request(url, init) } as never;
		if (path === '/api/entities') return listEntities(event);
		if (path === '/api/intervals') return listRanges(event);
		if (path === `/api/entities/${a.id}`) { moves++; return moveAct(event); }
		expect(path).toBe(`/api/intervals/${part.id}`);
		edits.push(JSON.parse(String(init?.body)));
		const response = kind === 'lost' ? new Response('{') : await resize(event);
		if (edits.length === 1) { committed.release(); await first.wait; }
		return response;
	});
	const view = render(Timeline);
	const handle = () => view.container.querySelector(`[data-interval-id="${part.id}"] .resize-handle--right`)!;
	await view.findByRole('slider', { name: /Interval end: .*first 40% of Return/ });
	await drag(handle(), 510);
	await committed.wait;
	await key(view.getByRole('slider', { name: /Reorder Setup/ }));
	if (moves) first.release();
	expect(moves).toBe(0); // Same-tab move blocked; another tab can still reorder.
	await fetch(`/api/entities/${a.id}`, { method: 'PATCH', body: JSON.stringify({ position: 1 }) });
	await entityStore.load({ fresh: true });
	await waitFor(() => expect(view.getAllByRole('slider', { name: /Reorder/ })[0]).toHaveAccessibleName(/Return/));
	await waitFor(() => expect(view.queryByText('Loading…')).toBeNull());
	await key(handle());
	await drag(handle().parentElement!.querySelector('.resize-handle--left')!, 30);
	first.release();
	if (kind === 'lost') await expect(flushPendingWrites()).rejects.toThrow();
	else await flushPendingWrites();
	const rows = await db.select().from(intervals).orderBy(intervals.startPosition);
	const end = kind === 'merge' ? 0.9 : kind === 'resize' ? 0.7 : 0.4;
	expect(rows).toMatchObject([{ id: part.id, startPosition: 0, endPosition: expect.closeTo(end, 8) },
		{ id: setup.id, startPosition: 1.1, endPosition: 1.4 }]);
	expect(edits).toHaveLength(1);
	expect(Number(handle().getAttribute('aria-valuenow'))).toBeCloseTo(end, 8);
	if (kind === 'lost') expect(view.getByRole('alert')).toHaveTextContent(/Couldn't confirm/);
}, 30_000);

async function ellieRanges(scenario = '') {
	const refuse = scenario.startsWith('refusal');
	vi.stubGlobal('Blob', Blob);
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const stale = scenario === 'unseen';
	const half = scenario === 'from half';
	const [act, ellie, other] = await db.insert(entities).values([
		{ storyId, name: stale ? 'Setup' : 'Return', type: 'Act', position: 0 },
		{ storyId, name: 'Ellie', type: 'Character' },
		...(stale || scenario === 'reorder' ? [{ storyId, name: stale ? 'Return' : 'Setup', type: 'Act' as const, position: 1 }] : [])
	]).returning();
	if (['split', 'reorder', 'lost start'].includes(scenario)) await db.insert(entities).values(['Clue', 'Reveal', 'C', 'D'].map((name, position) => ({
		storyId, name, position, parentId: act.id, type: 'Scene' as const
	})));
	const base = { storyId, entityId: ellie.id, startActId: act.id, endActId: act.id };
	const [part] = await db.insert(intervals).values([
		{ ...base, startPosition: 0, endPosition: half ? 0.5 : 0.4 },
		...(stale ? [] : [{ ...base, startPosition: 0.55, endPosition: 0.9 }])
	]).returning();
	const first = gate(), started = gate();
	const writes: string[] = [];
	let missRead = false;
	const url = new URL(`/api/intervals/${part.id}`, 'http://localhost');
	const event = (init?: RequestInit) => ({ url, locals: { user, db }, params: { id: part.id },
		request: new Request(url, init) }) as never;
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		if (path === '/api/entities') return listEntities(event());
		if (path === '/api/intervals' && missRead) { missRead = false; throw new TypeError('Offline'); }
		if (path === '/api/intervals') return listRanges(event());
		if (path === `/api/entities/${act.id}`) {
			const reply = await moveAct({ ...(event(init) as object), params: { id: act.id } } as never);
			started.release(); await first.wait;
			return reply;
		}
		writes.push(init?.method ?? 'GET');
		if (path === `${url.pathname}/split`) { started.release(); await first.wait; return split(event(init)); }
		expect(path).toBe(url.pathname);
		if (init?.method === 'DELETE') { started.release(); await first.wait; return remove(event(init)); }
		if (scenario === 'both lost' || scenario === 'lost start') throw new TypeError('Offline');
		if (writes.length === 1) {
			if (scenario === '502') { started.release(); await first.wait; return new Response(null, { status: 502 }); }
			const reply = refuse ? new Response('Dates refused', { status: 409 }) : scenario === 'not stored' ? null : await resize(event(init));
			started.release();
			await first.wait;
			if (!reply) throw new TypeError('Offline');
			missRead = scenario === 'check again';
			if (missRead || scenario === 'cut off') return new Response((await reply.text()).slice(0, -1));
			return reply;
		}
		return resize(event(init));
	});
	const view = render(Timeline);
	const end = await view.findByRole('slider', { name: /Interval end: .*first (40|50)%/ });
	if (stale) await db.insert(intervals).values({ ...base, startActId: other.id, endActId: other.id,
		startPosition: 1, endPosition: 2 });
	return { view, end, writes, first, started,
		rows: () => db.select().from(intervals).orderBy(intervals.startPosition),
		external: (startPosition = 0.2, endPosition?: number) => resize(event({ method: 'PATCH', body: JSON.stringify({ startPosition, endPosition }) })) };
}

async function drag(edge: Element, clientX: number) {
	await fireEvent.pointerDown(edge, { pointerId: 1, button: 0 });
	await fireEvent.pointerMove(window, { pointerId: 1, clientX });
	await fireEvent.pointerUp(window, { pointerId: 1 });
}

it.each(['mouse', 'from half', 'three keys', 'unseen', 'cut off', 'not stored', 'refusal'])(
	'locks both ends and deletion until the merge result is known: %s', async kind => {
	const { view, end, writes, first, started, rows } = await ellieRanges(kind);
	if (kind === 'refusal') {
		const other = render(Timeline);
		await waitFor(() => expect(other.container.querySelectorAll('.bar-wrapper')).toHaveLength(2));
	}
	if (kind === 'from half' || kind === 'three keys') {
		for (let i = 0; i < (kind === 'from half' ? 1 : 3); i++) await key(end);
		await key(end, 'Enter');
	} else await drag(end, kind === 'unseen' ? 600 : 420);
	await started.wait;
	if (kind === 'from half') await entityStore.load({ fresh: true });
	const bar = end.closest('.bar-wrapper')!;
	const start = bar.querySelector('.resize-handle--left')!;
	try {
		await drag(start, 60);
		await key(start);
		await key(end);
		await fireEvent.contextMenu(bar);
		expect(view.queryByRole('menuitem', { name: /Delete range/ })).toBeNull();
		expect(bar).toHaveAttribute('aria-busy', 'true');
	} finally { first.release(); await flushPendingWrites().catch(() => {}); }
	const saved = kind === 'unseen' ? 2 : ['not stored', 'refusal'].includes(kind) ? 0.4 : 0.9;
	expect(writes).toEqual(['PATCH']);
	expect((await rows())[0]).toMatchObject({ startPosition: 0, endPosition: saved });
	expect(end).toHaveAttribute('aria-valuenow', String(saved));
	expect(bar).toHaveAttribute('aria-busy', 'false');
	if (saved === 0.9) expect(view.container.querySelectorAll('.bar-wrapper')).toHaveLength(1);
	if (kind === 'refusal') expect(screen.getAllByText('Dates refused')).toHaveLength(2);
	if (['cut off', 'not stored'].includes(kind)) expect(view.getByRole('alert')).toHaveTextContent("Couldn't confirm the change to Ellie's range. Check it in Timeline.");
}, 30_000);

it.each(['not stored', '502', 'cut off', 'check again'])('checks the sent end before leaving: %s', async kind => {
	const { end, writes, first, started, rows } = await ellieRanges(kind);
	await key(end, 'ArrowLeft');
	await fireEvent.blur(end);
	await started.wait;
	const leaving = flushPendingWrites();
	first.release();
	if (kind === 'cut off') {
		await leaving;
		expect(screen.queryByRole('alert')).toBeNull();
	} else {
		await expect(leaving).rejects.toThrow(/Account/);
		expect(get(failedWrites)).toMatchObject([{ message: "Couldn't confirm the change to Ellie's range. Check it in Timeline." }]);
		if (kind === 'check again') {
			await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
			await waitFor(() => expect(get(failedWrites)).toEqual([]));
		} else {
			expect((await rows())[0].endPosition).toBe(0.4);
			expect(writes).toEqual(['PATCH']);
			await drag(end, 180);
			await flushPendingWrites();
		}
	}
	expect(get(failedWrites)).toEqual([]);
	expect((await rows())[0].endPosition).toBeCloseTo(0.3);
	expect(writes).toHaveLength(['cut off', 'check again'].includes(kind) ? 1 : 2);
}, 30_000);

it.each(['move', 'resize'])('ends a %s when a merge removes its bar', async kind => {
	const { view, end, writes, first, started, rows } = await ellieRanges();
	await drag(end, 390);
	await started.wait;
	const second = view.container.querySelectorAll<HTMLElement>('.bar-wrapper')[1];
	second.setPointerCapture = vi.fn();
	const target = kind === 'move' ? second : second.querySelector('.resize-handle--right')!;
	await fireEvent.pointerDown(target, { pointerId: 2, button: 0, clientX: 500 });
	await fireEvent.pointerMove(second, { pointerId: 2, clientX: 450 });
	await fireEvent.pointerUp(second, { pointerId: 3 });
	const active = second.classList.contains(kind === 'move' ? 'translating' : 'resizing');
	first.release();
	await flushPendingWrites();
	expect(active).toBe(true);
	expect(second).not.toBeInTheDocument();
	await fireEvent.pointerUp(document, { pointerId: 2 });
	await drag(end, 480);
	await flushPendingWrites();
	expect(writes).toEqual(['PATCH', 'PATCH']);
	expect((await rows())[0].endPosition).toBeCloseTo(0.8);
}, 30_000);

it.each(['lost', '502', 'late', 'offline', 'ranges offline'])('rechecks the order before splitting after a %s reply', async kind => {
	vi.stubGlobal('Blob', Blob);
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const [setup, act, last, ellie] = await db.insert(entities).values([
		{ storyId, name: 'Setup', type: 'Act', position: 0 },
		{ storyId, name: 'Return', type: 'Act', position: 1 },
		{ storyId, name: 'Final', type: 'Act', position: 2 },
		{ storyId, name: 'Ellie', type: 'Character' }
	]).returning();
	await db.insert(entities).values(['Clue', 'Reveal'].map((name, position) => ({
		storyId, name, position, parentId: act.id, type: 'Scene' as const
	})));
	const [row] = await db.insert(intervals).values({ storyId, entityId: ellie.id, startActId: setup.id,
		endActId: last.id, startPosition: 0, endPosition: 3 }).returning();
	let offline = false, moves = 0;
	const held = gate(), stored = gate(), points: number[] = [];
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		const url = new URL(path, 'http://localhost');
		const event = { url, locals: { user, db }, params: { id: init?.method === 'PATCH' ? setup.id : row.id },
			request: new Request(url, init) } as never;
		if (offline && path === (kind === 'offline' ? '/api/entities' : '/api/intervals')) throw new TypeError('Offline');
		if (path === '/api/entities') return listEntities(event);
		if (path === '/api/intervals') return listRanges(event);
		if (path.endsWith('/split')) { points.push(JSON.parse(String(init?.body)).atPosition); return split(event); }
		moves++;
		const reply = await moveAct(event);
		offline = kind.endsWith('offline');
		stored.release();
		if (kind === 'late') { await held.wait; return reply; }
		if (kind === '502') return new Response(null, { status: 502 });
		throw new TypeError('Offline');
	});
	const view = render(Timeline);
	const reorder = () => view.getByRole('slider', { name: /Reorder Setup/ });
	await view.findByRole('slider', { name: /Interval end: Ellie/ });
	const clock = vi.spyOn(globalThis, 'setTimeout');
	await key(reorder());
	await stored.wait;
	const deadlines = clock.mock.calls.filter(([, ms]) => ms === 30_000);
	clock.mockRestore();
	if (kind === 'late') for (const [fn] of deadlines) if (typeof fn === 'function') fn();
	const hairline = () => view.container.querySelector('.hairline-hit')!;
	try {
		if (offline) {
			const retry = await view.findByRole('button', { name: 'Check again' });
			await key(reorder());
			if (kind === 'offline') await fireEvent.click(hairline());
			else expect(hairline()).toBeNull();
			expect(points).toEqual([]);
			offline = false;
			await fireEvent.click(retry);
		}
		await waitFor(() => expect(view.container.textContent).toContain("Couldn't confirm the move. Check the order."));
		await expect(flushPendingWrites()).rejects.toThrow(/Account/);
		await waitFor(() => expect(view.container.querySelector('.bar-wrapper')?.getAttribute('aria-disabled')).toBe('false'));
		expect(view.getAllByRole('slider', { name: /Reorder/ })[0]).toHaveAccessibleName(/Return/);
		// Ellie follows Setup to column two. The old Clue/Reveal split at 1.5
		// is no longer inside Return; only the Setup/Final boundary remains.
		expect(view.container.querySelectorAll('.hairline-hit')).toHaveLength(1);
		failedWrites.set([]);
		await fireEvent.click(hairline());
		await flushPendingWrites();
		expect(points).toEqual([2]);
		expect(moves).toBe(1);
		expect(await db.select().from(intervals).orderBy(intervals.startPosition)).toMatchObject([
			{ startActId: setup.id, startPosition: 1, endPosition: 2 }, { startActId: last.id, startPosition: 2 }
		]);
	} finally { held.release(); }
}, 30_000);

it('blocks a split on the old ruler while a reorder reply is pending', async () => {
	const { view, end, writes, first, started, rows } = await ellieRanges('reorder');
	await key(view.getByRole('slider', { name: /Reorder Return/ }));
	await started.wait;
	try {
		await fireEvent.click(end.parentElement!.querySelector('.hairline-hit')!);
		expect(writes).toEqual([]);
		expect(end).toHaveAttribute('aria-disabled', 'true');
	} finally { first.release(); await flushPendingWrites().catch(() => {}); }
	await waitFor(() => expect(view.getAllByRole('slider', { name: /Reorder/ })[0]).toHaveAccessibleName(/Setup/));
	expect(await rows()).toHaveLength(2);
}, 30_000);

it.each(['not stored', '502'])('keeps an unconfirmed end after saving the start: %s', async kind => {
	const { end, first, rows, writes } = await ellieRanges(kind);
	first.release();
	await key(end, 'ArrowLeft');
	await fireEvent.blur(end);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	await drag(end.parentElement!.querySelector('.resize-handle--left')!, 60);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	expect(get(failedWrites)).toHaveLength(1);
	expect((await rows())[0]).toMatchObject({ startPosition: 0.1, endPosition: 0.4 });
	expect(writes).toEqual(['PATCH', 'PATCH']);
	if (kind === '502') await confirmDelete(end.parentElement!, '10–40%');
	else await drag(end, 180);
	await flushPendingWrites();
	expect(get(failedWrites)).toEqual([]);
}, 30_000);

it('keeps one notice until reads confirm both lost ends', async () => {
	const { end, external, writes } = await ellieRanges('both lost');
	await drag(end, 180);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	await drag(end.parentElement!.querySelector('.resize-handle--left')!, 60);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	expect(get(failedWrites)).toHaveLength(1);
	expect((await external(0.1)).ok).toBe(true);
	await intervalStore.load();
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	expect((await external(0.1, 0.3)).ok).toBe(true);
	await intervalStore.load();
	await flushPendingWrites();
	expect(writes).toEqual(['PATCH', 'PATCH']);
}, 30_000);

it('does not acknowledge the lost start when splitting', async () => {
	const { end, first, writes, rows } = await ellieRanges('lost start');
	first.release();
	await drag(end.parentElement!.querySelector('.resize-handle--left')!, 60);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	await fireEvent.click(end.parentElement!.querySelector('.hairline-hit')!);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	expect(writes).toEqual(['PATCH', 'POST']);
	expect(await rows()).toHaveLength(3);
}, 30_000);

it('does not clear an earlier end failure when only the start saves', async () => {
	const { view, end, first, rows } = await ellieRanges('refusal');
	await drag(end, 300);
	first.release();
	await expect(flushPendingWrites()).rejects.toThrow();
	await drag(view.getByRole('slider', { name: /Interval start: .*first 40%/ }), 60);
	await expect(flushPendingWrites()).rejects.toThrow();
	expect((await rows())[0]).toMatchObject({ startPosition: 0.1, endPosition: 0.4 });
}, 30_000);

async function confirmDelete(bar: Element, label = 'first 40% of Return') {
	const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
	await fireEvent.contextMenu(bar);
	await fireEvent.click(screen.getByRole('menuitem', { name: /Delete range/ }));
	expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(label));
}

it.each(['split', 'delete'])('locks only the target in both windows during %s', async kind => {
	const { end, first, started, writes, rows } = await ellieRanges(kind);
	const second = render(Timeline);
	await waitFor(() => expect(second.container.querySelectorAll('.bar-wrapper')).toHaveLength(2));
	const [target, other] = second.container.querySelectorAll('.resize-handle--right');
	if (kind === 'split') await fireEvent.click(end.parentElement!.querySelector('.hairline-hit')!);
	else await confirmDelete(end.parentElement!);
	await started.wait;
	try {
		await key(target);
		await drag(target, 420);
		expect(target).toHaveAttribute('aria-disabled', 'true');
		await key(other, 'ArrowLeft');
		expect(other).toHaveAttribute('aria-valuenow', '0.8');
		await key(other, 'Escape');
	} finally { first.release(); await flushPendingWrites(); }
	expect(writes).toEqual([kind === 'split' ? 'POST' : 'DELETE']);
	expect(await rows()).toHaveLength(kind === 'split' ? 3 : 1);
}, 30_000);

it('asks again after a refresh changes the range to be deleted', async () => {
	const { end, first, external, writes, rows } = await ellieRanges();
	first.release();
	expect((await external()).ok).toBe(true);
	await confirmDelete(end.parentElement!);
	await flushPendingWrites();
	expect(writes).toEqual([]);
	expect(screen.getByRole('alert')).toHaveTextContent('The range changed. Nothing was deleted.');
	await confirmDelete(end.parentElement!, '20–40%');
	await flushPendingWrites();
	expect(await rows()).toHaveLength(1);
	expect(screen.queryByText(/Nothing was deleted/)).toBeNull();
}, 30_000);

const acts = [
	{ id: 'a', type: 'Act', name: 'Setup', position: 0 },
	{ id: 'b', type: 'Act', name: 'Return', position: 1 },
	{ id: 'c', type: 'Character', name: 'Ellie' }
];
const range = { id: 'part', entityId: 'c', startActId: 'b', endActId: 'b', startPosition: 1, endPosition: 2 };

async function timeline() {
	const first = gate(), writes: number[] = [];
	let current = acts, saved = range;
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		if (path === '/api/entities') return Response.json(current);
		if (path === '/api/intervals') return Response.json([saved]);
		const patch = JSON.parse(String(init?.body));
		writes.push(patch.endPosition ?? patch.startPosition);
		await first.wait;
		saved = { ...saved, ...patch };
		return Response.json(saved);
	});
	const view = render(Timeline);
	const end = await view.findByRole('slider', { name: /Interval end: .*Return/ });
	return { view, end, first, writes, reorder() {
		current = [{ ...acts[1], position: 0 }, { ...acts[0], position: 1 }, acts[2]];
		return entityStore.load({ fresh: true });
	} };
}

it.each(['close', 'blur', 'Enter', 'switch', 'sign out', 'pause'])('sends five Rights as one preview on %s and waits before leaving', async how => {
	const { view, first, writes } = await timeline();
	const start = view.getByRole('slider', { name: /Interval start: .*Return/ });
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	for (let i = 0; i < 5; i++) await key(start);
	await vi.advanceTimersByTimeAsync(399);
	const before = [...writes];
	if (how === 'close') view.unmount();
	if (how === 'blur') await fireEvent.blur(start);
	if (how === 'Enter') await key(start, 'Enter');
	if (how === 'switch') void drainPendingCommit(true);
	if (how === 'sign out') workspaceClosing.set(true);
	await vi.advanceTimersByTimeAsync(how === 'pause' ? 1 : 0);
	let left = false;
	const leaving = flushPendingWrites().then(() => { left = true; });
	await vi.advanceTimersByTimeAsync(0);
	try {
		expect(before).toEqual([]);
		expect(writes).toEqual([1.5]);
		expect(left).toBe(false);
	} finally { first.release(); await leaving; }
});

it.each(['Escape', 'reorder', 'reverse'])('drops unsent keys on %s', async how => {
	const { view, end, first, writes, reorder } = await timeline();
	first.release();
	await key(end, 'ArrowLeft');
	if (how === 'Escape') await key(end, 'Escape');
	else if (how === 'reverse') { await key(end); await key(end, 'Enter'); }
	else { await reorder(); expect(await view.findByRole('alert')).toHaveTextContent(/acts or scenes changed/i); }
	await flushPendingWrites();
	expect(view.container.querySelector('.resize-handle--right')).toHaveAttribute('aria-valuenow', '2');
	expect(writes).toEqual([]);
});

it('locks a 72% drag in two windows, then sends the visible Right–Left stop', async () => {
	const { end, first, writes } = await timeline();
	const second = render(Timeline);
	await waitFor(() => expect(second.container.querySelector('.resize-handle--right')).not.toBeNull());
	const other = second.container.querySelector('.resize-handle--right')!;
	await drag(end, 516);
	await key(other);
	await key(other, 'ArrowLeft');
	await drag(other, 390);
	const during = other.getAttribute('aria-valuenow');
	first.release();
	await flushPendingWrites();
	expect(during).toBe('1.72');
	expect(writes).toEqual([1.72]);
	expect(other).toHaveAttribute('aria-disabled', 'false');
	await key(other);
	await key(other, 'ArrowLeft');
	expect(other).toHaveAttribute('aria-valuenow', '1.7');
	await key(other, 'Enter');
	await flushPendingWrites();
	expect(writes).toEqual([1.72, 1.7]);
});

it.each(['request', 'body'])('times out a stalled %s at 30 seconds; Check again only reads and unlocks', async phase => {
	const { view, end } = await timeline();
	let reads = 0, writes = 0;
	vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
		if (!init?.method) return ++reads === 1 ? new Response(null, { status: 503 }) : Response.json([range]);
		writes++;
		if (phase === 'request') return new Promise<Response>(() => {});
		return new Response(new ReadableStream({ start(c) { init.signal?.addEventListener('abort', () => c.error(new Error())); } }));
	});
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	await key(end, 'ArrowLeft');
	await key(end, 'Enter');
	await vi.advanceTimersByTimeAsync(29_999);
	expect(reads).toBe(0);
	await vi.advanceTimersByTimeAsync(1);
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(end).toHaveAttribute('aria-disabled', 'true');
	await key(end, 'ArrowLeft');
	await fireEvent.click(view.getByRole('button', { name: 'Check again' }));
	await vi.advanceTimersByTimeAsync(0);
	expect(end).toHaveAttribute('aria-disabled', 'false');
	expect(end).toHaveAttribute('aria-valuenow', '2');
	expect(writes).toBe(1);
});

it('discards a cancelled bar move', async () => {
	const { first, writes, view } = await timeline();
	const bar = (await view.findByRole('button', { name: 'Ellie · Return' })).closest<HTMLElement>('.bar-wrapper')!;
	bar.setPointerCapture = vi.fn();
	await fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: 450 });
	await fireEvent.pointerMove(bar, { pointerId: 1, clientX: 150 });
	await fireEvent.pointerCancel(bar, { pointerId: 1 });
	first.release();
	await flushPendingWrites();
	expect(writes).toEqual([]);
});
