import { get } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { rowWriteQueue, sharedList } from '$lib/stores/pending-writes.js';
import type { RelationshipType } from '$lib/server/db/schema.js';

export type Relationship = {
	id: string;
	fromId: string;
	toId: string;
	type: RelationshipType;
	label: string | null;
	startActId: string | null;
	startSceneId: string | null;
	endActId: string | null;
	endSceneId: string | null;
	startPosition: number | null;
	endPosition: number | null;
	revealedAtPosition: number | null;
};

function createRelationshipStore() {
	const list = sharedList<Relationship>(load, undefined, (row) => [row.fromId, row.toId]);
	const { subscribe, update } = list;
	const deleting = new Set<string>();
	const enqueue = rowWriteQueue();
	let snapshot: Promise<void> | undefined;
	const waiting = new Set<() => void>();
	function load(): Promise<void> {
		snapshot = list.read(async () => {
			const res = await storyFetch('/api/relationships');
			if (!res.ok) throw new Error(`relationships.load failed: ${res.status} ${await res.text()}`);
			return res.json();
		}).then(() => {
			for (const ready of waiting) ready();
		});
		return snapshot;
	}

	// Any successful list read can release a graph waiting on a stalled one.
	function whenLoaded(retry: boolean) {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		waiting.add(resolve);
		const timer = setTimeout(reject, 30_000);
		return Promise.race([promise, retry ? load() : snapshot ?? load()])
			.finally(() => { clearTimeout(timer); waiting.delete(resolve); });
	}

	async function createRelationship(
		fromId: string,
		toId: string,
		type: RelationshipType,
		label?: string,
		opts?: { startActId?: string; endActId?: string; revealedAtPosition?: number | null }
	): Promise<Relationship> {
		const finish = list.begin();
		return list.observe(async (removed) => {
			const res = await storyFetch('/api/relationships', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ fromId, toId, type, label: label ?? null, ...opts })
			});
			if (!res.ok) throw new Error(await res.text());
			const created: Relationship = await res.json();
			if (removed.has(created.id) || deleting.has(created.id)) return created;
			if (removed.has(`entity:${fromId}`) || removed.has(`entity:${toId}`)) return created;
			list.protect(created.id);
			update((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
			return created;
		}).finally(() => { void finish(); });
	}

	async function updateRelationship(
		id: string,
		fields: {
			type?: RelationshipType;
			label?: string | null;
			startActId?: string | null;
			startSceneId?: string | null;
			endActId?: string | null;
			endSceneId?: string | null;
			revealedAtPosition?: number | null;
		}
	): Promise<Relationship> {
		const finish = list.begin(id);
		return enqueue(id, async () => {
			const res = await storyFetch(`/api/relationships/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(fields)
			});
			if (!res.ok) throw new Error(await res.text());
			const updated: Relationship = await res.json();
			update((all) => all.map((r) => (r.id === id ? updated : r)));
			return updated;
		}).finally(() => { void finish(); });
	}

	async function deleteRelationship(id: string): Promise<void> {
		const finish = list.begin(id);
		const previous = get(list).find(row => row.id === id);
		deleting.add(id);
		update((all) => all.filter((r) => r.id !== id));
		return list.observe(async removed => {
			try {
				const res = await storyFetch(`/api/relationships/${id}`, { method: 'DELETE' });
				if (!res.ok) throw new Error(await res.text());
			} catch (err) {
				// Keep the chip even when the recovery read also fails, unless an endpoint went away.
				if (previous && !removed.has(id) && !removed.has(`entity:${previous.fromId}`) && !removed.has(`entity:${previous.toId}`)) {
					update(all => all.some(row => row.id === id) ? all : [...all, previous]);
				}
				deleting.delete(id);
				await finish(true);
				throw err;
			}
			list.remove(id);
			deleting.delete(id);
			void finish();
		});
	}

	function removeEntity(id: string) {
		list.removeEntity(id);
	}

	return { subscribe, load, whenLoaded, createRelationship, updateRelationship, deleteRelationship, removeEntity };
}

export const relationships = createRelationshipStore();