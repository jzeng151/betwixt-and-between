import { json, error } from '@sveltejs/kit';
import { entities, mapAnchors, worldMaps } from '$lib/server/db/schema.js';
import { sceneRange } from '$lib/features/timeline/timeline-helpers.js';
import { isUuid } from '$lib/server/validation.js';
import { reserveTimelineSlot, shrinkSceneSpans } from '$lib/server/intervals/crud.js';
import { lockStory } from '../create.server.js';
import { validateFields } from '../input.server.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import {
	type Db, recomputeAllIntervals,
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

// Lock the rows in the same order on preview and confirmation. The parent locks
// also block new foreign keys until DELETE has finished comparing the snapshot.
async function deletionPreview(tx: Db, storyId: string, id: string) {
	const fields = { id: entities.id, type: entities.type, name: entities.name, data: sql<string>`${entities.data}::text` };
	const [entry] = await tx.select(fields).from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.id, id))).for('update');
	if (!entry) error(404, 'Entity not found');
	const children = entry.type !== 'Act' ? [] : await tx.select(fields).from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.parentId, entry.id), eq(entities.type, 'Scene')))
		.orderBy(entities.id).for('update');
	const scenes = children.map(({ id, name }) => ({ id, name }));
	const ids = [entry.id, ...children.map(row => row.id)];
	const r = relationshipsTable, i = intervalsTable;
	const anchored = (t: typeof r | typeof i) => or(eq(t.startActId, entry.id), eq(t.endActId, entry.id),
		inArray(t.startSceneId, ids), inArray(t.endSceneId, ids));
	const edges = await tx.select().from(r).where(and(eq(r.storyId, storyId),
		or(inArray(r.fromId, ids), inArray(r.toId, ids), anchored(r)))).orderBy(r.id).for('update');
	const ranges = await tx.select().from(i).where(and(eq(i.storyId, storyId),
		or(inArray(i.entityId, ids), anchored(i)))).orderBy(i.id).for('update');
	// Scene positions are derived. An unanchored fraction is the writer's own boundary.
	const fraction = (n: number | null, scene: string | null) => n === null || scene ? null : (n % 1).toFixed(9);
	const bounds = (row: typeof r.$inferSelect | typeof i.$inferSelect) => [row.id, row.startActId, row.startSceneId,
		row.endActId, row.endSceneId, fraction(row.startPosition, row.startSceneId), fraction(row.endPosition, row.endSceneId)];
	async function impact(move: boolean) {
		const gone = new Set(move ? [entry.id] : ids);
		const linked = edges.filter(e => gone.has(e.fromId) || gone.has(e.toId) || e.startActId === entry.id || e.endActId === entry.id || e.startSceneId === entry.id || e.endSceneId === entry.id);
		const affected = ranges.filter(iv => gone.has(iv.entityId) || iv.startActId === entry.id || iv.endActId === entry.id || iv.startSceneId === entry.id || iv.endSceneId === entry.id);
		const content = [storyId, entry, move, move ? ids : children,
			linked.map(e => [bounds(e), e.fromId, e.toId, e.type, e.label, e.revealedAtPosition]),
			affected.map(iv => [bounds(iv), iv.entityId])];
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(content)));
		const token = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
		const links = linked.filter(e => gone.has(e.fromId) || gone.has(e.toId)).length;
		return { token, links, rescoped: linked.length - links, spans: affected.length };
	}
	return { name: entry.name, scenes, cascade: await impact(false), move: await impact(true) };
}

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid entity ID.');
	if (event.url?.searchParams.has('deletePreview')) {
		return json(await db.transaction(tx => deletionPreview(tx, storyId, event.params.id)), { headers: { 'Cache-Control': 'no-store' } });
	}
	const [entity] = await db
		.select()
		.from(entities)
		.where(and(eq(entities.id, event.params.id), eq(entities.storyId, storyId)));
	if (!entity) error(404, 'Entity not found');
	return json(entity);
};

