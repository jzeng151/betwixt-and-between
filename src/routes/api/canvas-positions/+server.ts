import { json, error } from '@sveltejs/kit';
import { canvasPositions, entities } from '$lib/server/db/schema.js';
import { and, eq } from 'drizzle-orm';
import { getStoryId } from '$lib/server/auth-gate.js';
import { isUuid } from '$lib/server/validation.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const rows = await db
		.select()
		.from(canvasPositions)
		.where(eq(canvasPositions.storyId, storyId));
	return json(rows);
};

function position(raw: unknown) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) error(400, 'Expected a card position');
	const { entityId, x, y, width, height } = raw as Record<string, unknown>;
	if (!isUuid(entityId)) error(400, 'Invalid entityId');
	function integer(value: unknown) {
		if (value === undefined) return undefined;
		if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
			error(400, 'Card coordinates and dimensions must be whole numbers in range');
		}
		return value;
	}
	return { entityId, x: integer(x), y: integer(y), width: integer(width), height: integer(height) };
}

export const PUT: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const body = await event.request.json().catch(() => null);
	const { entityId, x, y, width, height } = position(body);

	// Verify entity belongs to user (cross-user FK = leak).
	const [entity] = await db
		.select()
		.from(entities)
		.where(and(eq(entities.id, entityId), eq(entities.storyId, storyId)));
	if (!entity) error(400, 'Entity not found');

	const [upserted] = await db
		.insert(canvasPositions)
		.values({
			storyId,
			entityId,
			x: x ?? 0,
			y: y ?? 0,
			width: width ?? 160,
			height: height ?? 80
		})
		.onConflictDoUpdate({
			target: canvasPositions.entityId,
			set: {
				x: x ?? 0,
				y: y ?? 0,
				width,
				height
			}
		})
		.returning();

	return json(upserted);
};