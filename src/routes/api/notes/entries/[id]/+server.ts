import { json, error } from '@sveltejs/kit';
import { entities } from '$lib/server/db/schema.js';
import { and, eq, not, sql } from 'drizzle-orm';
import { isFolder } from '../../_folder.server.js';
import { getStoryId, assertParentOwned } from '$lib/server/auth-gate.js';
import { validateNoteDataSize } from '$lib/server/style-validation.js';
import type { RequestHandler } from './$types';

const isEntryFilter = (id: string, storyId: string) =>
	and(
		eq(entities.id, id),
		eq(entities.storyId, storyId),
		eq(entities.type, 'Note'),
		not(isFolder)
	);

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const [row] = await db.select().from(entities).where(isEntryFilter(event.params.id, storyId));
	if (!row) error(404, 'Entry not found');
	return json(row);
};

export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const body = await event.request.json();
	const { name, body: noteBody, expectedName, expectedBody, folderId } = body as {
		expectedName?: string;
		expectedBody?: string;
		name?: string;
		body?: string;
		folderId?: string | null;
	};

	const [existing] = await db.select().from(entities).where(isEntryFilter(event.params.id, storyId));
	if (!existing) error(404, 'Entry not found');

	const updates: Record<string, unknown> = {};
	if (name !== undefined) {
		if (typeof name !== 'string') error(400, 'Name must be text');
		if (expectedName !== undefined && typeof expectedName !== 'string') error(400, 'Expected name must be text');
		updates.name = name.trim();
	}
	if (noteBody !== undefined) {
		if (typeof noteBody !== 'string') error(400, 'Note body must be text');
		if (expectedBody !== undefined && typeof expectedBody !== 'string') error(400, 'Expected body must be text');
		const data = (existing.data as Record<string, unknown>) ?? {};
		const merged = { ...data, body: noteBody };
		validateNoteDataSize(merged, 'note.body');
		updates.data = merged;
	}
	if (folderId !== undefined) {
		await assertParentOwned(db, storyId, folderId);
		updates.parentId = folderId;
	}

	if (Object.keys(updates).length === 0) return json(existing);

	const [updated] = await db
		.update(entities)
		.set(updates)
		.where(and(
			isEntryFilter(event.params.id, storyId),
			// Compare at write time. A retry of text already saved is safe too.
			name !== undefined && expectedName !== undefined
				? sql`${entities.name} in (${expectedName}, ${name.trim()})`
				: undefined,
			noteBody !== undefined && expectedBody !== undefined
				? sql`coalesce(${entities.data}->>'body', '') in (${expectedBody}, ${noteBody})`
				: undefined
		))
		.returning();

	if (!updated) {
		const [current] = await db.select().from(entities).where(isEntryFilter(event.params.id, storyId));
		if (!current) error(404, 'Entry not found');
		return json(current, { status: 409 });
	}
	return json(updated);
};

export const DELETE: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const [existing] = await db
		.select({ id: entities.id })
		.from(entities)
		.where(isEntryFilter(event.params.id, storyId));
	if (!existing) error(404, 'Entry not found');

	await db
		.delete(entities)
		.where(and(eq(entities.id, event.params.id), eq(entities.storyId, storyId)));
	return json({ ok: true });
};
