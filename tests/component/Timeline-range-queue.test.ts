import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { entities as entityStore } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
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
	failedWrites.set([]);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function gate() {
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	return { wait, release };
}

async function shrink() {
	const view = render(Timeline);
	const end = await view.findByRole('slider', { name: /Interval end: .*Return/ });
	for (let i = 0; i < 4; i++) await fireEvent.keyDown(end, { key: 'ArrowLeft' });
	expect(end).toHaveAttribute('aria-valuenow', '1.6');
	return view;
}

it.each([false, true])('keeps both ranges after reordering between keyboard saves (also edit start: %s)', async editStart => {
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
		{ storyId, entityId: ellie.id, startActId: b.id, endActId: b.id, startPosition: 1, endPosition: 2 }
	]).returning();
	const first = gate(), committed = gate();
	const edits: unknown[] = [];
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		const url = new URL(path, 'http://localhost');
		const event = { url, locals: { user, db }, params: { id: path.split('/').pop() },
			request: new Request(url, init) } as never;
		if (path === '/api/entities') return listEntities(event);
		if (path === '/api/intervals') return listRanges(event);
		if (path === `/api/entities/${a.id}`) return moveAct(event);
		expect(path).toBe(`/api/intervals/${part.id}`);
		edits.push(JSON.parse(String(init?.body)));
		const response = await resize(event);
		if (edits.length === 1) { committed.release(); await first.wait; }
		return response;
	});
	const view = await shrink();
	await committed.wait;
	await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
	await waitFor(() => expect(view.getAllByRole('slider', { name: /Reorder/ })[0]).toHaveAccessibleName(/Return/));
	await waitFor(() => expect(view.queryByText('Loading…')).toBeNull());
	if (editStart) {
		const start = view.getByRole('slider', { name: /Interval start: .*Return/ });
		await fireEvent.keyDown(start, { key: 'ArrowRight' });
	}
	first.release();
	await flushPendingWrites();
	const rows = await db.select().from(intervals).orderBy(intervals.startPosition);
	expect(rows.map(row => row.id)).toEqual([part.id, setup.id]);
	expect(rows[0].startPosition).toBeCloseTo(editStart ? 0.1 : 0);
	expect(rows[0].endPosition).toBeCloseTo(0.6);
	expect(rows[1]).toMatchObject({ startPosition: 1.1, endPosition: 1.4 });
	expect(edits[1]).toMatchObject({ endActId: b.id });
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
		...(stale ? [{ storyId, name: 'Return', type: 'Act' as const, position: 1 }] : [])
	]).returning();
	if (scenario === 'scenes') await db.insert(entities).values(['Before', 'After'].map((name, position) => ({
		storyId, name, position, parentId: act.id, type: 'Scene' as const
	})));
	const base = { storyId, entityId: ellie.id, startActId: act.id, endActId: act.id };
	const [part, sibling] = await db.insert(intervals).values([
		{ ...base, startPosition: 0, endPosition: half ? 0.5 : 0.4 },
		...(stale ? [] : [{ ...base, startPosition: 0.55, endPosition: 0.9 }])
	]).returning();
	const first = gate(), last = gate(), started = gate();
	const edits: { startPosition?: number; endPosition?: number }[] = [];
	const writes: string[] = [];
	const url = new URL(`/api/intervals/${part.id}`, 'http://localhost');
	const event = (init?: RequestInit) => ({ url, locals: { user, db }, params: { id: part.id },
		request: new Request(url, init) }) as never;
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		if (path === '/api/entities') return listEntities(event());
		if (path === '/api/intervals') return listRanges(event());
		writes.push(init?.method ?? 'GET');
		if (path === `${url.pathname}/split`) return split(event(init));
		expect(path).toBe(url.pathname);
		if (init?.method === 'DELETE') return remove(event(init));
		edits.push(JSON.parse(String(init?.body)));
		if (edits.length === 1) {
			const reply = refuse ? new Response(null, { status: 409 }) : scenario === 'not stored' ? null : await resize(event(init));
			started.release();
			await first.wait;
			if (!reply) throw new TypeError('Offline');
			if (scenario === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
			if (scenario === 'cut off') return new Response((await reply.text()).slice(0, -1));
			return reply;
		}
		await last.wait;
		return resize(event(init));
	});
	const view = render(Timeline);
	const end = await view.findByRole('slider', { name: /Interval end: .*first (40|50)%/ });
	if (stale) await db.insert(intervals).values({ ...base, startActId: other.id, endActId: other.id,
		startPosition: 1, endPosition: 2 });
	return { view, end, edits, writes, first, last, started, part, sibling,
		rows: () => db.select().from(intervals).orderBy(intervals.startPosition),
		external: (startPosition = 0.2) => resize(event({ method: 'PATCH', body: JSON.stringify({ startPosition }) })) };
}

