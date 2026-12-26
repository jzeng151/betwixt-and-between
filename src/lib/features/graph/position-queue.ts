import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';

// The queue belongs to the saved layout, not the component: minimizing
// unmounts the graph, and it can reopen while its last move is saving.
const tails = new Map<string, Promise<void>>();

export function positionsSaved(id: string) {
	return tails.get(id) ?? Promise.resolve();
}

export function queuePositions(id: string, save: () => Promise<unknown>) {
	const tail = positionsSaved(id).then(save).then(() => {}, () => {});
	tails.set(id, tail);
	return trackWrite(tail.finally(() => {
		if (tails.get(id) === tail) tails.delete(id);
	}));
}

// Track only the bounded request. A stuck response (including the body)
// must not keep the workspace waiting forever for a card position.
export function positionRequest(url: string, init?: RequestInit, retryKey?: string) {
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
	return retryKey ? trackWrite(bounded, retryKey) : bounded;
}
