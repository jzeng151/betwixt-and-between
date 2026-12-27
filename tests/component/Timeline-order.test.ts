import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { pendingEditMode } from '$lib/components/EntityDetail.svelte';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { entities as store } from '$lib/stores/entities.js';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals } from '$lib/server/db/schema.js';
import { GET as list, POST as add } from '../../src/routes/api/entities/+server.js';
import { POST as batch } from '../../src/routes/api/entities/batch/+server.js';
import { DELETE as remove } from '../../src/routes/api/entities/[id]/+server.js';
import { GET as ranges } from '../../src/routes/api/intervals/+server.js';
import { PATCH as resize } from '../../src/routes/api/intervals/[id]/+server.js';

vi.mock('$lib/components/EntityDetail.svelte', () => ({ pendingEditMode: new Set() }));
let drain: (() => Promise<void>) | undefined;
afterEach(async () => {
	await drain?.();
	drain = undefined;
	cleanup();
	pendingEditMode.clear();
	failedWrites.set([]);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const warning = "Couldn't confirm the change. Check the acts and scenes.";
const saving = 'Still saving the last change.';
const open = () => within(render(Timeline).container);
type View = ReturnType<typeof open>;
const button = (view: View, name: string) => view.getByRole('button', { name });
const insert = async (view: View) => {
	await fireEvent.click(button(view, 'Insert act before Return'));
	const field = view.getByPlaceholderText('Act name');
	await fireEvent.input(field, { target: { value: 'Middle' } });
	await fireEvent.keyDown(field, { key: 'Enter' });
};

async function story() {
	vi.stubGlobal('Blob', Blob);
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(600);
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const [, act, ellie] = await db.insert(entities).values([
		{ storyId, name: 'Setup', type: 'Act', position: 0 },
		{ storyId, name: 'Return', type: 'Act', position: 1 },
		{ storyId, name: 'Ellie', type: 'Character' }
	]).returning();
	await db.insert(intervals).values({ storyId, entityId: ellie.id, startActId: act.id,
		endActId: act.id, startPosition: 1, endPosition: 2 });
	const writes: string[] = [], edits: unknown[] = [];
	const first = Promise.withResolvers<void>(), stored = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const network = { lose: false, offline: false, skip: false, hold: false, lists: 0 };
	const reads = new Set<Promise<Response>>();
	const single = vi.spyOn(store, 'createEntity'), multiple = vi.spyOn(store, 'createEntities');
	drain = async () => {
		first.resolve();
		next.resolve();
		await flushPendingWrites().catch(() => {});
		await Promise.allSettled([...single.mock.results, ...multiple.mock.results].map(result => result.value));
		await vi.waitFor(() => {
			expect(document.querySelector('.act-add-btn[aria-disabled="true"]')).toBeNull();
			expect(reads.size).toBe(0);
		});
	};
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		const url = new URL(path, 'http://localhost');
		const event = { url, locals: { user, db }, params: { id: url.pathname.split('/').pop() },
			request: new Request(url, init) } as never;
		if (!init?.method || init.method === 'GET') {
			if (network.offline) throw new TypeError('Offline');
			if (path === '/api/relationships') return Response.json([]);
			const read = Promise.resolve(path === '/api/entities' ? list(event) : ranges(event));
			reads.add(read);
			return read.finally(() => {
				if (path === '/api/entities') network.lists++;
				reads.delete(read);
			});
		}
		if (init.method === 'PATCH') { edits.push(JSON.parse(String(init.body))); return resize(event); }
		const index = writes.push(path);
		if (index === 1 && network.hold) await first.promise;
		if (index > 1) await next.promise;
		if (network.skip) return new Response(null, { status: 502 });
		const reply = await (init.method === 'DELETE' ? remove : path.endsWith('/batch') ? batch : add)(event);
		if (index === 1) { stored.resolve(); await first.promise; if (network.hold) await next.promise; }
		if (network.lose) throw new TypeError('Dropped answer');
		return reply;
	});
	const view = open();
	await view.findByRole('slider', { name: /Interval end: Ellie/ });
	const rows = () => db.select().from(entities).orderBy(entities.position);
	return { db, act, rows, network, view, writes, edits, first, stored, next };
}

