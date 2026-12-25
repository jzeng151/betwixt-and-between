import { json, error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { intervals } from '$lib/server/db/schema.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isUuid } from '$lib/server/validation.js';
import { isPgError } from '$lib/server/pg-errors.js';
import { updateInterval } from '$lib/server/intervals.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid interval ID.');
	const [row] = await db
		.select()
		.from(intervals)
		.where(and(eq(intervals.id, event.params.id), eq(intervals.storyId, storyId)));
	if (!row) error(404, 'Interval not found');
	return json(row);
};

export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid interval ID.');
	const [existing] = await db
		.select()
		.from(intervals)
		.where(and(eq(intervals.id, event.params.id), eq(intervals.storyId, storyId)));
	if (!existing) error(404, 'Interval not found');

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const body = (await readJson(event)) as any;
	const {
		entity_id,
		entityId,
		start_act_id,
		startActId,
		start_scene_id,
		startSceneId,
		end_act_id,
		endActId,
		end_scene_id,
		endSceneId,
		start_position,
		startPosition,
		end_position,
		endPosition
	} = body;
	if ([entityId, entity_id, startActId, start_act_id, endActId, end_act_id].some(id => id !== undefined && !isUuid(id))) {
		error(400, 'Invalid entity or act ID.');
	}
	if ([startSceneId, start_scene_id, endSceneId, end_scene_id].some(id => id != null && !isUuid(id))) {
		error(400, 'Invalid scene ID.');
	}
	if ([startPosition, start_position, endPosition, end_position].some(p => p !== undefined && !Number.isFinite(p))) {
		error(400, 'Use numbers for the start and end positions.');
	}

	try {
		// Transaction (2026-06 audit fix): updateInterval's overlap-merge path
		// DELETEs absorbed siblings before UPDATING the survivor. On the raw
		// pool each statement autocommits, so a failure after the deletes
		// permanently dropped the absorbed intervals while the target kept its
		// old range — silent data loss. The split endpoint already wraps for
		// exactly this reason.
		const { updated, absorbed } = await db.transaction(async (tx) =>
			updateInterval(
				tx,
				event.params.id,
				{
					entityId: entityId ?? entity_id,
					startActId: startActId ?? start_act_id,
					startSceneId: startSceneId !== undefined ? startSceneId : start_scene_id,
					endActId: endActId ?? end_act_id,
					endSceneId: endSceneId !== undefined ? endSceneId : end_scene_id,
					startPosition: startPosition ?? start_position,
					endPosition: endPosition ?? end_position
				},
				storyId
			)
		);
		// Embed absorbed IDs in the response so the client can prune any
		// merged-away rows from its store. `absorbed` is empty in the
		// non-merge happy path.
		return json({ ...updated, absorbed });
	} catch (err) {
		// updateInterval throws plain Errors with safe messages (FK not found,
		// position drift, scene-parent mismatch) → 400. A driver error is opaqued
		// as a 500 so its raw message can't leak (2026-06 review).
		if ((err as { status?: number }).status) throw err;
		if (isPgError(err)) throw err;
		error(400, (err as Error).message);
	}
};

export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid interval ID.');
	const [deleted] = await db
		.delete(intervals)
		.where(and(eq(intervals.id, event.params.id), eq(intervals.storyId, storyId)))
		.returning();
	if (!deleted) error(404, 'Interval not found');
	return new Response(null, { status: 204 });
};
