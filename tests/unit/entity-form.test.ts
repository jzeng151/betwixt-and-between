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
		const { data, expected } = JSON.parse(String(init.body));
		changes.push(data);
		if (!await answer()) return new Response(null, { status: 422 });
		if (expected?.data && Object.keys(expected.data).some(k =>
			(saved[k] ?? '') !== (expected.data[k] ?? '') && (saved[k] ?? '') !== (data[k] ?? ''))) {
			return Response.json(row(), { status: 409 });
		}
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
	const form = entityForm(entities, id);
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

function holdOtherEdit(text: string) {
	const gate = Promise.withResolvers<boolean>();
	answer.mockReturnValueOnce(gate.promise);
	const request = entities.updateEntity(id, { data: { ...saved, motivation: text } }, 'other', ['motivation']);
	return async () => {
		gate.resolve(false);
		await request.catch(() => {});
	};
}

it('typing the optimistic value is not clean; a refused edit cannot become the Cancel baseline', async () => {
	const release = holdOtherEdit('Pending');
	const form = open();
	form.edit('motivation', 'Pending');
	expect.soft(form.field('motivation').draft?.value).toBe('Pending');
	await release();
	form.edit('motivation', 'Mine');
	await form.save();
	await form.cancel();
	expect(saved.motivation).toBe('Home');
});

it('compares and chooses the confirmed version, not an overlay, even when the comparison changes', async () => {
	const form = open();
	form.edit('motivation', 'Mine');
	saved = { ...saved, motivation: 'Another' };
	await entities.load();
	const release = holdOtherEdit('Pending');
	await form.save();
	const field = form.field('motivation');
	const old = field.conflict!;
	expect.soft(old.saved).toBe('Another');
	saved = { ...saved, motivation: 'Latest' };
	await entities.applyNoteMutation({ saved: { ...entities.confirmed(id)!, data: saved } });
	old.useSaved();
	expect.soft(field.conflict?.saved).toBe('Latest');
	field.conflict?.useSaved();
	await release();
	expect(field.draft).toBeUndefined();
	expect(changes).toHaveLength(1);
	expect(saved.motivation).toBe('Latest');
});

it('Cancel never restores across a different confirmed value hidden by a pending save', async () => {
	const form = open();
	form.edit('motivation', 'Mine');
	await form.save();
	saved = { ...saved, motivation: 'Theirs' };
	await entities.load();
	const release = holdOtherEdit('Mine');
	const restore = vi.spyOn(entities, 'updateEntity');
	let message: string | void = undefined;
	const cancelled = form.cancel().then(value => { message = value; });
	await vi.waitFor(() => expect(message || restore.mock.calls.length).toBeTruthy());
	restore.mockRestore();
	await release();
	await cancelled;
	expect(message).toMatch(/changed elsewhere/);
	expect(saved.motivation).toBe('Theirs');
});

it('form Cancel keeps an outside version observed during a pending save instead of restoring the original', async () => {
	const form = open();
	const gate = Promise.withResolvers<boolean>();
	answer.mockReturnValueOnce(gate.promise);
	form.edit('motivation', 'Mine');
	const done = form.save();
	await vi.waitFor(() => expect(changes).toHaveLength(1));
	saved = { ...saved, motivation: 'Theirs' };
	await entities.applyNoteMutation({ saved: { ...entities.confirmed(id)!, data: saved } });
	gate.resolve(true);
	await done;
	expect(form.field('motivation').conflict?.saved).toBe('Theirs');
	expect.soft(await form.cancel()).toMatch(/changed elsewhere/);
	expect(saved.motivation).toBe('Theirs');
});

it('a reopened form can deliberately discard the failed draft it inherited', async () => {
	const first = open();
	answer.mockResolvedValueOnce(false);
	first.edit('motivation', 'Unsent');
	await first.save();
	const reopened = open();
	expect(reopened.field('motivation').failed).toBe(true);
	await reopened.cancel();
	expect(first.field('motivation').draft).toBeUndefined();
	await flushPendingWrites();
	expect(saved).toEqual(initial);
});

it.each(['headers', 'response body'])('keeps a save with stalled %s retryable after 30 seconds', async stage => {
	vi.useFakeTimers();
	const pending = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	const online = fetch;
	vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
		if (!init?.method) return online(url, init);
		if (stage === 'headers') { started.resolve(); return pending.promise; }
		const response = Response.json(row());
		response.json = () => { started.resolve(); return pending.promise; };
		return Promise.resolve(response);
	});
	const form = open();
	form.edit('motivation', 'Unanswered');
	const done = form.save();
	try {
		await started.promise;
		await vi.advanceTimersByTimeAsync(29999);
		expect(form.field('motivation').failed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(form.field('motivation').failed).toBe(true);
		expect(form.field('motivation').value).toBe('Unanswered');
		await expect(flushPendingWrites()).rejects.toThrow(/Account/);
	} finally {
		pending.reject(new Error('Disconnected'));
		await done;
		vi.useRealTimers();
	}
});

it('queues a form save before an immediate drain of newer text', async () => {
	const editor = open();
	editor.edit('motivation', 'First');
	const first = editor.save();
	expect(get(entities)[0].data.motivation).toBe('First');
	editor.edit('motivation', 'Next');
	await drainPendingCommit(true);
	await first;
	expect(changes.map(d => d.motivation)).toEqual(['First', 'Next']);
	expect(saved.motivation).toBe('Next');
});

it('a rejection without an error still keeps the draft retryable', async () => {
	answer.mockRejectedValueOnce(undefined);
	const editor = open();
	editor.edit('motivation', 'Never reached the server');
	await editor.save();
	expect(editor.field('motivation').failed).toBe(true);
	await expect(flushPendingWrites()).rejects.toThrow(/Account/);
});