it('keeps Insert, Add and a second window’s scene draft on one ruler', async () => {
	const { db, act, rows, view, writes, edits, first, stored, next } = await story();
	const other = open();
	await other.findByRole('slider', { name: /Interval end: Ellie/ });
	await fireEvent.click(other.getAllByText('Break into scenes')[0]);
	const names = other.getByPlaceholderText('One scene name per line');
	await fireEvent.input(names, { target: { value: 'Clue\nReveal' } });
	await insert(view);
	await stored.promise;
	await fireEvent.click(button(view, 'Add act'));
	await fireEvent.click(button(other, 'Save scenes'));
	const status = [view, other].map(v => !!v.queryByText(saving));
	const disabled = button(other, 'Add act').getAttribute('aria-disabled');
	first.resolve();
	try { await view.findByText('Middle'); } finally { next.resolve(); }
	await flushPendingWrites();
	expect(writes).toEqual(['/api/entities']);
	expect(status).toEqual([true, true]);
	expect(disabled).toBe('true');
	await waitFor(() => expect(view.queryByText(saving)).toBeNull());
	expect(button(view, 'Middle')).toHaveFocus();
	await fireEvent.click(button(view, 'Add act'));
	await waitFor(() => expect(pendingEditMode.size).toBe(1));
	expect(names).toHaveValue('Clue\nReveal');
	await fireEvent.click(button(other, 'Save scenes'));
	await view.findByText('Reveal');
	await waitFor(() => expect(view.queryByText(saving)).toBeNull());
	const saved = await rows();
	const acts = saved.filter(row => row.type === 'Act');
	expect(acts.map(row => row.name)).toEqual(['Setup', 'Middle', 'Return', 'Act 4']);
	expect(acts.map(row => row.position)).toEqual([0, 1, 2, 3]);
	expect(saved.filter(row => row.type === 'Scene').map(row => [row.parentId, row.name])).toEqual([
		[acts[0].id, 'Clue'], [acts[0].id, 'Reveal']
	]);
	expect(writes).toEqual(['/api/entities', '/api/entities', '/api/entities/batch']);
	expect(pendingEditMode.has(acts[3].id)).toBe(true);
	for (const v of [view, other]) {
		const grips = v.getAllByRole('slider', { name: /Reorder/ });
		expect(grips.map(g => g.closest<HTMLElement>('.act-col-header')?.dataset.entityId)).toEqual(acts.map(a => a.id));
		expect(v.getByRole('slider', { name: /Interval end: Ellie.*Return/ })).toHaveAttribute('aria-valuenow', '3');
	}
	const end = other.getByRole('slider', { name: /Interval end: Ellie/ });
	await fireEvent.keyDown(end, { key: 'ArrowLeft' });
	await fireEvent.blur(end);
	await flushPendingWrites();
	expect(edits).toMatchObject([{ endActId: act.id, endPosition: 2.9 }]);
	expect(await db.select().from(intervals)).toMatchObject([{ startPosition: 2, endPosition: 2.9 }]);
}, 30_000);

it('a refreshed Act 3 deleted before its Add reply never returns or opens for editing', async () => {
	const { view, rows, first, stored, next } = await story();
	next.resolve();
	await fireEvent.click(button(view, 'Add act'));
	await stored.promise;
	await store.load({ fresh: true });
	const created = (await rows()).find(row => row.name === 'Act 3')!;
	try {
		await view.findByText('Act 3');
		await store.deleteEntity(created.id);
		await waitFor(() => expect(view.queryByText('Act 3')).toBeNull());
	} finally { first.resolve(); }
	await flushPendingWrites();
	await waitFor(() => expect(view.queryByText(saving)).toBeNull());
	expect(view.queryByText('Act 3')).toBeNull();
	expect(pendingEditMode.size).toBe(0);
}, 30_000);

