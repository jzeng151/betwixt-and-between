/**
 * Server-side helpers for the Location parent/child hierarchy modelled as
 * `part_of` relationships (WorldMap v2 Step 2, 2026-05-14).
 *
 * Hierarchy invariants (enforced at write time; no DB CHECK possible because
 * cycles require graph traversal):
 *   1. Both endpoints must reference entities of type='Location'.
 *   2. A Location may not be `part_of` itself.
 *   3. A Location may have at most one outgoing `part_of` edge (single-parent).
 *      Multi-parent is a deliberate v3 punt — see design doc M12.
 *   4. The resulting graph must remain a DAG (no cycles). Walking up from the
 *      proposed parent must not reach the proposed child.
 *
 * The walk depth is capped at MAX_DEPTH as defence against malformed data
 * (a pre-existing cycle in the DB would otherwise loop forever).
 */
import { error, isHttpError } from '@sveltejs/kit';
import type { Db } from './intervals.js';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { entities, mapAnchors, relationships, worldMaps } from './db/schema.js';
import { isUuid } from './validation.js';

const MAX_DEPTH = 64;

// Opposite parent changes can pass the cycle check against the same old graph.
// Take this lock before reading the hierarchy and hold it through the write.
export async function lockLocationHierarchy(tx: Db, storyId: string): Promise<void> {
	await tx.execute(sql`SELECT id FROM stories WHERE id = ${storyId} FOR NO KEY UPDATE`);
}

type DB = {
	select: (...args: unknown[]) => {
		from: (...args: unknown[]) => {
			where: (...args: unknown[]) => Promise<Array<Record<string, unknown>>>;
		};
	};
};

/**
 * Validate a proposed `part_of` relationship from `fromId` to `toId` owned by
 * `storyId`. Throws SvelteKit error(400) on any invariant violation.
 *
 * `excludingRelId` skips a specific relationship row during the single-parent
 * check — used by PATCH so updating the same row doesn't trip its own existence.
 */
export async function assertPartOfInvariants(
	db: unknown,
	storyId: string,
	fromId: string,
	toId: string,
	excludingRelId: string | null = null
): Promise<void> {
	if (!isUuid(fromId) || !isUuid(toId)) {
		error(400, 'part_of endpoints must be UUIDs');
	}
	if (fromId === toId) {
		error(400, 'part_of cannot reference the same Location on both ends');
	}

	// Only the two endpoint rows are needed for the type check (2026-06 perf
	// audit — this previously loaded the user's ENTIRE entities table per
	// part_of write).
	const typed = (db as DB)
		.select({ id: entities.id, type: entities.type })
		.from(entities)
		.where(and(eq(entities.storyId, storyId), inArray(entities.id, [fromId, toId])));
	const endpoints = (await typed) as Array<{ id: string; type: string }>;
	const byId = new Map(endpoints.map((row) => [row.id, row.type]));

	const fromType = byId.get(fromId);
	const toType = byId.get(toId);
	if (!fromType) error(400, 'part_of fromId does not reference an existing entity');
	if (!toType) error(400, 'part_of toId does not reference an existing entity');
	if (fromType !== 'Location') {
		error(400, `part_of fromId must reference a Location (got type='${fromType}')`);
	}
	if (toType !== 'Location') {
		error(400, `part_of toId must reference a Location (got type='${toType}')`);
	}

	const partOfRows = (await (db as DB)
		.select({
			id: relationships.id,
			fromId: relationships.fromId,
			toId: relationships.toId
		})
		.from(relationships)
		.where(
			and(eq(relationships.storyId, storyId), eq(relationships.type, 'part_of'))
		)) as Array<{ id: string; fromId: string; toId: string }>;

	// Single-parent: the child must not already have another outgoing part_of edge.
	const existingParent = partOfRows.find(
		(r) => r.fromId === fromId && r.id !== excludingRelId
	);
	if (existingParent) {
		error(
			400,
			'Location already has a parent (single-parent in v2); remove existing part_of first'
		);
	}

	// Cycle check: walking up the proposed parent's chain must not reach the child.
	const parentByChild = new Map<string, string>();
	for (const r of partOfRows) {
		if (r.id === excludingRelId) continue;
		parentByChild.set(r.fromId, r.toId);
	}
	// Add the proposed edge to the chain for traversal.
	parentByChild.set(fromId, toId);

	let cursor: string | undefined = toId;
	for (let i = 0; i < MAX_DEPTH; i++) {
		if (cursor === fromId) {
			error(400, 'part_of would create a cycle in the Location hierarchy');
		}
		const next = parentByChild.get(cursor);
		if (!next) return;
		cursor = next;
	}
	error(400, 'part_of chain exceeded max hierarchy depth');
}

