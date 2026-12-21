<script lang="ts">
  import CommandPalette from './CommandPalette.svelte';
  import { ChevronUp } from 'lucide-svelte';
  import { windowStore, type AppId } from '$lib/os/windows-store.js';
  import { APP_CATALOG, DOCK_ORDER } from '$lib/os/app-catalog.js';
  import { entities } from '$lib/stores/entities.js';
  import { nodeColorFor } from '$lib/relationship-colors.js';

  let { storyName, showStories }: { storyName: string; showStories: () => void } = $props();

  // Dock items derived from the shared catalog. Order comes from DOCK_ORDER;
  // when dock customization lands it will resolve from preferences instead.
  const DOCK_APPS = DOCK_ORDER.map((id) => ({
    id,
    label: APP_CATALOG[id].title,
    // DOCK_ORDER entries are required to declare an icon in app-catalog.ts;
    // the non-null assertion documents that contract for the type-checker.
    icon: APP_CATALOG[id].icon!
  }));

  type GroupedWindow = {
    appId: AppId;
    label: string;
    icon: string;
    windows: typeof $windowStore;
  };

  /* Hovering a dock group surfaces a list of all windows in that group; click
     any item to raise that window. ~200ms close timer lets the cursor travel
     from icon → popover via the visual gap without premature dismissal.
     Clicking the icon also toggles (touch / keyboard fallback). */
  const HOVER_CLOSE_MS = 200;
  let hoveredAppId: AppId | null = $state(null);
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  function showPopover(appId: AppId) {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    hoveredAppId = appId;
  }

  function scheduleClose() {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      hoveredAppId = null;
      closeTimer = null;
    }, HOVER_CLOSE_MS);
  }

  function dismissNow() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    hoveredAppId = null;
  }

  // Cancel pending close-delay timer on unmount.
  $effect(() => () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  });

  // Character index — must match Timeline/graph indexing so swatches align.
  const characterIndexById = $derived.by(() => {
    const m = new Map<string, number>();
    $entities.filter((e) => e.type === 'Character').forEach((e, i) => m.set(e.id, i));
    return m;
  });

  // Shared O(1) entity lookup for the picker's per-row label/subtitle/swatch
  // helpers — without it each row did up to 3 linear $entities.find() scans.
  const entityById = $derived.by(() => {
    const m = new Map<string, (typeof $entities)[number]>();
    for (const e of $entities) m.set(e.id, e);
    return m;
  });

  function pickerLabel(win: (typeof $windowStore)[number], fallback: string): string {
    if (win.characterDraft) return 'New Character';
    if (win.appId === 'story-player') return 'Story Player';
    // FocusedGraph: synthesize a name from the focal set since FG
    // windows aren't bound to a single entity.
    if (win.appId === 'focused-graph') {
      const focals = win.focalSet ?? [];
      if (focals.length === 0) return 'Focused Graph (no focal)';
      const names = focals.slice(0, 2).map((id) => {
        const e = entityById.get(id);
        return e?.name ?? id.slice(0, 6);
      });
      if (focals.length === 1) return names[0];
      if (focals.length === 2) return `${names[0]}, ${names[1]}`;
      return `${names[0]} + ${focals.length - 1} others`;
    }
    if (!win.entityId) return fallback;
    const entity = entityById.get(win.entityId);
    return entity?.name ?? fallback;
  }

  function pickerSubtitle(win: (typeof $windowStore)[number]): string | null {
    if (win.appId === 'story-player') return 'Player';
    if (win.appId === 'focused-graph') return 'Focused Graph';
    if (!win.entityId) return null;
    const entity = entityById.get(win.entityId);
    return entity?.type ?? null;
  }

  function pickerSwatch(win: (typeof $windowStore)[number]): string | null {
    if (!win.entityId) return null;
    const entity = entityById.get(win.entityId);
    if (!entity) return null;
    return nodeColorFor(entity, characterIndexById.get(entity.id));
  }

  function pickerIcon(win: (typeof $windowStore)[number], fallback: string): string {
    return APP_CATALOG[win.appId].pickerIcon ?? fallback;
  }

  const grouped = $derived(() => {
    const map = new Map<AppId, GroupedWindow>();
    for (const app of DOCK_APPS) {
      map.set(app.id, { appId: app.id, label: app.label, icon: app.icon, windows: [] });
    }
    for (const win of $windowStore) {
      // Child appIds (e.g. focused-graph) are hoisted to their parent dock group.
      const targetAppId = win.characterDraft ? 'character-editor' : APP_CATALOG[win.appId].parent ?? win.appId;
      const group = map.get(targetAppId);
      if (group) group.windows.push(win);
    }
    return [...map.values()];
  });
