import { worldMapStore } from './store.js';

export function saveRegion(
	mapId: string,
	regionId: string | null,
	polygon: number[][] | null,
	locationId: string | null,
	color: string,
	draftId: string | undefined,
	store: Pick<typeof worldMapStore, 'updateRegion' | 'createRegion'> = worldMapStore
) {
	// A lost PATCH may have changed the link even when the form is back at its original value.
	if (regionId) return store.updateRegion(mapId, regionId, { locationId });
	if (!polygon) throw new Error('Missing region outline');
	return store.createRegion(mapId, { locationId, color, polygon, draftId });
}
