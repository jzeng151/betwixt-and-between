import { json, error } from '@sveltejs/kit';
import { canvasPositions, entities } from '$lib/server/db/schema.js';
import { MAX_POSITION_BATCH } from '$lib/features/graph/defaults.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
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
	const batch = Array.isArray(body);
	const inputs: unknown[] = batch ? body : [body];
	if (!inputs.length || inputs.length > MAX_POSITION_BATCH) error(400, 'Invalid number of card positions');
	const rows = inputs.map(position);
	// A layout supplies complete cards. Single-card moves can still omit size.
	if (batch && rows.some(row => row.x === undefined || row.y === undefined || row.width === undefined || row.height === undefined)) {
		error(400, 'A layout needs a position and size for every card');
	}
	const ids = rows.map(row => row.entityId);
	const owned = await db.select({ id: entities.id }).from(entities)
		.where(and(inArray(entities.id, ids), eq(entities.storyId, storyId)));
	if (owned.length !== ids.length) error(400, 'Missing or duplicate card');

	const saved = await db
		.insert(canvasPositions)
		.values(rows.map(row => ({ ...row, storyId })))
		.onConflictDoUpdate({
			target: canvasPositions.entityId,
			set: {
				x: sql`excluded.x`,
				y: sql`excluded.y`,
				width: rows[0].width === undefined ? undefined : sql`excluded.width`,
				height: rows[0].height === undefined ? undefined : sql`excluded.height`
			}
		})
		.returning();

	return json(batch ? saved : saved[0]);
};
