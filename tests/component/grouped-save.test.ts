import { Blob } from 'node:buffer';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { GET as list, POST } from '../../src/routes/api/entities/+server.js';
import { GET, PATCH, DELETE } from '../../src/routes/api/entities/[id]/+server.js';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, entityForm, retireEntryDrafts } from '$lib/util/pending-commit.js';
import EntryWindow from './EntryWindow.svelte';

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: NonNullable<App.Locals['user']>;
let id: string;
const original = { motivation: 'Home', affiliation: 'Guild', role: 'Scout' };
const pair = { motivation: 'Return', affiliation: 'Fleet' };
const resend = { data: { affiliation: 'Fleet' }, expected: { data: { affiliation: 'Guild' } } };
function event(body?: unknown): any {
	return { locals: { db, user }, params: { id }, url: new URL('http://localhost/'), request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const send = async (body: unknown) => PATCH(event(body));
const patch = vi.fn(send);
const bodies = () => patch.mock.calls.map(([body]) => body);
async function elsewhere(data: Partial<typeof original>) {
	expect((await send({ data, fields: Object.keys(data) })).ok).toBe(true);
}
function draft(changes: Record<string, string> = pair) {
	const form = entityForm(entities, id);
	for (const [key, text] of Object.entries(changes)) form.edit(key, text);
	return form;
}

beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	user = { ...await seedTestUser(db), emailVerified: true };
	id = (await (await POST(event({ type: 'Character', name: 'Cass', data: original }))).json()).id;
	patch.mockReset();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'PATCH') return patch(JSON.parse(String(init.body)));
		if (init?.method === 'DELETE') return DELETE(event());
		if (url === '/api/entities') return list(event());
		return Response.json([]);
	});
	await entities.load();
});

afterEach(async () => {
	cleanup();
	await flushPendingWrites().catch(() => {});
	await entities.load();
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

it.each(['Done', 'blur', 'Retry', 'close', 'minimise'])('%s stores Affiliation despite an unseen competing Motivation', async trigger => {
	const view = render(EntryWindow, { entityId: id });
	const motivation = view.getByLabelText('Motivation');
	await fireEvent.input(motivation, { target: { value: pair.motivation } });
	await fireEvent.input(view.getByPlaceholderText('Affiliation'), { target: { value: pair.affiliation } });
	if (trigger === 'Retry') {
		patch.mockResolvedValueOnce(new Response(null, { status: 422 }));
		await fireEvent.blur(motivation);
		await view.findByText('Retry');
		patch.mockClear();
	}
	await elsewhere({ motivation: 'Outside' });
	if (trigger === 'close') view.unmount();
	else if (trigger === 'minimise') await view.rerender({ entityId: id, minimized: true });
	else if (trigger === 'blur') await fireEvent.blur(motivation);
	else await fireEvent.click(view.getByText(trigger));
	await flushPendingWrites().catch(() => {});
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside', affiliation: 'Fleet' });
	expect(bodies()).toEqual([expect.objectContaining({ expected: { data: { motivation: 'Home', affiliation: 'Guild' } } }), resend]);
	const row = entityForm(entities, id);
	expect(row.field('motivation').conflict?.saved).toBe('Outside');
	expect(row.value('motivation')).toBe('Return');
	expect(row.field('affiliation').draft).toBeUndefined();
});

it.each(['Done', 'blur', 'close', 'minimise'])('%s while the smaller PATCH is pending does not send it twice', async action => {
	const view = render(EntryWindow, { entityId: id });
	const motivation = view.getByLabelText('Motivation');
	const affiliation = view.getByPlaceholderText('Affiliation');
	await fireEvent.input(motivation, { target: { value: 'Return' } });
	await fireEvent.input(affiliation, { target: { value: 'Fleet' } });
	await elsewhere({ motivation: 'Outside' });
	const release = Promise.withResolvers<void>();
	patch.mockImplementationOnce(send).mockImplementationOnce(async body => {
		const response = await send(body);
		await release.promise;
		return response;
	});
	try {
		await fireEvent.blur(motivation);
		await view.findByText('Use saved text');
		expect(bodies()[1]).toEqual(resend);
		expect(view.queryByText('Retry')).toBeNull();
		if (action === 'close') view.unmount();
		else if (action === 'minimise') await view.rerender({ entityId: id, minimized: true });
		else if (action === 'blur') await fireEvent.blur(affiliation);
		else await fireEvent.click(view.getByText('Done'));
	} finally {
		release.resolve();
		await flushPendingWrites().catch(() => {});
	}
	expect(bodies()).toHaveLength(2);
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside', affiliation: 'Fleet' });
	expect(entityForm(entities, id).value('motivation')).toBe('Return');
});

it.each([
	{ changes: pair, other: { affiliation: 'Palace' }, good: { motivation: 'Return' } },
	{ changes: { ...pair, role: 'Captain' }, other: { motivation: 'Outside' }, good: { affiliation: 'Fleet', role: 'Captain' } },
	{ changes: { ...pair, role: 'Captain' }, other: { role: 'Clerk', motivation: 'Outside' }, good: { affiliation: 'Fleet' } }
])('settles each submitted field separately when another writer saves $other', async ({ changes, other, good }) => {
	const form = draft(changes);
	await elsewhere(other);
	const results = await form.save();
	expect(results?.map(r => r.status)).toEqual(Object.keys(changes).map(k => k in other ? 'rejected' : 'fulfilled'));
	expect(bodies()[1]).toEqual({ data: good, expected: { data: Object.fromEntries(Object.keys(good).map(k => [k, original[k as keyof typeof original]])) } });
	expect((await saved()).data).toEqual({ ...original, ...other, ...good });
	for (const [key, text] of Object.entries(other)) expect(form.field(key).conflict?.saved).toBe(text);
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, ...other });
});