it('keeps Delete off across reopen, then ignores the Add reply after 30 seconds', async () => {
	const { view, first, stored, writes, next } = await story();
	next.resolve();
	const creation = vi.spyOn(store, 'createEntity');
	const clock = vi.spyOn(globalThis, 'setTimeout');
	await fireEvent.click(button(view, 'Add act'));
	await stored.promise;
	const deadlines = clock.mock.calls.filter(([, ms]) => ms === 30_000);
	clock.mockRestore();
	const other = open();
	try {
		const del = await other.findByRole('button', { name: 'Delete Act 3' });
		expect(del).toHaveAttribute('aria-disabled', 'true');
		await fireEvent.click(del);
		expect(other.queryByText('Delete')).toBeNull();
		for (const [fn] of deadlines) if (typeof fn === 'function') fn();
		await view.findByText(warning);
		expect(del).toHaveAttribute('aria-disabled', 'true');
		// Another panel can still delete the act while Timeline is locked.
		await store.deleteEntity(del.closest<HTMLElement>('.act-col-header')!.dataset.entityId!);
		await waitFor(() => expect(view.queryByText('Act 3')).toBeNull());
	} finally { first.resolve(); }
	await flushPendingWrites().catch(() => {});
	await creation.mock.results[0].value;
	await waitFor(() => expect(button(other, 'Add act')).not.toHaveAttribute('aria-disabled', 'true'));
	expect(view.queryByText('Act 3')).toBeNull();
	expect(pendingEditMode.size).toBe(0);
	expect(writes).toHaveLength(2);
}, 30_000);

it.each(['insert', 'batch', 'add', 'insert error', 'failed final read'])('does not repeat a creation held before the handler past 30 seconds: %s', async kind => {
	const { view, first, next, stored, writes, network, rows } = await story();
	network.hold = true;
	if (kind !== 'insert') next.resolve();
	const clock = vi.spyOn(globalThis, 'setTimeout');
	if (kind === 'batch') {
		await fireEvent.click(view.getAllByText('Break into scenes')[0]);
		await fireEvent.input(view.getByPlaceholderText('One scene name per line'), { target: { value: 'Clue\nReveal' } });
		await fireEvent.click(button(view, 'Save scenes'));
	} else if (kind === 'add') await fireEvent.click(button(view, 'Add act'));
	else await insert(view);
	expect(writes).toHaveLength(1);
	const deadlines = clock.mock.calls.filter(([, ms]) => ms === 30_000);
	clock.mockRestore();
	const before = network.lists;
	for (const [fn] of deadlines) if (typeof fn === 'function') fn();
	await view.findByText(warning, { exact: false });
	await vi.waitFor(() => expect(network.lists).toBeGreaterThan(before));
	if (kind === 'batch') await fireEvent.click(view.getByText(/^(Working…|Save scenes|Check scenes)$/));
	else if (kind === 'add') await fireEvent.click(button(view, 'Add act'));
	else await fireEvent.keyDown(view.getByPlaceholderText('Act name'), { key: 'Enter' });
	await vi.waitFor(() => expect(writes.length > 1 || !!view.queryByText('Check again')).toBe(true));
	expect(writes).toHaveLength(1);
	if (kind === 'add') cleanup();
	const current = kind === 'add' ? open() : view;
	const retry = await current.findByRole('button', { name: 'Check again' });
	const previous = network.lists;
	await fireEvent.click(retry);
	await vi.waitFor(() => expect(network.lists).toBeGreaterThan(previous));
	await current.findByRole('button', { name: 'Check again' });
	expect(button(current, 'Add act')).toHaveAttribute('aria-disabled', 'true');
	expect(current.getByRole('slider', { name: /Interval end: Ellie/ })).toHaveAttribute('aria-disabled', 'true');
	network.skip = kind === 'insert error';
	network.offline = kind === 'failed final read';
	const finalRead = vi.spyOn(store, 'refreshAfterMutation');
	first.resolve();
	if (network.offline) {
		await vi.waitFor(() => expect(finalRead).toHaveBeenCalled());
		await expect(finalRead.mock.results[0].value).rejects.toThrow('Offline');
		expect(button(current, 'Add act')).toHaveAttribute('aria-disabled', 'true');
		network.offline = false;
		await fireEvent.click(await current.findByRole('button', { name: 'Check again' }));
	}
	if (kind === 'insert') {
		await stored.promise;
		await fireEvent.click(button(current, 'Check again'));
		await current.findByText('Middle');
		await waitFor(() => expect(current.queryByPlaceholderText('Act name')).toBeNull());
		expect(button(current, 'Add act')).toHaveAttribute('aria-disabled', 'true');
		next.resolve();
	}
	const unlocked = () => waitFor(() => expect(button(current, 'Add act')).not.toHaveAttribute('aria-disabled', 'true'));
	await unlocked();
	if (network.skip) {
		const field = current.getByPlaceholderText('Act name');
		expect(field).toBeEnabled();
		expect(field).toHaveValue('Middle');
		network.skip = false;
		await fireEvent.keyDown(field, { key: 'Enter' });
		await unlocked();
	}
	expect(writes).toHaveLength(kind === 'insert error' ? 2 : 1);
	const saved = (await rows()).filter(row => row.type === (kind === 'batch' ? 'Scene' : 'Act'));
	const expected = kind === 'batch' ? ['Clue', 'Reveal'] : kind === 'add' ? ['Setup', 'Return', 'Act 3'] : ['Setup', 'Middle', 'Return'];
	expect(saved.map(row => row.name)).toEqual(expected);
	for (const name of expected) expect(current.getByText(name)).toBeInTheDocument();
	expect(current.queryByPlaceholderText('Act name')).toBeNull();
	expect(current.queryByText('Check again')).toBeNull();
}, 30_000);