</script>

<nav class="taskbar" aria-label="Workspace">
  <div class="dock">
    <div class="dock-tools">
      <button class="story-switch" title={storyName} aria-label={`Switch stories: ${storyName}`} aria-haspopup="dialog" onclick={showStories}>
        <span>{storyName}</span><ChevronUp size={16} aria-hidden="true" />
      </button>
      <CommandPalette />
    </div>
    {#each grouped() as group}
      <!-- Wrap is the hover-zone: covers icon AND popover so cursor travel
           between them doesn't dismiss. Both onmouseenter and onmouseleave
           target this container; the popover renders inside it (above) so
           the gap between icon and popover counts as inside-zone. -->
      <div
        class="dock-item-wrap"
        onmouseenter={() => showPopover(group.appId)}
        onmouseleave={scheduleClose}
        role="presentation"
      >
        <button
          class="dock-btn"
          class:has-windows={group.windows.length > 0}
          onclick={() => {
            // Touch / keyboard fallback (mouseenter doesn't fire on touch).
            // Count only windows whose appId matches the group's primary —
            // hoisted children (e.g. story-player under timeline) shouldn't
            // satisfy "Timeline is open." 0 primary: open a fresh one.
            // 1 window total (necessarily the primary): minimize/focus toggle.
            // Otherwise: toggle the popover so the user can pick.
            const primaryCount = group.windows.filter((w) => w.appId === group.appId).length;
            if (primaryCount === 0) {
              windowStore.open(group.appId);
              dismissNow();
            } else if (group.windows.length === 1) {
              const win = group.windows[0];
              const covered = window.matchMedia('(max-width: 600px)').matches && windowStore.focusedWindow()?.id !== win.id;
              if (win.minimized || covered) windowStore.focus(win.id);
              else windowStore.minimize(win.id);
              dismissNow();
            } else {
              hoveredAppId = hoveredAppId === group.appId ? null : group.appId;
            }
          }}
          title={group.label}
        >
          <span class="dock-label">{group.label}</span>
          {#if group.windows.length > 1}
            <span class="count-badge">{group.windows.length}</span>
          {/if}
          {#if group.windows.length > 0}
            <span class="active-dot"></span>
          {/if}
        </button>

        {#if hoveredAppId === group.appId && group.windows.length > 0}
          <div class="window-picker">
            {#each group.windows as win (win.id)}
              {@const swatch = pickerSwatch(win)}
              {@const subtitle = pickerSubtitle(win)}
              <button
                class="picker-item"
                class:minimized={win.minimized}
                onclick={() => {
                  windowStore.focus(win.id);
                  dismissNow();
                }}
              >
                <span class="picker-icon">{pickerIcon(win, group.icon)}</span>
                {#if swatch}
                  <span class="picker-swatch" style="--c:{swatch}"></span>
                {/if}
                <span class="picker-text">
                  <span class="picker-name">{pickerLabel(win, group.label)}</span>
                  {#if subtitle}
                    <span class="picker-subtitle">{subtitle}</span>
                  {/if}
                </span>
                {#if win.minimized}
                  <span class="picker-minimized" aria-label="Minimized">▼</span>
                {/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/each}
  </div>
</nav>

<!-- Close popover on outside click (touch/keyboard fallback). -->
<svelte:window onclick={(e) => {
  if (!(e.target as HTMLElement).closest('.dock-item-wrap')) dismissNow();
}} />

<style>
  .taskbar {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    height: var(--taskbar-height);
    background: var(--color-surface-2);
    border-top: 1px solid var(--color-border);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 9000;
    padding: 0 16px;
  }

  .dock, .dock-tools {
    display: flex;
    min-width: 0;
    gap: 4px;
    align-items: center;
  }

  .story-switch {
    display: flex; align-items: center; justify-content: center; gap: 6px;
    min-width: 0; max-width: 180px; height: 32px; padding: 0 8px;
    color: var(--color-text); background: var(--color-surface);
    border: 1px solid var(--color-border); border-radius: 4px;
    font: 600 14px/1.2 var(--font-display);
  }
  .story-switch:hover { border-color: var(--color-focus); }
  .story-switch span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .story-switch :global(svg) { flex: none; color: var(--color-accent); }

  .dock-item-wrap {
    position: relative;
  }

  .dock-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 12px;
    background: transparent;
    border: none;
    border-radius: 4px;
    color: var(--color-text-muted);
    font-size: 11px;
    font-family: var(--font-ui);
    transition: background 0.12s, color 0.12s;
    cursor: pointer;
    position: relative;
  }

  .dock-btn:hover {
    background: var(--color-surface);
    color: var(--color-text);
  }

  .dock-btn.has-windows {
    color: var(--color-text);
    font-weight: 600;
  }

  .dock-label {
    font-size: 12px;
  }

  .active-dot {
    position: absolute;
    bottom: -2px;
    left: 12px;
    right: 12px;
    height: 2px;
    background: var(--color-accent);
  }

  .count-badge {
    position: static;
    background: var(--color-surface);
    color: var(--color-text-muted);
    font-size: 10px;
    font-weight: 700;
    width: 14px;
    height: 14px;
    border-radius: 3px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .window-picker {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    background: var(--color-surface-2);
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 240px;
    max-width: 320px;
    box-shadow: var(--window-shadow);
    z-index: 9001;
  }

  .picker-item {
    display: flex;
    align-items: center;
    gap: 10px;
    background: transparent;
    border: none;
    color: var(--color-text);
    font-size: 13px;
    font-family: var(--font-ui);
    padding: 7px 10px;
    border-radius: 6px;
    cursor: pointer;
    text-align: left;
    width: 100%;
  }

  .picker-item:hover {
    background: var(--color-surface);
  }

  /* Minimized rows render in a quieter style so the user can spot
     what to revive without clicking through every entry. */
  .picker-item.minimized {
    opacity: 0.55;
    font-style: italic;
  }

  .picker-icon {
    width: 24px;
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-align: center;
    color: var(--color-text-muted);
    line-height: 1;
    flex-shrink: 0;
  }

  /* Per-entity color swatch — same color as the Timeline bar / graph node. */
  .picker-swatch {
    width: 4px;
    height: 22px;
    border-radius: 2px;
    background: var(--c);
    flex-shrink: 0;
  }

  .picker-text {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }

  .picker-name {
    font-size: 13px;
    color: var(--color-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .picker-subtitle {
    font-size: 10px;
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .picker-minimized {
    color: var(--color-text-muted);
    font-size: 9px;
    flex-shrink: 0;
  }
  @media (max-width: 1000px) {
    .taskbar { padding: 2px; }
    .dock { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); width: 100%; gap: 2px; }
    .dock-tools { grid-column: 1 / -1; justify-content: center; }
    .dock-btn { width: 100%; padding: 0 2px; gap: 2px; }
    .dock-label { font-size: 11px; }
    .window-picker { position: fixed; bottom: var(--taskbar-height); }
  }
</style>
