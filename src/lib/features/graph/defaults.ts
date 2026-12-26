/**
 * Project-level defaults for the graph layer.
 */

import type { EntityType } from '$lib/server/db/schema.js';

// Fixed canvas dimensions for rendering, hit testing and saved positions.
export const NODE_W = 142;
export const NODE_H = 42;
export const MAX_POSITION_BATCH = 2000;

/**
 * Default rank for each entity type in the layered ("layout by type")
 * rendering. Lower rank = top of the canvas. Reading order top → bottom:
 * Scene (most granular story unit, usual entry point) → Event → Character
 * → Location → Act (story-structure scaffold, rarely manipulated while
 * writing) → Note (low-frequency catch-all).
 *
 * Per Phase 1B C7: window override stored per-window via
 * `windowStore.setTypeOrder`; this map seeds the value when typeOrder is
 * unset.
 *
 * `Record<EntityType, number>` IS the exhaustiveness gate: adding a new
 * EntityType to schema.ts breaks this object literal at compile time
 * until the contributor consciously assigns it a rank. (The previous
 * `EntityType[]` annotation did NOT enforce this — array elements were
 * type-checked individually but the array could omit variants entirely.)
 */
const TYPE_RANK: Record<EntityType, number> = {
	Scene: 0,
	Event: 1,
	Character: 2,
	Location: 3,
	Act: 4,
	Note: 5,
	// Step-4 placeable entity types. Ranked just above Notes so they layer
	// over story-structure types but below Characters/Locations/Events in
	// type-ordered renders. Tweak as use patterns emerge.
	Artifact: 6,
	Item: 7
};

/**
 * Default ordering of entity types for layered rendering. Derived from
 * `TYPE_RANK` so the exhaustiveness check above is the single source of
 * truth for what types exist + where they sit.
 */
export const DEFAULT_TYPE_ORDER: EntityType[] = (Object.keys(TYPE_RANK) as EntityType[]).sort(
	(a, b) => TYPE_RANK[a] - TYPE_RANK[b]
);
