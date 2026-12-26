import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { createRawSnippet, tick, type Snippet } from 'svelte';
import GraphCanvas from '$lib/features/graph/GraphCanvas.svelte';

// WM3 Slice 5 — Codex P1. The edge hit-area <line> is rendered for EVERY edge
// (so right-click edit always works), and onEdgeClickHandler used to call
// onEdgeClick for any edge. That let a left-click on the invisible hit-line of
// a NON-clickable edge (e.g. a mystery caused_by edge, whose `clickable` is
// false) reach the host's jumpToCause and leak the hidden link's story-time.
// The handler now gates on `edge.clickable`. This pins that gate at the surface
// that owns it — independent of how StoryGraph/FocusedGraph derive `clickable`.

beforeEach(() => {
	cleanup();
	// jsdom has no ResizeObserver; GraphCanvas wires one on mount.
	globalThis.ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof ResizeObserver;
});

const nodes = [
	{ id: 'cause', type: 'Event', name: 'Cause' },
	{ id: 'effect', type: 'Event', name: 'Effect' },
	{ id: 'other', type: 'Event', name: 'Other' }
];

const initialPositions = {
	cause: { x: 0, y: 0, w: 120, h: 32 },
	effect: { x: 200, y: 0, w: 120, h: 32 },
	other: { x: 0, y: 200, w: 120, h: 32 }
};

function renderCanvas(
	onEdgeClick: (id: string) => void,
	onNodeOpen?: (id: string) => void,
	onNodePositionChange?: (id: string, position: { x: number; y: number }) => void,
	onEdgeContextMenu?: (id: string, x: number, y: number) => void,
	nodeOverlay?: Snippet<[{ id: string; hovered: boolean; dragging: boolean }]>,
	onConnect?: (fromId: string, toId: string, screenX: number, screenY: number) => void,
	onContextMenu?: (id: string, x: number, y: number) => void
) {
	return render(GraphCanvas, {
		props: {
			nodes,
			edges: [
				// Scoped, non-mystery caused_by → clickable.
				{ id: 'edge-clickable', fromId: 'effect', toId: 'cause', color: '#888', label: '', dimmed: false, clickable: true },
				// Same shape but clickable false (the mystery / unscoped case as
				// the host would compute it) → must NOT jump.
				{ id: 'edge-blocked', fromId: 'effect', toId: 'other', color: '#888', label: 'Blocked', dimmed: false, clickable: false },
				{ id: 'edge-mystery', fromId: 'cause', toId: 'other', color: '#888', label: 'Secret alliance', dimmed: false, mysteryMode: true },
				{ id: 'alias-pair', fromId: 'cause', toId: 'effect', color: '#888', label: 'Alias identity', dimmed: false }
			],
			dimmedNodes: new Set<string>(),
			initialPositions,
			onEdgeClick,
			onEdgeContextMenu,
			onContextMenu,
			onNodeOpen,
			onNodePositionChange,
			nodeOverlay,
			onConnect
		}
	});
}

