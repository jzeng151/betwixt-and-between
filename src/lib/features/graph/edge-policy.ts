import type { EntityType, RelationshipType } from '$lib/server/db/schema.js';

/**
 * Whether each relationship type is directed (A → B is meaningful and
 * distinct from B → A) or symmetric (A ↔ B; direction doesn't matter
 * semantically). Drives traversal: directed edges only walk in their
 * declared direction; symmetric edges walk both ways.
 *
 * Symmetric relationships:
 *   - allied_with — allyship is mutual
 *   - rivals      — rivalry is mutual
 *
 * Directed relationships:
 *   - takes_place_at — Event AT Location
 *   - caused_by      — effect ← cause
 *   - located_at     — Character AT Location
 *   - note_of        — Note ATTACHED-TO any entity
 *   - part_of        — Location PART-OF Location (child → parent)
 *
 * Record<RelationshipType, ...> forces an exhaustiveness check at compile
 * time: adding a new RelationshipType to schema.ts breaks this file
 * until classified.
 */
export const DIRECTION: Record<RelationshipType, 'directed' | 'symmetric'> = {
	allied_with: 'symmetric',
	rivals: 'symmetric',
	other: 'symmetric',
	takes_place_at: 'directed',
	caused_by: 'directed',
	located_at: 'directed',
	note_of: 'directed',
	part_of: 'directed'
};

// Check only new links and type changes: older links must remain editable.
export function allowsRelationship(type: RelationshipType, from: EntityType, to: EntityType): boolean {
	switch (type) {
		case 'note_of': return from === 'Note';
		case 'part_of': return from === 'Location' && to === 'Location';
		case 'other': return true;
		// The graph offers these for any two non-note items, even when the
		// dedicated pickers and the edge reference list narrower combinations.
		case 'allied_with':
		case 'rivals':
		case 'takes_place_at':
		case 'caused_by':
		case 'located_at':
			return from !== 'Note' && to !== 'Note';
	}
}
