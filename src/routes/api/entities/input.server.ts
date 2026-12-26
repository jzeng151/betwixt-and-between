import { error } from '@sveltejs/kit';
import { and, eq, inArray } from 'drizzle-orm';
import { entities, type EntityType } from '$lib/server/db/schema.js';
import type { Db } from '$lib/server/intervals.js';
import { isUuid } from '$lib/server/validation.js';

export function validateFields({ name, position, parentId, data }: Record<string, unknown>) {
	if (typeof name === 'string' && name.includes('\0')) {
		error(400, 'The name contains a null character. Remove it and try again.');
	}
	if (position != null && (typeof position !== 'number' || !Number.isInteger(position) ||
		position < -2147483648 || position > 2147483647)) {
		error(400, 'Position must be a whole number between -2147483648 and 2147483647.');
	}
	if (data === null) error(400, 'Data cannot be null. Use an empty object instead.');
	if (parentId != null && !isUuid(parentId)) error(400, 'Invalid parent ID. Choose a parent again.');
}

export async function validateParents(
	db: Db, storyId: string, items: { type: EntityType; parentId?: string | null }[]
) {
	const ids = new Set<string>();
	for (const { type, parentId } of items) {
		if (type === 'Act' && parentId) error(400, 'An act cannot have a parent.');
		if (type === 'Scene' && !parentId) error(400, 'Choose an act for the scene.');
		if (parentId) ids.add(parentId.toLowerCase());
	}
	if (!ids.size) return;
	const parents = await db.select({ id: entities.id, type: entities.type, parentId: entities.parentId })
		.from(entities).where(and(eq(entities.storyId, storyId), inArray(entities.id, [...ids])));
	if (parents.length !== ids.size) error(400, 'Parent not found in this story. Choose another parent.');
	const acts = new Set(parents.filter(p => p.type === 'Act' && !p.parentId).map(p => p.id));
	for (const { type, parentId } of items) {
		if (type === 'Scene' && parentId && !acts.has(parentId.toLowerCase())) {
			error(400, 'Scenes must belong to an act. Choose an act for the scene.');
		}
	}
}
