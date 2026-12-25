/**
 * Shared in-process Postgres test DB factory (PGlite).
 *
 * PGlite is Postgres compiled to WASM — same engine, same SQL, same query
 * planner, same transaction semantics as full Postgres. Runs in-process
 * with no Docker, no Testcontainers, no external service. Replaces the
 * sqlite better-sqlite3-in-memory pattern from the pre-T8a era.
 *
 * Migrate once per integration run and restore that image at most once per
 * test file. Sequential tests then reuse the file's Postgres: booting one costs
 * ~150 ms and ~100 MB, emptying it ~15 ms. Tests can still commit, change
 * session settings and even change the schema without affecting another test,
 * because a database whose schema changed or whose test failed is thrown away.
 *
 * Tests and beforeEach hooks get automatic cleanup. Suite-scoped fixtures
 * and concurrent tests get a private database and must close it themselves.
 */

import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { drizzle } from 'drizzle-orm/pglite';
import { readFile } from 'node:fs/promises';
import { inject, TestRunner } from 'vitest';
import * as schema from '../../src/lib/server/db/schema.js';
import { migrateTemplate } from './db-template.js';

// Unit-only runs have no integration setup. Migrate lazily for the one
// unit file that needs Postgres, not for every unit or component run.
let migrated: Promise<Blob> | undefined;

async function boot() {
	const path = inject('testDbTemplate');
	// Don't keep the ~40 MB image in every worker; most files restore it once.
	const loadDataDir = path ? new Blob([await readFile(path)]) : await (migrated ??= migrateTemplate());
	const client = new PGlite({ extensions: { btree_gist }, loadDataDir });
	await client.waitReady;
	return client;
}

// Any DDL adds, removes or rewrites a row in one of these catalogs. TRUNCATE
// rewrites pg_class storage columns, so only its schema columns are compared.
const catalogs = [
	'pg_attribute', 'pg_attrdef', 'pg_constraint', 'pg_trigger', 'pg_proc', 'pg_type', 'pg_index',
	'pg_namespace', 'pg_rewrite', 'pg_extension', 'pg_enum', 'pg_policy', 'pg_event_trigger'
];
const SCHEMA_STATE = `SELECT concat_ws(' ',
	${catalogs.map((c) => `(SELECT count(*) || ':' || coalesce(max(xmin::text::bigint), 0) FROM ${c})`).join(',\n\t')},
	(SELECT md5(string_agg(concat_ws(',', oid, relname, relnamespace, relpersistence, relrowsecurity,
		relforcerowsecurity, reloptions), ';' ORDER BY oid)) FROM pg_class)) AS state`;

async function schemaState(client: PGlite) {
	return (await client.query<{ state: string }>(SCHEMA_STATE)).rows[0].state;
}

// One database per test file: Vitest gives each file its own module instance.
let idle: { client: PGlite; schema: string } | undefined;

async function empty({ client, schema }: { client: PGlite; schema: string }) {
	try {
		// Fails, as it should, if the last test left a transaction open.
		await client.exec('DISCARD ALL');
		if ((await schemaState(client)) !== schema) return false;
		await client.exec(`DO $$ BEGIN EXECUTE (
			SELECT 'TRUNCATE ' || string_agg(format('%I.%I', schemaname, tablename), ', ') || ' RESTART IDENTITY'
			FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
		); END $$`);
		return true;
	} catch {
		return false;
	}
}

async function acquire() {
	const previous = idle;
	idle = undefined;
	if (previous) {
		if (await empty(previous)) return previous;
		if (!previous.client.closed) await previous.client.close();
	}
	const client = await boot();
	return { client, schema: await schemaState(client) };
}

