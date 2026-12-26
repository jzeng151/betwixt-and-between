/**
 * Vitest integration tests for /api/maps handlers.
 *
 * Calls SvelteKit handler functions directly with mock RequestEvent objects.
 * The `$lib/server/db/index.js` module is mocked with an in-process PGlite instance.
 * SvelteKit error() throws HttpError — use rejects.toMatchObject to assert status.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { entities, relationships, mapAnchors, mapEvents, factions, worldMaps } from '../../src/lib/server/db/schema.js';

let currentDb: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

// vi.mock removed — routes now read event.locals.db (T8b S5' A1)

const { GET: LIST_MAPS, POST: CREATE_MAP } = await import(
	'../../src/routes/api/maps/+server.js'
);
const projectionRoute = await import('../../src/routes/api/maps/[id]/projection-context/+server.js');
const provenanceRoute = await import('../../src/routes/api/maps/[id]/provenance/+server.js');

const mapIdRoute = await import('../../src/routes/api/maps/[id]/+server.js');
const { POST: CREATE_REGION } = await import(
	'../../src/routes/api/maps/[id]/regions/+server.js'
);
const regionIdRoute = await import(
	'../../src/routes/api/maps/[id]/regions/[rid]/+server.js'
);
const uploadImageRoute = await import(
	'../../src/routes/api/maps/[id]/upload-image/+server.js'
);
const { POST: DUPLICATE_MAP } = await import(
	'../../src/routes/api/maps/[id]/duplicate/+server.js'
);
const { GET: LIST_EVENTS, POST: CREATE_EVENT } = await import(
	'../../src/routes/api/maps/[id]/events/+server.js'
);
const { POST: UNDO_EVENT } = await import(
	'../../src/routes/api/maps/[id]/events/undo/+server.js'
);
const { GET: LIST_ANCHORS, POST: CREATE_ANCHOR } = await import(
	'../../src/routes/api/maps/[id]/anchors/+server.js'
);
const anchorIdRoute = await import(
	'../../src/routes/api/maps/[id]/anchors/[anchorId]/+server.js'
);
const eventIdRoute = await import(
	'../../src/routes/api/maps/[id]/events/[eventId]/+server.js'
);
const entityIdRoute = await import('../../src/routes/api/entities/[id]/+server.js');
const { GET: LIST_FACTIONS, POST: CREATE_FACTION } = await import(
	'../../src/routes/api/factions/+server.js'
);
const factionIdRoute = await import('../../src/routes/api/factions/[id]/+server.js');

function mkEvent(
	overrides: { url?: URL; params?: Record<string, string>; body?: unknown } = {}
): any {
	return {
		url: overrides.url ?? new URL('http://localhost/api/maps'),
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

function mkFormDataEvent(
	overrides: { params?: Record<string, string>; file?: File } = {}
): any {
	const formData = new FormData();
	if (overrides.file) formData.append('file', overrides.file);
	return {
		url: new URL('http://localhost/api/maps'),
		params: overrides.params ?? {},
		request: {
			formData: async () => formData
		},
		locals: {
			db: currentDb,
			user: { id: userId, name: 'Test User', email: 'test@test.com', emailVerified: true },
			session: { id: crypto.randomUUID(), userId, expiresAt: new Date(Date.now() + 86400000), token: 'test-token' }
		}
	};
}

describe('/api/maps GET', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('returns empty array when no maps', async () => {
		const res = await LIST_MAPS(mkEvent());
		const body = await readJson(res);
		expect(body).toEqual([]);
	});

	it('returns maps ordered by createdAt desc', async () => {
		await CREATE_MAP(mkEvent({ body: { name: 'Overworld' } }));
		await CREATE_MAP(mkEvent({ body: { name: 'Dungeon' } }));
		const res = await LIST_MAPS(mkEvent());
		const body = await readJson(res);
		expect(body).toHaveLength(2);
		expect(body[0].name).toBe('Dungeon');
	});
});

describe('/api/maps POST', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('creates a map with valid name', async () => {
		const res = await CREATE_MAP(mkEvent({ body: { name: 'Overworld' } }));
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.name).toBe('Overworld');
		expect(body.id).toBeTruthy();
		expect(body.baseImageUrl).toBeNull();
	});

	it('trims whitespace from name', async () => {
		const res = await CREATE_MAP(mkEvent({ body: { name: '  My Map  ' } }));
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.name).toBe('My Map');
	});

	it('rejects missing name', async () => {
		await expect(CREATE_MAP(mkEvent({ body: {} }))).rejects.toMatchObject({
			status: 400
		});
	});

	it('rejects empty name', async () => {
		await expect(
			CREATE_MAP(mkEvent({ body: { name: '   ' } }))
		).rejects.toMatchObject({ status: 400 });
	});
});

describe('/api/maps/[id]', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('rejects a blank rename without changing the map', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Atlas' } })));
		await expect(mapIdRoute.PATCH(mkEvent({ params, body: { name: '   ' } })))
			.rejects.toMatchObject({ status: 400, body: { message: expect.stringMatching(/name/i) } });
		expect((await readJson(await mapIdRoute.GET(mkEvent({ params })))).name).toBe('Atlas');
	});

	it('rejects a blank layer name', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Atlas' } })));
		const layer = { id: 'art', name: '   ', opacity: 1, blendMode: 'normal' };
		await expect(mapIdRoute.PATCH(mkEvent({ params, body: { artLayersJsonb: [layer] } })))
			.rejects.toMatchObject({ status: 400, body: { message: expect.stringMatching(/layer name/i) } });
	});

	it.each([
		['read', mapIdRoute.GET], ['rename', mapIdRoute.PATCH], ['delete', mapIdRoute.DELETE],
		['duplicate', DUPLICATE_MAP], ['upload', uploadImageRoute.POST],
		['draw', CREATE_REGION], ['edit region', regionIdRoute.PATCH], ['erase', regionIdRoute.DELETE],
		['events', LIST_EVENTS], ['anchors', LIST_ANCHORS],
		['projection', projectionRoute.GET], ['provenance', provenanceRoute.GET]
	] as const)('rejects a malformed map ID on %s', async (_, handler) => {
		const rid = crypto.randomUUID();
		const url = new URL(`http://localhost/?regionId=${rid}&t=0`);
		await expect(handler(mkEvent({ url, params: { id: 'invalid', rid }, body: { name: 'M' } })))
			.rejects.toMatchObject({ status: 400, body: { message: expect.stringMatching(/map/i) } });
	});

	it('GET returns map with empty regions', async () => {
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Test' } }))
		);
		const res = await mapIdRoute.GET(
			mkEvent({ params: { id: created.id } })
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.name).toBe('Test');
		expect(body.regions).toEqual([]);
	});

	it('GET returns 404 for missing id', async () => {
		await expect(
			mapIdRoute.GET(
				mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' } })
			)
		).rejects.toMatchObject({ status: 404 });
	});

	it('PATCH updates map name', async () => {
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Old' } }))
		);
		const res = await mapIdRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { name: 'New' } })
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.name).toBe('New');
	});

	it('PATCH sets blank canvas dimensions and rejects invalid dimensions', async () => {
		const created = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Blank map' } })));
		for (const dimension of ['width', 'height']) {
			for (const value of [0, -1, 1.5, 16385, '1024', null]) {
				await expect(mapIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { [dimension]: value } })))
					.rejects.toMatchObject({ status: 400 });
			}
		}
		await mapIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { width: 1024, height: 768 } }));
		const map = await readJson(await mapIdRoute.GET(mkEvent({ params: { id: created.id } })));
		expect(map).toMatchObject({ width: 1024, height: 768, baseImageUrl: null });
	});

	it('PATCH updates bitmap fields', async () => {
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Map' } }))
		);
		const res = await mapIdRoute.PATCH(
			mkEvent({
				params: { id: created.id },
				body: { baseImageUrl: '/maps/test.png', width: 1024, height: 768 }
			})
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.baseImageUrl).toBe('/maps/test.png');
		expect(body.width).toBe(1024);
		expect(body.height).toBe(768);
	});

	// Regression: grid settings had no write path — /qa 2026-05-28
	// PATCH /api/maps/[id] accepted name/baseImageUrl/width/height/
	// locationId/variant-bounds but NOT the Slice 3 grid_* columns, so
	// "hex available per-map" (design doc D1) was unreachable through
	// the API. Found by /qa browser testing.
	// Report: .gstack/qa-reports/qa-report-localhost-2026-05-28.md
	it('PATCH updates grid settings (gridType / cells / scale / visible)', async () => {
		const created = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })));
		const res = await mapIdRoute.PATCH(
			mkEvent({
				params: { id: created.id },
				body: {
					gridType: 'hex',
					gridCellsX: 48,
					gridCellsY: 40,
					gridScaleUnit: 'ft',
					gridScaleValue: 10,
					gridVisible: false
				}
			})
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.gridType).toBe('hex');
		expect(body.gridCellsX).toBe(48);
		expect(body.gridCellsY).toBe(40);
		expect(body.gridScaleUnit).toBe('ft');
		expect(body.gridScaleValue).toBe(10);
		expect(body.gridVisible).toBe(false);
	});

	it('PATCH rejects invalid gridType', async () => {
		const created = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })));
		await expect(
			mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: { gridType: 'triangle' } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH rejects out-of-bounds gridCellsX', async () => {
		const created = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })));
		await expect(
			mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: { gridCellsX: 200 } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH rejects shrinking the grid below painted cells (codex P2)', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
		};
		// Paint a cell at x=30 (within the default 32-wide grid).
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 30, y: 0, biome: 'plains' }], command_complete: true }
				}
			})
		);
		// Shrinking to 16 columns would orphan the x=30 cell → reject.
		await expect(
			mapIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { gridCellsX: 16 } }))
		).rejects.toMatchObject({ status: 409 });
	});

	it('saves snapshots after erasing blank cells and shrinking the grid', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })));
		const kept = [{ x: 1, y: 1, biome: 'plains' }, { x: 2, y: 2, biome: 'unset' }];
		const cells = [...kept, { x: 20, y: 0, biome: 'unset' }, { x: 0, y: 20, biome: 'unset' }];
		await CREATE_EVENT(mkEvent({ params, body: { kind: 'paint_cells', tPosition: 1, payloadJsonb: { cells } } }));
		await mapIdRoute.PATCH(mkEvent({ params, body: { gridCellsX: 16, gridCellsY: 16 } }));
		const { projectState } = await import('../../src/lib/features/map/projection.js');
		const anchors = await readJson(await LIST_ANCHORS(mkEvent({ params })));
		const events = await readJson(await LIST_EVENTS(mkEvent({ params })));
		const state = projectState(2, anchors.rows, events.rows, { allowedFactions: new Map(), allowedRegions: new Set() });
		const stateJsonb = { cells: state.cells };
		const saved = await readJson(await CREATE_ANCHOR(mkEvent({ params, body: { tPosition: 2, stateJsonb } })));
		expect(saved.stateJsonb.cells).toEqual(kept);
		const updated = await readJson(await anchorIdRoute.PATCH(mkEvent({
			params: { id: params.id, anchorId: saved.id }, body: { stateJsonb }
		})));
		expect(updated.stateJsonb.cells).toEqual(kept);
	});

	it('PATCH allows shrinking the grid when no painted cell exceeds the new bounds', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
		};
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 5, y: 3, biome: 'plains' }], command_complete: true }
				}
			})
		);
		const res = await mapIdRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { gridCellsX: 16, gridCellsY: 16 } })
		);
		const body = (await readJson(res)) as { gridCellsX: number; gridCellsY: number };
		expect(body.gridCellsX).toBe(16);
		expect(body.gridCellsY).toBe(16);
	});

	it('PATCH rejects changing gridType after terrain has been painted (codex P2, PR #58)', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
			gridType: string;
		};
		// Paint a cell, then attempt to flip the geometry. The stored (x,y)
		// keys would reinterpret under hex axial coords and the terrain would
		// distort, so the change must be rejected.
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 2, y: 2, biome: 'plains' }], command_complete: true }
				}
			})
		);
		await expect(
			mapIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { gridType: 'hex' } }))
		).rejects.toMatchObject({ status: 409 });
	});

	it('PATCH allows changing gridType when no terrain exists (codex P2, PR #58)', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
		};
		const res = await mapIdRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { gridType: 'hex' } })
		);
		const body = (await readJson(res)) as { gridType: string };
		expect(body.gridType).toBe('hex');
	});

	it('PATCH rejects shrinking past a cell painted then erased at a LATER T (codex P2, PR #58)', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
		};
		// Paint a far cell at T=1, erase it at T=2. The cell's LATEST state is
		// 'unset', BUT events are temporal: scrubbing to T=1.5 still projects
		// the painted 'plains' at x=30, which a shrink to 16 columns would
		// orphan off-grid. So the shrink must be REJECTED — the non-erased
		// interval [1, 2) is still visible. (Supersedes the earlier
		// latest-biome behavior that allowed this shrink.)
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 30, y: 0, biome: 'plains' }], command_complete: true }
				}
			})
		);
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 2,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 30, y: 0, biome: 'unset' }], command_complete: true }
				}
			})
		);
		await expect(
			mapIdRoute.PATCH(mkEvent({ params: { id: created.id }, body: { gridCellsX: 16 } }))
		).rejects.toMatchObject({ status: 409 });
	});

	it('PATCH allows shrinking when an in-bounds cell was painted then erased (codex P2, PR #58)', async () => {
		const created = (await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Map' } })))) as {
			id: string;
		};
		// Paint + erase a cell that stays WITHIN the new bounds — never OOB at
		// any T, so the shrink is allowed. Guards against the strict check
		// over-rejecting in-bounds history.
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 5, y: 3, biome: 'plains' }], command_complete: true }
				}
			})
		);
		await CREATE_EVENT(
			mkEvent({
				params: { id: created.id },
				body: {
					tPosition: 2,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 5, y: 3, biome: 'unset' }], command_complete: true }
				}
			})
		);
		const res = await mapIdRoute.PATCH(
			mkEvent({ params: { id: created.id }, body: { gridCellsX: 16, gridCellsY: 16 } })
		);
		const body = (await readJson(res)) as { gridCellsX: number };
		expect(body.gridCellsX).toBe(16);
	});

	it('PATCH returns 404 for missing id', async () => {
		await expect(
			mapIdRoute.PATCH(
				mkEvent({
					params: { id: '00000000-0000-0000-0000-000000000000' },
					body: { name: 'X' }
				})
			)
		).rejects.toMatchObject({ status: 404 });
	});

	it('PATCH returns 400 with no valid fields', async () => {
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Map' } }))
		);
		await expect(
			mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: {} })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('DELETE removes map', async () => {
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Bye' } }))
		);
		const res = await mapIdRoute.DELETE(
			mkEvent({ params: { id: created.id } })
		);
		expect(res.status).toBe(204);
		// Verify gone
		await expect(
			mapIdRoute.GET(mkEvent({ params: { id: created.id } }))
		).rejects.toMatchObject({ status: 404 });
	});

	it('DELETE returns 404 for missing id', async () => {
		await expect(
			mapIdRoute.DELETE(
				mkEvent({ params: { id: '00000000-0000-0000-0000-000000000000' } })
			)
		).rejects.toMatchObject({ status: 404 });
	});
});

describe('/api/maps/[id]/regions', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('replays a region draft on this map only and refuses a changed outline', async () => {
		const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Island' } })));
		const draftId = crypto.randomUUID();
		const polygon = [[0, 0], [20, 0], [0, 20]];
		const create = (shape = polygon) => CREATE_REGION(mkEvent({ params: { id }, body: { draftId, polygon: shape } }));
		const first = await readJson(await create());
		expect(await readJson(await create())).toEqual(first);
		expect(first.id).toBe(draftId);
		await expect(create([[0, 0], [30, 0], [0, 30]])).rejects.toMatchObject({ status: 409 });
		const map = await readJson(await mapIdRoute.GET(mkEvent({ params: { id } })));
		expect(map.regions.map((row: { id: string }) => row.id)).toEqual([draftId]);
		userId = (await seedTestUser(currentDb)).id;
		await expect(create()).rejects.toMatchObject({ status: 404 });
	});

	it('POST creates a region with valid polygon', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const polygon = [
			[0, 0],
			[100, 0],
			[100, 100],
			[0, 100]
		];
		const res = await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon }
			})
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.polygon).toEqual(polygon);
		// Slice 2 D1: color field removed from map_regions.
		expect(body.mapId).toBe(map.id);
		expect(body.locationId).toBeNull();
	});

	it('POST rejects polygon with < 3 vertices', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		await expect(
			CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon: [[0, 0], [1, 1]] }
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('POST rejects self-intersecting polygon', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		// Figure-8: crosses in the middle
		const polygon = [
			[0, 0],
			[100, 100],
			[100, 0],
			[0, 100]
		];
		await expect(
			CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon }
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('POST returns 404 for missing map', async () => {
		await expect(
			CREATE_REGION(
				mkEvent({
					params: { id: '00000000-0000-0000-0000-000000000000' },
					body: { polygon: [[0, 0], [1, 0], [1, 1]] }
				})
			)
		).rejects.toMatchObject({ status: 404 });
	});

	it('GET map returns regions alongside map data', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const polygon = [[0, 0], [50, 0], [50, 50], [0, 50]];
		await CREATE_REGION(
			mkEvent({ params: { id: map.id }, body: { polygon } })
		);
		const res = await mapIdRoute.GET(
			mkEvent({ params: { id: map.id } })
		);
		const body = await readJson(res);
		expect(body.regions).toHaveLength(1);
		expect(body.regions[0].polygon).toEqual(polygon);
	});
});

describe('/api/maps/[id]/regions/[rid]', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function setupMapWithRegion() {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const polygon = [[0, 0], [100, 0], [100, 100], [0, 100]];
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({ params: { id: map.id }, body: { polygon } })
			)
		);
		return { map, region };
	}

	// Slice 2 D1: color removed from map_regions; PATCH color is no longer
	// a supported operation. Test deleted intentionally — the field is gone,
	// not just renamed. Visual color now derives from faction_id.

	it('PATCH updates polygon', async () => {
		const { map, region } = await setupMapWithRegion();
		const newPolygon = [[10, 10], [90, 10], [90, 90], [10, 90]];
		const res = await regionIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, rid: region.id },
				body: { polygon: newPolygon }
			})
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.polygon).toEqual(newPolygon);
	});

	it('PATCH rejects self-intersecting polygon update', async () => {
		const { map, region } = await setupMapWithRegion();
		await expect(
			regionIdRoute.PATCH(
				mkEvent({
					params: { id: map.id, rid: region.id },
					body: { polygon: [[0, 0], [100, 100], [100, 0], [0, 100]] }
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH returns 404 for missing region', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		await expect(
			regionIdRoute.PATCH(
				mkEvent({
					params: {
						id: map.id,
						rid: '00000000-0000-0000-0000-000000000000'
					},
					body: { locationId: null }
				})
			)
		).rejects.toMatchObject({ status: 404 });
	});

	it('DELETE removes region', async () => {
		const { map, region } = await setupMapWithRegion();
		const res = await regionIdRoute.DELETE(
			mkEvent({ params: { id: map.id, rid: region.id } })
		);
		expect(res.status).toBe(204);
		// Verify gone from map GET
		const mapRes = await mapIdRoute.GET(
			mkEvent({ params: { id: map.id } })
		);
		const mapBody = await readJson(mapRes);
		expect(mapBody.regions).toHaveLength(0);
	});

	it('PATCH sets locationId to null', async () => {
		const { map, region } = await setupMapWithRegion();
		// First set a locationId via PATCH
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Forest' })
			.returning();
		await regionIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, rid: region.id },
				body: { locationId: loc.id }
			})
		);
		// Now set it to null
		const res = await regionIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, rid: region.id },
				body: { locationId: null }
			})
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.locationId).toBeNull();
	});

	// (Removed 2026-06-08) The "PATCH region color to null" test was obsolete: the
	// region-level color column was removed in Slice 2 D1 — visual color now derives
	// from faction_id (see the region faction PATCH test above, and the e2e
	// edit-in-place-recolor / world-map-faction-edit / settings-recolor specs).

	it('PATCH returns 400 with no valid fields', async () => {
		const { map, region } = await setupMapWithRegion();
		await expect(
			regionIdRoute.PATCH(
				mkEvent({
					params: { id: map.id, rid: region.id },
					body: {}
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('POST creates region with locationId', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Castle' })
			.returning();
		const polygon = [[0, 0], [100, 0], [100, 100]];
		const res = await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon, locationId: loc.id }
			})
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.locationId).toBe(loc.id);
		expect(body.mapId).toBe(map.id);
	});
});

describe('Map + Region cascade', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('deleting map cascades to regions', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon: [[0, 0], [50, 0], [50, 50]] }
			})
		);
		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon: [[10, 10], [60, 10], [60, 60]] }
			})
		);

		// Verify 2 regions
		let mapRes = await mapIdRoute.GET(mkEvent({ params: { id: map.id } }));
		expect((await readJson(mapRes)).regions).toHaveLength(2);

		// Delete map
		await mapIdRoute.DELETE(mkEvent({ params: { id: map.id } }));

		// Create new map, verify no regions leaked
		const map2 = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M2' } }))
		);
		mapRes = await mapIdRoute.GET(mkEvent({ params: { id: map2.id } }));
		expect((await readJson(mapRes)).regions).toHaveLength(0);
	});
});

describe('/api/maps/[id]/upload-image', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	// Minimal 1x1 white PNG (67 bytes)
	const pngBuffer = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
		'base64'
	);

	it.each(['duplicate', 'upload'])('does not %s another account’s map or write an image', async (action) => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Private' } })));
		const before = await currentDb.select().from(worldMaps);
		const anchors = await currentDb.select().from(mapAnchors);
		userId = (await seedTestUser(currentDb)).id;
		const file = new File([pngBuffer], 'test.png', { type: 'image/png' });
		const event = mkFormDataEvent({ params, file });
		const put = vi.fn();
		event.platform = { env: { MAP_UPLOADS: { put } } };
		const form = vi.spyOn(event.request, 'formData');
		const result = action === 'upload' ? uploadImageRoute.POST(event) : DUPLICATE_MAP(mkEvent({ params }));
		await expect(result).rejects.toMatchObject({ status: 404 });
		expect(form).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(await currentDb.select().from(worldMaps)).toEqual(before);
		expect(await currentDb.select().from(mapAnchors)).toEqual(anchors);
	});

	it('upload-image returns 404 for missing map', async () => {
		const file = new File([pngBuffer], 'test.png', { type: 'image/png' });
		await expect(
			uploadImageRoute.POST(
				mkFormDataEvent({
					params: { id: '00000000-0000-0000-0000-000000000000' },
					file
				})
			)
		).rejects.toMatchObject({ status: 404 });
	});

	it('upload-image returns 400 for no file', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		await expect(
			uploadImageRoute.POST(
				mkFormDataEvent({ params: { id: map.id } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('upload-image returns 400 for unsupported MIME type', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const file = new File([pngBuffer], 'test.txt', { type: 'text/plain' });
		await expect(
			uploadImageRoute.POST(
				mkFormDataEvent({ params: { id: map.id }, file })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('upload-image rejects file > 5 MB', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const limit = 5 * 1024 * 1024;
		const upload = (size: number) => {
			const file = new File([pngBuffer, new Uint8Array(size - pngBuffer.length)], 'big.png', { type: 'image/png' });
			const event = mkFormDataEvent({ params: { id: map.id }, file });
			event.platform = { env: { MAP_UPLOADS: { put: vi.fn() } } };
			return uploadImageRoute.POST(event);
		};
		expect((await upload(limit)).status).toBe(200);
		await expect(upload(limit + 1)).rejects.toMatchObject({
			status: 400, body: { message: expect.stringMatching(/5 MB/) }
		});
	});

	it('upload-image rejects invalid file extension', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const file = new File([pngBuffer], 'test.html', { type: 'image/png' });
		await expect(
			uploadImageRoute.POST(
				mkFormDataEvent({ params: { id: map.id }, file })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('Step 1: POST creates map linked to a Location', async () => {
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const res = await CREATE_MAP(
			mkEvent({ body: { name: 'Gondor map', locationId: loc.id } })
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		expect(body.locationId).toBe(loc.id);
	});

	it('Step 1: POST rejects locationId pointing at a non-Location entity', async () => {
		const [char] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Frodo' })
			.returning();
		await expect(
			CREATE_MAP(mkEvent({ body: { name: 'Bad', locationId: char.id } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('Step 1: PATCH links and unlinks locationId', async () => {
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Rivendell' })
			.returning();
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Map' } }))
		);
		expect(created.locationId).toBeNull();
		expect(created.locationInactiveAt).toBeNull();

		const linked = await readJson(
			await mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: { locationId: loc.id } })
			)
		);
		expect(linked.locationId).toBe(loc.id);
		expect(linked.locationInactiveAt).toBeNull();

		const unlinked = await readJson(
			await mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: { locationId: null } })
			)
		);
		expect(unlinked.locationId).toBeNull();
		expect(unlinked.locationInactiveAt).not.toBeNull();
	});

	it('Step 1: PATCH rejects re-link to a non-Location entity', async () => {
		const [char] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Character', name: 'Sam' })
			.returning();
		const created = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Map' } }))
		);
		await expect(
			mapIdRoute.PATCH(
				mkEvent({ params: { id: created.id }, body: { locationId: char.id } })
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('upload-image succeeds with valid PNG', async () => {
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'M' } }))
		);
		const file = new File([pngBuffer], 'test.png', { type: 'image/png' });
		const res = await uploadImageRoute.POST(
			mkFormDataEvent({ params: { id: map.id }, file })
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.baseImageUrl).toMatch(/^\/api\/maps\/file\//);
		expect(body.width).toBe(1);
		expect(body.height).toBe(1);
	});

	// The same minimal PNG with its IHDR width/height patched (the route reads
	// dims straight from the IHDR, no CRC/decode) lets us exercise any aspect.
	const widePng = Buffer.from(pngBuffer);
	widePng.writeUInt32BE(1600, 16);
	widePng.writeUInt32BE(900, 20);
	const tallPng = Buffer.from(pngBuffer);
	tallPng.writeUInt32BE(900, 16);
	tallPng.writeUInt32BE(1600, 20);

	it('first upload fits the grid to the image aspect → square cells', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const file = new File([widePng], 'wide.png', { type: 'image/png' });
		const body = await readJson(
			await uploadImageRoute.POST(mkFormDataEvent({ params: { id: map.id }, file }))
		);
		expect([body.width, body.height]).toEqual([1600, 900]);
		// 1600/32 === 900/18 === 50 → square cells.
		expect([body.gridCellsX, body.gridCellsY]).toEqual([32, 18]);
	});

	it('re-upload does NOT re-fit the grid (first-upload-only; protects painted cells)', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		// First upload: landscape → grid established at 32×18.
		await uploadImageRoute.POST(
			mkFormDataEvent({
				params: { id: map.id },
				file: new File([widePng], 'a.png', { type: 'image/png' })
			})
		);
		// Second upload: portrait — dimensions update, but the grid must stay as
		// it was established on the first upload (re-fitting could orphan terrain).
		const body = await readJson(
			await uploadImageRoute.POST(
				mkFormDataEvent({
					params: { id: map.id },
					file: new File([tallPng], 'b.png', { type: 'image/png' })
				})
			)
		);
		expect([body.width, body.height]).toEqual([900, 1600]);
		expect([body.gridCellsX, body.gridCellsY]).toEqual([32, 18]); // unchanged
	});

	// /review #3 (Codex): the brush needs an image, but the API can author
	// paint_cells on an image-less map. First-upload grid fitting must scan for
	// terrain (not just trust "no image ⇒ no terrain") or it could shrink the
	// grid under that terrain and orphan it.
	it('does NOT fit the grid when the map already has API-authored terrain', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		// Paint a cell on the still-image-less map via the API.
		await CREATE_EVENT(
			mkEvent({
				params: { id: map.id },
				body: {
					tPosition: 1,
					kind: 'paint_cells',
					payloadJsonb: { cells: [{ x: 0, y: 0, biome: 'Grass' }], command_complete: true }
				}
			})
		);
		const body = await readJson(
			await uploadImageRoute.POST(
				mkFormDataEvent({
					params: { id: map.id },
					file: new File([widePng], 'wide.png', { type: 'image/png' })
				})
			)
		);
		expect([body.width, body.height]).toEqual([1600, 900]);
		expect([body.gridCellsX, body.gridCellsY]).toEqual([32, 24]); // grid left at default
	});
});

// Regression: linking a region to a Location must materialize a part_of edge
// from that Location to the map's anchor Location, and removing/unlinking the
// region must drop the edge once it's no longer implied by any polygon.
describe('region → implied part_of edge', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function partOfRow(fromId: string, toId: string) {
		const rows = await currentDb
			.select()
			.from(relationships)
			.where(
				and(
					eq(relationships.storyId, userId),
					eq(relationships.fromId, fromId),
					eq(relationships.toId, toId),
					eq(relationships.type, 'part_of')
				)
			);
		return rows[0] ?? null;
	}

	const polygon = [
		[0, 0],
		[100, 0],
		[100, 100],
		[0, 100]
	];

	async function seedPlaces() {
		return currentDb.insert(entities).values(['West', 'East', 'City'].map((name) => ({
			storyId: userId, type: 'Location' as const, name
		}))).returning();
	}

	it('locks the story before adding a parent and rolls back a reverse link', async () => {
		const [a, b] = await seedPlaces();
		const west = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'West', locationId: a.id } })));
		const east = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'East', locationId: b.id } })));
		// Create Neutral first so its foreign key doesn't lock the story for us.
		await CREATE_REGION(mkEvent({ params: west, body: { polygon } }));
		// PGlite serializes transactions on one connection. Check for a locking
		// read inside the transaction, before the relationship is written.
		await currentDb.$client.exec(`
			CREATE FUNCTION require_story_lock() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NOT EXISTS (SELECT FROM stories WHERE id = NEW.user_id
					AND xmax::text::bigint = txid_current()) THEN
					RAISE EXCEPTION 'missing story lock';
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER check_lock BEFORE INSERT ON relationships
			FOR EACH ROW EXECUTE FUNCTION require_story_lock();
		`);
		// xmax alone also matches a shared lock, which won't serialize writers.
		const queries: string[] = [];
		const db = drizzle(currentDb.$client, { logger: { logQuery: (query) => queries.push(query) } });
		const draw = (id: string, locationId: string) => {
			const event = mkEvent({ params: { id }, body: { locationId, polygon } });
			event.locals.db = db;
			return CREATE_REGION(event);
		};
		expect((await draw(west.id, b.id)).status).toBe(201);
		const firstRead = queries.findIndex((q) => /from "?relationships"?\s/i.test(q));
		expect(firstRead).toBeGreaterThan(0);
		expect(queries.slice(0, firstRead)).toContainEqual(
			expect.stringMatching(/from "?stories"?\s.*for (no key )?update\b/i)
		);
		await expect(draw(east.id, a.id)).rejects.toMatchObject({ status: 400 });
		expect(await partOfRow(b.id, a.id)).not.toBeNull();
		expect((await readJson(await mapIdRoute.GET(mkEvent({ params: east })))).regions).toEqual([]);
	});

	async function draw(parent: string, child: string) {
		const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M', locationId: parent } })));
		const region = await readJson(await CREATE_REGION(mkEvent({ params: { id }, body: { polygon, locationId: child } })));
		return { id, rid: region.id };
	}

	it('restores the parent still drawn on the first map after removing a region', async () => {
		const [west, east, city] = await seedPlaces();
		await draw(west.id, city.id);
		const params = await draw(east.id, city.id);
		expect(await partOfRow(city.id, east.id)).not.toBeNull();
		await regionIdRoute.DELETE(mkEvent({ params }));
		expect(await partOfRow(city.id, west.id)).not.toBeNull();
		expect(await partOfRow(city.id, east.id)).toBeNull();
	});

	it('restores only the last unambiguous parent after removing two of three regions', async () => {
		const [west, east, city] = await seedPlaces();
		const [north] = await currentDb.insert(entities).values({ storyId: userId, name: 'North', type: 'Location' }).returning();
		await draw(west.id, city.id);
		const second = await draw(east.id, city.id);
		const third = await draw(north.id, city.id);
		expect(await partOfRow(city.id, north.id)).not.toBeNull();
		await regionIdRoute.DELETE(mkEvent({ params: third }));
		expect(await currentDb.select().from(relationships)).toEqual([]);
		await regionIdRoute.DELETE(mkEvent({ params: second }));
		expect(await partOfRow(city.id, west.id)).not.toBeNull();
	});

	it.each(['removing a third drawing', 'clearing the parent by hand'])(
		'applies a replacement before restoring the previous parent after %s', async (setup) => {
			const [west, east, city] = await seedPlaces();
			await draw(west.id, city.id);
			const params = await draw(east.id, city.id);
			if (setup === 'removing a third drawing') {
				const [north] = await currentDb.insert(entities).values({
					storyId: userId, name: 'North', type: 'Location'
				}).returning();
				const third = await draw(north.id, city.id);
				await regionIdRoute.DELETE(mkEvent({ params: third }));
			} else {
				await currentDb.delete(relationships).where(eq(relationships.fromId, city.id));
			}
			expect(await currentDb.select().from(relationships)).toEqual([]);
			await draw(city.id, east.id);
			const response = await regionIdRoute.PATCH(mkEvent({ params, body: { locationId: west.id } }));
			expect(response.status).toBe(200);
			const map = await readJson(await mapIdRoute.GET(mkEvent({ params })));
			expect(map.regions).toMatchObject([{ id: params.rid, locationId: west.id }]);
			expect(await partOfRow(west.id, east.id)).not.toBeNull();
			expect(await partOfRow(east.id, city.id)).not.toBeNull();
			expect(await partOfRow(city.id, west.id)).toBeNull();
		}
	);

	it('allows unlinking a region when restoring its previous parent would create a loop', async () => {
		const [west, east, city] = await seedPlaces();
		await draw(west.id, city.id);
		const params = await draw(east.id, city.id);
		await draw(city.id, west.id);
		const response = await regionIdRoute.PATCH(mkEvent({ params, body: { locationId: null } }));
		expect(response.status).toBe(200);
		const map = await readJson(await mapIdRoute.GET(mkEvent({ params })));
		expect(map.regions).toMatchObject([{ id: params.rid, locationId: null }]);
		expect(await partOfRow(west.id, city.id)).not.toBeNull();
		expect(await partOfRow(city.id, east.id)).toBeNull();
		expect(await partOfRow(city.id, west.id)).toBeNull();
	});

	it('never replaces another manual parent when removing a region', async () => {
		const [west, east, city] = await seedPlaces();
		await draw(west.id, city.id);
		const params = await draw(east.id, city.id);
		const [north] = await currentDb.insert(entities).values({ storyId: userId, name: 'North', type: 'Location' }).returning();
		const [edge] = await currentDb.update(relationships).set({ toId: north.id })
			.where(eq(relationships.fromId, city.id)).returning();
		expect(edge.toId).toBe(north.id);
		await regionIdRoute.DELETE(mkEvent({ params }));
		expect(await currentDb.select().from(relationships)).toEqual([edge]);
	});

	it.each(['unlink', 'relink', 'delete'])('keeps a plain manual parent on map %s', async (action) => {
		const [west, east, city] = await seedPlaces();
		const [edge] = await currentDb.insert(relationships).values({
			storyId: userId, fromId: city.id, toId: west.id, type: 'part_of'
		}).returning();
		const params = await draw(west.id, city.id);
		expect(await partOfRow(city.id, west.id)).toEqual(edge);
		if (action === 'delete') {
			expect((await mapIdRoute.DELETE(mkEvent({ params }))).status).toBe(204);
			await expect(mapIdRoute.GET(mkEvent({ params }))).rejects.toMatchObject({ status: 404 });
		} else {
			const locationId = action === 'unlink' ? null : east.id;
			await mapIdRoute.PATCH(mkEvent({ params, body: { locationId } }));
			expect((await readJson(await mapIdRoute.GET(mkEvent({ params })))).locationId).toBe(locationId);
		}
		expect(await currentDb.select().from(relationships)).toEqual([edge]);
	});

	it.each(['region', 'map'])('allows deleting a %s when restoring the old parent would create a loop', async (action) => {
		const [west, east, city] = await seedPlaces();
		await draw(west.id, city.id);
		const params = await draw(east.id, city.id);
		await draw(city.id, west.id);
		const reverse = await partOfRow(west.id, city.id);
		expect(reverse).not.toBeNull();
		const route = action === 'region' ? regionIdRoute : mapIdRoute;
		expect((await route.DELETE(mkEvent({ params }))).status).toBe(204);
		if (action === 'region') {
			expect((await readJson(await mapIdRoute.GET(mkEvent({ params })))).regions).toEqual([]);
			expect(await partOfRow(city.id, east.id)).toBeNull();
		} else {
			await expect(mapIdRoute.GET(mkEvent({ params }))).rejects.toMatchObject({ status: 404 });
			expect(await partOfRow(city.id, east.id)).not.toBeNull();
		}
		expect(await partOfRow(west.id, city.id)).toEqual(reverse);
		expect(await partOfRow(city.id, west.id)).toBeNull();
	});

	it('keeps a writer-labelled parent when drawing and erasing on either map', async () => {
		const [west, east, city] = await seedPlaces();
		const [edge] = await currentDb.insert(relationships).values({
			storyId: userId, fromId: city.id, toId: west.id, type: 'part_of', label: 'Home'
		}).returning();
		for (const parent of [west, east]) {
			const params = await draw(parent.id, city.id);
			expect(await partOfRow(city.id, west.id)).toEqual(edge);
			await regionIdRoute.DELETE(mkEvent({ params }));
			expect(await partOfRow(city.id, west.id)).toEqual(edge);
		}
	});

	it('uses the current map parent if the map was relinked while drawing', async () => {
		const [west, east, city] = await seedPlaces();
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M', locationId: west.id } })));
		const event = mkEvent({ params });
		event.request.json = async () => {
			await mapIdRoute.PATCH(mkEvent({ params, body: { locationId: east.id } }));
			return { locationId: city.id, polygon };
		};
		await CREATE_REGION(event);
		expect(await partOfRow(city.id, east.id)).not.toBeNull();
	});

	it.each(['unlink', 'replace', 'unlink after relink'])(
		'keeps a manual parent linked by a concurrent edit during %s', async (action) => {
			const [west, east, city] = await seedPlaces();
			const [edge] = await currentDb.insert(relationships).values({
				storyId: userId, fromId: city.id, toId: west.id, type: 'part_of'
			}).returning();
			const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'West', locationId: west.id } })));
			const initial = action === 'unlink after relink' ? east.id : null;
			const region = await readJson(await CREATE_REGION(mkEvent({ params: { id }, body: { polygon, locationId: initial } })));
			expect(region.locationId).toBe(initial);
			const params = { id, rid: region.id };
			const event = mkEvent({ params });
			const requested = action === 'replace' ? east.id : null;
			event.request.json = async () => {
				const linked = await regionIdRoute.PATCH(mkEvent({ params, body: { locationId: city.id } }));
				expect((await readJson(linked)).locationId).toBe(city.id);
				expect(await partOfRow(city.id, west.id)).toEqual(edge);
				return { locationId: requested };
			};
			expect((await regionIdRoute.PATCH(event)).status).toBe(200);
			const map = await readJson(await mapIdRoute.GET(mkEvent({ params })));
			expect(map.regions).toMatchObject([{ id: params.rid, locationId: requested }]);
			expect(await partOfRow(city.id, west.id)).toEqual(edge);
			if (requested) expect(await partOfRow(east.id, west.id)).not.toBeNull();
			else expect(await partOfRow(east.id, west.id)).toBeNull();
		}
	);

	it('rejects malformed location IDs on region add and edit', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Atlas' } })));
		const region = await readJson(await CREATE_REGION(mkEvent({ params, body: { polygon } })));
		const body = { polygon, locationId: 'invalid' };
		await expect.soft(CREATE_REGION(mkEvent({ params, body }))).rejects.toMatchObject({ status: 400 });
		await expect.soft(regionIdRoute.PATCH(mkEvent({ params: { id: params.id, rid: region.id }, body })))
			.rejects.toMatchObject({ status: 400 });
	});

	it.each(['create', 'edit'])('refuses another account’s location on region %s', async (action) => {
		const [parent, child] = await seedPlaces();
		const params = await draw(parent.id, child.id);
		const other = await seedTestUser(currentDb);
		const [location] = await currentDb.insert(entities).values({
			storyId: other.id, type: 'Location', name: 'Private'
		}).returning();
		const anchors = await currentDb.select().from(mapAnchors);
		const links = await currentDb.select().from(relationships);
		const event = mkEvent({ params, body: { polygon, locationId: location.id } });
		const result = action === 'create' ? CREATE_REGION(event) : regionIdRoute.PATCH(event);
		await expect(result).rejects.toMatchObject({ status: 400, body: { message: 'Location not found' } });
		expect(await currentDb.select().from(mapAnchors)).toEqual(anchors);
		expect(await currentDb.select().from(relationships)).toEqual(links);
	});

	it('POST region with locationId upserts part_of(L, P)', async () => {
		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const [child] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Minas Tirith' })
			.returning();
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Gondor map', locationId: parent.id } }))
		);

		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon, locationId: child.id }
			})
		);

		const edge = await partOfRow(child.id, parent.id);
		expect(edge).not.toBeNull();
	});

	it('DELETE region drops part_of(L, P) when it was the last polygon for L', async () => {
		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const [child] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Minas Tirith' })
			.returning();
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Gondor map', locationId: parent.id } }))
		);
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon, locationId: child.id }
				})
			)
		);
		expect(await partOfRow(child.id, parent.id)).not.toBeNull();

		await regionIdRoute.DELETE(
			mkEvent({ params: { id: map.id, rid: region.id } })
		);

		expect(await partOfRow(child.id, parent.id)).toBeNull();
	});

	it('DELETE region keeps part_of(L, P) when another polygon still references L', async () => {
		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const [child] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Minas Tirith' })
			.returning();
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Gondor map', locationId: parent.id } }))
		);
		const region1 = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon, locationId: child.id }
				})
			)
		);
		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: {
					polygon: [[200, 200], [300, 200], [300, 300], [200, 300]],
					locationId: child.id
				}
			})
		);

		await regionIdRoute.DELETE(
			mkEvent({ params: { id: map.id, rid: region1.id } })
		);

		expect(await partOfRow(child.id, parent.id)).not.toBeNull();
	});

	it('PATCH locationId change drops the old edge and adds the new one', async () => {
		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const [first] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Minas Tirith' })
			.returning();
		const [second] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Pelargir' })
			.returning();
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Gondor map', locationId: parent.id } }))
		);
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon, locationId: first.id }
				})
			)
		);
		expect(await partOfRow(first.id, parent.id)).not.toBeNull();

		await regionIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, rid: region.id },
				body: { locationId: second.id }
			})
		);

		expect(await partOfRow(first.id, parent.id)).toBeNull();
		expect(await partOfRow(second.id, parent.id)).not.toBeNull();
	});

	it('PATCH locationId to null drops the implied edge', async () => {
		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Gondor' })
			.returning();
		const [child] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Minas Tirith' })
			.returning();
		const map = await readJson(
			await CREATE_MAP(mkEvent({ body: { name: 'Gondor map', locationId: parent.id } }))
		);
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon, locationId: child.id }
				})
			)
		);
		expect(await partOfRow(child.id, parent.id)).not.toBeNull();

		await regionIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, rid: region.id },
				body: { locationId: null }
			})
		);

		expect(await partOfRow(child.id, parent.id)).toBeNull();
	});
});

describe('removeImpliedPartOf — cross-map sibling check (Codex P1)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('preserves the part_of edge when a sibling variant map still draws the child region', async () => {
		const polygon = [
			[0, 0],
			[10, 0],
			[10, 10],
			[0, 10]
		];

		const { seedActs } = await import('../helpers/test-db.js');
		const { act0, act1, act2 } = await seedActs(currentDb, userId);

		const [parent] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Parent', position: 0 })
			.returning();
		const [child] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Child', position: 1 })
			.returning();

		// Two non-overlapping variant maps for the same parent location.
		// Bounds [act0,act0] and [act2,act2] — different position ranges,
		// neither is a default, so the one-default-per-location and
		// variant-no-overlap constraints both pass.
		const mapA = await readJson(
			await CREATE_MAP(
				mkEvent({
					body: {
						name: 'Parent map A',
						locationId: parent.id,
						startActId: act0,
						endActId: act0
					}
				})
			)
		);
		const mapB = await readJson(
			await CREATE_MAP(
				mkEvent({
					body: {
						name: 'Parent map B',
						locationId: parent.id,
						startActId: act2,
						endActId: act2
					}
				})
			)
		);
		void act1;

		// Draw the child on BOTH maps.
		const regionA = await readJson(
			await CREATE_REGION(
				mkEvent({ params: { id: mapA.id }, body: { polygon, locationId: child.id } })
			)
		);
		await CREATE_REGION(
			mkEvent({ params: { id: mapB.id }, body: { polygon, locationId: child.id } })
		);

		// The implied edge should exist.
		const edgeBefore = await currentDb
			.select()
			.from(relationships)
			.where(
				and(
					eq(relationships.fromId, child.id),
					eq(relationships.toId, parent.id),
					eq(relationships.type, 'part_of')
				)
			);
		expect(edgeBefore).toHaveLength(1);

		// Delete the region on mapA. Edge MUST survive because mapB still draws it.
		await regionIdRoute.DELETE(
			mkEvent({ params: { id: mapA.id, rid: regionA.id } })
		);

		const edgeAfter = await currentDb
			.select()
			.from(relationships)
			.where(
				and(
					eq(relationships.fromId, child.id),
					eq(relationships.toId, parent.id),
					eq(relationships.type, 'part_of')
				)
			);
		expect(edgeAfter).toHaveLength(1);
	});
});

describe('POST /api/maps — scene-FK normalization (Codex P2)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('drops scene FKs when their parent act FK is absent (default-variant payload)', async () => {
		const { seedActs } = await import('../helpers/test-db.js');
		const { act0 } = await seedActs(currentDb, userId);
		const [scene] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Scene', parentId: act0, name: 'Scene A', position: 0 })
			.returning();

		const res = await CREATE_MAP(
			mkEvent({ body: { name: 'Default-ish', startSceneId: scene.id, endSceneId: scene.id } })
		);
		expect(res.status).toBe(201);
		const body = await readJson(res);
		// Without parent act FKs, both scene FKs must be cleared so the row is a
		// well-formed default variant (no half-anchored state).
		expect(body.startActId).toBeNull();
		expect(body.endActId).toBeNull();
		expect(body.startSceneId).toBeNull();
		expect(body.endSceneId).toBeNull();
		expect(body.startPosition).toBeNull();
		expect(body.endPosition).toBeNull();
	});
});

describe('recomputeWorldMapVariantsAll — degenerate-variant normalization (Codex P1)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('unlinks degenerate variant when an existing default for the same Location would conflict', async () => {
		const { seedActs } = await import('../helpers/test-db.js');
		const { recomputeWorldMapVariantsAll } = await import(
			'../../src/lib/server/world-maps.js'
		);
		const { worldMaps } = await import('../../src/lib/server/db/schema.js');
		const { act0, act1 } = await seedActs(currentDb, userId);

		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Mordor', position: 0 })
			.returning();

		// Default variant for the location (start_position IS NULL).
		await CREATE_MAP(mkEvent({ body: { name: 'Mordor default', locationId: loc.id } }));
		// Scoped variant anchored to act0→act1.
		const scoped = await readJson(
			await CREATE_MAP(
				mkEvent({
					body: {
						name: 'Mordor act0-1',
						locationId: loc.id,
						startActId: act0,
						endActId: act1
					}
				})
			)
		);

		// Simulate ON DELETE SET NULL on endActId — leaves scoped row degenerate
		// (one act FK surviving) with stale start_position.
		await currentDb
			.update(worldMaps)
			.set({ endActId: null })
			.where(eq(worldMaps.id, scoped.id));

		// Recompute must not throw on the unique-index conflict.
		await expect(recomputeWorldMapVariantsAll(currentDb, userId)).resolves.toBeGreaterThanOrEqual(1);

		const [after] = await currentDb
			.select()
			.from(worldMaps)
			.where(eq(worldMaps.id, scoped.id));
		// Degenerate row got unlinked from the location to avoid the duplicate-default collision.
		expect(after.locationId).toBeNull();
		expect(after.startActId).toBeNull();
		expect(after.endActId).toBeNull();
		expect(after.startPosition).toBeNull();
		expect(after.endPosition).toBeNull();
	});

	it('clears bounds in-place when degenerate variant has no conflicting default', async () => {
		const { seedActs } = await import('../helpers/test-db.js');
		const { recomputeWorldMapVariantsAll } = await import(
			'../../src/lib/server/world-maps.js'
		);
		const { worldMaps } = await import('../../src/lib/server/db/schema.js');
		const { act0, act1 } = await seedActs(currentDb, userId);

		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Shire', position: 0 })
			.returning();

		// Only a scoped variant; no default exists.
		const scoped = await readJson(
			await CREATE_MAP(
				mkEvent({
					body: {
						name: 'Shire act0-1',
						locationId: loc.id,
						startActId: act0,
						endActId: act1
					}
				})
			)
		);

		await currentDb
			.update(worldMaps)
			.set({ startActId: null })
			.where(eq(worldMaps.id, scoped.id));

		await expect(recomputeWorldMapVariantsAll(currentDb, userId)).resolves.toBeGreaterThanOrEqual(1);

		const [after] = await currentDb
			.select()
			.from(worldMaps)
			.where(eq(worldMaps.id, scoped.id));
		// No conflict, so the row stays linked and just becomes the default.
		expect(after.locationId).toBe(loc.id);
		expect(after.startActId).toBeNull();
		expect(after.endActId).toBeNull();
		expect(after.startPosition).toBeNull();
		expect(after.endPosition).toBeNull();
	});
});

// Slice 1b A1 — every world_maps row gets a baseline anchor at
// t_position=-Infinity so the Pixi renderer (which reads state via
// projectState) doesn't render an empty map under ?renderer=pixi.
// G1 covers POST /api/maps; G2 covers POST /api/maps/[id]/duplicate.
describe('Slice 1b — baseline anchor invariant (G1 + G2)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('G1: POST /api/maps inserts one baseline anchor at -Infinity with empty state', async () => {
		const res = await CREATE_MAP(mkEvent({ body: { name: 'Fresh Map' } }));
		expect(res.status).toBe(201);
		const map = await readJson(res);

		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		expect(anchors).toHaveLength(1);
		// Drizzle's doublePrecision round-trips Number.NEGATIVE_INFINITY as the
		// JS constant; Postgres stores it as -Infinity (float8 special value).
		expect(anchors[0].tPosition).toBe(Number.NEGATIVE_INFINITY);
		expect(anchors[0].stateJsonb).toEqual({
			regions: [],
			artifacts: [],
			chains: [],
			// Slice 3 invariant: baseline anchors include cells: [] so
			// projection.ts can read state_jsonb.cells unconditionally.
			cells: [],
			// WM3 Slice A (F22): baseline anchors include strokes: [] too.
			strokes: []
		});
	});

	it('G1: anchor + map insert is atomic when the second write fails', async () => {
		await currentDb.$client.exec(`
			CREATE FUNCTION reject_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF EXISTS (SELECT FROM world_maps WHERE id = NEW.world_map_id) THEN
					RAISE EXCEPTION 'baseline insert failed';
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER fail_baseline BEFORE INSERT ON map_anchors
			FOR EACH ROW EXECUTE FUNCTION reject_baseline();
		`);
		await expect(CREATE_MAP(mkEvent({ body: { name: 'M' } }))).rejects.toMatchObject({
			cause: { message: 'baseline insert failed' }
		});
		expect(await currentDb.select().from(worldMaps)).toEqual([]);
		expect(await currentDb.select().from(mapAnchors)).toEqual([]);
	});

	it('G1: a duplicate default map leaves the first map and its baseline intact', async () => {
		// Trip the "default variant already exists" check with a duplicate locationId.
		// First map for the location succeeds; second should fail at the worldMaps
		// insert (unique partial index) before any anchor is created.
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Loc' })
			.returning();
		await CREATE_MAP(mkEvent({ body: { name: 'A', locationId: loc.id } }));
		await expect(
			CREATE_MAP(mkEvent({ body: { name: 'B', locationId: loc.id } }))
		).rejects.toMatchObject({ status: 409 });

		const maps = await currentDb
			.select()
			.from(worldMaps)
			.where(eq(worldMaps.storyId, userId));
		expect(maps).toHaveLength(1);
		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, maps[0].id));
		expect(anchors).toHaveLength(1);
	});

	it('G2: duplicateMap creates a baseline anchor referencing the cloned regions, not the source regions', async () => {
		// Source map with two regions linked to two Locations.
		const [locA] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'A' })
			.returning();
		const [locB] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'B' })
			.returning();
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Source' } }));
		const source = await readJson(sourceRes);

		const regionA = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: source.id },
					body: {
						locationId: locA.id,
						polygon: [[0, 0], [0, 10], [10, 10]]
					}
				})
			)
		);
		const regionB = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: source.id },
					body: {
						locationId: locB.id,
						polygon: [[20, 20], [20, 30], [30, 30]]
					}
				})
			)
		);

		const cloneRes = await DUPLICATE_MAP(
			mkEvent({ params: { id: source.id } })
		);
		expect(cloneRes.status).toBe(201);
		const clone = await readJson(cloneRes);
		expect(clone.regions).toHaveLength(2);

		// Anchor's region_ids must point at the CLONE's regions, not the source's.
		// Stale source-region refs would lazy-GC under projection and render an
		// empty map under ?renderer=pixi — the iron-rule parity violation A1
		// exists to prevent.
		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, clone.id));
		expect(anchors).toHaveLength(1);
		expect(anchors[0].tPosition).toBe(Number.NEGATIVE_INFINITY);

		const state = anchors[0].stateJsonb as {
			regions: { region_id: string; faction_id: string | null }[];
			artifacts: unknown[];
			chains: unknown[];
		};
		expect(state.regions).toHaveLength(2);
		const cloneRegionIds = clone.regions.map((r: { id: string }) => r.id).sort();
		const anchorRegionIds = state.regions.map((r) => r.region_id).sort();
		expect(anchorRegionIds).toEqual(cloneRegionIds);
		// No anchor entry should reference a SOURCE region id.
		const sourceRegionIds = new Set([regionA.id, regionB.id]);
		for (const ref of state.regions) {
			expect(sourceRegionIds.has(ref.region_id)).toBe(false);
		}
		// Slice 2 D1: faction_id is set to the user's Neutral faction
		// (created by the migration / signup hook / ensureNeutralFaction).
		// Color field no longer present.
		for (const ref of state.regions) {
			expect(ref.faction_id).toBeTruthy();
		}
		expect(state.artifacts).toEqual([]);
		expect(state.chains).toEqual([]);
	});

	it('G2: duplicating a region-less map still produces one baseline anchor with empty regions', async () => {
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Empty' } }));
		const source = await readJson(sourceRes);
		const cloneRes = await DUPLICATE_MAP(
			mkEvent({ params: { id: source.id } })
		);
		const clone = await readJson(cloneRes);

		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, clone.id));
		expect(anchors).toHaveLength(1);
		expect(anchors[0].stateJsonb).toEqual({
			regions: [],
			artifacts: [],
			chains: [],
			// Slice 3 invariant: duplicate writers include cells: [].
			cells: [],
			// WM3 Slice A (F22): duplicate writers include strokes: [] too.
			strokes: []
		});
	});

	it('G2: duplicating a map copies its grid calibration but not its terrain (codex P2, PR #58)', async () => {
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Calibrated' } }));
		const source = await readJson(sourceRes);
		// Calibrate the source: hex, custom cell counts, scale, grid hidden.
		await mapIdRoute.PATCH(
			mkEvent({
				params: { id: source.id },
				body: {
					gridType: 'hex',
					gridCellsX: 48,
					gridCellsY: 40,
					gridScaleUnit: 'mi',
					gridScaleValue: 5,
					gridVisible: false
				}
			})
		);
		const cloneRes = await DUPLICATE_MAP(mkEvent({ params: { id: source.id } }));
		const clone = (await readJson(cloneRes)) as {
			id: string;
			gridType: string;
			gridCellsX: number;
			gridCellsY: number;
			gridScaleUnit: string;
			gridScaleValue: number;
			gridVisible: boolean;
		};
		expect(clone.gridType).toBe('hex');
		expect(clone.gridCellsX).toBe(48);
		expect(clone.gridCellsY).toBe(40);
		expect(clone.gridScaleUnit).toBe('mi');
		expect(clone.gridScaleValue).toBe(5);
		expect(clone.gridVisible).toBe(false);
		// Terrain is NOT cloned — the baseline anchor still starts empty.
		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, clone.id));
		expect(anchors).toHaveLength(1);
		expect((anchors[0].stateJsonb as { cells: unknown[] }).cells).toEqual([]);
	});

	it('G2: source map keeps its own baseline anchor untouched after duplicate', async () => {
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Source' } }));
		const source = await readJson(sourceRes);
		await CREATE_REGION(mkEvent({
			params: { id: source.id }, body: { polygon: [[0, 0], [1, 0], [0, 1]] }
		}));
		const sourceAnchorsBefore = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, source.id));

		expect(sourceAnchorsBefore[0].stateJsonb).toMatchObject({ regions: [expect.objectContaining({ polygon: expect.any(Array) })] });
		expect((await DUPLICATE_MAP(mkEvent({ params: { id: source.id } }))).status).toBe(201);

		const sourceAnchorsAfter = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, source.id));
		expect(sourceAnchorsAfter).toEqual(sourceAnchorsBefore);
	});
});

// Slice 1b A3 — region write-through to anchor state_jsonb.regions[].
// G6 extends Δ1b-F to cover all three region CRUD verbs (POST/PATCH/DELETE).
// Iron-rule parity: under ?renderer=pixi, projectState reads regions from
// the anchor's state_jsonb; under ?renderer=leaflet, regions are read
// directly from the map_regions table. Both must stay consistent.
describe('Slice 1b — region write-through (G6)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function readAnchor(mapId: string) {
		const rows = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, mapId));
		expect(rows).toHaveLength(1); // baseline anchor only in these tests
		return rows[0];
	}

	it('POST /api/maps/[id]/regions adds the new region to every anchor', async () => {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);

		// Baseline anchor starts with regions: [] (per commit 3a).
		const before = await readAnchor(map.id);
		const beforeState = before.stateJsonb as {
			regions: Array<{ region_id: string }>;
		};
		expect(beforeState.regions).toEqual([]);

		const regionRes = await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: {
					polygon: [[0, 0], [0, 10], [10, 10]]
				}
			})
		);
		const region = await readJson(regionRes);

		const after = await readAnchor(map.id);
		const afterState = after.stateJsonb as {
			regions: Array<{ region_id: string; faction_id: string | null }>;
		};
		expect(afterState.regions).toHaveLength(1);
		// Slice 2 D1: faction_id is the user's Neutral faction. Color field
		// is no longer written by the POST flow.
		expect(afterState.regions[0].region_id).toBe(region.id);
		expect(afterState.regions[0].faction_id).toBeTruthy();
	});

	// Slice 2 D1: "PATCH updates color in anchor state" and "PATCH preserves
	// faction_id during color edit" were tests against the now-removed
	// color column. Tests deleted intentionally; faction-overlay survival
	// during polygon edits is covered by T4 anchor-schema work.

	it('DELETE /api/maps/[id]/regions/[rid] removes the region from anchor state', async () => {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon: [[0, 0], [0, 10], [10, 10]] }
				})
			)
		);

		await regionIdRoute.DELETE(
			mkEvent({ params: { id: map.id, rid: region.id } })
		);

		const after = await readAnchor(map.id);
		const afterState = after.stateJsonb as {
			regions: Array<{ region_id: string }>;
		};
		expect(afterState.regions).toEqual([]);
	});

	it('multiple anchors on the same map all see the write-through', async () => {
		// Manually seed a second anchor so the fan-out has more than one
		// target. Slice 1b only exposes user-authored anchors via the
		// snapshot UX, so this test simulates that pre-existing state.
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		await currentDb.insert(mapAnchors).values({
			worldMapId: map.id,
			tPosition: 5,
			stateJsonb: { regions: [], artifacts: [], chains: [] }
		});

		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon: [[0, 0], [0, 10], [10, 10]] }
				})
			)
		);

		const allAnchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		expect(allAnchors).toHaveLength(2);
		for (const a of allAnchors) {
			const state = a.stateJsonb as { regions: Array<{ region_id: string }> };
			expect(state.regions.map((r) => r.region_id)).toContain(region.id);
		}
	});
});

describe('Slice 2 D5 — cursor pagination', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function makeMapWith(eventCount: number): Promise<string> {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'P' } }));
		const map = await readJson(mapRes);
		if (eventCount === 0) return map.id;
		// Direct DB insert is dramatically faster than POSTing N events.
		// Slice 1b's POST /events runs the polymorphic-FK validator + the
		// projection-readiness chain on every call. For pagination tests
		// we only need ordered rows; the validation paths are covered
		// elsewhere.
		const rows = [];
		for (let i = 0; i < eventCount; i++) {
			rows.push({
				worldMapId: map.id,
				tPosition: i,
				kind: 'transfer_region',
				// payload references non-existent ids; projection skips
				// unresolvable refs (lazy GC, design doc line 268). Fine
				// for pagination ordering tests.
				payloadJsonb: { region_id: crypto.randomUUID(), new_faction_id: crypto.randomUUID() }
			});
		}
		await currentDb.insert(mapEvents).values(rows);
		return map.id;
	}

	function listUrl(path: string, params: Record<string, string>): URL {
		const u = new URL(`http://localhost${path}`);
		for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
		return u;
	}

	it('paginates events: 1500 rows + limit=500 → 3 pages, then next_cursor null', async () => {
		const mapId = await makeMapWith(1500);
		const collected: unknown[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const params: Record<string, string> = { limit: '500' };
			if (cursor) params.after = cursor;
			const res = await LIST_EVENTS(
				mkEvent({ url: listUrl(`/api/maps/${mapId}/events`, params), params: { id: mapId } })
			);
			const body = await readJson(res);
			collected.push(...body.rows);
			cursor = body.next_cursor;
			pages++;
			if (pages > 5) throw new Error('pagination loop did not terminate');
		} while (cursor != null);
		expect(pages).toBe(3); // 500 + 500 + 500 → last page non-full → null
		expect(collected).toHaveLength(1500);
		// Stable ordering: t_position ascending.
		const positions = collected.map((r) => (r as { tPosition: number }).tPosition);
		const sorted = [...positions].sort((a, b) => a - b);
		expect(positions).toEqual(sorted);
	});

	it('returns next_cursor: null when result page is non-full', async () => {
		const mapId = await makeMapWith(7);
		const res = await LIST_EVENTS(
			mkEvent({ url: listUrl(`/api/maps/${mapId}/events`, { limit: '10' }), params: { id: mapId } })
		);
		const body = await readJson(res);
		expect(body.rows).toHaveLength(7);
		expect(body.next_cursor).toBeNull();
	});

	it('returns next_cursor: null on empty list', async () => {
		const mapId = await makeMapWith(0);
		const res = await LIST_EVENTS(
			mkEvent({ url: listUrl(`/api/maps/${mapId}/events`, {}), params: { id: mapId } })
		);
		const body = await readJson(res);
		expect(body.rows).toEqual([]);
		expect(body.next_cursor).toBeNull();
	});

	it('rejects malformed cursor with 400', async () => {
		const mapId = await makeMapWith(5);
		await expect(
			LIST_EVENTS(
				mkEvent({
					url: listUrl(`/api/maps/${mapId}/events`, { after: 'not-a-real-cursor' }),
					params: { id: mapId }
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('cursor does not leak across users (auth-isolation)', async () => {
		const mapIdA = await makeMapWith(20);
		// Get user A's cursor at the end of page 1.
		const resA = await LIST_EVENTS(
			mkEvent({
				url: listUrl(`/api/maps/${mapIdA}/events`, { limit: '10' }),
				params: { id: mapIdA }
			})
		);
		const bodyA = await readJson(resA);
		expect(bodyA.next_cursor).not.toBeNull();
		const cursorFromUserA = bodyA.next_cursor as string;

		// User B tries to use user A's cursor against their OWN map (different mapId).
		// Even if the cursor decodes, ownership check blocks at the route level.
		const userB = await seedTestUser(currentDb, { name: 'B', email: 'b@b.com' });
		const prevUserId = userId;
		userId = userB.id;
		const mapIdB = await makeMapWith(5);
		// User B requests A's map with A's cursor → 404 (ownership guard).
		await expect(
			LIST_EVENTS(
				mkEvent({
					url: listUrl(`/api/maps/${mapIdA}/events`, {
						limit: '10',
						after: cursorFromUserA
					}),
					params: { id: mapIdA }
				})
			)
		).rejects.toMatchObject({ status: 404 });
		// User B requests B's map with A's cursor → cursor is opaque but
		// the rows it filters are B's rows; user A's data does not leak.
		const resB = await LIST_EVENTS(
			mkEvent({
				url: listUrl(`/api/maps/${mapIdB}/events`, {
					limit: '10',
					after: cursorFromUserA
				}),
				params: { id: mapIdB }
			})
		);
		const bodyB = await readJson(resB);
		// User B's events come AFTER user A's cursor at (t=9), so user B
		// only sees B's events with t_position > 9 — that's 0 events if
		// B's seeded events are at t=0..4. The point is rows.length is
		// scoped to B's map regardless of A's cursor.
		for (const row of bodyB.rows) {
			expect((row as { worldMapId: string }).worldMapId).toBe(mapIdB);
		}
		userId = prevUserId;
	});

	it('anchors paginate with the same scheme', async () => {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'A' } }));
		const map = await readJson(mapRes);
		// The baseline anchor at t=-Infinity is already there; add 14 more.
		const anchorRows = [];
		for (let i = 0; i < 14; i++) {
			anchorRows.push({
				worldMapId: map.id,
				tPosition: i + 1,
				stateJsonb: { regions: [], artifacts: [], chains: [] }
			});
		}
		await currentDb.insert(mapAnchors).values(anchorRows);

		const res1 = await LIST_ANCHORS(
			mkEvent({
				url: listUrl(`/api/maps/${map.id}/anchors`, { limit: '10' }),
				params: { id: map.id }
			})
		);
		const body1 = await readJson(res1);
		expect(body1.rows).toHaveLength(10);
		expect(body1.next_cursor).not.toBeNull();

		const res2 = await LIST_ANCHORS(
			mkEvent({
				url: listUrl(`/api/maps/${map.id}/anchors`, {
					limit: '10',
					after: body1.next_cursor as string
				}),
				params: { id: map.id }
			})
		);
		const body2 = await readJson(res2);
		expect(body2.rows.length).toBeGreaterThan(0);
		expect(body2.next_cursor).toBeNull();
		// No duplicates across pages.
		const ids1 = new Set(body1.rows.map((r: { id: string }) => r.id));
		for (const r of body2.rows as Array<{ id: string }>) expect(ids1.has(r.id)).toBe(false);
	});

	it('factions paginate by createdAt', async () => {
		const factionRows = [];
		for (let i = 0; i < 12; i++) {
			factionRows.push({
				storyId: userId,
				name: `F${i}`,
				color: '#ff0000'
			});
		}
		await currentDb.insert(factions).values(factionRows);

		const res1 = await LIST_FACTIONS(
			mkEvent({ url: listUrl('/api/factions', { limit: '5' }) })
		);
		const body1 = await readJson(res1);
		expect(body1.rows).toHaveLength(5);
		expect(body1.next_cursor).not.toBeNull();

		const res2 = await LIST_FACTIONS(
			mkEvent({
				url: listUrl('/api/factions', { limit: '5', after: body1.next_cursor as string })
			})
		);
		const body2 = await readJson(res2);
		expect(body2.rows).toHaveLength(5);

		const res3 = await LIST_FACTIONS(
			mkEvent({
				url: listUrl('/api/factions', { limit: '5', after: body2.next_cursor as string })
			})
		);
		const body3 = await readJson(res3);
		expect(body3.rows).toHaveLength(2);
		expect(body3.next_cursor).toBeNull();
	});
});

describe('Slice 2 D1 — factions.is_system guards', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function makeFaction(opts: { isSystem?: boolean } = {}): Promise<{ id: string }> {
		// CREATE_FACTION goes through the validated POST, which doesn't
		// expose is_system. For the is_system=true row used by these tests
		// we insert directly — that mirrors how the migration seeds the
		// per-user Neutral on user creation (T3).
		if (opts.isSystem) {
			const [row] = await currentDb
				.insert(factions)
				.values({ storyId: userId, name: 'Neutral', color: '#9CA3AF', isSystem: true })
				.returning();
			return { id: row.id };
		}
		const res = await CREATE_FACTION(
			mkEvent({ body: { name: 'Allies', color: '#2dd4bf' } })
		);
		return (await readJson(res)) as { id: string };
	}

	it('DELETE on is_system=true returns 422', async () => {
		const sys = await makeFaction({ isSystem: true });
		await expect(
			factionIdRoute.DELETE(mkEvent({ params: { id: sys.id } }))
		).rejects.toMatchObject({ status: 422 });
		// Row still exists.
		const remaining = await currentDb
			.select({ id: factions.id })
			.from(factions)
			.where(eq(factions.id, sys.id));
		expect(remaining).toHaveLength(1);
	});

	it('DELETE on is_system=false still works (no regression)', async () => {
		const normal = await makeFaction();
		const res = await factionIdRoute.DELETE(mkEvent({ params: { id: normal.id } }));
		expect(res.status).toBe(204);
	});

	it('PATCH cannot set isSystem on a normal faction', async () => {
		const normal = await makeFaction();
		await expect(
			factionIdRoute.PATCH(
				mkEvent({ params: { id: normal.id }, body: { isSystem: true } })
			)
		).rejects.toMatchObject({ status: 422 });
	});

	it('PATCH name/color on a system faction is allowed (user owns it)', async () => {
		const sys = await makeFaction({ isSystem: true });
		const res = await factionIdRoute.PATCH(
			mkEvent({
				params: { id: sys.id },
				body: { name: 'Independent', color: '#888888' }
			})
		);
		expect(res.status).toBe(200);
		const body = await readJson(res);
		expect(body.name).toBe('Independent');
		expect(body.isSystem).toBe(true);
	});

	it('partial unique index rejects a second is_system row for the same user', async () => {
		await makeFaction({ isSystem: true });
		await expect(
			currentDb
				.insert(factions)
				.values({ storyId: userId, name: 'Neutral2', color: '#000000', isSystem: true })
		).rejects.toThrow();
	});

	it('two different users can each have their own is_system row', async () => {
		await makeFaction({ isSystem: true });
		const userB = await seedTestUser(currentDb, { name: 'B', email: 'b@b.com' });
		// Direct insert — partial unique is scoped per user_id, so this
		// must succeed.
		const [bRow] = await currentDb
			.insert(factions)
			.values({ storyId: userB.id, name: 'Neutral', color: '#9CA3AF', isSystem: true })
			.returning();
		expect(bRow.isSystem).toBe(true);
	});

	it('CREATE_FACTION never produces an is_system row', async () => {
		const created = await readJson(
			await CREATE_FACTION(mkEvent({ body: { name: 'X', color: '#ff0000' } }))
		);
		expect(created.isSystem).toBe(false);
	});
});

describe('Slice 2 D1 — Neutral faction backfill (T3)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('first region POST creates a Neutral faction for the user', async () => {
		// Before any region is created, no factions exist for this user.
		const before = await currentDb
			.select()
			.from(factions)
			.where(eq(factions.storyId, userId));
		expect(before).toHaveLength(0);

		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon: [[0, 0], [0, 10], [10, 10]] }
			})
		);

		const after = await currentDb
			.select()
			.from(factions)
			.where(eq(factions.storyId, userId));
		expect(after).toHaveLength(1);
		expect(after[0].isSystem).toBe(true);
		expect(after[0].name).toBe('Neutral');
		expect(after[0].color).toBe('#9ca3af');
	});

	it('subsequent region POSTs do not create a second Neutral (idempotent)', async () => {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		await CREATE_REGION(
			mkEvent({ params: { id: map.id }, body: { polygon: [[0, 0], [0, 10], [10, 10]] } })
		);
		await CREATE_REGION(
			mkEvent({ params: { id: map.id }, body: { polygon: [[20, 20], [20, 30], [30, 30]] } })
		);

		const all = await currentDb
			.select()
			.from(factions)
			.where(and(eq(factions.storyId, userId), eq(factions.isSystem, true)));
		expect(all).toHaveLength(1);
	});

	it('anchor regions[] entries point at the user Neutral faction id', async () => {
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		await CREATE_REGION(
			mkEvent({ params: { id: map.id }, body: { polygon: [[0, 0], [0, 10], [10, 10]] } })
		);

		const [neutral] = await currentDb
			.select({ id: factions.id })
			.from(factions)
			.where(and(eq(factions.storyId, userId), eq(factions.isSystem, true)));

		const [anchor] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const state = anchor.stateJsonb as {
			regions: Array<{ region_id: string; faction_id: string }>;
		};
		expect(state.regions).toHaveLength(1);
		expect(state.regions[0].faction_id).toBe(neutral.id);
	});

	it('two users get distinct Neutral factions (per-user partitioning)', async () => {
		const mapA = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'A' } })));
		await CREATE_REGION(
			mkEvent({ params: { id: mapA.id }, body: { polygon: [[0, 0], [0, 10], [10, 10]] } })
		);
		const userB = await seedTestUser(currentDb, { name: 'B', email: 'b@b.com' });
		const prevUserId = userId;
		userId = userB.id;
		const mapB = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'B' } })));
		await CREATE_REGION(
			mkEvent({ params: { id: mapB.id }, body: { polygon: [[0, 0], [0, 10], [10, 10]] } })
		);
		userId = prevUserId;

		const aNeutral = await currentDb
			.select({ id: factions.id })
			.from(factions)
			.where(and(eq(factions.storyId, prevUserId), eq(factions.isSystem, true)));
		const bNeutral = await currentDb
			.select({ id: factions.id })
			.from(factions)
			.where(and(eq(factions.storyId, userB.id), eq(factions.isSystem, true)));
		expect(aNeutral).toHaveLength(1);
		expect(bNeutral).toHaveLength(1);
		expect(aNeutral[0].id).not.toBe(bNeutral[0].id);
	});

	it('duplicate map uses Neutral as faction_id on cloned regions', async () => {
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Source' } }));
		const source = await readJson(sourceRes);
		await CREATE_REGION(
			mkEvent({ params: { id: source.id }, body: { polygon: [[0, 0], [0, 10], [10, 10]] } })
		);

		const cloneRes = await DUPLICATE_MAP(mkEvent({ params: { id: source.id } }));
		const clone = await readJson(cloneRes);

		const [neutral] = await currentDb
			.select({ id: factions.id })
			.from(factions)
			.where(and(eq(factions.storyId, userId), eq(factions.isSystem, true)));

		const [anchor] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, clone.id));
		const state = anchor.stateJsonb as {
			regions: Array<{ region_id: string; faction_id: string }>;
		};
		expect(state.regions).toHaveLength(1);
		expect(state.regions[0].faction_id).toBe(neutral.id);
	});
});

describe('Slice 2 D2 PR-A — anchor schema gains polygon + locationId (T4)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('POST /regions writes polygon + locationId into every anchor entry', async () => {
		const polygon = [[0, 0], [0, 10], [10, 10]];
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		// Add a second anchor so fan-out covers > 1 row.
		await currentDb.insert(mapAnchors).values({
			worldMapId: map.id,
			tPosition: 5,
			stateJsonb: { regions: [], artifacts: [], chains: [] }
		});

		const region = await readJson(
			await CREATE_REGION(mkEvent({ params: { id: map.id }, body: { polygon } }))
		);

		const anchors = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		expect(anchors).toHaveLength(2);
		for (const a of anchors) {
			const state = a.stateJsonb as {
				regions: Array<{ region_id: string; polygon: number[][]; locationId: string | null }>;
			};
			const entry = state.regions.find((r) => r.region_id === region.id);
			expect(entry).toBeDefined();
			expect(entry!.polygon).toEqual(polygon);
			expect(entry!.locationId).toBeNull();
		}
	});

	it('PATCH polygon write-through updates anchor entry, preserves faction_id', async () => {
		const polygon = [[0, 0], [0, 10], [10, 10]];
		const newPolygon = [[1, 1], [1, 11], [11, 11]];
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		const region = await readJson(
			await CREATE_REGION(mkEvent({ params: { id: map.id }, body: { polygon } }))
		);

		// Overlay a non-Neutral faction_id on the anchor entry to simulate
		// transfer_region having promoted ownership.
		const [anchorBefore] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const stateBefore = anchorBefore.stateJsonb as {
			regions: Array<{ region_id: string; faction_id: string; polygon: number[][] }>;
		};
		stateBefore.regions[0].faction_id = '550e8400-e29b-41d4-a716-446655440000';
		await currentDb
			.update(mapAnchors)
			.set({ stateJsonb: stateBefore })
			.where(eq(mapAnchors.id, anchorBefore.id));

		await regionIdRoute.PATCH(
			mkEvent({ params: { id: map.id, rid: region.id }, body: { polygon: newPolygon } })
		);

		const [anchorAfter] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const stateAfter = anchorAfter.stateJsonb as {
			regions: Array<{ region_id: string; faction_id: string; polygon: number[][] }>;
		};
		expect(stateAfter.regions[0].polygon).toEqual(newPolygon);
		expect(stateAfter.regions[0].faction_id).toBe('550e8400-e29b-41d4-a716-446655440000');
	});

	it('PATCH locationId write-through propagates to anchor entry', async () => {
		const polygon = [[0, 0], [0, 10], [10, 10]];
		const mapRes = await CREATE_MAP(mkEvent({ body: { name: 'M' } }));
		const map = await readJson(mapRes);
		const region = await readJson(
			await CREATE_REGION(mkEvent({ params: { id: map.id }, body: { polygon } }))
		);

		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Forest' })
			.returning();
		await regionIdRoute.PATCH(
			mkEvent({ params: { id: map.id, rid: region.id }, body: { locationId: loc.id } })
		);

		const [anchor] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const state = anchor.stateJsonb as {
			regions: Array<{ region_id: string; locationId: string | null }>;
		};
		expect(state.regions[0].locationId).toBe(loc.id);

		// Then null it back.
		await regionIdRoute.PATCH(
			mkEvent({ params: { id: map.id, rid: region.id }, body: { locationId: null } })
		);
		const [anchorAfter] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const stateAfter = anchorAfter.stateJsonb as {
			regions: Array<{ region_id: string; locationId: string | null }>;
		};
		expect(stateAfter.regions[0].locationId).toBeNull();
	});

	it('duplicate-map clone carries polygon + locationId on anchor entries', async () => {
		const polygon = [[0, 0], [0, 10], [10, 10]];
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'L' })
			.returning();
		const sourceRes = await CREATE_MAP(mkEvent({ body: { name: 'Source' } }));
		const source = await readJson(sourceRes);
		await CREATE_REGION(
			mkEvent({
				params: { id: source.id },
				body: { polygon, locationId: loc.id }
			})
		);

		const cloneRes = await DUPLICATE_MAP(mkEvent({ params: { id: source.id } }));
		const clone = await readJson(cloneRes);
		const [anchor] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, clone.id));
		const state = anchor.stateJsonb as {
			regions: Array<{ region_id: string; polygon: number[][]; locationId: string | null }>;
		};
		expect(state.regions).toHaveLength(1);
		expect(state.regions[0].polygon).toEqual(polygon);
		expect(state.regions[0].locationId).toBe(loc.id);
	});

	// T4's "anchor matches map_regions" invariant test was deleted in T6
	// (Slice 2 D2 PR-C): map_regions is gone, so there's nothing to
	// cross-check against. Anchor JSON is the only source of truth now.
});

describe('Slice 2 D3 — undo endpoint (T7)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	async function seedEventsWithCreatedAt(
		mapId: string,
		specs: Array<{ tPosition: number; createdAt: Date }>
	) {
		const rows = specs.map((s) => ({
			worldMapId: mapId,
			tPosition: s.tPosition,
			kind: 'transfer_region',
			payloadJsonb: {
				region_id: crypto.randomUUID(),
				new_faction_id: crypto.randomUUID()
			},
			createdAt: s.createdAt
		}));
		return currentDb.insert(mapEvents).values(rows).returning();
	}

	it.each([true, false])('repeats a targeted undo without touching the previous stroke (grouped %s)', async (grouped) => {
		const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Island' } })));
		const params = { id };
		const paint = async (x: number, commandId?: string) => readJson(await CREATE_EVENT(mkEvent({ params, body: {
			kind: 'paint_cells', commandId, tPosition: 3 - x, payloadJsonb: { cells: [{ x, y: 0, biome: 'Grass' }] }
		} })));
		const first = await paint(0);
		const commandId = grouped ? crypto.randomUUID() : undefined;
		if (grouped) await paint(1, commandId);
		const last = await paint(2, commandId);
		const undo = (body: object) => UNDO_EVENT({
			...mkEvent({ params }),
			request: new Request('http://localhost/undo', { method: 'POST', body: JSON.stringify(body) })
		});
		const target = grouped ? { commandId } : { eventId: last.id };
		const popped = await readJson(await undo(target));
		expect(popped).toHaveLength(grouped ? 2 : 1);
		expect(await readJson(await undo(target))).toEqual(popped);
		await expect(undo({ commandId: crypto.randomUUID() })).rejects.toMatchObject({ status: 409 });
		await expect(undo({ commandId: 'bad' })).rejects.toMatchObject({ status: 400 });
		expect((await readJson(await LIST_EVENTS(mkEvent({ params })))).rows).toMatchObject([{ id: first.id }]);
	});

	it('repeats an event draft exactly once, never on another map or with changed content', async () => {
		const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Island' } })));
		const body = {
			draftId: crypto.randomUUID(), commandId: crypto.randomUUID(), kind: 'paint_cells', tPosition: 2,
			payloadJsonb: { cells: [{ x: 0, y: 0, biome: 'Grass' }] }
		};
		const post = (mapId = id, patch = {}) => CREATE_EVENT(mkEvent({ params: { id: mapId }, body: { ...body, ...patch } }));
		const first = await readJson(await post());
		expect((await readJson(await post())).id).toBe(first.id);
		expect(first.id).toBe(body.draftId);
		await expect(post(id, { tPosition: 3 })).rejects.toMatchObject({ status: 409 });
		await expect(post(id, { commandId: crypto.randomUUID() })).rejects.toMatchObject({ status: 409 });
		await expect(post(id, { payloadJsonb: { cells: [{ x: 1, y: 1, biome: 'Grass' }] } })).rejects.toMatchObject({ status: 409 });
		await expect(post(id, { draftId: 'bad' })).rejects.toMatchObject({ status: 400 });
		expect((await readJson(await LIST_EVENTS(mkEvent({ params: { id } })))).rows).toHaveLength(1);
		userId = (await seedTestUser(currentDb)).id;
		const other = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Bay' } })));
		await expect(post(other.id)).rejects.toMatchObject({ status: 409 });
		await expect(post()).rejects.toMatchObject({ status: 404 });
	});

	it('acknowledges a repeated redo already saved at an inherited negative date', async () => {
		const { id } = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'Bay' } })));
		const draftId = crypto.randomUUID();
		const paint = { commandId: crypto.randomUUID(), tPosition: -0.25, kind: 'paint_cells',
			payloadJsonb: { cells: [{ x: 0, y: 0, biome: 'Grass' }] } };
		await currentDb.insert(mapEvents).values({ ...paint, id: draftId, worldMapId: id });
		const res = await CREATE_EVENT(mkEvent({ params: { id }, body: { ...paint, draftId } }));
		expect(await readJson(res)).toMatchObject({ id: draftId, tPosition: -0.25 });
		expect(await currentDb.select().from(mapEvents)).toHaveLength(1);
	});

	it('pops by (created_at DESC, id DESC), not by t_position', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		// Event A: t=10, created earlier. Event B: t=1, created later.
		// Command-stack semantics: B is "latest" and gets undone first.
		const [eventA] = await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 10, createdAt: new Date('2026-01-01T00:00:00Z') }
		]);
		const [eventB] = await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 1, createdAt: new Date('2026-01-02T00:00:00Z') }
		]);

		// Slice 3 B5: undo response is an array (length 1 for standalone
		// events; length N for chunked strokes sharing command_id). These
		// events are standalone, so each pop returns a one-element array.
		const res1 = await UNDO_EVENT(mkEvent({ params: { id: map.id } }));
		const popped1 = await readJson(res1);
		expect(Array.isArray(popped1)).toBe(true);
		expect(popped1).toHaveLength(1);
		expect(popped1[0].id).toBe(eventB.id);

		const res2 = await UNDO_EVENT(mkEvent({ params: { id: map.id } }));
		const popped2 = await readJson(res2);
		expect(popped2).toHaveLength(1);
		expect(popped2[0].id).toBe(eventA.id);
	});

	it('soft-deletes (sets undone_at, does not delete the row)', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const [event] = await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 1, createdAt: new Date('2026-01-01T00:00:00Z') }
		]);

		await UNDO_EVENT(mkEvent({ params: { id: map.id } }));

		const [row] = await currentDb
			.select()
			.from(mapEvents)
			.where(eq(mapEvents.id, event.id));
		expect(row).toBeDefined();
		expect(row.undoneAt).not.toBeNull();
	});

	it('list endpoint excludes undone events', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 1, createdAt: new Date('2026-01-01T00:00:00Z') },
			{ tPosition: 2, createdAt: new Date('2026-01-02T00:00:00Z') }
		]);

		await UNDO_EVENT(mkEvent({ params: { id: map.id } }));

		const listRes = await LIST_EVENTS(
			mkEvent({
				url: new URL(`http://localhost/api/maps/${map.id}/events`),
				params: { id: map.id }
			})
		);
		const body = await readJson(listRes);
		expect(body.rows).toHaveLength(1);
		expect(body.rows[0].tPosition).toBe(1);
	});

	it('returns 422 on empty stack', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await expect(
			UNDO_EVENT(mkEvent({ params: { id: map.id } }))
		).rejects.toMatchObject({ status: 422 });
	});

	it('returns 422 after every event has been undone', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 1, createdAt: new Date('2026-01-01T00:00:00Z') }
		]);
		await UNDO_EVENT(mkEvent({ params: { id: map.id } }));
		await expect(
			UNDO_EVENT(mkEvent({ params: { id: map.id } }))
		).rejects.toMatchObject({ status: 422 });
	});

	it('cross-user undo returns 404 (no existence leak)', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await seedEventsWithCreatedAt(map.id, [
			{ tPosition: 1, createdAt: new Date('2026-01-01T00:00:00Z') }
		]);

		const userB = await seedTestUser(currentDb, { name: 'B', email: 'b@b.com' });
		const prevUserId = userId;
		userId = userB.id;
		await expect(
			UNDO_EVENT(mkEvent({ params: { id: map.id } }))
		).rejects.toMatchObject({ status: 404 });
		userId = prevUserId;
	});

	it('countFactionDependents excludes undone transfer_region events', async () => {
		const { countFactionDependents } = await import('../../src/lib/server/world-map-v3.js');
		const faction = await readJson(
			await CREATE_FACTION(mkEvent({ body: { name: 'F', color: '#ff0000' } }))
		);
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await currentDb.insert(mapEvents).values({
			worldMapId: map.id,
			tPosition: 1,
			kind: 'transfer_region',
			payloadJsonb: { region_id: crypto.randomUUID(), new_faction_id: faction.id }
		});
		expect(await countFactionDependents(currentDb, userId, faction.id)).toBe(1);
		await UNDO_EVENT(mkEvent({ params: { id: map.id } }));
		expect(await countFactionDependents(currentDb, userId, faction.id)).toBe(0);
	});

	it('redo via re-POST creates a new row with same t_position + payload', async () => {
		// CREATE_EVENT runs validateEventPayload, which checks that
		// region_id exists on the map and faction_id is the caller's.
		// Seed real ones so the replay POST is well-formed.
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const region = await readJson(
			await CREATE_REGION(
				mkEvent({
					params: { id: map.id },
					body: { polygon: [[0, 0], [0, 10], [10, 10]] }
				})
			)
		);
		const faction = await readJson(
			await CREATE_FACTION(mkEvent({ body: { name: 'F', color: '#ff0000' } }))
		);
		const payload = { region_id: region.id, new_faction_id: faction.id };

		const originalRes = await CREATE_EVENT(
			mkEvent({
				params: { id: map.id },
				body: { tPosition: 5, kind: 'transfer_region', payloadJsonb: payload }
			})
		);
		const original = await readJson(originalRes);

		await UNDO_EVENT(mkEvent({ params: { id: map.id } }));

		const replayRes = await CREATE_EVENT(
			mkEvent({
				params: { id: map.id },
				body: {
					tPosition: original.tPosition,
					kind: original.kind,
					payloadJsonb: original.payloadJsonb
				}
			})
		);
		const replay = await readJson(replayRes);
		expect(replay.id).not.toBe(original.id);
		expect(replay.tPosition).toBe(original.tPosition);
		expect(replay.payloadJsonb).toEqual(original.payloadJsonb);
		// Original row still present, still undone.
		const [origRow] = await currentDb
			.select()
			.from(mapEvents)
			.where(eq(mapEvents.id, original.id));
		expect(origRow.undoneAt).not.toBeNull();
	});
});

describe('Slice 2 D2 PR-C hardening (codex review)', () => {
	beforeEach(async () => {
		currentDb = await createTestDb();
		const _user = await seedTestUser(currentDb);
		userId = _user.id;
	});

	it('P0 #1: PATCH on baseline anchor (t=-Infinity) returns 422', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const [baseline] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		expect(baseline.tPosition).toBe(Number.NEGATIVE_INFINITY);

		await expect(
			anchorIdRoute.PATCH(
				mkEvent({
					params: { id: map.id, anchorId: baseline.id },
					body: { stateJsonb: { regions: [], artifacts: [], chains: [] } }
				})
			)
		).rejects.toMatchObject({ status: 422 });

		// Baseline state untouched.
		const [after] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.id, baseline.id));
		expect(after.stateJsonb).toEqual(baseline.stateJsonb);
	});

	it('P0 #1: DELETE on baseline anchor returns 422, baseline survives', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const [baseline] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));

		await expect(
			anchorIdRoute.DELETE(
				mkEvent({ params: { id: map.id, anchorId: baseline.id } })
			)
		).rejects.toMatchObject({ status: 422 });

		const remaining = await currentDb
			.select({ id: mapAnchors.id })
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		expect(remaining).toHaveLength(1);
		expect(remaining[0].id).toBe(baseline.id);
	});

	it('P0 #1: PATCH/DELETE on non-baseline anchor still works', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const snapshot = await readJson(
			await CREATE_ANCHOR(
				mkEvent({
					params: { id: map.id },
					body: {
						tPosition: 5,
						stateJsonb: { regions: [], artifacts: [], chains: [] }
					}
				})
			)
		);
		const patched = await anchorIdRoute.PATCH(
			mkEvent({
				params: { id: map.id, anchorId: snapshot.id },
				body: { tPosition: 7 }
			})
		);
		expect(patched.status).toBe(200);
		const delRes = await anchorIdRoute.DELETE(
			mkEvent({ params: { id: map.id, anchorId: snapshot.id } })
		);
		expect(delRes.status).toBe(204);
	});

	it('P0 #2: Location DELETE scrubs locationId from anchor JSON', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const [loc] = await currentDb
			.insert(entities)
			.values({ storyId: userId, type: 'Location', name: 'Forest' })
			.returning();
		await CREATE_REGION(
			mkEvent({
				params: { id: map.id },
				body: { polygon: [[0, 0], [0, 10], [10, 10]], locationId: loc.id }
			})
		);

		// Pre-delete: anchor entry has locationId set.
		const [before] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const beforeState = before.stateJsonb as {
			regions: Array<{ locationId: string | null }>;
		};
		expect(beforeState.regions[0].locationId).toBe(loc.id);

		// Delete the Location.
		await entityIdRoute.DELETE(mkEvent({ params: { id: loc.id } }));

		// Post-delete: anchor entry has locationId nulled (no stale UUID).
		const [after] = await currentDb
			.select()
			.from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, map.id));
		const afterState = after.stateJsonb as {
			regions: Array<{ locationId: string | null }>;
		};
		expect(afterState.regions[0].locationId).toBeNull();
	});

	it('P1 #2: ensureNeutralFaction recovers from concurrent insert race', async () => {
		const { ensureNeutralFaction } = await import('../../src/lib/server/world-map-v3.js');
		// Simulate the race by pre-inserting a Neutral, then calling the helper —
		// the second-write code path is the one the helper recovers from.
		const [winner] = await currentDb
			.insert(factions)
			.values({ storyId: userId, name: 'Neutral', color: '#9ca3af', isSystem: true })
			.returning({ id: factions.id });
		const result = await ensureNeutralFaction(currentDb, userId);
		expect(result).toBe(winner.id);
	});

	it('projects the saved snapshot at story time zero after reloading the map', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const cells = [{ x: 1, y: 2, biome: 'plains' }];
		await CREATE_ANCHOR(mkEvent({ params, body: { tPosition: 0, stateJsonb: { regions: [], cells } } }));
		const { rows } = await readJson(await LIST_ANCHORS(mkEvent({ params })));
		const { projectState } = await import('../../src/lib/features/map/projection.js');
		const ctx = { allowedFactions: new Map(), allowedRegions: new Set<string>() };
		expect(projectState(0, rows, [], ctx).cells).toEqual(cells);
		expect(projectState(1, rows, [], ctx).cells).toEqual(cells);
	});

	it('projects pre-story snapshots at zero identically from raw anchors and the GET response', async () => {
		const params = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const cells = [{ x: 1, y: 2, biome: 'plains' }];
		await currentDb.insert(mapAnchors).values({
			worldMapId: params.id, tPosition: -1.5, stateJsonb: { regions: [], cells }
		});
		const raw = await currentDb.select().from(mapAnchors)
			.where(eq(mapAnchors.worldMapId, params.id)).orderBy(mapAnchors.tPosition);
		const { rows } = await readJson(await LIST_ANCHORS(mkEvent({ params })));
		const { projectState } = await import('../../src/lib/features/map/projection.js');
		const ctx = { allowedFactions: new Map(), allowedRegions: new Set<string>() };
		expect(raw[0].tPosition).toBe(-Infinity);
		const expected = projectState(0, raw as Parameters<typeof projectState>[1], [], ctx);
		expect(expected.cells).toEqual(cells);
		expect(projectState(0, rows, [], ctx)).toEqual(expected);
		expect(rows[0].tPosition).toBe(-Number.MAX_VALUE);
		expect(rows[1].tPosition).toBe(-1.5);
	});

	it('P1 #3: -Infinity tPosition cursor encodes/decodes cleanly', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		await currentDb.insert(mapAnchors).values({
			worldMapId: map.id,
			tPosition: 5,
			stateJsonb: { regions: [], artifacts: [], chains: [] }
		});

		// limit=1 + 2 anchors → first page returns baseline at t=-Inf,
		// next_cursor points past it. The cursor must round-trip cleanly.
		const res1 = await LIST_ANCHORS(
			mkEvent({
				url: new URL(`http://localhost/api/maps/${map.id}/anchors?limit=1`),
				params: { id: map.id }
			})
		);
		const body1 = await readJson(res1);
		expect(body1.rows).toHaveLength(1);
		expect(body1.rows[0].tPosition).toBeLessThan(0);
		expect(body1.next_cursor).not.toBeNull();

		// Pre-fix: the next request would 400 because cursor.t decoded as
		// null. Post-fix: it should succeed and return the next page.
		const res2 = await LIST_ANCHORS(
			mkEvent({
				url: new URL(
					`http://localhost/api/maps/${map.id}/anchors?limit=1&after=${encodeURIComponent(body1.next_cursor)}`
				),
				params: { id: map.id }
			})
		);
		const body2 = await readJson(res2);
		expect(body2.rows).toHaveLength(1);
		expect(body2.rows[0].tPosition).toBe(5);
	});

	it('P1 #4: malformed cursor date string returns 400 not 500', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const evilCursor = Buffer.from(
			JSON.stringify({ t: 5, c: 'not-a-date', id: 'x' }),
			'utf8'
		).toString('base64url');
		await expect(
			LIST_ANCHORS(
				mkEvent({
					url: new URL(
						`http://localhost/api/maps/${map.id}/anchors?after=${encodeURIComponent(evilCursor)}`
					),
					params: { id: map.id }
				})
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('P2: DELETE event endpoint soft-deletes (sets undoneAt, audit preserved)', async () => {
		const map = await readJson(await CREATE_MAP(mkEvent({ body: { name: 'M' } })));
		const [event] = await currentDb
			.insert(mapEvents)
			.values({
				worldMapId: map.id,
				tPosition: 1,
				kind: 'transfer_region',
				payloadJsonb: { region_id: crypto.randomUUID(), new_faction_id: crypto.randomUUID() }
			})
			.returning();

		await eventIdRoute.DELETE(
			mkEvent({ params: { id: map.id, eventId: event.id } })
		);

		// Row still on disk for audit, undoneAt set.
		const [row] = await currentDb
			.select()
			.from(mapEvents)
			.where(eq(mapEvents.id, event.id));
		expect(row).toBeDefined();
		expect(row.undoneAt).not.toBeNull();

		// Second DELETE on the same event → 404 (already soft-deleted).
		await expect(
			eventIdRoute.DELETE(
				mkEvent({ params: { id: map.id, eventId: event.id } })
			)
		).rejects.toMatchObject({ status: 404 });
	});
});
