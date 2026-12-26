import { afterEach, expect, it, vi } from 'vitest';
import type { RequestHandler, RequestEvent } from '@sveltejs/kit';
import { drizzle } from 'drizzle-orm/pglite';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { entities, intervals, relationships } from '../../src/lib/server/db/schema.js';
import { POST as createRange } from '../../src/routes/api/intervals/+server.js';
import { PATCH as editRange } from '../../src/routes/api/intervals/[id]/+server.js';
import { POST as createLink } from '../../src/routes/api/relationships/+server.js';
import { PATCH as editLink } from '../../src/routes/api/relationships/[id]/+server.js';

afterEach(() => { vi.restoreAllMocks(); });

const writes = [
	['interval', 'POST', createRange], ['interval', 'PATCH', editRange],
	['relationship', 'POST', createLink], ['relationship', 'PATCH', editLink]
] as const;

type Write = (typeof writes)[number];

async function fixture(kind: Write[0], method: Write[1], handle: Write[2]) {
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const { act0, act1, act2 } = await seedActs(db, storyId);
	const [one, two] = await db.insert(entities).values([
		{ storyId, type: 'Character', name: 'One' }, { storyId, type: 'Character', name: 'Two' }
	]).returning();
	const link = { fromId: one.id, toId: two.id, type: 'rivals' as const };
	let id: string | undefined;
	if (method === 'PATCH') {
		const [original] = kind === 'interval'
			? await db.insert(intervals).values({ storyId, entityId: one.id, startActId: act2, endActId: act2,
				startPosition: 2, endPosition: 3 }).returning()
			: await db.insert(relationships).values({ storyId, ...link }).returning();
		id = original.id;
	}
	const rows = () => kind === 'interval' ? db.select().from(intervals) : db.select().from(relationships);
	const before = await rows();
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	function send(order: 'forward' | 'reversed', failure?: Error) {
		const dates = order === 'reversed' ? { startActId: act1, endActId: act0 } : { startActId: act0, endActId: act1 };
		const body = id ? dates : { ...dates, ...(kind === 'interval' ? { entityId: one.id } : link) };
		// The query hook runs inside PATCH's transaction too, after the ownership and FK reads.
		const store = failure ? drizzle(db.$client, { logger: { logQuery(query, params) {
			if (params.includes('Act') && query.includes('order by')) throw failure;
		} } }) : db;
		const event = { params: { id }, request: { json: async () => body }, locals: { db: store, user } };
		return (handle as RequestHandler)(event as unknown as RequestEvent);
	}
	return { send, log, rows, before };
}

it.each(writes)('%s %s logs an act lookup failure once and stores nothing', async (kind, method, handle) => {
	const { send, log, rows, before } = await fixture(kind, method, handle);
	for (const failure of [
		new Error('Storage unavailable: private connection details'),
		new Error('Failed query: select private data', { cause: { code: '08006' } })
	]) {
		log.mockClear();
		const result = send('forward', failure);
		await expect(result).rejects.toHaveProperty('status', 500);
		await expect(result).rejects.toHaveProperty('body', { message: `Could not save the ${kind}. Please try again.` });
		expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), failure);
		expect(await rows()).toEqual(before);
	}
	// Prove the same request is valid when storage is available.
	const retry = await send('forward');
	expect(retry.ok).toBe(true);
	expect(await rows()).toMatchObject([{ startPosition: 0, endPosition: 2 }]);
});

it.each(writes)('%s %s keeps the 400 message for reversed dates without logging', async (kind, method, handle) => {
	const { send, log, rows, before } = await fixture(kind, method, handle);
	const message = kind === 'interval'
		? 'Derived start_position 1 >= end_position 1; interval would have zero or negative extent'
		: 'Choose a valid start and end for this relationship.';
	await expect(send('reversed')).rejects.toMatchObject({
		status: 400, body: { message }
	});
	expect(log).not.toHaveBeenCalled();
	expect(await rows()).toEqual(before);
});

it('says that a range is gone when another tab deletes it during a resize', async () => {
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const storyId = user.id;
	const { act0, act2 } = await seedActs(db, storyId);
	const [one] = await db.insert(entities).values({ storyId, type: 'Character', name: 'One' }).returning();
	const [range] = await db.insert(intervals).values({ storyId, entityId: one.id, startActId: act2, endActId: act2,
		startPosition: 2, endPosition: 3 }).returning();
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	// The route has already found the range when it opens the transaction.
	const store = Object.assign(Object.create(db), { transaction: async (run: Parameters<typeof db.transaction>[0]) => {
		await db.delete(intervals);
		return db.transaction(run);
	} });
	const event = { params: { id: range.id }, request: { json: async () => ({ startActId: act0 }) }, locals: { db: store, user } };
	await expect((editRange as RequestHandler)(event as unknown as RequestEvent)).rejects.toMatchObject({
		status: 404, body: { message: 'Interval not found.' }
	});
	expect(log).not.toHaveBeenCalled();
	expect(await db.select().from(intervals)).toEqual([]);
});
