import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedActs, seedTestUser, type TestDb } from '../helpers/test-db.js';
import { entities, intervals } from '../../src/lib/server/db/schema.js';
import { writeInterval } from '../../src/lib/server/intervals.js';
import * as collection from '../../src/routes/api/intervals/+server.js';
import { GET, PATCH, DELETE } from '../../src/routes/api/intervals/[id]/+server.js';
import { POST as split } from '../../src/routes/api/intervals/[id]/split/+server.js';

afterEach(() => { vi.restoreAllMocks(); });

let db: TestDb;
let storyId: string;
let acts: Awaited<ReturnType<typeof seedActs>>;
let entityId: string;
beforeEach(async () => {
	db = await createTestDb();
	storyId = (await seedTestUser(db)).id;
	acts = await seedActs(db, storyId);
	const [row] = await db.insert(entities).values({ storyId, type: 'Character', name: 'A' }).returning();
	entityId = row.id;
});

function event(id: string, body: unknown = {}, query = ''): any {
	return {
		url: new URL(`http://localhost/api/intervals${query}`),
		params: { id }, request: { json: async () => body }, locals: { db, user: { id: storyId } }
	};
}

function span(startActId = acts.act0, endActId = acts.act2) {
	return writeInterval(db, { entityId, startActId, endActId }, storyId);
}

it('returns the original interval on the left and a new interval on the right', async () => {
	const original = await span();
	const response = await split(event(original.id, { at_position: 1 }));
	expect(response.status).toBe(200);
	const { left, right } = await response.json();
	expect(left).toMatchObject({ id: original.id, entityId, startPosition: 0, endPosition: 1, endActId: acts.act0 });
	expect(right).toMatchObject({ entityId, startPosition: 1, endPosition: 3, startActId: acts.act1 });
	expect(right.id).not.toBe(left.id);
	const saved = await db.select().from(intervals).orderBy(intervals.startPosition);
	expect(JSON.parse(JSON.stringify(saved))).toEqual([left, right]);
});

it('returns 404 for a missing interval on split', async () => {
	await expect(split(event(crypto.randomUUID(), { atPosition: 1 }))).rejects.toMatchObject({ status: 404 });
});

it.each([
	['GET', GET], ['PATCH', PATCH], ['DELETE', DELETE], ['split', split]
] as const)('%s rejects a malformed interval ID without returning database details', async (_, handler) => {
	await expect(handler(event('invalid', { atPosition: 1 }))).rejects.toMatchObject({
		status: 400, body: { message: 'Invalid interval ID.' }
	});
});

it.each(['', 'invalid'])('rejects an invalid entity filter "%s"', async id => {
	await expect(collection.GET(event('', {}, `?entity_id=${id}`))).rejects.toMatchObject({ status: 400 });
});

const invalidFields = [
	['entityId', 'invalid'], ['start_act_id', 1], ['endActId', 'bad'],
	['startSceneId', ''], ['end_scene_id', false], ['start_position', '0'],
	['endPosition', 'later'], ['startPosition', null], ['end_position', Infinity]
] as const;

it.each(invalidFields)('POST rejects invalid %s before writing', async (field, value) => {
	const body = { entityId, start_act_id: acts.act0, endActId: acts.act2, [field]: value };
	await expect(collection.POST(event('', body))).rejects.toMatchObject({ status: 400 });
	expect(await db.select().from(intervals)).toEqual([]);
});

it.each(invalidFields)('PATCH rejects invalid %s before writing', async (field, value) => {
	const original = await span();
	await expect(PATCH(event(original.id, { [field]: value }))).rejects.toMatchObject({ status: 400 });
	expect(await db.select().from(intervals)).toEqual([original]);
});

// A sequence increment survives rollback. Only signal once the second write
// can see that the first write has happened inside the same request.
it.each(['split', 'merge'])('rolls back the first write when %s fails on its second write', async operation => {
	const splitting = operation === 'split';
	const original = await span(acts.act0, splitting ? acts.act2 : acts.act0);
	if (!splitting) await span(acts.act2, acts.act2);
	const rows = () => db.select().from(intervals).orderBy(intervals.startPosition);
	const before = await rows();
	await db.$client.exec(`
		CREATE SEQUENCE second_write;
		CREATE FUNCTION stop_second_write() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF (SELECT count(*) FROM intervals) = 1 AND (SELECT end_position FROM intervals) = 1 THEN
				PERFORM nextval('second_write');
				RAISE EXCEPTION 'injected failure';
			END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER stop_write BEFORE ${splitting ? 'INSERT' : 'UPDATE'} ON intervals
		FOR EACH ROW EXECUTE FUNCTION stop_second_write();
	`);
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const request = splitting
		? split(event(original.id, { atPosition: 1 }))
		: PATCH(event(original.id, { endActId: acts.act2 }));
	await expect(request).rejects.toMatchObject({
		status: 500, body: { message: 'Could not save the interval. Please try again.' }
	});
	expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
		cause: expect.objectContaining({ message: 'injected failure' })
	}));
	const { rows: signal } = await db.$client.query('SELECT is_called FROM second_write');
	expect(signal).toEqual([{ is_called: true }]);
	expect(await rows()).toEqual(before);
});

it.each(['POST', 'PATCH'])('%s preserves the validation message for a conflicting scene position', async method => {
	const [scene] = await db.insert(entities).values({
		storyId, type: 'Scene', name: 'Opening', parentId: acts.act0, position: 0
	}).returning();
	const body = { entityId, startActId: acts.act0, startSceneId: scene.id, startPosition: 0.5, endActId: acts.act2 };
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const post = method === 'POST';
	const response = post ? collection.POST(event('', body)) : PATCH(event((await span()).id, body));
	await expect(response).rejects.toMatchObject({ status: 400, body: {
		message: `Provided start_position 0.5 does not match derived 0${post ? ' for FKs' : ''}`
	} });
	expect(log).not.toHaveBeenCalled();
});
