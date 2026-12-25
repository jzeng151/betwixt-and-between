import { storyFetch } from '$lib/story-fetch.js';
import { removalHistory } from '$lib/stores/pending-writes.js';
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

	// Monotonic load token. Structural Act/Scene edits each fire a load() after
	// their PATCH; concurrent edits can have an earlier request resolve LAST and
	// clobber newer positions with stale ones (the graph click-to-jump reads
	// these bounds). Stamp each load and only commit if it's still the latest —
	// out-of-order responses from superseded loads are dropped (Codex P2).
	//
	// Local mutations (create/update/delete) also bump the token: a mutation that
	// commits while a structural-edit load() is still in flight would otherwise be
	// overwritten when that older response lands and passes the staleness check.
	// Bumping invalidates any in-flight load so the just-committed local state wins.
	let loadSeq = 0;
	const removals = removalHistory();
	const deleting = new Set<string>();

	async function load() {
		const seq = ++loadSeq;
		// The DELETE can finish before this snapshot arrives. Keep its omission
		// local to this read so we can still install other refreshed rows.
		const hidden = new Set(deleting);
		const res = await storyFetch('/api/relationships');
		if (!res.ok) throw new Error(`relationships.load failed: ${res.status} ${await res.text()}`);
		const data: Relationship[] = await res.json();
		if (seq !== loadSeq) return; // a newer load() (or mutation) superseded this — drop it
		set(data.filter((row) => !hidden.has(row.id)));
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
			loadSeq++; // invalidate any in-flight load so it can't clobber this insert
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
		const res = await storyFetch(`/api/relationships/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(fields)
		});
		if (!res.ok) throw new Error(await res.text());
		const updated: Relationship = await res.json();
		loadSeq++; // invalidate any in-flight load so it can't clobber this edit
		update((all) => all.map((r) => (r.id === id ? updated : r)));
		return updated;
	}

	async function deleteRelationship(id: string): Promise<void> {
		loadSeq++; // invalidate any in-flight load so it can't restore this removal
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
