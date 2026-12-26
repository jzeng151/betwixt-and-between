/**
 * intervals — write chokepoint (Phase 1A PR 1)
 *
 * Single source of truth for ALL writes to the `intervals` table. Raw INSERT
 * or UPDATE outside this file is forbidden — see
 * docs/adr/0003-premise-4-position-math.md → "Dual-write invariant strategy".
 *
 * **Multi-tenant scoping (T8b S5', 2026-05-08):** every public function takes
 * a `storyId` and scopes every SELECT/UPDATE/DELETE/INSERT by it. Cross-story
 * reads return empty; cross-story updates affect zero rows. Callers must pass
 * `await getStoryId(event)` from the route handler.
 *
 * Four primary surfaces:
 *
 *   1. writeInterval(db, input, storyId)
 *      Chokepoint for INSERT. Validates polymorphic FK types, validates
 *      positions match FK derivation, stamps storyId on the new row.
 *
 *   2. updateInterval(db, id, patch, storyId)
 *      Chokepoint for UPDATE. Same validation surface as writeInterval plus
 *      same-entity overlap → union merge with absorbed-row reporting.
 *
 *   3. splitInterval(db, id, atPosition, storyId)
 *      Split a multi-act interval at an internal position. Resolves FKs from
 *      the split position via the timeline-helpers pure math.
 *
 *   4. moveSceneToAct(db, sceneId, newActId, newPosition, storyId)
 *      Reparent a Scene and rewrite the act FKs on every interval anchored
 *      to it; cascade the position bump on target-act siblings; recompute
 *      both the old and new parent acts.
 */

import { error } from '@sveltejs/kit';
import { alias } from 'drizzle-orm/pg-core';
import { sql, eq, and, isNull, ne, isNotNull, or, inArray, lt } from 'drizzle-orm';
import { entities, intervals } from '../db/schema.js';
import {
	POSITION_EPSILON,
	type Db,
	type WriteIntervalInput,
	type UpdateIntervalResult
} from './types.js';
import { validateFKTypes } from './polymorphic-fk.js';
import { assertNoOverlap } from './invariants.js';
import {
	computeIntervalPositions,
	chunked,
	BULK_UPDATE_CHUNK,
	recomputeIntervalsForAct,
	sceneIndexOf
} from './recompute.js';

// =============================================================================
// writeInterval — THE chokepoint
// =============================================================================

/**
 * Insert a new interval. Single point of entry for all interval creation.
 *
 *   - Validates FK types (start_act_id → Act, scene_id → Scene, etc.)
 *   - Derives positions from FKs unless caller supplied them
 *   - If caller supplied positions AND FKs, validates they match (within epsilon)
 *   - Performs the INSERT
 *
 * **Atomicity:** callers should wrap in `db.transaction(async (tx) => { await
 * writeInterval(tx, ...) })` when they need the validate / compute / insert
 * sequence to be atomic. The polymorphic Db type accepts both top-level db
 * and a tx context, so passing `tx` is enough — this function does NOT open
 * its own transaction. When called outside a tx the validation reads and
 * the insert are not atomic; a concurrent write between assertNoOverlap and
 * the insert could slip an overlap through. By design only the route
 * handlers that already open a tx (or tests that want explicit rollback)
 * compose this inside one. Locked 2026-04-29 in /plan-eng-review
 * (Issue 11A/17A).
 *
 * Throws on any validation failure (rolls back the surrounding tx if one).
 */
