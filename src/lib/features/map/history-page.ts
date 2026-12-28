import { get, writable } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';
import { errorMessage } from '$lib/util/api-error-message.js';

// Keep whole gestures, snapshots and geometry changes in order, even while
// the writer is deciding whether to retry. Other maps can still be opened.
const queues = new Map<string, { tail: Promise<void>; readable: Promise<void>; refused: number }>();
export const historyViews = new Set<{ id: string | null; reload(): void; refresh(): void }>();
export const mapRetries = writable(new Map<string, () => void>());
function warn(event: BeforeUnloadEvent) {
	if (!get(failedWrites).some(f => String(f.retryKey).startsWith('map:'))) return;
	event.preventDefault();
	event.returnValue = '';
}
if (typeof window !== 'undefined') mapRetries.subscribe(retries => {
	if (retries.size) window.addEventListener('beforeunload', warn);
	else window.removeEventListener('beforeunload', warn);
});
const idle = Promise.resolve();
// Reads can proceed when a save pauses. Retain this promise until the next
// start so a retry that overtook a read can still be detected.
export const mapPending = (id: string) => queues.get(id)?.readable ?? idle;
// The leave guard waits for the whole queue, including gaps between chunks.
// While waiting for a human, failedWrites blocks leaving instead.
const active = new Map<string, () => void>();
export const pendingCommands = () => Promise.all([...active.keys()].map(id => queues.get(id)!.tail));
function start(id: string) {
	if (active.has(id) || get(mapRetries).has(id)) return;
	const readable = new Promise<void>(resolve => active.set(id, resolve));
	queues.get(id)!.readable = readable;
	void trackWrite(readable);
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
	const queue = queues.get(id) ?? { tail: idle, readable: idle, refused: 0 };
	const previous = queue.refused;
	const result = queue.tail.then(() => {
		// A queued Undo for a refused stroke must not fall through to its predecessor.
		if (dependsOnHistory && previous !== queue.refused) throw new Error('The map changed. Check it before trying again.');
		return task();
	});
	const done = result.then(() => {}, () => { queue.refused++; });
	queue.tail = done;
	queues.set(id, queue);
	start(id);
	void done.then(() => { if (queue.tail === done) stop(id); });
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
		if (res.status === 401) throw new Refusal(401, 'Sign in again, then try again.');
		if (res.status === 429) throw new Refusal(429, 'Too many requests. Wait a moment and try again.');
		// A gateway page or a server error can replace a successful commit.
		const data = await res.json().catch(() => null);
		if (res.ok && (part === 'events/undo' ? Array.isArray(data) && data[0]?.id : data?.id)) {
			if (data.actsChanged) [...historyViews].find(view => view.id === mapId)?.refresh();
			return data as T;
		}
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && typeof data?.message === 'string') {
			throw new Refusal(res.status, data.message);
		}
		throw new Error("Couldn't confirm that this was saved. Try again on the map.");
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