it.each(['batch', 'delete'])('reports an unclear %s without calling it a move', async kind => {
	const { view, network, first, writes, rows } = await story();
	network.lose = true;
	first.resolve();
	if (kind === 'delete') {
		await fireEvent.click(button(view, 'Delete Setup'));
		await fireEvent.click(button(view, 'Delete'));
	} else {
		await fireEvent.click(view.getAllByText('Break into scenes')[0]);
		await fireEvent.input(view.getByPlaceholderText('One scene name per line'), { target: { value: 'Clue' } });
		await fireEvent.click(button(view, 'Save scenes'));
	}
	await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent(warning));
	const names = (await rows()).map(row => row.name);
	if (kind === 'delete') expect(names).not.toContain('Setup');
	else expect(names).toContain('Clue');
	expect(writes).toHaveLength(1);
}, 30_000);

it.each(['stored', 'offline', 'missing'])('checks the exact insert before closing its draft: %s', async kind => {
	const { view, network, first, stored, writes } = await story();
	network.skip = kind === 'missing';
	network.lose = true;
	await insert(view);
	if (!network.skip) await stored.promise;
	network.offline = kind === 'offline';
	first.resolve();
	if (network.offline) {
		const retry = await view.findByText('Check again');
		expect(button(view, 'Add act')).toHaveAttribute('aria-disabled', 'true');
		await fireEvent.click(button(view, 'Add act'));
		await fireEvent.keyDown(view.getByPlaceholderText('Act name'), { key: 'Enter' });
		expect(writes).toHaveLength(1);
		network.offline = false;
		await fireEvent.click(retry);
	}
	await view.findByText(warning);
	if (network.skip) expect(view.getByPlaceholderText('Act name')).toHaveValue('Middle');
	else {
		await view.findByText('Middle');
		await waitFor(() => expect(view.queryByPlaceholderText('Act name')).toBeNull());
		if (kind === 'stored') expect(button(view, 'Middle')).toHaveFocus();
	}
	expect(writes).toHaveLength(1);
}, 30_000);