async function drag(edge: Element, clientX: number) {
	await fireEvent.pointerDown(edge, { pointerId: 1, button: 0 });
	await fireEvent.pointerMove(window, { pointerId: 1, clientX });
	await fireEvent.pointerUp(window, { pointerId: 1 });
}

it.each(['mouse', 'keyboard', 'refusal', 'refusal before merge', 'refusal after edit', 'cut off', 'not stored', 'timeout'])(
	'keeps the merged end while saving a later start: %s', async kind => {
	const retry = kind.startsWith('refusal') || kind === 'not stored';
	const goal = kind === 'refusal' ? 0.5 : 0.7;
	const { view, end, edits, first, last, started, rows, external } = await ellieRanges(kind);
	await drag(end, goal * 600);
	await started.wait;
	const start = view.getByRole('slider', { name: /Interval start: .*first 40%/ });
	if (kind === 'keyboard') await fireEvent.keyDown(start, { key: 'ArrowRight' });
	else await drag(start, 60);
	if (kind === 'refusal after edit') expect((await external()).ok).toBe(true);
	first.release();
	try {
		await waitFor(() => expect(edits).toHaveLength(2));
		expect(end).toHaveAttribute('aria-valuenow', retry ? String(goal) : '0.9');
	} finally { last.release(); await flushPendingWrites(); }
	expect(edits.map(e => [e.startPosition, e.endPosition])).toEqual([
		[undefined, goal], [0.1, retry ? goal : undefined]
	]);
	const current = await rows();
	expect(current[0]).toMatchObject({ startPosition: 0.1, endPosition: kind === 'refusal' ? 0.5 : 0.9 });
	expect(end).toHaveAttribute('aria-valuenow', String(current[0].endPosition));
}, 30_000);

it.each(['mouse', 'keyboard'])('counts Right from the saved merged end after %s', async kind => {
	const { end, first, last, started, edits, rows } = await ellieRanges(kind === 'keyboard' ? 'from half' : kind);
	if (kind === 'mouse') await drag(end, 420);
	else await fireEvent.keyDown(end, { key: 'ArrowRight' });
	await started.wait;
	if (kind === 'keyboard') await entityStore.load({ fresh: true });
	await fireEvent.keyDown(end, { key: 'ArrowRight' });
	first.release();
	last.release();
	await flushPendingWrites();
	expect(edits.map(e => e.endPosition)).toEqual([kind === 'mouse' ? 0.7 : 0.6, 1]);
	expect(await rows()).toMatchObject([{ startPosition: 0, endPosition: 1 }]);
}, 30_000);

