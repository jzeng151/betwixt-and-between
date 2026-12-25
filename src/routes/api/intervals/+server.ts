import { json, error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { intervals } from '$lib/server/db/schema.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isUuid } from '$lib/server/validation.js';
import { isPgError } from '$lib/server/pg-errors.js';
import { writeInterval } from '$lib/server/intervals.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const entityId = event.url.searchParams.get('entity_id');
	if (entityId !== null) {
		if (!isUuid(entityId)) error(400, 'Invalid entity ID.');
		const rows = await db
			.select()
			.from(intervals)
			.where(and(eq(intervals.entityId, entityId), eq(intervals.storyId, storyId)))
			.orderBy(intervals.startPosition);
		return json(rows);
	}
	const rows = await db
		.select()
		.from(intervals)
		.where(eq(intervals.storyId, storyId))
		.orderBy(intervals.startPosition);
	return json(rows);
};

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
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

	const eId = entityId ?? entity_id;
	const sActId = startActId ?? start_act_id;
	const sSceneId = startSceneId ?? start_scene_id;
	const eActId = endActId ?? end_act_id;
	const eSceneId = endSceneId ?? end_scene_id;
	const sPos = startPosition ?? start_position;
	const ePos = endPosition ?? end_position;

	if (!isUuid(eId) || !isUuid(sActId) || !isUuid(eActId)) error(400, 'Invalid entity or act ID.');
	if ([sSceneId, eSceneId].some(id => id != null && !isUuid(id))) error(400, 'Invalid scene ID.');
	if ([startPosition, start_position, endPosition, end_position].some(p => p !== undefined && !Number.isFinite(p))) {
		error(400, 'Use numbers for the start and end positions.');
	}

	try {
		const created = await writeInterval(
			db,
			{
				entityId: eId,
				startActId: sActId,
				startSceneId: sSceneId ?? null,
				endActId: eActId,
				endSceneId: eSceneId ?? null,
				startPosition: sPos,
				endPosition: ePos
			},
			storyId
		);
		return json(created, { status: 201 });
	} catch (err) {
		// writeInterval validates FKs against entities scoped by storyId — cross-
		// user FKs surface as "entity_id not found" (400). Position drift,
		// scene-parent mismatch, polymorphic FK violations also raise here, all as
		// plain Errors with safe, user-facing messages → keep them 400. A driver
		// error (malformed-UUID cast 22P02, CHECK, FK) is opaqued as a 500 so its
		// raw message can't leak (2026-06 review — parity with the entities routes).
		if ((err as { status?: number }).status) throw err;
		if (isPgError(err)) throw err;
		error(400, (err as Error).message);
	}
};
