<script lang="ts">
	// WM3 Slice A — freeform brush authoring layer.
	//
	// Sibling of PixiBrushLayer (grid cell painting, kept first-class per amendment
	// §3). This layer is the FREEFORM brush: it records a continuous, un-snapped
	// pointer path and emits ONE paint_stroke event per gesture — a generalization
	// of paint_cells (a grid cell is a quantized stroke). No cellAtPoint snap.
	//
	// Path points are normalized [0,1] of the map extent (same convention as
	// placements + the projection fold). One gesture = one event = one stroke =
	// one undo (command_id). Optimistic: the returned row appends to the event
	// stream, the projection fold emits it in RenderedState.strokes, and
	// PixiArtLayer rasterizes it on the next tick.

	import { getContext, onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { PIXI_STAGE_CONTEXT, MAP_LAYER_Z, type PixiStageContext } from './pixi-context.js';
	import { useMap } from './map-session.svelte.js';
	const currentMap = useMap();
	const mapEventsStore = $derived(currentMap().events);
	import { playhead } from '$lib/features/timeline/playhead-store.js';
	import { STROKE_MAX_POINTS, type StrokeMode, type StrokeStampParams } from './projection.js';
	import { downsample } from './stroke-geometry.js';
	import type { WorldMap } from './types.js';

	type PixiModule = typeof import('pixi.js');
	type PixiContainer = import('pixi.js').Container;
	type PixiGraphics = import('pixi.js').Graphics;
	type FederatedPointerEvent = import('pixi.js').FederatedPointerEvent;

	let {
		active = false,
		activeMap = null,
		mode = 'fill',
		textureKey = 'Grass',
		brushSize = 0.04,
		softness = 0.5,
		stamp = undefined,
		layerId = null,
		onStrokeComplete = undefined,
		onError = undefined
	}: {
		active?: boolean;
		activeMap?: WorldMap | null;
		mode?: StrokeMode;
		textureKey?: string;
		brushSize?: number;
		softness?: number;
		stamp?: StrokeStampParams;
		// Slice B — target art layer (world_maps.art_layers_jsonb id); null =
		// the implicit base art layer.
		layerId?: string | null;
		onStrokeComplete?: (mapId: string, tPosition: number) => void;
		// F17 — the layer has no UI of its own; a rejected/dropped gesture would
		// otherwise vanish with only a console.error. Surface it to the parent.
		onError?: (message: string) => void;
	} = $props();

	const stageCtx = getContext<PixiStageContext>(PIXI_STAGE_CONTEXT);

	let PIXI = $state<PixiModule | null>(null);
	let layer: PixiContainer | null = null;
	let previewGraphics: PixiGraphics | null = null;

	let painting = false;
	let strokeId: string | null = null;
	// Pointer that owns the in-flight gesture (codex P2). On a multi-touch /
	// multi-pen device a second pointerdown is ignored, but its move/up events
	// reach the same stage handlers — without this guard they'd append the second
	// pointer's coords to the first's path and commit the stroke prematurely when
	// the second pointer lifts. null when idle.
	let activePointerId: number | null = null;
	// Map the gesture began on (codex P2). A map switch mid-drag (toolbar
	// switcher, auto-cycle) changes the activeMap prop before the $effect cleanup
	// commits the in-flight stroke; without this snapshot commitStroke would
	// persist the old map's points onto the newly-active map. null when idle.
	let gestureMapId: string | null = null;
	let gestureTPosition = 0;
	let gestureOrder: string | undefined;
	// Recorded path in normalized [0,1] coords.
	let points: Array<{ x: number; y: number }> = [];

	// F12: bound the cost of capture/preview on high-rate pointers (120-240Hz).
	// MIN_SAMPLE_DIST_SQ drops samples closer than ~0.0015 of the map extent to
	// the previous point — fewer points means the O(n) full-polyline redraw runs
	// far less often (and the committed payload is smaller). The preview redraw
	// is additionally coalesced to one per animation frame.
	const MIN_SAMPLE_DIST_SQ = 0.0015 * 0.0015;
	let previewRaf = 0;
	function schedulePreview(): void {
		if (previewRaf) return;
		previewRaf = requestAnimationFrame(() => {
			previewRaf = 0;
			drawPreview();
		});
	}
	function cancelScheduledPreview(): void {
		if (previewRaf) {
			cancelAnimationFrame(previewRaf);
			previewRaf = 0;
		}
	}

	let stagePointerDown: ((e: FederatedPointerEvent) => void) | null = null;
	let stagePointerMove: ((e: FederatedPointerEvent) => void) | null = null;
	let stagePointerUp: ((e: FederatedPointerEvent) => void) | null = null;
	let stagePointerCancel: ((e: FederatedPointerEvent) => void) | null = null;

	onMount(() => {
		let cancelled = false;
		(async () => {
			const mod = await import('pixi.js');
			if (cancelled) return;
			PIXI = mod;
		})();
		return () => {
			cancelled = true;
		};
	});

	function localToNorm(localX: number, localY: number): { x: number; y: number } | null {
		if (!activeMap?.width || !activeMap?.height) return null;
		const x = localX / activeMap.width;
		const y = localY / activeMap.height;
		if (x < 0 || x > 1 || y < 0 || y > 1) return null;
		return { x, y };
	}

	function resetGesture(): void {
		painting = false;
		strokeId = null;
		activePointerId = null;
		gestureMapId = null;
		points = [];
		cancelScheduledPreview();
		if (previewGraphics) previewGraphics.clear();
	}

	function drawPreview(): void {
		if (!previewGraphics || !activeMap?.width || !activeMap?.height || points.length === 0) return;
		const w = activeMap.width;
		const h = activeMap.height;
		previewGraphics.clear();
		const px = points.map((p) => ({ x: p.x * w, y: p.y * h }));
		previewGraphics.moveTo(px[0].x, px[0].y);
		for (let i = 1; i < px.length; i++) previewGraphics.lineTo(px[i].x, px[i].y);
		previewGraphics.stroke({
			width: Math.max(1, brushSize * Math.min(w, h)),
			color: 0xffffff,
			alpha: 0.35,
			cap: 'round',
			join: 'round'
		});
	}

	function commitStroke(): void {
		if (!activeMap || !strokeId || points.length === 0) {
			resetGesture();
			return;
		}
		// codex P2: if the active map changed since the gesture began (a switch
		// mid-drag), discard rather than persist the old map's points onto the new
		// map. A normal in-place drag has gestureMapId === activeMap.id.
		if (gestureMapId !== null && gestureMapId !== activeMap.id) {
			resetGesture();
			return;
		}
		const mapId = activeMap.id;
		const tPosition = gestureTPosition;
		const localStrokeId = strokeId;
		// Cap to the server limit — drop excess rather than 400 (a long drag can
		// exceed STROKE_MAX_POINTS; downsampling preserves the gesture shape).
		const path = points.length > STROKE_MAX_POINTS ? downsample(points, STROKE_MAX_POINTS) : points;
		// Erase strokes carry no material (Slice C): textureKey/stamp are
		// rejected by the validator for mode='erase'.
		const payload = {
			path,
			brushSize,
			softness,
			mode,
			...(mode === 'erase' ? {} : { textureKey }),
			...(mode === 'stamp' && stamp ? { stamp } : {}),
			...(layerId ? { layerId } : {})
		};
		resetGesture();

		void (async () => {
			try {
				await mapEventsStore.create(mapId, {
					tPosition,
					kind: 'paint_stroke',
					payloadJsonb: payload,
					commandId: localStrokeId
				}, gestureOrder);
				onStrokeComplete?.(mapId, tPosition);
			} catch (err) {
				// F17: don't swallow — the preview is already cleared, so a silent
				// drop looks like the brush did nothing. Surface to the parent.
				console.error('paint_stroke commit failed; gesture dropped', err);
				onError?.(err instanceof Error ? err.message : 'Stroke failed to save');
			}
		})();
	}

	$effect(() => {
		const viewport = stageCtx.viewport;
		if (!PIXI || !viewport) return;
		if (!active) return;

		stagePointerDown = (e: FederatedPointerEvent) => {
			if (e.button !== 0) return;
			if (painting) return; // first-pointer-wins (mirror PixiBrushLayer)
			const local = e.getLocalPosition(viewport);
			const n = localToNorm(local.x, local.y);
			if (!n) return;
			painting = true;
			activePointerId = e.pointerId;
			gestureMapId = activeMap?.id ?? null;
			gestureTPosition = get(playhead) ?? 0;
			gestureOrder = mapEventsStore.actOrder;
			strokeId = crypto.randomUUID();
			points = [n];
			drawPreview();
		};
		stagePointerMove = (e: FederatedPointerEvent) => {
			if (!painting) return;
			if (e.pointerId !== activePointerId) return; // ignore other pointers' moves
			const local = e.getLocalPosition(viewport);
			const n = localToNorm(local.x, local.y);
			if (!n) return; // off-map: don't record, don't commit (drag-back allowed)
			// F12: skip samples too close to the last recorded point.
			const last = points[points.length - 1];
			if (last) {
				const dx = n.x - last.x;
				const dy = n.y - last.y;
				if (dx * dx + dy * dy < MIN_SAMPLE_DIST_SQ) return;
			}
			points.push(n);
			schedulePreview();
		};
		stagePointerUp = (e: FederatedPointerEvent) => {
			if (!painting) return;
			if (e.pointerId !== activePointerId) return; // only the owning pointer commits
			commitStroke();
		};
		stagePointerCancel = (e: FederatedPointerEvent) => {
			// codex P2: touch/pen gestures can end with pointercancel (palm
			// rejection, OS scroll takeover) instead of pointerup. Without this the
			// gesture would stay `painting` forever — every later pointerdown
			// ignored and pan-on-drag paused until the layer deactivates. Discard
			// the owning pointer's aborted gesture (a cancel is not a commit).
			if (!painting) return;
			if (e.pointerId !== activePointerId) return;
			resetGesture();
		};

		viewport.eventMode = 'static';
		// Suspend pan-on-drag while painting (same reason as PixiBrushLayer).
		const dragPlugin = viewport as unknown as {
			plugins?: { pause(name: string): void; resume(name: string): void };
		};
		dragPlugin.plugins?.pause('drag');

		if (!layer) {
			layer = new PIXI.Container();
			layer.zIndex = MAP_LAYER_Z.art + 1; // preview sits just over committed art
			viewport.addChild(layer);
		}
		if (!previewGraphics) {
			previewGraphics = new PIXI.Graphics();
			layer.addChild(previewGraphics);
		}

		viewport.on('pointerdown', stagePointerDown);
		viewport.on('pointermove', stagePointerMove);
		viewport.on('pointerup', stagePointerUp);
		viewport.on('pointerupoutside', stagePointerUp);
		viewport.on('pointercancel', stagePointerCancel);

		return () => {
			dragPlugin.plugins?.resume('drag');
			// F17: deactivation mid-drag (tool switch, dataLoading toggling) used to
			// discard a complete in-flight gesture silently. Commit a real drag
			// (>1 point) so the user's work is preserved rather than lost without a
			// trace; a single-point tap is noise and is dropped. (commitStroke
			// resets gesture state internally.)
			if (painting && strokeId && points.length > 1) commitStroke();
			else resetGesture();
			try {
				if (stagePointerDown) viewport.off('pointerdown', stagePointerDown);
				if (stagePointerMove) viewport.off('pointermove', stagePointerMove);
				if (stagePointerUp) {
					viewport.off('pointerup', stagePointerUp);
					viewport.off('pointerupoutside', stagePointerUp);
				}
				if (stagePointerCancel) viewport.off('pointercancel', stagePointerCancel);
			} catch (_) {
				/* viewport torn down */
			}
			stagePointerDown = null;
			stagePointerMove = null;
			stagePointerUp = null;
			stagePointerCancel = null;
		};
	});

	onDestroy(() => {
		cancelScheduledPreview();
		const viewport = stageCtx.viewport;
		try {
			if (viewport && stagePointerDown) viewport.off('pointerdown', stagePointerDown);
			if (viewport && stagePointerMove) viewport.off('pointermove', stagePointerMove);
			if (viewport && stagePointerUp) {
				viewport.off('pointerup', stagePointerUp);
				viewport.off('pointerupoutside', stagePointerUp);
			}
			if (viewport && stagePointerCancel) viewport.off('pointercancel', stagePointerCancel);
		} catch (_) {
			/* viewport torn down */
		}
		if (layer) {
			try {
				layer.destroy({ children: true });
			} catch (_) {
				/* parent app destroyed first */
			}
			layer = null;
		}
	});
</script>