it('does not clear an earlier end failure when only the start saves', async () => {
	const { view, end, first, last, rows } = await ellieRanges('refusal');
	await drag(end, 300);
	first.release();
	await expect(flushPendingWrites()).rejects.toThrow();
	last.release();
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

it('does not delete after a lost reply when the requested dates are absent', async () => {
	const { view, end, first, started, part, rows, writes } = await ellieRanges('not stored');
	await drag(end, 300);
	await started.wait;
	await confirmDelete(view.container.querySelector(`[data-interval-id="${part.id}"] .bar-activate`)!);
	first.release();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(writes).toEqual(['PATCH']);
	expect((await rows()).map(row => row.endPosition)).toEqual([0.4, 0.9]);
	expect(await view.findByRole('alert')).toHaveTextContent('The range changed. Nothing was deleted.');
}, 30_000);

it.each(['unseen', 'cut off'])('refuses stale deletion after a merge: %s', async kind => {
	const { view, end, first, started, part, rows, writes } = await ellieRanges(kind);
	const bar = view.container.querySelector(`[data-interval-id="${part.id}"] .bar-activate`)!;
	await drag(end, kind === 'unseen' ? 600 : 420);
	await started.wait;
	const extent = { startPosition: 0, endPosition: kind === 'unseen' ? 2 : 0.9 };
	expect(await rows()).toMatchObject([extent]);
	await confirmDelete(bar, kind === 'unseen' ? 'first 40% of Setup' : 'first 40% of Return');
	first.release();
	await flushPendingWrites();
	expect(writes).toEqual(['PATCH']);
	expect(await rows()).toMatchObject([extent]);
	expect(await view.findByRole('alert')).toHaveTextContent('The range changed. Nothing was deleted.');
}, 30_000);

it.each(['same window', 'second window', 'refusal', 'running merge', 'external edit'])(
	'deletes only the range the writer confirmed: %s', async kind => {
	const { view, end, first, last, started, sibling, part, rows, writes, external } = await ellieRanges(kind);
	const target = kind === 'second window' ? render(Timeline) : view;
	const bar = await waitFor(() => {
		const b = target.container.querySelector(`[data-interval-id="${part.id}"] .bar-activate`);
		expect(b).toBeTruthy();
		return b!;
	});
	if (kind === 'running merge') await drag(end, 420);
	else for (let i = 0; i < 3; i++) await fireEvent.keyDown(end, { key: 'ArrowRight' });
	await started.wait;
	await confirmDelete(bar);
	if (kind === 'external edit') expect((await external()).ok).toBe(true);
	first.release();
	last.release();
	await flushPendingWrites();
	const current = await rows();
	if (kind === 'running merge' || kind === 'external edit') {
		expect(current[0]).toMatchObject({ id: part.id, endPosition: kind === 'running merge' ? 0.9 : 0.5 });
		expect(writes).toEqual(['PATCH']);
		expect(await view.findByRole('alert')).toHaveTextContent('The range changed. Nothing was deleted.');
		expect(end).toHaveAttribute('aria-valuenow', String(current[0].endPosition));
		if (kind === 'running merge') {
			await confirmDelete(bar, 'first 90% of Return');
			await flushPendingWrites();
			expect(await rows()).toEqual([]);
			expect(view.queryByText(/Nothing was deleted/)).toBeNull();
		}
	} else {
		expect(current).toMatchObject([{ id: sibling.id, startPosition: 0.55, endPosition: 0.9 }]);
		expect(writes).toEqual(['PATCH', 'DELETE']);
	}
}, 30_000);

it.each([true, false])('splits a merged range only while the point is still inside: %s', async inside => {
	const { view, end, first, started, writes, rows, external } = await ellieRanges('scenes');
	await drag(end, 420);
	await started.wait;
	await fireEvent.click(view.container.querySelector('.hairline-hit')!);
	if (!inside) expect((await external(0.6)).ok).toBe(true);
	first.release();
	await flushPendingWrites();
	expect(writes).toEqual(inside ? ['PATCH', 'POST'] : ['PATCH']);
	expect((await rows()).map(row => [row.startPosition, row.endPosition])).toEqual(
		inside ? [[0, 0.5], [0.5, 0.9]] : [[0.6, 0.9]]
	);
}, 30_000);

const acts = [
	{ id: 'a', type: 'Act', name: 'Setup', position: 0 },
	{ id: 'b', type: 'Act', name: 'Return', position: 1 },
	{ id: 'c', type: 'Character', name: 'Ellie' }
];
const range = { id: 'part', entityId: 'c', startActId: 'b', endActId: 'b', startPosition: 1, endPosition: 2 };

function holdFirst(outcome = 'success') {
	const first = gate(), last = gate();
	let currentActs = [...acts];
	if (outcome === 'split') currentActs.push(...['First', 'Second'].map((name, position) => ({
		id: name, name, type: 'Scene', parentId: 'b', position
	})));
	let removed = false;
	let reads = 0;
	const writes: Array<string | number> = [];
	let saved = { ...range };
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		if (path === '/api/entities') return Response.json(currentActs);
		if (path === '/api/intervals') { reads++; return Response.json(removed ? [] : [saved]); }
		if (init?.method !== 'PATCH') {
			writes.push(init?.body ? JSON.parse(String(init.body)).atPosition : init?.method ?? '');
			return new Response(null, { status: 204 });
		}
		const patch = JSON.parse(String(init.body));
		writes.push(patch.endPosition);
		if (writes.length === 1) {
			await first.wait;
			if (outcome === 'gone') { removed = true; return new Response(null, { status: 404 }); }
			if (outcome === 'refused') return new Response(null, { status: 409 });
			if (outcome === 'cut off') return new Response('{');
		} else await last.wait;
		saved = { ...saved, ...patch };
		return Response.json(saved);
	});
	return { first, last, writes, saved: () => saved, reads: () => reads,
		change(kind: string) {
			removed = kind === 'range';
			currentActs = kind === 'act' ? [acts[0], acts[2]] : [{ ...acts[1], position: 0 }, { ...acts[0], position: 1 }, acts[2]];
			return entityStore.load({ fresh: true });
		} };
}

