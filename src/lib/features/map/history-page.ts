import { get, writable } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { errorMessage } from '$lib/util/api-error-message.js';

// Keep whole gestures, snapshots and geometry changes in order, even while
// the writer is deciding whether to retry. Other maps can still be opened.
const queues = new Map<string, { tail: Promise<void>; refused: number }>();
export const mapRetries = writable(new Map<string, () => void>());
const idle = Promise.resolve();
// Retain even a settled tail: a load compares identities to detect a write
// that both started and finished while the load was in flight.
export const mapPending = (id: string) => queues.get(id)?.tail ?? idle;
// The leave guard waits for the whole queue, including gaps between chunks.
// While waiting for a human, failedWrites blocks leaving instead.
const active = new Map<string, () => void>();
export const pendingCommands = () => Promise.all([...active.keys()].map(mapPending));
function start(id: string) {
	if (active.has(id) || get(mapRetries).has(id)) return;
	void trackWrite(new Promise<void>(resolve => active.set(id, resolve)));
}
function stop(id: string) {
	active.get(id)?.();
	active.delete(id);
}
export function cancelQueuedHistory(id: string) {
	const queue = queues.get(id);
	if (queue) queue.refused++;
}
export function mapCommand<T>(id: string, task: () => Promise<T>, dependsOnHistory = false): Promise<T> {
	const queue = queues.get(id) ?? { tail: idle, refused: 0 };
	const previous = queue.refused;
	const result = queue.tail.then(() => {
		// A queued Undo for a refused stroke must not fall through to its predecessor.
		if (dependsOnHistory && previous !== queue.refused) throw new Error('The map changed. Check it before trying again.');
		return task();
	});
	const done = result.then(() => {}, () => { queue.refused++; });
	start(id);
	void done.then(() => { if (queue.tail === done) stop(id); });
	queue.tail = done;
	queues.set(id, queue);
	return result;
}

export class Refusal extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

// Freeze the bytes once, including the ID and the gesture's original date.
// Track each attempt through the response body: losing it after a 201 also
// leaves an unsaved-write warning until the very same change is confirmed.
export async function postHistory<T>(
	mapId: string,
	part: 'events' | 'events/undo' | 'anchors',
	input: { id: string; [key: string]: unknown } | { eventId: string }
) {
	const body = JSON.stringify(input);
	const key = `map:${mapId}:${part}:${'id' in input ? input.id : input.eventId}`;
	async function attempt() {
		const res = await storyFetch(`/api/maps/${mapId}/${part}`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(30000)
		}, { required: false });
		if (res.status === 408 || res.status === 504) throw new Error('The map save timed out.');
		if (!res.ok) throw new Refusal(res.status, await errorMessage(res).catch(() => ''));
		return await res.json() as T;
	}
	for (let tries = 0; ; tries++) {
		try {
			return await trackWrite(attempt(), key);
		} catch (err) {
			if (err instanceof Refusal) throw err;
			if (!tries) continue;
			stop(mapId);
			await new Promise<void>(resolve => mapRetries.update(retries => retries.set(mapId, resolve)));
			mapRetries.update(retries => { retries.delete(mapId); return retries; });
			start(mapId);
		}
	}
}

// Keep the server's order with the buffer, not the active map: a cycle can
// prepare a different map while the writer is still drawing on this one.
export type HistoryRows<T> = T[] & { actOrder?: string };

export async function historyRows<T>(mapId: string, part: 'anchors' | 'events') {
	const rows: HistoryRows<T> = [];
	let cursor: string | null = null;
	do {
		const after = cursor ? `?after=${encodeURIComponent(cursor)}` : '';
		const res = await storyFetch(`/api/maps/${mapId}/${part}${after}`);
		if (!res.ok) throw new Error(`Failed to load ${part}: ${await errorMessage(res)}`);
		const page = await res.json();
		if (cursor && rows.actOrder !== page.actOrder) throw new Error('Acts changed during load');
		if (page.actOrder !== undefined) rows.actOrder = page.actOrder;
		rows.push(...page.rows);
		cursor = page.next_cursor;
	} while (cursor != null);
	return rows;
}
