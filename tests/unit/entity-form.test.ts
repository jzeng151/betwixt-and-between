import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, drainPendingCommit, entityForm } from '$lib/util/pending-commit.js';

const id = 'cass';
const initial = { motivation: 'Home', affiliation: 'Guild' };
let saved: Record<string, unknown>;
const changes: Record<string, unknown>[] = [];
const answer = vi.fn<() => Promise<boolean>>();
const row = () => ({ id, type: 'Character', name: 'Cass', data: saved });

beforeEach(async () => {
	saved = initial;
	changes.length = 0;
	answer.mockReset().mockResolvedValue(true);
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') return Response.json(url === '/api/entities' ? [row()] : row());
		const { data } = JSON.parse(String(init.body));
		changes.push(data);
		if (!await answer()) return new Response(null, { status: 422 });
		saved = data;
		return Response.json(row());
	});
	await entities.load();
});

afterEach(() => {
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function open() {
	const form = entityForm(entities, id, get(entities)[0].data);
	for (const key of ['motivation', 'affiliation', 'role']) form.field(key);
	return form;
}

it('offers Retry for Motivation through minimize and reopen', async () => {
	answer.mockResolvedValueOnce(false);
	const editor = open();
	editor.edit('motivation', 'Homeward');
	editor.save();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(open().field('motivation').draft?.value).toBe('Homeward');
	const reopened = open();
	expect(reopened.field('motivation').failed).toBe(true);
	reopened.save(true);
	await flushPendingWrites();
	expect(saved.motivation).toBe('Homeward');
	expect(editor.field('motivation').draft).toBeUndefined();
});

it('editing a third field in the first window cannot replay a refused Motivation over the second window', async () => {
	const first = open(), second = open();
	answer.mockResolvedValueOnce(false);
	first.edit('motivation', 'A');
	first.save();
	await expect(flushPendingWrites()).rejects.toThrow();
	second.edit('motivation', 'B');
	second.save();
	await flushPendingWrites();
	first.edit('role', 'Scout');
	first.save();
	await drainPendingCommit(true);
	expect(changes.map(data => data.motivation)).toEqual(['A', 'B', 'B']);
	expect(saved.role).toBe('Scout');
});

it('the next form submission includes pending Motivation even if its first save is refused', async () => {
	const editor = open();
	const first = Promise.withResolvers<boolean>();
	answer.mockReturnValueOnce(first.promise);
	editor.edit('motivation', 'Run');
	editor.save();
	await vi.waitFor(() => expect(changes).toHaveLength(1));
	editor.edit('affiliation', 'Rebels');
	editor.save();
	first.resolve(false);
	await flushPendingWrites().catch(() => {});
	expect(changes[1]).toEqual({ motivation: 'Run', affiliation: 'Rebels' });
	expect(get(failedWrites)).toEqual([]);
	expect(editor.field('motivation').draft).toBeUndefined();
});

it.each(['window', 'tab'])('Cancel keeps newer Motivation from another %s but restores our Affiliation', async source => {
	const first = open();
	first.edit('motivation', 'Leave');
	first.edit('affiliation', 'Rebels');
	first.save();
	await flushPendingWrites();
	if (source === 'tab') saved = { ...saved, motivation: 'Stay', role: 'Scout' };
	else {
		const second = open();
		second.edit('motivation', 'Stay');
		second.edit('role', 'Scout');
		second.save();
		await flushPendingWrites();
	}
	const message = await first.cancel();
	expect(saved).toEqual({ motivation: 'Stay', affiliation: 'Guild', role: 'Scout' });
	expect(message).toMatch(/changed elsewhere/i);
});

it('Cancel waits for the form submission and retries a refused restore without reapplying the edit', async () => {
	const editor = open();
	const gate = Promise.withResolvers<boolean>();
	answer.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(false);
	editor.edit('role', 'Scout');
	editor.save();
	const cancel = editor.cancel();
	gate.resolve(true);
	await expect(cancel).rejects.toThrow();
	expect(saved.role).toBe('Scout');
	await editor.cancel();
	await flushPendingWrites();
	expect(saved).toEqual(initial);
	expect(changes.map(d => d.role)).toEqual(['Scout', undefined, undefined]);
});

it('Cancel from another window cannot drop a rejected draft, but its author can discard it', async () => {
	const first = open(), second = open();
	answer.mockResolvedValueOnce(false);
	first.edit('motivation', 'Hide');
	first.save();
	await expect(flushPendingWrites()).rejects.toThrow();
	await second.cancel();
	expect(first.field('motivation').failed).toBe(true);
	await first.cancel();
	await flushPendingWrites();
	expect(first.field('motivation').draft).toBeUndefined();
	expect(changes).toHaveLength(1);
});

it('Cancel after a link drain also undoes this editor’s saved text', async () => {
	const first = open();
	first.edit('motivation', 'Away');
	await drainPendingCommit(true);
	expect(saved.motivation).toBe('Away');
	await first.cancel();
	expect(saved.motivation).toBe('Home');
});
