import { get } from 'svelte/store';
import type { Entity } from '$lib/stores/entities.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { coalesceToRanges, scenesInInterval } from './scene-ranges.js';
import { worldMapStore } from './store.js';

export function saveRegion(
	mapId: string,
	regionId: string | null,
	polygon: number[][] | null,
	locationId: string | null,
	color: string,
	draftId: string | undefined,
	originalLocationId: string | null
) {
	// The edit form cannot reshape a region. Colors come from factions, so
	// a link is the only field this form can PATCH, and only if changed.
	if (regionId) return locationId === originalLocationId ? { id: regionId }
		: worldMapStore.updateRegion(mapId, regionId, { locationId });
	if (!polygon) throw new Error('Missing region outline');
	return worldMapStore.createRegion(mapId, { locationId, color, polygon, draftId });
}

// Ranges belong to the location, not the polygon. Only shrink ranges containing
// an unchecked scene; growing one could absorb a range the form can't display.
export async function saveSceneChanges(
	entityId: string,
	before: Set<string>,
	selected: Set<string>,
	scenesByAct: Map<string, Entity[]>
) {
	const additions = new Set([...selected].filter((id) => !before.has(id)));
	const removed = new Set([...before].filter((id) => !selected.has(id)));
	if (!additions.size && !removed.size) return;

	for (const iv of get(intervals)) {
		if (iv.entityId !== entityId) continue;
		const ids = scenesInInterval(iv, scenesByAct);
		for (const id of ids) additions.delete(id);
		if (!ids.some((id) => removed.has(id))) continue;
		const kept = new Set(ids.filter((id) => !removed.has(id)));
		const [first, ...rest] = coalesceToRanges(kept, scenesByAct);
		if (!first) {
			await intervals.deleteInterval(iv.id);
			continue;
		}
		// Trim the outside first. For each interior gap, split atomically at
		// the next kept run before shortening the left half. Even if the next
		// request fails and the writer cancels, both kept ends are still there.
		const runs = [first, ...rest];
		const endSceneId = runs[runs.length - 1].endSceneId;
		if (first.startSceneId !== iv.startSceneId || endSceneId !== iv.endSceneId) {
			await intervals.updateInterval(iv.id, { ...first, endSceneId });
		}
		const scenes = scenesByAct.get(iv.startActId)!;
		for (let i = runs.length - 1; i > 0; i--) {
			const index = scenes.findIndex((s) => s.id === runs[i].startSceneId);
			await intervals.splitIntervalAt(iv.id, Math.floor(iv.startPosition) + index / scenes.length);
			// Some stores report a missed refresh separately from the successful split.
			if (!get(intervals).some(row => row.entityId === entityId && row.startSceneId === runs[i].startSceneId)) await intervals.load();
			await intervals.updateInterval(iv.id, { ...first, endSceneId: runs[i - 1].endSceneId });
		}
	}
	for (const range of coalesceToRanges(additions, scenesByAct)) {
		await intervals.createInterval({ entityId, ...range });
	}
}
