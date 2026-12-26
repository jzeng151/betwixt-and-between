import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { entities as entityStore } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals } from '$lib/server/db/schema.js';
import { GET as listEntities } from '../../src/routes/api/entities/+server.js';
import { PATCH as moveAct } from '../../src/routes/api/entities/[id]/+server.js';
import { GET as listRanges } from '../../src/routes/api/intervals/+server.js';
import { PATCH as resize } from '../../src/routes/api/intervals/[id]/+server.js';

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

it.each(['split', 'delete'])('waits for the last key before a %s', async kind => {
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
	expect(writes).toEqual([1.9, 1.6, kind === 'split' ? 1.5 : 'DELETE']);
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
