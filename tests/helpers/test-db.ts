/**
 * Shared in-process Postgres test DB factory (PGlite).
 *
 * PGlite is Postgres compiled to WASM — same engine, same SQL, same query
 * planner, same transaction semantics as full Postgres. Runs in-process
 * with no Docker, no Testcontainers, no external service. Replaces the
 * sqlite better-sqlite3-in-memory pattern from the pre-T8a era.
 *
 * Migrate once per integration run, then boot a fresh PGlite from the
 * pristine image for every call. Tests can commit transactions and even
 * change the schema without affecting another test.
 *
 * Tests and beforeEach hooks get automatic cleanup. Suite-scoped fixtures
 * and concurrent tests must close their own clients.
 */

import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { drizzle } from 'drizzle-orm/pglite';
import { readFile } from 'node:fs/promises';
import { inject, TestRunner } from 'vitest';
import * as schema from '../../src/lib/server/db/schema.js';
import { migrateTemplate } from './db-template.js';

async function loadTemplate() {
	const path = inject('testDbTemplate');
	// Unit-only runs have no integration setup. Migrate lazily for the one
	// unit file that needs Postgres, not for every unit or component run.
	return path ? new Blob([await readFile(path)]) : migrateTemplate();
}

// Share the initialization promise too, including simultaneous first calls.
let template: Promise<Blob> | undefined;

export async function createTestDb() {
	const test = TestRunner.getCurrentTest();
	template ??= loadTemplate();
	const client = new PGlite({ extensions: { btree_gist }, loadDataDir: await template });
	// Vitest's current test is ambiguous in concurrent suites. Never bind
	// one client's lifetime to another test or to the first test of a suite.
	if (test && !test.concurrent) {
		test.context.onTestFinished(async () => {
			if (!client.closed) await client.close();
		});
	}
	await client.waitReady;
	return drizzle(client, { schema });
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
