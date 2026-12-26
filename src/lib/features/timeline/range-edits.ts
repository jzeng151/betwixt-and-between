import { SvelteMap } from 'svelte/reactivity';
import { writable } from 'svelte/store';
import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';
import type { Entity } from '$lib/stores/entities.js';
import { intervals, type Interval } from './intervals-store.js';
import { positionToStartFKs, positionToEndFKs } from './timeline-helpers.js';
import { withRefreshLimit } from './loaders.js';

type Ruler = { acts: Entity[]; scenesByActId: Map<string, Entity[]> };
export type Snapshot = () => Ruler & { intervals: Interval[] };
export function rulerKey({ acts, scenesByActId }: Ruler) {
	return JSON.stringify(acts.map(act => [act.id, ...(scenesByActId.get(act.id) ?? []).map(scene => scene.id)]));
}

type Edge = { position: number; acts: Entity[]; stops?: number[]; steps?: number };
type Edit = { start?: Edge; end?: Edge; task?: Promise<boolean> };
const latest = new SvelteMap<string, Edit>();
// A split holds the lock without a deletion snapshot.
const finishing = new Map<string, Interval | undefined>();
export const deleteWarning = 'The range changed. Nothing was deleted.';
export const rangeWarning = writable<string | null>('');

// An integer end belongs to the preceding act, not the next one.
function at(acts: Entity[], id: string, fraction: number) {
	const index = acts.findIndex(act => act.id === id);
	return index < 0 ? NaN : index + fraction;
}

function project({ start, end }: Edit, acts: Entity[]) {
	return {
		start: start && at(acts, start.acts[Math.floor(start.position)]?.id, start.position % 1),
		end: end && at(acts, end.acts[Math.ceil(end.position) - 1]?.id, end.position % 1 || 1)
	};
}

export function preview(iv: Interval, acts: Entity[]) {
	const edit = latest.get(iv.id);
	if (edit) {
		// During a write the list protects even the untouched end from GETs.
		const projected = project(edit, acts);
		const start = projected.start ?? at(acts, iv.startActId, iv.startPosition % 1);
		const end = projected.end ?? at(acts, iv.endActId, iv.endPosition % 1 || 1);
		if (start < end) return { start, end };
	}
	return { start: iv.startPosition, end: iv.endPosition };
}

function clearFailures(id: string, patch?: Partial<Interval>) {
	const story = new URL(window.location.href).searchParams.get('story');
	const prefix = [story, 'PATCH', `/api/intervals/${id}`];
	const key = patch && (patch.startPosition == null || patch.endPosition == null)
		? JSON.stringify([...prefix, [Object.keys(patch).sort(), null]]) : JSON.stringify(prefix).slice(0, -1) + ',';
	failedWrites.update(list => list.filter(f => typeof f.retryKey !== 'string' || !f.retryKey.startsWith(key)));
}

// A split follows the waiting changes. Delete supersedes them, not the request already sent.
export async function finishRange(id: string, read: Snapshot, splitAt?: number) {
	if (finishing.has(id)) return;
	const { acts, intervals: rows } = read();
	finishing.set(id, splitAt == null ? rows.find(iv => iv.id === id) : undefined);
	async function finish() {
		const prior = latest.get(id)?.task;
		if (prior && !(await prior) && splitAt != null) return;
		if (splitAt == null || prior) await withRefreshLimit(intervals.load());
		const current = read();
		const row = current.intervals.find(iv => iv.id === id);
		if (splitAt == null) {
			const expected = finishing.get(id);
			if (row && expected && (Object.keys(expected) as (keyof Interval)[]).every(k => row[k] === expected[k])) {
				await intervals.deleteInterval(id);
				rangeWarning.set(null);
				return clearFailures(id);
			}
			return rangeWarning.set(deleteWarning);
		}
		const point = at(current.acts, acts[Math.floor(splitAt)]?.id, splitAt % 1);
		if (row && row.startPosition < point && point < row.endPosition) return intervals.splitIntervalAt(id, point);
		rangeWarning.set('The range changed. Check its dates and try again.');
		void intervals.load().catch(() => {});
	}
	const request = finish();
	void trackWrite(request.catch(() => {}));
	try { await request; } finally { finishing.delete(id); }
}

