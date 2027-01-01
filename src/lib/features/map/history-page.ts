import { get, writable } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { errorMessage } from '$lib/util/api-error-message.js';

// Keep whole gestures, snapshots and geometry changes in order, even while
// the writer is deciding whether to retry. Other maps can still be opened.
const queues = new Map<string, { tail: Promise<void>; readable: Promise<void>; refused: number }>();
export const historyViews = new Set<{ id: string | null; refresh(): void; deleted(): void }>();
export const mapRetries = writable(new Map<string, { retry(): void; repeated: boolean }>());
type Command = 'edit' | 'undo' | 'redo' | 'other';
export const pendingMaps = writable(new Map<string, Command[]>());
// Acknowledging an error or clicking Try again doesn't settle the queue.
const unconfirmed = new Set<string>();
export const hasUnconfirmedMaps = () => unconfirmed.size > 0;
function warn(event: BeforeUnloadEvent) {
	event.preventDefault();
	event.returnValue = '';
}
const idle = Promise.resolve();
// Reads can proceed when a save pauses. Retain this promise until the next
// start so a retry that overtook a read can still be detected.
export const mapPending = (id: string) => queues.get(id)?.readable ?? idle;
// Only after the last session read has been invalidated and the queue drained.
export function forgetMapQueue(id: string) {
	if (!get(pendingMaps).has(id)) queues.delete(id);
}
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
export function mapCommand<T>(id: string, task: () => Promise<T>, kind: Command = 'other'): Promise<T> {
	const queue = queues.get(id) ?? { tail: idle, readable: idle, refused: 0 };
	const previous = queue.refused;
	const result = queue.tail.then(() => {
		// A queued Undo for a refused stroke must not fall through to its predecessor.
		if ((kind === 'undo' || kind === 'redo') && previous !== queue.refused) throw new SkippedHistory('The map changed. Check it before trying again.');
		return task();
	});
	function finish() {
		pendingMaps.update(maps => {
			const remaining = maps.get(id)!.slice(1);
			if (remaining.length) maps.set(id, remaining); else maps.delete(id);
			if (!maps.size && typeof window !== 'undefined') window.removeEventListener('beforeunload', warn);
			return maps;
		});
		if (queue.tail !== done) return;
		stop(id);
		unconfirmed.delete(id);
	}
	const done = result.then(finish, () => { queue.refused++; finish(); });
	queue.tail = done;
	queues.set(id, queue);
	start(id);
	pendingMaps.update(maps => {
		if (!maps.size && typeof window !== 'undefined') window.addEventListener('beforeunload', warn);
		return maps.set(id, [...(maps.get(id) ?? []), kind]);
	});
	return result;
}

export class SkippedHistory extends Error {}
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
	const key = `map:${mapId}:${part}:${'id' in input ? input.id : input.eventId}`;
	return saveMapWrite<T>(mapId, key, `/api/maps/${mapId}/${part}`, input, data => {
		// Older servers assign their own IDs. Reposting a valid row there duplicates it.
		const rows = 'id' in input ? [data] : data;
		return Array.isArray(rows) && rows.length > 0 &&
			rows.every(row => row?.worldMapId === mapId && typeof row.id === 'string');
	});
}

export async function saveMapWrite<T>(
	mapId: string, key: string, url: string, input: object,
	matches: (row: Record<string, unknown>) => boolean, method = 'POST'
) {
	const body = JSON.stringify(input);
	const missingReply = () => { throw new Error("Couldn't confirm that this was saved. Try again on the map."); };
	async function attempt(retrying: boolean) {
		// A lost settings reply can leave the canvas on a different grid from
		// the server. Read under the queue barrier before repeating a PATCH.
		if (retrying && method === 'PATCH') {
			const read = await storyFetch(url, { signal: AbortSignal.timeout(30000) }).catch(missingReply);
			const row = await read.json().catch(() => null);
			if (read.ok && row && matches(row)) {
				if (Object.entries(input).every(([k, value]) => row[k] === value)) return row as T;
			} else if (read.status === 404 && typeof row?.message === 'string') throw new Refusal(404, row.message);
			else return missingReply();
		}
		const res = await storyFetch(url, {
			method, headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(30000)
		}, { required: false }).catch(missingReply);
		if (res.status === 401) throw new Refusal(401, 'Sign in again, then try again.');
		if (res.status === 429) throw new Refusal(429, 'Too many requests. Wait a moment and try again.');
		// A gateway page or a server error can replace a successful commit.
		const data = await res.json().catch(() => null);
		if (res.ok && data && matches(data)) {
			if (data.actsChanged) [...historyViews].find(view => view.id === mapId)?.refresh();
			return data as T;
		}
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && typeof data?.message === 'string') {
			throw new Refusal(res.status, data.message);
		}
		return missingReply();
	}
	for (let tries = 0; ; tries++) {
		try {
			return await trackWrite(attempt(tries > 0), key);
		} catch (err) {
			if (err instanceof Refusal) throw err;
			if (!tries) continue;
			stop(mapId);
			unconfirmed.add(mapId);
			await new Promise<void>(retry => mapRetries.update(retries => retries.set(mapId, { retry, repeated: tries > 1 })));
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