export async function writeInterval(
	db: Db,
	input: WriteIntervalInput,
	storyId: string
): Promise<typeof intervals.$inferSelect> {
	await validateFKTypes(db, input, storyId);

	// Normalize: ensure startSceneId points to the lower-index scene.
	// Client may send scenes in visual order rather than story-time (createdAt) order.
	const normalized = { ...input };
	if (
		normalized.startActId === normalized.endActId &&
		normalized.startSceneId &&
		normalized.endSceneId &&
		normalized.startSceneId !== normalized.endSceneId
	) {
		const startInfo = await sceneIndexOf(db, normalized.startSceneId, storyId);
		const endInfo = await sceneIndexOf(db, normalized.endSceneId, storyId);
		if (startInfo.sceneIndex > endInfo.sceneIndex) {
			normalized.startSceneId = input.endSceneId;
			normalized.endSceneId = input.startSceneId;
		}
	}

	const derived = await computeIntervalPositions(db, normalized, storyId);

	if (input.startPosition !== undefined) {
		if (Math.abs(input.startPosition - derived.startPosition) > POSITION_EPSILON) {
			throw new Error(
				`Provided start_position ${input.startPosition} does not match derived ${derived.startPosition} for FKs`
			);
		}
	}
	if (input.endPosition !== undefined) {
		if (Math.abs(input.endPosition - derived.endPosition) > POSITION_EPSILON) {
			throw new Error(
				`Provided end_position ${input.endPosition} does not match derived ${derived.endPosition} for FKs`
			);
		}
	}

	/* Same-entity overlap rejection (docs/adr/0003-premise-4-position-math.md →
	   "Half-open convention" — adjacent intervals must be non-overlapping by
	   construction). Must run after position derivation, before the insert. */
	await assertNoOverlap(db, normalized.entityId, derived.startPosition, derived.endPosition, undefined, storyId);

	const [created] = await db
		.insert(intervals)
		.values({
			storyId: storyId,
			entityId: normalized.entityId,
			startActId: normalized.startActId,
			startSceneId: normalized.startSceneId ?? null,
			endActId: normalized.endActId,
			endSceneId: normalized.endSceneId ?? null,
			startPosition: derived.startPosition,
			endPosition: derived.endPosition
		})
		.returning();
	return created;
}

/**
 * Patch an existing interval. Caller can change any combination of FKs;
 * positions always recompute from the resulting FK state.
 */
