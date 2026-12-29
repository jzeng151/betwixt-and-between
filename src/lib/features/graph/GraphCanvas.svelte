<script lang="ts" module>
	/**
	 * GraphCanvas — pan/zoom/drag SVG canvas primitive.
	 *
	 * Extracted from StoryGraph.svelte (Phase 1B Z4) so FocusedGraph (C2)
	 * and any future graph-canvas consumer can share the viewport logic
	 * without duplicating ~400 LOC of pointer-event plumbing.
	 *
	 * The host component owns DATA (which entities/edges to show, what
	 * is "dimmed" at the current playhead) and PERSISTENCE (where node
	 * positions get saved). GraphCanvas owns INTERACTION (pan, zoom,
	 * drag, connect-line preview) and RENDERING (SVG edges, positioned
	 * node DOM with a slot for per-node overlay UI).
	 *
	 * Per-node overlay UI (connect button, delete button, pin badge,
	 * etc.) is supplied via the `nodeOverlay` snippet so different
	 * consumers can render different chrome without forking this file.
	 */

	export interface GraphNode {
		id: string;
		type: string;
		name: string;
		/**
		 * Optional per-node color override. When set, takes precedence
		 * over the type-default in `NODE_COLOR`. Drives `--nc` on the
		 * node element so border + active-state styling pick up the
		 * custom color. Used by StoryGraph + FocusedGraph to surface
		 * the user-picked timeline color (or the auto-cycle color for
		 * Characters without a custom one) on the graph.
		 */
		color?: string;
		avatar?: string;
		/** Entity is a member of an alias pair (primary or alias side).
		 *  Renders a dashed border to signal constructed identity. */
		aliasMember?: boolean;
	}

	export interface GraphEdge {
		id: string;
		fromId: string;
		toId: string;
		color: string;
		label: string;
		dimmed: boolean;
		/** SVG `stroke-dasharray` value, e.g. `'4 3'` for dashed,
		 *  `'2 3'` for dotted. Omit / null for solid. */
		dasharray?: string | null;
		/** Stroke width in px. Defaults to 1.5. */
		width?: number;
		/** Render an arrowhead at the `to` end. Defaults to false. */
		arrow?: boolean;
		/** Story-time start (inclusive). null/undefined = no lower bound (visible from T=0). */
		startPosition?: number | null;
		/** Story-time end (exclusive). null/undefined = no upper bound (always visible past start). */
		endPosition?: number | null;
		/** Edge exists but hasn't been revealed to the reader at the current playhead position. */
		mysteryMode?: boolean;
		/** Edge is outside the current temporal window (±2 acts). 'past' = ended, 'future' = not yet started. */
		ghostMode?: 'past' | 'future' | null;
		/** Host signals this edge does something on left-click (WM3 Slice 5: a
		 *  scoped caused_by edge that jumps the playhead). Drives the pointer
		 *  cursor so the affordance only appears where the click actually acts. */
		clickable?: boolean;
	}

	export interface NodeOverlayContext {
		id: string;
		hovered: boolean;
		dragging: boolean;
	}
</script>