/**
 * Patch an entity. Accepts `name`, `data`, `parentId`, `position` and optional text `expected`.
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

	// Text editors name exactly what they edited. Unchecked callers still
	// replace data as a whole, including non-text fields.
	const record = (value: unknown): value is Record<string, unknown> =>
		!!value && typeof value === 'object' && !Array.isArray(value);
	const text = (value: unknown) => typeof value === 'string' && !value.includes('\0');
	const checks: ReturnType<typeof sql>[] = [];
	let merged: ReturnType<typeof sql> | undefined;
	const { expected } = body;
	if (expected !== undefined) {
		if (!record(expected) || Object.keys(expected).some(k => k !== 'name' && k !== 'data') ||
			parentId !== undefined || position !== undefined || (name === undefined && data === undefined) ||
			(name === undefined) !== (expected.name === undefined) || (data === undefined) !== (expected.data === undefined)) {
			error(400, 'Send the starting text for each edited field, separately from moves.');
		}
		if (name !== undefined) {
			if (!text(expected.name)) error(400, 'Expected name must be text.');
			checks.push(sql`${entities.name} in (${expected.name}, ${name.trim()})`);
		}
		if (data !== undefined) {
			if (!record(data) || !record(expected.data) || !Object.keys(expected.data).length) {
				error(400, 'Choose at least one data field to compare.');
			}
			const changes = Object.create(null);
			for (const [key, prior] of Object.entries(expected.data)) {
				if (!key || !text(key) || (prior !== null && !text(prior))) error(400, 'Expected text or null.');
				if (!Object.hasOwn(data, key)) continue;
				if (data[key] !== null && !text(data[key])) error(400, 'Only text fields can be compared.');
				changes[key] = data[key];
			}
			const prior = sql`${JSON.stringify(expected.data)}::jsonb`;
			const next = sql`${JSON.stringify(changes)}::jsonb`;
			checks.push(sql`not exists (
				select 1 from jsonb_each_text(${prior}) as old(key, value)
				where (case when jsonb_typeof(${entities.data}->old.key) = 'string'
					then ${entities.data}->>old.key else '' end) not in
					(coalesce(old.value, ''), coalesce(${next}->>old.key, ''))
			)`);
			// A named key omitted from the replacement is a removal (form Cancel).
			merged = sql`(${entities.data} - array(select jsonb_object_keys(${prior}))) || ${next}`;
		}
	}

	let conflict = false;
	const updated = await db.transaction(async (tx) => {
		if (parentId !== undefined || position !== undefined) await lockStory(tx, storyId);
		const where = and(eq(entities.id, event.params.id), eq(entities.storyId, storyId));
		const [entity] = await tx.select().from(entities).where(where);
		if (!entity) error(404, 'Entity not found');

		const updates: Record<string, unknown> = {};
		if (name !== undefined) updates.name = name.trim();
		function validate(value: unknown) {
			validateStyleInData(value, 'entity.data');
			if (entity.type === 'Note') validateNoteDataSize(value, 'entity.data');
			else validateEntityDataSize(value, 'entity.data');
		}
		if (data !== undefined) {
			if (!merged) validate(data);
			updates.data = merged ?? data;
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
		const [row] = await tx.update(entities).set(updates).where(and(where, ...checks)).returning();
		if (!row && expected === undefined) error(404, 'Entity not found');
		if (!row && expected !== undefined) {
			const [current] = await tx.select().from(entities).where(where);
			if (!current) error(404, 'Entity not found');
			conflict = true;
			return current;
		}
		// Validate the actual result before committing, including concurrent sibling edits.
		if (merged) validate(row.data);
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

	return json(updated, { status: conflict ? 409 : 200 });
};

/**
 * Delete an entity. For Acts, optionally accepts ?moveScenesTo=<actId>
 * to reparent the act's scenes to another act before cascade-deleting
 * (D9/7B). Without the param, scenes cascade-delete via FK. Either way,
 * surviving intervals are recomputed.
 * Optional expectedSceneIds=<comma-separated UUIDs> lists the scenes shown
 * at confirmation (empty string means none). If supplied, either operation
 * requires the same set under the story lock; omission skips this check.
 *
 * P2-3 fix: when reparenting, intervals' start_act_id / end_act_id are
 * updated for any interval anchored to a reparented scene.
 */