export async function updateInterval(
	db: Db,
	id: string,
	patch: Partial<WriteIntervalInput>,
	storyId: string
): Promise<UpdateIntervalResult> {
	const [existing] = await db.select().from(intervals).where(and(eq(intervals.id, id), eq(intervals.storyId, storyId)));
	if (!existing) throw new Error(`Interval not found: ${id}`);

	const mergedStartActId = patch.startActId ?? existing.startActId;
	const mergedStartSceneId =
		patch.startSceneId !== undefined ? patch.startSceneId : existing.startSceneId;
	const mergedEndActId = patch.endActId ?? existing.endActId;
	const mergedEndSceneId =
		patch.endSceneId !== undefined ? patch.endSceneId : existing.endSceneId;

	// Position overrides: explicit patch wins. If scene FK stays null and the
	// start act didn't change, preserve the existing frozen fraction. Otherwise
	// let computeIntervalPositions fall back to act-range defaults.
	const startPosOverride =
		patch.startPosition !== undefined
			? patch.startPosition
			: mergedStartSceneId === null && mergedStartActId === existing.startActId
				? existing.startPosition
				: undefined;
	const endPosOverride =
		patch.endPosition !== undefined
			? patch.endPosition
			: mergedEndSceneId === null && mergedEndActId === existing.endActId
				? existing.endPosition
				: undefined;

	const merged: WriteIntervalInput = {
		entityId: patch.entityId ?? existing.entityId,
		startActId: mergedStartActId,
		startSceneId: mergedStartSceneId,
		endActId: mergedEndActId,
		endSceneId: mergedEndSceneId,
		startPosition: startPosOverride,
		endPosition: endPosOverride
	};

	await validateFKTypes(db, merged, storyId);
	const derived = await computeIntervalPositions(db, merged, storyId);

	if (patch.startPosition !== undefined) {
		if (Math.abs(patch.startPosition - derived.startPosition) > POSITION_EPSILON) {
			throw new Error(
				`Provided start_position ${patch.startPosition} does not match derived ${derived.startPosition}`
			);
		}
	}
	if (patch.endPosition !== undefined) {
		if (Math.abs(patch.endPosition - derived.endPosition) > POSITION_EPSILON) {
			throw new Error(
				`Provided end_position ${patch.endPosition} does not match derived ${derived.endPosition}`
			);
		}
	}

	// Same-entity overlap → merge into the union range (UX request: dragging
	// the right edge of one bar past the left edge of another for the same
	// character/event should join them rather than throwing). Adjacent
	// intervals (touching at a boundary) do NOT trigger merge; the half-open
	// `[a1, a2) ∩ [b1, b2) ≠ ∅` rule keeps boundary touch as no-overlap.
	const sameEntity = await db
		.select()
		.from(intervals)
		.where(and(eq(intervals.entityId, merged.entityId), eq(intervals.storyId, storyId)));
	const overlappers = sameEntity.filter(
		(row) =>
			row.id !== existing.id &&
			derived.startPosition < row.endPosition &&
			row.startPosition < derived.endPosition
	);

	let unionStart = derived.startPosition;
	let unionEnd = derived.endPosition;
	let unionStartActId = merged.startActId;
	let unionStartSceneId = merged.startSceneId ?? null;
	let unionEndActId = merged.endActId;
	let unionEndSceneId = merged.endSceneId ?? null;
	const absorbed: string[] = [];

	if (overlappers.length > 0) {
		// Compute the union range and pick FKs from whichever interval owns
		// each end (the leftmost start, the rightmost end). This preserves
		// scene anchoring on whichever side wasn't moved.
		let leftmost = {
			pos: derived.startPosition,
			actId: merged.startActId,
			sceneId: merged.startSceneId ?? null
		};
		let rightmost = {
			pos: derived.endPosition,
			actId: merged.endActId,
			sceneId: merged.endSceneId ?? null
		};
		for (const row of overlappers) {
			if (row.startPosition < leftmost.pos) {
				leftmost = {
					pos: row.startPosition,
					actId: row.startActId,
					sceneId: row.startSceneId ?? null
				};
			}
			if (row.endPosition > rightmost.pos) {
				rightmost = {
					pos: row.endPosition,
					actId: row.endActId,
					sceneId: row.endSceneId ?? null
				};
			}
		}
		unionStart = leftmost.pos;
		unionStartActId = leftmost.actId;
		unionStartSceneId = leftmost.sceneId;
		unionEnd = rightmost.pos;
		unionEndActId = rightmost.actId;
		unionEndSceneId = rightmost.sceneId;

		// Delete the absorbed siblings before the update so the unique-
		// row-per-entity-position invariant holds. storyId in WHERE is defense-
		// in-depth — overlappers were already filtered by storyId above.
		for (const row of overlappers) {
			await db.delete(intervals).where(and(eq(intervals.id, row.id), eq(intervals.storyId, storyId)));
			absorbed.push(row.id);
		}
	}

	const [updated] = await db
		.update(intervals)
		.set({
			entityId: merged.entityId,
			startActId: unionStartActId,
			startSceneId: unionStartSceneId,
			endActId: unionEndActId,
			endSceneId: unionEndSceneId,
			startPosition: unionStart,
			endPosition: unionEnd,
		})
		.where(and(eq(intervals.id, existing.id), eq(intervals.storyId, storyId)))
		.returning();
	return { updated, absorbed };
}

// =============================================================================
// splitInterval — D7 / Issue 5b A
// =============================================================================

/**
 * Split a multi-act interval at an internal position.
 *
 * Behavior (locked 2026-04-29 in /plan-eng-review):
 *   - Reads existing interval; rejects if `atPosition` is outside its range
 *     (or exactly at start/end — would produce a zero-extent half).
 *   - Resolves FKs at `atPosition` via positionToEndFKs (for the left half's
 *     new end) and positionToStartFKs (for the right half's new start).
 *   - Updates original to [start, atPosition); inserts new row [atPosition, end)
 *     with the same entityId.
 *
 * Atomicity: callers should wrap in `db.transaction(async (tx) => { await
 * splitInterval(tx, ...) })` so a crash between the UPDATE (left half) and
 * INSERT (right half) rolls back both. Drizzle's Postgres drivers support
 * async tx callbacks natively (the previous sqlite-era raw BEGIN/COMMIT
 * workaround is gone). When called outside a tx the two writes are not
 * atomic — by design only the split endpoint and tests-that-want-rollback
 * compose this inside a tx.
 */