// Work a test forgot to await must fail as it would on a closed database,
// not write into the next test's data.
function lease(client: PGlite) {
	let ended = false;
	const leased = new Proxy(client, {
		get(target, key) {
			if (key === 'closed') return ended || target.closed;
			if (ended) throw new Error('PGlite is closed: its test has finished');
			const value = Reflect.get(target, key, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	return { leased, end: () => { ended = true; } };
}

export async function createTestDb() {
	const test = TestRunner.getCurrentTest();
	// Vitest's current test is ambiguous in concurrent suites. Never bind
	// one client's lifetime to another test or to the first test of a suite.
	if (!test || test.concurrent) return drizzle(await boot(), { schema });
	const database = await acquire();
	const { client } = database;
	const { leased, end } = lease(client);
	test.context.onTestFinished(async () => {
		end();
		if (client.closed) return;
		// A failed or timed-out test may still be running queries. A second
		// database opened by the same test isn't worth keeping either.
		if (idle || test.result?.state === 'fail') await client.close();
		else idle = database;
	});
	return drizzle(leased, { schema });
}

export type TestDb = Awaited<ReturnType<typeof createTestDb>>;

/**
 * Convenience: seed three Acts (positions 0, 1, 2) into a fresh test DB.
 *
 * Pass `userId` to scope the acts to a user (required after T8b S5'). Tests
 * that don't yet thread userId can call the legacy form `seedActs(db)` —
 * acts are inserted with userId NULL and intervals.ts functions called with a
 * matching null-equivalent userId will not see them. New tests should always
 * pass userId.
 */
export async function seedActs(db: TestDb, userId?: string) {
	const { entities } = await import('../../src/lib/server/db/schema.js');
	const [act0] = await db
		.insert(entities)
		.values({ storyId: userId ?? null, type: 'Act', name: 'Act 0', position: 0 })
		.returning();
	const [act1] = await db
		.insert(entities)
		.values({ storyId: userId ?? null, type: 'Act', name: 'Act 1', position: 1 })
		.returning();
	const [act2] = await db
		.insert(entities)
		.values({ storyId: userId ?? null, type: 'Act', name: 'Act 2', position: 2 })
		.returning();
	return { act0: act0.id, act1: act1.id, act2: act2.id };
}

/**
 * Slice 2 D2 PR-C (T6): seed a region directly into the baseline anchor's
 * state_jsonb.regions[]. Use this in tests that bypass the POST /regions
 * API but still need the validation paths (which read from anchor JSON)
 * to see the region. The map_regions table is gone; anchor JSON is the
 * only source of truth.
 */
export async function seedRegionWithAnchorBackfill(
	db: TestDb,
	opts: {
		mapId: string;
		polygon: number[][];
		locationId?: string | null;
		factionId?: string | null;
	}
): Promise<{ id: string }> {
	const { mapAnchors } = await import('../../src/lib/server/db/schema.js');
	const { sql } = await import('drizzle-orm');
	const { eq } = await import('drizzle-orm');
	const regionId = crypto.randomUUID();

	const entry = {
		region_id: regionId,
		faction_id: opts.factionId ?? null,
		polygon: opts.polygon,
		locationId: opts.locationId ?? null
	};
	const entryJson = JSON.stringify(entry);

	// Append the entry to the baseline (or any existing) anchor on this
	// map. If no anchor exists yet, create the baseline anchor at
	// '-Infinity'::float8 with the entry.
	const existing = await db
		.select({ id: mapAnchors.id })
		.from(mapAnchors)
		.where(eq(mapAnchors.worldMapId, opts.mapId))
		.limit(1);
	if (existing.length === 0) {
		await db.insert(mapAnchors).values({
			worldMapId: opts.mapId,
			tPosition: sql`'-Infinity'::float8` as unknown as number,
			stateJsonb: { regions: [entry], artifacts: [], chains: [] }
		});
	} else {
		await db.execute(sql`
			UPDATE map_anchors
			SET state_jsonb = jsonb_set(
				state_jsonb,
				'{regions}',
				COALESCE(state_jsonb->'regions', '[]'::jsonb) || ${entryJson}::jsonb,
				true
			)
			WHERE world_map_id = ${opts.mapId}
		`);
	}

	return { id: regionId };
}

/** Seed a test user row for auth-gated integration tests. Returns user fields for mkEvent. */
export async function seedTestUser(
	db: TestDb,
	overrides?: { id?: string; email?: string; name?: string },
) {
	const { user } = await import('../../src/lib/server/db/schema.js');
	const id = overrides?.id ?? crypto.randomUUID();
	const [row] = await db
		.insert(user)
		.values({
			id,
			name: overrides?.name ?? 'Test User',
			email: overrides?.email ?? `test-${id.slice(0, 8)}@test.com`,
			emailVerified: true,
		})
		.returning();
	return { id: row.id, name: row.name, email: row.email };
}
