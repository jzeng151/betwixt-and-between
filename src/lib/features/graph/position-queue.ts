import { SvelteSet } from 'svelte/reactivity';
import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { registerDirtyField, unregisterDirtyField } from '$lib/util/pending-commit.js';

// Minimized windows can reopen while their last move is saving.
const tails = new Map<string, Promise<void>>();
const moves = new Set<() => void>();
const timedOut = new SvelteSet<string>();

export function timeoutWarning(prefix: string) {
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

export function positionRequest(url: string, init?: RequestInit, retryKey?: string, layout = false) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<null>(resolve => {
		timer = setTimeout(() => { resolve(null); controller.abort(); }, 30_000);
	});
	const request = storyFetch(url, { ...init, signal: controller.signal }, { required: false }).then(async response => {
		if (!response.ok) throw new Error('Could not save graph positions. Try moving the cards again.');
		return response.json();
	});
	const bounded = Promise.race([request, timeout]).finally(() => clearTimeout(timer));
	// Report settled results to Account, not the wait. A timeout neither
	// blocks leaving nor proves that an earlier failure was repaired.
	if (!retryKey) return bounded;
	return bounded.then(result => {
		// A move stays unsaved until its own card is saved. A layout that timed
		// out moved nothing on screen, so any later save settles its warning.
		const graph = retryKey.slice(0, retryKey.lastIndexOf(':') + 1);
		const cards: string[] = [JSON.parse(String(init?.body))].flat().map(row => graph + row.entityId);
		if (result === null) {
			for (const key of layout ? [`${graph}layout`] : cards) timedOut.add(key);
			return null;
		}
		for (const key of [...cards, `${graph}layout`]) timedOut.delete(key);
		return trackWrite(Promise.resolve(result), retryKey);
	}, error => trackWrite(Promise.reject(error), retryKey));
}