<script lang="ts">
	import { onMount, untrack, type Snippet } from 'svelte';
	import { colorHex, type GraphCapture } from '$lib/features/whiteboard/graph-import.js';
	import { NODE_COLOR } from '$lib/relationship-colors.js';
	import { NODE_W, NODE_H } from '$lib/features/graph/defaults.js';
	import { pilesUp, samePlace, type SavedCard, shiftClearOfOccupied } from '$lib/features/graph/layout-clearance.js';
	import type { NodePosition } from '$lib/features/graph/radial-layout.js';

	interface Props {
		nodes: GraphNode[];
		trades?: ReadonlyMap<string, string>;
		edges: GraphEdge[];
		/** Entity ids that should render with reduced opacity (out-of-scope at the playhead). */
		dimmedNodes: Set<string>;
		/** Initial positions seeded by the host (e.g. from /api/canvas-positions). */
		initialPositions: Record<string, NodePosition>;
		/** Empty-state UI shown when nodes is empty. */
		emptyState?: Snippet;
		/** Per-node overlay UI (connect button, delete button, pin badge, etc.). */
		nodeOverlay?: Snippet<[NodeOverlayContext]>;
		/** Per-node always-visible chrome (pin badges, status icons, etc.).
		    Unlike `nodeOverlay` which renders only on hover, this snippet
		    renders for every node, every frame. Keep the content cheap. */
		nodeBadge?: Snippet<[NodeOverlayContext]>;
		/** Fires when a user drags from a node to another node. screenX/screenY are
		    viewport-local coords, useful for positioning a follow-up form. */
		onConnect?: (fromId: string, toId: string, screenX: number, screenY: number) => void;
		/** Fires when a user double-clicks a node (typically "open in editor"). */
		onNodeOpen?: (id: string) => void;
		/** Fires after a drag completes; host can persist the position. Debounce
		    is the host's responsibility. */
		onNodePositionChange?: (id: string, position: NodePosition) => void;
		/** Fires on right-click of a node. clientX/clientY are BROWSER-VIEWPORT
		    coords (NOT canvas-local) so a `position: fixed` ContextMenu lands
		    at the cursor regardless of how the host window is positioned.
		    Cancels any in-progress connect-drag automatically (per the locked
		    C3 UX collision rule). */
		onContextMenu?: (id: string, clientX: number, clientY: number) => void;
		onCanvasContextMenu?: (clientX: number, clientY: number) => void;
		/** When false, suppresses the per-edge label `<text>` element.
		    Defaults to true for back-compat. Hosts wire a toggle UI to
		    flip this — useful for dense graphs where edge labels stack
		    on top of each other and become noise. */
		showEdgeLabels?: boolean;
		/** Fires on right-click of an edge. clientX/clientY are BROWSER-VIEWPORT
		    coords so a `position: fixed` ContextMenu lands at the cursor.
		    The id is the GraphEdge id (relationship id). */
		onEdgeContextMenu?: (id: string, clientX: number, clientY: number) => void;
		/** Fires on left-click of an edge. The id is the GraphEdge id
		    (relationship id). WM3 Slice 5 (D5): the host resolves the edge and,
		    for a `caused_by` link, jumps the playhead — see jumpToCause. */
		onEdgeClick?: (id: string) => void;
	}

	let {
		nodes,
		trades,
		edges,
		dimmedNodes,
		initialPositions,
		emptyState,
		nodeOverlay,
		nodeBadge,
		onConnect,
		onNodeOpen,
		onNodePositionChange,
		onContextMenu,
		onCanvasContextMenu,
		showEdgeLabels = true,
		onEdgeContextMenu,
		onEdgeClick
	}: Props = $props();

	// Per-instance marker id. Multiple GraphCanvas instances coexist
	// in the same document (StoryGraph + N FocusedGraph windows); a
	// hardcoded `id="gc-arrow"` would duplicate, and on any instance
	// closing its <defs>, surviving instances' `marker-end="url(#…)"`
	// references would dangle and arrowheads would silently disappear.
	// `crypto.randomUUID()` runs once per component init.
	const arrowMarkerId = `gc-arrow-${crypto.randomUUID().slice(0, 8)}`;
	const nodeMovementHelpId = `${arrowMarkerId}-node-movement`;

	// ── Viewport transform ─────────────────────────────────────────────────────
	let panX = $state(0);
	let panY = $state(0);
	let zoom = $state(1);

	// ── Node positions (canvas coords) ─────────────────────────────────────────
	let slots = $state<Record<string, NodePosition>>({});
	const nodePos = $derived.by(() => {
		if (!trades?.size) return slots;
		const shown = { ...slots };
		for (const [id, partner] of trades) shown[id] = slots[partner];
		return shown;
	});
	// Apply the first non-empty server seed once, even if the grid appeared first.
	let seededFromServer = $state(false);
	let placed = false;

	$effect(() => {
		if (!seededFromServer && Object.keys(initialPositions).length > 0) {
			seededFromServer = true;
			untrack(() => reseed(initialPositions));
			return;
		}
		// Later arrivals keep their saved slot, or get a free grid position.
		const missing = nodes.flatMap((n, i) => untrack(() => slots[n.id]) ? [] : [{ n, i }]);
		if (missing.length > 0) {
			const current = untrack(() => slots);
			const occupied = Object.values(current);
			const additions: Record<string, NodePosition> = {};
			const grid: NodePosition[] = [];
			// On opening use the original grid index. Append later arrivals as before.
			const start = occupied.length;
			missing.forEach(({ n, i: index }, offset) => {
				const i = placed ? start + offset : index;
				const seed = initialPositions[n.id];
				const position = seed ?? {
					x: 60 + (i % 4) * 180,
					y: 60 + Math.floor(i / 4) * 100,
					w: NODE_W,
					h: NODE_H
				};
				additions[n.id] = position;
				if (seed) occupied.push(seed);
				else grid.push(position);
			});
			// Reserve the other grid slots too, so one collision cannot move a neighbour.
			const reserved = [...occupied, ...grid];
			for (const card of grid) if (pilesUp(card, occupied)) shiftClearOfOccupied([card], reserved);
			slots = { ...current, ...additions };
		}
		if (nodes.length) placed = true;
	});

	// ── Interaction state ──────────────────────────────────────────────────────
	let draggingNode = $state<{ id: string; slot: string; offX: number; offY: number; restore: NodePosition; refit?: boolean; moved?: boolean } | null>(null);
	let connecting = $state<{ fromId: string; screenX: number; screenY: number } | null>(null);
	let panning = $state<{
		startMX: number;
		startMY: number;
		startPX: number;
		startPY: number;
	} | null>(null);
	let hoveredNodeId = $state<string | null>(null);
	let focusedNodeId = $state<string | null>(null);

	// Positions outlive filters so returning nodes keep their layout. A gesture
	// must not outlive its source, even when it started from the keyboard.
	const namesById = $derived(new Map(nodes.map(node => [node.id, node.name])));
	$effect(() => {
		if (connecting && !namesById.has(connecting.fromId)) connecting = null;
		if (draggingNode && !namesById.has(draggingNode.id)) untrack(() => finishDrag(true));
	});

	let viewport: HTMLDivElement = $state(null!);

	// ── Screen-coord edge geometry ─────────────────────────────────────────────
	// Two entities can have multiple relationships of different types between
	// them (e.g. Character allied_with Character AND Character rivals Character).
	// The schema's UNIQUE(from_id, to_id, type) allows this — the rendering layer
	// has to fan them out so they're visually distinguishable. Without
	// fan-out the lines stack at the same coords and only the topmost edge
	// renders meaningfully.
	const PARALLEL_OFFSET_PX = 20;
	// Each projection tracks its own two position keys. Moving a card only
	// invalidates its incident edges; pan and zoom still affect every line.
	function projectEdge(edge: GraphEdge, offset: number) {
		const geometry = $derived.by(() => {
			const from = nodePos[edge.fromId];
			const to = nodePos[edge.toId];
			if (!from || !to) return null;
			const x1 = panX + (from.x + (from.w || NODE_W) / 2) * zoom;
			const y1 = panY + (from.y + (from.h || NODE_H) / 2) * zoom;
			const x2 = panX + (to.x + (to.w || NODE_W) / 2) * zoom;
			const y2 = panY + (to.y + (to.h || NODE_H) / 2) * zoom;
			const length = offset ? Math.hypot(x2 - x1, y2 - y1) : 0;
			// Labels stay horizontal even on a vertical line. Space their
			// baselines by the full offset, not just its vertical component.
			const labelY = (y1 + y2) / 2 + (x2 > x1 || (x1 === x2 && y2 > y1) ? offset : -offset);
			if (length < 1) return { ...edge, x1, y1, x2, y2, labelY };
			const dx = (y1 - y2) / length * offset;
			const dy = (x2 - x1) / length * offset;
			return { ...edge, labelY, x1: x1 + dx, y1: y1 + dy, x2: x2 + dx, y2: y2 + dy };
		});
		return () => geometry;
	}

	const projections = $derived.by(() => {
		const groups = new Map<string, GraphEdge[]>();
		for (const edge of edges) {
			const { fromId, toId } = edge;
			const key = fromId < toId ? `${fromId}|${toId}` : `${toId}|${fromId}`;
			const list = groups.get(key) ?? [];
			list.push(edge);
			groups.set(key, list);
		}
		const out = [];
		for (const group of groups.values()) {
			group.sort((a, b) => a.id.localeCompare(b.id));
			for (const [i, edge] of group.entries()) {
				// Reversing the endpoints reverses the perpendicular too.
				const sign = edge.fromId < edge.toId ? 1 : -1;
				out.push(projectEdge(edge, sign * (i - (group.length - 1) / 2) * PARALLEL_OFFSET_PX));
			}
		}
		return out;
	});
	const screenEdges = $derived(projections.map(project => project()).filter(edge => edge !== null));
	const keyboardEdges = $derived(
		screenEdges.filter(
			(edge) => !edge.id.startsWith('alias-') && (edge.clickable || onEdgeContextMenu)
		)
	);

	const connectLineStart = $derived(
		connecting
			? (() => {
					const fp = nodePos[connecting.fromId];
					if (!fp) return null;
					return {
						x: panX + (fp.x + (fp.w || NODE_W) / 2) * zoom,
						y: panY + (fp.y + (fp.h || NODE_H) / 2) * zoom
					};
				})()
			: null
	);

	// ── Fit-to-view ────────────────────────────────────────────────────────────
	let fittedSize = '';
	function fitView(np: Record<string, NodePosition>) {
		if (!viewport) return;
		if (nodes.length === 0) return;
		const vw = viewport.clientWidth,
			vh = viewport.clientHeight;
		fittedSize = `${vw}:${vh}`;
		const xs = nodes.map((n) => np[n.id]?.x ?? 0);
		const ys = nodes.map((n) => np[n.id]?.y ?? 0);
		const minX = Math.min(...xs),
			minY = Math.min(...ys);
		const maxX = Math.max(...xs) + NODE_W,
			maxY = Math.max(...ys) + NODE_H;
		const contentW = maxX - minX + 80,
			contentH = maxY - minY + 80;
		// Clamp zoom: 0.2 minimum matches the wheel-zoom floor so an
		// auto-fit can always shrink to contain the full bounding box.
		// (Previously 0.7, which left wide layouts clipped — FG windows
		// inheriting StoryGraph-spread positions would render edges
		// through the viewport center while nodes sat offscreen.)
		// 2× max avoids over-scaling tight layouts.
		const z = Math.min(2, Math.max(0.2, Math.min((vw - 40) / contentW, (vh - 40) / contentH)));
		zoom = z;
		panX = (vw - contentW * z) / 2 - (minX - 40) * z;
		panY = (vh - contentH * z) / 2 - (minY - 40) * z;
	}

	onMount(() => {
		const ro = new ResizeObserver(() => {
			// Hiding and restoring the same window isn't a resize.
			if (!viewport.clientWidth || fittedSize === `${viewport.clientWidth}:${viewport.clientHeight}`) return;
			fitView(untrack(() => nodePos));
		});
		ro.observe(viewport);
		return () => ro.disconnect();
	});

	// Positions can arrive before entries. Fit only the first populated view.
	let needsFit = $state(true);
	$effect(() => {
		if (!needsFit || !nodes.length) return;
		needsFit = false;
		queueMicrotask(() => fitView(nodePos));
	});

	// ── Coord helpers ──────────────────────────────────────────────────────────
	function screenToCanvas(clientX: number, clientY: number) {
		const rect = viewport.getBoundingClientRect();
		return {
			x: (clientX - rect.left - panX) / zoom,
			y: (clientY - rect.top - panY) / zoom
		};
	}

	function viewportXY(clientX: number, clientY: number) {
		const rect = viewport.getBoundingClientRect();
		return { x: clientX - rect.left, y: clientY - rect.top };
	}

	// ── Pointer handlers ───────────────────────────────────────────────────────
	function onViewportPointerDown(e: PointerEvent) {
		const target = e.target as HTMLElement;
		if (target.closest('.node') || target.closest('.gc-overlay-host')) return;
		panning = { startMX: e.clientX, startMY: e.clientY, startPX: panX, startPY: panY };
		viewport.setPointerCapture(e.pointerId);
	}

	function onNodePointerDown(e: PointerEvent, id: string) {
		const t = e.target as HTMLElement;
		// Don't start drag if the press began on overlay UI (connect handle, etc.)
		if (t.closest('.gc-no-drag')) return;
		e.stopPropagation();
		const p = nodePos[id];
		if (!p) return;
		const rect = viewport.getBoundingClientRect();
		draggingNode = {
			id, slot: trades?.get(id) ?? id, restore: p,
			offX: e.clientX - rect.left - (panX + p.x * zoom),
			offY: e.clientY - rect.top - (panY + p.y * zoom)
		};
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	}

	function onPointerMove(e: PointerEvent) {
		if (draggingNode) {
			const rect = viewport.getBoundingClientRect();
			const nx = (e.clientX - rect.left - draggingNode.offX - panX) / zoom;
			const ny = (e.clientY - rect.top - draggingNode.offY - panY) / zoom;
			const id = draggingNode.slot;
			if (nx !== slots[id].x || ny !== slots[id].y) draggingNode.moved = true;
			slots[id] = { ...slots[id], x: nx, y: ny };
		} else if (panning) {
			panX = panning.startPX + (e.clientX - panning.startMX);
			panY = panning.startPY + (e.clientY - panning.startMY);
		} else if (connecting) {
			const vp = viewportXY(e.clientX, e.clientY);
			connecting = { ...connecting, screenX: vp.x, screenY: vp.y };
		}
	}

	function finishDrag(cancelled: boolean) {
		if (!draggingNode) return;
		const { slot, restore, refit, moved } = draggingNode;
		draggingNode = null;
		if (cancelled || !moved) slots[slot] = restore;
		else if (slots[slot]) onNodePositionChange?.(slot, slots[slot]);
		if (refit) fitView(nodePos);
	}

	function onPointerUp(e: PointerEvent) {
		if (draggingNode) {
			finishDrag(false);
		} else if (panning) {
			panning = null;
		} else if (connecting) {
			const c = screenToCanvas(e.clientX, e.clientY);
			const target = nodes.find((n) => {
				if (n.id === connecting!.fromId) return false;
				const p = nodePos[n.id];
				if (!p) return false;
				const w = p.w || NODE_W,
					h = p.h || NODE_H;
				return c.x >= p.x && c.x <= p.x + w && c.y >= p.y && c.y <= p.y + h;
			});
			if (target && onConnect) {
				const vp = viewportXY(e.clientX, e.clientY);
				onConnect(connecting.fromId, target.id, vp.x, vp.y);
			}
			connecting = null;
		}
	}

	// pointercancel fires when the OS or browser interrupts the gesture
	// (touch interrupted by a scroll, stylus lift, browser taking over).
	// Clear all in-progress state without committing — connecting in
	// particular must NOT fire onConnect even if the cancel point happens
	// to be over a target node.
	function onPointerCancel() {
		finishDrag(true);
		panning = null;
		connecting = null;
	}

	function onWheel(e: WheelEvent) {
		e.preventDefault();
		const rect = viewport.getBoundingClientRect();
		const mx = e.clientX - rect.left,
			my = e.clientY - rect.top;
		const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
		const newZoom = Math.max(0.2, Math.min(4, zoom * factor));
		panX = mx - (mx - panX) * (newZoom / zoom);
		panY = my - (my - panY) * (newZoom / zoom);
		zoom = newZoom;
	}

	function onNodeDblClick(e: MouseEvent, id: string) {
		e.stopPropagation();
		onNodeOpen?.(id);
	}

	function onNodeContextMenu(e: MouseEvent, id: string) {
		e.preventDefault();
		e.stopPropagation();
		// UX collision rule (locked C3): right-clicking during a connect-drag
		// CANCELS the connect and does NOT open the menu. Drop any in-progress
		// connect state before deciding whether to fire onContextMenu.
		if (connecting) {
			connecting = null;
			return;
		}
		// Pass BROWSER-VIEWPORT coords (clientX/clientY) — ContextMenu uses
		// position: fixed and needs viewport coords, not canvas-local. Greptile
		// P1 on PR #12: the previous viewportXY() return value (canvas-local)
		// made the menu appear offset by the host window's position.
		onContextMenu?.(id, e.clientX, e.clientY);
	}

	function revealNode(position: NodePosition) {
		const rect = viewport.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return;
		const left = panX + position.x * zoom;
		const top = panY + position.y * zoom;
		const right = left + (position.w || NODE_W) * zoom;
		const bottom = top + (position.h || NODE_H) * zoom;
		if (left < 0) panX -= left;
		else if (right > rect.width) panX -= right - rect.width;
		if (top < 0) panY -= top;
		else if (bottom > rect.height) panY -= bottom - rect.height;
	}

	function completeKeyboardConnect(id: string): boolean {
		if (!connecting || connecting.fromId === id || !onConnect) return false;
		const p = nodePos[id];
		if (!p) return false;
		onConnect(
			connecting.fromId,
			id,
			panX + (p.x + (p.w || NODE_W) / 2) * zoom,
			panY + (p.y + (p.h || NODE_H) / 2) * zoom
		);
		connecting = null;
		return true;
	}

	function onNodeKeydown(e: KeyboardEvent, id: string) {
		if (e.target !== e.currentTarget) return;
		if (e.key === 'Escape' && connecting) {
			e.preventDefault();
			connecting = null;
			return;
		}
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			if (connecting) completeKeyboardConnect(id);
			else onNodeOpen?.(id);
			return;
		}
		if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && onContextMenu) {
			e.preventDefault();
			connecting = null;
			const p = nodePos[id];
			if (!p) return;
			const rect = viewport.getBoundingClientRect();
			onContextMenu(
				id,
				rect.left + panX + (p.x + (p.w || NODE_W) / 2) * zoom,
				rect.top + panY + (p.y + (p.h || NODE_H) / 2) * zoom
			);
			return;
		}
		if (e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
		e.preventDefault();
		const p = nodePos[id];
		if (!p) return;
		const step = e.shiftKey ? 32 : 8;
		const next = {
			...p,
			x: p.x + (e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0),
			y: p.y + (e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0)
		};
		const slot = trades?.get(id) ?? id;
		slots[slot] = next;
		revealNode(next);
		onNodePositionChange?.(slot, next);
	}

	function onEdgeContextMenuHandler(e: MouseEvent, id: string) {
		e.preventDefault();
		e.stopPropagation();
		onEdgeContextMenu?.(id, e.clientX, e.clientY);
	}

	function onEdgeClickHandler(e: MouseEvent, id: string, clickable: boolean | undefined) {
		e.stopPropagation();
		// A connect-drag in progress owns the next click; don't also jump.
		if (connecting) return;
		// Honor the same predicate as the pointer-cursor affordance. The hit-area
		// <line> is rendered for EVERY edge (so right-click edit always works), so
		// without this guard a left-click on the invisible hit-line of a
		// non-clickable edge — e.g. a mystery caused_by edge — would still reach
		// the host's jumpToCause and leak the hidden link's story-time. The
		// `clickable` flag already encodes scoped-caused_by && !mystery (Codex P1).
		if (!clickable) return;
		onEdgeClick?.(id);
	}

	function edgeLabel(edge: GraphEdge): string {
		const from = namesById.get(edge.fromId) ?? 'Unknown';
		const to = namesById.get(edge.toId) ?? 'Unknown';
		return `${edge.label || 'Connection'} from ${from} to ${to}`;
	}

	function activateEdgeFromKeyboard(edge: GraphEdge & { x1: number; y1: number; x2: number; y2: number }) {
		connecting = null;
		if (edge.clickable && onEdgeClick) {
			onEdgeClick(edge.id);
			return;
		}
		if (!onEdgeContextMenu) return;
		const rect = viewport.getBoundingClientRect();
		onEdgeContextMenu(edge.id, rect.left + (edge.x1 + edge.x2) / 2, rect.top + (edge.y1 + edge.y2) / 2);
	}

	function revealEdge(edge: GraphEdge & { x1: number; y1: number; x2: number; y2: number }) {
		const x = (edge.x1 + edge.x2) / 2;
		const y = (edge.y1 + edge.y2) / 2;
		const margin = 12;
		if (x < margin) panX += margin - x;
		else if (x > viewport.clientWidth - margin) panX -= x - (viewport.clientWidth - margin);
		if (y < margin) panY += margin - y;
		else if (y > viewport.clientHeight - margin) panY -= y - (viewport.clientHeight - margin);
	}

	function onEdgeKeyboardMenu(
		e: KeyboardEvent,
		edge: GraphEdge & { x1: number; y1: number; x2: number; y2: number }
	) {
		if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
		e.preventDefault();
		connecting = null;
		if (!onEdgeContextMenu) return;
		const rect = viewport.getBoundingClientRect();
		onEdgeContextMenu(edge.id, rect.left + (edge.x1 + edge.x2) / 2, rect.top + (edge.y1 + edge.y2) / 2);
	}

	/** Hosts read and write canonical slots. Capture uses the displayed positions. */
	export function getPosition(id: string, committed = false): NodePosition | undefined {
		const p = committed && draggingNode?.slot === id ? draggingNode.restore : slots[id];
		return committed && temporary.has(p) ? undefined : p;
	}

	export function capture(): GraphCapture {
		const capturedNodes: GraphCapture['nodes'] = nodes.flatMap(node => {
			const p = nodePos[node.id];
			const element = viewport.querySelector<HTMLElement>(`[data-entity-id="${CSS.escape(node.id)}"]`);
			if (!p || !element) return [];
			const style = getComputedStyle(element), nameStyle = getComputedStyle(element.querySelector('.node-name')!);
			const typeStyle = getComputedStyle(element.querySelector('.node-type')!);
			return [{ id: node.id, name: node.name, type: node.type, x: p.x, y: p.y,
				portrait: element.querySelector('img') ?? undefined,
				width: element.offsetWidth, height: element.offsetHeight, color: colorHex(nameStyle.color),
				fill: style.backgroundColor, border: style.borderColor, opacity: dimmedNodes.has(node.id) ? 0.18 : 1,
				dashed: !!node.aliasMember, font: `${nameStyle.fontWeight} ${nameStyle.fontSize} ${nameStyle.fontFamily}`,
				typeFont: `${typeStyle.fontSize} ${typeStyle.fontFamily}`, typeColor: typeStyle.color }];
		});
		const capturedEdges: GraphCapture['edges'] = screenEdges.map(edge => {
			const line = viewport.querySelector<SVGLineElement>(`[data-graph-edge="${CSS.escape(edge.id)}"]`)!;
			const style = getComputedStyle(line);
			const hiddenLabel = !showEdgeLabels || edge.mysteryMode || edge.ghostMode;
			return { id: edge.id, fromId: edge.fromId, toId: edge.toId,
				x1: (edge.x1 - panX) / zoom, y1: (edge.y1 - panY) / zoom,
				x2: (edge.x2 - panX) / zoom, y2: (edge.y2 - panY) / zoom,
				color: colorHex(style.stroke), opacity: Number(style.opacity), width: Number.parseFloat(style.strokeWidth) / zoom,
				dash: style.strokeDasharray === 'none' ? '' : style.strokeDasharray.replace(/px/g, '').split(/[ ,]+/).map(n => Number(n) / zoom).join(' '),
				arrow: !!edge.arrow && !edge.mysteryMode, label: hiddenLabel ? '' : edge.label,
				labelOpacity: edge.dimmed ? 0.15 : 1, labelSize: 13 / zoom };
		});
		return { background: getComputedStyle(viewport).backgroundColor, nodes: capturedNodes, edges: capturedEdges };
	}

	function canvasMenu(event: MouseEvent | KeyboardEvent) {
		if (!onCanvasContextMenu || (event instanceof KeyboardEvent && (event.target !== viewport || !(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')))) return;
		event.preventDefault();
		if (connecting) { connecting = null; return; }
		const rect = viewport.getBoundingClientRect();
		onCanvasContextMenu(event instanceof MouseEvent ? event.clientX : rect.left + 24, event instanceof MouseEvent ? event.clientY : rect.top + 24);
	}

	export function focusNode(id: string) {
		(viewport.querySelector<HTMLElement>(`[data-entity-id="${CSS.escape(id)}"]`) ?? viewport).focus();
	}

	export const openMoves = new Map<string, NodePosition>();
	const temporary = new WeakSet<NodePosition>();

	// Return a chain of occupied slots together. A live edit stays where it is.
	export function showSaved(ids: string[], saved: ReadonlyMap<string, SavedCard>, fit?: boolean) {
		const returning = new Set(ids.filter(id => saved.has(id)));
		const others = nodes.map(n => n.id).filter(id => !returning.has(id) && slots[id]);
		for (const id of returning) {
			for (const key of others) {
				const row = saved.get(key);
				if (row && key !== draggingNode?.slot && !openMoves.has(key) && !samePlace(slots[key], row)
					&& pilesUp(slots[key], [saved.get(id)!])) returning.add(key);
			}
		}
		const occupied = others.filter(id => !returning.has(id)).map(id => slots[id]);
		if (draggingNode && !returning.has(draggingNode.slot)) occupied.push(draggingNode.restore);
		const updates: Record<string, NodePosition> = {};
		// A temporary landing is not a coordinate for a later save.
		for (const id of returning) {
			const { x, y } = saved.get(id)!;
			const p = updates[id] = { x, y, w: NODE_W, h: NODE_H };
			const blockers = draggingNode && draggingNode.slot !== id ? [...occupied, slots[draggingNode.slot]] : occupied;
			if (pilesUp(p, blockers)) shiftClearOfOccupied([p], [...blockers, ...Array.from(returning, key => saved.get(key)!)]);
			occupied.push(p);
		}
		reseed(updates, { fit: fit ?? ids.some(id => updates[id] && !samePlace(slots[id], updates[id])) });
		for (const id of returning) {
			if (!samePlace(updates[id], saved.get(id)!)) temporary.add(draggingNode?.slot === id ? draggingNode.restore : slots[id]);
		}
	}

	export function reseed(positions: Record<string, NodePosition>, { fit = true }: { fit?: boolean } = {}) {
		const merged = { ...slots };
		for (const [id, p] of Object.entries(positions)) {
			// A layout arriving during a drag is the cancel destination, not the live position.
			if (draggingNode?.slot === id) draggingNode.restore = p;
			else merged[id] = { ...merged[id], ...p, w: NODE_W, h: NODE_H };
		}
		slots = merged;
		if (fit && draggingNode) draggingNode.refit = true;
		else if (fit) queueMicrotask(() => fitView(nodePos));
	}

	/** Re-center the viewport on the current set of nodes (e.g. after a host
	    mutation that changed node count or extents). Idempotent. */
	export function refit() {
		fitView(nodePos);
	}

	/** Reset only the picture. The host supplies a new seed or leaves the
	    slots empty for the automatic grid. Open moves still belong to the writer. */
	export function resetPositions() {
		needsFit = true;
		slots = {};
		placed = false;
		seededFromServer = false;
	}

	// Public-via-snippet method: overlay UI calls this to start a connection drag.
	export function startConnect(e: PointerEvent, fromId: string) {
		e.stopPropagation();
		const vp = viewportXY(e.clientX, e.clientY);
		connecting = { fromId, screenX: vp.x, screenY: vp.y };
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	}

	export function startKeyboardConnect(fromId: string) {
		const p = nodePos[fromId];
		if (!p) return;
		connecting = {
			fromId,
			screenX: panX + (p.x + (p.w || NODE_W) / 2) * zoom,
			screenY: panY + (p.y + (p.h || NODE_H) / 2) * zoom
		};
		focusNode(fromId);
	}
</script>

<svelte:window onkeydown={e => { if (e.key === 'Escape') finishDrag(true); }} />

<!-- Graph canvas has keyboard node movement and a keyboard context menu. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	class="viewport"
	role="application"
	aria-label="Graph canvas"
	tabindex="0"
	bind:this={viewport}
	oncontextmenu={canvasMenu}
	onkeydown={canvasMenu}
	onpointerdown={onViewportPointerDown}
	onpointermove={onPointerMove}
	onpointerup={onPointerUp}
	onpointercancel={onPointerCancel}
	onwheel={onWheel}
	style:cursor={panning ? 'grabbing' : 'default'}
>
	<p id={nodeMovementHelpId} class="sr-only">
		Use Arrow keys to move a node 8 pixels. Hold Shift with an Arrow key to move it 32 pixels.
	</p>
	<!-- Edge SVG fills the viewport in screen coords — no transform needed -->
	<svg class="edges" aria-hidden="true">
		<!-- One arrowhead marker, color-inheriting via context-stroke so a
		     single marker definition works for every relationship type
		     instead of N markers in defs. SVG 2 feature; supported in
		     Chrome 119+ / Firefox 121+ / Safari 16.2+. Fallback renders
		     black, which is wrong but still visible. -->
		<defs>
			<marker
				id={arrowMarkerId}
				viewBox="0 0 10 10"
				refX="10"
				refY="5"
				markerWidth="6"
				markerHeight="6"
				orient="auto"
				markerUnits="strokeWidth"
			>
				<path d="M0,0 L10,5 L0,10 z" fill="context-stroke" />
			</marker>
		</defs>
		{#each screenEdges as edge (edge.id)}
			{@const isMystery = edge.mysteryMode === true}
			{@const isGhost = !isMystery && (edge.ghostMode === 'past' || edge.ghostMode === 'future')}
			{@const strokeColor = isMystery
				? 'var(--color-rel-mystery)'
				: edge.color}
			{@const strokeOpacity = isMystery
				? 0.2
				: isGhost
					? edge.ghostMode === 'past'
						? 0.40
						: 0.28
					: edge.dimmed
						? 0.1
						: 0.78}
			{@const strokeDash = isMystery
				? '2 4'
				: isGhost
					? edge.ghostMode === 'past'
						? '8 3'
						: '2 5'
					: (edge.dasharray ?? undefined)}
			{@const mx = (edge.x1 + edge.x2) / 2}
			<line
				data-graph-edge={edge.id}
				x1={edge.x1}
				y1={edge.y1}
				x2={edge.x2}
				y2={edge.y2}
				stroke={strokeColor}
				stroke-width={edge.width ?? 1.5}
				opacity={strokeOpacity}
				stroke-dasharray={strokeDash}
				marker-end={edge.arrow && !isMystery ? `url(#${arrowMarkerId})` : undefined}
				pointer-events="none"
			/>
			<!-- Invisible wider hit-area for right-click (edit) + left-click (jump).
			     Always rendered so the pointer-events layer doesn't depend on a
			     prop check in the loop. -->
			<!-- Edge hit-area is mouse-only (matches the right-click edit affordance);
			     SVG <line> isn't keyboard-focusable. Keyboard parity for jump-to-cause
			     can come from a node/edge menu later if needed. -->
			<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
			<line
				x1={edge.x1}
				y1={edge.y1}
				x2={edge.x2}
				y2={edge.y2}
				stroke="currentColor"
				stroke-width="10"
				stroke-opacity="0"
				pointer-events="stroke"
				class:edge-clickable={onEdgeClick != null && edge.clickable}
				oncontextmenu={(e) => onEdgeContextMenuHandler(e, edge.id)}
				onclick={(e) => onEdgeClickHandler(e, edge.id, edge.clickable)}
				onpointerdown={(e) => e.stopPropagation()}
			/>
			{#if showEdgeLabels && !isMystery && !isGhost}
				<text
					x={mx}
					y={edge.labelY - 5}
					fill="var(--color-text)"
						stroke="var(--color-desktop)" stroke-width="5" paint-order="stroke" stroke-linejoin="round"
						font-size="13" font-weight="550" text-anchor="middle" pointer-events="none"
						opacity={edge.dimmed ? '0.15' : '1'}
						font-family="var(--font-ui)">{edge.label}</text
				>
			{/if}
		{/each}
		{#if connecting && connectLineStart}
			<line
				x1={connectLineStart.x}
				y1={connectLineStart.y}
				x2={connecting.screenX}
				y2={connecting.screenY}
				stroke="var(--color-accent)"
				stroke-width="1.5"
				stroke-dasharray="5 3"
				stroke-opacity="0.6"
			/>
		{/if}
	</svg>

	{#if onEdgeClick || onEdgeContextMenu}
		{#each keyboardEdges as edge (edge.id)}
			<button
				type="button"
				class="edge-keyboard-action"
				style="left:{(edge.x1 + edge.x2) / 2 - 12}px; top:{(edge.y1 + edge.y2) / 2 - 12}px"
				aria-label={edge.mysteryMode ? 'Edit hidden relationship' : edgeLabel(edge)}
				onfocus={() => revealEdge(edge)}
				onclick={() => activateEdgeFromKeyboard(edge)}
				onkeydown={(e) => onEdgeKeyboardMenu(e, edge)}
			></button>
		{/each}
	{/if}

	<!-- Node canvas layer: pan/zoom applied here -->
	<div
		class="canvas"
		style:--canvas-zoom={zoom}
		style="transform: translate({panX}px,{panY}px) scale({zoom}); transform-origin: 0 0"
	>
		{#each nodes as node (node.id)}
			{@const p = nodePos[node.id]}
			{#if p}
				{@const nc = node.color ?? NODE_COLOR[node.type as keyof typeof NODE_COLOR] ?? 'var(--color-accent)'}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="node-shell"
					style="left:{p.x}px; top:{p.y}px; --nc:{nc}; --node-w:{NODE_W}px; --node-h:{NODE_H}px"
					onfocusin={() => {
						focusedNodeId = node.id;
						revealNode(p);
					}}
					onfocusout={(e) => {
						if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) focusedNodeId = null;
					}}
					onpointerenter={() => (hoveredNodeId = node.id)}
					onpointerleave={() => {
						if (draggingNode?.id !== node.id) hoveredNodeId = null;
					}}
				>
					<div
						class="node"
						data-entity-id={node.id}
						class:node-active={hoveredNodeId === node.id || focusedNodeId === node.id || draggingNode?.id === node.id}
						class:node-out-of-scope={dimmedNodes.has(node.id)}
						class:node-alias-member={node.aliasMember}
						onpointerdown={(e) => onNodePointerDown(e, node.id)}
						ondblclick={(e) => onNodeDblClick(e, node.id)}
						oncontextmenu={(e) => onNodeContextMenu(e, node.id)}
						onclick={(e) => {
							if (e.target === e.currentTarget && e.detail === 0) {
								if (connecting) completeKeyboardConnect(node.id);
								else onNodeOpen?.(node.id);
							}
						}}
						onkeydown={(e) => onNodeKeydown(e, node.id)}
						role="button"
						tabindex="0"
						aria-describedby={nodeMovementHelpId}
					>
						<span class="sr-only">Open</span>
						{#if node.avatar?.startsWith('data:image/')}
							<img src={node.avatar} alt="" draggable="false" width="30" height="30" />
						{/if}
						<span class="node-name" title={node.name}>{node.name}</span>
						<span class="node-type">{node.type}</span>
						{#if nodeBadge}
							<span class="gc-badge-host">
								{@render nodeBadge({
									id: node.id,
									hovered: hoveredNodeId === node.id,
									dragging: draggingNode?.id === node.id
								})}
							</span>
						{/if}
					</div>
					{#if nodeOverlay && (hoveredNodeId === node.id || focusedNodeId === node.id) && !draggingNode && !panning}
						<div class="gc-overlay-host gc-no-drag">
							{@render nodeOverlay({
								id: node.id,
								hovered: true,
								dragging: false
							})}
						</div>
					{/if}
				</div>
			{/if}
		{/each}
	</div>

	{#if nodes.length === 0 && emptyState}
		{@render emptyState()}
	{/if}
</div>

<style>
	.viewport {
		position: absolute;
		inset: 0;
		overflow: hidden;
		background-color: var(--color-desktop);
		background-image: radial-gradient(var(--grid-ink) 1px, transparent 1px);
		background-size: 20px 20px;
		touch-action: none;
		user-select: none;
	}

	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}

	.edges {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
	}

	/* WM3 Slice 5 (D5): edges the host wired for click-to-jump get a pointer
	   cursor so the otherwise-invisible interaction is discoverable. */
	.edge-clickable {
		cursor: pointer;
	}

	.edge-keyboard-action {
		position: absolute;
		z-index: 1;
		width: 24px;
		height: 24px;
		padding: 0;
		border: 0;
		border-radius: 50%;
		background: transparent;
		opacity: 0;
		pointer-events: none;
	}
	.edge-keyboard-action:focus-visible {
		opacity: 1;
		background: var(--color-surface-2);
		border: 2px solid var(--color-focus);
	}

	.canvas {
		position: absolute;
		width: 0;
		height: 0;
	}

	/* Keep the entity hue in the fill and border, not the text. Mix with
	   the surface so edges or overlapping nodes cannot obscure labels. */
	.node {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		width: var(--node-w); height: var(--node-h);
		padding: 5px 10px;
		column-gap: 7px;
		line-height: 1.25;
		background: color-mix(in srgb, var(--nc) 9%, var(--color-surface));
		border: 1.5px solid color-mix(in srgb, var(--nc) 68%, var(--color-border));
		border-radius: 9px;
		box-shadow: 0 3px 12px #05141622;
		cursor: grab;
		font-family: var(--font-ui);
		font-size: 13px;
		color: var(--color-text);
		white-space: nowrap;
	}

	.node-shell {
		position: absolute;
	}

	.node-active {
		border-color: var(--nc);
		background: color-mix(in srgb, var(--nc) 20%, var(--color-surface));
		box-shadow: 0 0 16px color-mix(in srgb, var(--nc) 30%, transparent);
	}

	.node-out-of-scope {
		background: var(--color-surface);
		color: var(--color-text-muted);
		box-shadow: none;
	}

	.node-alias-member {
		border-style: dashed;
	}

	.node:has(img) { grid-template-columns: 30px minmax(0, 1fr); }
	.node img { grid-row: 1 / 3; align-self: center; border-radius: 50%; pointer-events: none; }
	.node-name { overflow: hidden; text-overflow: ellipsis; font-weight: 650; color: var(--color-text); }
	.node-type { font-size: 11px; color: var(--color-text); }

	.gc-overlay-host {
		display: contents;
	}

	.gc-badge-host {
		display: contents;
	}
</style>