import { trackWrite } from '$lib/stores/pending-writes.js';
import { storyFetch } from '$lib/story-fetch.js';
import { writable } from 'svelte/store';
import { errorMessage } from '$lib/util/api-error-message.js';

/**
 * Client-side store for the intervals API.
 * Shape matches /api/intervals rows. Position values are REAL numbers on the
 * global story-time axis; see docs/adr/0003-premise-4-position-math.md for the math.
 */

export type Interval = {
	id: string;
	entityId: string;
	startActId: string;
	startSceneId: string | null;
	endActId: string;
	endSceneId: string | null;
	startPosition: number;
	endPosition: number;
	createdAt: number | Date;
	updatedAt: number | Date;
};

type CreateIntervalInput = {
	entityId: string;
	startActId: string;
	startSceneId?: string | null;
	endActId: string;
	endSceneId?: string | null;
};

type UpdateIntervalInput = Partial<{
	entityId: string;
	startActId: string;
	startSceneId: string | null;
	endActId: string;
	endSceneId: string | null;
	startPosition: number;
	endPosition: number;
}>;


function createIntervalStore() {
	const { subscribe, set, update } = writable<Interval[]>([]);

	// Only the newest load may publish. Replay edits that landed during it
	// so a late snapshot keeps unrelated rows without undoing a merge.
	type Change = (rows: Interval[]) => Interval[];
	let loading: Change[] | null = null;
	const removals = new Set<Change>();
	function apply(change: Change) {
		loading?.push(change);
		update(change);
	}

	async function load() {
		const changes = [...removals];
		loading = changes;
		try {
			const res = await storyFetch('/api/intervals');
			if (!res.ok) throw new Error(`intervals.load failed: ${res.status} ${await errorMessage(res)}`);
			const data: Interval[] = await res.json();
			if (loading === changes) set(changes.reduce((rows, change) => change(rows), data));
		} finally {
			if (loading === changes) loading = null;
		}
	}

	async function createInterval(input: CreateIntervalInput): Promise<Interval> {
		const res = await storyFetch('/api/intervals', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input)
		});
		if (!res.ok) throw new Error(await errorMessage(res));
		const created: Interval = await res.json();
		apply((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
		return created;
	}

	const updateChains = new Map<string, Promise<void>>();
	function updateInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		// A second resize must reach the server after the first merge. Track
		// the wait as well as the write; storyFetch owns keyed retry failures.
		const prior = updateChains.get(id) ?? Promise.resolve();
		const run = prior.then(() => patchInterval(id, patch));
		const tail = trackWrite(run.then(() => {}, () => {}));
		updateChains.set(id, tail);
		void tail.then(() => {
			if (updateChains.get(id) === tail) updateChains.delete(id);
		});
		return run;
	}

	async function patchInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		const res = await storyFetch(`/api/intervals/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch)
		});
		if (!res.ok) {
			await load();
			throw new Error(await errorMessage(res));
		}
		// API returns `{ ...updatedRow, absorbed: string[] }` where `absorbed`
		// is the list of sibling rows the server merged into this update.
		// We need to drop those from the store so stale bars stop rendering.
		const body: Interval & { absorbed?: string[] } = await res.json();
		const absorbed = new Set(body.absorbed ?? []);
		const updated: Interval = { ...body };
		// strip the helper field so the store entries match the Interval type
		delete (updated as Interval & { absorbed?: string[] }).absorbed;
		apply((all) =>
			all
				.filter((i) => !absorbed.has(i.id))
				.map((i) => (i.id === id ? updated : i))
		);
		return updated;
	}

	async function splitIntervalAt(id: string, atPosition: number): Promise<void> {
		const res = await storyFetch(`/api/intervals/${id}/split`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ atPosition })
		});
		if (!res.ok) {
			await load();
			throw new Error(await errorMessage(res));
		}
		// Server-side splitInterval mutates the original (left half) and inserts
		// a new row (right half). Reload rather than tracking the diff client-side.
		await load();
	}

	async function deleteInterval(id: string): Promise<void> {
		const remove: Change = (all) => all.filter((row) => row.id !== id);
		removals.add(remove);
		apply(remove);
		try {
			const res = await storyFetch(`/api/intervals/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await errorMessage(res));
		} catch (err) {
			removals.delete(remove);
			await load();
			throw err;
		}
		removals.delete(remove);
	}

	return { subscribe, load, createInterval, updateInterval, deleteInterval, splitIntervalAt };
}

export const intervals = createIntervalStore();
