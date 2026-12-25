import { json, error } from '@sveltejs/kit';
import { entities, EntityType, relationships } from '$lib/server/db/schema.js';
import { insertEntities } from './create.server.js';
import { validateFields } from './input.server.js';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isUuid } from '$lib/server/validation.js';
import { isExclusionViolation, isUniqueViolation } from '$lib/server/pg-errors.js';
import {
	validateStyleInData,
	validateEntityDataSize,
	validateNoteDataSize
} from '$lib/server/style-validation.js';
import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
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
		if (name.includes('\0') || note.body.includes('\0')) {
			error(400, 'A note contains a null character. Remove it and try again.');
		}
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
	validateFields(body);

	const draftNotes = parseDraftNotes(body);
	const draftId: unknown = body.draftId;
	if (draftId !== undefined && (type !== 'Character' || !isUuid(draftId))) {
		error(400, 'draftId must be a UUID for a Character draft');
	}

	let created: typeof entities.$inferSelect;
	let replayed = false;
	try {
		created = await db.transaction(async (tx) => {
			let [row] = await insertEntities(tx, storyId, [{ type, name, data, parentId, position }], draftId);
			let pending = draftNotes;
			if (!row) {
				// A lost response can leave the editor open. Lock the saved character
				// and its notes before deciding whether this is still the original save.
				const where = and(eq(entities.id, draftId!), eq(entities.storyId, storyId), eq(entities.type, 'Character'));
				const [saved] = await tx.select({
					character: entities,
					sameData: sql<boolean>`${entities.data} = ${JSON.stringify(data ?? {})}::jsonb`,
					untouched: sql<boolean>`${entities.createdAt} = ${entities.updatedAt}`,
					created: sql<string>`${entities.createdAt}::text`
				}).from(entities).where(where).for('update');
				if (!saved) error(409, 'Character draft ID unavailable');
				const existing = saved.character;
				const notes = await tx.select({
					id: entities.id, name: entities.name, data: entities.data,
					// now() is shared by the whole original transaction. Compare at
					// database precision, not the millisecond precision of a JS Date.
					untouched: sql<boolean>`${entities.createdAt} = ${entities.updatedAt}
						AND ${entities.createdAt} = ${saved.created}::timestamptz`
				}).from(relationships).innerJoin(entities, eq(entities.id, relationships.fromId))
					.where(and(
						eq(relationships.storyId, storyId), eq(relationships.type, 'note_of'),
						eq(relationships.toId, existing.id), eq(entities.storyId, storyId), eq(entities.type, 'Note')
					)).orderBy(entities.id).limit(MAX_DRAFT_NOTES + 1).for('update');

				// The editor sends no note IDs. Match unchanged pairs first, including
				// repeated notes. Omitted notes are not a request to remove anything.
				const unmatched = body.notes === undefined ? [] : [...notes];
				pending = draftNotes.filter(note => {
					const i = unmatched.findIndex(n => n.name === note.name && n.data.body === note.body);
					if (i < 0) return true;
					unmatched.splice(i, 1);
					return false;
				});
				replayed = true;
				const sameLocation = existing.position === (position ?? null) && existing.parentId === (parentId?.toLowerCase() ?? null);
				if (sameLocation && (data === undefined || saved.sameData) && existing.name === name.trim() && !pending.length && !unmatched.length) {
					return existing;
				}
				const conflict = 'This character or its notes changed after the first save. Open the saved character to review your changes.';
				if (!sameLocation || !saved.untouched || notes.length > MAX_DRAFT_NOTES || notes.some(n => !n.untouched)) {
					error(409, conflict);
				}
				if (unmatched.length) {
					const ids = unmatched.map(n => n.id);
					const [shared] = await tx.select({ id: relationships.id }).from(relationships).where(and(
						eq(relationships.storyId, storyId), or(inArray(relationships.toId, ids),
							and(inArray(relationships.fromId, ids), ne(relationships.toId, existing.id)))
					)).limit(1);
					const [child] = await tx.select({ id: entities.id }).from(entities).where(and(
						eq(entities.storyId, storyId), inArray(entities.parentId, ids)
					)).limit(1);
					if (shared || child) error(409, conflict);
				}
				[row] = await tx.update(entities).set({ name: name.trim(), data }).where(where).returning();
				for (const note of unmatched) {
					const target = and(eq(entities.storyId, storyId), eq(entities.id, note.id));
					const sameName = pending.findIndex(n => n.name === note.name);
					const [replacement] = pending.splice(Math.max(0, sameName), 1);
					if (!replacement) await tx.delete(entities).where(target);
					else await tx.update(entities).set({ name: replacement.name, data: { body: replacement.body } }).where(target);
				}
			}

			if (pending.length) {
				const notes = pending.map(({ name, body }) => ({
					id: crypto.randomUUID(), storyId, type: 'Note' as const, name, data: { body }
				}));
				await tx.insert(entities).values(notes);
				await tx.insert(relationships).values(notes.map(({ id }) => ({
					storyId, type: 'note_of' as const, fromId: id, toId: row.id
				})));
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
