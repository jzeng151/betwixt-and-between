import { protectMapEndOnAppend } from '$lib/server/intervals/recompute.js';
import { json, error } from '@sveltejs/kit';
import { entities, EntityType, relationships } from '$lib/server/db/schema.js';
import { getStoryId, assertParentOwned } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isUuid } from '$lib/server/validation.js';
import { isExclusionViolation, isUniqueViolation } from '$lib/server/pg-errors.js';
import {
	validateStyleInData,
	validateEntityDataSize,
	validateNoteDataSize
} from '$lib/server/style-validation.js';
import {
	recomputeAllIntervals,
	recomputeIntervalsForAct,
	snapshotActOrdering
} from '$lib/server/intervals.js';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { RequestHandler } from './$types';

const MAX_DRAFT_NOTES = 32;
const MAX_DRAFT_NOTE_NAME_LENGTH = 256;
const MAX_DRAFT_REQUEST_BYTES = 1024 * 1024;

function parseDraftNotes(payload: Record<string, unknown>): { name: string; body: string }[] {
	const notes = payload.notes;
	if (notes === undefined) return [];
	if (payload.type !== 'Character') error(400, 'notes are only supported when creating a Character');
	if (!Array.isArray(notes)) error(400, 'notes must be an array');
	if (notes.length > MAX_DRAFT_NOTES) {
		error(400, `notes cannot contain more than ${MAX_DRAFT_NOTES} entries`);
	}

	// Limit the whole parsed draft, not just each individual note's jsonb column.
	const serialized = JSON.stringify(payload);
	if (
		serialized.length > MAX_DRAFT_REQUEST_BYTES ||
		new TextEncoder().encode(serialized).length > MAX_DRAFT_REQUEST_BYTES
	) {
		error(400, `Character draft exceeds ${MAX_DRAFT_REQUEST_BYTES} bytes`);
	}
	return notes.map((note, i) => {
		if (!note || typeof note !== 'object' || Array.isArray(note)) {
			error(400, `notes[${i}] must be an object`);
		}
		const name = typeof note.name === 'string' ? note.name.trim() : '';
		if (!name) error(400, `notes[${i}].name is required`);
		if (name.length > MAX_DRAFT_NOTE_NAME_LENGTH) {
			error(400, `notes[${i}].name exceeds ${MAX_DRAFT_NOTE_NAME_LENGTH} characters`);
		}
		if (typeof note.body !== 'string') error(400, `notes[${i}].body must be a string`);
		validateNoteDataSize({ body: note.body }, `notes[${i}].body`);
		return { name, body: note.body };
	});
}

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const rows = await db
		.select()
		.from(entities)
		.where(eq(entities.storyId, storyId))
		.orderBy(desc(entities.createdAt));
	return json(rows);
};

/**
 * Create an entity. For Acts inserted with a position less than the current
 * act count, sibling acts at position >= N are bumped by +1 (insert-between
 * cascade per D1/Issue 1A) and intervals are recomputed.
 *
 * For Scenes added to an Act, recomputes interval positions for the parent
 * act (m changed → scene-anchored intervals shift).
 * A Character's optional draft notes are attached with Note → Character edges
 * in the same transaction. Only the Character is returned.
 */