it.each(['reopened', 'second'])('keeps a newer pointer resize from a %s window and waits for it before leaving', async kind => {
	const { first, last, writes, saved } = holdFirst();
	const old = await shrink();
	if (kind === 'reopened') old.unmount();
	const next = render(Timeline);
	await waitFor(() => expect(next.container.querySelector('.resize-handle--right')).not.toBeNull());
	await fireEvent.pointerDown(next.container.querySelector('.resize-handle--right')!, { pointerId: 7, button: 0 });
	await fireEvent.pointerMove(window, { pointerId: 7, clientX: 390 });
	await fireEvent.pointerUp(window, { pointerId: 7 });
	let left = false;
	const leaving = flushPendingWrites().then(() => { left = true; });
	first.release();
	await waitFor(() => expect(writes).toHaveLength(2));
	expect(left).toBe(false);
	last.release();
	await leaving;
	expect(writes).toEqual([1.9, 1.3]);
	expect(saved().endPosition).toBe(1.3);
});

it.each(['refused', 'cut off'])('still saves the last key after the first response is %s', async outcome => {
	const { first, last, writes } = holdFirst(outcome);
	await shrink();
	first.release();
	last.release();
	await flushPendingWrites();
	expect(writes).toEqual([1.9, 1.6]);
});

it.each(['split', 'delete'])('keeps the last key before split but drops it before delete: %s', async kind => {
	const { first, last, writes } = holdFirst(kind);
	const view = await shrink();
	if (kind === 'split') await fireEvent.click(view.container.querySelector('.hairline-hit')!);
	else {
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		await fireEvent.contextMenu(view.container.querySelector('.bar-activate')!);
		await fireEvent.click(view.getByRole('menuitem', { name: /Delete range/ }));
	}
	first.release();
	last.release();
	await flushPendingWrites();
	expect(writes).toEqual(kind === 'split' ? [1.9, 1.6, 1.5] : [1.9, 'DELETE']);
});

it.each(['act', 'range'])('drops a waiting resize and split for a missing %s and explains the reload', async kind => {
	const held = holdFirst('split');
	const view = await shrink();
	await fireEvent.click(view.container.querySelector('.hairline-hit')!);
	await held.change(kind);
	const before = held.reads();
	held.first.release();
	held.last.release();
	await flushPendingWrites();
	expect(held.writes).toEqual([1.9]);
	expect(held.reads()).toBeGreaterThan(before);
	expect(await view.findByRole('alert')).toHaveTextContent(/range changed/i);
});

it('discards a cancelled bar move', async () => {
	const { first, writes } = holdFirst();
	const view = render(Timeline);
	const bar = (await view.findByRole('button', { name: 'Ellie · Return' })).closest<HTMLElement>('.bar-wrapper')!;
	bar.setPointerCapture = vi.fn();
	await fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: 450 });
	await fireEvent.pointerMove(bar, { pointerId: 1, clientX: 150 });
	await fireEvent.pointerCancel(bar, { pointerId: 1 });
	first.release();
	await flushPendingWrites();
	expect(writes).toEqual([]);
});

it('does not replay a waiting resize after the first request finds the range gone', async () => {
	const { first, last, writes } = holdFirst('gone');
	const view = await shrink();
	first.release();
	last.release();
	await flushPendingWrites().catch(() => {});
	expect(writes).toEqual([1.9]);
	expect(await view.findByRole('alert')).toHaveTextContent(/range changed/i);
});
