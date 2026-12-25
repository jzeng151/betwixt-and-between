import { json, error } from '@sveltejs/kit';
import { entities, mapAnchors, worldMaps } from '$lib/server/db/schema.js';
import { isUuid } from '$lib/server/validation.js';
import { reserveTimelineSlot } from '$lib/server/intervals/crud.js';
import { lockStory } from '../create.server.js';
import { validateFields } from '../input.server.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import {
	recomputeAllIntervals,
	recomputeIntervalsForAct,
	snapshotActOrdering,
	chunked,
	BULK_UPDATE_CHUNK
} from '$lib/server/intervals.js';
import { intervals as intervalsTable, relationships as relationshipsTable } from '$lib/server/db/schema.js';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { readJson } from '$lib/server/read-json.js';
import { isExclusionViolation, isPgError, isUniqueViolation } from '$lib/server/pg-errors.js';
import {
	validateStyleInData,
	validateEntityDataSize,
	validateNoteDataSize
} from '$lib/server/style-validation.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid entity ID.');
	const [entity] = await db
		.select()
		.from(entities)
		.where(and(eq(entities.id, event.params.id), eq(entities.storyId, storyId)));
	if (!entity) error(404, 'Entity not found');
	return json(entity);
};

/**
 * Patch an entity. Accepts `name`, `data`, `parentId`, `position`.
 * For Acts/Scenes, position changes cascade siblings server-side
 * (locked D18/Issue 12A) and recompute intervals. parentId changes for
 * Scenes trigger a cross-act move via the moveSceneToAct primitive
 * (recompute both old and new parent acts).
 */
export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid entity ID.');
	const body = await readJson(event);
	const { name, data, parentId, position } = body as {
		name?: string;
		data?: unknown;
		parentId?: string | null;
		position?: number | null;
	};

	// Validate scalar inputs before touching anything: a non-string name used
	// to reach name.trim() (TypeError → 500), and a float/NaN position reaches
	// an integer column + the sibling-bump math.
	if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
		error(400, 'name must be a non-empty string');
	}
	validateFields(body);

	const updated = await db.transaction(async (tx) => {
		if (parentId !== undefined || position !== undefined) await lockStory(tx, storyId);
		const where = and(eq(entities.id, event.params.id), eq(entities.storyId, storyId));
		const [entity] = await tx.select().from(entities).where(where);
		if (!entity) error(404, 'Entity not found');

		const updates: Record<string, unknown> = {};
		if (name !== undefined) updates.name = name.trim();
		if (data !== undefined) {
			validateStyleInData(data, 'entity.data');
			if (entity.type === 'Note') validateNoteDataSize(data, 'entity.data');
			else validateEntityDataSize(data, 'entity.data');
			updates.data = data;
		}

		if (parentId !== undefined && (parentId?.toLowerCase() ?? null) !== entity.parentId) {
			if (entity.type !== 'Scene') error(400, 'Only scenes can move to a different act.');
			if (!parentId) error(400, 'Choose an act for the scene.');
			const { moveSceneToAct } = await import('$lib/server/intervals.js');
			try {
				await moveSceneToAct(tx, entity.id, parentId, position ?? 0, storyId);
			} catch (err) {
				// Preserve actionable validation messages but never expose driver errors.
				if ((err as { status?: number }).status || isPgError(err)) throw err;
				error(400, (err as Error).message);
			}
			if (Object.keys(updates).length) await tx.update(entities).set(updates).where(where);
			const [row] = await tx.select().from(entities).where(where);
			return row;
		}

		const reorder = position !== undefined && (entity.type === 'Act' || entity.type === 'Scene');
		const snapshot = reorder && entity.type === 'Act' ? await snapshotActOrdering(tx, storyId) : undefined;
		if (reorder) {
			if (entity.type === 'Scene' && !entity.parentId) error(400, 'Choose an act for the scene.');
			const slot = await reserveTimelineSlot(tx, storyId, entity.parentId, position, entity.id);
			updates.position = slot.position;
		} else if (position !== undefined) {
			updates.position = position;
		}
		if (!Object.keys(updates).length) return entity;
		const [row] = await tx.update(entities).set(updates).where(where).returning();
		if (snapshot) await recomputeAllIntervals(tx, storyId, snapshot);
		else if (reorder && entity.parentId) await recomputeIntervalsForAct(tx, entity.parentId, storyId);
		return row;
	}).catch((err) => {
		if ((err as { status?: number }).status) throw err;
		if (isUniqueViolation(err)) {
			error(409, 'The reorder collides with an existing row (duplicate temporal bounds)');
		}
		if (isExclusionViolation(err)) {
			error(409, 'The reorder would make two world-map variants for a Location overlap in story-time');
		}
		throw err;
	});

	return json(updated);
};

