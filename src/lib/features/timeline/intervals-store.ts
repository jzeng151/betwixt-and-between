import { newerRow, removalHistory, rowWriteQueue } from '$lib/stores/pending-writes.js';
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

	// Each reader can publish until a later read has actually published. A
	// caller awaiting load() must be able to act on at least its own snapshot.
	type Change = (rows: Interval[], snapshot: number) => Interval[];
	const loading = new Set<Change[]>();
	const deleting = new Map<string, Change>();
	const removals = removalHistory();
	let requested = 0;
	let published = 0;
	function apply(change: Change) {
		for (const changes of loading) changes.push(change);
		update((rows) => change(rows, published));
	}

	async function load() {
		const generation = ++requested;
		const changes = [...deleting.values()];
		loading.add(changes);
		try {
			const res = await storyFetch('/api/intervals');
			if (!res.ok) throw new Error(`intervals.load failed: ${res.status} ${await errorMessage(res)}`);
			const data: Interval[] = await res.json();
			if (generation <= published) return;
			published = generation;
			set(changes.reduce((rows, change) => change(rows, generation), data));
		} finally {
			loading.delete(changes);
		}
	}

	async function createInterval(input: CreateIntervalInput): Promise<Interval> {
		return removals.during(async (removed) => {
			const res = await storyFetch('/api/intervals', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input)
			});
			if (!res.ok) throw new Error(await errorMessage(res));
			const created: Interval = await res.json();
			if (removed.has(created.id) || deleting.has(created.id)) return created;
			if ([created.entityId, created.startActId, created.endActId].some((id) => removed.has(`entity:${id}`))) return created;
			apply((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
			return created;
		});
	}

	const enqueue = rowWriteQueue();
	function updateInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		return enqueue(id, () => patchInterval(id, patch));
	}

	async function patchInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		const sentAfter = requested;
		const res = await storyFetch(`/api/intervals/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch)
		});
		if (!res.ok) {
			// A recovery read is not a write. It must not block retries or sign-out.
			void load().catch(() => {});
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
		for (const sibling of absorbed) removals.record(sibling);
		apply((all, snapshot) =>
			all
				.filter((i) => !absorbed.has(i.id))
				.map((i) => (i.id === id ? newerRow(i, updated, snapshot <= sentAfter) : i))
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
		deleting.set(id, remove);
		apply(remove);
		try {
			const res = await storyFetch(`/api/intervals/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await errorMessage(res));
		} catch (err) {
			deleting.delete(id);
			await load();
			throw err;
		}
		removals.record(id);
		deleting.delete(id);
	}

	function removeEntity(id: string) {
		removals.record(`entity:${id}`);
		apply((all) => all.filter((row) => row.entityId !== id && row.startActId !== id && row.endActId !== id));
	}

	return { subscribe, load, createInterval, updateInterval, deleteInterval, splitIntervalAt, removeEntity };
}

export const intervals = createIntervalStore();
