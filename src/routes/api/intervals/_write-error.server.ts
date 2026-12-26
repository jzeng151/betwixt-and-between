import { error, isHttpError } from '@sveltejs/kit';
import { TimelineInputError } from '$lib/server/intervals/types.js';
import { isPgError } from '$lib/server/pg-errors.js';

// The interval writer still reports position drift as a plain Error. Match only
// its complete numeric message, never a driver error or arbitrary trailing text.
const positionMismatch = /^Provided (start|end)_position -?\d+(?:\.\d+)?(?:e[+-]?\d+)? does not match derived \d+(?:\.\d+)?(?:e[+-]?\d+)?(?: for FKs)?$/;

export function failTimelineWrite(kind: 'interval' | 'relationship', err: unknown): never {
	if (isHttpError(err)) throw err;
	// Another tab can delete the range after the route has found it.
	if (err instanceof Error && /^Interval not found: [\da-f-]+$/i.test(err.message)) error(404, 'Interval not found.');
	if (err instanceof TimelineInputError) {
		error(400, kind === 'interval' ? err.message : 'Choose a valid start and end for this relationship.');
	}
	if (kind === 'interval' && err instanceof Error && !isPgError(err) && positionMismatch.test(err.message)) {
		error(400, err.message);
	}
	console.error(`Could not save the ${kind}`, err);
	error(500, `Could not save the ${kind}. Please try again.`);
}
