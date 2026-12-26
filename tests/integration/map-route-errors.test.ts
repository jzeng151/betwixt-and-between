import { afterEach, expect, it, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';
import { createTestDb, seedActs, seedTestUser } from '../helpers/test-db.js';
import { worldMaps } from '../../src/lib/server/db/schema.js';
import * as maps from '../../src/lib/server/world-maps.js';
import { POST } from '../../src/routes/api/maps/+server.js';

afterEach(() => { vi.restoreAllMocks(); });

async function fixture() {
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const { act0, act1 } = await seedActs(db, user.id);
	const body = { name: 'Island', startActId: act0, endActId: act1 };
	const event = {
		locals: { db, user }, request: { json: async () => body }
	} as unknown as Parameters<RequestHandler>[0];
	return { db, event, body };
}

it.each([
	new Error('Storage unavailable: private connection details'),
	new Error('Failed query: select private data', { cause: { code: '08006' } })
])('map creation keeps unexpected bounds errors on the server: %s', async failure => {
	const { db, event } = await fixture();
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(maps, 'resolveWorldMapVariantBounds').mockRejectedValueOnce(failure);
	await expect(POST(event)).rejects.toMatchObject({
		status: 500, body: { message: 'Could not save the map. Please try again.' }
	});
	expect(log).toHaveBeenCalledWith(expect.any(String), failure);
	expect(await db.select().from(worldMaps)).toEqual([]);
	expect((await POST(event)).status).toBe(201);
});

it('keeps the validation message when the end of a map comes before its start', async () => {
	const { event, body } = await fixture();
	[body.startActId, body.endActId] = [body.endActId, body.startActId];
	await expect(POST(event)).rejects.toMatchObject({
		status: 400,
		body: { message: 'Derived start_position 1 >= end_position 1; interval would have zero or negative extent' }
	});
});