/**
 * Delete an entity. For Acts, optionally accepts ?moveScenesTo=<actId>
 * to reparent the act's scenes to another act before cascade-deleting
 * (D9/7B). Without the param, scenes cascade-delete via FK. Either way,
 * surviving intervals are recomputed.
 *
 * P2-3 fix: when reparenting, intervals' start_act_id / end_act_id are
 * updated for any interval anchored to a reparented scene.
 */
export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid entity ID.');
	const requestedTarget = event.url.searchParams.get('moveScenesTo');
	if (requestedTarget !== null && !isUuid(requestedTarget)) error(400, 'Choose a valid act for the scenes.');

	await db.transaction(async (tx) => {
		await lockStory(tx, storyId);
		const [entity] = await tx.select().from(entities)
			.where(and(eq(entities.id, event.params.id), eq(entities.storyId, storyId)));
		if (!entity) error(404, 'Entity not found');

		let moveScenesTo: string | null = null;
		if (requestedTarget && entity.type === 'Act') {
			const [target] = await tx.select().from(entities)
				.where(and(eq(entities.id, requestedTarget), eq(entities.storyId, storyId)));
			if (!target || target.type !== 'Act' || target.parentId || target.id === entity.id) {
				error(400, 'Choose a different act in this story for the scenes.');
			}
			moveScenesTo = target.id;
		}

		const preSnapshot =
			entity.type === 'Act' ? await snapshotActOrdering(tx, storyId) : undefined;

		// Ids of scenes reparented to moveScenesTo (consumed by the rescope
		// block below — an interval side anchored to one of these scenes now
		// lives in the TARGET act, so the other side should follow it there
		// rather than rescope to prev/next).
		const movedSceneIds = new Set<string>();

		if (moveScenesTo && entity.type === 'Act') {
			// Count target's existing scenes to compute append offset.
			const sourceScenes = await tx
				.select()
				.from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Scene'), eq(entities.parentId, entity.id)))
				.orderBy(entities.position, entities.createdAt);
			const { count: offset } = await reserveTimelineSlot(tx, storyId, moveScenesTo, null);

			// Reparent each scene (per-row: each gets a distinct position).
			for (let i = 0; i < sourceScenes.length; i++) {
				const scene = sourceScenes[i];
				movedSceneIds.add(scene.id);
				await tx
					.update(entities)
					.set({ parentId: moveScenesTo, position: offset + i })
					.where(and(eq(entities.id, scene.id), eq(entities.storyId, storyId)));
			}

			// Re-anchor interval + relationship act FKs for the moved scenes
			// (P2-3; relationships per Slice 5 PR-D / Codex P2 — without this
			// the act FK would hit ON DELETE SET NULL below, dropping the row
			// out of recomputeRelationshipBoundsAll and freezing a stale scoped
			// position). Batched per table (2026-06 perf audit): one UPDATE per
			// FK column instead of four sequential statements per scene. Chunked
			// because an `inArray` over all moved scene IDs would otherwise blow
			// Postgres' 65535 bind-parameter limit on a huge Act (2026-06 review —
			// same cap the bulk recompute UPDATEs chunk against).
			if (movedSceneIds.size > 0) {
				for (const sceneIds of chunked([...movedSceneIds], BULK_UPDATE_CHUNK)) {
					await tx
						.update(intervalsTable)
						.set({ startActId: moveScenesTo })
						.where(and(inArray(intervalsTable.startSceneId, sceneIds), eq(intervalsTable.storyId, storyId)));
					await tx
						.update(intervalsTable)
						.set({ endActId: moveScenesTo })
						.where(and(inArray(intervalsTable.endSceneId, sceneIds), eq(intervalsTable.storyId, storyId)));
					await tx
						.update(relationshipsTable)
						.set({ startActId: moveScenesTo })
						.where(and(inArray(relationshipsTable.startSceneId, sceneIds), eq(relationshipsTable.storyId, storyId)));
					await tx
						.update(relationshipsTable)
						.set({ endActId: moveScenesTo })
						.where(and(inArray(relationshipsTable.endSceneId, sceneIds), eq(relationshipsTable.storyId, storyId)));
				}
				// NOTE (2026-06 review): map_placements + world_maps variants scene-
				// anchored to a moved scene are deliberately NOT reanchored here. Their
				// act FK hits ON DELETE SET NULL when this Act is deleted, so the
				// trailing recompute normalizes them to "default" (scope cleared) —
				// see recomputePlacementBoundsAll / recomputeWorldMapVariantsAll. That
				// is the intended degenerate handling for an Act *delete* (the scope's
				// anchoring Act is gone), distinct from a plain scene *move*
				// (moveSceneToAct), which reanchors all four so scope is preserved.
			}
		}

		// Pre-rescope intervals touching this act before the cascade deletes them.
		// FK is onDelete: 'cascade', so any interval with startActId or endActId
		// pointing here would otherwise be removed entirely. Instead, reassign
		// the boundary to the adjacent surviving act so the character/event
		// scope shrinks rather than disappearing. Intervals fully contained in
		// this act (both ends here) cannot be salvaged and still get deleted.
		if (entity.type === 'Act') {
			const allActs = await tx
				.select({ id: entities.id, position: entities.position, createdAt: entities.createdAt })
				.from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Act'), isNull(entities.parentId)))
				.orderBy(entities.position, entities.createdAt);
			const deletedIdx = allActs.findIndex((a) => a.id === entity.id);
			if (deletedIdx >= 0 && allActs.length > 1) {
				const prevAct = deletedIdx > 0 ? allActs[deletedIdx - 1] : null;
				const nextAct = deletedIdx < allActs.length - 1 ? allActs[deletedIdx + 1] : null;

				const touched = await tx
					.select()
					.from(intervalsTable)
					.where(
						and(
							eq(intervalsTable.storyId, storyId),
							or(
								eq(intervalsTable.startActId, entity.id),
								eq(intervalsTable.endActId, entity.id)
							)
						)
					);

				// Post-delete ordered index of the moveScenesTo target (when in
				// play): pre-delete indices above the deleted slot shift down 1.
				const targetPreIdx = moveScenesTo
					? allActs.findIndex((a) => a.id === moveScenesTo)
					: -1;
				const targetPostIdx =
					targetPreIdx >= 0 ? (targetPreIdx > deletedIdx ? targetPreIdx - 1 : targetPreIdx) : -1;

				for (const iv of touched) {
					const startInDeleted = iv.startActId === entity.id;
					const endInDeleted = iv.endActId === entity.id;

					// Both endpoints in the deleted act → no salvageable scope.
					if (startInDeleted && endInDeleted) {
						await tx
							.delete(intervalsTable)
							.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
						continue;
					}

					if (endInDeleted) {
						// 2026-06 audit fix: when the interval's START side is anchored
						// to a scene that just moved to moveScenesTo, "end of the
						// deleted act" must follow the scenes to "end of the target
						// act". Rescoping to prevAct would invert the interval (the
						// scene side now derives inside the target act, at-or-after
						// the prevAct boundary) and 500 the whole DELETE.
						if (iv.startSceneId && movedSceneIds.has(iv.startSceneId) && targetPostIdx >= 0) {
							// movedSceneIds is only populated when moveScenesTo is set.
							await tx
								.update(intervalsTable)
								.set({
									endActId: moveScenesTo!,
									endSceneId: null,
									endPosition: targetPostIdx + 1
								})
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
						} else if (!prevAct) {
							await tx
								.delete(intervalsTable)
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
							continue;
						} else {
							/* See full comment in pre-tx version: ordered-list index, not stored
							   position; prevAct's pre-delete index = deletedIdx-1 = post-delete
							   index; end-of-prevAct = idx + 1. */
							const newEndPos = deletedIdx;
							await tx
								.update(intervalsTable)
								.set({
									endActId: prevAct.id,
									endSceneId: null,
									endPosition: newEndPos
								})
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
						}
					}

					if (startInDeleted) {
						// Mirror of the endInDeleted case: an END side anchored to a
						// moved scene pulls the start boundary to the target act.
						if (iv.endSceneId && movedSceneIds.has(iv.endSceneId) && targetPostIdx >= 0) {
							// movedSceneIds is only populated when moveScenesTo is set.
							await tx
								.update(intervalsTable)
								.set({
									startActId: moveScenesTo!,
									startSceneId: null,
									startPosition: targetPostIdx
								})
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
						} else if (!nextAct) {
							await tx
								.delete(intervalsTable)
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
							continue;
						} else {
							/* nextAct's pre-delete index = deletedIdx+1; post-delete it shifts down
							   to deletedIdx. Using the post-delete index means recomputeAllIntervals
							   finds no drift to correct. */
							const newStartPos = deletedIdx;
							await tx
								.update(intervalsTable)
								.set({
									startActId: nextAct.id,
									startSceneId: null,
									startPosition: newStartPos
								})
								.where(and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId)));
						}
					}
				}
			}
		}

		// Slice 2 D2 PR-C hardening (codex review): for Location deletes,
		// scrub the deleted locationId out of every anchor's
		// state_jsonb.regions[]. Pre-T6 the DB-level
		// `map_regions.location_id ON DELETE SET NULL` handled this. Post-
		// T6 anchor JSON is a free-form string blob with no FK; deleting
		// a Location without this scrub leaves stale ids in canonical
		// state. Scoped via world_maps.story_id so a cross-user run of
		// this helper can't touch foreign data.
		if (entity.type === 'Location') {
			// codex PR review iter 9: region writes now store the DB-canonical
			// lowercase loc.id in anchor JSON (iter-4 fix). If the DELETE
			// route param is uppercase, PG's uuid type accepts it for the
			// entity lookup but string-equality against the lowercase JSON
			// value misses. Use the SELECTed entity.id (PG-canonical) so the
			// scrub matches the writer's canonicalization.
			const canonicalId = entity.id;
			await tx.execute(sql`
				UPDATE ${mapAnchors}
				SET state_jsonb = jsonb_set(
					state_jsonb,
					'{regions}',
					COALESCE(
						(
							SELECT jsonb_agg(
								CASE
									WHEN r->>'locationId' = ${canonicalId}
										THEN jsonb_set(r, '{locationId}', 'null'::jsonb)
									ELSE r
								END
							)
							FROM jsonb_array_elements(COALESCE(state_jsonb->'regions', '[]'::jsonb)) AS r
						),
						'[]'::jsonb
					),
					true
				)
				FROM ${worldMaps}
				WHERE ${mapAnchors.worldMapId} = ${worldMaps.id}
					AND ${worldMaps.storyId} = ${storyId}
					AND state_jsonb->'regions' @> ${`[{"locationId":"${canonicalId}"}]`}::jsonb
			`);
		}

		// FK CASCADE removes remaining scenes and any fully-contained intervals already deleted above.
		await tx
			.delete(entities)
			.where(and(eq(entities.id, entity.id), eq(entities.storyId, storyId)));

		// Recompute survivors. Act delete shifts every act's index; recompute all.
		if (entity.type === 'Act') {
			await reserveTimelineSlot(tx, storyId, null, null);
			await recomputeAllIntervals(tx, storyId, preSnapshot);
		} else if (entity.type === 'Scene' && entity.parentId) {
			await reserveTimelineSlot(tx, storyId, entity.parentId, null);
			await recomputeIntervalsForAct(tx, entity.parentId, storyId);
		}
	}).catch((err) => {
		if ((err as { status?: number }).status) throw err;
		if (isUniqueViolation(err)) {
			error(409, 'The delete collides with an existing row (duplicate temporal bounds)');
		}
		if (isExclusionViolation(err)) {
			error(409, 'The delete would make two world-map variants for a Location overlap in story-time');
		}
		throw err;
	});

	return new Response(null, { status: 204 });
};