export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid entity ID.');
	const shown = event.url.searchParams.get('expectedSceneIds');
	const expected = new Set(shown ? shown.toLowerCase().split(',') : []);
	if (![...expected].every(isUuid)) error(400, 'Invalid scene list. Review the act and try again.');
	const requestedTarget = event.url.searchParams.get('moveScenesTo');
	if (requestedTarget !== null && !isUuid(requestedTarget)) error(400, 'Choose a valid act for the scenes.');

	const token = event.url.searchParams.get('deleteToken');
	const changed = await db.transaction(async (tx) => {
		await lockStory(tx, storyId);
		if (token !== null) {
			const current = await deletionPreview(tx, storyId, event.params.id);
			if (token !== (requestedTarget ? current.move : current.cascade).token) return json(current, { status: 409 });
		}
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

		const sourceScenes = entity.type === 'Act' && (moveScenesTo || shown !== null)
			? await tx.select({ id: entities.id }).from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.type, 'Scene'), eq(entities.parentId, entity.id)))
				.orderBy(entities.position, entities.createdAt)
			: [];
		if (entity.type === 'Act' && shown !== null &&
			(sourceScenes.length !== expected.size || sourceScenes.some(s => !expected.has(s.id)))) {
			error(409, 'The scenes in this act have changed. Nothing was deleted. Review the act and try again.');
		}

		const preSnapshot =
			entity.type === 'Act' ? await snapshotActOrdering(tx, storyId) : undefined;

		// Ids of scenes reparented to moveScenesTo (consumed by the rescope
		// block below — an interval side anchored to one of these scenes now
		// lives in the TARGET act, so the other side should follow it there
		// rather than rescope to prev/next).
		const movedScenes = new Map<string, number>();
		if (entity.type === 'Scene' && entity.parentId) {
			await shrinkSceneSpans(tx, storyId, entity.parentId, entity.id);
		}
		let targetSceneCount = 0;

		if (moveScenesTo && entity.type === 'Act') {
			// Count target's existing scenes to compute append offset.
			const { count: offset } = await reserveTimelineSlot(tx, storyId, moveScenesTo, null);

			targetSceneCount = offset + sourceScenes.length;
			// Reparent each scene (per-row: each gets a distinct position).
			for (let i = 0; i < sourceScenes.length; i++) {
				const scene = sourceScenes[i];
				movedScenes.set(scene.id, offset + i);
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
			if (movedScenes.size > 0) {
				for (const sceneIds of chunked([...movedScenes.keys()], BULK_UPDATE_CHUNK)) {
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

					// A mixed range follows its scene. Set both positions together:
					// the old scene can be on the wrong side of the new act boundary.
					const start = iv.startSceneId ? movedScenes.get(iv.startSceneId) : undefined;
					const end = iv.endSceneId ? movedScenes.get(iv.endSceneId) : undefined;
					const where = and(eq(intervalsTable.id, iv.id), eq(intervalsTable.storyId, storyId));
					if (endInDeleted && moveScenesTo && start !== undefined) {
						await tx.update(intervalsTable).set({
							endActId: moveScenesTo,
							endSceneId: start === targetSceneCount - 1 && Number.isInteger(iv.endPosition) ? iv.startSceneId : null,
							startPosition: sceneRange(start, targetSceneCount, targetPostIdx).start,
							endPosition: targetPostIdx + 1
						}).where(where);
					} else if (startInDeleted && moveScenesTo && end !== undefined) {
						// Only the disappearing act's start must follow the first moved scene.
						const offset = targetSceneCount - sourceScenes.length;
						const first = Number.isInteger(iv.startPosition) ? sourceScenes[0].id : null;
						await tx.update(intervalsTable).set({
							startActId: moveScenesTo, startSceneId: first,
							startPosition: first ? sceneRange(offset, targetSceneCount, targetPostIdx).start : targetPostIdx,
							endPosition: sceneRange(end, targetSceneCount, targetPostIdx).end
						}).where(where);
					} else if (endInDeleted && prevAct) {
						// The previous act ends where the next act will start.
						await tx.update(intervalsTable).set({
							endActId: prevAct.id, endSceneId: null, endPosition: deletedIdx
						}).where(where);
					} else if (startInDeleted && nextAct) {
						await tx.update(intervalsTable).set({
							startActId: nextAct.id, startSceneId: null, startPosition: deletedIdx
						}).where(where);
					}
					// With no adjacent survivor the FK cascade removes the interval.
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

	return changed ?? new Response(null, { status: 204 });
};
