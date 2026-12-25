<script lang="ts">
  import { boardImport, sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';
  import { graphCaption } from '$lib/features/whiteboard/graph-import.js';
  import { getActs } from '$lib/story-structure.js';
	import { storyFetch } from '$lib/story-fetch.js';
  import { trackWrite } from '$lib/stores/pending-writes.js';
  import { registerDirtyField, unregisterDirtyField } from '$lib/util/pending-commit.js';

  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { preferences } from '$lib/os/preferences-store.js';
  import { applyPreferencePatch } from '$lib/os/preferences-sync.js';
  import { entities } from '$lib/stores/entities.js';
  import { relationships } from '$lib/stores/relationships.js';
  import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
  import { playhead, isEdgeVisibleAtT, isMysteryEdgeAtT, hideOutOfScope } from '$lib/features/timeline/playhead-store.js';
  import { jumpToCause, isCausalEdgeClickable } from '$lib/features/timeline/jump-to-cause.js';
  import { windowStore, type FocusedGraphMode } from '$lib/os/windows-store.js';
  import { worldMapStore, worldMaps, worldMapsLoadStatus } from '$lib/features/map/store.js';
  import { openEntity } from '$lib/navigation.js';
  import { REL_COLOR, REL_EDGE_STYLE, REL_TYPES, nodeColorFor } from '$lib/relationship-colors.js';
  import type { RelationshipType, EntityType } from '$lib/server/db/schema.js';
  import { DEFAULT_TYPE_ORDER, NODE_W, NODE_H } from '$lib/features/graph/defaults.js';
  import type { Edge as TraversalEdge } from '$lib/features/graph/traversal.js';
  import { computeVisibleSet } from '$lib/features/graph/visible-set.js';
  import { radialLayout } from '$lib/features/graph/radial-layout.js';
  import GraphCanvas, { type GraphEdge } from '$lib/features/graph/GraphCanvas.svelte';
  import type { NodePosition } from '$lib/features/graph/radial-layout.js';
  import ContextMenu from '$lib/os/ContextMenu.svelte';
  import EntityColorPopover from '$lib/components/EntityColorPopover.svelte';
  import EditRelationshipModal from '$lib/components/EditRelationshipModal.svelte';
  import TypeOrderPanel from '$lib/components/TypeOrderPanel.svelte';
  import Legend from '$lib/features/graph/Legend.svelte';
  import {
    entityAliases,
    entityAliasesLoadStatus,
    entityAliasesSnapshotReady
  } from '$lib/stores/entity-aliases.js';
  import AliasModal from '$lib/components/AliasModal.svelte';
  import {
    buildEntityIntervalMap,
    buildActIndexById,
    buildSceneRanges,
    extractSortedSceneStarts,
    computeOutOfScope,
    classifyGhostMode,
    computeRenderedEntityIds
  } from '$lib/features/graph/scope.js';
  import {
    buildCharacterIndexById,
    buildPresentRelTypes,
    buildAliasEntityIdSet,
    filterVisibleRelationships,
    buildScenesForReveal
  } from '$lib/features/graph/view-builders.js';

  interface Props {
    windowId: string;
  }
  let { windowId }: Props = $props();

  // ── Live window state ─────────────────────────────────────────────────────
  const win = $derived($windowStore.find((w) => w.id === windowId));
  const focalSet = $derived(win?.focalSet ?? []);
  const viewMode = $derived<FocusedGraphMode>(win?.viewMode ?? 'their_worlds');

  // ── Traversal inputs ──────────────────────────────────────────────────────
  const focalSetIds = $derived(new Set(focalSet));
  const acts = $derived(
    getActs($entities)
  );

  // Edge list for traversal helpers (B2 contract).
  const edgeList = $derived<TraversalEdge[]>(
    $relationships.map((r) => ({ fromId: r.fromId, toId: r.toId, type: r.type }))
  );

  // ── Visible set (traversal output) ────────────────────────────────────────
  // Per C6 invariant: visibility is determined ONLY by viewMode + focalSet +
  // edges. Scrubber dimming layers ON TOP via dimmedNodes prop; it does NOT
  // alter this set. Layout-by-type (C5) reads this same visibleSet. The
  // mode→traversal-options mapping lives in `computeVisibleSet` so the rule
  // is unit-testable. All modes walk undirected (a focal Character reaches
  // scenes that point AT them via any directed edge); 'reachable' is
  // 2-hop, not transitive.
  const visibleSet = $derived.by(() =>
    computeVisibleSet(viewMode, focalSetIds, edgeList)
  );

  // Display set: visible neighbors UNION the focal set itself. Focal nodes
  // always render even if no edges connect them (otherwise an empty
  // 'shared' result would hide the focals you just picked, which is hostile).
  const displaySet = $derived(new Set([...visibleSet, ...focalSetIds]));

  // Notes don't render in graph apps (matches StoryGraph behavior).
  const displayEntities = $derived(
    $entities.filter((e) => displaySet.has(e.id) && e.type !== 'Note')
  );

  // Set of ids that ACTUALLY render as nodes (post-Note exclusion). Edges
  // filter against this rather than displaySet so we don't enqueue edges
  // pointing at a Note that won't exist as a node — GraphCanvas safely
  // drops those today, but matching the node-filter shape keeps the two
  // derivations consistent (Greptile P2 follow-up from PR #12).
  const displayEntityIds = $derived(new Set(displayEntities.map((e) => e.id)));

  const aliasEntityIds = $derived(buildAliasEntityIdSet($entityAliases));

  // ── View options (declared before derived scope logic that references them) ──
  // Item 4: hydrate from the global graph-toggle defaults; changing a toggle
  // writes the new default so every graph window opens with it.
  let hardFilter = $state(get(preferences).graph.hardFilter);
  let showGhostTrails = $state(get(preferences).graph.showGhostTrails);

  // codex P2: a graph window opened DURING the initial /api/preferences hydrate
  // snapshots built-in defaults; sync local state from the store UNTIL the user
  // toggles so a fresh-browser window still picks up the server-saved defaults.
  // Only writes local $state (no applyPreferencePatch) → no write-back loop.
  let graphPrefsTouched = false;
  $effect(() => {
    const g = $preferences.graph;
    if (!graphPrefsTouched) {
      hardFilter = g.hardFilter;
      showGhostTrails = g.showGhostTrails;
    }
  });

  function setHardFilter(v: boolean) {
    graphPrefsTouched = true;
    hardFilter = v;
    applyPreferencePatch({ set: { graph: { hardFilter: v } } });
  }
  function setShowGhostTrails(v: boolean) {
    graphPrefsTouched = true;
    showGhostTrails = v;
    applyPreferencePatch({ set: { graph: { showGhostTrails: v } } });
  }

  // ── Out-of-scope at playhead ───────────────────────────────────────────────
  // Pure projections of stores → derived view; see src/lib/features/graph/scope.ts.
  const entityIntervalMap = $derived(buildEntityIntervalMap($intervalsStore));
  const actIndexById = $derived(buildActIndexById($entities));
  const sceneRanges = $derived(buildSceneRanges($entities, actIndexById));
  const sortedSceneStarts = $derived(extractSortedSceneStarts(sceneRanges));

  const scenesForReveal = $derived(buildScenesForReveal(sceneRanges, $entities));

  const outOfScope = $derived(
    computeOutOfScope($playhead, entityIntervalMap, actIndexById, sceneRanges, displayEntities)
  );

  // Apply hideOutOfScope filter + alias-swap + ghost-trail re-inclusion.
  // hideOutOfScope on → strip out-of-scope ids; showGhostTrails also on →
  // keep nearby-ghost entities rendered so their edges can render as ghost
  // trails (they'll be dimmed via dimmedNodes downstream).
  const renderedEntityIds = $derived(
    computeRenderedEntityIds({
      hideOutOfScope: $hideOutOfScope,
      showGhostTrails,
      t: $playhead,
      displayEntityIds,
      outOfScope,
      entityIntervalMap,
      sortedSceneStarts,
      entityAliases: $entityAliases
    })
  );

  // ── Legend state (C4) ──────────────────────────────────────────────────────
  // Hard filter: toggling a type off hides those edges entirely (vs. scrubber
  // dimming which is a soft visual filter). In-memory per-window for v1; if
  // persistence becomes a need, move to windowStore as a per-window field.
  let enabledRelTypes = $state<Set<RelationshipType>>(new Set(REL_TYPES));

  function toggleRelType(t: RelationshipType) {
    const next = new Set(enabledRelTypes);
    if (next.has(t)) next.delete(t);
    else next.add(t);
    enabledRelTypes = next;
  }

  // Set of rel types that have at least one edge between two displayed
  // entities, BEFORE the Legend filter. Drives Legend's per-row dim for
  // absent types so the user sees which connections actually exist on
  // this view (e.g. opening FG on 2 Characters connected only by `rivals`
  // dims every other row in the legend).
  const presentRelTypes = $derived(buildPresentRelTypes($relationships, displayEntityIds));

  // ── GraphCanvas inputs ────────────────────────────────────────────────────
  const characterIndexById = $derived(buildCharacterIndexById($entities));

  const nodeColorById = $derived.by(() => {
    const m = new Map<string, string>();
    for (const e of displayEntities) {
      const color = nodeColorFor(e, characterIndexById.get(e.id));
      if (color) m.set(e.id, color);
    }
    return m;
  });

  const graphNodes = $derived(
    displayEntities
      .filter((e) => renderedEntityIds.has(e.id))
      .map((e) => ({
        id: e.id,
        type: e.type,
        name: e.name,
        color: nodeColorFor(e, characterIndexById.get(e.id)),
        avatar: e.type === 'Character' && typeof e.data?.avatar === 'string' ? e.data.avatar : undefined,
        aliasMember: aliasEntityIds.has(e.id)
      }))
  );

  // Only draw relationships whose endpoints are rendered.
  const visibleRelationships = $derived(filterVisibleRelationships($relationships, renderedEntityIds));

  const graphEdges = $derived.by(() => {
    const t = $playhead;
    const edges: GraphEdge[] = [];
    for (const r of visibleRelationships) {
      const inWindow = isEdgeVisibleAtT(r, t);
      // Fallback to 'other' for any legacy pre-migration type that survives a
      // deploy-before-migration window (drizzle/0011). REL_COLOR has the same
      // defensive shape on the color line below.
      const style = REL_EDGE_STYLE[r.type] ?? REL_EDGE_STYLE.other;
      const mystery = isMysteryEdgeAtT(r, t);

      // Ghost mode: show edges near the playhead that aren't currently active.
      // Proximity is scene-granular (≤2 scene boundaries crossed, fallback ≤1 act).
      const ghostMode = t === null
        ? null
        : classifyGhostMode(
            r,
            { t, sortedSceneStarts, entityIntervalMap, outOfScope },
            { inWindow, mystery, showGhostTrails }
          );

      // Legend hard filter: skip disabled types unless they're showing as a ghost trail
      if (!enabledRelTypes.has(r.type) && ghostMode === null) continue;
      if (!inWindow && hardFilter && ghostMode === null) continue;
      const ghostEntityId = ghostMode !== null
        ? (outOfScope.has(r.fromId) ? r.fromId : r.toId)
        : null;
      edges.push({
        id: r.id,
        fromId: r.fromId,
        toId: r.toId,
        color: ghostEntityId !== null
          ? (nodeColorById.get(ghostEntityId) ?? REL_COLOR[r.type] ?? 'var(--color-rel-other)')
          : (REL_COLOR[r.type] ?? 'var(--color-rel-other)'),
        label: r.label ?? r.type.replace(/_/g, ' '),
        dimmed: !mystery && !ghostMode && (outOfScope.has(r.fromId) || outOfScope.has(r.toId) || (!inWindow && !hardFilter)),
        dasharray: style.dasharray,
        width: style.width,
        arrow: style.arrow,
        startPosition: r.startPosition,
        endPosition: r.endPosition,
        mysteryMode: mystery,
        ghostMode,
        // WM3 Slice 5 (D5): only scoped, non-mystery caused_by edges jump on
        // click; the pointer-cursor affordance is gated identically (shared
        // predicate so the spoiler guard lives in one place).
        clickable: isCausalEdgeClickable(r, mystery)
      });
    }
    // Alias edges: dashed "aka" line per pair where both endpoints are visible
    for (const alias of $entityAliases) {
      if (!renderedEntityIds.has(alias.primaryEntityId) || !renderedEntityIds.has(alias.aliasEntityId)) continue;
      if (alias.revealedAtPosition != null && t != null && t < alias.revealedAtPosition) continue;
      edges.push({
        id: `alias-${alias.id}`,
        fromId: alias.primaryEntityId,
        toId: alias.aliasEntityId,
        color: 'var(--color-rel-other)',
        label: 'aka',
        dimmed: false,
        dasharray: '1 2',
        width: 1,
        arrow: false
      });
    }
    // Ghost edges emitted first → render behind normal edges in SVG
    return [...edges.filter((e) => e.ghostMode), ...edges.filter((e) => !e.ghostMode)];
  });

  // Reference to the canvas for out-of-band position updates (reseed) +
  // refit calls after layout-by-type mutates positions. Set via bind:this.
  let canvas: GraphCanvas | undefined = $state();

  // ── Position seed (per-window first, per-entity fallback) ─────────────────
  let initialPositions = $state<Record<string, NodePosition>>({});
  // Pinned set: ids whose pinned column is 1 in this window's
  // window_canvas_state. Drives both the pin/unpin menu state and C5
  // layout-by-type (pinned nodes stay put).
  let pinnedSet = $state<Set<string>>(new Set());
  // Live mirror of current node positions. The canvas owns nodePos
  // internally, but C5 needs to read centroid-of-pinned to compute the
  // shift step. Mirrors via onNodePositionChange + the initial seed.
  let currentPositions = $state<Record<string, NodePosition>>({});

  // Seed-from-state flags. `winMapLoaded` flips true after onMount's
  // fetch settles; `radialSeeded` flips true once we've laid out a
  // first-open radial seed. Both gate the $effect below so the radial
  // pass runs ONCE (when winMap is empty AND displayEntities is
  // populated) and then never again — subsequent changes to the focal
  // set would otherwise re-snap user-dragged positions back to the
  // ring.
  let winMapLoaded = $state(false);
  let radialSeeded = $state(false);

  function loadMaps() {
    void worldMapStore.loadMaps().catch(() => {});
  }

  onMount(() => {
    intervalsStore.load();
    void entityAliases.load().catch(() => {});
    loadMaps();
    void (async () => {
      // FG canvas is independent of StoryGraph: each FG window has
      // its own per-window state (Lane A). We don't inherit the
      // StoryGraph seed (`/api/canvas-positions`) because that
      // canvas is much wider than an FG window and produced offscreen-
      // clipping or unreadably-zoomed-out fits.
      const winRes = await storyFetch(`/api/canvas-positions/window/${windowId}`).catch(() => null);
      type WinRow = {
        entityId: string;
        x: number;
        y: number;
        pinned: number;
      };
      const winRows: WinRow[] = winRes?.ok ? await winRes.json() : [];
      const winMap = Object.fromEntries(
        winRows.map((r) => [r.entityId, { x: r.x, y: r.y, w: NODE_W, h: NODE_H }])
      );
      pinnedSet = new Set(winRows.filter((r) => r.pinned === 1).map((r) => r.entityId));

      if (winRows.length > 0) {
        // Subsequent open — restore saved positions immediately.
        // Skip the radial-seed effect by marking it already done.
        initialPositions = winMap;
        currentPositions = { ...initialPositions };
        radialSeeded = true;
      }
      winMapLoaded = true;
    })();
  });

  // First-open radial seed: laid out once when displayEntityIds settles.
  // Replaces GraphCanvas's grid auto-place fallback for the FG case,
  // which produced a cascade-row look (focal + neighbors strung along
  // a single line at y=60). Radial reads as a graph: focal at center,
  // neighbors on a ring around it.
  $effect(() => {
    if (radialSeeded || !winMapLoaded) return;
    if (displayEntityIds.size === 0) return;
    const positions = radialLayout(focalSetIds, [...displayEntityIds]);
    initialPositions = positions;
    currentPositions = { ...positions };
    radialSeeded = true;
  });


  // ── Position persistence (per-node debounce; per-window endpoint) ─────────
  // Greptile P2 on PR #12: see StoryGraph for the same fix rationale. Per-node
  // map preserves rapid-re-drag coalescing of the same node without canceling
  // a different node's pending PUT.
  const saveTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; commit: () => Promise<Response> }>();
  onMount(() => {
    const handle = { commitNow: async () => {
      await layoutLock;
      await Promise.all([...saveTimers.values()].map(({ timer, commit }) => {
        clearTimeout(timer);
        return commit();
      }));
    } };
    registerDirtyField(handle);
    return () => {
      unregisterDirtyField(handle);
      // Closing removes this window's rows. On other unmounts the window
      // can return, so include the queued save in the sign-out barrier.
      if (get(windowStore).some(w => w.id === windowId)) {
        void trackWrite(handle.commitNow().catch(() => {}));
      } else {
        for (const { timer } of saveTimers.values()) clearTimeout(timer);
        saveTimers.clear();
      }
    };
  });
  function onNodePositionChange(id: string, p: NodePosition) {
    // Mirror so C5 can compute centroid(pinnedSet) without re-fetching.
    currentPositions = { ...currentPositions, [id]: p };
    const existing = saveTimers.get(id);
    if (existing) clearTimeout(existing.timer);
    const commit = () => {
      saveTimers.delete(id);
      return storyFetch(`/api/canvas-positions/window/${windowId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entityId: id,
          x: Math.round(p.x),
          y: Math.round(p.y),
          width: Math.round(p.w),
          height: Math.round(p.h),
          // Preserve pin state when persisting a drag — dragging a pinned
          // node updates its position but should NOT unpin it.
          pinned: pinnedSet.has(id) ? 1 : 0
        })
      });
    };
    saveTimers.set(id, { timer: setTimeout(() => void commit().catch(() => {}), 500), commit });
  }

  // ── Pin / Unpin (C3 menu item; C5 reads pinnedSet) ────────────────────────
  function togglePin(id: string) {
    const wasPinned = pinnedSet.has(id);
    const next = new Set(pinnedSet);
    if (wasPinned) next.delete(id);
    else next.add(id);
    pinnedSet = next;

    // Position-fallback chain so the persist always fires (Greptile P2 on
    // PR #13: silent pin-drop when currentPositions[id] is undefined). A
    // right-clickable node has been rendered, but the host's currentPositions
    // mirror only updates on drag — auto-placed nodes fall through to the
    // initialPositions seed, then to a sane (0,0) default for the very rare
    // race where a brand-new node is right-clicked before its position
    // surfaces. Lazy-population spec (Lane A) accepts arbitrary x/y on
    // first write.
    const p =
      currentPositions[id] ?? initialPositions[id] ?? { x: 0, y: 0, w: NODE_W, h: NODE_H };
    const newPinned = !wasPinned;

    void (async () => {
      try {
        const res = await storyFetch(`/api/canvas-positions/window/${windowId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entityId: id,
            x: Math.round(p.x),
            y: Math.round(p.y),
            width: Math.round(p.w),
            height: Math.round(p.h),
            pinned: newPinned ? 1 : 0
          })
        });
        if (!res.ok) throw new Error(`pin toggle failed: ${res.status}`);
      } catch (err) {
        // Roll back the local pin state so the UI matches the server.
        const rollback = new Set(pinnedSet);
        if (newPinned) rollback.delete(id);
        else rollback.add(id);
        pinnedSet = rollback;
        console.warn('FocusedGraph: pin toggle failed, rolling back', err);
      }
    })();
  }

  // ── C5: Layout by type ────────────────────────────────────────────────────
  // Window-local async lock per the locked plan: two simultaneous "Layout by
  // type" clicks within ONE window queue, but cross-window concurrent layout
  // is independent (per-window canvas means no cross-talk). The lock is just
  // a Promise chain — the next layout awaits the current one.
  let layoutLock: Promise<void> = Promise.resolve();
  // Queue depth instead of a boolean: incremented synchronously on click
  // (before the .then() callback fires) and decremented when the work
  // finishes. This avoids two UX bugs the boolean had:
  //   1. Click #2 queued behind click #1 had no indicator until click #1
  //      finished and click #2's body started — counterintuitive when
  //      the user sees their click "do nothing".
  //   2. Between click #1's finally (sets false) and click #2's body
  //      (sets true), the indicator flickered off for a microtask.
  let layoutQueueDepth = $state(0);
  const isLayingOut = $derived(layoutQueueDepth > 0);

  async function layoutByType() {
    layoutQueueDepth++;
    layoutLock = layoutLock.then(async () => {
      // Hoist snapshots so the catch can roll back. Hoist applied-flag so we
      // don't restore on early-return paths (newPositions.length === 0).
      const positionsBefore = currentPositions;
      const initialBefore = initialPositions;
      let optimisticApplied = false;

      try {
        const { layoutByType: runLayout } = await import('$lib/features/graph/type-layout.js');
        const typeOrder = win?.typeOrder ?? DEFAULT_TYPE_ORDER;

        // Build inputs from the current visible set. Notes excluded as in
        // graphNodes; edges already filtered by displayEntityIds + Legend.
        // Over-estimate per-node rendered width: name @ ~9px/char +
        // 100px constant covers padding, gap, and the type-tag suffix.
        const layoutNodes = graphNodes.map((e) => ({
          id: e.id,
          type: e.type,
          width: Math.max(180, e.name.length * 9 + 100),
          height: NODE_H
        }));
        // Only include currently-visible entities. currentPositions accumulates
        // stale entries from prior display states; stale pinned positions skew
        // pinnedCentroid and shift the unpinned cluster away from visible pins.
        const displayEntityIdSet = new Set(graphNodes.map((e) => e.id));
        const positionsForCentroid = Object.entries(currentPositions)
          .filter(([id]) => displayEntityIdSet.has(id))
          .map(([id, p]) => ({ id, x: p.x, y: p.y }));

        const newPositions = runLayout({
          nodes: layoutNodes,
          pinnedIds: pinnedSet,
          currentPositions: positionsForCentroid,
          typeOrder
        });

        if (newPositions.length === 0) return;

        // Apply to local mirror so the UI updates immediately.
        const updates: Record<string, NodePosition> = {};
        for (const np of newPositions) {
          updates[np.id] = {
            x: np.x,
            y: np.y,
            w: NODE_W,
            h: NODE_H
          };
        }
        currentPositions = { ...currentPositions, ...updates };
        initialPositions = { ...initialPositions, ...updates };
        // Push the new positions THROUGH GraphCanvas so the visible nodes
        // animate to their new spots immediately (rather than appearing
        // only after a window remount). canvas.reseed() merges into
        // GraphCanvas's internal nodePos and re-fits.
        canvas?.reseed(updates);
        optimisticApplied = true;

        // Atomic batch write via A3.
        const res = await storyFetch(`/api/canvas-positions/window/${windowId}/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            newPositions.map((np) => ({
              entityId: np.id,
              x: Math.round(np.x),
              y: Math.round(np.y),
              width: NODE_W,
              height: NODE_H,
              pinned: pinnedSet.has(np.id) ? 1 : 0
            }))
          )
        });
        if (!res.ok) {
          // Roll back the optimistic update so the UI matches the server.
          // reseed() pushes positionsBefore back into the canvas so the
          // visual reverts too — without it the nodes would stay at the
          // new positions even though the data layer reverted.
          currentPositions = positionsBefore;
          initialPositions = initialBefore;
          canvas?.reseed(positionsBefore);
          console.warn(
            `FocusedGraph: layout-by-type batch write failed (${res.status}), rolled back`
          );
        }
      } catch (err) {
        // CRITICAL (Greptile P1 on PR #13): swallow errors so the lock
        // chain stays alive. Without this catch, a network error / CORS
        // abort / offline state would leave layoutLock as a rejected
        // promise; every future layoutByType() click would chain
        // .then(callback) on it and silently no-op for the lifetime of
        // the window. Always roll back the optimistic update if it landed.
        if (optimisticApplied) {
          currentPositions = positionsBefore;
          initialPositions = initialBefore;
          canvas?.reseed(positionsBefore);
        }
        console.warn('FocusedGraph: layout-by-type failed, rolled back', err);
      } finally {
        layoutQueueDepth--;
      }
    });
    return layoutLock;
  }

  function setTypeOrder(next: EntityType[]) {
    windowStore.setTypeOrder(windowId, next);
  }

  // ── Focal-set mutation (RULE: reassign, never push) ───────────────────────
  async function removeFromFocalSet(id: string, restoreGraphFocus = false) {
    const focusId = graphNodes.find((node) => node.id !== id)?.id ?? id;
    const next = focalSet.filter((x) => x !== id);
    windowStore.setFocalSet(windowId, next);
    if (restoreGraphFocus) {
      await tick();
      canvas?.focusNode(focusId);
    }
  }

  function setMode(mode: FocusedGraphMode) {
    windowStore.setViewMode(windowId, mode);
  }

  // Look up an entity's display name for chips / tooltips.
  function nameOf(id: string): string {
    return $entities.find((e) => e.id === id)?.name ?? '(deleted)';
  }

  // ── Alias position swap ────────────────────────────────────────────────────
  // When an alias enters scope: snap it to the primary's current canvas
  // position so the two entities stack at the same spot.
  // When the alias exits scope: snap the primary to the alias's current
  // position — so if the alias was dragged while in scope, the primary picks
  // up at that spot rather than teleporting back to its pre-alias location.
  let snappedAliasIds = new Set<string>();
  $effect(() => {
    // Capture reactive deps synchronously (registers tracking, snapshots values).
    const t = $playhead;
    const aliases = $entityAliases;
    const scope = outOfScope;
    // Defer position reads/writes to a microtask so:
    // (a) GraphCanvas's auto-placement effect has run first — getPosition()
    //     returns valid coords for nodes that just entered `nodes`.
    // (b) Reading and writing nodePos (via getPosition/reseed) happens outside
    //     the reactive tracking scope — no read-write cycle, no
    //     effect_update_depth_exceeded error.
    queueMicrotask(() => {
      const updates: Record<string, NodePosition> = {};
      const newlySnapped = new Set<string>();
      for (const alias of aliases) {
        const id = alias.aliasEntityId;
        const isRevealed =
          t !== null &&
          !scope.has(id) &&
          (alias.revealedAtPosition === null || t >= alias.revealedAtPosition);
        if (isRevealed && !snappedAliasIds.has(id)) {
          // Alias entering scope: full position swap.
          // Alias → primary's position; primary → alias's position (becomes ghost trail).
          const primaryPos = canvas?.getPosition(alias.primaryEntityId) ?? currentPositions[alias.primaryEntityId] ?? initialPositions[alias.primaryEntityId];
          const aliasPos = canvas?.getPosition(id);
          if (primaryPos) updates[id] = { x: primaryPos.x, y: primaryPos.y, w: primaryPos.w, h: primaryPos.h };
          if (aliasPos) updates[alias.primaryEntityId] = { x: aliasPos.x, y: aliasPos.y, w: aliasPos.w, h: aliasPos.h };
          newlySnapped.add(id);
        } else if (!isRevealed && snappedAliasIds.has(id)) {
          // Alias exiting scope: full position swap back.
          // Primary → alias's current position; alias → primary's current position.
          const primaryPos = canvas?.getPosition(alias.primaryEntityId);
          const aliasPos = canvas?.getPosition(id);
          if (aliasPos) updates[alias.primaryEntityId] = { x: aliasPos.x, y: aliasPos.y, w: aliasPos.w, h: aliasPos.h };
          if (primaryPos) updates[id] = { x: primaryPos.x, y: primaryPos.y, w: primaryPos.w, h: primaryPos.h };
          snappedAliasIds.delete(id);
        } else if (!isRevealed) {
          snappedAliasIds.delete(id);
        }
      }
      if (Object.keys(updates).length > 0) {
        canvas?.reseed(updates, { fit: false });
        for (const id of newlySnapped) snappedAliasIds.add(id);
      }
    });
  });

  // ── Right-click context menu ───────────────────────────────────────────────
  // FG variant per Phase 1B C3: focal nodes get "Remove from focal set"
  // instead of "Open Focused Graph"; non-focal nodes get an "Add to focal
  // set" affordance so the user can grow the focal selection without going
  // back to StoryGraph.
  let contextMenu = $state<{ entityId: string; x: number; y: number } | null>(null);
  let recolorMenu = $state<{ entityId: string; x: number; y: number } | null>(null);
  let editRelMenu = $state<{ relationshipId: string; x: number; y: number } | null>(null);
  let aliasModal = $state<{ entity: { id: string; type: string; name: string } } | null>(null);

  function addToFocalSet(id: string) {
    if (focalSetIds.has(id)) return;
    windowStore.setFocalSet(windowId, [...focalSet, id]);
  }

  const contextMenuItems = $derived.by(() => {
    if (!contextMenu) return [];
    const id = contextMenu.entityId;
    const isFocal = focalSetIds.has(id);
    const isPinned = pinnedSet.has(id);
    const entity = $entities.find((e) => e.id === id);
    const hasLinkedMap =
      entity?.type === 'Location' && $worldMaps.some((m) => m.locationId === id);
    const items: Array<{ label: string; disabled?: boolean; onSelect: () => void }> = [
      { label: 'Send entity to whiteboard…', onSelect: () => sendReferenceToBoard({ kind: 'entity', id }, entity?.name ?? 'Entity') },
      ...graphMenuItems,
      {
        label: 'Open in window',
        onSelect: () => openEntity(id)
      }
    ];
    if (hasLinkedMap) {
      items.push({ label: 'Open map', onSelect: () => windowStore.open('world-map', id) });
    }
    if (isFocal) {
      items.push({
        label: 'Remove from focal set',
        onSelect: () => void removeFromFocalSet(id, true)
      });
    } else {
      items.push({
        label: 'Add to focal set',
        onSelect: () => addToFocalSet(id)
      });
    }
    items.push({
      label: isPinned ? 'Unpin from canvas' : 'Pin to canvas',
      onSelect: () => togglePin(id)
    });
    items.push({
      label: 'Layout by type',
      onSelect: () => void layoutByType()
    });
    items.push({
      label: 'Recolor…',
      onSelect: () => {
        if (contextMenu) recolorMenu = { entityId: id, x: contextMenu.x, y: contextMenu.y };
        contextMenu = null;
      }
    });
    items.push({
      label: 'Mark as alias of…',
      onSelect: () => {
        const entity = $entities.find((e) => e.id === id);
        if (entity) aliasModal = { entity };
        contextMenu = null;
      }
    });
    return items;
  });

  // Settings panel toggle (C7 panel anchored to the header).
  let settingsOpen = $state(false);
  let legendOpen = $state(true);
  let edgeLabelsVisible = $state(true);
  const currentTypeOrder = $derived<EntityType[]>(win?.typeOrder ?? DEFAULT_TYPE_ORDER);
  let graphMenu = $state<{ x: number; y: number } | null>(null);
  let exportError = $state('');
  function sendGraph(kind: 'diagram' | 'snapshot') {
    if (!canvas) return;
    try {
      const name = `Focused graph: ${focalSet.map(nameOf).join(', ')} (${viewMode === 'their_worlds' ? 'Immediate connections' : viewMode === 'shared' ? 'Intersections' : 'Within two hops'})`;
      const graph = canvas.capture();
      if (!graph.nodes.length) throw new Error('This graph has no visible entities to add.');
      boardImport.set({ kind, name, graph, caption: graphCaption(name, { time: $playhead, hardFilter, hideOutOfScope: $hideOutOfScope,
        ghostTrails: showGhostTrails, labels: edgeLabelsVisible, relationships: [...enabledRelTypes] }) });
      exportError = '';
    } catch (cause) { exportError = cause instanceof Error ? cause.message : 'Could not capture the graph. Try again.'; }
  }
  const graphMenuItems = $derived([
    { label: 'Send graph snapshot to whiteboard…', disabled: !graphNodes.length, onSelect: () => sendGraph('snapshot') },
    { label: 'Send editable diagram to whiteboard…', disabled: !graphNodes.length, onSelect: () => sendGraph('diagram') }
  ]);

</script>

<svelte:window
  onclick={(e) => {
    if (!settingsOpen) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest('.fg-settings') || t?.closest('.fg-settings-btn') || t?.closest('.fg-mode')) return;
    settingsOpen = false;
  }}
/>

{#if !$entityAliasesSnapshotReady && ($entityAliasesLoadStatus === 'idle' || $entityAliasesLoadStatus === 'loading')}
  <div class="graph-load" role="status">Loading aliases…</div>
{:else if !$entityAliasesSnapshotReady && $entityAliasesLoadStatus === 'error'}
  <div class="graph-load" role="alert">
    <span>Couldn't load aliases.</span>
    <button onclick={() => void entityAliases.load().catch(() => {})}>Retry</button>
  </div>
{:else}
{#if $entityAliasesLoadStatus === 'error' || $worldMapsLoadStatus === 'error'}
  <div class="graph-refresh" role="alert">
    {#if $entityAliasesLoadStatus === 'error'}<span>Couldn't refresh aliases. <button onclick={() => void entityAliases.load().catch(() => {})}>Retry</button></span>{/if}
    {#if $worldMapsLoadStatus === 'error'}<span>Couldn't load maps. <button onclick={loadMaps}>Retry</button></span>{/if}
  </div>
{/if}
<div class="fg">
  <header class="fg-header">
    <label class="fg-mode">
      <span class="fg-mode-label">View</span>
      <select
        value={viewMode}
        onchange={(e) => setMode((e.currentTarget as HTMLSelectElement).value as FocusedGraphMode)}
      >
        <option value="their_worlds">Immediate connections</option>
        <option value="shared">Intersections</option>
        <option value="reachable">Within two hops</option>
      </select>
    </label>
    <div class="fg-chips">
      {#each focalSet as id (id)}
        <span class="chip">
          {nameOf(id)}
          <button
            class="chip-x"
            title="Remove from focal set"
            aria-label="Remove {nameOf(id)} from focal set"
            onclick={() => removeFromFocalSet(id)}
          >×</button>
        </span>
      {/each}
      {#if focalSet.length === 0}
        <span class="chip-empty">No focal entities yet — right-click an entity in Story Graph and choose "Open Focused Graph".</span>
      {/if}
    </div>
    <button class="fg-settings-btn graph-send" aria-label="Send graph to whiteboard" title="Send graph to whiteboard" disabled={!graphNodes.length} onclick={event => { const rect = event.currentTarget.getBoundingClientRect(); graphMenu = { x: rect.left, y: rect.bottom }; }}>Whiteboard…</button>
    <button
      class="fg-settings-btn"
      title="Reset view (discard layout, return to default)"
      aria-label="Reset view"
      onclick={() => {
        // Clear local + canvas positions and the radial-seeded flag.
        // The radial-seed $effect then re-runs and lays focals at
        // the canvas center with peripherals on a ring around it —
        // the FG's "default" unstructured state. Session-scoped:
        // server keeps the user's last-saved positions for reload.
        initialPositions = {};
        currentPositions = {};
        radialSeeded = false;
        canvas?.resetPositions();
      }}
    >↻</button>
    <button
      class="fg-settings-btn"
      class:open={settingsOpen}
      title="Layout settings"
      aria-label="Toggle layout settings"
      aria-expanded={settingsOpen}
      onclick={() => (settingsOpen = !settingsOpen)}
    >⚙</button>
  </header>

  <div class="fg-canvas">
    {#if viewMode === 'shared' && focalSetIds.size < 2}
      <div class="fg-mode-hint" role="note">
        Pick a second focal to see what they have in common.
      </div>
    {/if}
    <GraphCanvas
      bind:this={canvas}
      nodes={graphNodes}
      edges={graphEdges}
      dimmedNodes={outOfScope}
      {initialPositions}
      onNodeOpen={openEntity}
      {onNodePositionChange}
      onContextMenu={(id, x, y) => (contextMenu = { entityId: id, x, y })}
  onCanvasContextMenu={(x, y) => (graphMenu = { x, y })}
      onEdgeContextMenu={(id, x, y) => (editRelMenu = { relationshipId: id, x, y })}
      onEdgeClick={(id) => jumpToCause($relationships.find((r) => r.id === id))}
      showEdgeLabels={edgeLabelsVisible}
    >
      {#snippet emptyState()}
        <div class="fg-empty">
          <p>Pick a focal entity to start.</p>
        </div>
      {/snippet}

      {#snippet nodeBadge({ id })}
        {#if pinnedSet.has(id)}
          <span
            class="pin-badge"
            title="Pinned to canvas (excluded from Layout by type)"
            aria-label="Pinned"
          >📌</span>
        {/if}
      {/snippet}

      {#snippet nodeOverlay({ id })}
        {#if !focalSetIds.has(id)}
          <button
            type="button"
            class="add-focal-btn"
            title="Add to focal set"
            aria-label="Add to focal set"
            onclick={async (e) => {
              e.stopPropagation();
			  const node = (e.currentTarget as HTMLElement)
				  .closest('.node-shell')
				  ?.querySelector<HTMLElement>('[data-entity-id]');
              addToFocalSet(id);
			  await tick();
			  node?.focus();
            }}
          >+</button>
        {/if}
      {/snippet}
    </GraphCanvas>

    <!-- Legend stack: toggle button + (when open) Legend above it.
         Toggle stays at bottom-left whether the legend is open or
         closed; legend renders ABOVE the button when shown. -->
    <div class="fg-legend-wrap">
      {#if legendOpen}
        <Legend
          enabled={enabledRelTypes}
          onToggle={toggleRelType}
          presentTypes={presentRelTypes}
          {edgeLabelsVisible}
          onToggleEdgeLabels={() => (edgeLabelsVisible = !edgeLabelsVisible)}
          {showGhostTrails}
        />
      {/if}
      <button
        type="button"
        class="fg-settings-btn fg-legend-btn"
        class:open={legendOpen}
        title={legendOpen ? 'Hide legend' : 'Show legend'}
        aria-label={legendOpen ? 'Hide legend' : 'Show legend'}
        aria-pressed={legendOpen}
        onclick={() => (legendOpen = !legendOpen)}
      >☰</button>
    </div>

    <!-- Settings panel: bottom-right, toggle via header gear -->
    {#if settingsOpen}
      <div class="fg-settings">
        <TypeOrderPanel
          value={currentTypeOrder}
          onChange={setTypeOrder}
          onApply={() => void layoutByType()}
        />
        <label class="fg-settings-row">
          <span>Scrubbing</span>
          <select
            value={hardFilter ? 'hard' : 'soft'}
            onchange={(e) => setHardFilter((e.currentTarget as HTMLSelectElement).value === 'hard')}
          >
            <option value="hard">Hide edges</option>
            <option value="soft">Dim edges</option>
          </select>
        </label>
        <label class="fg-settings-row">
          <span>Ghost trails</span>
          <input
            type="checkbox"
            checked={showGhostTrails}
            onchange={(e) => setShowGhostTrails((e.currentTarget as HTMLInputElement).checked)}
          />
        </label>
        <label class="fg-settings-row">
          <span>Hide out of scope</span>
          <input type="checkbox" checked={$hideOutOfScope} onchange={() => hideOutOfScope.set(!$hideOutOfScope)} />
        </label>
      </div>
    {/if}

    {#if isLayingOut}
      <div class="fg-laying-out" aria-live="polite">Laying out…</div>
    {/if}
  </div>
</div>

{#if exportError}<div class="graph-export-error" role="alert">{exportError}</div>{/if}
{#if graphMenu}<ContextMenu items={graphMenuItems} x={graphMenu.x} y={graphMenu.y} onClose={() => (graphMenu = null)} />{/if}

{#if contextMenu}
  <ContextMenu
    items={contextMenuItems}
    x={contextMenu.x}
    y={contextMenu.y}
    onClose={() => (contextMenu = null)}
  />
{/if}

{#if recolorMenu}
  {@const recolorEntity = $entities.find((e) => e.id === recolorMenu!.entityId)}
  {#if recolorEntity}
    <EntityColorPopover
      entity={recolorEntity}
      x={recolorMenu.x}
      y={recolorMenu.y}
      onClose={() => (recolorMenu = null)}
    />
  {/if}
{/if}

{#if editRelMenu}
  {@const rel = $relationships.find((r) => r.id === editRelMenu!.relationshipId)}
  {#if rel}
    <EditRelationshipModal
      relationship={rel}
      {acts}
      scenes={scenesForReveal}
      onSave={async (fields) => {
        await relationships.updateRelationship(rel.id, fields);
        editRelMenu = null;
      }}
      onClose={() => (editRelMenu = null)}
    />
  {/if}
{/if}

{#if aliasModal}
  <AliasModal
    entity={aliasModal.entity}
    allEntities={$entities}
    {acts}
    scenes={scenesForReveal}
    onSave={async (primaryEntityId, revealedAtPosition) => {
      await entityAliases.createAlias(primaryEntityId, aliasModal!.entity.id, revealedAtPosition);
      aliasModal = null;
    }}
    onClose={() => (aliasModal = null)}
  />
{/if}

{/if}

<style>
  .fg-settings-btn.graph-send { width: auto; padding: 0 8px; font-size: 11px; }
  .graph-export-error { position: absolute; left: 12px; bottom: 12px; padding: 8px; background: var(--color-surface); color: var(--color-danger); }
	.graph-load { min-height: 100%; display: grid; place-content: center; gap: 10px; color: var(--color-text-muted); }
	.graph-refresh { position: absolute; z-index: 8; margin: 10px; padding: 8px; background: var(--color-surface-2); color: var(--color-text); }
  .fg {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--color-surface);
  }

  .fg-header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-2);
    flex-wrap: wrap;
  }

  .fg-mode {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .fg-mode-label {
    font-family: var(--font-ui);
    font-size: 12px;
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .fg-mode select {
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    color: var(--color-text);
    padding: 4px 8px;
    border-radius: 4px;
    font-family: var(--font-ui);
    font-size: 13px;
  }

  .fg-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    flex-wrap: wrap;
    min-width: 0;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 4px 3px 10px;
    background: var(--color-accent);
    color: var(--color-on-accent);
    border-radius: 12px;
    font-family: var(--font-ui);
    font-size: 13px;
    line-height: 1.2;
  }

  .chip-x {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    line-height: 1;
    padding: 0;
  }

  .chip-x:hover {
    outline: 1px solid currentColor;
  }

  .chip-empty {
    color: var(--color-text-muted);
    font-family: var(--font-ui);
    font-size: 13px;
    font-style: italic;
  }

  .fg-canvas {
    flex: 1;
    position: relative;
    min-height: 0;
  }

  .fg-settings-btn {
    width: 28px;
    height: 28px;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text-muted);
    cursor: pointer;
    font-size: 15px;
    line-height: 1;
    flex-shrink: 0;
  }

  .fg-settings-btn.open {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border-color: var(--color-accent);
  }

  /* Bottom-left legend stack: toggle button + (when open) Legend
     above it. Button stays in the same position whether the legend
     is open or closed. */
  .fg-legend-wrap {
    position: absolute;
    bottom: 12px;
    left: 12px;
    z-index: 5;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    pointer-events: auto;
  }
  .fg-legend-btn {
    align-self: flex-start;
  }

  .fg-settings {
    position: absolute;
    bottom: 12px;
    right: 12px;
    z-index: 5;
    pointer-events: auto;
  }
  .fg-settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--color-border);
    font-family: var(--font-ui);
    font-size: 12px;
    color: var(--color-text-muted);
    cursor: default;
  }
  .fg-settings-row select {
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    color: var(--color-text);
    padding: 2px 4px;
    border-radius: 4px;
    font-family: var(--font-ui);
    font-size: 12px;
  }

  /* Hover-only "+" badge on non-focal nodes for click-to-extend.
     Top-right corner; pin badge sits at top-left so the two never
     collide. Renders inside the overlay slot which GraphCanvas only
     mounts when the node is hovered. */
  .add-focal-btn {
    position: absolute;
    top: -8px;
    right: -8px;
    width: 18px;
    height: 18px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: 14px;
    line-height: 1;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.4);
    transition: background 0.1s, border-color 0.1s, color 0.1s;
  }
  .add-focal-btn:hover {
    background: var(--color-accent);
    border-color: var(--color-accent);
    color: var(--color-on-accent);
  }

  /* Mode-specific hint banner (e.g. shared mode needs ≥2 focals to
     differ from immediate-connections). Floats above the canvas at
     the top, doesn't block interaction since it's a thin strip. */
  .fg-mode-hint {
    position: absolute;
    top: 8px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 4;
    padding: 4px 10px;
    background: var(--color-surface-2);
    border: 1px solid var(--color-border);
    border-radius: 4px;
    font-family: var(--font-ui);
    font-size: 12px;
    color: var(--color-text-muted);
    white-space: nowrap;
    pointer-events: none;
  }

  .pin-badge {
    position: absolute;
    top: -8px;
    left: -8px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: var(--color-accent);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    line-height: 1;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    pointer-events: none;
  }

  .fg-laying-out {
    position: absolute;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    padding: 6px 12px;
    background: var(--color-surface-2);
    border: 1px solid var(--color-accent);
    border-radius: 12px;
    color: var(--color-text);
    font-family: var(--font-ui);
    font-size: 13px;
    z-index: 6;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  }

  .fg-empty {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--color-text-muted);
    font-family: var(--font-ui);
    font-size: 14px;
    pointer-events: none;
  }
</style>