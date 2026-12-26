<script lang="ts">
  import { Bookmark, Minus, Maximize2, Minimize2, X } from 'lucide-svelte';
  import { onMount } from 'svelte';
  import { provideDraftWindow } from '$lib/features/character/draft-window.svelte.js';
  import { takeNextFocusReturn } from '$lib/actions/focus-trap.js';
  import { windowStore, PIN_Z_BASE, readTaskbarHeight } from '$lib/os/windows-store.js';
  import { SNAP_LABELS, fitWindow, snapZone, snapBounds, type SnapZone, type WindowBounds } from './window-snap.js';

  interface Props {
    id: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zIndex: number;
    minimized: boolean;
    keepMounted?: boolean;
    closeDisabled?: boolean;
    maximized: boolean;
    restoreBounds?: WindowBounds | null;
    single?: boolean;
    covered?: boolean;
    bare?: boolean;
    compact?: boolean;
    alwaysOnTop?: boolean;
    children?: import('svelte').Snippet;
  }

  let { id, title, x: storedX, y: storedY, width: storedWidth, height: storedHeight, zIndex, minimized, keepMounted = false, closeDisabled = false, maximized, restoreBounds = null, single = false, covered = false, bare = false, compact = false, alwaysOnTop = false, children }: Props = $props();

  const fixed = $derived(maximized || single);
  const effectiveZ = $derived(alwaysOnTop ? PIN_Z_BASE + zIndex : zIndex);

  let dragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let dragStart: WindowBounds | null = null;
  let dragStartPointer = { x: 0, y: 0 };
  let dragPointer = { x: 0, y: 0 };
  let dragStarted = false;
  let dragRestoreBounds: WindowBounds | null = null;
  let preview = $state<WindowBounds | null>(null);
  let viewport = $state({ width: 0, height: 0 });

  // Fit the displayed rectangle only. Resizing the viewport must not persist a move or resize.
  const saved = $derived({ x: storedX, y: storedY, width: storedWidth, height: storedHeight });
  const { x, y, width, height } = $derived(viewport.width ? fitWindow(saved, viewport) : saved);

  type ResizeDir = 'l' | 'r' | 'b' | 'bl' | 'br';
  let resizeDir: ResizeDir | null = null;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartW = 0;
  let resizeStartH = 0;
  let resizeStartLeft = 0;
  let windowElement = $state<HTMLElement>();
  let returnFocus: HTMLElement | SVGElement | null = null;

  function focusWindow() {
    queueMicrotask(() => {
      if (windowElement && !windowElement.contains(document.activeElement)) windowElement.focus();
    });
  }

  function restoreFocus() {
    queueMicrotask(() => {
      if (returnFocus?.isConnected && !returnFocus.closest('.window.covered, [aria-hidden="true"], [hidden]')) {
        const owner = returnFocus.closest<HTMLElement>('.window');
        if (owner?.dataset.windowId) windowStore.focus(owner.dataset.windowId);
        returnFocus.focus();
        return;
      }
      const fallback = [...document.querySelectorAll<HTMLElement>('.window:not([hidden]):not(.covered)')]
        .sort((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex))
        .at(-1);
      if (fallback?.dataset.windowId) windowStore.focus(fallback.dataset.windowId);
      fallback?.focus();
    });
  }

  $effect(() => {
    const focused = windowStore.focusedWindow();
    if (!minimized && focused?.id === id && focused.zIndex === zIndex) focusWindow();
  });

  onMount(() => {
    updateViewport();
    returnFocus = takeNextFocusReturn(
      document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement ? document.activeElement : null
    );
    return restoreFocus;
  });

  const draft = provideDraftWindow();
  const discardDescription = $props.id();
  let discardDialog = $state<HTMLDialogElement>();

  function requestClose() {
    if (closeDisabled) return;
    if (draft.edited) discardDialog?.showModal();
    else windowStore.close(id);
  }

  $effect(() => {
    if (!draft.edited) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    // Intercept the manager's Close shortcut, not the editor's explicit Cancel.
    function closeShortcut(event: KeyboardEvent) {
      if (!event.ctrlKey || event.key !== 'w' || windowStore.focusedWindow()?.id !== id) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      requestClose();
    }
    window.addEventListener('beforeunload', warn);
    window.addEventListener('keydown', closeShortcut, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('keydown', closeShortcut, true);
    };
  });

  function minimizeWindow() {
    windowStore.minimize(id);
    restoreFocus();
  }

  // svelte-ignore state_referenced_locally
  const MIN_W = compact ? 240 : 280;
  // svelte-ignore state_referenced_locally
  const MIN_H = compact ? 88 : 200;

  $effect(() => { if (minimized || fixed) endDrag(); });

  function updateViewport() {
    viewport = { width: window.innerWidth, height: Math.max(0, window.innerHeight - readTaskbarHeight()) };
    if (dragging && dragStarted) {
      const zone = snapZone(dragPointer.x, dragPointer.y, viewport.width, viewport.height);
      preview = zone ? targetBounds(zone) : null;
    }
  }

  function applyBounds(bounds: WindowBounds) {
    windowStore.move(id, bounds.x, bounds.y);
    windowStore.resize(id, bounds.width, bounds.height);
  }

  function targetBounds(zone: SnapZone) {
    return snapBounds(zone, window.innerWidth, window.innerHeight - readTaskbarHeight(), MIN_W, MIN_H);
  }

  function arrange(e: Event) {
    const select = e.currentTarget as HTMLSelectElement;
    const choice = select.value;
    select.value = '';
    if (fixed) return;
    if (choice === 'restore' && restoreBounds) {
      applyBounds(fitWindow(restoreBounds, viewport));
      windowStore.setRestoreBounds(id, null);
    } else if (Object.hasOwn(SNAP_LABELS, choice)) {
      const bounds = targetBounds(choice as SnapZone);
      if (!bounds) return;
      if (!restoreBounds) windowStore.setRestoreBounds(id, saved);
      applyBounds(bounds);
    }
    windowStore.focus(id);
  }

  function onTitlebarMousedown(e: MouseEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.win-control')) return;
    if ((e.target as HTMLElement).closest('.titlebar-action')) return;
    if (fixed) return;
    dragging = true;
    dragOffsetX = e.clientX - x;
    dragOffsetY = e.clientY - y;
    dragStart = saved;
    dragStartPointer = { x: e.clientX, y: e.clientY };
    dragRestoreBounds = restoreBounds;
    dragStarted = false;
    windowStore.focus(id);
    e.preventDefault();
  }

  function onTitlebarKeydown(e: KeyboardEvent) {
    if (e.target !== e.currentTarget || !e.altKey || e.ctrlKey || e.metaKey || fixed) return;
    const delta = 16;
    const direction = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1
      : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
      : 0;
    if (direction === 0) return;
    e.preventDefault();
    windowStore.focus(id);
    const taskbarHeight = readTaskbarHeight();
    if (e.shiftKey) {
      const maxWidth = Math.max(MIN_W, window.innerWidth - x);
      const maxHeight = Math.max(MIN_H, window.innerHeight - y - taskbarHeight);
      const nextWidth = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
        ? Math.min(maxWidth, Math.max(MIN_W, width + direction * delta))
        : width;
      const nextHeight = e.key === 'ArrowUp' || e.key === 'ArrowDown'
        ? Math.min(maxHeight, Math.max(MIN_H, height + direction * delta))
        : height;
      if (nextWidth !== width || nextHeight !== height) {
        windowStore.setRestoreBounds(id, null);
        if (x !== storedX || y !== storedY) windowStore.move(id, x, y);
      }
      windowStore.resize(id, nextWidth, nextHeight);
    } else {
      const nextX = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
		? Math.max(0, Math.min(window.innerWidth - width, x + direction * delta))
        : x;
      const nextY = e.key === 'ArrowUp' || e.key === 'ArrowDown'
		? Math.max(0, Math.min(window.innerHeight - height - taskbarHeight, y + direction * delta))
        : y;
      if (nextX !== x || nextY !== y) windowStore.setRestoreBounds(id, null);
      windowStore.move(id, nextX, nextY);
    }
  }

  function onResizeMousedown(e: MouseEvent, dir: ResizeDir) {
    if (maximized || e.button !== 0) return;
    resizeDir = dir;
    resizeStartX = e.clientX;
    resizeStartY = e.clientY;
    resizeStartW = width;
    resizeStartH = height;
    resizeStartLeft = x;
    windowStore.focus(id);
    e.stopPropagation();
    e.preventDefault();
  }

  function onMousemove(e: MouseEvent) {
    if (dragging) {
      dragPointer = { x: e.clientX, y: e.clientY };
      if (!dragStarted) {
        if (Math.hypot(e.clientX - dragStartPointer.x, e.clientY - dragStartPointer.y) < 4) return;
        dragStarted = true;
        if (restoreBounds) {
          const restoredWidth = Math.min(restoreBounds.width, window.innerWidth);
          const restoredHeight = Math.min(restoreBounds.height, window.innerHeight - readTaskbarHeight());
          dragOffsetX = Math.min(restoredWidth, dragOffsetX / width * restoredWidth);
          windowStore.resize(id, restoredWidth, restoredHeight);
          windowStore.setRestoreBounds(id, null);
        }
      }
      const nx = e.clientX - dragOffsetX;
      const ny = e.clientY - dragOffsetY;
      windowStore.move(id, Math.max(0, nx), Math.max(0, ny));
      const zone = snapZone(e.clientX, e.clientY, window.innerWidth, window.innerHeight - readTaskbarHeight());
      preview = zone ? targetBounds(zone) : null;
      return;
    }
    if (resizeDir) {
      const dx = e.clientX - resizeStartX;
      const dy = e.clientY - resizeStartY;

      let nw = resizeStartW;
      let nh = resizeStartH;
      let nx = resizeStartLeft;

      if (resizeDir === 'r' || resizeDir === 'br') {
        nw = Math.max(MIN_W, resizeStartW + dx);
      }
      if (resizeDir === 'l' || resizeDir === 'bl') {
        // Dragging left edge: width grows by -dx, x shifts by +dx (clamped).
        nw = Math.max(MIN_W, resizeStartW - dx);
        nx = resizeStartLeft + (resizeStartW - nw);
      }
      if (resizeDir === 'b' || resizeDir === 'bl' || resizeDir === 'br') {
        nh = Math.max(MIN_H, resizeStartH + dy);
      }

      if (Math.max(0, nx) !== x || nw !== width || nh !== height) windowStore.setRestoreBounds(id, null);
      if (nx !== x || nw !== width) {
        windowStore.move(id, Math.max(0, nx), y);
      }
      windowStore.resize(id, nw, nh);
    }
  }

  function onMouseup(e: MouseEvent) {
    if (e.button !== 0) return;
    if (dragging && dragStarted && preview && dragStart) {
      const zone = snapZone(e.clientX, e.clientY, window.innerWidth, window.innerHeight - readTaskbarHeight());
      const bounds = zone ? targetBounds(zone) : null;
      if (bounds) {
        windowStore.setRestoreBounds(id, dragRestoreBounds ?? dragStart);
        applyBounds(bounds);
      }
    }
    endDrag();
  }

  function endDrag() {
    dragging = false;
    resizeDir = null;
    preview = null;
    dragStart = null;
  }

  function cancelDrag(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !dragging) return;
    e.preventDefault();
    e.stopPropagation();
    if (dragStart) applyBounds(dragStart);
    windowStore.setRestoreBounds(id, dragRestoreBounds);
    endDrag();
  }