it('shrinks again when the second PATCH hits a new conflict', async () => {
	const form = draft({ ...pair, role: 'Captain' });
	await elsewhere({ motivation: 'Outside' });
	patch.mockImplementationOnce(send).mockImplementationOnce(async body => {
		await elsewhere({ role: 'Clerk' });
		return send(body);
	});
	await form.save();
	expect(bodies().slice(1)).toEqual([
		{ data: { affiliation: 'Fleet', role: 'Captain' }, expected: { data: { affiliation: 'Guild', role: 'Scout' } } }, resend
	]);
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect(form.field('role').conflict?.saved).toBe('Clerk');
	expect((await saved()).data).toEqual({ motivation: 'Outside', role: 'Clerk', affiliation: 'Fleet' });
});

// Hold a real reply after storage. A missing second request must fail, not hang the test.
async function held(number: 1 | 2, during: (form: ReturnType<typeof entityForm>) => void | Promise<void>) {
	const form = draft({ ...pair, role: 'Captain' });
	await elsewhere({ motivation: 'Outside' });
	const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	if (number === 2) patch.mockImplementationOnce(send);
	patch.mockImplementationOnce(async body => {
		const reply = await send(body);
		reached.resolve();
		await release.promise;
		return reply;
	});
	const group = form.save()!;
	try {
		expect(await Promise.race([reached.promise.then(() => true), group.then(() => false)])).toBe(true);
		await during(form);
	} finally {
		release.resolve();
		await group;
	}
	return form;
}

it.each(['motivation', 'affiliation'])('does not submit newer typing in %s with the remaining fields', async key => {
	const form = await held(1, f => f.edit(key, 'Still typing'));
	expect(form.value(key)).toBe('Still typing');
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	const good = key === 'affiliation' ? {} : { affiliation: 'Fleet' };
	expect(bodies()).toHaveLength(2);
	expect(bodies()[1]).toMatchObject({ data: { role: 'Captain' } });
	expect((await saved()).data).toEqual({ ...original, ...good, role: 'Captain', motivation: 'Outside' });
	await form.save();
	expect((await saved()).data.affiliation).toBe(key === 'affiliation' ? 'Still typing' : 'Fleet');
});

it('new typing behind the second reply remains unsent and keeps the original undo boundary', async () => {
	const form = await held(2, f => {
		f.edit('affiliation', 'Still typing');
		f.edit('motivation', 'Still disputed');
	});
	expect(bodies()).toHaveLength(2);
	expect(form.value('affiliation')).toBe('Still typing');
	expect(form.value('motivation')).toBe('Still disputed');
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect((await saved()).data).toEqual({ motivation: 'Outside', affiliation: 'Fleet', role: 'Captain' });
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside' });
});