export async function splitInterval(
	db: Db,
	intervalId: string,
	atPosition: number,
	storyId: string
): Promise<{ left: typeof intervals.$inferSelect; right: typeof intervals.$inferSelect }> {
	const [existing] = await db.select().from(intervals).where(and(eq(intervals.id, intervalId), eq(intervals.storyId, storyId)));
	if (!existing) throw new Error(`Interval not found: ${intervalId}`);

	if (atPosition <= existing.startPosition + POSITION_EPSILON) {
		throw new Error(
			`splitInterval: atPosition ${atPosition} <= startPosition ${existing.startPosition}; would produce zero-extent left half`
		);
	}
	if (atPosition >= existing.endPosition - POSITION_EPSILON) {
		throw new Error(
			`splitInterval: atPosition ${atPosition} >= endPosition ${existing.endPosition}; would produce zero-extent right half`
		);
	}

	const actRows = await db
		.select({ id: entities.id })
		.from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Act'), isNull(entities.parentId)))
		.orderBy(entities.position, entities.createdAt);
	const sceneRows = await db
		.select({ id: entities.id, parentId: entities.parentId })
		.from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Scene')))
		.orderBy(entities.position, entities.createdAt);
	const scenesByActId = new Map<string, { id: string }[]>();
	for (const s of sceneRows) {
		if (!s.parentId) continue;
		const list = scenesByActId.get(s.parentId) ?? [];
		list.push({ id: s.id });
		scenesByActId.set(s.parentId, list);
	}

	// Lazy-imported pure helpers — no $lib/server boundary issue since these
	// are pure math.
	const { positionToStartFKs, positionToEndFKs } = await import(
		'$lib/features/timeline/timeline-helpers.js'
	);
	const leftEndFKs = positionToEndFKs(atPosition, actRows, scenesByActId);
	const rightStartFKs = positionToStartFKs(atPosition, actRows, scenesByActId);
	if (!leftEndFKs || !rightStartFKs) {
		throw new Error(`splitInterval: could not resolve FKs for position ${atPosition}`);
	}

	// Update original (left half). updated_at is maintained by the
	// bump_updated_at BEFORE UPDATE trigger; do not set explicitly.
	const [left] = await db
		.update(intervals)
		.set({
			endActId: leftEndFKs.endActId,
			endSceneId: leftEndFKs.endSceneId,
			endPosition: leftEndFKs.endPosition
		})
		.where(and(eq(intervals.id, intervalId), eq(intervals.storyId, storyId)))
		.returning();

	const [right] = await db
		.insert(intervals)
		.values({
			storyId: storyId,
			entityId: existing.entityId,
			startActId: rightStartFKs.startActId,
			startSceneId: rightStartFKs.startSceneId,
			endActId: existing.endActId,
			endSceneId: existing.endSceneId,
			startPosition: rightStartFKs.startPosition,
			endPosition: existing.endPosition
		})
		.returning();

	return { left, right };
}

// =============================================================================
// moveSceneToAct — T3 (full SceneEditor) cross-act move
// =============================================================================

/**
 * Clients send a list index, not a stored position. Number the other siblings
 * in timeline order, leaving a slot for the incoming row. A null index appends
 * (or simply closes gaps after a departure). Only rewrite changed siblings.
 */
export async function reserveTimelineSlot(
	db: Db, storyId: string, parentId: string | null, index: number | null, movingId?: string
) {
	const siblings = await db.select({ id: entities.id, position: entities.position }).from(entities)
		.where(and(
			eq(entities.storyId, storyId),
			eq(entities.type, parentId === null ? 'Act' : 'Scene'),
			parentId === null ? isNull(entities.parentId) : eq(entities.parentId, parentId),
			movingId ? ne(entities.id, movingId) : undefined
		)).orderBy(entities.position, entities.createdAt, entities.id);
	const count = siblings.length;
	const position = Math.max(0, Math.min(index ?? count, count));
	const changes = siblings.flatMap((row, i) => {
		const next = i < position ? i : i + 1;
		return row.position === next ? [] : [sql`(${row.id}::uuid, ${next}::integer)`];
	});
	for (const values of chunked(changes, BULK_UPDATE_CHUNK)) {
		await db.execute(sql`
			UPDATE ${entities} SET position = sibling.pos
			FROM (VALUES ${sql.join(values, sql`, `)}) AS sibling(id, pos)
			WHERE ${entities.id} = sibling.id AND ${entities.storyId} = ${storyId}
		`);
	}
	return { position, count, renumbered: changes.length > 0 };
}

