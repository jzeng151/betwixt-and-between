import { beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { POST } from '../../src/routes/api/entities/+server.js';
import { PATCH, GET } from '../../src/routes/api/entities/[id]/+server.js';

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: Awaited<ReturnType<typeof seedTestUser>>;
let id: string;
const initial = { motivation: 'Home', affiliation: 'Guild', role: 'Guide', notes: 'Sketch' };
function event(body?: unknown): any {
	return { locals: { db, user }, params: { id }, request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const update = (body: unknown) => PATCH(event(body));
beforeEach(async () => {
	db = await createTestDb();
	user = await seedTestUser(db);
	id = (await (await POST(event({ type: 'Character', name: 'Start', data: initial }))).json()).id;
});

it('refuses stale name and data as a unit, returns the current row and accepts a lost-reply retry', async () => {
	const change = { name: ' New ', data: { notes: 'Mine' }, expected: { name: 'Start', data: { notes: 'Sketch' } } };
	await update({ data: { ...initial, notes: 'Other' } });
	const conflict = await update(change);
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toEqual(await saved());
	expect(await saved()).toMatchObject({ name: 'Start', data: { notes: 'Other' } });
	change.expected.data.notes = 'Other';
	expect((await update(change)).status).toBe(200);
	expect((await update(change)).status).toBe(200);
	expect(await saved()).toMatchObject({ name: 'New', data: { ...initial, notes: 'Mine' } });
});

it('accepts missing, null and empty text as equivalent and removes only named keys', async () => {
	await update({ data: { body: 'First' }, expected: { data: { body: null } } });
	await update({ data: {}, expected: { data: { body: 'First' } } });
	expect((await saved()).data).toEqual(initial);
	expect((await update({ data: { body: 'Next' }, expected: { data: { body: '' } } })).status).toBe(200);
});

it('rejects malformed or structural comparisons before changing any field', async () => {
	for (const body of [
		...[null, 2, [], {}, { unknown: 0 }, { name: 3 }, { name: 'Start', other: '' }].map(expected => ({ name: 'New', expected })),
		...[null, [], {}, { notes: false }].map(data => ({ data: {}, expected: { data } })),
		{ name: 'New', data: {}, expected: { name: 'Start' } },
		{ data: { notes: 2 }, expected: { data: { notes: 'Sketch' } } },
		{ data: [], expected: { data: { notes: 'Sketch' } } },
		{ name: 'New', position: 1, expected: { name: 'Start' } },
		{ name: 'New', parentId: null, expected: { name: 'Start' } }
	]) await expect(update(body)).rejects.toMatchObject({ status: 400 });
	expect(await saved()).toMatchObject({ name: 'Start', data: initial });
});

it('validates the merged size and style and rolls back a paired rename', async () => {
	await update({ data: { notes: 'x'.repeat(12000) } });
	for (const data of [{ body: 'x'.repeat(6000) }, { style: 'invalid' }]) {
		await expect(update({ name: 'Bad', data, expected: { name: 'Start', data: { [Object.keys(data)[0]]: null } } }))
			.rejects.toMatchObject({ status: 400 });
	}
	expect((await saved()).name).toBe('Start');
});

it('checks both fields at UPDATE, not at the earlier entity read', async () => {
	// PGlite has one connection. Interpose another edit inside that connection
	// so the row changes between the initial SELECT and our actual UPDATE.
	const begin = db.$client.transaction.bind(db.$client);
	let intervened = false;
	const spy = vi.spyOn(db.$client, 'transaction').mockImplementationOnce(fn => begin(async tx => {
		const query = tx.query.bind(tx);
		vi.spyOn(tx, 'query').mockImplementation(async (sql, params, options) => {
			if (!intervened && /^update "entities"/i.test(sql)) {
				intervened = true;
				await query(`update entities set name = 'Other' where id = $1`, [id]);
			}
			return query(sql, params, options);
		});
		return fn(tx);
	}));
	try {
		const reply = await update({ name: 'Mine', data: { notes: 'Revised' }, expected: { name: 'Start', data: { notes: 'Sketch' } } });
		expect(intervened).toBe(true);
		expect(reply.status).toBe(409);
		expect(await reply.json()).toEqual(await saved());
		expect(await saved()).toMatchObject({ name: 'Other', data: initial });
	} finally { spy.mockRestore(); }
});

it('reports only unchanged text on the compared PATCH, including the trimmed title', async () => {
	const patch = { name: ' Start ', data: { notes: 'Mine', role: 'Guide' },
		expected: { name: 'Stale', data: { notes: 'Sketch', role: 'Earlier' } } };
	const first = await update(patch);
	expect(first.status).toBe(200);
	expect((await first.json()).unchanged.sort()).toEqual(['', 'role']);
	expect((await (await update(patch)).json()).unchanged.sort()).toEqual(['', 'notes', 'role']);
	expect(await saved()).not.toHaveProperty('unchanged');
});