</script>

<svelte:window onmousemove={onMousemove} onmouseup={onMouseup} onblur={endDrag} onresize={updateViewport} onkeydown={cancelDrag} />

{#if !minimized || keepMounted}
  {#if preview}
    <div class="snap-preview" aria-hidden="true" style={`left:${preview.x}px; top:${preview.y}px; width:${preview.width}px; height:${preview.height}px; z-index:${effectiveZ + 1}`}></div>
  {/if}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div
    bind:this={windowElement}
    class="window"
    hidden={minimized}
	data-window-id={id}
    class:maximized={fixed}
    class:covered
    class:single
    class:compact
    class:pinned={alwaysOnTop}
    style={fixed ? `z-index:${effectiveZ}` : `left:${x}px; top:${y}px; width:${width}px; height:${height}px; z-index:${effectiveZ}`}
    onmousedown={() => windowStore.focus(id)}
    role="dialog"
    aria-label={title}
    tabindex="-1"
  >
    <div
      class="titlebar"
      onmousedown={onTitlebarMousedown}
      onkeydown={onTitlebarKeydown}
      role="toolbar"
      aria-label={fixed
        ? `${title} window`
        : `${title} window. Alt plus arrow keys moves; Shift, Alt, and arrow keys resizes.`}
      tabindex={fixed ? undefined : 0}
    >
      <span class="win-title">{title}</span>
      <label class="titlebar-action arrange" title="Arrange window">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="1" stroke="currentColor" /><path d="M8 2v12M8 8h6" stroke="currentColor" /></svg>
        <select aria-label="Arrange window" disabled={maximized} value="" onchange={arrange}>
          <option value="" disabled>Arrange window</option>
          {#each Object.entries(SNAP_LABELS) as [zone, label]}<option value={zone} disabled={!snapBounds(zone as SnapZone, viewport.width, viewport.height, MIN_W, MIN_H)}>{label}</option>{/each}
          <option value="restore" disabled={!restoreBounds}>Restore previous size</option>
        </select>
      </label>
      <!-- Item 3: persist this window's current size (+ position for
           single-instance apps) as the open default for its app. -->
      <button
        type="button"
        class="titlebar-action"
        title="Set current size & position as default"
        aria-label="Set default"
        disabled={maximized}
        onclick={(e) => { e.stopPropagation(); windowStore.setAsDefault(id); }}
      ><Bookmark size={15} aria-hidden="true" /></button>
      <div class="win-controls">
        <button
          class="win-control close"
          aria-label="Close"
          disabled={closeDisabled}
          onclick={(e) => { e.stopPropagation(); requestClose(); }}
          title="Close"
        ><X size={17} aria-hidden="true" /></button>
        <button
          class="win-control minimize"
          aria-label="Minimize"
          onclick={(e) => { e.stopPropagation(); minimizeWindow(); }}
          title="Minimize"
        ><Minus size={16} aria-hidden="true" /></button>
        <button
          class="win-control maximize-btn"
          aria-label={maximized ? 'Restore' : 'Maximize'}
          onclick={(e) => { e.stopPropagation(); windowStore.maximize(id); }}
          title={maximized ? 'Restore' : 'Maximize'}
        >{#if maximized}<Minimize2 size={15} aria-hidden="true" />{:else}<Maximize2 size={15} aria-hidden="true" />{/if}</button>
      </div>
    </div>
    <div class="win-content" class:bare oninputcapture={draft.markEdited}>
      {@render children?.()}
    </div>
    {#if draft.edited}
      <dialog class="discard-draft" bind:this={discardDialog} role="alertdialog"
        aria-label="Discard this character draft?" aria-describedby={discardDescription}
        onkeydown={(event) => event.stopPropagation()}>
        <strong>Discard this character draft?</strong>
        <p id={discardDescription}>Your edits and any attached notes will be lost.</p>
        <button type="button" onclick={() => discardDialog?.close()}>Keep editing</button>
        <button type="button" class="danger" onclick={() => windowStore.close(id)}>Discard draft</button>
      </dialog>
    {/if}
    <!-- Resize handles. Top edge intentionally omitted (per UX spec —
         use the title bar to move). Edges + bottom corners only. -->
    <div class="resize resize-l" onmousedown={(e) => onResizeMousedown(e, 'l')} role="presentation"></div>
    <div class="resize resize-r" onmousedown={(e) => onResizeMousedown(e, 'r')} role="presentation"></div>
    <div class="resize resize-b" onmousedown={(e) => onResizeMousedown(e, 'b')} role="presentation"></div>
    <div class="resize resize-bl" onmousedown={(e) => onResizeMousedown(e, 'bl')} role="presentation"></div>
    <div class="resize resize-br" onmousedown={(e) => onResizeMousedown(e, 'br')} role="presentation"></div>
  </div>
{/if}

<style>
  .snap-preview {
    position: fixed;
    pointer-events: none;
    box-sizing: border-box;
    border: 2px solid var(--color-focus);
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    border-radius: var(--window-radius);
  }
  .arrange { position: relative; display: grid; place-items: center; }
  .arrange select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .arrange:has(select:focus-visible) { outline: 2px solid var(--color-focus); outline-offset: 1px; }
  .arrange:has(select:disabled) { opacity: 0.5; }
  .arrange select:disabled { cursor: default; }
  .window {
    position: fixed;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--window-radius);
    box-shadow: var(--window-shadow);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    min-width: 280px;
    min-height: 200px;
  }

  .discard-draft {
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 20px;
    background: var(--color-surface);
    color: var(--color-text);
  }
  .discard-draft::backdrop { background: rgb(0 0 0 / 45%); }
  .discard-draft button {
    padding: 8px 12px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: var(--color-surface-2);
    color: inherit;
    cursor: pointer;
  }
  .discard-draft .danger { color: var(--color-danger); }

  .window[hidden] { display: none; }

  .window.compact {
    --titlebar-height: 32px;
    min-width: 240px;
    min-height: 88px;
  }

  /* Keep inactive apps mounted (including drafts and canvases), but out of
     the tab order. Phone layout never writes back to saved desktop bounds. */
  .window.covered, .single .titlebar-action, .single .maximize-btn { display: none; }
  .single .titlebar { cursor: default; }

  .window.pinned {
    box-shadow: 0 0 0 1px var(--color-accent, #c8942a), var(--window-shadow);
  }

  .titlebar {
    height: var(--titlebar-height);
    min-height: var(--titlebar-height);
    background: var(--color-surface-2);
    border-bottom: 1px solid var(--color-border);
    display: flex;
    align-items: center;
    padding: 0 10px;
    cursor: move;
    user-select: none;
    gap: 8px;
  }

  .win-controls {
    display: flex;
    gap: 3px;
    flex-shrink: 0;
    border-left: 1px solid var(--color-border);
    padding-left: 6px;
  }
  .win-controls :global(svg), .titlebar-action :global(svg) { pointer-events: none; }
  .window:not(.compact) .win-control { width: 28px; height: 28px; }
  .compact .titlebar { padding: 0 5px; gap: 3px; }
  .compact .win-title { font: 600 12px var(--font-ui); }
  .titlebar-action:disabled { opacity: .5; cursor: default; }

  .win-control {
    width: 24px;
    height: 24px;
    border: none;
    background: transparent;
    cursor: pointer;
    padding: 0;
    display: grid;
    place-items: center;
    color: var(--color-text-muted);
    border-radius: 4px;
    font-size: 15px;
    line-height: 1;
  }

  .win-control:hover {
    background: var(--color-surface);
    color: var(--color-text);
  }

  .win-control.close:hover {
    background: var(--color-danger-solid);
    color: var(--color-on-danger);
  }

  .window.maximized {
    position: fixed;
    inset: 0;
    bottom: var(--taskbar-height);
    width: auto !important;
    height: auto !important;
    border-radius: 0;
  }

  .win-title {
    font: 520 17px/1.4 var(--font-tool);
    letter-spacing: -.014em;
    color: var(--color-text);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    pointer-events: none;
  }

  .titlebar-action {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    background: transparent;
    border: none;
    color: var(--color-text-muted);
    font-size: 11px;
    line-height: 1.2;
    width: auto;
    height: 24px;
    padding: 0 6px;
    border-radius: 4px;
    cursor: pointer;
  }
  .titlebar-action:hover {
    color: var(--color-text);
    background: var(--color-surface);
  }
  .titlebar-action:focus-visible {
    outline: 2px solid var(--color-focus);
    outline-offset: 1px;
  }

  .win-content {
    flex: 1;
    overflow: auto;
    padding: 16px;
    position: relative;
    /* Contain the content's z-indexes in their own stacking context so app
       chrome (e.g. the World Map toolbar at z-index:1000, its sidebar, and
       the bottom palettes) can't paint over the window's resize handles —
       which otherwise made the window un-resizable from the covered edges. */
    isolation: isolate;
  }

  .win-content.bare {
    padding: 0;
    overflow: hidden;
  }

  /* Resize handles. Edges are 6px wide strips; corners are 14px squares
     stacked on top so the corner cursor wins where they overlap. */
  .resize {
    position: absolute;
  }
  .resize-l {
    top: 0;
    left: 0;
    bottom: 0;
    width: 6px;
    cursor: ew-resize;
  }
  .resize-r {
    top: 0;
    right: 0;
    bottom: 0;
    width: 6px;
    cursor: ew-resize;
  }
  .resize-b {
    left: 0;
    right: 0;
    bottom: 0;
    height: 6px;
    cursor: ns-resize;
  }
  .resize-bl {
    left: 0;
    bottom: 0;
    width: 14px;
    height: 14px;
    cursor: sw-resize;
    z-index: 1;
  }
  .resize-br {
    right: 0;
    bottom: 0;
    width: 14px;
    height: 14px;
    cursor: se-resize;
    z-index: 1;
  }
  .window.maximized .resize {
    display: none;
  }
</style>
