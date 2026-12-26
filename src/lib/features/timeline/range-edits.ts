import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { writable } from 'svelte/store';
import { trackWrite } from '$lib/stores/pending-writes.js';
import { registerDirtyField, unregisterDirtyField } from '$lib/util/pending-commit.js';
import { storyFetch } from '$lib/story-fetch.js';
import { errorMessage } from '$lib/util/api-error-message.js';
import type { Entity } from '$lib/stores/entities.js';
import { intervals, type Interval } from './intervals-store.js';
import { positionToStartFKs, positionToEndFKs } from './timeline-helpers.js';
import { withRefreshLimit } from './loaders.js';

type Ruler = { acts: Entity[]; scenesByActId: Map<string, Entity[]> };
export type Snapshot = () => Ruler & { intervals: Interval[] };
export function rulerKey({ acts, scenesByActId }: Ruler) {
	return JSON.stringify(acts.map(act => [act.id, ...(scenesByActId.get(act.id) ?? []).map(scene => scene.id)]));
}

type Change = { start?: number; end?: number };
type Draft = Change & { timer: ReturnType<typeof setTimeout>; commitNow: () => Promise<void> };
const drafts = new SvelteMap<string, Draft>();
export const dragging = new Set<string>();
export const saving = new SvelteMap<string, Change>();
export const unchecked = new SvelteSet<string>();
export const deleteWarning = 'The range changed. Nothing was deleted.';
export const rangeWarning = writable<string | null>('');
export const uncertain = "Couldn't confirm the change. Check the range.";

export function preview(iv: Interval) {
	const edit = drafts.get(iv.id) ?? (unchecked.has(iv.id) ? undefined : saving.get(iv.id));
	return { start: edit?.start ?? iv.startPosition, end: edit?.end ?? iv.endPosition };
}

export function cancel(id: string) {
	const draft = drafts.get(id);
	if (!draft) return;
	clearTimeout(draft.timer);
	unregisterDirtyField(draft);
	drafts.delete(id);
}

export function flushDrafts() { for (const draft of drafts.values()) void draft.commitNow(); }
export function flush(id: string) { return drafts.get(id)?.commitNow(); }

// A different gesture ends the keyboard preview; it cannot race the save it triggers.
export function blockGesture(id: string) {
	void flush(id);
	return saving.has(id) || dragging.has(id);
}

export function collect(iv: Interval, change: Change, read: Snapshot) {
	const { id } = iv;
	const order = rulerKey(read());
	const { start, end } = { ...preview(iv), ...change };
	cancel(id);
	if (start === iv.startPosition && end === iv.endPosition) return;
	async function commitNow() {
		cancel(id);
		const current = read();
		if (order !== rulerKey(current)) return rangeWarning.set('Acts or scenes changed. The resize was cancelled.');
		if (!current.intervals.some(row => row.id === id)) return rangeWarning.set('The range is gone. The resize was cancelled.');
		await saveRange(iv, read, {
			start: start === iv.startPosition ? undefined : start,
			end: end === iv.endPosition ? undefined : end
		});
	}
	const draft = { start, end, timer: setTimeout(commitNow, 400), commitNow };
	drafts.set(id, draft);
	registerDirtyField(draft);
}

export async function checkAgain() {
	const ids = [...unchecked];
	unchecked.clear();
	try {
		await withRefreshLimit(intervals.load());
		for (const id of ids) saving.delete(id);
	} catch {
		for (const id of ids) unchecked.add(id);
	}
}

// Hold only this range, including while checking an ambiguous response. Never replay a write.
export function saveRange(iv: Interval, read: Snapshot, edit: Change | 'delete' | number) {
	const { id } = iv;
	if (saving.has(id) || dragging.has(id)) return;
	const { acts, scenesByActId } = read();
	const order = rulerKey({ acts, scenesByActId });
	const split = typeof edit === 'number';
	const method = split ? 'POST' : edit === 'delete' ? 'DELETE' : 'PATCH';
	const change = typeof edit === 'object' ? edit : {};
	const { start, end } = change;
	const body = split ? { atPosition: edit } : edit === 'delete' ? undefined : {
		...(start != null && positionToStartFKs(start, acts, scenesByActId)),
		...(end != null && positionToEndFKs(end, acts, scenesByActId))
	};
	saving.set(id, change);
	const controller = new AbortController();
	async function send() {
		const res = await storyFetch(`/api/intervals/${id}${split ? '/split' : ''}`, {
			method, signal: controller.signal, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }
		}, { required: false });
		if (!res.ok) throw new Error(await errorMessage(res), { cause: res.status });
		if (method !== 'DELETE') return res.json();
	}
	const reload = () => withRefreshLimit(intervals.load()).catch(() => unchecked.add(id));
	async function run() {
		try {
			if (edit === 'delete') {
				await withRefreshLimit(intervals.load());
				const row = read().intervals.find(row => row.id === id);
				if (!row || (Object.keys(iv) as (keyof Interval)[]).some(k => row[k] !== iv[k])) {
					return rangeWarning.set(deleteWarning);
				}
			}
			const result = await withRefreshLimit(send());
			if (method === 'PATCH' && order === rulerKey(read())) intervals.applyUpdate(id, result);
			else await reload();
			if (edit === 'delete') rangeWarning.set(null);
		} catch (error) {
			controller.abort();
			const status = error instanceof Error ? Number(error.cause) : NaN;
			if (status >= 400 && status < 500) throw error;
			await reload();
			rangeWarning.set(uncertain);
		} finally {
			if (!unchecked.has(id)) saving.delete(id);
		}
	}
	return trackWrite(run(), `range:${method}:${id}`, undefined, body && Object.keys(body))
		.catch(error => rangeWarning.set(error.message || 'Could not save the range. Check its dates and try again.'));
}