it('leaves the resend pending, preserves later typing and serialises the next submission', async () => {
	let next: Promise<unknown> | undefined;
	const form = await held(2, async f => {
		expect(f.pending).toHaveLength(2);
		expect(f.field('motivation').conflict?.saved).toBe('Outside');
		f.edit('affiliation', 'Later');
		next = f.save() ?? undefined;
		expect(bodies()).toHaveLength(2);
	});
	await next;
	expect(bodies()).toHaveLength(3);
	expect(bodies()[2]).toMatchObject({ expected: { data: { affiliation: 'Fleet' } } });
	expect((await saved()).data.affiliation).toBe('Later');
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside' });
});

it.each([1, 2] as const)('Cancel with reply %i held restores only our stored changes once', async number => {
	let undo: Promise<unknown> | undefined;
	const form = await held(number, f => { undo = f.cancel(); });
	await undo;
	await form.cancel();
	expect(bodies()).toHaveLength(number === 1 ? 1 : 3);
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside' });
	expect(form.owned).toBe(false);
});

it('does not recreate a deleted row or its drafts on a late resend reply', async () => {
	const form = await held(2, async () => {
		await entities.deleteEntity(id);
		retireEntryDrafts(entities, id);
	});
	expect(entities.confirmed(id)).toBeUndefined();
	expect(await (await list(event())).json()).toEqual([]);
	for (const key of Object.keys(original)) expect(form.field(key).draft).toBeUndefined();
});

it('keeps a competing name independent of the data group', async () => {
	const form = draft({ '': 'Cassidy', ...pair });
	await send({ name: 'Kara' });
	await form.save();
	expect(bodies()).toEqual([{ name: 'Cassidy', expected: { name: 'Cass' } }, expect.objectContaining({ expected: { data: { motivation: 'Home', affiliation: 'Guild' } } })]);
	expect(form.field().conflict?.saved).toBe('Kara');
	expect(await saved()).toMatchObject({ name: 'Kara', data: pair });
	await form.cancel();
	expect(await saved()).toMatchObject({ name: 'Kara', data: original });
});

it('keeps a healthy save grouped and Cancel before submission writes nothing', async () => {
	await draft().cancel();
	expect(bodies()).toEqual([]);
	expect((await saved()).data).toEqual(original);
	await draft().save();
	expect(bodies()).toHaveLength(1);
	expect((await saved()).data).toMatchObject(pair);
});

it('does not claim an equal proposal that another writer already stored', async () => {
	const form = draft({ ...pair, role: 'Captain' });
	await elsewhere({ motivation: 'Outside', role: 'Captain' });
	await form.save();
	expect(form.field('role').draft).toBeUndefined();
	expect((await saved()).data.affiliation).toBe('Fleet');
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside', role: 'Captain' });
});

it('resends both original guards after an uncertain save and preserves its undo claim', async () => {
	const form = draft({ affiliation: 'Guard' });
	patch.mockImplementationOnce(async body => { await send(body); throw new TypeError('Lost reply'); });
	await form.save();
	await entities.load();
	form.edit('affiliation', 'Fleet');
	form.edit('motivation', 'Return');
	await elsewhere({ motivation: 'Outside' });
	await form.save();
	expect(bodies()[2]).toEqual({ data: resend.data, expected: { data: { affiliation: ['Guild', 'Guard'] } } });
	expect((await saved()).data.affiliation).toBe('Fleet');
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside' });
});

it.each([422, 408, 503, 'lost', 'invalid', 'wrong id', 'array', 'no dispute'])('never splits on %s', async failure => {
	const form = draft();
	const row = await saved();
	const data = { ...original, motivation: 'Outside' };
	if (typeof failure === 'number') patch.mockResolvedValueOnce(Response.json({ ...row, data }, { status: failure }));
	else if (failure === 'lost') patch.mockRejectedValueOnce(new TypeError('Offline'));
	else if (failure === 'invalid') patch.mockResolvedValueOnce(new Response('not JSON', { status: 409 }));
	else if (failure === 'array') patch.mockResolvedValueOnce(Response.json({ ...row, data: [] }, { status: 409 }));
	else if (failure === 'wrong id') patch.mockResolvedValueOnce(Response.json({ ...row, data, id: 'different' }, { status: 409 }));
	else patch.mockResolvedValueOnce(Response.json(row, { status: 409 }));
	await form.save();
	expect(bodies()).toHaveLength(1);
	expect((await saved()).data).toEqual(original);
	for (const [key, value] of Object.entries(pair)) expect(form.value(key)).toBe(value);
});

