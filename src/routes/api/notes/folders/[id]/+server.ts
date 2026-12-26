import { json, error } from '@sveltejs/kit';
import { entities } from '$lib/server/db/schema.js';
import { and, eq, sql } from 'drizzle-orm';
import { isFolder } from '../../_folder.server.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import type { RequestHandler } from './$types';

const isFolderFilter = (id: string, storyId: string) =>
	and(
		eq(entities.id, id),
		eq(entities.storyId, storyId),
		eq(entities.type, 'Note'),
		isFolder
	);

export const PATCH: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const body = await event.request.json();
	const { name } = body as { name?: string };

	const [existing] = await db
		.select()
		.from(entities)
		.where(isFolderFilter(event.params.id, storyId));
	if (!existing) error(404, 'Folder not found');

	const updates: Record<string, unknown> = {};
	if (name !== undefined) {
		if (typeof name !== 'string') error(400, 'Name must be text');
		updates.name = name.trim();
	}

	if (Object.keys(updates).length === 0) return json(existing);

	const [updated] = await db
		.update(entities)
		.set(updates)
		.where(and(eq(entities.id, event.params.id), eq(entities.storyId, storyId)))
		.returning();

	return json(updated);
};

// Follow the same parent links as the database cascade, including children of
// ordinary notes. UNION also terminates if old rows form a cycle.
function subtree(id: string, storyId: string) {
	return sql`${entities.id} in (
		with recursive tree(id) as (
			select ${entities.id} from ${entities} where ${isFolderFilter(id, storyId)}
			union
			select child.id from ${entities} child join tree on child.parent_id = tree.id
			where child.user_id = ${storyId}
		) select id from tree
	)`;
}

async function preview(db: Pick<App.Locals['db'], 'select'>, id: string, storyId: string) {
	// Preserve microseconds rather than round-tripping the timestamp through a JS Date.
	const rows = await db.select({
		id: entities.id, type: entities.type, folder: isFolder,
		revision: sql<string>`extract(epoch from ${entities.updatedAt})::text`
	})
		.from(entities).where(subtree(id, storyId)).orderBy(entities.id);
	if (!rows.length) error(404, 'Folder not found');
	const result = { notes: [] as string[], folders: [] as string[], others: [] as string[], revisions: [] as string[] };
	for (const row of rows) {
		if (row.id === id) continue;
		if (row.type !== 'Note') result.others.push(row.id);
		else if (row.folder) result.folders.push(row.id);
		else {
			result.notes.push(row.id);
			result.revisions.push(row.revision);
		}
	}
	return result;
}

export const GET: RequestHandler = async (event) => {
	const storyId = await getStoryId(event);
	return json(await preview(event.locals.db, event.params.id, storyId), { headers: { 'Cache-Control': 'no-store' } });
};

export const DELETE: RequestHandler = async (event) => {
	const storyId = await getStoryId(event);
	const { id } = event.params;
	// Older clients send no body. New ones confirm membership and note revisions.
	const expected = event.request.body ? await event.request.json() : undefined;
	await event.locals.db.transaction(async (tx) => {
		if (expected !== undefined) {
			await tx.select({ id: entities.id }).from(entities).where(subtree(id, storyId)).for('update');
			const current = await preview(tx, id, storyId);
			if (JSON.stringify(current) !== JSON.stringify(expected)) error(409, 'Folder contents changed');
		}
		const [removed] = await tx.delete(entities).where(isFolderFilter(id, storyId)).returning();
		if (!removed) error(404, 'Folder not found');
	});
	return json({ ok: true });
};
