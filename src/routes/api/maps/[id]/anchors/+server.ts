import { json } from '@sveltejs/kit';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { createMapAnchor, listMapAnchors, mapHistoryPage } from '$lib/server/world-map-v3.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	const after = event.url.searchParams.get('after');
	const limitRaw = event.url.searchParams.get('limit');
	const limit = limitRaw != null ? Number(limitRaw) : null;
	const page = await mapHistoryPage(db, storyId, tx => listMapAnchors(tx, storyId, event.params.id, { after, limit }));
	// JSON turns -Infinity into null, which compares like time zero. Keep the
	// baseline before all map history and the database value for the cursor.
	return json({
		...page,
		rows: page.rows.map((row) => row.tPosition === -Infinity ? { ...row, tPosition: -Number.MAX_VALUE } : row)
	});
};

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const body = (await readJson(event)) as any;
	const created = await createMapAnchor(db, storyId, event.params.id, {
		id: body.id,
		actOrder: body.actOrder,
		tPosition: body.tPosition,
		stateJsonb: body.stateJsonb
	});
	return json(created, { status: 201 });
};
