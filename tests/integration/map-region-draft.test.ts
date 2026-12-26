import { afterEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTestUser, seedRegionWithAnchorBackfill } from '../helpers/test-db.js';
import { entities, worldMaps } from '../../src/lib/server/db/schema.js';
import { GET } from '../../src/routes/api/maps/[id]/+server.js';
import { PATCH } from '../../src/routes/api/maps/[id]/regions/[rid]/+server.js';
import { saveRegion } from '../../src/lib/features/map/region-save.js';

afterEach(() => { vi.unstubAllGlobals(); });

it('a color-only save keeps the newer link and shape; a deliberate relink changes only the link', async () => {
	const db = await createTestDb();
	const user = await seedTestUser(db);
	const [port, bay] = await db.insert(entities).values([
		{ storyId: user.id, type: 'Location', name: 'Port' },
		{ storyId: user.id, type: 'Location', name: 'Bay' }
	]).returning();
	const [map] = await db.insert(worldMaps).values({ storyId: user.id, name: 'Coast' }).returning();
	const region = await seedRegionWithAnchorBackfill(db, {
		mapId: map.id, polygon: [[0, 0], [0, 3], [3, 3]], locationId: port.id
	});
	const params = { id: map.id, rid: region.id };
	const locals = { db, user };
	const update = (body: object) => PATCH({ params, locals, request: { json: async () => body } } as unknown as Parameters<typeof PATCH>[0]);
	const saved = async () => (await (await GET({ params, locals } as unknown as Parameters<typeof GET>[0])).json()).regions[0];
	const polygon = [[0, 0], [0, 6], [6, 6]];
	await update({ locationId: bay.id });
	await update({ polygon });
	expect(await saved()).toMatchObject({ locationId: bay.id, polygon });
	await expect(update({ color: '#3b82f6' })).rejects.toMatchObject({ status: 400 });
	const sent: object[] = [];
	vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		sent.push(body);
		return update(body);
	});
	await saveRegion(map.id, region.id, null, port.id, '#3b82f6', undefined, port.id);
	expect(await saved()).toMatchObject({ locationId: bay.id, polygon });
	expect(sent).toEqual([]);
	await saveRegion(map.id, region.id, null, port.id, '#e8a838', undefined, bay.id);
	expect(sent).toEqual([{ locationId: port.id }]);
	expect(await saved()).toMatchObject({ locationId: port.id, polygon });
});
