import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { stories, user } from '../../src/lib/server/db/schema.js';
import { createTestDb, seedTestUser, type TestDb } from '../helpers/test-db.js';

// PostgreSQL assigns this ID at initdb. Copies of the same migrated cluster
// keep it, so this catches repeated initialization without a timing threshold.
async function clusterId(db: TestDb) {
	const { rows } = await db.$client.query<{ id: string }>(
		'SELECT system_identifier::text AS id FROM pg_control_system()'
	);
	return rows[0].id;
}

it('shares one migrated template across isolated imports, never live data or schema changes', async () => {
	const [first, other] = await Promise.all([createTestDb(), createTestDb()]);
	await first.$client.exec('DROP TRIGGER user_default_story ON "user"');
	const owner = await seedTestUser(first);
	expect(await first.select().from(stories)).toEqual([]);

	// As in another test file, the factory has no module-local cache yet.
	vi.resetModules();
	const freshModule = await import('../helpers/test-db.js');
	const later = await freshModule.createTestDb();
	const templateId = await clusterId(first);
	for (const db of [other, later]) {
		expect(await clusterId(db)).toBe(templateId);
		expect(await db.select().from(user)).toEqual([]);
		await seedTestUser(db, { id: owner.id });
		expect(await db.select({ id: stories.id }).from(stories)).toEqual([{ id: owner.id }]);
	}
}, 30_000);

it('releases a test-owned database when the test finishes', async ({ onTestFinished }) => {
	// Vitest runs finish hooks in reverse order, after each test's teardown.
	onTestFinished(() => expect(db.$client.closed).toBe(true));
	const db = await createTestDb();
	expect(db.$client.closed).toBe(false);
});

// Each case leaves something behind; the next test must not be able to tell.
describe('a database reused by the next test', () => {
	let previous: TestDb | undefined;
	// The postmaster start time identifies a running instance, not its image.
	const instance = async (db: TestDb) =>
		(await db.$client.query<{ at: string }>('SELECT pg_postmaster_start_time()::text AS at')).rows[0].at;
	let started: string;

	it('starts from committed rows, prepared statements and session settings', async () => {
		const db = previous = await createTestDb();
		started = await instance(db);
		await seedTestUser(db);
		await db.$client.exec("SET search_path TO pg_catalog; SET timezone TO 'Asia/Tokyo'");
		await db.$client.exec('PREPARE leftover AS SELECT 1');
		expect(await db.$client.query('SELECT 1 FROM public.stories')).toMatchObject({ rows: [{}] });
	});

	it('is emptied, not rebooted, and refuses late queries from the finished test', async () => {
		const db = await createTestDb();
		expect(await instance(db)).toBe(started);
		expect(await db.select().from(user)).toEqual([]);
		expect(await db.select().from(stories)).toEqual([]);
		const { rows } = await db.$client.query(
			"SELECT current_setting('search_path') AS path, current_setting('timezone') AS tz, (SELECT count(*)::int FROM pg_prepared_statements) AS prepared"
		);
		expect(rows).toEqual([{ path: 'public', tz: expect.not.stringContaining('Tokyo'), prepared: 0 }]);
		await expect(seedTestUser(previous!)).rejects.toThrow();
		await expect(async () => previous!.transaction(async () => {})).rejects.toThrow(/closed/);
		expect(await db.select().from(user)).toEqual([]);
	});

	// Each case costs a boot, so these cover distinct catalogs, not all DDL.
	it.each([
		'DROP TRIGGER user_default_story ON "user"',
		'ALTER TABLE entities ENABLE ROW LEVEL SECURITY',
		'ALTER TABLE entities ALTER COLUMN name DROP NOT NULL',
		'BEGIN'
	])('is replaced after: %s', async (statement) => {
		const db = await createTestDb();
		started = await instance(db);
		// Every case also checks what the case before it changed.
		const { rows } = await db.execute(sql`SELECT
			(SELECT count(*)::int FROM pg_trigger WHERE tgname = 'user_default_story' AND tgenabled = 'O') AS trigger,
			(SELECT relrowsecurity FROM pg_class WHERE oid = 'entities'::regclass) AS rls,
			(SELECT attnotnull FROM pg_attribute WHERE attrelid = 'entities'::regclass AND attname = 'name') AS required`);
		expect(rows).toEqual([{ trigger: 1, rls: false, required: true }]);
		await db.$client.exec(statement);
	});

	it('comes from a new boot once a transaction was left open', async () => {
		expect(await instance(await createTestDb())).not.toBe(started);
	});
});
