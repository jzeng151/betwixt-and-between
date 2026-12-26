<!--
  IntervalRow — one entity's row of IntervalBars for TimelineV2.

  Renders all intervals for one entity as positioned bars across the track.
  Each bar has invisible left/right edge-resize handles (pointer events).
  Live preview during resize via local `resizing` state; final PATCH sends FK
  references resolved from the snapped float position.
-->

<script lang="ts">
	import { trackWrite } from '$lib/stores/pending-writes.js';
	import { watchResizeInterruption } from './resize-interruption.js';
	import { onDestroy, tick } from 'svelte';
	import ContextMenu from '$lib/os/ContextMenu.svelte';
	import { sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';
	import IntervalBar from '$lib/features/timeline/IntervalBar.svelte';
	import { tooltip } from '$lib/actions/tooltip.js';
	import {
		smartSnap,
		positionToStartFKs,
		positionToEndFKs
	} from '$lib/features/timeline/timeline-helpers.js';
	import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
	import { playhead } from '$lib/features/timeline/playhead-store.js';
	import type { Entity } from '$lib/stores/entities.js';
	import type { Interval } from '$lib/features/timeline/intervals-store.js';

	interface Props {
		entity: Entity;
		intervals: Interval[];
		idx: number;
		trackWidthPx: number;
		actCount: number;
		acts: Entity[];
		scenesByActId: Map<string, Entity[]>;
		colorFor: (entity: Entity, idx: number) => string;
		dataNoteSnippet: (entity: Entity) => string | null;
		tooltipFor: (entity: Entity, interval: Interval) => string;
		/** Story-time → cumulative track fraction (accounts for per-act weights). */
		posToFrac: (pos: number) => number;
		/** Inverse of posToFrac, for converting drag pixels back to story-time. */
		fracToPos: (frac: number) => number;
		/** Pixel width spanning [start, end) at the current track width. */
		pxForRange: (start: number, end: number) => number;
		onLockAcquire: () => void;
		onLockRelease: () => void;
		onError: (msg: string) => void;
		/** Click on a bar (not on a resize handle) selects the interval's
		 *  entity for the Timeline side panel. (D2/2B-i) */
		onSelect?: (entityId: string, intervalId: string) => void;
	}
	let {
		entity,
		intervals,
		idx,
		trackWidthPx,
		actCount,
		acts,
		scenesByActId,
		colorFor,
		dataNoteSnippet,
		tooltipFor,
		posToFrac,
		fracToPos,
		pxForRange,
		onLockAcquire,
		onLockRelease,
		onError,
		onSelect
	}: Props = $props();

	let rowEl: HTMLDivElement | null = $state(null);

	// Timeline supplies ranges in start order. Inside an overlapping group,
	// touching handles need separate lanes. Adjacent groups still share a row.
	const layout = $derived.by(() => {
		const slots = new Map<string, { lane: number; ends: number[] }>();
		let ends: number[] = [];
		let height = 56;
		for (const iv of intervals) {
			if (ends.every(end => end <= iv.startPosition)) ends = [];
			const free = ends.findIndex(end => end < iv.startPosition);
			const lane = free < 0 ? ends.length : free;
			ends[lane] = iv.endPosition;
			slots.set(iv.id, { lane, ends });
			height = Math.max(height, 18 * ends.length);
		}
		return { slots, height };
	});

	function describeRange(iv: Interval) {
		const slot = layout.slots.get(iv.id)!;
		const depth = slot.ends.length;
		const description = tooltipFor(entity, iv);
		return depth > 1
			? description.replace(/^[^\n]*/, line => `${line} · range ${slot.lane + 1} of ${depth}`)
			: description;
	}

	let menu = $state<{ id: string; x: number; y: number } | null>(null);
	const menuRange = $derived(menu && intervals.find(iv => iv.id === menu?.id));
	const menuLabel = $derived(menuRange && describeRange(menuRange).split('\n', 1)[0]);

	function openMenu(event: MouseEvent | KeyboardEvent, id: string) {
		if (event instanceof KeyboardEvent && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
		event.preventDefault();
		const bar = (event.currentTarget as HTMLElement).querySelector<SVGElement>('.bar-activate')!;
		bar.focus();
		const rect = bar.getBoundingClientRect();
		menu = { id, x: event instanceof MouseEvent ? event.clientX : rect.left,
			y: event instanceof MouseEvent ? event.clientY : rect.bottom };
	}

	async function deleteRange() {
		if (!menu || !menuLabel || !window.confirm(`Delete this timeline range?\n${menuLabel}\nThe entry itself will stay.`)) return;
		const { id } = menu;
		const index = intervals.findIndex(iv => iv.id === id);
		if (index < 0) return;
		const next = intervals[index + 1] ?? intervals[index - 1];
		try {
			await intervalsStore.deleteInterval(id);
			if (next && document.activeElement === document.body) await focusInterval(next.id);
		} catch {
			onError('Could not confirm the range was deleted. Refresh the timeline to check it.');
		}
	}

	// Live resize preview state; null when not resizing.
	type ResizeState = {
		intervalId: string;
		edge: 'start' | 'end';
		previewStart: number;
		previewEnd: number;
	};
	let resizing: ResizeState | null = $state(null);
	const keyboardResizes = new Map<string, {
		start: number;
		end: number;
		writing: boolean;
		queuedPatch: Parameters<typeof intervalsStore.updateInterval>[1] | null;
		last: Promise<void>;
	}>();
	let keyboardResizeAria = $state<Record<string, { start: number; end: number }>>({});
	const splittingIntervals = new Set<string>();
	async function splitInterval(iv: Interval, fraction: number, origin: Element) {
		if (splittingIntervals.size > 0 || keyboardResizes.size > 0 || resizing || translating) return;
		splittingIntervals.add(iv.id);
		const focusOwner = document.activeElement === origin ? origin : null;
		try {
			const pending = keyboardResizes.get(iv.id);
			if (pending) await pending.last;
			const start = pending?.start ?? iv.startPosition;
			const end = pending?.end ?? iv.endPosition;
			const atPosition = fracToPos(posToFrac(start) + fraction * (
				posToFrac(end) - posToFrac(start)
			));
			await intervalsStore.splitIntervalAt(iv.id, atPosition);
			if (focusOwner && (document.activeElement === focusOwner || document.activeElement === document.body)) {
				await focusInterval(iv.id);
			}
		} catch (err) {
			onError((err as Error).message);
		} finally {
			splittingIntervals.delete(iv.id);
		}
	}

	/* Local translate state — drag the bar body to shift it temporally
	   without changing duration (T5). The `moved` flag (4px threshold)
	   distinguishes drag from click so onSelect still fires for taps. */
	type TranslateState = {
		intervalId: string;
		startX: number;
		originalStart: number;
		originalEnd: number;
		previewStart: number;
		previewEnd: number;
		moved: boolean;
	};
	let translating: TranslateState | null = $state(null);
	const TRANSLATE_THRESHOLD = 4;

	function sceneCountFor(actIdx: number): number {
		const act = acts[actIdx];
		if (!act) return 0;
		return scenesByActId.get(act.id)?.length ?? 0;
	}

	function storyStops(): number[] {
		const stops = new Set<number>([0]);
		for (let actIdx = 0; actIdx < actCount; actIdx++) {
			for (let step = 1; step < 10; step++) stops.add(actIdx + step / 10);
			const count = sceneCountFor(actIdx);
			if (count > 1) {
				for (let sceneIdx = 1; sceneIdx < count; sceneIdx++) {
					stops.add(actIdx + sceneIdx / count);
				}
			}
			stops.add(actIdx + 1);
		}
		return [...stops].sort((a, b) => a - b);
	}

	function rebaseQueuedPosition(serverPosition: number, sentPosition: number, queuedPosition: number): number {
		const stops = storyStops();
		const sentIndex = stops.findIndex((stop) => Math.abs(stop - sentPosition) < 1e-9);
		const queuedIndex = stops.findIndex((stop) => Math.abs(stop - queuedPosition) < 1e-9);
		if (sentIndex < 0 || queuedIndex < 0) return serverPosition + queuedPosition - sentPosition;
		let rebased = serverPosition;
		for (let i = sentIndex; i < queuedIndex; i++) rebased = nextStoryStop(rebased);
		for (let i = sentIndex; i > queuedIndex; i--) rebased = previousStoryStop(rebased);
		return rebased;
	}

	function resizeWithKeyboard(
		e: KeyboardEvent,
		iv: Interval,
		edge: 'start' | 'end'
	) {
		if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
		if (
			splittingIntervals.size > 0 || resizing || translating ||
			(keyboardResizes.size > 0 && !keyboardResizes.has(iv.id))
		) return;
		e.preventDefault();
		e.stopPropagation();
		let state = keyboardResizes.get(iv.id);
		const isNew = !state;
		if (!state) {
			const settled = Promise.resolve();
			state = { start: iv.startPosition, end: iv.endPosition, writing: false, queuedPatch: null, last: settled };
		}
		const current = edge === 'start' ? state.start : state.end;
		const stops = storyStops();
		const next = e.key === 'ArrowLeft'
			? [...stops].reverse().find((stop) => stop < current - 1e-9)
			: stops.find((stop) => stop > current + 1e-9);
		if (next == null || (edge === 'start' ? next >= state.end : next <= state.start)) return;
		const patch = edge === 'start'
			? positionToStartFKs(next, acts, scenesByActId)
			: positionToEndFKs(next, acts, scenesByActId);
		if (!patch) return;
		if (edge === 'start') state.start = next;
		else state.end = next;
		if (isNew) {
			keyboardResizes.set(iv.id, state);
			onLockAcquire();
		}
		keyboardResizeAria = { ...keyboardResizeAria, [iv.id]: { start: state.start, end: state.end } };
		state.queuedPatch = { ...state.queuedPatch, ...patch };
		if (state.writing) return;
		state.writing = true;
		const request = (async () => {
			while (state.queuedPatch) {
				const nextPatch = state.queuedPatch;
				state.queuedPatch = null;
				const sentStart = state.start;
				const sentEnd = state.end;
				const updated = await intervalsStore.updateInterval(iv.id, nextPatch);
				let queuedPatch = state.queuedPatch as Parameters<typeof intervalsStore.updateInterval>[1] | null;
				if (queuedPatch?.startPosition !== undefined) {
					state.start = rebaseQueuedPosition(updated.startPosition, sentStart, state.start);
					queuedPatch = {
						...queuedPatch,
						...positionToStartFKs(state.start, acts, scenesByActId)
					};
				} else state.start = updated.startPosition;
				if (queuedPatch?.endPosition !== undefined) {
					state.end = rebaseQueuedPosition(updated.endPosition, sentEnd, state.end);
					queuedPatch = {
						...queuedPatch,
						...positionToEndFKs(state.end, acts, scenesByActId)
					};
				} else state.end = updated.endPosition;
				state.queuedPatch = queuedPatch;
				keyboardResizeAria = { ...keyboardResizeAria, [iv.id]: { start: state.start, end: state.end } };
			}
		})();
		state.last = request;
		// Each key is committed, even when the window closes between PATCHes.
		// storyFetch reports failures; keep navigation waiting for the whole queue.
		void trackWrite(request.catch((err) => onError((err as Error).message))).finally(() => {
			if (keyboardResizes.get(iv.id)?.last === request) {
				keyboardResizes.delete(iv.id);
				onLockRelease();
				const { [iv.id]: _, ...remaining } = keyboardResizeAria;
				keyboardResizeAria = remaining;
			}
		});
	}

	function previousStoryStop(position: number): number {
		return [...storyStops()].reverse().find((stop) => stop < position - 1e-9) ?? position;
	}

	function nextStoryStop(position: number): number {
		return storyStops().find((stop) => stop > position + 1e-9) ?? position;
	}

	async function focusInterval(intervalId: string) {
		await tick();
		[...(rowEl?.querySelectorAll<HTMLElement>('[data-interval-id]') ?? [])]
			.find((element) => element.dataset.intervalId === intervalId)
			?.querySelector<HTMLElement>('.bar-activate')
			?.focus();
	}

	let cancelResize: (() => void) | null = null;
	onDestroy(() => {
		cancelResize?.();
		if (translating) onLockRelease();
	});

	function startResize(e: PointerEvent, iv: Interval, edge: 'start' | 'end') {
		if (e.button !== 0) return;
		if (keyboardResizes.size > 0 || splittingIntervals.size > 0 || resizing || translating) return;
		e.preventDefault();
		e.stopPropagation();

		// Capture track left offset at drag start (stable for the duration of the drag).
		const trackLeft = rowEl?.getBoundingClientRect().left ?? 0;

		resizing = {
			intervalId: iv.id,
			edge,
			previewStart: iv.startPosition,
			previewEnd: iv.endPosition
		};
		onLockAcquire();

		function onMove(ev: PointerEvent) {
			if (!resizing || ev.pointerId !== e.pointerId) return;
			const rawPos = fracToPos((ev.clientX - trackLeft) / trackWidthPx);
			const clamped = Math.max(0, Math.min(rawPos, actCount));
			// Default: free-fraction. Hold Alt to snap to act/scene grid.
			const next = ev.altKey ? smartSnap(clamped, sceneCountFor) : clamped;

			if (edge === 'start') {
				if (next < resizing.previewEnd - 1e-9) {
					resizing = { ...resizing, previewStart: next };
				}
			} else {
				if (next > resizing.previewStart + 1e-9) {
					resizing = { ...resizing, previewEnd: next };
				}
			}
		}

		const stopWatching = watchResizeInterruption(() => onCancel());
		function detach() {
			stopWatching();
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			window.removeEventListener('pointercancel', onCancel);
			cancelResize = null;
			onLockRelease();
		}

		function onCancel(ev?: PointerEvent) {
			if (ev && ev.pointerId !== e.pointerId) return;
			detach();
			resizing = null;
		}

		async function onUp(ev: PointerEvent) {
			if (ev.pointerId !== e.pointerId) return;
			detach();
			if (!resizing) return;
			const { intervalId, previewStart, previewEnd } = resizing;

			let patch: {
				startActId?: string;
				startSceneId?: string | null;
				endActId?: string;
				endSceneId?: string | null;
				startPosition?: number;
				endPosition?: number;
			};
			if (edge === 'start') {
				const fks = positionToStartFKs(previewStart, acts, scenesByActId);
				if (!fks) { resizing = null; return; }
				/* fks.startPosition is canonicalized — integer-aligned boundaries snap
				   to exact positions; otherwise carries the raw fractional precision. */
				patch = fks;
			} else {
				const fks = positionToEndFKs(previewEnd, acts, scenesByActId);
				if (!fks) { resizing = null; return; }
				patch = fks;
			}

			try {
				await intervalsStore.updateInterval(intervalId, patch);
			} catch (err) {
				onError((err as Error).message);
			} finally {
				resizing = null;
			}
		}

		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
		window.addEventListener('pointercancel', onCancel);
		cancelResize = onCancel;
	}

	// ── Bar translation (T5) ──────────────────────────────────────────────
	function startTranslate(e: PointerEvent, iv: Interval) {
		/* Left button only; bail if scrubbing (scrub mode is exclusive) or
		   the click started on a resize or hairline-split target. */
		if (e.button !== 0) return;
		if ($playhead != null) return;
		if (splittingIntervals.size > 0 || keyboardResizes.size > 0 || resizing || translating) return;
		const target = e.target as HTMLElement;
		if (target.closest('.resize-handle, .hairline-hit')) return;
		e.preventDefault();
		translating = {
			intervalId: iv.id,
			startX: e.clientX,
			originalStart: iv.startPosition,
			originalEnd: iv.endPosition,
			previewStart: iv.startPosition,
			previewEnd: iv.endPosition,
			moved: false
		};
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		onLockAcquire();
	}

	function moveTranslate(e: PointerEvent) {
		if (!translating || trackWidthPx === 0) return;
		const dx = e.clientX - translating.startX;
		if (!translating.moved && Math.abs(dx) > TRANSLATE_THRESHOLD) {
			translating.moved = true;
		}
		if (!translating.moved) return;
		// Convert pixel dx → story-time delta via the cumulative-fraction
		// mapping so per-act widths are honored.
		const startFrac = posToFrac(translating.originalStart);
		const targetFrac = startFrac + dx / trackWidthPx;
		let newStart = fracToPos(Math.max(0, Math.min(1, targetFrac)));
		const span = translating.originalEnd - translating.originalStart;
		let newEnd = newStart + span;
		// Clamp into [0, actCount].
		if (newEnd > actCount) {
			newEnd = actCount;
			newStart = newEnd - span;
		}
		if (newStart < 0) {
			newStart = 0;
			newEnd = span;
		}
		translating = { ...translating, previewStart: newStart, previewEnd: newEnd };
	}

	async function endTranslate(e: PointerEvent) {
		(e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
		const t = translating;
		if (!t) return;
		onLockRelease();
		if (!t.moved) {
			// Not a drag — treat as click for selection.
			translating = null;
			onSelect?.(entity.id, t.intervalId);
			return;
		}
		/* Hold the `translating` preview through the in-flight PATCH so the bar
		   doesn't snap back while we wait — clear AFTER the store updates (or
		   rolls back on error). Mirrors the edge-resize pattern in startResize. */
		const startFKs = positionToStartFKs(t.previewStart, acts, scenesByActId);
		const endFKs = positionToEndFKs(t.previewEnd, acts, scenesByActId);
		if (!startFKs || !endFKs) {
			translating = null;
			return;
		}
		try {
			await intervalsStore.updateInterval(t.intervalId, {
				startActId: startFKs.startActId,
				startSceneId: startFKs.startSceneId,
				endActId: endFKs.endActId,
				endSceneId: endFKs.endSceneId,
				startPosition: startFKs.startPosition,
				endPosition: endFKs.endPosition
			});
		} catch (err) {
			onError((err as Error).message);
		} finally {
			translating = null;
		}
	}

	// Force re-render when trackWidthPx changes (pxForRange closes over it).
	$effect(() => {
		void trackWidthPx;
	});
</script>

<div class="row" style:height="{layout.height}px" data-entity-id={entity.id} bind:this={rowEl}>
	{#each intervals as iv (iv.id)}
		{@const keyboardResize = keyboardResizeAria[iv.id]}
		{@const previewStart =
			keyboardResize?.start ?? (resizing?.intervalId === iv.id
				? resizing.previewStart
				: translating?.intervalId === iv.id && translating.moved
					? translating.previewStart
					: iv.startPosition)}
		{@const previewEnd =
			keyboardResize?.end ?? (resizing?.intervalId === iv.id
				? resizing.previewEnd
				: translating?.intervalId === iv.id && translating.moved
					? translating.previewEnd
					: iv.endPosition)}
		{@const span = previewEnd - previewStart}
		{@const leftFrac = posToFrac(previewStart)}
		{@const rightFrac = posToFrac(previewEnd)}
		{@const leftPct = leftFrac * 100}
		{@const widthPct = (rightFrac - leftFrac) * 100}
		{@const widthPx = pxForRange(previewStart, previewEnd)}
		{@const ariaStart = keyboardResize?.start ?? iv.startPosition}
		{@const ariaEnd = keyboardResize?.end ?? iv.endPosition}
		{@const slot = layout.slots.get(iv.id)!}
		{@const depth = slot.ends.length}
		{@const handleInset = Math.max(0, 12 - widthPx / (depth > 1 ? 3 : 2))}
		{@const heightPx = depth > 1 ? layout.height / depth : 56}
		{@const tooltipText = describeRange(iv)}
		{@const rangeLabel = tooltipText.split('\n', 1)[0]}
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="bar-wrapper"
			class:stacked={depth > 1}
			style:top={depth > 1 ? `${slot.lane * heightPx}px` : null}
			style:height={depth > 1 ? `${heightPx}px` : null}
			oncontextmenu={(e) => openMenu(e, iv.id)}
			onkeydown={(e) => openMenu(e, iv.id)}
			data-interval-id={iv.id}
			class:resizing={resizing?.intervalId === iv.id}
			class:translating={translating?.intervalId === iv.id && translating.moved}
			style="left: {leftPct}%; width: {widthPct}%;"
			use:tooltip={{ text: tooltipText, maxWidth: trackWidthPx * 0.6 }}
			onpointerdown={(e) => startTranslate(e, iv)}
			onpointermove={moveTranslate}
			onpointerup={endTranslate}
			onpointercancel={endTranslate}
		>
			<IntervalBar
				name={entity.name}
				note={dataNoteSnippet(entity)}
				{tooltipText}
				color={colorFor(entity, idx)}
				{widthPx}
				{heightPx}
				internalBoundaries={(() => {
					// Collect boundary positions in story-time, then map them
					// through posToFrac so they land at the correct spot within
					// a possibly-non-uniformly-stretched bar.
					const boundaryPositions: number[] = [];
					const sa = Math.floor(previewStart);
					const ea = Math.floor(previewEnd - 1e-12);
					for (let i = sa + 1; i <= ea; i++) boundaryPositions.push(i);
					for (let i = sa; i <= ea; i++) {
						const m = sceneCountFor(i);
						if (m <= 1) continue;
						for (let k = 1; k < m; k++) {
							const p = i + k / m;
							if (p > previewStart + 1e-12 && p < previewEnd - 1e-12) {
								boundaryPositions.push(p);
							}
						}
					}
					boundaryPositions.sort((a, b) => a - b);
					const sf = posToFrac(previewStart);
					const ef = posToFrac(previewEnd);
					const span = ef - sf;
					if (span <= 0) return [];
					return boundaryPositions.map((p) => (posToFrac(p) - sf) / span);
				})()}
				isEvent={entity.type === 'Event'}
				onSplit={(fraction, origin) => void splitInterval(iv, fraction, origin)}
					onActivate={() => onSelect?.(entity.id, iv.id)}
				/>
			<div
				class="resize-handle resize-handle--left"
				role="slider"
				aria-label="Interval start: {rangeLabel}. Use Left and Right Arrow keys to resize"
				aria-orientation="horizontal"
				aria-valuemin={0}
				aria-valuemax={Math.max(ariaStart, previousStoryStop(ariaEnd))}
				aria-valuenow={ariaStart}
				style:clip-path={`inset(0 ${handleInset}px 0 0)`}
					tabindex="0"
					onpointerdown={(e) => startResize(e, iv, 'start')}
					onkeydown={(e) => void resizeWithKeyboard(e, iv, 'start')}
			></div>
			<div
				class="resize-handle resize-handle--right"
				role="slider"
				aria-label="Interval end: {rangeLabel}. Use Left and Right Arrow keys to resize"
				aria-orientation="horizontal"
				aria-valuemin={Math.min(ariaEnd, nextStoryStop(ariaStart))}
				aria-valuemax={actCount}
				aria-valuenow={ariaEnd}
				style:clip-path={`inset(0 0 0 ${handleInset}px)`}
					tabindex="0"
					onpointerdown={(e) => startResize(e, iv, 'end')}
					onkeydown={(e) => void resizeWithKeyboard(e, iv, 'end')}
			></div>
		</div>
	{/each}
</div>

{#if menu && menuLabel}
	<ContextMenu x={menu.x} y={menu.y} onClose={() => menu = null} items={[
		{ label: 'Send to whiteboard…', onSelect: () => sendReferenceToBoard({ kind: 'entity', id: entity.id }, entity.name) },
		{ label: `Delete range: ${menuLabel}…`, onSelect: deleteRange }
	]} />
{/if}

<style>
	.row {
		border-bottom: 1px solid var(--color-border, #2a2d35);
		position: relative;
	}
	.row:last-child {
		border-bottom: none;
	}
	.bar-wrapper {
		position: absolute;
		top: 0;
		bottom: 0;
		cursor: grab;
		/* Focus glow on the bar when it's being resized — matches the locked
		   v2 mockup's `.interval.with-handles` box-shadow rule. The glow lives
		   on the wrapper so it survives the SVG bar's clipping. */
	}
	.bar-wrapper.translating {
		cursor: grabbing;
	}
	/* Tooltip is rendered as a fixed-position portal on document.body
	   (see src/lib/actions/tooltip.ts) to escape .rows overflow clipping. */
	:global(.tl-bar-tooltip) {
		position: fixed;
		transform: translateX(-50%) translateY(-100%);
		background: var(--color-surface-2, #1c1f28);
		color: var(--color-text, #e8e0d0);
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		padding: 6px 10px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		font-weight: 400;
		white-space: pre-wrap;
		overflow-wrap: break-word;
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
		pointer-events: none;
		z-index: 200;
	}
	:global(.tl-bar-tooltip::after) {
		content: '';
		position: absolute;
		top: 100%;
		left: 50%;
		transform: translateX(-50%);
		width: 0;
		height: 0;
		border-left: 5px solid transparent;
		border-right: 5px solid transparent;
		border-top: 5px solid var(--color-border, #2a2d35);
	}
	.bar-wrapper.resizing :global(svg.interval-bar) {
		box-shadow: 0 0 0 2px rgba(200, 148, 42, 0.45);
		border-radius: 4px;
	}
	/* Resize handles. Mockup spec: 4px wide vertical bar in amber, only
	   visible on hover/focus or while resizing. We render a wider hit-box
	   for ergonomics but the visible mark stays 4px. */
	.resize-handle {
		position: absolute;
		top: 14px;
		bottom: 14px;
		width: 24px;
		cursor: ew-resize;
		z-index: 2;
		opacity: 0;
		transition: opacity 0.12s ease;
	}
	.stacked .resize-handle {
		top: 2px;
		bottom: 2px;
	}
	.resize-handle::after {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		left: 50%;
		width: 4px;
		transform: translateX(-50%);
		background: var(--color-accent, #c8942a);
		border-radius: 1px;
	}
	.bar-wrapper:hover .resize-handle,
	.bar-wrapper:focus-within .resize-handle,
	.bar-wrapper.resizing .resize-handle {
		opacity: 1;
	}
	.resize-handle--left {
		left: 0;
		transform: translateX(-50%);
	}
	.resize-handle--right {
		right: 0;
		transform: translateX(50%);
	}
</style>
