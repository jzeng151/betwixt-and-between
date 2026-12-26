import { error } from '@sveltejs/kit';
import { and, eq, inArray } from 'drizzle-orm';
import { entities, stories, type EntityType } from '$lib/server/db/schema.js';
import {
	type Db, recomputeAllIntervals, recomputeIntervalsForAct, snapshotActOrdering,
	chunked, BULK_UPDATE_CHUNK
} from '$lib/server/intervals.js';
import { prepareSceneEdit, reserveTimelineSlot } from '$lib/server/intervals/crud.js';
import { validateParents } from './input.server.js';

// Serialize structural changes even when there are no siblings to lock yet.
export async function lockStory(tx: Db, storyId: string) {
	const [story] = await tx.select({ id: stories.id }).from(stories)
		.where(eq(stories.id, storyId)).for('update');
	if (!story) error(404, 'Story not found');
}

type NewEntity = {
	type: EntityType;
	name: string;
	parentId?: string | null;
	position?: number | null;
	data?: Record<string, unknown>;
};

/** A single draft may already exist; in that case the caller checks the replay. */
export async function insertEntities(tx: Db, storyId: string, items: NewEntity[], draftId?: string) {
	const hasActs = items.some(item => item.type === 'Act');
	if (hasActs || items.some(item => item.type === 'Scene')) await lockStory(tx, storyId);
	await validateParents(tx, storyId, items);
	// Map anchors and events need the order from before the first insertion.
	const snapshot = hasActs ? await snapshotActOrdering(tx, storyId) : undefined;
	const affectedActs = [...new Set(items.flatMap(item =>
		item.type === 'Scene' && item.parentId ? [item.parentId.toLowerCase()] : []
	))];
	const resolveOverlaps = affectedActs.length ? await prepareSceneEdit(tx, storyId, affectedActs, { kind: 'insert' }) : undefined;
	const rows: (typeof entities.$inferSelect)[] = [];
	let shiftedActs = false;
	let refresh = false;
	for (const item of items) {
		const parentId = item.parentId?.toLowerCase() ?? null;
		let position = item.position ?? null;
		if (item.type === 'Act' || item.type === 'Scene') {
			const slot = await reserveTimelineSlot(tx, storyId, parentId, position);
			position = slot.position;
			// Even appending can reorder older siblings tied on position and creation time.
			if (item.type === 'Act' && (slot.renumbered || position < slot.count)) shiftedActs = true;
			if (rows.length && position < slot.count) refresh = true;
		}
		const insert = tx.insert(entities).values({
			id: draftId, storyId, type: item.type, name: item.name.trim(),
			data: item.data ?? {}, parentId, position
		});
		const [row] = await (draftId ? insert.onConflictDoNothing({ target: entities.id }) : insert).returning();
		if (row) rows.push(row);
	}
	if (shiftedActs) {
		await recomputeAllIntervals(tx, storyId, snapshot);
	} else {
		for (const actId of affectedActs) await recomputeIntervalsForAct(tx, actId, storyId);
	}
	await resolveOverlaps?.();
	// Later insertions can shift earlier results. Keep the response in input order.
	if (refresh) {
		for (const group of chunked(rows, BULK_UPDATE_CHUNK)) {
			const saved = await tx.select().from(entities).where(and(
				eq(entities.storyId, storyId), inArray(entities.id, group.map(r => r.id))
			));
			const byId = new Map(saved.map(r => [r.id, r]));
			for (const row of group) Object.assign(row, byId.get(row.id));
		}
	}
	return rows;
}
