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
	color: string
) {
	if (regionId) return worldMapStore.updateRegion(mapId, regionId, { locationId, color });
	if (!polygon) throw new Error('Missing region outline');
	return worldMapStore.createRegion(mapId, { locationId, color, polygon });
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
		await intervals.updateInterval(iv.id, first);
		for (const range of rest) await intervals.createInterval({ entityId, ...range });
	}
	for (const range of coalesceToRanges(additions, scenesByAct)) {
		await intervals.createInterval({ entityId, ...range });
	}
}