// Region links never set a label, bounds or reveal. Don't rewrite a writer's
// details. Timeless unlabelled links have no provenance in the current schema.
const plainParent = and(
	isNull(relationships.label), isNull(relationships.revealedAtPosition),
	isNull(relationships.startActId), isNull(relationships.endActId),
	isNull(relationships.startSceneId), isNull(relationships.endSceneId),
	isNull(relationships.startPosition), isNull(relationships.endPosition)
);

export async function removeImpliedPartOf(
	db: Db,
	storyId: string,
	fromId: string,
	toId: string
): Promise<void> {
	if (fromId === toId) return;
	// Only baseline geometry is authoritative. A sibling variant may still
	// draw the child, or a different map may now be its sole parent.
	const parents = await db.selectDistinct({ id: worldMaps.locationId })
		.from(worldMaps)
		.innerJoin(mapAnchors, eq(mapAnchors.worldMapId, worldMaps.id))
		.where(and(
			eq(worldMaps.storyId, storyId), ne(worldMaps.locationId, fromId),
			sql`${mapAnchors.tPosition} = '-Infinity'::float8`,
			sql`${mapAnchors.stateJsonb}->'regions' @> ${JSON.stringify([{ locationId: fromId }])}::jsonb`
		));
	if (parents.some((parent) => parent.id === toId)) return;
	await db.delete(relationships).where(and(
		eq(relationships.storyId, storyId), eq(relationships.type, 'part_of'),
		eq(relationships.fromId, fromId), eq(relationships.toId, toId), plainParent
	));
	// An earlier deletion may have left several drawings and no parent.
	// Restore only a unique, valid parent, never replace an existing link.
	if (parents.length !== 1 || !parents[0].id) return;
	const parentId = parents[0].id;
	try {
		await assertPartOfInvariants(db, storyId, fromId, parentId);
	} catch (err) {
		// A conflicting parent or a cycle must not block removing a region.
		if (isHttpError(err, 400)) return;
		throw err;
	}
	await db.insert(relationships).values({ storyId, fromId, toId: parentId, type: 'part_of' });
}

/**
 * Upsert the part_of edge from `fromId` → `toId`. Used by the map-region
 * write path: assigning a Location to a region inside a map of Location P
 * implies the assigned Location is part_of P.
 *
 * Single-parent invariant: if `fromId` already has a different parent edge,
 * the existing edge is rewritten to point at `toId` (the polygon assignment
 * is treated as authoritative). Cycle / type guards still run through
 * assertPartOfInvariants. No-op when fromId/toId match or either is missing.
 */
export async function ensurePartOf(
	db: Db,
	storyId: string,
	fromId: string | null | undefined,
	toId: string | null | undefined
): Promise<void> {
	if (!fromId || !toId || fromId === toId) return;

	const [existing] = await db.select({ id: relationships.id, toId: relationships.toId })
		.from(relationships)
		.where(and(
			eq(relationships.storyId, storyId), eq(relationships.fromId, fromId),
			eq(relationships.type, 'part_of')
		));
	if (existing?.toId === toId) return;
	if (existing) {
		await assertPartOfInvariants(db, storyId, fromId, toId, existing.id);
		await db.update(relationships).set({ toId })
			.where(and(eq(relationships.id, existing.id), eq(relationships.storyId, storyId), plainParent));
		return;
	}

	await assertPartOfInvariants(db, storyId, fromId, toId);
	await db.insert(relationships).values({
		storyId,
		fromId,
		toId,
		type: 'part_of',
		label: null,
		startActId: null,
		startSceneId: null,
		endActId: null,
		endSceneId: null,
		startPosition: null,
		endPosition: null,
		revealedAtPosition: null
	});
}
