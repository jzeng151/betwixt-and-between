import { expect, it, vi } from 'vitest';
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
