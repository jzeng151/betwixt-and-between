/**
 * Vitest integration tests for /api/relationships handlers.
 *
 * Focus on the non-hijack path (other types) and the synthetic-id branches
 * of DELETE. The appears_in hijack itself is covered by appears-in-hijack.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { entities, relationships, intervals } from '../../src/lib/server/db/schema.js';

let currentDb: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

// vi.mock removed — routes now read event.locals.db (T8b S5' A1)

const relRoute = await import('../../src/routes/api/relationships/+server.js');
const relIdRoute = await import('../../src/routes/api/relationships/[id]/+server.js');

function mkEvent(overrides: { url?: URL; params?: Record<string, string>; body?: unknown } = {}): any {
	return {
		url: overrides.url ?? new URL('http://localhost/api/relationships'),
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

describe('/api/relationships POST (non-hijack)', () => {
	let alice: string;
	let bob: string;

	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
		const [a] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Alice' })
			.returning();
		const [b] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Bob' })
			.returning();
		alice = a.id;
		bob = b.id;
	});

	it.each([
		['type', 'unknown'], ['type', null], ['startActId', 'bad'], ['endActId', 4],
		['startSceneId', 'bad'], ['endSceneId', false],
		['revealedAtPosition', '1.5'], ['revealedAtPosition', false], ['revealedAtPosition', Infinity]
	] as const)('PATCH returns a plain 400 for invalid %s (%s) without changing the link', async (field, value) => {
		const acts = await seedActs(currentDb, userId);
		const [rel] = await currentDb.insert(relationships).values({
			storyId: userId, fromId: alice, toId: bob, type: 'rivals'
		}).returning();
		const body = { startActId: acts.act0, endActId: acts.act1, [field]: value };
		await expect(relIdRoute.PATCH(mkEvent({ params: { id: rel.id }, body }))).rejects.toMatchObject({
			status: 400, body: { message: expect.not.stringMatching(/query|params:|select |insert |update /i) }
		});
		expect(await currentDb.select().from(relationships)).toEqual([rel]);
	});

	it.each(['fromId', 'toId', 'startActId', 'endActId', 'revealedAtPosition'])('POST returns 400 for malformed %s', async field => {
		const { act0, act1 } = await seedActs(currentDb, userId);
		const body = { fromId: alice, toId: bob, type: 'rivals', startActId: act0, endActId: act1, [field]: 'bad' };
		await expect(relRoute.POST(mkEvent({ body }))).rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(relationships)).toEqual([]);
	});

	it.each(['PATCH', 'DELETE'] as const)('%s rejects malformed relationship IDs', async method => {
		await expect(relIdRoute[method](mkEvent({ params: { id: 'bad' }, body: { label: 'New' } })))
			.rejects.toMatchObject({ status: 400, body: { message: 'Invalid relationship ID.' } });
	});

	it('saves a zero reveal position, moves it, and clears it', async () => {
		const body = { fromId: alice, toId: bob, type: 'rivals', revealedAtPosition: 0 };
		const created = await readJson(await relRoute.POST(mkEvent({ body })));
		expect(created.revealedAtPosition).toBe(0);
		for (const revealedAtPosition of [1.5, null]) {
			await relIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { revealedAtPosition } }));
			expect(await currentDb.select().from(relationships)).toMatchObject([{ revealedAtPosition }]);
		}
	});

	it('rejects an empty PATCH body without changing the link', async () => {
		const [rel] = await currentDb.insert(relationships).values({
			storyId: userId, fromId: alice, toId: bob, type: 'rivals'
		}).returning();
		await expect(relIdRoute.PATCH(mkEvent({ params: { id: rel.id }, body: null })))
			.rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(relationships)).toEqual([rel]);
	});

	it('checks note attachments on create and type change', async () => {
		const body = { fromId: alice, toId: bob, type: 'note_of' } as const;
		await expect(relRoute.POST(mkEvent({ body }))).rejects.toMatchObject({ status: 400 });
		const [rel] = await currentDb.insert(relationships).values({ storyId: userId, ...body, type: 'other' }).returning();
		await expect(relIdRoute.PATCH(mkEvent({
			params: { id: rel.id }, body: { type: 'note_of' }
		}))).rejects.toMatchObject({ status: 400 });
		expect(await currentDb.select().from(relationships)).toEqual([rel]);
	});

	it.each(['part_of', 'note_of'] as const)('loads legacy %s links and still edits their labels', async type => {
		const [legacy] = await currentDb.insert(relationships).values({
			storyId: userId, fromId: alice, toId: bob, type
		}).returning();
		expect(await readJson(await relRoute.GET(mkEvent()))).toContainEqual(expect.objectContaining({ id: legacy.id }));
		const edited = await relIdRoute.PATCH(mkEvent({
			params: { id: legacy.id }, body: { type: legacy.type, label: 'Old label revised' }
		}));
		expect(await readJson(edited)).toMatchObject({ id: legacy.id, label: 'Old label revised' });
	});

	it('keeps note attachments available but excludes notes from graph-only types', async () => {
		const [note] = await currentDb.insert(entities).values({ storyId: userId, type: 'Note', name: 'Details' }).returning();
		const body = { fromId: note.id, toId: alice };
		const created = await relRoute.POST(mkEvent({ body: { ...body, type: 'note_of' } }));
		expect(created.status).toBe(201);
		const { id } = await readJson(created);
		await expect(relIdRoute.PATCH(mkEvent({ params: { id }, body: { type: 'rivals' } })))
			.rejects.toMatchObject({ status: 400 });
		const edited = await relIdRoute.PATCH(mkEvent({ params: { id }, body: { type: 'other' } }));
		expect(await readJson(edited)).toMatchObject({ id, type: 'other' });
	});

	it('creates a rivals relationship', async () => {
		const res = await relRoute.POST(
			mkEvent({ body: { fromId: alice, toId: bob, type: 'rivals' } })
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.fromId).toBe(alice);
		expect(body.toId).toBe(bob);
		expect(body.type).toBe('rivals');
		expect(body.label).toBeNull();
	});

	it('persists the relationship to the relationships table (not intervals)', async () => {
		await relRoute.POST(mkEvent({ body: { fromId: alice, toId: bob, type: 'allied_with' } }));
		const rels = await currentDb.select().from(relationships);
		expect(rels).toHaveLength(1);
		const ints = await currentDb.select().from(intervals);
		expect(ints).toHaveLength(0);
	});

	it('accepts optional label', async () => {
		const res = await relRoute.POST(
			mkEvent({ body: { fromId: alice, toId: bob, type: 'other', label: 'mentor' } })
		);
		const body = await readJson(res);
		expect(body.label).toBe('mentor');
	});

	it('rejects invalid relationship type with 400', async () => {
		await expect(
			relRoute.POST(mkEvent({ body: { fromId: alice, toId: bob, type: 'totally_fake' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects missing fromId with 400', async () => {
		await expect(
			relRoute.POST(mkEvent({ body: { toId: bob, type: 'rivals' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects missing toId with 400', async () => {
		await expect(
			relRoute.POST(mkEvent({ body: { fromId: alice, type: 'rivals' } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects unknown fromId entity with 400', async () => {
		await expect(
			relRoute.POST(
				mkEvent({ body: { fromId: '00000000-0000-0000-0000-000000000000', toId: bob, type: 'rivals' } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('rejects unknown toId entity with 400', async () => {
		await expect(
			relRoute.POST(
				mkEvent({ body: { fromId: alice, toId: '00000000-0000-0000-0000-000000000000', type: 'rivals' } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('schema enforces unique (from_id, to_id, type) — duplicate insert fails', async () => {
		// Locked 2026-04-29 in /plan-eng-review (Issue 18-revised B). Prevents
		// two relationship rows of the same type between the same pair of
		// entities. Multi-edge of DIFFERENT types between same pair is still
		// allowed; multi-edge of the same type from same from-entity to
		// DIFFERENT to-entities is also allowed (different to_id).
		await currentDb.insert(relationships).values({ storyId: userId,
			fromId: alice,
			toId: bob,
			type: 'allied_with'
		});
		await expect(
			currentDb.insert(relationships).values({ storyId: userId,
				fromId: alice,
				toId: bob,
				type: 'allied_with'
			})
		).rejects.toThrow();
		// But a different type between same pair is allowed.
		await currentDb.insert(relationships).values({ storyId: userId,
			fromId: alice,
			toId: bob,
			type: 'rivals'
		});
		const all = await currentDb.select().from(relationships);
		expect(all).toHaveLength(2);
	});
});

describe('/api/relationships GET', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('returns empty array when no relationships', async () => {
		const res = await relRoute.GET(mkEvent());
		const body = await readJson(res);
		expect(body).toEqual([]);
	});

	it('rejects unknown relationship types (e.g. legacy appears_in) with 400', async () => {
		// appears_in was retired by drizzle/0011_data_model_cleanup.sql (Step 5.5,
		// 2026-05-21). The route's named special-case rejection (was at +server.ts:53)
		// is gone; the generic enum validator now turns it into a generic-shape 400.
		const acts = await seedActs(currentDb, userId);
		const [ellie] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Ellie' })
			.returning();
		await expect(
			relRoute.POST(
				mkEvent({ body: { fromId: ellie.id, toId: acts.act1, type: 'appears_in' } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('filters by fromId query param', async () => {
		const [a] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'A' })
			.returning();
		const [b] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'B' })
			.returning();
		const [c] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'C' })
			.returning();
		await currentDb.insert(relationships).values({ storyId: userId, fromId: a.id, toId: b.id, type: 'rivals' });
		await currentDb.insert(relationships).values({ storyId: userId, fromId: c.id, toId: b.id, type: 'rivals' });

		const url = new URL(`http://localhost/api/relationships?fromId=${a.id}`);
		const res = await relRoute.GET(mkEvent({ url }));
		const body = await readJson(res);
		expect(body).toHaveLength(1);
		expect(body[0].fromId).toBe(a.id);
	});
});

describe('/api/relationships/[id] DELETE', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('deletes a real relationship and returns 204', async () => {
		const [a] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'A' })
			.returning();
		const [b] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'B' })
			.returning();
		const [rel] = await currentDb
			.insert(relationships)
			.values({ storyId: userId, fromId: a.id, toId: b.id, type: 'rivals' })
			.returning();

		const res = await relIdRoute.DELETE(mkEvent({ params: { id: rel.id } }));
		expect(res.status).toBe(204);

		const remaining = await currentDb.select().from(relationships);
		expect(remaining).toHaveLength(0);
	});

	it('returns 404 for unknown relationship id', async () => {
		await expect(
			relIdRoute.DELETE(mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' } }))
		).rejects.toMatchObject({ status: 404 });
	});

});
