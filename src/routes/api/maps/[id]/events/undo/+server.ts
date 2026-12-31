// World Map v3 Slice 2 D3 (T7) — undo endpoint.
// Slice 3 B5 — grouped undo for chunked brush strokes.
//
// POST /api/maps/[id]/events/undo
//   Targets eventId, or the latest live event for older tabs without a body,
//   soft-deletes it (undone_at = now()), and returns the affected rows as
//   an array. For standalone events (command_id IS NULL) the array has
//   one element; for chunked strokes (Slice 3 paint_cells with non-NULL
//   command_id) all sibling rows sharing that command_id are soft-deleted
//   atomically and returned in commit-DESC order.
//   - 404 if the map or named event is missing from this story and map.
//   - 422 for an empty stack on a legacy request.
//   Redo posts a new event with its own ID, one chunk per press.

import { json } from '@sveltejs/kit';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { undoLatestMapEvent } from '$lib/server/world-map-v3.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const eventId = event.request.body ? (await readJson(event)).eventId : undefined;
	const undone = await undoLatestMapEvent(db, storyId, event.params.id, eventId);
	return json(undone);
};
