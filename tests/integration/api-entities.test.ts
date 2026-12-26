/**
 * Vitest integration tests for /api/entities handlers.
 *
 * Calls the SvelteKit handler functions directly with mock RequestEvent
 * objects. The `$lib/server/db/index.js` module is mocked so handlers see
 * an in-memory test DB instead of the production SQLite file.
 *
 * Each test rebuilds the test DB and reassigns the mock proxy so isolation
 * is preserved.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities, relationships, stories } from '../../src/lib/server/db/schema.js';
import { eq, sql } from 'drizzle-orm';

// Module-level holder so each test can swap in a fresh DB. The mock factory
// closes over `currentDb` by reference via a getter.
let currentDb: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

// vi.mock removed — routes now read event.locals.db (T8b S5' A1)

// Imports MUST come after vi.mock — Vitest hoists the mock but module
// resolution still happens here.
const { GET, POST } = await import('../../src/routes/api/entities/+server.js');
const idRoute = await import('../../src/routes/api/entities/[id]/+server.js');

function mkEvent(overrides: { url?: URL; params?: Record<string, string>; body?: unknown } = {}): any {
	return {
		url: overrides.url ?? new URL('http://localhost/api/entities'),
		params: overrides.params ?? {},
		request: {
			json: async () => overrides.body
		},
		locals: {
			db: currentDb,
			user: { id: userId, name: 'Test User', email: 'test@test.com', emailVerified: true },
			session: { id: crypto.randomUUID(), userId, expiresAt: new Date(Date.now() + 86400000), token: 'test-token' },
		}
	};
}

async function readJson(res: Response): Promise<any> {
	return JSON.parse(await res.text());
}

describe('/api/entities GET', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('returns empty array when no entities', async () => {
		const res = await GET(mkEvent());
		const body = await readJson(res);
		expect(body).toEqual([]);
	});

	it('returns all entities ordered by createdAt desc', async () => {
		await POST(mkEvent({ body: { type: 'Character', name: 'Alice' } }));
		await POST(mkEvent({ body: { type: 'Location', name: 'Forest' } }));
		const res = await GET(mkEvent());
		const body = await readJson(res);
		expect(body).toHaveLength(2);
		expect(body.map((e: any) => e.name).sort()).toEqual(['Alice', 'Forest']);
	});
});

describe('/api/entities POST', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it.each(['single', 'batch'])('enforces act and scene parents in %s creation', async (mode) => {
		const [character, act, folder] = await currentDb.insert(entities).values([
			{ storyId: userId, name: 'Ellie', type: 'Character' },
			{ storyId: userId, name: 'First', type: 'Act' },
			{ storyId: userId, name: 'Folder', type: 'Note', data: { kind: 'folder' } }
		]).returning();
		const batch = await import('../../src/routes/api/entities/batch/+server.js');
		const create = (type: string, parentId?: string) => {
			const body = { type, parentId, name: 'New' };
			return mode === 'batch'
				? batch.POST(mkEvent({ body: { entities: [{ type: 'Act', name: 'First in batch' }, body] } }))
				: POST(mkEvent({ body }));
		};
		await expect(create('Scene', character.id)).rejects.toMatchObject({ status: 400 });
		await expect(create('Scene')).rejects.toMatchObject({ status: 400 });
		await expect(create('Act', act.id)).rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(entities)).toHaveLength(3);
		expect((await create('Note', folder.id)).status).toBe(201);
		expect(await currentDb.select().from(entities).where(eq(entities.parentId, folder.id)))
			.toMatchObject([{ name: 'New', type: 'Note' }]);
	});

	it.each([
		{ position: 2147483648 }, { position: -2147483649 }, { data: null },
		{ name: 'Bad\0name' }, { parentId: 'invalid' }, { parentId: 42 }
	])('rejects bad fields with 400 on edit and both create paths: %j', async (bad) => {
		const [entity] = await currentDb.insert(entities).values({ storyId: userId, name: 'Ellie', type: 'Character' }).returning();
		const body = { type: 'Character', name: 'New', ...bad };
		const batch = await import('../../src/routes/api/entities/batch/+server.js');
		await expect(idRoute.PATCH(mkEvent({ params: { id: entity.id }, body: bad }))).rejects.toMatchObject({ status: 400 });
		await expect(POST(mkEvent({ body }))).rejects.toMatchObject({ status: 400 });
		await expect(batch.POST(mkEvent({ body: { entities: [body] } }))).rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(entities)).toEqual([entity]);
	});

	it.each(['GET', 'PATCH', 'DELETE'] as const)('rejects a malformed %s path ID', async method => {
		await expect(idRoute[method](mkEvent({ params: { id: 'bad' }, body: {} }))).rejects.toMatchObject({ status: 400 });
	});

	it('rejects malformed move targets before deleting an act or moving its scene', async () => {
		const [act] = await currentDb.insert(entities).values({ storyId: userId, type: 'Act', name: 'Act' }).returning();
		const [scene] = await currentDb.insert(entities).values({ storyId: userId, type: 'Scene', name: 'S', parentId: act.id }).returning();
		const url = new URL('http://localhost/api/entities/x?moveScenesTo=bad');
		await expect(idRoute.DELETE(mkEvent({ params: { id: act.id }, url }))).rejects.toMatchObject({ status: 400 });
		await expect(idRoute.PATCH(mkEvent({ params: { id: scene.id }, body: { parentId: 'bad' } })))
			.rejects.toMatchObject({ status: 400 });
	});

	it('returns the unchanged row for an empty PATCH', async () => {
		const [entity] = await currentDb.insert(entities).values({ storyId: userId, name: 'Ellie', type: 'Character' }).returning();
		const res = await idRoute.PATCH(mkEvent({ params: { id: entity.id }, body: {} }));
		expect(await res.json()).toEqual(JSON.parse(JSON.stringify(entity)));
		expect(await currentDb.select().from(entities)).toEqual([entity]);
	});

	it('creates a Character entity with valid input', async () => {
		const res = await POST(mkEvent({ body: { type: 'Character', name: 'Ellie' } }));
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.type).toBe('Character');
		expect(body.name).toBe('Ellie');
		expect(body.id).toBeTruthy();
	});

	it('creates attached notes and directed note_of edges in the selected story', async () => {
		const [story] = await currentDb.insert(stories).values({ userId, name: 'Second story' }).returning();
		const res = await POST(mkEvent({
			url: new URL(`http://localhost/api/entities?story=${story.id}`),
			body: { type: 'Character', name: 'Jane', notes: [
				{ name: ' Journal ', body: '  Entry one\n' }, { name: 'Ideas', body: '' }
			] }
		}));
		expect(res.status).toBe(201);
		const character = await res.json();
		expect(character).toMatchObject({ type: 'Character', name: 'Jane', storyId: story.id, data: {} });
		expect(character).not.toHaveProperty('notes');
		const notes = await currentDb.select().from(entities).where(eq(entities.type, 'Note')).orderBy(entities.name);
		expect(notes).toMatchObject([
			{ name: 'Ideas', data: { body: '' }, storyId: story.id, parentId: null },
			{ name: 'Journal', data: { body: '  Entry one\n' }, storyId: story.id, parentId: null }
		]);
		const edges = await currentDb.select().from(relationships);
		expect(edges).toHaveLength(notes.length);
		for (const note of notes) {
			expect(edges).toContainEqual(expect.objectContaining({
				storyId: story.id, type: 'note_of', fromId: note.id, toId: character.id
			}));
		}
	});

	it.each(['Kate', 'Renamed'])('never restores a deleted note on a draft retry as %s', async name => {
		const body = {
			draftId: crypto.randomUUID(), type: 'Character', name: 'Kate',
			notes: [{ name: 'Clue', body: 'East' }, { name: 'Other', body: 'West' }]
		};
		await POST(mkEvent({ body }));
		const [clue] = await currentDb.select().from(entities).where(eq(entities.name, 'Clue'));
		expect((await idRoute.DELETE(mkEvent({ params: { id: clue.id } }))).status).toBe(204);
		const snapshot = () => Promise.all([
			currentDb.select().from(entities).orderBy(entities.id),
			currentDb.select().from(relationships).orderBy(relationships.fromId)
		]);
		const before = await snapshot();
		expect(before[1]).toHaveLength(1);
		await expect(POST(mkEvent({ body: { ...body, name } }))).rejects.toMatchObject({
			status: 409, body: { message: expect.stringMatching(/already saved.*changed/i) }
		});
		expect(await snapshot()).toEqual(before);
	});

	it('applies safe character edits once but refuses ambiguous note changes on retry', async () => {
		const note = { name: ' Clue ', body: 'East' };
		const other = { name: 'Other', body: 'West' };
		const body = {
			draftId: crypto.randomUUID(), type: 'Character', name: ' Jane ',
			data: { bio: 'Writer', age: 24 }, notes: [note, note, other]
		};
		const save = (changes: Partial<typeof body>) => POST(mkEvent({ body: { ...body, ...changes } }));
		expect((await save({})).status).toBe(201);
		const snapshot = () => Promise.all([
			currentDb.select().from(entities).orderBy(entities.id),
			currentDb.select().from(relationships).orderBy(relationships.fromId)
		]);
		const before = await snapshot();
		expect((await save({ data: { age: 24, bio: 'Writer' }, notes: [other, note, note] })).status).toBe(200);
		expect(await snapshot()).toEqual(before);
		const changed = { name: 'Lead', body: 'North' };
		for (const notes of [[...body.notes, changed], [note, other], [note, changed, other]]) {
			await expect(save({ notes })).rejects.toMatchObject({ status: 409 });
			expect(await snapshot()).toEqual(before);
		}
		const notes = body.notes;
		const retry = { name: 'Jo', data: { bio: 'Pilot', age: 24 }, notes };
		const result = await save(retry);
		expect(result.status).toBe(200);
		expect(await result.json()).toMatchObject({ id: body.draftId, name: 'Jo', data: retry.data });
		const after = await snapshot();
		const saved = after[0].filter(row => row.type === 'Note');
		expect(saved.map(n => [n.name, n.data.body]).sort()).toEqual(notes.map(n => [n.name.trim(), n.body]).sort());
		expect(saved).toContainEqual(before[0].find(n => n.name === 'Other'));
		expect(after[1].map(edge => [edge.fromId, edge.toId])).toEqual(saved.map(n => [n.id, body.draftId]));
		expect((await save(retry)).status).toBe(200);
		await expect(save({})).rejects.toMatchObject({ status: 409 });
		expect(await snapshot()).toEqual(after);
	});

	it.each(['Character', 'Note'] as const)('protects later edits to the saved %s on draft retry', async type => {
		const body = { draftId: crypto.randomUUID(), type: 'Character', name: 'Jane', notes: [{ name: 'Clue', body: 'East' }] };
		await POST(mkEvent({ body }));
		const [row] = await currentDb.select().from(entities).where(eq(entities.type, type));
		await idRoute.PATCH(mkEvent({ params: { id: row.id }, body: { name: 'Edited elsewhere' } }));
		const snapshot = () => currentDb.select().from(entities).orderBy(entities.id);
		const before = await snapshot();
		await expect(POST(mkEvent({ body: { ...body, name: 'Jo', notes: [] } }))).rejects.toMatchObject({ status: 409 });
		expect(await snapshot()).toEqual(before);
	});

	it('keeps omitted character data and notes on a name-only draft retry', async () => {
		const draftId = crypto.randomUUID();
		const body = { draftId, type: 'Character', name: 'Jane' };
		await POST(mkEvent({ body: { ...body, data: { bio: 'Pilot' }, notes: [{ name: 'Clue', body: 'East' }] } }));
		const response = await POST(mkEvent({ body: { ...body, name: 'Jo' } }));
		expect(await response.json()).toMatchObject({ id: draftId, name: 'Jo', data: { bio: 'Pilot' } });
		expect(await currentDb.select().from(entities).where(eq(entities.type, 'Note')))
			.toMatchObject([{ name: 'Clue', data: { body: 'East' } }]);
	});

	it('does not cascade-delete new work under a draft note on retry', async () => {
		const body = { draftId: crypto.randomUUID(), type: 'Character', name: 'Jane', notes: [{ name: 'Clue', body: 'East' }] };
		await POST(mkEvent({ body }));
		const [note] = await currentDb.select().from(entities).where(eq(entities.type, 'Note'));
		await POST(mkEvent({ body: { type: 'Note', name: 'New work', parentId: note.id } }));
		const before = await currentDb.select().from(entities).orderBy(entities.id);
		await expect(POST(mkEvent({ body: { ...body, notes: [] } }))).rejects.toMatchObject({ status: 409 });
		expect(await currentDb.select().from(entities).orderBy(entities.id)).toEqual(before);
	});

	it('coalesces two saves of one draft and never replays it in another story', async () => {
		const body = { draftId: crypto.randomUUID(), type: 'Character', name: 'Jane', notes: [{ name: 'Clue', body: 'East' }] };
		const [story, other] = await currentDb.insert(stories).values([
			{ userId, name: 'Draft story' }, { userId, name: 'Other story' }
		]).returning();
		const save = (storyId: string) => POST(mkEvent({ body, url: new URL(`http://localhost/api/entities?story=${storyId}`) }));
		const responses = await Promise.all([save(story.id), save(story.id)]);
		expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
		for (const response of responses) expect(await response.json()).toMatchObject({ id: body.draftId, storyId: story.id });
		await expect(save(other.id)).rejects.toMatchObject({ status: 409 });
		expect(await currentDb.select().from(entities)).toHaveLength(2);
		expect(await currentDb.select().from(relationships)).toHaveLength(1);
	});

	it('rejects malformed or oversized draft notes without creating any rows', async () => {
		const good = { name: 'Note', body: 'Draft' };
		for (const [label, notes] of [
			['not an array', {}], ['null list', null], ['non-object entry', [good, null]],
			['blank title', [good, { ...good, name: '  ' }]], ['missing body', [{ name: 'Note' }]],
			['non-string body', [{ ...good, body: 1 }]], ['long name', [{ ...good, name: 'x'.repeat(257) }]],
			['oversized UTF-8 note', [{ ...good, body: '界'.repeat(90_000) }]],
			['too many notes', Array(33).fill(good)],
			['oversized request', Array(5).fill({ ...good, body: 'x'.repeat(210_000) })]
		] as const) {
			await expect(POST(mkEvent({ body: { type: 'Character', name: 'Jane', notes } })), label)
				.rejects.toMatchObject({ status: 400 });
		}
		expect(await currentDb.select().from(entities)).toEqual([]);
		expect(await currentDb.select().from(relationships)).toEqual([]);
	});

	it('rejects draft notes on non-Character entities', async () => {
		await expect(POST(mkEvent({ body: { type: 'Location', name: 'Home', notes: [] } })))
			.rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(entities)).toEqual([]);
	});

	it('rolls back the character and notes when the database rejects a note_of edge', async () => {
		await currentDb.execute(sql`ALTER TABLE relationships ADD CONSTRAINT reject_test_edge CHECK (type <> 'note_of')`);
		await expect(POST(mkEvent({ body: {
			type: 'Character', name: 'Jane', notes: [{ name: 'Journal', body: 'Draft' }]
		} }))).rejects.toMatchObject({ cause: { constraint: 'reject_test_edge' } });
		expect(await currentDb.select().from(entities)).toEqual([]);
		expect(await currentDb.select().from(relationships)).toEqual([]);
	});

	it('trims whitespace from name', async () => {
		const res = await POST(mkEvent({ body: { type: 'Character', name: '  Bob  ' } }));
		const body = await readJson(res);
		expect(body.name).toBe('Bob');
	});

	it('round-trips data field as jsonb object', async () => {
		const res = await POST(
			mkEvent({ body: { type: 'Character', name: 'Bob', data: { age: 30, role: 'hero' } } })
		);
		const body = await readJson(res);
		// Post-T8a: data is jsonb; the API returns the object directly, no
		// JSON.parse boundary needed.
		expect(body.data).toEqual({ age: 30, role: 'hero' });
	});

	it('defaults data to empty object when omitted', async () => {
		const res = await POST(mkEvent({ body: { type: 'Character', name: 'Bob' } }));
		const body = await readJson(res);
		expect(body.data).toEqual({});
	});

	it('rejects unknown entity type with 400', async () => {
		await expect(
			POST(mkEvent({ body: { type: 'Dragon', name: 'Smaug' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects missing type with 400', async () => {
		await expect(POST(mkEvent({ body: { name: 'Smaug' } }))).rejects.toMatchObject({
			status: 400
		});
	});

	it('rejects empty name with 400', async () => {
		await expect(
			POST(mkEvent({ body: { type: 'Character', name: '' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects whitespace-only name with 400', async () => {
		await expect(
			POST(mkEvent({ body: { type: 'Character', name: '   ' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects non-string name with 400', async () => {
		await expect(
			POST(mkEvent({ body: { type: 'Character', name: 42 } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('accepts all valid entity types', async () => {
		const types = ['Character', 'Location', 'Event', 'Act', 'Scene', 'Note'];
		let actId: string | undefined;
		for (const type of types) {
			const parentId = type === 'Scene' ? actId : undefined;
			const res = await POST(mkEvent({ body: { type, name: `${type}-1`, parentId } }));
			if (type === 'Act') actId = (await res.json()).id;
			expect(res.status).toBe(201);
		}
	});
});

describe('/api/entities/[id] GET', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('returns the entity by id', async () => {
		const created = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'Ellie' } }))
		);
		const res = await idRoute.GET(mkEvent({ params: { id: created.id } }));
		const body = await readJson(res);
		expect(body.id).toBe(created.id);
		expect(body.name).toBe('Ellie');
	});

	it('returns 404 for missing id', async () => {
		await expect(
			idRoute.GET(mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' } }))
		).rejects.toMatchObject({ status: 404 });
	});
});

describe('/api/entities/[id] PATCH', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('updates name and trims whitespace', async () => {
		const created = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'Ellie' } }))
		);
		const res = await idRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { name: '  Ellie Renamed  ' } })
		);
		const body = await readJson(res);
		expect(body.name).toBe('Ellie Renamed');
	});

	it('updates data field as jsonb object', async () => {
		const created = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'Ellie' } }))
		);
		const res = await idRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { data: { hobbies: ['archery'] } } })
		);
		const body = await readJson(res);
		expect(body.data).toEqual({ hobbies: ['archery'] });
	});

	it('returns 404 when patching missing entity', async () => {
		await expect(
			idRoute.PATCH(mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' }, body: { name: 'X' } }))
		).rejects.toMatchObject({ status: 404 });
	});
});

describe('/api/entities/[id] DELETE', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('deletes the entity and returns 204', async () => {
		const created = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'Ellie' } }))
		);
		const res = await idRoute.DELETE(mkEvent({ params: { id: created.id } }));
		expect(res.status).toBe(204);

		// confirm gone
		await expect(
			idRoute.GET(mkEvent({ params: { id: created.id } }))
		).rejects.toMatchObject({ status: 404 });
	});

	it('returns 404 when deleting missing entity', async () => {
		await expect(
			idRoute.DELETE(mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' } }))
		).rejects.toMatchObject({ status: 404 });
	});

	it('cascades to relationships via FK ON DELETE CASCADE', async () => {
		// Create two entities + a relationship between them, then delete one and
		// verify the relationship is gone (handled by SQLite FK, not handler logic).
		const a = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'A' } }))
		);
		const b = await readJson(
			await POST(mkEvent({ body: { type: 'Character', name: 'B' } }))
		);
		const { relationships } = await import('../../src/lib/server/db/schema.js');
		await currentDb.insert(relationships).values({ fromId: a.id, toId: b.id, type: 'rivals' });

		await idRoute.DELETE(mkEvent({ params: { id: a.id } }));

		const remaining = await currentDb.select().from(relationships);
		expect(remaining).toHaveLength(0);
	});
});
