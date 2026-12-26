import { json, error } from '@sveltejs/kit';
import { getStoryId } from '$lib/server/auth-gate.js';
import { readJson } from '$lib/server/read-json.js';
import { isUuid } from '$lib/server/validation.js';
import { splitInterval } from '$lib/server/intervals.js';
import { failTimelineWrite } from '../../_write-error.server.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { db } = event.locals;
	const storyId = await getStoryId(event);
	if (!isUuid(event.params.id)) error(400, 'Invalid interval ID.');
	const body = await readJson(event);
	const atPosition = body.atPosition ?? body.at_position;
	if (typeof atPosition !== 'number' || !Number.isFinite(atPosition)) {
		error(400, 'atPosition must be a finite number');
	}
	// Wrap in db.transaction so a crash between the UPDATE (left half) and
	// INSERT (right half) rolls both back. splitInterval's contract requires
	// this wrap; calling it on the top-level pool would leave the two writes
	// non-atomic — exactly the failure mode intervals-split-atomicity.test.ts
	// guards against.
	try {
		const { left, right } = await db.transaction(async (tx) =>
			splitInterval(tx, event.params.id, atPosition, storyId)
		);
		return json({ left, right });
	} catch (err) {
		if (err instanceof Error && err.message === `Interval not found: ${event.params.id}`) {
			error(404, 'Interval not found.');
		}
		if (err instanceof Error && err.message.startsWith('splitInterval:')) {
			error(400, 'Choose a split point inside the interval.');
		}
		failTimelineWrite('interval', err);
	}
};