describe('GraphCanvas edge click gate', () => {
	it.each([[200, 0], [0, 200], [150, 200]])('leaves space for both opposite labels at (%i, %i)', async (x, y) => {
		const { container } = render(GraphCanvas, { props: {
			nodes, dimmedNodes: new Set<string>(),
			initialPositions: { ...initialPositions, effect: { ...initialPositions.effect, x, y } },
			edges: [
				{ id: 'a', fromId: 'cause', toId: 'effect', label: 'Knows', color: '#888', dimmed: false },
				{ id: 'b', fromId: 'effect', toId: 'cause', label: 'Suspects', color: '#888', dimmed: false }
			]
		} });
		await tick();
		const labels = Array.from(container.querySelectorAll('svg text'));
		expect(labels.map(el => el.textContent)).toEqual(['Knows', 'Suspects']);
		const [a, b] = labels.map(el => Number(el.getAttribute('y')));
		expect(Math.abs(a - b)).toBeGreaterThanOrEqual(18); // 13px type plus the 5px outline
	});

	it('separates opposite links and keeps each hit area on its own line', async () => {
		const { container } = renderCanvas(vi.fn());
		await tick();
		const line = (id: string) => container.querySelector(`[data-graph-edge="${id}"]`)!;
		const forward = line('edge-clickable');
		const reverse = line('alias-pair');
		expect(forward.getAttribute('x1')).toBe(reverse.getAttribute('x2'));
		expect(forward.getAttribute('x2')).toBe(reverse.getAttribute('x1'));
		expect(forward.getAttribute('y1')).not.toBe(reverse.getAttribute('y2'));
		for (const edge of [forward, reverse]) {
			for (const coord of ['x1', 'x2', 'y1', 'y2']) {
				expect(edge.nextElementSibling).toHaveAttribute(coord, edge.getAttribute(coord));
			}
		}
	});

	it('reuses unrelated edges and indexed names while dragging one card', async () => {
		const count = 12;
		let names = 0;
		let projections = 0;
		const cards = Array.from({ length: count }, (_, i) => ({
			id: String(i), type: 'Event', get name() { if (i !== 0) names++; return `Card ${i}`; }
		}));
		const edges = cards.flatMap(({ id }, i) => [1, 2, 3].map(step => ({
			id: `${id}-${step}`, fromId: id, toId: String((i + step) % count),
			get color() { projections++; return '#888'; }, label: 'Link', dimmed: false, clickable: true
		})));
		const moved = vi.fn();
		const { container } = render(GraphCanvas, {
			props: { nodes: cards, edges, dimmedNodes: new Set<string>(), initialPositions: {},
				onEdgeClick: vi.fn(), onNodePositionChange: moved }
		});
		await tick();
		const card = container.querySelector<HTMLElement>('[data-entity-id="0"]')!;
		card.setPointerCapture = vi.fn();
		const incident = container.querySelector('[data-graph-edge="0-1"]')!;
		const other = container.querySelector('[data-graph-edge="1-1"]')!;
		const before = incident.getAttribute('x1');
		const unchanged = other.outerHTML;
		await fireEvent.pointerDown(card, { pointerId: 1, clientX: 10, clientY: 10 });
		expect(projections).toBeGreaterThanOrEqual(edges.length);
		names = projections = 0;
		for (let i = 1; i <= 10; i++) await fireEvent.pointerMove(card, { pointerId: 1, clientX: 10 + i, clientY: 10 + i });
		expect(names).toBe(0);
		await fireEvent.pointerUp(card, { pointerId: 1 });
		expect(moved).toHaveBeenCalledWith('0', expect.objectContaining({ x: 110, y: 110 }));
		expect(Number(incident.getAttribute('x1'))).toBeCloseTo(Number(before) + 10);
		expect(other.outerHTML).toBe(unchanged);
		// Three incoming and three outgoing links per move.
		expect(projections).toBeLessThanOrEqual(60);
	});

	it('left-clicking a non-clickable edge hit-area does NOT fire onEdgeClick', async () => {
		const onEdgeClick = vi.fn();
		const { container } = renderCanvas(onEdgeClick);
		await tick();

		// Hit-area lines are the interactive ones (pointer-events="stroke").
		const hitAreas = Array.from(
			container.querySelectorAll('line[pointer-events="stroke"]')
		) as SVGLineElement[];
		expect(hitAreas.length).toBe(4); // every visual edge retains a pointer hit-area

		// Click every hit-area. Only the clickable edge may reach onEdgeClick.
		for (const line of hitAreas) await fireEvent.click(line);

		expect(onEdgeClick).toHaveBeenCalledTimes(1);
		expect(onEdgeClick).toHaveBeenCalledWith('edge-clickable');
		expect(onEdgeClick).not.toHaveBeenCalledWith('edge-blocked');
	});

	it('the clickable edge carries the edge-clickable cursor class, the blocked one does not', async () => {
		const onEdgeClick = vi.fn();
		const { container } = renderCanvas(onEdgeClick);
		await tick();

		const clickable = container.querySelectorAll('line.edge-clickable');
		expect(clickable.length).toBe(1);
	});

	it('opens and moves graph nodes from the keyboard', async () => {
		const onNodeOpen = vi.fn();
		const onNodePositionChange = vi.fn();
		const { container } = renderCanvas(vi.fn(), onNodeOpen, onNodePositionChange);
		await tick();
		const node = container.querySelector('[data-entity-id="cause"]') as HTMLElement;

		await fireEvent.keyDown(node, { key: 'Enter' });
		await fireEvent.keyDown(node, { key: 'ArrowRight' });

		expect(onNodeOpen).toHaveBeenCalledWith('cause');
		expect(onNodePositionChange).toHaveBeenCalledWith(
			'cause',
			expect.objectContaining({ x: 8, y: 0 })
		);
		const description = document.getElementById(node.getAttribute('aria-describedby')!);
		expect(description).toHaveTextContent(/Arrow keys to move.*Hold Shift/i);
	});

	it('opens graph nodes from synthesized accessibility clicks only', async () => {
		const onNodeOpen = vi.fn();
		const { container } = renderCanvas(vi.fn(), onNodeOpen);
		await tick();
		const node = container.querySelector('[data-entity-id="cause"]') as HTMLElement;

		node.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
		node.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));

		expect(onNodeOpen).toHaveBeenCalledOnce();
	});

	it('ignores synthesized clicks bubbled from node controls', async () => {
		const onNodeOpen = vi.fn();
		const { container } = renderCanvas(vi.fn(), onNodeOpen);
		await tick();
		const node = container.querySelector('[data-entity-id="cause"]') as HTMLElement;
		const control = node.appendChild(document.createElement('button'));

		control.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));

		expect(onNodeOpen).not.toHaveBeenCalled();
	});

	function bounds(node: HTMLElement) {
		const shell = node.parentElement!;
		const transform = shell.parentElement!.style.transform;
		const [x, y, zoom] = transform.match(/-?[\d.]+(?:e[+-]?\d+)?/gi)!.map(Number);
		const left = x + parseFloat(shell.style.left) * zoom;
		const top = y + parseFloat(shell.style.top) * zoom;
		return { left, top, right: left + 142 * zoom, bottom: top + 42 * zoom, zoom };
	}

	function expectInside(box: ReturnType<typeof bounds>) {
		expect(box.left).toBeGreaterThanOrEqual(-0.001);
		expect(box.top).toBeGreaterThanOrEqual(-0.001);
		expect(box.right).toBeLessThanOrEqual(240.001);
		expect(box.bottom).toBeLessThanOrEqual(160.001);
	}

	async function cardViewport() {
		const view = renderCanvas(vi.fn(), undefined, vi.fn());
		const viewport = view.getByRole('application');
		Object.defineProperties(viewport, { clientWidth: { value: 240 }, clientHeight: { value: 160 } });
		viewport.getBoundingClientRect = () => new DOMRect(0, 0, 240, 160);
		await tick();
		view.component.refit();
		await tick();
		const node = view.container.querySelector<HTMLElement>('[data-entity-id="cause"]')!;
		return { node, component: view.component };
	}

	it('pans to keep a keyboard-moved node visible', async () => {
		const { node, component } = await cardViewport();
		const { left, zoom } = bounds(node);
		component.reseed({ cause: { ...initialPositions.cause, x: (1 - left) / zoom } }, { fit: false });
		await tick();
		node.focus();
		await tick();
		expect(bounds(node).left).toBeCloseTo(1);
		const before = parseFloat(node.parentElement!.style.left);
		await fireEvent.keyDown(node, { key: 'ArrowLeft', shiftKey: true });
		expect(parseFloat(node.parentElement!.style.left)).toBeCloseTo(before - 32);
		expectInside(bounds(node));
		expect(node).toHaveFocus();
	});

	it('pans an off-screen node into view on focus', async () => {
		const { node, component } = await cardViewport();
		component.reseed({ cause: { ...initialPositions.cause, x: 2000, y: 2000 } }, { fit: false });
		await tick();
		expect(bounds(node).left).toBeGreaterThan(240);
		expect(bounds(node).top).toBeGreaterThan(160);
		node.focus();
		await tick();
		expectInside(bounds(node));
		expect(node).toHaveFocus();
	});

	it('restores focus to a node by id', async () => {
		const view = renderCanvas(vi.fn());
		await tick();

		view.component.focusNode('effect');

		expect(view.container.querySelector('[data-entity-id="effect"]')).toHaveFocus();

		view.component.focusNode('removed');
		expect(view.getByRole('application')).toHaveFocus();
	});

	it('renders node actions while the node owns keyboard focus', async () => {
		const nodeOverlay = createRawSnippet<[{ id: string; hovered: boolean; dragging: boolean }]>(() => ({
			render: () => '<button aria-label="Node action">Action</button>'
		}));
		const view = renderCanvas(vi.fn(), undefined, undefined, undefined, nodeOverlay);
		await tick();

		(view.container.querySelector('[data-entity-id="cause"]') as HTMLElement).focus();
		await tick();

		const action = view.getByRole('button', { name: 'Node action' });
		expect(action).toBeInTheDocument();
		expect(view.container.querySelector('[data-entity-id="cause"]')).not.toContainElement(action);
	});

	it('completes keyboard-started connections on node activation', async () => {
		const onConnect = vi.fn();
		const view = renderCanvas(vi.fn(), undefined, undefined, undefined, undefined, onConnect);
		await tick();

		view.component.startKeyboardConnect('cause');
		await fireEvent.keyDown(
			view.container.querySelector('[data-entity-id="effect"]') as HTMLElement,
			{ key: 'Enter' }
		);

		expect(onConnect).toHaveBeenCalledWith('cause', 'effect', expect.any(Number), expect.any(Number));
	});

	it('cancels keyboard connection mode with Escape', async () => {
		const onConnect = vi.fn();
		const onNodeOpen = vi.fn();
		const view = renderCanvas(vi.fn(), onNodeOpen, undefined, undefined, undefined, onConnect);
		await tick();
		const source = view.container.querySelector('[data-entity-id="cause"]') as HTMLElement;
		const target = view.container.querySelector('[data-entity-id="effect"]') as HTMLElement;

		view.component.startKeyboardConnect('cause');
		expect(source).toHaveFocus();
		await fireEvent.keyDown(source, { key: 'Escape' });
		await fireEvent.keyDown(target, { key: 'Enter' });

		expect(onConnect).not.toHaveBeenCalled();
		expect(onNodeOpen).toHaveBeenCalledWith('effect');
	});

	it('cancels keyboard connection mode before opening a node menu', async () => {
		const onConnect = vi.fn();
		const onNodeOpen = vi.fn();
		const onContextMenu = vi.fn();
		const view = renderCanvas(vi.fn(), onNodeOpen, undefined, undefined, undefined, onConnect, onContextMenu);
		await tick();
		const target = view.container.querySelector('[data-entity-id="effect"]') as HTMLElement;

		view.component.startKeyboardConnect('cause');
		await fireEvent.keyDown(target, { key: 'ContextMenu' });
		await fireEvent.keyDown(target, { key: 'Enter' });

		expect(onContextMenu).toHaveBeenCalledWith('effect', expect.any(Number), expect.any(Number));
		expect(onConnect).not.toHaveBeenCalled();
		expect(onNodeOpen).toHaveBeenCalledWith('effect');
	});

	it('keeps source activation inside keyboard connection mode', async () => {
		const onConnect = vi.fn();
		const onNodeOpen = vi.fn();
		const view = renderCanvas(vi.fn(), onNodeOpen, undefined, undefined, undefined, onConnect);
		await tick();
		const source = view.container.querySelector('[data-entity-id="cause"]') as HTMLElement;

		view.component.startKeyboardConnect('cause');
		await fireEvent.keyDown(source, { key: 'Enter' });

		expect(onConnect).not.toHaveBeenCalled();
		expect(onNodeOpen).not.toHaveBeenCalled();
	});

	it('leaves reserved modified Arrow shortcuts to the browser', async () => {
		const onNodePositionChange = vi.fn();
		const { container } = renderCanvas(vi.fn(), undefined, onNodePositionChange);
		await tick();
		const node = container.querySelector('[data-entity-id="cause"]') as HTMLElement;

		for (const modifier of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
			const event = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true, ...modifier });
			node.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		expect(onNodePositionChange).not.toHaveBeenCalled();
	});

	it('exposes edge actions in the keyboard tab order', async () => {
		const onEdgeClick = vi.fn();
		const { container } = renderCanvas(onEdgeClick);
		await tick();
		const actions = container.querySelectorAll<HTMLButtonElement>('.edge-keyboard-action');

		expect(actions.length).toBe(1);
		await fireEvent.click(actions[0]);
		expect(onEdgeClick).toHaveBeenCalledWith('edge-clickable');
	});

	it('cancels keyboard connections before edge actions', async () => {
		const onEdgeClick = vi.fn();
		const onEdgeContextMenu = vi.fn();
		const onNodeOpen = vi.fn();
		const onConnect = vi.fn();
		const view = renderCanvas(onEdgeClick, onNodeOpen, undefined, onEdgeContextMenu, undefined, onConnect);
		await tick();
		const action = view.container.querySelector<HTMLButtonElement>('.edge-keyboard-action')!;
		const target = view.container.querySelector('[data-entity-id="other"]') as HTMLElement;

		view.component.startKeyboardConnect('cause');
		await fireEvent.keyDown(action, { key: 'ContextMenu' });
		await fireEvent.keyDown(target, { key: 'Enter' });
		view.component.startKeyboardConnect('cause');
		await fireEvent.click(action);
		await fireEvent.keyDown(target, { key: 'Enter' });

		expect(onEdgeContextMenu).toHaveBeenCalled();
		expect(onEdgeClick).toHaveBeenCalledWith('edge-clickable');
		expect(onConnect).not.toHaveBeenCalled();
		expect(onNodeOpen).toHaveBeenCalledTimes(2);
	});

	it('pans an off-screen edge action into view on focus', async () => {
		const { container } = renderCanvas(vi.fn());
		const viewport = container.querySelector('.viewport') as HTMLElement;
		Object.defineProperties(viewport, {
			clientWidth: { value: 160, configurable: true },
			clientHeight: { value: 120, configurable: true }
		});
		await tick();
		await Promise.resolve();
		await tick();
		const action = container.querySelector<HTMLButtonElement>('.edge-keyboard-action')!;
		const before = action.style.left;
		Object.defineProperties(viewport, {
			clientWidth: { value: 40, configurable: true },
			clientHeight: { value: 40, configurable: true }
		});

		action.focus();
		await tick();

		expect(action.style.left).not.toBe(before);
		expect(action).toHaveFocus();
		for (const value of [action.style.left, action.style.top]) {
			expect(parseFloat(value)).toBeGreaterThanOrEqual(0);
			expect(parseFloat(value) + 24).toBeLessThanOrEqual(40);
		}
	});

	it('exposes mystery context actions without revealing details', async () => {
		const onEdgeContextMenu = vi.fn();
		const { container } = renderCanvas(vi.fn(), undefined, undefined, onEdgeContextMenu);
		await tick();
		const actions = [...container.querySelectorAll<HTMLButtonElement>('.edge-keyboard-action')];

		expect(actions).toHaveLength(3);
		expect(actions.map((action) => action.getAttribute('aria-label')).join(' ')).not.toMatch(/Secret|Alias/);
		expect(actions.some((action) => action.getAttribute('aria-label') === 'Edit hidden relationship')).toBe(true);
		await fireEvent.click(actions.find((action) => action.getAttribute('aria-label')?.startsWith('Blocked'))!);
		expect(onEdgeContextMenu).toHaveBeenCalledWith('edge-blocked', expect.any(Number), expect.any(Number));
	});
});
