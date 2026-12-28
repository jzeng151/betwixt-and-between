import { SvelteSet } from 'svelte/reactivity';
import { MAX_POSITION_BATCH } from './defaults.js';
import type { SavedCard } from './layout-clearance.js';
import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { registerDirtyField, unregisterDirtyField } from '$lib/util/pending-commit.js';

// Minimized windows can reopen while their last move is saving.
const tails = new Map<string, Promise<void>>();
const moves = new Set<() => void>();
const timedOut = new SvelteSet<string>();

export function timeoutWarning(prefix: string) {
	if ([...timedOut].some(key => key.startsWith(`${prefix}pin:`))) return "Couldn't confirm the pin change. Try it again, or reload to check.";
	if ([...timedOut].some(key => key.startsWith(prefix))) return "Couldn't confirm that the last card positions were saved. Move the cards again, or reload to check.";
}

// Story switching drains the navigation registry. Sign-out calls only
// flushPositions, never the reverse: failed text drafts must not be retried.
const navigation = { commitNow: () => flushPositions(30_000) };
export function registerMoves(send: () => void) {
	moves.add(send);
	registerDirtyField(navigation);
	return () => {
		moves.delete(send);
		if (!moves.size && !tails.size) unregisterDirtyField(navigation);
	};
}

// Leave room to revoke the session inside the workspace's 30 second limit.
export async function flushPositions(limit = 29_000) {
	for (const send of moves) send();
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, limit); });
	await Promise.race([Promise.all(tails.values()), deadline]).finally(() => clearTimeout(timer));
}

export function positionsSaved(id: string) {
	return tails.get(id) ?? Promise.resolve();
}

export function queuePositions(id: string, save: () => Promise<unknown>) {
	const tail = positionsSaved(id).then(save).then(() => {}, () => {});
	tails.set(id, tail);
	registerDirtyField(navigation);
	return tail.finally(() => {
		if (tails.get(id) === tail) tails.delete(id);
		if (!moves.size && !tails.size) unregisterDirtyField(navigation);
	});
}

export async function readPositions(key?: string) {
	const rows: SavedCard[] | null = await positionRequest('/api/canvas-positions' + (key ? `/window/${key}` : '')).catch(() => null);
	if (!Array.isArray(rows) || rows.some(r => !r?.entityId || !Number.isFinite(r.x) || !Number.isFinite(r.y) ||
		(key && r.pinned !== 0 && r.pinned !== 1))) return null;
	return rows;
}

// Save the writer's edit first. These separate inserts can safely be retried
// after a lost reply, even if another tab has since moved or pinned a card.
export async function saveFirstPlaces(key: string, cards: SavedCard[], confirmed: Map<string, SavedCard>) {
	const missing = cards.filter(card => !confirmed.has(card.entityId));
	for (let i = 0; i < missing.length; i += MAX_POSITION_BATCH) {
		const initial = missing.slice(i, i + MAX_POSITION_BATCH);
		const added = await positionRequest(`/api/canvas-positions/window/${key}/batch`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initial })
		}).catch(() => null);
		if (!Array.isArray(added)) return;
		for (const row of added) confirmed.set(row.entityId, row);
	}
}

export function positionRequest(url: string, init?: RequestInit, graph?: string, requested: string[] = [], layout = false) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<null>(resolve => {
		// A stalled first-placement batch must leave time for the next edit before sign-out.
		const limit = !init ? 28_000 : init.method === 'POST' && !graph ? 3_000 : 30_000;
		timer = setTimeout(() => { resolve(null); controller.abort(); }, limit);
	});
	const request = storyFetch(url, { ...init, signal: controller.signal }, { required: false }).then(async response => {
		if (!response.ok) throw new Error('Could not save graph positions or pins. Try the change again.');
		return response.json();
	});
	const bounded = Promise.race([request, timeout]).finally(() => clearTimeout(timer));
	// Report settled results to Account, not the wait. A timeout neither
	// blocks leaving nor proves that an earlier failure was repaired.
	// Automatic rows neither create warnings nor settle a writer's failed changes.
	if (!graph || !requested.length) return bounded;
	const fields = requested.map(field => graph + field);
	return bounded.then(result => {
		if (result === null) {
			for (const key of layout ? [`${graph}layout`] : fields) timedOut.add(key);
			return null;
		}
		for (const key of fields) timedOut.delete(key);
		if (fields.some(key => !key.startsWith(`${graph}pin:`))) timedOut.delete(`${graph}layout`);
		return trackWrite(Promise.resolve(result), graph, undefined, fields);
	}, error => trackWrite(Promise.reject(error), graph, undefined, fields));
}