function sameDates(a: typeof intervals.$inferSelect, b: typeof intervals.$inferSelect) {
	return Math.abs(a.startPosition - b.startPosition) <= POSITION_EPSILON &&
		Math.abs(a.endPosition - b.endPosition) <= POSITION_EPSILON;
}

/** On insertion only, a frozen span can keep the exact parts of the old
 * scenes it covered, provided those scenes are still contiguous. */
async function keepFrozenCoverage(
	db: Db, storyId: string, span: typeof intervals.$inferSelect, oldScenes: { id: string }[] | undefined
) {
	if (span.startSceneId || span.endSceneId || span.startActId !== span.endActId || !oldScenes?.length) return false;
	const act = Math.floor(span.startPosition);
	const start = (span.startPosition - act) * oldScenes.length;
	const end = (span.endPosition - act) * oldScenes.length;
	const first = Math.floor(start);
	const last = Math.ceil(end) - 1;
	const scenes = await orderedScenes(db, storyId, span.startActId);
	const offset = scenes.findIndex(s => s.id === oldScenes[first]?.id);
	if (offset < 0 || last >= oldScenes.length) return false;
	for (let i = first; i <= last; i++) {
		if (scenes[offset + i - first]?.id !== oldScenes[i].id) return false;
	}
	const projected = {
		...span,
		startPosition: act + (offset + (start - first)) / scenes.length,
		endPosition: act + (offset + (end - first)) / scenes.length
	};
	const others = await db.select().from(intervals).where(and(
		eq(intervals.storyId, storyId), eq(intervals.entityId, span.entityId), ne(intervals.id, span.id)
	));
	if (projected.endPosition <= projected.startPosition || others.some(row => sameDates(row, projected))) return false;
	await db.update(intervals).set({ startPosition: projected.startPosition, endPosition: projected.endPosition })
		.where(and(eq(intervals.id, span.id), eq(intervals.storyId, storyId)));
	return true;
}

/** Merge only identical dates and anchors. Never hide a distinct span: if
 * insertion can preserve its original scene coverage, do so; otherwise refuse. */
export async function prepareSceneEdit(
	db: Db, storyId: string, actIds: string[],
	edit: { kind: 'move' | 'insert' } | { kind: 'delete'; sceneId: string } | { kind: 'reparent'; sourceId: string } = { kind: 'move' }
) {
	const original = new Map<string, { id: string }[]>();
	for (const actId of actIds) {
		const scenes = await orderedScenes(db, storyId, actId);
		if (edit.kind === 'insert') original.set(actId, scenes);
		await anchorSceneEdges(db, storyId, actId, scenes, edit.kind === 'reparent' && edit.sourceId === actId);
		if (edit.kind === 'delete') await shrinkSceneSpans(db, storyId, actId, scenes, edit.sceneId);
	}
	const other = alias(intervals, 'other');
	const collisions = () => db.select({ range: intervals, sibling: other }).from(intervals)
		.innerJoin(other, and(
			eq(other.storyId, storyId), eq(other.entityId, intervals.entityId), ne(other.id, intervals.id),
			lt(intervals.startPosition, other.endPosition), lt(other.startPosition, intervals.endPosition)
		)).where(and(eq(intervals.storyId, storyId), or(
			and(inArray(intervals.startActId, actIds), isNotNull(intervals.startSceneId)),
			and(inArray(intervals.endActId, actIds), isNotNull(intervals.endSceneId))
		)));
	const before = new Map((await collisions()).map(({ range, sibling }) => [
		`${range.id}:${sibling.id}`,
		sameDates(range, sibling)
	]));
	return async () => {
		const absorbed = new Set<string>();
		for (const { range, sibling } of await collisions()) {
			const wasEqual = before.get(`${range.id}:${sibling.id}`);
			const equal = sameDates(range, sibling);
			// Changes in scene count can leave partial overlaps. Moving scenes
			// must also preserve the existing check for new partial overlaps.
			if (!equal && (edit.kind === 'delete' || edit.kind === 'insert')) continue;
			// Rounding can hide a conflict, but is not permission to erase a distinct fraction.
			if (range.startPosition === sibling.startPosition && range.endPosition === sibling.endPosition &&
				range.startActId === sibling.startActId && range.endActId === sibling.endActId &&
				range.startSceneId === sibling.startSceneId && range.endSceneId === sibling.endSceneId) {
				// The self-join can return both directions. Always keep the same row.
				absorbed.add(range.id > sibling.id ? range.id : sibling.id);
				continue;
			}
			if (wasEqual !== undefined && (!equal || wasEqual)) continue;
			if (edit.kind === 'insert' && await keepFrozenCoverage(db, storyId, sibling, original.get(sibling.startActId))) continue;
			const [entity] = await db.select({ name: entities.name }).from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.id, range.entityId)));
			error(409, `This change would give "${entity.name}" overlapping time spans. Nothing was saved. ` +
				'Move or shorten one of the spans, then try again.');
		}
		for (const ids of chunked([...absorbed], BULK_UPDATE_CHUNK)) {
			await db.delete(intervals).where(and(eq(intervals.storyId, storyId), inArray(intervals.id, ids)));
		}
	};
}

