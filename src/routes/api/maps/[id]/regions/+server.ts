import { json, error, isHttpError } from '@sveltejs/kit';
import { worldMaps, entities } from '$lib/server/db/schema.js';
import { and, eq } from 'drizzle-orm';
import { getStoryId } from '$lib/server/auth-gate.js';
import { assertMapId } from '$lib/server/world-maps.js';
import { readJson } from '$lib/server/read-json.js';
import { isSelfIntersecting, isUuid } from '$lib/server/validation.js';
import { ensurePartOf, lockLocationHierarchy } from '$lib/server/location-hierarchy.js';
import { fanOutRegionAdd } from '$lib/server/anchor-region-write-through.js';
import { ensureNeutralFaction, readBaselineRegionsForStory } from '$lib/server/world-map-v3.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	assertMapId(event.params.id);

	// Verify map exists AND belongs to user.
	const [map] = await db
		.select()
		.from(worldMaps)
		.where(and(eq(worldMaps.id, event.params.id), eq(worldMaps.storyId, storyId)));
	if (!map) error(404, 'Map not found');

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const body = (await readJson(event)) as any;
	// Slice 2 D1: color is no longer accepted — visual color resolves
	// through faction_id (defaults to Neutral). Send the outline under a
	// new key so older servers reject a retryable request before insertion.
	const { locationId, draftId } = body;
	const polygon = body.outline ?? body.polygon;
	if ((draftId !== undefined || body.outline !== undefined) && !isUuid(draftId)) error(400, 'Invalid region draft id.');

	if (!Array.isArray(polygon) || polygon.length < 3) {
		error(400, 'Polygon must have at least 3 vertices');
	}
	if (polygon.length > 500) {
		error(400, 'Polygon must have at most 500 vertices');
	}
	if (
		!polygon.every(
			(v: unknown) =>
				Array.isArray(v) &&
				v.length >= 2 &&
				typeof v[0] === 'number' &&
				typeof v[1] === 'number' &&
				isFinite(v[0]) &&
				isFinite(v[1])
		)
	) {
		error(400, 'Each polygon vertex must be [number, number]');
	}
	if (isSelfIntersecting(polygon)) {
		error(400, 'Polygon must not be self-intersecting');
	}

	let resolvedLocationId: string | null = null;

	// Verify locationId belongs to user when supplied.
	// codex PR review iter 4: anchor JSON stores locationId as a plain
	// string (no PG uuid normalization). If the client posts an uppercase
	// UUID, PG accepts it on the entity validation query but the JSON
	// value retains the casing. Later string-equality scans — entity
	// lookups via Map(id→entity), the Location-DELETE jsonb scrub, etc —
	// compare against the DB-canonical lowercase form and miss the
	// uppercase JSON value. Use the validated `loc.id` (PG-canonicalized)
	// for all anchor JSON writes.
	if (typeof locationId === 'string') {
		if (!isUuid(locationId)) error(400, 'Choose a location from this story.');
		// codex PR review iter 7: the prior validation accepted any user-
		// owned entity. Post-T6 the anchor JSON locationId is a free-form
		// string with no FK and no type discriminator; without an explicit
		// type check, a client could persist a Character or Act id here,
		// then delete that entity, leaving the canonical baseline with a
		// stale UUID the Location-DELETE scrub (which only fires for
		// type='Location') will never clear.
		const [loc] = await db
			.select({ id: entities.id })
			.from(entities)
			.where(
				and(
					eq(entities.id, locationId),
					eq(entities.storyId, storyId),
					eq(entities.type, 'Location')
				)
			);
		if (!loc) error(400, 'Location not found');
		resolvedLocationId = loc.id;
	}

	// Slice 2 D2 PR-C (T6): map_regions is dropped. Region identity is
	// minted client-side as a UUID and lives only in anchor JSON. The
	// transaction protects the part_of edge from a region "creation"
	// that fails after the anchor write — if ensurePartOf rejects on
	// cycle/single-parent, the anchor mutation rolls back.
	const newRegionId = draftId?.toLowerCase() ?? crypto.randomUUID();

	let created: { id: string; mapId: string; locationId: string | null; polygon: number[][] };
	try {
		created = await db.transaction(async (tx) => {
			if (resolvedLocationId) await lockLocationHierarchy(tx, storyId);
			if (draftId) {
				// Serialize retries before inspecting the canonical outline. Replaying
				// fanOutRegionAdd would reset owners on later snapshots to Neutral.
				const [locked] = await tx.select({ id: worldMaps.id }).from(worldMaps)
					.where(and(eq(worldMaps.id, map.id), eq(worldMaps.storyId, storyId))).for('update');
				if (!locked) error(404, 'Map not found');
				const saved = (await readBaselineRegionsForStory(tx, storyId, map.id))
					.find((region) => region.id === newRegionId);
				if (saved) {
					if (saved.locationId !== resolvedLocationId || JSON.stringify(saved.polygon) !== JSON.stringify(polygon)) {
						error(409, 'This region was already saved with different details. Reopen it to edit.');
					}
					return saved;
				}
			}
			// Slice 2 D1: ensure the user has a Neutral faction before the
			// region's anchor entry needs to reference one. Idempotent.
			const neutralFactionId = await ensureNeutralFaction(tx, storyId);
			if (resolvedLocationId) {
				const [current] = await tx.select({ locationId: worldMaps.locationId }).from(worldMaps)
					.where(and(eq(worldMaps.id, map.id), eq(worldMaps.storyId, storyId)));
				if (!current) error(404, 'Map not found');
				await ensurePartOf(tx, storyId, resolvedLocationId, current.locationId);
			}
			await fanOutRegionAdd(tx, event.params.id!, storyId, {
				id: newRegionId,
				factionId: neutralFactionId,
				polygon,
				locationId: resolvedLocationId
			});
			return {
				id: newRegionId,
				mapId: event.params.id!,
				locationId: resolvedLocationId,
				polygon
			};
		});
	} catch (err) {
		if (isHttpError(err)) throw err;
		console.error('Could not create map region', err);
		error(500, 'Could not save the region. Please try again.');
	}

	return json(created, { status: 201 });
};
