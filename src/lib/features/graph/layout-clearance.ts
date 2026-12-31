import { NODE_H, NODE_W } from './defaults.js';
import type { NodePosition } from './radial-layout.js';
import type GraphCanvas from './GraphCanvas.svelte';
import type { RenderAlias } from './scope.js';

// Only the view trades places. Each saved slot still belongs to its original id.
export function aliasTrades(aliases: RenderAlias[], t: number | null, outOfScope: ReadonlySet<string>, nodes: { id: string }[]) {
	const trades = new Map<string, string>();
	if (t === null || !aliases.length) return trades;
	const visible = new Set(nodes.map(node => node.id));
	// At most one partner can occupy a slot. Break ties independently of read order.
	const ordered = [...aliases].sort((a, b) => a.primaryEntityId.localeCompare(b.primaryEntityId) || a.aliasEntityId.localeCompare(b.aliasEntityId));
	for (const { primaryEntityId: a, aliasEntityId: b, revealedAtPosition } of ordered) {
		if (outOfScope.has(b) || (revealedAtPosition !== null && t < revealedAtPosition)) continue;
		if (!visible.has(a) || !visible.has(b) || trades.has(a) || trades.has(b)) continue;
		trades.set(a, b);
		trades.set(b, a);
	}
	return trades;
}

// Only an auto-placed partner needs a row. Reset may have changed its screen position.
export function rememberPartners(ids: string[], trades: ReadonlyMap<string, string>, repairs: Map<string, NodePosition>, stored: ReadonlyMap<string, Point>, canvas?: GraphCanvas) {
	if (!trades.size) return;
	for (const id of [...ids, ...repairs.keys()]) {
		const partner = trades.get(id);
		if (!partner || stored.has(partner) || repairs.has(partner) || ids.includes(partner)) continue;
		const p = canvas?.getPosition(partner);
		if (p) repairs.set(partner, p);
	}
}

// Only a pending repair follows a newer row on screen. Check collisions against the current view.
export function checkedRepairs(rows: SavedCard[] | null, repairs: Map<string, NodePosition>,
	stored: Map<string, SavedCard>, moved: ReadonlyMap<string, NodePosition | { move?: { p: NodePosition } }>,
	canvas?: GraphCanvas, inserting?: ReadonlyMap<string, SavedCard>,
	room?: (current: Map<string, SavedCard>) => Map<string, NodePosition>) {
	if (!rows) return [] as [string, NodePosition][];
	const current = new Map(rows.map(r => [r.entityId, r]));
	const restore: string[] = [];
	for (const id of room ? new Set([...repairs.keys(), ...current.keys()]) : repairs.keys()) {
		const row = current.get(id), prior = stored.get(id) ?? inserting?.get(id);
		if (row?.x === prior?.x && row?.y === prior?.y) continue;
		const wasRepair = repairs.delete(id);
		// Keep a local gesture on screen, but only its own lost reply can join the chain.
		const local = moved.get(id);
		if (row && local && !samePlace('x' in local ? local : local.move?.p, row)) current.delete(id);
		if (!row || local) continue;
		stored.set(id, row);
		if (wasRepair) restore.push(id);
	}
	if (restore.length) canvas?.showSaved(restore, stored, false);
	// A newer place can break or extend the chain. Rebuild it after adopting changes.
	return room ? room(current) : repairs;
}

export type SavedCard = { entityId: string; x: number; y: number; pinned?: number };

export function pilesUp({ x, y }: Point, occupied: Point[]) {
	return occupied.some(q => Math.abs(q.x - x) < NODE_W / 2 && Math.abs(q.y - y) < NODE_H / 2);
}

export function makeRoom(targets: Map<string, Point>, visible: ReadonlySet<string>, stored: ReadonlyMap<string, Point>,
	repairs: Map<string, NodePosition>, canvas?: GraphCanvas, inserting?: ReadonlyMap<string, Point>) {
	const extras = new Map(repairs);
	// Map iteration visits new landings too. Each slot joins this save at most once.
	for (const p of targets.values()) {
		const target = [{ x: Math.round(p.x), y: Math.round(p.y) }];
		for (const key of visible) {
			const old = stored.get(key) ?? inserting?.get(key);
			if (targets.has(key) || !old || !pilesUp(old, target)) continue;
			const shown = canvas?.getPosition(key, true);
			if (!shown || pilesUp(shown, target)) continue;
			targets.set(key, shown);
			extras.set(key, shown);
		}
	}
	return extras;
}

export function freeFirstPlaces<T extends SavedCard>(cards: T[], stored: Iterable<SavedCard>) {
	const occupied = [...stored];
	const taken = new Set(occupied.map(row => row.entityId));
	return cards.filter(card => {
		if (taken.has(card.entityId) || pilesUp(card, occupied)) return false;
		occupied.push(card);
		return true;
	});
}

// Keep the original spots reserved too: separating a pile must not displace
// an unrelated card later in the list. Persist repairs only with a writer's save.
export function restoreLayout(rows: SavedCard[], repairs: Map<string, NodePosition>, members?: ReadonlySet<string>) {
	const positions: Record<string, NodePosition> = {};
	const occupied: Point[] = [...rows];
	const kept: Point[] = [];
	// A hidden card or former neighbour cannot displace a visible card.
	const priority = (row: SavedCard) => members && !members.has(row.entityId) ? -1 : row.pinned ?? 0;
	for (const { entityId, x, y } of rows.sort((a, b) =>
		priority(b) - priority(a) || a.entityId.localeCompare(b.entityId))) {
		const p = { x, y, w: NODE_W, h: NODE_H };
		if (pilesUp(p, kept)) {
			shiftClearOfOccupied([p], occupied);
			occupied.push(p);
			if (!members || members.has(entityId)) repairs.set(entityId, p);
		} else kept.push(p);
		positions[entityId] = p;
	}
	return positions;
}

type Point = { x: number; y: number };

// The canvas can return a proxy. Compare the coordinates the save actually sends.
export const samePlace = (a: Point | undefined, b: Point) =>
	!!a && Math.round(a.x) === Math.round(b.x) && Math.round(a.y) === Math.round(b.y);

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