export function saveRange(id: string, change: { start?: number; end?: number; acts: Entity[]; stops?: number[]; step?: number }, read: Snapshot) {
	if (finishing.has(id)) return Promise.resolve(false);
	const edit = { ...latest.get(id) };
	for (const side of ['start', 'end'] as const) {
		const position = change[side], prior = edit[side];
		if (position == null) continue;
		const steps = change.step && (!prior || prior.steps != null) ? (prior?.steps ?? 0) + change.step : undefined;
		edit[side] = { ...change, position, steps };
	}
	latest.set(id, edit);
	edit.task ??= trackWrite(drain(id, read));
	return edit.task;
}

// A carried edge is settled. Rebase only keys pressed again on the same ruler.
function settle(sent: Edit, saved: Interval, next: Edit, sameRuler: boolean) {
	for (const side of ['start', 'end'] as const) {
		const after = next[side];
		if (sent[side] === after) { delete next[side]; continue; }
		if (!sameRuler || !after?.stops || after.steps == null) continue;
		const steps = after.steps, stops = steps > 0 ? after.stops : [...after.stops].reverse();
		let edge = saved[`${side}Position`];
		for (let i = 0; i < Math.abs(steps); i++) {
			edge = stops.find(p => steps > 0 ? p > edge + 1e-9 : p < edge - 1e-9) ?? edge;
		}
		next[side] = { ...after, position: edge };
	}
	return next;
}

async function drain(id: string, read: Snapshot): Promise<boolean> {
	let order = rulerKey(read());
	try {
		while (true) {
			const edit = latest.get(id)!;
			let snapshot = read();
			const current = rulerKey(snapshot);
			const changed = order !== current;
			// A PATCH response may predate a reorder. Its row was protected during the earlier GET.
			if (changed) {
				await withRefreshLimit(intervals.load());
				snapshot = read();
				if (finishing.get(id)) return false;
				if (edit !== latest.get(id) || current !== rulerKey(snapshot)) continue;
			}
			const { acts, scenesByActId, intervals: rows } = snapshot;
			const row = rows.find(iv => iv.id === id);
			const { start, end } = project(edit, acts);
			const left = start ?? row?.startPosition ?? NaN;
			const right = end ?? row?.endPosition ?? NaN;
			// Never let a reordered edit absorb a previously separate range.
			if (!row || !(left < right) || (changed && rows.some(other => other.entityId === row.entityId &&
				(row.endPosition <= other.startPosition || other.endPosition <= row.startPosition) &&
				left < other.endPosition && other.startPosition < right))) {
				rangeWarning.set('The range changed. The last edit was not applied. Check its dates and try again.');
				if (!changed) void intervals.load().catch(() => {});
				return false;
			}
			order = current;
			const patch = {
				...(start != null && positionToStartFKs(start, acts, scenesByActId)),
				...(end != null && positionToEndFKs(end, acts, scenesByActId))
			};
			// Count only keys pressed after dispatch, even if this edit was a drag.
			if (edit.start) edit.start.steps = 0;
			if (edit.end) edit.end.steps = 0;
			let saved: Interval | undefined, merged = false, refused = false;
			try {
				saved = await intervals.updateInterval(id, patch, () => { merged = true; });
			} catch (error) {
				const status = error instanceof Error ? Number(error.cause) : NaN;
				refused = status >= 400 && status < 500;
				await withRefreshLimit(intervals.load());
				// A lost reply can hide a committed merge. Never replay its old edge.
				const fresh = read().intervals.find(iv => iv.id === id);
				if (!refused && fresh && (fresh.updatedAt !== row.updatedAt ||
					fresh.startPosition !== row.startPosition || fresh.endPosition !== row.endPosition)) saved = fresh;
			}
			if (saved) clearFailures(id, patch);
			if (finishing.get(id)) {
				// Only a refusal leaves the original confirmation valid unchanged.
				if (!refused) finishing.set(id, saved && !merged ? { ...row, ...patch, updatedAt: saved.updatedAt } : undefined);
				return !!saved;
			}
			if (latest.get(id) === edit) {
				if (!saved) rangeWarning.set('Could not save the range. Check its dates and try again.');
				return !!saved;
			}
			if (saved) latest.set(id, settle(edit, saved, { ...latest.get(id) }, order === rulerKey(read())));
		}
	} catch {
		rangeWarning.set('Could not check the changed range. Refresh the timeline before trying again.');
		return false;
	} finally {
		latest.delete(id);
	}
}
