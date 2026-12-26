// Slice 3 E1 — world_map_layer_prefs CRUD endpoint.
//
// GET /api/world-map-layer-prefs?worldMapId=…
//   List prefs for the given map (scoped to current user).
//   404 if map not owned. Empty array if no prefs written yet
//   (defaults are applied client-side).
//
// PATCH /api/world-map-layer-prefs
//   Body: { worldMapId, layerKey, visible: 0 | 1 }
//   Upsert (insert or update on conflict). 404 on cross-user map id.
//   Returns the persisted row.
//
// No POST/DELETE — upsert covers both. Delete via "set visible=1
// (default)" preserves the row; if compacting is ever needed, add
// a DELETE later.

import { json, error } from '@sveltejs/kit';
import { getStoryId } from '$lib/server/auth-gate.js';
import {
	listWorldMapLayerPrefs,
	upsertWorldMapLayerPref
} from '$lib/server/world-map-v3.js';
import { assertMapId } from '$lib/server/world-maps.js';
import { readJson } from '$lib/server/read-json.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const worldMapId = event.url.searchParams.get('worldMapId');
	assertMapId(worldMapId);
	return json(await listWorldMapLayerPrefs(db, storyId, worldMapId));
};

export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const body = await readJson(event).catch(() => error(400, 'The layer settings are invalid. Select the layer and try again.'));
	const { worldMapId, layerKey, visible } = body as {
		worldMapId?: string;
		layerKey?: string;
		visible?: number;
	};
	assertMapId(worldMapId);
	const row = await upsertWorldMapLayerPref(
		db,
		storyId,
		worldMapId,
		layerKey as string,
		visible as 0 | 1
	);
	return json(row);
};
