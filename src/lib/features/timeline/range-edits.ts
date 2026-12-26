import { SvelteMap } from 'svelte/reactivity';
import { writable } from 'svelte/store';
import { trackWrite } from '$lib/stores/pending-writes.js';
import type { Entity } from '$lib/stores/entities.js';
import { intervals, type Interval } from './intervals-store.js';
import { positionToStartFKs, positionToEndFKs } from './timeline-helpers.js';
import { withRefreshLimit } from './loaders.js';

type Ruler = { acts: Entity[]; scenesByActId: Map<string, Entity[]> };
export type Snapshot = () => Ruler & { intervals: Interval[] };
export function rulerKey({ acts, scenesByActId }: Ruler) {
	return JSON.stringify(acts.map(act => [act.id, ...(scenesByActId.get(act.id) ?? []).map(scene => scene.id)]));
}

type Edit = { start?: number; end?: number; acts: Entity[]; stops?: number[] };
const latest = new SvelteMap<string, Edit>();
const running = new Map<string, Promise<boolean>>();
const finishing = new Set<string>();
export const rangeWarning = writable('');

// An integer end belongs to the preceding act, not the next one.
function at(acts: Entity[], id: string, fraction: number) {
	const index = acts.findIndex(act => act.id === id);
	return index < 0 ? NaN : index + fraction;
}

function project(edit: Edit, acts: Entity[]) {
	const { start, end } = edit;
	return {
		start: start == null ? undefined : at(acts, edit.acts[Math.floor(start)]?.id, start % 1),
		end: end == null ? undefined : at(acts, edit.acts[Math.ceil(end) - 1]?.id, end % 1 || 1)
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

// Split and delete are barriers, not replacements for a waiting edit.
export async function finishRange(id: string, read: Snapshot, splitAt?: number) {
	if (finishing.has(id)) return;
	finishing.add(id);
	const { acts } = read();
	async function finish() {
		const prior = running.get(id);
		if (prior && !(await prior)) return;
		const current = read();
		const row = current.intervals.find(iv => iv.id === id);
		if (row && splitAt == null) return intervals.deleteInterval(id);
		if (row && splitAt != null) {
			const point = at(current.acts, acts[Math.floor(splitAt)]?.id, splitAt % 1);
			if (row.startPosition < point && point < row.endPosition) return intervals.splitIntervalAt(id, point);
		}
		rangeWarning.set('The range changed. Check its dates and try again.');
		void intervals.load().catch(() => {});
	}
	const request = finish();
	void trackWrite(request.catch(() => {}));
	try { await request; } finally { finishing.delete(id); }
}

export function saveRange(id: string, change: Edit, read: Snapshot) {
	if (finishing.has(id)) return Promise.resolve(false);
	const prior = latest.get(id);
	latest.set(id, { ...(prior && project(prior, change.acts)), ...change });
	if (!prior) {
		const request = trackWrite(drain(id, read));
		running.set(id, request);
		void request.then(() => { if (running.get(id) === request) running.delete(id); });
	}
	return running.get(id)!;
}

// A merge can extend a range beyond the requested stop. Only keyboard repeats
// on the same ruler should step on from that new edge, never a pointer edit.
function continueKeys(sent: Edit, saved: Interval, next: Edit) {
	if (next === sent || !next.stops || !sent.stops || next.acts !== sent.acts) return;
	for (const side of ['start', 'end'] as const) {
		const from = sent[side], to = next[side];
		let edge = saved[`${side}Position`];
		if (from == null || to == null || edge === from) continue;
		const steps = next.stops.filter(p => p > Math.min(from, to) && p <= Math.max(from, to));
		const stops = to > from ? next.stops : [...next.stops].reverse();
		for (const _ of steps) edge = stops.find(p => to > from ? p > edge : p < edge) ?? edge;
		next[side] = edge;
	}
}

async function drain(id: string, read: Snapshot): Promise<boolean> {
	let order: string | undefined = rulerKey(read());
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
				if (edit !== latest.get(id) || current !== rulerKey(snapshot)) continue;
			}
			const { acts, scenesByActId, intervals: rows } = snapshot;
			const row = rows.find(iv => iv.id === id);
			const { start, end } = project(edit, acts);
			const left = start ?? row?.startPosition ?? NaN;
			const right = end ?? row?.endPosition ?? NaN;
			// Never let a reordered edit absorb a previously separate range.
			const wouldMerge = changed && row && rows.some(other => other.entityId === row.entityId &&
				(row.endPosition <= other.startPosition || other.endPosition <= row.startPosition) &&
				left < other.endPosition && other.startPosition < right);
			if (!row || !(left < right) || wouldMerge) {
				rangeWarning.set('The range changed. The last edit was not applied. Check its dates and try again.');
				if (!changed) void intervals.load().catch(() => {});
				return false;
			}
			order = current;
			try {
				const saved = await intervals.updateInterval(id, {
					...(start != null && positionToStartFKs(start, acts, scenesByActId)),
					...(end != null && positionToEndFKs(end, acts, scenesByActId))
				});
				continueKeys(edit, saved, latest.get(id)!);
			} catch {
				order = undefined; // Check that the range survived before sending a waiting edit.
				if (latest.get(id) === edit) rangeWarning.set('Could not save the range. Check its dates and try again.');
			}
			if (latest.get(id) === edit) return order !== undefined;
		}
	} catch {
		rangeWarning.set('Could not check the changed range. Refresh the timeline before trying again.');
		return false;
	} finally {
		latest.delete(id);
	}
}
