import { json, error } from '@sveltejs/kit';
import { entities } from '$lib/server/db/schema.js';
import { EntityType } from '$lib/server/db/schema.js';
import { insertEntities } from '../create.server.js';
import { validateFields } from '../input.server.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isExclusionViolation, isUniqueViolation } from '$lib/server/pg-errors.js';
import {
	validateStyleInData,
	validateEntityDataSize,
	validateNoteDataSize
} from '$lib/server/style-validation.js';
import type { RequestHandler } from './$types';

/**
 * Atomic multi-entity creation. Locked in /plan-eng-review D21/Issue 20A.
 *
 * Body: `{ entities: [{ type, name, parentId?, position?, data? }, ...] }`
 *
 * Validates every payload first; if any is malformed, returns 400 without
 * inserting any rows. Then inserts all rows; on FK violation, surfaces 400.
 *
 * Recomputes interval positions ONCE per affected parent Act (deduped) so
 * break-into-scenes with N scenes triggers one recompute, not N.
 */
export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const body = (await readJson(event)) as any;
	const items = body?.entities;
	if (!Array.isArray(items)) {
		error(400, 'Body must contain an `entities` array');
	}

	// Validate everything before touching the DB.
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (!item || typeof item !== 'object') {
			error(400, `entities[${i}] is not an object`);
		}
		if (!item.type || !EntityType.includes(item.type)) {
			error(400, `entities[${i}].type is invalid`);
		}
		if (!item.name || typeof item.name !== 'string' || item.name.trim() === '') {
			error(400, `entities[${i}].name is required`);
		}
		validateFields(item);
		// codex P2: batch is also an entity-create path — apply the same style
		// whitelist as POST /api/entities so a batch payload can't persist an
		// invalid/oversized data.style that the placement cascade later consumes.
		validateStyleInData(item.data, `entities[${i}].data`);
		// Notes get the roomier note cap (parity with /api/notes/entries and the
		// single-entity create/PATCH); item.type is EntityType-validated above.
		if (item.type === 'Note') {
			validateNoteDataSize(item.data, `entities[${i}].data`);
		} else {
			validateEntityDataSize(item.data, `entities[${i}].data`);
		}
	}

	if (items.length === 0) return json([], { status: 201 });

	let created: (typeof entities.$inferSelect)[];
	try {
		created = await db.transaction((tx) => insertEntities(tx, storyId, items));
	} catch (err) {
		// Parity with POST/PATCH /api/entities (2026-06 audit): preserve an
		// HttpError's status (e.g. the recompute cascade's actionable 409), map a
		// 23505 from the cascade to 409, and re-throw everything else as an opaque
		// 500 instead of echoing the raw Postgres/driver message back to the client.
		if ((err as { status?: number }).status) throw err;
		if (isUniqueViolation(err)) {
			error(409, 'The change collides with an existing row (duplicate temporal bounds)');
		}
		if (isExclusionViolation(err)) {
			error(409, 'The change would make two world-map variants for a Location overlap in story-time');
		}
		throw err;
	}

	return json(created, { status: 201 });
};
