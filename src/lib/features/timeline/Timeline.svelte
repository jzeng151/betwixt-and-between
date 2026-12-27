<!--
  Timeline — V1 retired 2026-04-28 (was apps/TimelineV2.svelte)

  Reads $entities + $intervals and renders the locked layout:
    - 240px palette sidebar (characters + events, draggable chips)
    - main timeline area: acts header → optional scenes row → entity rows of bars

  Interactions:
    - Drag chip from palette → drop on track → creates interval spanning the act
    - Drag left/right edge of a bar → edge-resize (default = free-fraction;
      hold Alt to snap to act/scene grid)
    - interactionLock blocks palette drops while edge-resize is in progress
-->

<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { workspaceClosing } from '$lib/workspace-session.js';
	import { changingOrder, checkAgain, deleteWarning, flushDrafts, guardTimeline, orderWarning, rangeWarning, rulerKey, uncertain, unchecked, writeOrder } from './range-edits.js';
	import { entities, type Entity } from '$lib/stores/entities.js';
	import { intervals as intervalsStore, type Interval } from '$lib/features/timeline/intervals-store.js';
	import { createAutoDismiss } from '$lib/features/timeline/auto-dismiss.js';
	import Palette from '$lib/os/Palette.svelte';
	import ActsHeader from '$lib/features/timeline/ActsHeader.svelte';
	import IntervalRow from '$lib/features/timeline/IntervalRow.svelte';
	import PlayheadOverlay from '$lib/features/timeline/PlayheadOverlay.svelte';
	import { playhead, isPlaying, secondsPerScene } from '$lib/features/timeline/playhead-store.js';
	import { windowStore } from '$lib/os/windows-store.js';
	import { pendingEditMode } from '$lib/components/EntityDetail.svelte';
	import { timelineFilter } from '$lib/features/timeline/filter-store.js';
	import { presenceLabel, colorFor, dataNoteSnippet } from '$lib/features/timeline/timeline-helpers.js';
	import { withRefreshLimit } from './loaders.js';
	import { timelineStructure } from './structure-store.js';
	import {
		getSceneBoundaries,
		getSpotlightLabel,
		stepForwardScene,
		stepBackScene
	} from '$lib/story-structure.js';


	// ── Data load ────────────────────────────────────────────────────────────
	let loaded = $state(false);
	let loadFailed = $state(false);
	async function loadStructure() {
		loadFailed = false;
		try {
			await withRefreshLimit(entities.refreshAfterMutation());
			loaded = true;
		} catch {
			loadFailed = true;
		}
	}
	onMount(loadStructure);
	onMount(() => workspaceClosing.subscribe(closing => { if (closing) flushDrafts(); }));

	onDestroy(() => {
		playhead.pause();
		timelineFilter.clear();
	});

	// ── Interaction lock — blocks palette drops while edge-resize is active ──
	let interactionLockCount = $state(0);

	// ── Error toast ───────────────────────────────────────────────────────────
	let errorMsg: string | null = $state(null);
	const errorToast = createAutoDismiss((msg) => {
		errorMsg = msg;
	});
	onDestroy(() => errorToast.cancel());
	const showError = (msg: string) => errorToast.show(msg);

	onMount(() => rangeWarning.subscribe(message => {
		if (message === null && errorMsg === deleteWarning) errorMsg = null;
		if (message) { showError(message); rangeWarning.set(''); }
	}));

	// ── Derived data ─────────────────────────────────────────────────────────

	const acts = $derived($timelineStructure.acts);
	const scenesByActId = $derived($timelineStructure.scenesByActId);

	// Any window can replace the ruler. Lock the old bars immediately
	// and serialize reads so an earlier response cannot reopen them.
	const ruler = $derived(rulerKey($timelineStructure));
	let hasRanges = $state(false);
	let rangeRead = $state.raw<{ ruler: string; pending?: Promise<void>; failed?: boolean }>();
	const rangesReady = $derived(loaded && rangeRead?.ruler === ruler && !rangeRead.pending && !rangeRead.failed);

	let trackEl: HTMLDivElement | null = $state(null);
	let restoreTarget: string | undefined;
	$effect.pre(() => {
		const active = document.activeElement;
		if (rangesReady || !active || !trackEl?.contains(active)) return;
		const id = active.closest<HTMLElement>('[data-interval-id]')?.dataset.intervalId;
		const part = ['bar-activate', 'resize-handle--left', 'resize-handle--right'].find(c => active.classList.contains(c));
		if (id && part) restoreTarget = `[data-interval-id="${id}"] .${part}`;
	});
	$effect(() => {
		if (!rangesReady || !restoreTarget) return;
		if (document.activeElement === document.body) trackEl?.querySelector<HTMLElement>(restoreTarget)?.focus();
		restoreTarget = undefined;
	});

	function loadRanges(): Promise<void> {
		const key = ruler;
		const previous = rangeRead?.pending;
		if (previous && rangeRead?.ruler === key) return previous;
		const read = () => withRefreshLimit(intervalsStore.load());
		const request = previous ? previous.catch(() => {}).then(read) : read();
		rangeRead = { ruler: key, pending: request };
		request.then(() => {
			if (rangeRead?.pending !== request) return;
			hasRanges = true;
			rangeRead = { ruler: key };
		}, () => {
			if (rangeRead?.pending === request) rangeRead = { ruler: key, failed: true };
		});
		return request;
	}

	$effect(() => {
		if (loaded && rangeRead?.ruler !== ruler) void loadRanges();
	});

	const characters = $derived($entities.filter((e) => e.type === 'Character'));
	const events = $derived($entities.filter((e) => e.type === 'Event'));
	const locations = $derived($entities.filter((e) => e.type === 'Location'));

	// entityId → all its intervals, ordered by start_position
	const intervalsByEntityId = $derived(
		(() => {
			const m = new Map<string, Interval[]>();
			for (const i of $intervalsStore) {
				if (!m.has(i.entityId)) m.set(i.entityId, []);
				m.get(i.entityId)!.push(i);
			}
			for (const list of m.values()) {
				list.sort((a, b) => a.startPosition - b.startPosition);
			}
			return m;
		})()
	);

	// Rows: characters + events + locations that have at least one interval.
	// Locations only appear once dragged onto the timeline; they don't carry
	// temporal presence by default (a Location is spatial — Acts of intervals
	// are an authoring convenience for "Location X is active during these
	// acts").
	const rowEntities = $derived(
		[...characters, ...events, ...locations].filter(
			(e) => (intervalsByEntityId.get(e.id)?.length ?? 0) > 0
		)
	);

	// Set of entity ids with ≥1 interval — Palette greys out placed items so
	// the writer can see who's still missing from the timeline at a glance.
	const placedEntityIds = $derived(
		new Set(rowEntities.map((e) => e.id))
	);

	// ── Track measurement ────────────────────────────────────────────────────
	let trackWidthPx = $state(0);
	// Scrollbar gutter reserved by .rows when its content overflows
	// vertically. .acts-header and .scenes-row don't have overflow, so they
	// extend further right than bars unless we mirror the gutter as
	// padding-right. Driven via the --tl-gutter CSS variable below.
	let gutterPx = $state(0);

	$effect(() => {
		if (!trackEl) return;
		const measure = () => {
			trackWidthPx = trackEl?.clientWidth ?? 0;
			gutterPx = (trackEl?.offsetWidth ?? 0) - (trackEl?.clientWidth ?? 0);
		};
		const ro = new ResizeObserver(measure);
		ro.observe(trackEl);
		measure();
		return () => ro.disconnect();
	});

	const N = $derived(acts.length);
	// Max story-time position: the playback upper bound for play/stepForward.
	const maxT = $derived(acts.length);

	const sceneBoundaries = $derived(getSceneBoundaries(acts, scenesByActId));

	// ── Per-act weights for variable-width acts ──────────────────────────────
	// Each Act's data.timelineWeight (default 1) controls its share of the
	// timeline track. posToFrac/fracToPos translate story-time positions
	// (0..N) to/from cumulative track fractions (0..1) accounting for the
	// per-act weights. With all weights = 1 these reduce to pos/N and frac*N
	// (the original uniform-width behavior).
	// Override map populated by ActsHeader during a live act-resize drag so
	// bars and act columns stay in lockstep. Cleared on mouseup; persisted
	// values come back through the entity store.
	let weightOverride = $state<Record<string, number>>({});

	function actBaseWeight(a: Entity): number {
		const raw = a.data?.timelineWeight;
		if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
		return 1;
	}

	const weights = $derived.by(() => {
		return acts.map((a) => weightOverride[a.id] ?? actBaseWeight(a));
	});

	let weightCommitGeneration = 0;
	async function commitActWeights(updates: { id: string; weight: number }[]) {
		const generation = ++weightCommitGeneration;
		try {
			await Promise.all(
				updates.map(async ({ id, weight }) => {
					const e = $entities.find((x) => x.id === id);
					if (!e) return;
					const existing = e.data ?? {};
					await entities.updateEntity(id, {
						data: { ...existing, timelineWeight: weight }
					}, `entity:${id}:data:timelineWeight`, ['timelineWeight']);
				})
			);
		} catch (err) {
			showError((err as Error).message);
		} finally {
			if (generation === weightCommitGeneration) weightOverride = {};
		}
	}
	const totalWeight = $derived(weights.reduce((a, b) => a + b, 0));

	function posToFrac(p: number): number {
		if (totalWeight === 0 || N === 0) return 0;
		const i = Math.floor(p);
		let cum = 0;
		for (let k = 0; k < Math.min(i, weights.length); k++) cum += weights[k];
		if (i < weights.length) cum += (p - i) * weights[i];
		else cum = totalWeight; // p >= N → end of track
		return cum / totalWeight;
	}

	function fracToPos(f: number): number {
		if (totalWeight === 0 || N === 0) return 0;
		const target = f * totalWeight;
		let cum = 0;
		for (let i = 0; i < weights.length; i++) {
			const next = cum + weights[i];
			if (next >= target) {
				return i + (target - cum) / weights[i];
			}
			cum = next;
		}
		return N;
	}

	function pxForRange(start: number, end: number): number {
		return (posToFrac(end) - posToFrac(start)) * trackWidthPx;
	}

	// Pixel widths for each act, parallel to acts/weights. Used to pin both
	// the .acts-header and .scenes-row columns to identical pixel widths
	// instead of relying on flex auto-sizing, which Firefox refuses to
	// shrink below the act header's min-content even with min-width: 0
	// declared. By writing the width inline as flex-basis on both rows,
	// we get pixel-exact alignment regardless of inner content min-size.
	const actPxWidths = $derived.by(() => {
		if (totalWeight === 0 || trackWidthPx === 0) return [] as number[];
		return weights.map((w) => (w / totalWeight) * trackWidthPx);
	});

	// ── Per-bar render state ─────────────────────────────────────────────────
	const names = $derived.by(() => {
		const labels = new Map($entities.map(row => [row.id, row.name]));
		const counts = new Map<string, number>();
		for (const { name } of acts) counts.set(name, (counts.get(name) ?? 0) + 1);
		acts.forEach(({ id, name }, index) => {
			if (counts.get(name)! > 1) labels.set(id, `${name} (Act ${index + 1})`);
		});
		return labels;
	});
	function rangeName(iv: Interval) {
		// Positions supply fractions only. The anchors identify what a delete removes.
		const start = names.get(iv.startActId) ?? 'Unknown act';
		const end = names.get(iv.endActId) ?? 'Unknown act';
		const from = iv.startPosition - Math.floor(iv.startPosition);
		const to = iv.endPosition - Math.ceil(iv.endPosition) + 1;
		if (!iv.startSceneId && !iv.endSceneId) {
			return presenceLabel(from, iv.startActId === iv.endActId ? to : 1 + to, { actNames: [start, end] });
		}
		const first = iv.startSceneId ? `${start}, ${names.get(iv.startSceneId) ?? 'Unknown scene'}`
			: from === 0 ? `start of ${start}` : `${Math.round(from * 100)}% into ${start}`;
		const last = iv.endSceneId ? `${end}, ${names.get(iv.endSceneId) ?? 'Unknown scene'}`
			: to === 1 ? `end of ${end}` : `${Math.round(to * 100)}% into ${end}`;
		return iv.startSceneId && iv.startSceneId === iv.endSceneId ? first : `${first} → ${last}`;
	}

	function tooltipFor(entity: Entity, interval: Interval): string {
		const range = rangeName(interval);
		const note = dataNoteSnippet(entity);
		return note ? `${entity.name} · ${range}\n${note}` : `${entity.name} · ${range}`;
	}

	// ── Drag-from-palette drop handler ───────────────────────────────────────
	let dragOver = $state(false);

	// MIME types: V2 uses a custom application type so V1 Timeline (which
	// reads text/plain) doesn't misinterpret our drags. V2 still sets
	// text/plain on the source for browser-DnD compat but the drop handler
	// reads from the custom type to confirm the drag belongs to V2.
	const V2_MIME = 'application/x-betwixt-v2-entity';

	function handleDragover(e: DragEvent) {
		if (!rangesReady || interactionLockCount > 0 || N === 0) return;
		// Only react to drags that carry our marker. dataTransfer.types is
		// the only field readable during dragover (the actual data is hidden
		// until drop). Match case-insensitively per the spec.
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === V2_MIME)) return;
		e.preventDefault();
		dragOver = true;
	}

	function handleDragleave() {
		dragOver = false;
	}

	async function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragOver = false;
		if (!rangesReady || interactionLockCount > 0 || N === 0 || !trackEl) return;

		// Read from the V2-specific MIME first; fall back to text/plain only
		// if the custom type is present (defensive — should always be set).
		const entityId =
			e.dataTransfer?.getData(V2_MIME) || e.dataTransfer?.getData('text/plain');
		if (!entityId) return;
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === V2_MIME)) return;

		// Map drop x-coord to act index using cumulative weights.
		const rect = trackEl.getBoundingClientRect();
		const relX = e.clientX - rect.left;
		const rawPos = fracToPos(relX / trackWidthPx);
		const actIdx = Math.max(0, Math.min(Math.floor(rawPos), N - 1));
		const act = acts[actIdx];
		if (!act) return;

		try {
			// Create an interval spanning the entire act (user can resize afterward).
			await guardTimeline('range', async () => {
				await intervalsStore.createInterval({ entityId, startActId: act.id, endActId: act.id });
			})();
		} catch (err) {
			showError((err as Error).message);
		}
	}

	function selectFromTimeline(id: string) {
		// Scrub mode is exclusive — clicks on bars / act headers / scene
		// cells should scrub the playhead, not open a window.
		if ($playhead != null) return;
		const existing = windowStore.findOpenEditorFor(id);
		if (existing) {
			windowStore.focus(existing.id);
			return;
		}
		const ent = $entities.find((e) => e.id === id);
		if (ent) windowStore.openForEntity(id, ent.type);
	}

	// ── Playhead (Phase 1.5 scrubber) ────────────────────────────────────────
	// ── + Act control (creates immediately, opens editor) ───────────────
	const addAct = guardTimeline('order', async () => {
		try {
			const created = await writeOrder(entities.createEntity('Act', `Act ${acts.length + 1}`, { position: acts.length }));
			if (!$entities.some(row => row.id === created.id)) return;
			// Land in edit mode so the user can rename the default `Act N` name
			// without an extra Edit click. EntityDetail consumes on mount.
			pendingEditMode.add(created.id);
			selectFromTimeline(created.id);
		} catch (err) {
			showError(err instanceof Error && err.cause ? 'Could not add the act. Try again.' : orderWarning);
		}
	});

	// ── Spotlight window presence ─────────────────────────────────────────────
	// Drives the Spotlight toggle button so it stays in sync when Escape
	// dismisses the playhead but leaves the window open (or vice versa).
	const spotlightWin = $derived($windowStore.find((w) => w.appId === 'story-player'));

	// ── Spotlight position label ─────────────────────────────────────────────
	const spotlightLabel = $derived(getSpotlightLabel($playhead, acts, scenesByActId));

	// ── Palette collapse ─────────────────────────────────────────────────────
	let paletteCollapsed = $state(false);

	// ── Spotlight help popover ──────────────────────────────────────────────
	let spotlightHelpOpen = $state(false);
	let spotlightHelpWrapEl: HTMLDivElement | null = $state(null);
	// Position the popover via fixed coords derived from the (?) wrap
	// rect so it escapes any overflow:hidden ancestor (e.g. .timeline)
	// and clamps inside the viewport at narrow widths.
	const spotlightHelpStyle = $derived.by(() => {
		if (!spotlightHelpOpen || !spotlightHelpWrapEl) return '';
		const r = spotlightHelpWrapEl.getBoundingClientRect();
		const W = 260;
		const PAD = 8;
		const top = r.bottom + 6;
		let left = r.right - W;
		if (left < PAD) left = PAD;
		const maxLeft = window.innerWidth - W - PAD;
		if (left > maxLeft) left = maxLeft;
		return `position: fixed; top: ${top}px; left: ${left}px; right: auto;`;
	});
	$effect(() => {
		if (!spotlightHelpOpen) return;
		// Close on outside click / Escape so a second toggle of the (?) is
		// the only persistent way to dismiss.
		function handleDocClick(ev: MouseEvent) {
			const t = ev.target as HTMLElement;
			if (t.closest('.spotlight-help, .spotlight-help-popover')) return;
			spotlightHelpOpen = false;
		}
		function handleKey(ev: KeyboardEvent) {
			if (ev.key === 'Escape') spotlightHelpOpen = false;
		}
		document.addEventListener('mousedown', handleDocClick);
		document.addEventListener('keydown', handleKey);
		return () => {
			document.removeEventListener('mousedown', handleDocClick);
			document.removeEventListener('keydown', handleKey);
		};
	});

	const SPEED_OPTIONS = [0.5, 1, 2, 4, 8, 16];

	function handleKeydown(e: KeyboardEvent) {
		if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
		if ($playhead == null || !(e.target instanceof Element)) return;
		const target = e.target;
		const front = windowStore.focusedWindow();
		if (front?.appId !== 'timeline' && front?.appId !== 'story-player') return;

		// Body receives unclaimed keys. Otherwise focus must belong to the
		// foreground playback window, not another window, dialog or launcher.
		if (target !== document.body && target !== document.documentElement &&
			target.closest<HTMLElement>('dialog, [role="dialog"]')?.dataset.windowId !== front.id) return;
		if (target.closest('input, textarea, select, button, a[href], [role="button"], [role="slider"], [role="region"]') ||
			(target instanceof HTMLElement && target.isContentEditable)) return;
		switch (e.key) {
			case ' ':
				e.preventDefault();
				if ($isPlaying) playhead.pause();
				else playhead.play(maxT, sceneBoundaries);
				break;
			case 'ArrowLeft':
				e.preventDefault();
				stepBackScene(sceneBoundaries);
				break;
			case 'ArrowRight':
				e.preventDefault();
				stepForwardScene(sceneBoundaries, maxT);
				break;
			case 'ArrowDown': {
				// Slower = more seconds per scene
				e.preventDefault();
				const idx = SPEED_OPTIONS.indexOf($secondsPerScene);
				secondsPerScene.set(SPEED_OPTIONS[Math.min(idx + 1, SPEED_OPTIONS.length - 1)] ?? SPEED_OPTIONS[SPEED_OPTIONS.length - 1]);
				break;
			}
			case 'ArrowUp': {
				// Faster = fewer seconds per scene
				e.preventDefault();
				const idx = SPEED_OPTIONS.indexOf($secondsPerScene);
				secondsPerScene.set(SPEED_OPTIONS[Math.max(idx - 1, 0)] ?? SPEED_OPTIONS[0]);
				break;
			}
			case 'Escape': {
				e.preventDefault();
				// Close the Story Player window if it's open; PlayerDock's
				// onDestroy then dismisses the playhead. Keeps the Spotlight
				// toggle (driven by window presence below) in sync. If no
				// window is open but a stray playhead exists, idle it directly.
				const sp = $windowStore.find((w) => w.appId === 'story-player');
				if (sp) windowStore.close(sp.id);
				else playhead.dismiss();
				break;
			}
		}
	}

	function clickTrackToScrub(e: MouseEvent) {
		// Only scrub when the playhead is active. Idle = let drag handlers run.
		if ($playhead == null) return;
		// Ignore clicks on the playhead handle itself (it has its own pointerdown).
		const target = e.target as HTMLElement;
		if (target.closest('.playhead')) return;
		if (!trackEl || trackWidthPx === 0 || N === 0) return;
		// Manual scrub during playback pauses (player-convention; spec Pass 2).
		if ($isPlaying) playhead.pause();
		const rect = trackEl.getBoundingClientRect();
		const t = fracToPos((e.clientX - rect.left) / trackWidthPx);
		playhead.scrubTo(Math.max(0, Math.min(t, N)));
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="tl2">
	{#if !paletteCollapsed}
		<Palette
			{characters}
			{events}
			{locations}
			{placedEntityIds}
			{colorFor}
			onCreateEvent={async () => {
				const created = await entities.createEntity(
					'Event',
					`Event ${events.length + 1}`
				);
				pendingEditMode.add(created.id);
				selectFromTimeline(created.id);
			}}
			onCreateLocation={async () => {
				const created = await entities.createEntity(
					'Location',
					`Location ${locations.length + 1}`
				);
				pendingEditMode.add(created.id);
				selectFromTimeline(created.id);
			}}
			onSelect={(id) => {
				const row = trackEl?.querySelector(`[data-entity-id="${id}"]`);
				row?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
			}}
		/>
	{/if}
	<button
		class="palette-toggle"
		aria-label={paletteCollapsed ? 'Show palette' : 'Hide palette'}
		title={paletteCollapsed ? 'Show palette' : 'Hide palette'}
		onclick={() => (paletteCollapsed = !paletteCollapsed)}
	>{paletteCollapsed ? '›' : '‹'}</button>

	<!-- ── Main timeline ──────────────────────────────────────────────── -->
	<div class="timeline" style="--tl-gutter: {gutterPx}px">
		<div class="timeline-controls">
			<div class="ctrl-spacer">
				{#if $timelineFilter.entityId !== null}
					<button type="button" class="show-all" onclick={timelineFilter.clear}>Show all rows</button>
				{/if}
			</div>
			<div class="ctrl-center">
				<button
					class="scrub-toggle"
					class:active={spotlightWin != null}
					onclick={() => {
						if (spotlightWin) windowStore.close(spotlightWin.id);
						else windowStore.open('story-player');
					}}
					title={spotlightWin == null
						? 'Spotlight a moment in story-time'
						: 'Hide the spotlight'}
				>
					{#if spotlightWin == null}
						▶ Spotlight
					{:else}
						◼ Hide spotlight
						{#if $playhead != null}
							<span class="scrub-pos" title={spotlightLabel}>{spotlightLabel}</span>
						{/if}
					{/if}
				</button>
				<div class="spotlight-help-wrap" bind:this={spotlightHelpWrapEl}>
					<button
						type="button"
						class="spotlight-help"
						class:open={spotlightHelpOpen}
						aria-label="What is Spotlight?"
						aria-expanded={spotlightHelpOpen}
						onclick={() => (spotlightHelpOpen = !spotlightHelpOpen)}
					>?</button>
					{#if spotlightHelpOpen}
						<div
							class="spotlight-help-popover"
							role="dialog"
							aria-label="Spotlight help"
							style={spotlightHelpStyle}
						>
							<p class="spotlight-help-title">Spotlight a moment in story-time.</p>
							<p>Story Graph dims characters and events not present at this moment.</p>
							<p>World Map dims locations unless you give them a timeline range that covers this moment.</p>
							<p>Drag the amber line on the timeline to move.</p>
						</div>
					{/if}
				</div>
			</div>
			<div class="ctrl-right">
				<button
					class="act-add-btn"
					aria-label="Add act"
					aria-disabled={changingOrder.size > 0}
					onclick={addAct}
				>+ Act</button>
			</div>
		</div>

		<ActsHeader
			{loadRanges}
			{acts}
			{scenesByActId}
			selectedEntityId={null}
			{weights}
			{actPxWidths}
			{trackWidthPx}
			onSelectAct={selectFromTimeline}
			onSelectScene={selectFromTimeline}
			onWeightPreview={(updates) => {
				weightCommitGeneration++;
				weightOverride = { ...weightOverride, ...updates };
			}}
			onWeightCommit={(updates) => commitActWeights(
				Object.entries(updates).map(([id, weight]) => ({ id, weight }))
			)}
		/>

		<!-- Rows of intervals — also the palette drop target -->
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<div
			class="rows"
			class:drag-over={dragOver}
			class:scrubbing={$playhead != null}
			class:player-active={$playhead != null}
			role="region"
			aria-label="Timeline track"
			bind:this={trackEl}
			ondragover={handleDragover}
			ondragleave={handleDragleave}
			ondrop={handleDrop}
			onclick={clickTrackToScrub}
		>
			<div class="rows-inner">
				{#if loadFailed || rangeRead?.failed}
					<div class="row-empty" role="status">
						Could not refresh the timeline ranges.
						<button onclick={(event) => {
							event.stopPropagation();
							if (loadFailed) void loadStructure();
							else void loadRanges();
						}}>Retry ranges</button>
					</div>
				{:else if !rangesReady}
					<div class="row-empty" style:position={hasRanges && rowEntities.length ? 'absolute' : null}>Loading…</div>
				{:else if rowEntities.length === 0 && acts.length > 0}
					<div class="row-empty drop-hint">
						{#if N > 0}
							Drag a character or event from the palette onto the timeline to begin.
						{:else}
							No presences yet. Add acts to begin your story.
						{/if}
					</div>
				{/if}

				<!-- Replace interactive rows to cancel unfinished drags and menus, but keep their bars visible. -->
				{#each hasRanges && !rangeRead?.failed ? rowEntities : [] as entity, idx (rangesReady ? entity.id : `locked:${entity.id}`)}
					<div
						class="row-wrap"
						inert={!rangesReady}
						aria-hidden={!rangesReady}
						class:row-dimmed={!rangesReady || ($timelineFilter.entityId !== null
							&& $timelineFilter.entityId !== entity.id)}
					>
						<IntervalRow
							snapshot={() => ({ ...get(timelineStructure), intervals: get(intervalsStore) })}
							{entity}
							intervals={intervalsByEntityId.get(entity.id) ?? []}
							{idx}
							{trackWidthPx}
							actCount={N}
							{acts}
							{scenesByActId}
							{colorFor}
							{dataNoteSnippet}
							{tooltipFor}
							{posToFrac}
							{fracToPos}
							{pxForRange}
							onLockAcquire={() => { interactionLockCount++; }}
							onLockRelease={() => { interactionLockCount = Math.max(0, interactionLockCount - 1); }}
							onSelect={(id) => selectFromTimeline(id)}
						/>
					</div>
				{/each}

				<PlayheadOverlay {trackWidthPx} actCount={N} {sceneBoundaries} {posToFrac} />
			</div>
		</div>

		<!-- Error toast -->
		{#if unchecked.size}
			<div class="error-toast" role="alert">
				{unchecked.has('order') ? orderWarning : uncertain}
				<button style:pointer-events="auto" onclick={() => void checkAgain(loadRanges)}>Check again</button>
			</div>
		{:else if changingOrder.size}
			<div class="error-toast" role="status">Still saving the last change.</div>
		{:else if errorMsg}
			<div class="error-toast" role="alert">{errorMsg}</div>
		{/if}

	</div>

</div>

<style>
	.tl2 {
		display: flex;
		height: 100%;
		background: var(--color-surface, #161920);
		color: var(--color-text, #e8e0d0);
		font-family: var(--font-ui, 'Inter', sans-serif);
		overflow: hidden;
	}

	.tl2 :global(.palette-dot) {
		outline: 1px solid var(--color-text);
	}

	.palette-toggle {
		flex-shrink: 0;
		width: 14px;
		background: var(--color-surface-2, #1c1f28);
		border: none;
		border-right: 1px solid var(--color-border, #2a2d35);
		color: var(--color-text-muted, #6b7280);
		cursor: pointer;
		padding: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 14px;
		transition: background 0.12s, color 0.12s;
	}
	.palette-toggle:hover {
		background: rgba(255, 255, 255, 0.04);
		color: var(--color-text, #e8e0d0);
	}

	/* ── Main timeline ───────────────────────────────────────────────── */
	.timeline {
		flex: 1;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		position: relative;
	}


	.timeline-controls {
		display: grid;
		grid-template-columns: 1fr auto 1fr;
		align-items: center;
		padding: 8px 14px;
		border-bottom: 1px solid var(--color-border, #2a2d35);
		background: var(--color-surface-2, #1c1f28);
		gap: 8px;
	}
	.show-all {
		color: var(--color-text);
		background: transparent;
		border: 1px solid var(--color-border);
		border-radius: 4px;
		cursor: pointer;
	}
	.ctrl-center {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.ctrl-right {
		display: flex;
		justify-content: flex-end;
	}
	.act-add-btn {
		background: transparent;
		border: 1px dashed var(--color-text-muted, #6b7280);
		color: var(--color-text-muted, #6b7280);
		border-radius: 4px;
		padding: 5px 10px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		font-weight: 500;
		cursor: pointer;
		transition: color 0.12s, border-color 0.12s, background 0.12s;
	}
	.act-add-btn:hover {
		color: var(--color-accent, #c8942a);
		border-color: var(--color-accent, #c8942a);
		background: rgba(200, 148, 42, 0.06);
	}
	.act-add-btn[aria-disabled='true'] {
		opacity: 0.5;
		cursor: default;
	}
	.scrub-toggle {
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		font-weight: 500;
		color: var(--color-text-muted, #6b7280);
		background: transparent;
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		padding: 5px 10px;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 8px;
		transition: color 0.12s, border-color 0.12s, background 0.12s;
	}
	.scrub-toggle:hover {
		color: var(--color-text, #e8e0d0);
		border-color: var(--color-text-muted, #6b7280);
	}
	.scrub-toggle.active {
		color: var(--color-accent, #c8942a);
		border-color: var(--color-accent, #c8942a);
		background: rgba(200, 148, 42, 0.08);
	}
	.scrub-pos {
		font-variant-numeric: tabular-nums;
		opacity: 0.8;
	}

	/* Spotlight help (?) icon + popover. The popover anchors to the wrap
	   so it stays positioned when the controls bar reflows. */
	.spotlight-help-wrap {
		position: relative;
		display: inline-flex;
		align-items: center;
	}
	.spotlight-help {
		width: 18px;
		height: 18px;
		border-radius: 50%;
		background: transparent;
		border: 1px solid var(--color-border, #2a2d35);
		color: var(--color-text-muted, #6b7280);
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		font-weight: 600;
		line-height: 1;
		cursor: pointer;
		padding: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		transition: color 0.12s, border-color 0.12s;
	}
	.spotlight-help:hover,
	.spotlight-help.open {
		color: var(--color-accent, #c8942a);
		border-color: var(--color-accent, #c8942a);
	}
	.spotlight-help-popover {
		/* Position is set inline via spotlightHelpStyle (fixed coords
		   derived from the (?) bounding rect). Inline style escapes
		   .timeline's overflow: hidden and clamps inside the viewport. */
		z-index: 20;
		width: 260px;
		background: var(--color-surface-2, #1c1f28);
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 6px;
		padding: 10px 12px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		line-height: 1.45;
		color: var(--color-text-muted, #6b7280);
		box-shadow: 0 6px 24px rgba(0, 0, 0, 0.4);
	}
	.spotlight-help-popover p {
		margin: 0 0 6px;
	}
	.spotlight-help-popover p:last-child {
		margin-bottom: 0;
	}
	.spotlight-help-title {
		color: var(--color-text, #e8e0d0);
		font-weight: 600;
	}

	.rows {
		flex: 1;
		overflow-y: auto;
		/* Always reserve the scrollbar gutter so .rows content-box width
		   doesn't jump when row count crosses the overflow threshold. The
		   --tl-gutter CSS variable on .timeline mirrors this width to
		   .acts-header / .scenes-row so bars and act columns stay aligned. */
		scrollbar-gutter: stable;
		transition: background 0.1s ease;
	}
	.rows-inner {
		background: repeating-linear-gradient(0deg, var(--color-surface) 0 55px, var(--color-border) 55px 56px) 0 0 / 100% 56px;
		position: relative;
		min-height: 100%;
	}
	.rows.drag-over {
		background: rgba(200, 148, 42, 0.04);
	}
	.rows.scrubbing {
		cursor: ew-resize;
	}
	.rows.player-active { background: var(--wash); }
  .timeline-controls button { min-height: 30px; }
  .timeline-controls .scrub-toggle { color: var(--ink-accent); }

	/* Row-filter dim — driven by `timelineFilter` (Wiki "Open focused
	   timeline" context-menu action). Non-matching rows fade to 0.3. */
	.row-wrap {
		transition: opacity 200ms ease;
	}
	.row-wrap.row-dimmed {
		opacity: 0.3;
	}

	.row-empty {
		padding: 24px;
		color: var(--color-text-muted, #6b7280);
		font-size: 12px;
		text-align: center;
		font-style: italic;
	}
	.drop-hint {
		border: 1px dashed rgba(200, 148, 42, 0.2);
		margin: 16px;
		border-radius: 6px;
		padding: 32px 24px;
	}
	.rows.drag-over .drop-hint {
		border-color: rgba(200, 148, 42, 0.5);
		color: var(--color-accent, #c8942a);
	}

	.error-toast {
		position: absolute;
		bottom: 12px;
		left: 50%;
		transform: translateX(-50%);
		background: var(--color-danger-solid);
		color: var(--color-on-danger);
		font-size: 13px;
		padding: 8px 16px;
		border-radius: 6px;
		max-width: 80%;
		text-align: center;
		pointer-events: none;
		z-index: 10;
	}

  @media (max-width: 600px) {
    .tl2 { flex-direction: column; }
    .tl2 :global(.palette) { width: 100%; max-height: 30%; }
    .palette-toggle { width: 100%; height: 24px; }
    .timeline-controls { display: flex; flex-wrap: wrap; }
    .ctrl-spacer { display: none; }
  }
</style>
