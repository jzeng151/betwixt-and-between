import { NODE_H, NODE_W } from './defaults.js';
import type { NodePosition } from './radial-layout.js';
import type GraphCanvas from './GraphCanvas.svelte';

// A repair is not an edit. Never let one undo a newer move in another window.
export function checkedRepairs(rows: SavedCard[] | null, repairs: Map<string, NodePosition>,
	stored: ReadonlyMap<string, Point>, moved: ReadonlyMap<string, Point>, canvas?: GraphCanvas) {
	if (!rows) return [] as [string, NodePosition][];
	const current = new Map(rows.map(r => [r.entityId, r]));
	for (const id of repairs.keys()) {
		const row = current.get(id), prior = stored.get(id);
		if (row && row.x === prior?.x && row.y === prior.y) continue;
		repairs.delete(id);
		if (row && !moved.has(id)) canvas?.reseed({ [id]: { x: row.x, y: row.y, w: NODE_W, h: NODE_H } }, { fit: false });
	}
	return repairs;
}

export type SavedCard = { entityId: string; x: number; y: number; pinned?: number };

// Keep the original spots reserved too: separating a pile must not displace
// an unrelated card later in the list. Persist repairs only with a writer's save.
export function restoreLayout(rows: SavedCard[], repairs: Map<string, NodePosition>, members?: ReadonlySet<string>) {
	const positions: Record<string, NodePosition> = {};
	const occupied: Point[] = [...rows];
	const kept: Point[] = [];
	// A former neighbour can reappear, but cannot displace a current card.
	const priority = (row: SavedCard) => members && !members.has(row.entityId) ? -1 : row.pinned ?? 0;
	for (const { entityId, x, y } of rows.sort((a, b) =>
		priority(b) - priority(a) || a.entityId.localeCompare(b.entityId))) {
		const p = { x, y, w: NODE_W, h: NODE_H };
		if (kept.some(q => Math.abs(q.x - x) < NODE_W / 2 && Math.abs(q.y - y) < NODE_H / 2)) {
			shiftClearOfOccupied([p], occupied);
			occupied.push(p);
			repairs.set(entityId, p);
		} else kept.push(p);
		positions[entityId] = p;
	}
	return positions;
}

interface Point {
	x: number;
	y: number;
}

/** Shift only the newly computed cards, as a group, preserving row order and spacing. */
export function shiftClearOfOccupied(newCards: Point[], occupied: readonly Point[]) {
	if (!newCards.length || !occupied.length) return;

	const gap = 16;
	const step = NODE_H + gap;
	const blocked = new Set<number>();
	for (const { x, y } of occupied) {
		for (const card of newCards) {
			if (Math.abs(card.x - x) >= NODE_W + gap) continue;
			// In steps of one card plus the gap, only the offsets immediately
			// above and below this obstacle can be too close to it.
			const row = (y - card.y) / step;
			blocked.add(Math.floor(row));
			blocked.add(Math.ceil(row));
		}
	}
	if (!blocked.has(0)) return;

	// Take the nearest free offset in either direction, preferring down on ties.
	let distance = 1;
	while (blocked.has(distance) && blocked.has(-distance)) distance++;
	const offset = (blocked.has(distance) ? -distance : distance) * step;
	for (const card of newCards) card.y += offset;
}
