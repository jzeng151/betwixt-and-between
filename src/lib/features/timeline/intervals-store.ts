import { rowWriteQueue, sharedList } from '$lib/stores/pending-writes.js';
import { storyFetch } from '$lib/story-fetch.js';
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
	const list = sharedList<Interval>(load, undefined, (row) => [row.entityId, row.startActId, row.endActId]);
	const { subscribe, update } = list;
	const deleting = new Set<string>();
	const enqueue = rowWriteQueue();
	function load(): Promise<void> {
		return list.read(async () => {
			const res = await storyFetch('/api/intervals');
			if (!res.ok) throw new Error(`intervals.load failed: ${res.status} ${await errorMessage(res)}`);
			return res.json();
		});
	}

	async function createInterval(input: CreateIntervalInput): Promise<Interval> {
		const finish = list.begin();
		return list.creating(async (removed) => {
			const res = await storyFetch('/api/intervals', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input)
			});
			if (!res.ok) throw new Error(await errorMessage(res));
			const created: Interval = await res.json();
			if (removed.has(created.id) || deleting.has(created.id)) return created;
			if ([created.entityId, created.startActId, created.endActId].some((id) => removed.has(`entity:${id}`))) return created;
			list.protect(created.id);
			update((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
			return created;
		}).finally(() => { void finish(); });
	}

	function updateInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		const finish = list.begin(id);
		return enqueue(id, () => patchInterval(id, patch)).then(
			(row) => { void finish(); return row; },
			(error) => { void finish(true); throw error; }
		);
	}

	async function patchInterval(id: string, patch: UpdateIntervalInput): Promise<Interval> {
		const res = await storyFetch(`/api/intervals/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch)
		});
		if (!res.ok) throw new Error(await errorMessage(res));
		const body: Interval & { absorbed?: string[] } = await res.json();
		const absorbed = new Set(body.absorbed ?? []);
		const updated: Interval = { ...body };
		// strip the helper field so the store entries match the Interval type
		delete (updated as Interval & { absorbed?: string[] }).absorbed;
		for (const sibling of absorbed) list.remove(sibling);
		update((all) =>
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
		const finish = list.begin(id);
		deleting.add(id);
		update((all) => all.filter((row) => row.id !== id));
		try {
			const res = await storyFetch(`/api/intervals/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await errorMessage(res));
		} catch (err) {
			deleting.delete(id);
			await finish(true);
			throw err;
		}
		list.remove(id);
		deleting.delete(id);
		void finish();
	}

	function removeEntity(id: string) {
		list.removeEntity(id);
	}

	return { subscribe, load, createInterval, updateInterval, deleteInterval, splitIntervalAt, removeEntity };
}

export const intervals = createIntervalStore();