function orderedScenes(db: Db, storyId: string, actId: string) {
	return db.select({ id: entities.id }).from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Scene'), eq(entities.parentId, actId)))
		.orderBy(entities.position, entities.createdAt);
}

/** Move an endpoint inward before SET NULL freezes its old fraction. When
 * no other scene is covered, keep the existing frozen-span behaviour. */
async function shrinkSceneSpans(
	db: Db, storyId: string, actId: string, scenes: { id: string }[], sceneId: string
) {
	const index = scenes.findIndex(s => s.id === sceneId);
	if (index < 0) return;
	const sameAct = and(eq(intervals.storyId, storyId), eq(intervals.startActId, actId), eq(intervals.endActId, actId));
	const next = scenes[index + 1];
	const prev = scenes[index - 1];
	if (next) {
		await db.update(intervals).set({ startSceneId: next.id }).where(and(
			sameAct, eq(intervals.startSceneId, sceneId), or(
				ne(intervals.endSceneId, sceneId),
				and(isNull(intervals.endSceneId), sql`${intervals.endPosition} = ceil(${intervals.endPosition})`)
			)
		));
	}
	if (prev) {
		await db.update(intervals).set({ endSceneId: prev.id }).where(and(
			sameAct, eq(intervals.endSceneId, sceneId), or(
				ne(intervals.startSceneId, sceneId),
				and(isNull(intervals.startSceneId), sql`${intervals.startPosition} = floor(${intervals.startPosition})`)
			)
		));
	}
}

/** Pin the outer edge of a one-scene span. When the entire act disappears,
 * its start means the first moved scene, never the start of the destination. */
async function anchorSceneEdges(
	db: Db, storyId: string, actId: string, scenes: { id: string }[], movingWholeAct: boolean
) {
	if (!scenes.length) return;
	const sameAct = and(eq(intervals.storyId, storyId), eq(intervals.startActId, actId), eq(intervals.endActId, actId));
	await db.update(intervals).set({
		startSceneId: sql`coalesce(${intervals.startSceneId}, ${scenes[0].id}::uuid)`,
		endSceneId: sql`coalesce(${intervals.endSceneId}, ${intervals.startSceneId})`
	}).where(and(sameAct, or(
		and(movingWholeAct ? isNotNull(intervals.endSceneId) : eq(intervals.endSceneId, scenes[0].id),
			isNull(intervals.startSceneId),
			sql`${intervals.startPosition} = floor(${intervals.startPosition})`),
		and(eq(intervals.startSceneId, scenes[scenes.length - 1].id), isNull(intervals.endSceneId),
			sql`${intervals.endPosition} = ceil(${intervals.endPosition})`)
	)));
}

