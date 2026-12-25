import { NODE_H, NODE_W } from './defaults.js';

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
