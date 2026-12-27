// Slice 1b — projection context endpoint.
//
// Returns the cross-user-scoped sets the client needs to call
// projectState(t, anchors, events, ctx). The client already holds raw
// anchors + events via PR 1's map-anchors-store / map-events-store; this
// endpoint adds the {allowedFactions, allowedRegions} pair that lets the
// pure projectState resolve faction colors and lazy-GC orphan regions
// without ever importing server-only code.
//
// Cross-user invariant (CLAUDE.md): mapRegions has no story_id column;
// scope must JOIN through worldMaps.story_id. fetchProjectionContext does
// the join. The map-existence pre-check below is defense-in-depth — a
// non-owning user hits 404 instead of an empty-payload 200 that would
// leak the bare fact "this map id exists for someone."

import { json, error } from '@sveltejs/kit';
import { worldMaps } from '$lib/server/db/schema.js';
import { and, eq } from 'drizzle-orm';
import { getStoryId } from '$lib/server/auth-gate.js';
import { fetchProjectionContext } from '$lib/server/projection-context.js';
import { assertMapId } from '$lib/server/world-maps.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	assertMapId(event.params.id);

	const [map] = await db
		.select({ id: worldMaps.id })
		.from(worldMaps)
		.where(and(eq(worldMaps.id, event.params.id), eq(worldMaps.storyId, storyId)));
	if (!map) error(404, 'Map not found');

	const ctx = await fetchProjectionContext(db, event.params.id!, storyId);

	// Serialize Map / Set to JSON arrays.
	return json({
		allowedFactions: Array.from(ctx.allowedFactions.values()),
		allowedRegions: Array.from(ctx.allowedRegions)
	});
};