/** Reparent a scene and refresh both acts in the caller's transaction. */
export async function moveSceneToAct(
	db: Db,
	sceneId: string,
	newActId: string,
	newPosition: number,
	storyId: string
): Promise<void> {
	const [scene] = await db.select().from(entities).where(and(eq(entities.id, sceneId), eq(entities.storyId, storyId)));
	if (!scene) throw new Error(`Scene not found: ${sceneId}`);
	if (scene.type !== 'Scene') {
		throw new Error(`Entity ${sceneId} has type='${scene.type}', expected 'Scene'`);
	}
	if (!scene.parentId) {
		throw new Error(`Scene ${sceneId} has no parent_id`);
	}

	const [target] = await db.select().from(entities).where(and(eq(entities.id, newActId), eq(entities.storyId, storyId)));
	if (!target) throw new Error(`Target act not found: ${newActId}`);
	if (target.type !== 'Act' || target.parentId) {
		throw new Error(`Target ${newActId} has type='${target.type}', expected 'Act'`);
	}

	const oldActId = scene.parentId;
	newActId = target.id;
	const resolveOverlaps = await prepareSceneEdit(db, storyId, [oldActId, newActId]);
	const { position } = await reserveTimelineSlot(db, storyId, newActId, newPosition, scene.id);
	await db.update(entities).set({ parentId: newActId, position })
		.where(and(eq(entities.id, scene.id), eq(entities.storyId, storyId)));
	if (oldActId !== newActId) await reserveTimelineSlot(db, storyId, oldActId, null);

	await db
		.update(intervals)
		.set({
			startActId: newActId,
		})
		.where(and(eq(intervals.startSceneId, sceneId), eq(intervals.storyId, storyId)));
	await db
		.update(intervals)
		.set({
			endActId: newActId,
		})
		.where(and(eq(intervals.endSceneId, sceneId), eq(intervals.storyId, storyId)));

	// Mirror the act-FK rewrite onto map_placements anchored to this scene
	// (Step 4, Codex #2). A placement whose start/end_scene_id is this scene
	// would otherwise keep pointing at the old parent Act, and playhead
	// filtering would be wrong until the next full Act-level recompute.
	const { mapPlacements: mapPlacementsTbl } = await import('../db/schema.js');
	await db
		.update(mapPlacementsTbl)
		.set({ startActId: newActId })
		.where(and(eq(mapPlacementsTbl.startSceneId, sceneId), eq(mapPlacementsTbl.storyId, storyId)));
	await db
		.update(mapPlacementsTbl)
		.set({ endActId: newActId })
		.where(and(eq(mapPlacementsTbl.endSceneId, sceneId), eq(mapPlacementsTbl.storyId, storyId)));

	// Mirror the act-FK rewrite onto relationships scoped to this scene (Codex
	// P1, Slice 5 PR-D). A caused_by edge anchored to this scene keeps its old
	// parent Act otherwise; recomputeRelationshipBoundsAll (run via
	// recomputeIntervalsForAct below) would then hit the scene-parent/act
	// mismatch guard in computeIntervalPositions and abort the whole scene move.
	const { relationships: relationshipsTbl } = await import('../db/schema.js');
	await db
		.update(relationshipsTbl)
		.set({ startActId: newActId })
		.where(and(eq(relationshipsTbl.startSceneId, sceneId), eq(relationshipsTbl.storyId, storyId)));
	await db
		.update(relationshipsTbl)
		.set({ endActId: newActId })
		.where(and(eq(relationshipsTbl.endSceneId, sceneId), eq(relationshipsTbl.storyId, storyId)));

	// Mirror the act-FK rewrite onto world_maps variants scoped to this scene
	// (2026-06 review — the prior placements/relationships fix missed world_maps).
	// A variant whose start/end_scene_id is this scene would otherwise keep its
	// old parent Act; recomputeWorldMapVariantsAll → computeIntervalPositions then
	// hits the scene-parent/act mismatch guard and aborts (a 500 on the NEXT Act
	// reorder, bricking reordering for that user). The world_maps DEFERRABLE
	// EXCLUDE tolerates the FK rewrite; the recompute below refreshes positions.
	const { worldMaps: worldMapsTbl } = await import('../db/schema.js');
	await db
		.update(worldMapsTbl)
		.set({ startActId: newActId })
		.where(and(eq(worldMapsTbl.startSceneId, sceneId), eq(worldMapsTbl.storyId, storyId)));
	await db
		.update(worldMapsTbl)
		.set({ endActId: newActId })
		.where(and(eq(worldMapsTbl.endSceneId, sceneId), eq(worldMapsTbl.storyId, storyId)));

	if (oldActId !== newActId) {
		await recomputeIntervalsForAct(db, oldActId, storyId);
	}
	await recomputeIntervalsForAct(db, newActId, storyId);
	await resolveOverlaps();
}
