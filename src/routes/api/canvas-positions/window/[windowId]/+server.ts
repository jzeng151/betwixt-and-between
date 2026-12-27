import { json, error } from '@sveltejs/kit';
import { entities, windowCanvasState } from '$lib/server/db/schema.js';
import { and, eq } from 'drizzle-orm';
import { getStoryId } from '$lib/server/auth-gate.js';
import { isUuid, coercePinned } from '$lib/server/validation.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const { windowId } = event.params;
	if (!windowId) error(400, 'windowId is required');

	const rows = await db
		.select({
			entityId: windowCanvasState.entityId,
			x: windowCanvasState.x,
			y: windowCanvasState.y,
			width: windowCanvasState.width,
			height: windowCanvasState.height,
			pinned: windowCanvasState.pinned
		})
		.from(windowCanvasState)
		.where(and(eq(windowCanvasState.windowId, windowId), eq(windowCanvasState.storyId, storyId)));

	return json(rows);
};

export const PUT: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const { windowId } = event.params;
	if (!windowId) error(400, 'windowId is required');

	const body = await event.request.json().catch(() => null);
	if (!body || typeof body !== 'object') error(400, 'malformed body');

	const { entityId, x, y, width, height, pinned } = body as Record<string, unknown>;

	if (!isUuid(entityId)) error(400, 'entityId must be a uuid');
	const [entity] = await db.select({ id: entities.id }).from(entities)
		.where(and(eq(entities.id, entityId as string), eq(entities.storyId, storyId)));
	if (!entity) error(400, 'Entity not found');

	const pin = { pinned: coercePinned(pinned) };
	if (pinned !== undefined && x === undefined && y === undefined) {
		const [saved] = await db.update(windowCanvasState).set(pin).where(and(
			eq(windowCanvasState.storyId, storyId), eq(windowCanvasState.windowId, windowId),
			eq(windowCanvasState.entityId, entity.id)
		)).returning();
		if (!saved) error(404, 'Card position not found');
		return json(saved);
	}
	if (typeof x !== 'number' || typeof y !== 'number') error(400, 'x and y must be numbers');
	const position = {
		x: Math.trunc(x), y: Math.trunc(y),
		width: typeof width === 'number' ? Math.trunc(width) : 160,
		height: typeof height === 'number' ? Math.trunc(height) : 80
	};
	const [upserted] = await db.insert(windowCanvasState)
		.values({ windowId, storyId, entityId: entity.id, ...position, ...pin })
		.onConflictDoUpdate({
			target: [windowCanvasState.windowId, windowCanvasState.entityId],
			// A first pin can race a move that already created the row.
			set: pinned === undefined ? position : body.initial === true ? pin : { ...position, ...pin }
		}).returning();

	return json(upserted);
};

export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const { windowId } = event.params;
	if (!windowId) error(400, 'windowId is required');

	await db
		.delete(windowCanvasState)
		.where(and(eq(windowCanvasState.windowId, windowId), eq(windowCanvasState.storyId, storyId)));
	return json({ ok: true });
};
