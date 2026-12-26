import { afterEach, expect, it, vi } from 'vitest';
import { createTestDb, seedActs, seedTestUser, seedRegionWithAnchorBackfill } from '../helpers/test-db.js';
import { worldMaps } from '../../src/lib/server/db/schema.js';
import * as maps from '../../src/lib/server/world-maps.js';
import { PATCH as patchMap } from '../../src/routes/api/maps/[id]/+server.js';
import { POST as addRegion } from '../../src/routes/api/maps/[id]/regions/+server.js';
import { PATCH as editRegion } from '../../src/routes/api/maps/[id]/regions/[rid]/+server.js';

afterEach(() => { vi.restoreAllMocks(); });

async function fixture() {
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const { act0, act1 } = await seedActs(db, user.id);
	const [map] = await db.insert(worldMaps).values({ storyId: user.id, name: 'Island' }).returning();
	const region = await seedRegionWithAnchorBackfill(db, { mapId: map.id, polygon: [[0, 0], [1, 0], [1, 1]] });
	const bounds = { startActId: act0, endActId: act1 };
	const polygon = [[0, 0], [0, 1], [1, 1]];
	function request(action: string) {
		const event = {
			params: { id: map.id, rid: region.id }, locals: { db, user },
			request: { json: async () => action.startsWith('map') ? bounds : { polygon } }
		};
		if (action === 'region POST') return addRegion(event as unknown as Parameters<typeof addRegion>[0]);
		if (action === 'region PATCH') return editRegion(event as unknown as Parameters<typeof editRegion>[0]);
		return patchMap(event as unknown as Parameters<typeof patchMap>[0]);
	}
	return { db, bounds, request };
}

it.each(['map PATCH bounds', 'map PATCH transaction', 'region POST', 'region PATCH'])(
	'%s keeps storage details on the server and allows retry', async action => {
		const { db, request } = await fixture();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failure = new Error('Failed query: private storage details', { cause: { code: '08006' } });
		if (action === 'map PATCH bounds') {
			vi.spyOn(maps, 'resolveWorldMapVariantBounds').mockRejectedValueOnce(failure);
		} else {
			vi.spyOn(db, 'transaction').mockRejectedValueOnce(failure);
		}
		const target = action.startsWith('map') ? 'map' : 'region';
		await expect(request(action)).rejects.toMatchObject({
			status: 500, body: { message: `Could not save the ${target}. Please try again.` }
		});
		expect(log).toHaveBeenCalledWith(expect.any(String), failure);
		expect((await request(action)).status).toBe(action === 'region POST' ? 201 : 200);
	}
);

it('keeps the map edit validation message when the end comes before the start', async () => {
	const { request, bounds } = await fixture();
	[bounds.startActId, bounds.endActId] = [bounds.endActId, bounds.startActId];
	await expect(request('map PATCH bounds')).rejects.toMatchObject({
		status: 400,
		body: { message: 'Derived start_position 1 >= end_position 1; interval would have zero or negative extent' }
	});
});
