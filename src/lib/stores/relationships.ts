import { storyFetch } from '$lib/story-fetch.js';
import { removalHistory, rowWriteQueue } from '$lib/stores/pending-writes.js';
import { writable } from 'svelte/store';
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
	const { subscribe, set, update } = writable<Relationship[]>([]);

	const enqueue = rowWriteQueue();
	const removals = removalHistory();
	const deleting = new Set<string>();
	// A confirmed edit supersedes only its own row. An unrelated edit must
	// not cancel the read that restores a refused deletion.
	// Links have no updatedAt. Break ties by dispatch order, like intervals.
	let requested = 0;
	let published = 0;
	type Change = (rows: Relationship[], snapshot: number) => Relationship[];
	let loading: Change[] | null = null;
	function apply(change: Change) {
		loading?.push(change);
		update((rows) => change(rows, published));
	}
	async function load() {
		const generation = ++requested;
		const changed: Change[] = [];
		loading = changed;
		return removals.during(async (removed) => {
			try {
				const res = await storyFetch('/api/relationships');
				if (!res.ok) throw new Error(`relationships.load failed: ${res.status} ${await res.text()}`);
				const data: Relationship[] = await res.json();
				if (loading !== changed) return;
				// Replay the same operation, not an upsert: PATCH cannot insert a
				// missing link and POST cannot replace a label changed since creation.
				published = generation;
				const rows = changed.reduce((all, change) => change(all, generation), data);
				set(rows.filter((row) => !removed.has(row.id) && !deleting.has(row.id)));
			} finally {
				if (loading === changed) loading = null;
			}
		});
	}

	async function createRelationship(
		fromId: string,
		toId: string,
		type: RelationshipType,
		label?: string,
		opts?: { startActId?: string; endActId?: string; revealedAtPosition?: number | null }
	): Promise<Relationship> {
		return removals.during(async (removed) => {
			const res = await storyFetch('/api/relationships', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ fromId, toId, type, label: label ?? null, ...opts })
			});
			if (!res.ok) throw new Error(await res.text());
			const created: Relationship = await res.json();
			if (removed.has(created.id) || deleting.has(created.id)) return created;
			if (removed.has(`entity:${fromId}`) || removed.has(`entity:${toId}`)) return created;
			apply((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
			return created;
		});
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
		return enqueue(id, async () => {
			const sentAfter = requested;
			const res = await storyFetch(`/api/relationships/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(fields)
			});
			if (!res.ok) throw new Error(await res.text());
			const updated: Relationship = await res.json();
			apply((all, snapshot) => snapshot > sentAfter ? all : all.map((r) => (r.id === id ? updated : r)));
			return updated;
		});
	}

	async function deleteRelationship(id: string): Promise<void> {
		deleting.add(id);
		update((all) => all.filter((r) => r.id !== id));
		try {
			const res = await storyFetch(`/api/relationships/${id}`, { method: 'DELETE' });
			if (!res.ok) throw new Error(await res.text());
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
		apply((all) => all.filter((row) => row.fromId !== id && row.toId !== id));
	}

	return { subscribe, load, createRelationship, updateRelationship, deleteRelationship, removeEntity };
}

export const relationships = createRelationshipStore();
