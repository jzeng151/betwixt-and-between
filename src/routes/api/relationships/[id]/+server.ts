import { json, error } from '@sveltejs/kit';
import { relationships, entities, RelationshipType } from '$lib/server/db/schema.js';
import { and, eq, inArray } from 'drizzle-orm';
import { readJson } from '$lib/server/read-json.js';
import { isPgError } from '$lib/server/pg-errors.js';
import { isUuid } from '$lib/server/validation.js';
import { allowsRelationship } from '$lib/features/graph/edge-policy.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import { resolveRelationshipBounds } from '$lib/server/intervals.js';
import { assertPartOfInvariants } from '$lib/server/location-hierarchy.js';
import type { RequestHandler } from './$types';

export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid relationship ID.');
	const [rel] = await db
		.select()
		.from(relationships)
		.where(and(eq(relationships.id, event.params.id), eq(relationships.storyId, storyId)));
	if (!rel) error(404, 'Relationship not found');

	const body = (await readJson(event)) as Partial<typeof rel>;
	const {
		type,
		label,
		startActId,
		startSceneId,
		endActId,
		endSceneId,
		revealedAtPosition
	} = body;

	if (revealedAtPosition != null && !Number.isFinite(revealedAtPosition)) {
		error(400, 'Use a number for the reveal position or leave it blank.');
	}
	if (type !== undefined && !RelationshipType.includes(type)) {
		error(400, 'Choose a valid relationship type.');
	}
	// The edit dialog also sends the existing type when only the label changes.
	if (type !== undefined && type !== rel.type) {
		const endpoints = await db
			.select({ id: entities.id, type: entities.type })
			.from(entities)
			.where(and(eq(entities.storyId, storyId), inArray(entities.id, [rel.fromId, rel.toId])));
		const from = endpoints.find(row => row.id === rel.fromId);
		const to = endpoints.find(row => row.id === rel.toId);
		if (!from || !to || !allowsRelationship(type, from.type, to.type)) {
			error(400, 'Choose a relationship that fits these two items.');
		}
		if (type === 'part_of') {
			await assertPartOfInvariants(db, storyId, rel.fromId, rel.toId, rel.id);
		}
	}

	// Merge incoming temporal FKs with existing ones (undefined means keep existing).
	// Scenes are children of acts — clearing an act FK must also clear its scene FK.
	const mergedStartActId = startActId !== undefined ? (startActId ?? null) : rel.startActId;
	const mergedStartSceneId =
		mergedStartActId === null
			? null
			: startSceneId !== undefined
				? (startSceneId ?? null)
				: rel.startSceneId;
	const mergedEndActId = endActId !== undefined ? (endActId ?? null) : rel.endActId;
	const mergedEndSceneId =
		mergedEndActId === null
			? null
			: endSceneId !== undefined
				? (endSceneId ?? null)
				: rel.endSceneId;

	let startPosition: number | null = rel.startPosition;
	let endPosition: number | null = rel.endPosition;

	const temporalChanged =
		startActId !== undefined ||
		startSceneId !== undefined ||
		endActId !== undefined ||
		endSceneId !== undefined;

	if (temporalChanged) {
		if ([mergedStartActId, mergedStartSceneId, mergedEndActId, mergedEndSceneId]
			.some(id => id != null && !isUuid(id))) {
			error(400, 'Choose a valid act or scene.');
		}
		try {
			const bounds = await resolveRelationshipBounds(
				db,
				{
					startActId: mergedStartActId,
					startSceneId: mergedStartSceneId,
					endActId: mergedEndActId,
					endSceneId: mergedEndSceneId
				},
				storyId
			);
			startPosition = bounds.startPosition;
			endPosition = bounds.endPosition;
		} catch (err) {
			if (isPgError(err)) throw err;
			error(400, 'Choose a valid start and end for this relationship.');
		}
	}

	const patch: Partial<typeof rel> = {
		startActId: mergedStartActId,
		startSceneId: mergedStartSceneId,
		endActId: mergedEndActId,
		endSceneId: mergedEndSceneId,
		startPosition,
		endPosition
	};
	if (type !== undefined) patch.type = type;
	if (label !== undefined) patch.label = label ?? null;
	if (revealedAtPosition !== undefined) patch.revealedAtPosition = revealedAtPosition ?? null;

	let updated;
	try {
		[updated] = await db
			.update(relationships)
			.set(patch)
			.where(and(eq(relationships.id, event.params.id), eq(relationships.storyId, storyId)))
			.returning();
	} catch (err) {
		const code = (err as { code?: string }).code ?? '';
		const causeCode = (err as { cause?: { code?: string } }).cause?.code ?? '';
		const msg = `${(err as Error).message ?? ''} ${(err as { cause?: { message?: string } }).cause?.message ?? ''}`;
		if (
			code === '23505' ||
			causeCode === '23505' ||
			msg.includes('relationships_one_part_of_parent')
		) {
			if (msg.includes('relationships_one_part_of_parent')) {
				error(409, 'This location already has a parent — remove the existing part_of edge first');
			}
			error(409, 'A relationship with these temporal bounds already exists');
		}
		throw err;
	}

	if (!updated) error(404, 'Relationship not found');
	return json(updated);
};

export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid relationship ID.');
	const [deleted] = await db
		.delete(relationships)
		.where(and(eq(relationships.id, event.params.id), eq(relationships.storyId, storyId)))
		.returning();
	if (!deleted) error(404, 'Relationship not found');
	return new Response(null, { status: 204 });
};
