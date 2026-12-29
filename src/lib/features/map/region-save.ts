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
