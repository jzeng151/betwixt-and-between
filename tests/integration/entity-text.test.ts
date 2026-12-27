import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, drainPendingCommit, entityField, entityForm } from '$lib/util/pending-commit.js';
import { closeWorkspaces, startWorkspaceSession } from '$lib/workspace-session.js';
import { POST } from '../../src/routes/api/entities/+server.js';
import { PATCH, GET } from '../../src/routes/api/entities/[id]/+server.js';
import { PATCH as renameNote } from '../../src/routes/api/notes/entries/[id]/+server.js';

vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));
vi.mock('$lib/features/whiteboard/store.js', () => ({ flushBoards: async () => {} }));
vi.mock('$lib/os/preferences-sync.js', () => ({ flushPendingPreferences: async () => {} }));

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: Awaited<ReturnType<typeof seedTestUser>>;
let id: string;
const initial = { motivation: 'Home', affiliation: 'Guild', role: 'Guide', notes: 'Sketch' };
function event(body?: unknown): any {
	return { locals: { db, user }, params: { id }, request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const update = (body: unknown) => PATCH(event(body));
const beforePatch = vi.fn<() => Promise<void>>();
const beforeRead = vi.fn<() => Promise<void>>();
async function open(type = 'Character') {
	id = (await (await POST(event({ type, name: 'Start', data: initial }))).json()).id;
	await entities.load();
}
function hold() {
	const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
	beforePatch.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
	return { started: started.promise, release: gate.resolve };
}
beforeEach(async () => {
	db = await createTestDb();
	user = await seedTestUser(db);
	beforePatch.mockReset();
	beforeRead.mockReset();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'PATCH') {
			expect(url).toBe(`/api/entities/${id}`);
			await beforePatch();
			return update(JSON.parse(String(init.body)));
		}
		await beforeRead();
		return Response.json([await saved()]);
	});
	await open();
});
afterEach(() => {
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

it('holds back Use saved text until the outstanding Wiki rename and Notes agree', async () => {
	await open('Note');
	const field = entityField(entities, id);
	const gate = hold();
	field.edit('First');
	field.save();
	await gate.started;
	const outside = await renameNote(event({ name: 'Outside', expectedName: 'Start' }));
	await entities.applyNoteMutation({ saved: await outside.json() });
	field.edit('Next');
	field.save();
	await Promise.resolve();
	expect.soft(field.conflict).toBeUndefined();
	field.conflict?.useSaved();
	gate.release();
	await expect.soft(flushPendingWrites()).rejects.toThrow();
	expect.soft((await saved()).name).toBe('Outside');
	expect(field.value).toBe('Next');
	expect(field.conflict?.saved).toBe('Outside');
	field.conflict!.useSaved();
	await flushPendingWrites();
	expect((await saved()).name).toBe('Outside');
});

it('a local comparison reaches Account and stops sign-out before revocation', async () => {
	const field = entityField(entities, id);
	field.edit('Draft');
	await update({ name: 'Other' });
	await entities.load();
	field.save();
	await expect(drainPendingCommit(true)).rejects.toThrow(/changed elsewhere/);
	expect.soft(get(failedWrites)).toHaveLength(1);
	const request = (_: string, ...args: any[]) => args.at(-1)({});
	vi.stubGlobal('navigator', { locks: { request, query: async () => ({ held: [] }) } });
	vi.stubGlobal('localStorage', { setItem() {}, removeItem() {} });
	vi.stubGlobal('window', { location: { replace() {} }, removeEventListener() {} });
	const stop = startWorkspaceSession();
	const revoke = vi.fn(async () => {});
	try {
		await expect.soft(closeWorkspaces(revoke)).rejects.toThrow(/Account/);
		expect(revoke).not.toHaveBeenCalled();
	} finally { stop(); }
	field.conflict!.useSaved();
	await flushPendingWrites();
});

it.each(Object.keys(initial))('Use saved text releases %s from the form undo list', async key => {
	const form = entityForm(entities, id);
	form.edit(key, 'Earlier');
	await form.save();
	const gate = hold();
	form.edit(key, 'Mine');
	const done = form.save();
	await gate.started;
	await update({ data: { ...initial, [key]: 'Theirs' } });
	await entities.applyNoteMutation({ saved: await saved() });
	gate.release();
	await done;
	expect(form.field(key).conflict?.saved).toBe('Theirs');
	form.field(key).conflict!.useSaved();
	await flushPendingWrites();
	await form.cancel();
	expect((await saved()).data[key]).toBe('Theirs');
	expect(beforePatch).toHaveBeenCalledTimes(2);
});

it('Cancel restores the text replaced by this window’s first successful save, not its opening snapshot', async () => {
	const first = entityForm(entities, id);
	const gate = hold();
	first.edit('motivation', 'Newly saved');
	const saving = first.save();
	await gate.started;
	const second = entityForm(entities, id);
	second.field('motivation');
	gate.release();
	await saving;
	second.edit('motivation', 'Second edit');
	await second.save();
	expect((await saved()).data.motivation).toBe('Second edit');
	second.edit('motivation', 'Third edit');
	await second.save();
	await second.cancel();
	expect((await saved()).data.motivation).toBe('Newly saved');
});

it('Cancel can discard a pending edit inherited on reopen that subsequently fails', async () => {
	const first = entityForm(entities, id);
	const gate = hold();
	first.edit('motivation', 'First');
	const saving = first.save();
	await gate.started;
	const reopened = entityForm(entities, id);
	const field = reopened.field('motivation');
	await update({ data: { ...initial, motivation: 'Other' } });
	gate.release();
	await saving;
	expect(field.conflict?.saved).toBe('Other');
	await reopened.cancel();
	expect(field.draft).toBeUndefined();
	await flushPendingWrites();
	expect((await saved()).data.motivation).toBe('Other');
});

it('a form opened before a refusal can discard it without discarding later typing', async () => {
	const first = entityForm(entities, id);
	const gate = hold();
	first.edit('motivation', 'x'.repeat(20000));
	const saving = first.save();
	await gate.started;
	const reopened = entityForm(entities, id);
	const field = reopened.field('motivation');
	gate.release();
	await saving;
	expect(field.failed).toBe(true);
	await reopened.cancel();
	expect(field.draft).toBeUndefined();
	await flushPendingWrites();
	first.edit('motivation', 'Later');
	await reopened.cancel();
	expect(field.value).toBe('Later');
	expect((await saved()).data.motivation).toBe('Home');
});

it('Cancel keeps typing started while the refresh is still pending', async () => {
	const form = entityForm(entities, id);
	form.edit('role', 'Scout');
	await form.save();
	form.edit('motivation', 'Before Cancel');
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	beforeRead.mockImplementationOnce(() => { started.resolve(); return release.promise; });
	const cancelling = form.cancel();
	await started.promise;
	form.edit('motivation', 'After Cancel');
	release.resolve();
	await cancelling;
	expect((await saved()).data).toEqual(initial);
	expect(form.field('motivation').value).toBe('After Cancel');
	await form.save();
	expect((await saved()).data.motivation).toBe('After Cancel');
});

it('Cancel leaves an edit submitted while earlier saves were still running', async () => {
	const form = entityForm(entities, id);
	const gate = hold();
	form.edit('motivation', 'One');
	const first = form.save();
	await gate.started;
	form.edit('affiliation', 'Two');
	const second = form.save();
	const cancelling = form.cancel();
	form.edit('affiliation', 'Keep me');
	const third = form.save();
	gate.release();
	await Promise.all([first, second, third, cancelling]);
	await flushPendingWrites();
	expect((await saved()).data).toEqual({ ...initial, affiliation: 'Keep me' });
	expect(form.field('affiliation').value).toBe('Keep me');
});

it('Cancel cannot roll back a later save made during its refresh', async () => {
	const form = entityForm(entities, id);
	form.edit('role', 'Scout');
	await form.save();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	beforeRead.mockImplementationOnce(() => { started.resolve(); return release.promise; });
	const cancelling = form.cancel();
	await started.promise;
	form.edit('role', 'After Cancel');
	await form.save();
	release.resolve();
	await cancelling;
	expect((await saved()).data.role).toBe('After Cancel');
});

it('Cancel drops a conflict before a failed refresh and remembers why the saved text stayed', async () => {
	const form = entityForm(entities, id);
	form.edit('role', 'Scout');
	await form.save();
	form.edit('motivation', 'Mine');
	await update({ data: { ...initial, role: 'Scout', motivation: 'Theirs' } });
	await entities.load();
	await form.save();
	beforeRead.mockRejectedValueOnce(new Error('Offline'));
	expect(form.field('motivation').conflict?.saved).toBe('Theirs');
	const cancel = form.cancel();
	expect(form.field('motivation').draft).toBeUndefined();
	await expect(cancel).rejects.toThrow();
	expect(form.field('motivation').value).toBe('Theirs');
	expect(await form.cancel()).toMatch(/changed elsewhere/);
	expect((await saved()).data).toEqual({ ...initial, motivation: 'Theirs' });
	await flushPendingWrites();
});

it('does not undo a change made after Cancel checked the row', async () => {
	const form = entityForm(entities, id);
	form.edit('role', 'Scout');
	await form.save();
	const gate = hold();
	const done = form.cancel();
	await gate.started;
	await update({ data: { ...initial, role: 'Other' } });
	gate.release();
	await expect(done).rejects.toThrow(/changed elsewhere/);
	expect((await saved()).data.role).toBe('Other');
	expect(await form.cancel()).toMatch(/changed elsewhere/);
	await flushPendingWrites();
});

it.each(['name', 'motivation', 'affiliation', 'role', 'notes'])('detects an unseen edit to %s from a second tab', async key => {
	const field = entityField(entities, id, key === 'name' ? undefined : key);
	field.edit('Mine');
	await update(key === 'name' ? { name: 'Theirs' } : { data: { ...initial, [key]: 'Theirs' } });
	await expect(drainPendingCommit(true)).rejects.toThrow(/changed elsewhere/);
	expect(field.conflict?.saved).toBe('Theirs');
	expect(field.value).toBe('Mine');
	expect(entities.confirmed(id)).toMatchObject(await saved());
});

it('keeps edits to different character fields from two tabs', async () => {
	const field = entityField(entities, id, 'motivation');
	field.edit('Away');
	await update({ data: { ...initial, affiliation: 'Rebels' } });
	await drainPendingCommit(true);
	expect((await saved()).data).toEqual({ ...initial, affiliation: 'Rebels', motivation: 'Away' });
});

it('a list showing our pending text does not turn the next rename into a conflict', async () => {
	const field = entityField(entities, id);
	const reply = Promise.withResolvers<void>();
	const committed = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
		if (!init?.method) return Response.json([await saved()]);
		const response = await update(JSON.parse(String(init.body)));
		committed.resolve();
		await reply.promise;
		return response;
	});
	field.edit('First');
	field.save();
	await committed.promise;
	await entities.applyNoteMutation({ saved: await saved() });
	field.edit('Next');
	field.save();
	reply.resolve();
	await flushPendingWrites();
	expect(field.conflict).toBeUndefined();
	expect((await saved()).name).toBe('Next');
});

it('a rival rename equal to an earlier own value still conflicts', async () => {
	const field = entityField(entities, id);
	const gate = hold();
	field.edit('First');
	field.save();
	await gate.started;
	field.edit('Next');
	field.save();
	beforePatch.mockImplementationOnce(async () => { await update({ name: 'Start' }); });
	gate.release();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(field.conflict?.saved).toBe('Start');
	expect((await saved()).name).toBe('Start');
});

it('shows the new comparison if the saved title changes again before Save my draft', async () => {
	const field = entityField(entities, id);
	field.edit('Mine');
	await update({ name: 'Second' });
	await expect(drainPendingCommit(true)).rejects.toThrow();
	expect(field.conflict?.saved).toBe('Second');
	await update({ name: 'Third' });
	field.conflict!.keepDraft();
	await expect(flushPendingWrites()).rejects.toThrow();
	expect(field.conflict?.saved).toBe('Third');
	expect(field.conflict?.changed).toBe(true);
	expect(field.value).toBe('Mine');
	expect((await saved()).name).toBe('Third');
});
