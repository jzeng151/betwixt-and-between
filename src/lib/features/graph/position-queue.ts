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