export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const body = (await readJson(event)) as any;
	const { type, name, data, parentId, position } = body;

	// Slice 3 T24 — validate data.style on create.
	validateStyleInData(data, 'entity.data');
	// Notes store long-form `body` in entities.data, so they get the roomier note
	// cap — parity with /api/notes/entries (else a 16KB–256KB Note valid through
	// the notes route is rejected through this generic create). type is validated
	// below; a non-Note bad type still hits the generic cap then the 400.
	if (type === 'Note') {
		validateNoteDataSize(data, 'entity.data');
	} else {
		validateEntityDataSize(data, 'entity.data');
	}

	if (!type || !EntityType.includes(type)) {
		error(400, 'Invalid entity type');
	}
	if (!name || typeof name !== 'string' || name.trim() === '') {
		error(400, 'Name is required');
	}
	// position lands in an integer column and drives the sibling-bump math —
	// a float or NaN here previously surfaced as a PG cast error / 500.
	if (position !== undefined && position !== null && !Number.isInteger(position)) {
		error(400, 'position must be an integer');
	}

	const draftNotes = parseDraftNotes(body);
	const draftId: unknown = body.draftId;
	if (draftId !== undefined && (type !== 'Character' || !isUuid(draftId))) {
		error(400, 'draftId must be a UUID for a Character draft');
	}
	if (typeof parentId === 'string') {
		await assertParentOwned(db, storyId, parentId);
	}

	// Insert-between cascade for Acts wrapped in a transaction so the sibling
	// bump + insert + recompute are atomic. preSnapshot is captured BEFORE the
	// sibling-position UPDATE so map_anchors / map_events can reproject from
	// pre-insert Act indices (Codex P1 on PR #52 commit a9c550f, line 433:
	// insert-between shifts indices identically to a reorder, but the
	// pre-fix POST handler called recomputeAllIntervals WITHOUT a snapshot —
	// anchors/events were silently skipped while intervals were rewritten).
	// storyId in WHERE: critical for multi-tenant isolation.
	let created: typeof entities.$inferSelect;
	let replayed = false;
	try {
		created = await db.transaction(async (tx) => {
			let didActInsertBetween = false;
			let preSnapshot: Awaited<ReturnType<typeof snapshotActOrdering>> | undefined;

			// Insert-between bump for Scenes (2026-06 audit fix). The cascade
			// previously ran for Acts only, so a Scene created at an occupied
			// position left two siblings with equal positions — the createdAt
			// tie-break then placed the new scene AFTER the existing one ("insert
			// at k" landed at k+1) and later reorders shifted the wrong window.
			// No act-ordering snapshot needed: scene positions don't shift any
			// act index.
			if (type === 'Scene' && typeof parentId === 'string' && typeof position === 'number') {
				await tx
					.update(entities)
					.set({
						position: sql`${entities.position} + 1` as unknown as number
					})
					.where(
						and(
							eq(entities.storyId, storyId),
							eq(entities.type, 'Scene'),
							eq(entities.parentId, parentId),
							sql`${entities.position} >= ${position}`
						)
					);
			}

			if (type === 'Act' && parentId == null && typeof position === 'number') {
				const existingAtOrAfter = await tx
					.select({ id: entities.id })
					.from(entities)
					.where(
						and(
							eq(entities.storyId, storyId),
							eq(entities.type, 'Act'),
							isNull(entities.parentId),
							sql`${entities.position} >= ${position}`
						)
					);
				if (existingAtOrAfter.length > 0) {
					didActInsertBetween = true;
					preSnapshot = await snapshotActOrdering(tx, storyId);
					await tx
						.update(entities)
						.set({
							position: sql`${entities.position} + 1` as unknown as number
						})
						.where(
							and(
								eq(entities.storyId, storyId),
								eq(entities.type, 'Act'),
								isNull(entities.parentId),
								sql`${entities.position} >= ${position}`
							)
						);
				}
			}

			if (type === 'Act' && parentId == null && !didActInsertBetween) await protectMapEndOnAppend(tx, storyId);
			const insert = tx
				.insert(entities)
				.values({
					id: draftId,
					storyId,
					type,
					name: name.trim(),
					data: (data ?? {}) as Record<string, unknown>,
					parentId: typeof parentId === 'string' ? parentId : null,
					position: typeof position === 'number' ? position : null
				});
			const [row] = await (draftId ? insert.onConflictDoNothing({ target: entities.id }) : insert).returning();
			if (!row) {
				// A concurrent or unacknowledged save already owns this primary key.
				// Return only a Character from the authorized story; never attach notes twice.
				const [existing] = await tx.select().from(entities).where(and(
					eq(entities.id, draftId!), eq(entities.storyId, storyId), eq(entities.type, 'Character')
				));
				if (!existing) error(409, 'Character draft ID unavailable');
				replayed = true;
				return existing;
			}

			if (draftNotes.length) {
				const notes = draftNotes.map(({ name, body }) => ({
					id: crypto.randomUUID(), storyId, type: 'Note' as const, name, data: { body }
				}));
				await tx.insert(entities).values(notes);
				await tx.insert(relationships).values(notes.map(({ id }) => ({
					storyId, type: 'note_of' as const, fromId: id, toId: row.id
				})));
			}

			if (type === 'Scene' && row.parentId) {
				await recomputeIntervalsForAct(tx, row.parentId, storyId);
			}
			if (didActInsertBetween) {
				await recomputeAllIntervals(tx, storyId, preSnapshot);
			}

			return row;
		});
	} catch (err) {
		// HttpErrors thrown inside the tx (style validation etc.) keep their
		// status; unique violations from the recompute cascade are conflicts,
		// not bad requests (2026-06 audit — parity with the relationships and
		// maps routes' 23505 → 409 translation).
		if ((err as { status?: number }).status) throw err;
		if (isUniqueViolation(err)) {
			error(409, 'The change collides with an existing row (duplicate temporal bounds)');
		}
		if (isExclusionViolation(err)) {
			error(409, 'The change would make two world-map variants for a Location overlap in story-time');
		}
		// Re-throw unmatched errors as an opaque 500 rather than echoing the raw
		// driver/cascade message back to the client (parity with the [id] reorder/
		// delete catches; closes a Postgres-message leak in the 400 fallback).
		throw err;
	}

	return json(created, { status: replayed ? 200 : 201 });
};
