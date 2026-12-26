import { eq } from 'drizzle-orm';
import { beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { entities } from '../../src/lib/server/db/schema.js';
import * as entries from '../../src/routes/api/notes/entries/+server.js';
import * as entry from '../../src/routes/api/notes/entries/[id]/+server.js';
import * as folders from '../../src/routes/api/notes/folders/+server.js';
import * as folder from '../../src/routes/api/notes/folders/[id]/+server.js';

let db: Awaited<ReturnType<typeof createTestDb>>;
let owner: string;
let folderId: string;
let entryId: string;

function event(userId: string, id?: string, body?: unknown, storyId?: string): any {
	return {
		url: new URL('http://localhost/api/notes'),
		params: { id },
		request: { json: async () => body, headers: new Headers(storyId ? { 'x-story-id': storyId } : {}) },
		locals: { db, user: { id: userId } }
	};
}

beforeEach(async () => {
	db = await createTestDb();
	owner = (await seedTestUser(db)).id;
	folderId = (await (await folders.POST(event(owner, undefined, { name: 'Drafts' }))).json()).id;
	const note = await entries.POST(event(owner, undefined, { name: 'Opening', body: 'First line', parentId: folderId }));
	entryId = (await note.json()).id;
});

it('keeps notes and folders readable with an invalid folder flag', async () => {
	const [legacy] = await db.insert(entities).values({
		storyId: owner, type: 'Note', name: 'Legacy', data: { isFolder: 'unknown', body: 'Keep' }
	}).returning();
	const list = await (await entries.GET(event(owner))).json();
	expect(list.map((row: { id: string }) => row.id).sort()).toEqual([entryId, legacy.id].sort());
	expect(await (await folders.GET(event(owner))).json()).toEqual([expect.objectContaining({ id: folderId })]);
	expect(await (await entry.GET(event(owner, legacy.id))).json()).toMatchObject({ data: { body: 'Keep' } });
	await expect(folder.DELETE(event(owner, legacy.id))).rejects.toMatchObject({ status: 404 });
});

const invalidFields = [{ name: 42 }, { body: [] }, { body: null }];

it.each(invalidFields)('rejects non-text note fields %j on creation', async (bad) => {
	await expect(entries.POST(event(owner, undefined, { name: 'New', ...bad }))).rejects.toMatchObject({ status: 400 });
});

it.each(invalidFields)('rejects non-text note fields %j without changing the entry', async (bad) => {
	await expect(entry.PATCH(event(owner, entryId, bad))).rejects.toMatchObject({ status: 400 });
	expect(await (await entries.GET(event(owner))).json()).toEqual([
		expect.objectContaining({ name: 'Opening', data: { body: 'First line' } })
	]);
});

it('rejects a non-text folder name', async () => {
	await expect(folders.POST(event(owner, undefined, { name: 12 }))).rejects.toMatchObject({ status: 400 });
	await expect(folder.PATCH(event(owner, folderId, { name: 12 }))).rejects.toMatchObject({ status: 400 });
});

it('lists only the requesting account’s folders and notes', async () => {
	const other = (await seedTestUser(db)).id;
	expect(await (await folders.GET(event(other))).json()).toEqual([]);
	expect(await (await entries.GET(event(other))).json()).toEqual([]);
	expect(await (await folders.GET(event(owner))).json()).toEqual([expect.objectContaining({ id: folderId })]);
	expect(await (await entries.GET(event(owner))).json()).toEqual([expect.objectContaining({ id: entryId })]);
});

it.each(['GET', 'PATCH', 'DELETE'] as const)('does not let another account %s an entry', async (method) => {
	const other = (await seedTestUser(db)).id;
	const before = await (await entry.GET(event(owner, entryId))).json();
	await expect(entry[method](event(other, entryId, { name: 'Changed', body: 'Changed' })))
		.rejects.toMatchObject({ status: 404 });
	expect(await (await entry.GET(event(owner, entryId))).json()).toEqual(before);
});

it.each(['GET', 'PATCH', 'DELETE'] as const)('does not let another account %s a folder', async (method) => {
	const other = (await seedTestUser(db)).id;
	const before = await (await folders.GET(event(owner))).json();
	await expect(folder[method](event(other, folderId, { name: 'Changed' }))).rejects.toMatchObject({ status: 404 });
	expect(await (await folders.GET(event(owner))).json()).toEqual(before);
	expect(await (await entry.GET(event(owner, entryId))).json()).toMatchObject({ parentId: folderId });
});

it('does not let another account create a folder in the owner’s story or under their folder', async () => {
	const other = (await seedTestUser(db)).id;
	const before = await (await folders.GET(event(owner))).json();
	await expect(folders.POST(event(other, undefined, { name: 'Child' }, owner))).rejects.toMatchObject({ status: 404 });
	await expect(folders.POST(event(other, undefined, { name: 'Child', parentId: folderId }))).rejects.toMatchObject({ status: 400 });
	expect(await (await folders.GET(event(other))).json()).toEqual([]);
	expect(await (await folders.GET(event(owner))).json()).toEqual(before);
});

it('keeps every legacy true spelling out of entries and protects the children from entry deletion', async () => {
	const spellings = ['TRUE', 't', 'Tr', 'Tru', 'y', 'Ye', 'yes', 'ON', '1', ' \tYeS\r\n', 1];
	const legacy = await db.insert(entities).values(spellings.map((isFolder, index) => ({
		storyId: owner, type: 'Note' as const, name: `Folder ${index}`, data: { isFolder }
	}))).returning();
	const [ordinary] = await db.insert(entities).values({
		storyId: owner, type: 'Note', name: 'Not on', data: { isFolder: 'o' }
	}).returning();
	const [child] = await db.insert(entities).values({
		storyId: owner, type: 'Note', name: 'Child', parentId: legacy[0].id, data: {}
	}).returning();
	const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
	expect.soft(ids(await (await folders.GET(event(owner))).json())).toEqual([...ids(legacy), folderId].sort());
	expect.soft(ids(await (await entries.GET(event(owner))).json())).toEqual([entryId, ordinary.id, child.id].sort());
	await expect(entry.DELETE(event(owner, legacy[0].id))).rejects.toMatchObject({ status: 404 });
	expect(await (await entry.GET(event(owner, child.id))).json()).toMatchObject({ parentId: legacy[0].id });
	for (const { id } of legacy) {
		await expect(entry.GET(event(owner, id))).rejects.toMatchObject({ status: 404 });
		expect((await folder.PATCH(event(owner, id, { name: 'Renamed' }))).status).toBe(200);
	}
});

it('rejects an outdated body at write time and permits a deliberate replacement', async () => {
	await entry.PATCH(event(owner, entryId, { body: 'Edited elsewhere' }));
	const stale = await entry.PATCH(event(owner, entryId, {
		body: 'My draft', expectedBody: 'First line', name: 'Pending title'
	}));
	expect(stale.status).toBe(409);
	expect(await stale.json()).toMatchObject({ name: 'Opening', data: { body: 'Edited elsewhere' } });
	expect(await (await entry.GET(event(owner, entryId))).json()).toMatchObject({
		name: 'Opening', data: { body: 'Edited elsewhere' }
	});
	const retry = { body: 'My draft', expectedBody: 'Edited elsewhere', name: 'Pending title' };
	expect((await entry.PATCH(event(owner, entryId, retry))).status).toBe(200);
	expect((await entry.PATCH(event(owner, entryId, retry))).status).toBe(200);
	expect(await (await entry.GET(event(owner, entryId))).json()).toMatchObject({
		name: 'Pending title', data: { body: 'My draft' }
	});
});

it('uses the same whitespace as the PostgreSQL boolean cast for folder flags', async () => {
	const flags = ['\u2003true\u2003', '\u3000t', 'yes\u2002', '\u00a0on', '\v\fY\t\r\n '];
	const rows = await db.insert(entities).values(flags.map((isFolder, index) => ({
		storyId: owner, type: 'Note' as const, name: `Flag ${index}`, data: { isFolder }
	}))).returning();
	const list = await (await folders.GET(event(owner))).json();
	const ids = new Set(list.map((row: { id: string }) => row.id));
	for (const row of rows) {
		const result = await db.$client.query<{ valid: boolean }>(
			`select pg_input_is_valid($1, 'boolean') as valid`, [row.data.isFolder]
		);
		expect.soft(ids.has(row.id), row.name).toBe(result.rows[0].valid);
	}
});

it.each(['name', 'body'])('compares the %s in the UPDATE, not the earlier read', async (field) => {
	// Run another committed edit between the handler's SELECT and its UPDATE.
	const update = db.update.bind(db);
	let intervened = false;
	const request = event(owner, entryId, {
		name: 'Draft title', expectedName: 'Opening', body: 'Draft body', expectedBody: 'First line'
	});
	const client = db.$client;
	const query = client.query.bind(client);
	const spy = vi.spyOn(client, 'query').mockImplementation(async (sql, params, options) => {
		if (!intervened && /^update "entities"/i.test(sql)) {
			intervened = true;
			await update(entities).set(field === 'name' ? { name: 'Concurrent' } : { data: { body: 'Concurrent' } })
				.where(eq(entities.id, entryId));
		}
		return query(sql, params, options);
	});
	let result: Response;
	try {
		result = await entry.PATCH(request);
	} finally {
		spy.mockRestore();
	}
	expect(intervened).toBe(true);
	expect(result.status).toBe(409);
	const current = await (await entry.GET(event(owner, entryId))).json();
	expect(current).toMatchObject(field === 'name'
		? { name: 'Concurrent', data: { body: 'First line' } }
		: { name: 'Opening', data: { body: 'Concurrent' } });
	expect(await result.json()).toEqual(current);
});

it('previews the full folder cascade and still accepts a legacy delete', async () => {
	const child = await (await entries.POST(event(owner, undefined, { name: 'Child', parentId: entryId }))).json();
	const nested = await (await folders.POST(event(owner, undefined, { name: 'Nested', parentId: child.id }))).json();
	const deep = await (await entries.POST(event(owner, undefined, { name: 'Deep', parentId: nested.id }))).json();
	const [other] = await db.insert(entities).values({ storyId: owner, type: 'Character', name: 'Other', parentId: deep.id }).returning();
	const preview = await (await folder.GET(event(owner, folderId))).json();
	expect(preview).toEqual({ notes: [entryId, child.id, deep.id].sort(), folders: [nested.id], others: [other.id],
		revisions: [expect.any(String), expect.any(String), expect.any(String)] });
	expect(await (await folder.DELETE(event(owner, folderId))).json()).toMatchObject({ ok: true });
	expect(await db.select().from(entities).where(eq(entities.storyId, owner))).toEqual([]);
});

it('refuses to delete when another note arrives after the count', async () => {
	const preview = await (await folder.GET(event(owner, folderId))).json();
	const added = await (await entries.POST(event(owner, undefined, { name: 'Later', parentId: folderId }))).json();
	const stale = event(owner, folderId);
	stale.request = new Request(stale.url, { method: 'DELETE', body: JSON.stringify(preview) });
	await expect(folder.DELETE(stale)).rejects.toMatchObject({ status: 409 });
	expect((await entry.GET(event(owner, added.id))).status).toBe(200);
	const confirmed = event(owner, folderId);
	confirmed.request = new Request(confirmed.url, { method: 'DELETE', body: JSON.stringify(await (await folder.GET(event(owner, folderId))).json()) });
	expect(await (await folder.DELETE(confirmed)).json()).toMatchObject({ ok: true });
	expect(await db.select().from(entities).where(eq(entities.storyId, owner))).toEqual([]);
});

it('rejects a late folder delete after the timeout check and a saved edit', async () => {
	const child = await (await entries.POST(event(owner, undefined, { name: 'Child', parentId: entryId }))).json();
	const count = async () => (await folder.GET(event(owner, folderId))).json();
	const request = (preview: unknown) => {
		const req = event(owner, folderId);
		req.request = new Request(req.url, { method: 'DELETE', body: JSON.stringify(preview) });
		return req;
	};
	const delayed = request(await count());
	// The timed-out request hasn't reached the transaction. Both checks still see the rows.
	expect(await (await folders.GET(event(owner))).json()).toMatchObject([{ id: folderId }]);
	expect(await (await entries.GET(event(owner))).json()).toHaveLength(2);
	const saved = await entry.PATCH(event(owner, child.id, { body: 'After the timeout' }));
	expect(saved.status).toBe(200);
	await expect(folder.DELETE(delayed)).rejects.toMatchObject({ status: 409 });
	expect(await (await entry.GET(event(owner, child.id))).json()).toMatchObject({ data: { body: 'After the timeout' } });
	expect((await entry.GET(event(owner, entryId))).status).toBe(200);
	expect((await folder.DELETE(request(await count()))).status).toBe(200);
});
