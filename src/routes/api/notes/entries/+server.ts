import { json, error } from '@sveltejs/kit';
import { entities } from '$lib/server/db/schema.js';
import { and, eq, not } from 'drizzle-orm';
import { isFolder } from '../_folder.server.js';
import { getStoryId, assertParentOwned } from '$lib/server/auth-gate.js';
import { validateNoteDataSize } from '$lib/server/style-validation.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const folderId = event.url.searchParams.get('folderId');

	const conditions = [
		eq(entities.storyId, storyId),
		eq(entities.type, 'Note'),
		not(isFolder)
	];

	if (folderId) {
		conditions.push(eq(entities.parentId, folderId));
	}

	const rows = await db
		.select()
		.from(entities)
		.where(and(...conditions))
		.orderBy(entities.position);

	return json(rows);
};

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const body = await event.request.json();
	const { name, body: noteBody, parentId, position } = body as {
		name?: string;
		body?: string;
		parentId?: string | null;
		position?: number | null;
	};

	if (!name || typeof name !== 'string' || name.trim() === '') {
		error(400, 'Name is required');
	}

	if (noteBody !== undefined && typeof noteBody !== 'string') error(400, 'Note body must be text');
	const noteData = { body: noteBody ?? '' };
	validateNoteDataSize(noteData, 'note.body');

	await assertParentOwned(db, storyId, parentId ?? null);

	const [created] = await db
		.insert(entities)
		.values({
			storyId,
			type: 'Note',
			name: name.trim(),
			data: noteData,
			parentId: parentId ?? null,
			position: position ?? null
		})
		.returning();

	return json(created, { status: 201 });
};