it('a lost resend reply leaves only its field uncertain and undoable', async () => {
	const form = draft();
	await elsewhere({ motivation: 'Outside' });
	patch.mockImplementationOnce(send).mockImplementationOnce(async body => { await send(body); throw new TypeError('Lost reply'); });
	await form.save();
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect(form.field('affiliation').unconfirmed).toBe(true);
	expect(bodies()).toHaveLength(2);
	expect((await saved()).data.affiliation).toBe('Fleet');
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside' });
});
it('a blur queued behind the conflict does not re-submit the disputed field', async () => {
	let next: Promise<unknown> | undefined;
	const form = await held(1, f => {
		f.edit('affiliation', 'Later');
		next = f.save() ?? undefined;
	});
	await next;
	for (const body of bodies().slice(1)) {
		expect(body).not.toHaveProperty('expected.data.motivation');
	}
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect((await saved()).data).toEqual({ motivation: 'Outside', affiliation: 'Later', role: 'Captain' });
});

it('a real 409 arriving after timeout cannot start another request', async () => {
	const form = draft();
	await elsewhere({ motivation: 'Outside' });
	const reply = await send({ data: pair, expected: { data: { motivation: 'Home', affiliation: 'Guild' } } });
	expect(reply.status).toBe(409);
	const late = Promise.withResolvers<Response>();
	patch.mockReturnValueOnce(late.promise);
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		const group = form.save();
		await vi.advanceTimersByTimeAsync(30_001);
		await group;
		expect(form.field('affiliation').unconfirmed).toBe(true);
	} finally {
		vi.useRealTimers();
		late.resolve(reply);
	}
	await entities.load();
	expect(bodies()).toHaveLength(1);
	expect((await saved()).data.affiliation).toBe('Guild');
});

it('does not recreate a cleared field when the returned row already matches the empty proposal', async () => {
	const form = draft({ ...pair, role: '' });
	expect((await send({ data: { motivation: 'Outside' }, expected: { data: { motivation: 'Home', role: 'Scout' } } })).ok).toBe(true);
	await form.save();
	expect(bodies().slice(1)).toEqual([resend]);
	expect(form.field('role').draft).toBeUndefined();
	expect((await saved()).data).toEqual({ motivation: 'Outside', affiliation: 'Fleet' });
	await form.cancel();
	expect((await saved()).data).toEqual({ motivation: 'Outside', affiliation: 'Guild' });
});

it('a second Retry during the resend cannot repeat either submission', async () => {
	const form = await held(2, f => {
		expect(f.save(true, Object.keys(original))).toBeUndefined();
		expect(bodies()).toHaveLength(2);
	});
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect(bodies()).toHaveLength(2);
	expect((await saved()).data).toEqual({ motivation: 'Outside', affiliation: 'Fleet', role: 'Captain' });
});

it('stops when the only remaining field also conflicts', async () => {
	const form = draft();
	await elsewhere({ motivation: 'Outside' });
	patch.mockImplementationOnce(send).mockImplementationOnce(async body => {
		await elsewhere({ affiliation: 'Palace' });
		return send(body);
	});
	await form.save();
	expect(bodies().slice(1)).toEqual([resend]);
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	expect(form.field('affiliation').conflict?.saved).toBe('Palace');
	await form.cancel();
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside', affiliation: 'Palace' });
});

it('a refused resend leaves only its field for Retry', async () => {
	const form = draft();
	await elsewhere({ motivation: 'Outside' });
	patch.mockImplementationOnce(send).mockResolvedValueOnce(new Response(null, { status: 422 }));
	await form.save();
	expect(bodies().slice(1)).toEqual([resend]);
	expect(form.field('affiliation').failed).toBe(true);
	expect(form.field('motivation').conflict?.saved).toBe('Outside');
	await form.save(true);
	expect(bodies()).toHaveLength(3);
	expect(bodies()[2]).toMatchObject({ expected: resend.expected });
	expect((await saved()).data).toEqual({ ...original, motivation: 'Outside', affiliation: 'Fleet' });
});