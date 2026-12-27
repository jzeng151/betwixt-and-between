import { derived } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { getActs, getScenesByActId } from '$lib/story-structure.js';
import { savedChanges } from './loaders.js';

// Only project the ordering the server confirmed. Keep names and other edits
// live, and let the next successful read supply the canonical sibling positions.
export const timelineStructure = derived(
	[entities, savedChanges],
	([$entities, changes]) => {
		const acts = getActs($entities);
		const scenesByActId = getScenesByActId($entities);
		for (const change of changes) {
			if (change.kind === 'act') {
				const from = acts.findIndex((act) => act.id === change.id);
				if (from >= 0) acts.splice(change.position, 0, acts.splice(from, 1)[0]);
			} else if (change.kind === 'scene') {
				for (const source of scenesByActId.values()) {
					const from = source.findIndex((scene) => scene.id === change.id);
					if (from < 0) continue;
					const [scene] = source.splice(from, 1);
					const target = scenesByActId.get(change.parentId) ?? [];
					target.splice(change.position, 0, { ...scene, parentId: change.parentId });
					scenesByActId.set(change.parentId, target);
					break;
				}
			} else {
				const from = acts.findIndex((act) => act.id === change.id);
				if (from >= 0) acts.splice(from, 1);
				const children = scenesByActId.get(change.id) ?? [];
				scenesByActId.delete(change.id);
				const target = change.moveScenesTo;
				if (target) {
					scenesByActId.set(target, [
						...(scenesByActId.get(target) ?? []),
						...children.map((scene) => ({ ...scene, parentId: target }))
					]);
				}
			}
		}
		return { acts, scenesByActId };
	}
);
