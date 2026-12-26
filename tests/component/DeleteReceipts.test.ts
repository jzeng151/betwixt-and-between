import { Blob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import * as schema from '$lib/server/db/schema.js';
import * as entry from '../../src/routes/api/entities/[id]/+server.js';
import { GET as list } from '../../src/routes/api/entities/+server.js';
import { GET as edges } from '../../src/routes/api/relationships/+server.js';
import { GET as spans } from '../../src/routes/api/intervals/+server.js';
import { entities } from '$lib/stores/entities.js';
import { relationships } from '$lib/stores/relationships.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { failedWrites } from '$lib/stores/pending-writes.js';
import EntityDetail from '$lib/components/EntityDetail.svelte';

let db: TestDb;
let storyId: string, act: string, target: string, scene: string;
const reads = new Set<Promise<Response>>();
async function route(path: string, init: RequestInit = {}) {
	const url = new URL(path, 'http://localhost');
	const method = init.method ?? 'GET';
	const handler = path === '/api/entities' ? list : path === '/api/relationships' ? edges
		: path === '/api/intervals' ? spans : method === 'DELETE' ? entry.DELETE : method === 'PATCH' ? entry.PATCH : entry.GET;
	try {
		return await handler({ url, request: new Request(url, init), params: { id: url.pathname.split('/').at(-1) },
			locals: { db, user: { id: storyId } } } as never);
	} catch (error) {
		if (isHttpError(error)) return Response.json(error.body, { status: error.status });
		throw error;
	}
}

let send = route;
beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	storyId = (await seedTestUser(db)).id;
	({ act0: act, act1: target } = await seedActs(db, storyId));
	const [child] = await db.insert(schema.entities).values({ storyId, type: 'Scene', name: 'River', parentId: act, position: 0 }).returning();
	scene = child.id;
	send = route;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		const task = send(url, init);
		reads.add(task);
		return task.finally(() => reads.delete(task));
	});
	await Promise.all([entities.load(), relationships.load(), intervals.load()]);
}, 30_000);

afterEach(async () => {
	vi.useRealTimers();
	cleanup();
	await Promise.allSettled(reads);
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function edit(id: string) {
	return within(render(EntityDetail, { entityId: id, initialMode: 'edit' }).container);
}
async function openAct() {
	await fireEvent.click(edit(act).getByText('Delete act'));
	return within(screen.getByRole('dialog'));
}

it('keeps a moved scene and its failed draft through a 404 and failed refresh', async () => {
	const editor = edit(scene);
	const prose = editor.getByPlaceholderText(/Tell River/);
	await fireEvent.input(prose, { target: { value: 'Keep the river' } });
	send = (url, init) => route(url, init?.method === 'PATCH' ? { ...init, body: '{' } : init);
	await fireEvent.blur(prose);
	await editor.findByText('Retry');
	const dialog = await openAct();
	await fireEvent.change(dialog.getByRole('combobox'), { target: { value: '' } });
	const other = await route(`/api/entities/${act}?moveScenesTo=${target}`, { method: 'DELETE' });
	expect(other.status).toBe(204);
	let status = 0;
	send = async (url, init) => {
		if (url === '/api/entities') throw new Error('refresh offline');
		const response = await route(url, init);
		if (init?.method === 'DELETE') status = response.status;
		return response;
	};
	await fireEvent.click(dialog.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(status).toBe(404);
	expect(get(entities).some(row => row.id === act)).toBe(false);
	expect(prose).toBeInTheDocument();
	send = route;
	await entities.refreshAfterMutation();
	expect(get(entities).find(row => row.id === scene)?.parentId).toBe(target);
	expect(editor.getByPlaceholderText(/Tell River/)).toBe(prose);
	expect(prose).toHaveValue('Keep the river');
	expect(editor.getByText('Retry')).toBeVisible();
});

async function attach(parent: string, name: string) {
	const [note] = await db.insert(schema.entities).values({ storyId, type: 'Note', name }).returning();
	await db.insert(schema.relationships).values({ storyId, fromId: note.id, toId: parent, type: 'note_of' });
	return note.id;
}

it.each([true, false])('matches actual removed links and intervals when deleting scenes: %s', async deleting => {
	await attach(act, 'Ledger');
	await attach(scene, 'Rain');
	await attach(target, 'Survivor');
	await db.insert(schema.relationships).values({ storyId, fromId: act, toId: scene, type: 'other' });
	for (const entityId of [scene, act]) {
		await db.insert(schema.intervals).values({ storyId, entityId, startActId: target, endActId: target,
			startPosition: 1, endPosition: 2 });
	}
	await Promise.all([entities.load(), relationships.load(), intervals.load()]);
	const dialog = await openAct();
	const select = dialog.getByRole('combobox');
	const counts = () => ['Relationships removed', 'Timeline intervals affected'].map(label =>
		Number(dialog.getByText(new RegExp(label)).textContent?.match(/\d+/)?.[0]));
	expect(counts()).toEqual([2, 1]);
	await fireEvent.change(select, { target: { value: '' } });
	const cascade = counts();
	if (!deleting) await fireEvent.change(select, { target: { value: target } });
	const shown = counts();
	await fireEvent.click(dialog.getByText('Delete'));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	const removed = [4 - (await db.select().from(schema.relationships)).length, 2 - (await db.select().from(schema.intervals)).length];
	expect(removed).toEqual(deleting ? [3, 2] : [2, 1]);
	expect(shown).toEqual(removed);
	expect(cascade).toEqual([3, 2]);
});
