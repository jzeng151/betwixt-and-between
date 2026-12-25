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
	let loading: Map<string, Relationship> | null = null;
	async function load() {
		const changed = new Map<string, Relationship>();
		loading = changed;
		return removals.during(async (removed) => {
			try {
				const res = await storyFetch('/api/relationships');
				if (!res.ok) throw new Error(`relationships.load failed: ${res.status} ${await res.text()}`);
				const data: Relationship[] = await res.json();
				if (loading !== changed) return;
				const rows = new Map(data.map((row) => [row.id, row]));
				for (const [id, row] of changed) rows.set(id, row);
				set([...rows.values()].filter((row) => !removed.has(row.id) && !deleting.has(row.id)));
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
			loading?.set(created.id, created);
			update((all) => all.some((row) => row.id === created.id) ? all : [...all, created]);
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
			const res = await storyFetch(`/api/relationships/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(fields)
			});
			if (!res.ok) throw new Error(await res.text());
			const updated: Relationship = await res.json();
			loading?.set(id, updated);
			update((all) => all.map((r) => (r.id === id ? updated : r)));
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

	return { subscribe, load, createRelationship, updateRelationship, deleteRelationship };
}

export const relationships = createRelationshipStore();
