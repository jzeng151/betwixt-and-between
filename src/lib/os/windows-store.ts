import { registerCharacterDraftCheck } from '$lib/features/character/draft-guard.js';
import { positionRequest, queuePositions } from '$lib/features/graph/position-queue.js';
import { writable, get } from 'svelte/store';
import type { EntityType } from '$lib/server/db/schema.js';
import { APP_IDS, type AppId, persistsPosition } from './app-ids.js';
import { preferences } from './preferences-store.js';
import { applyPreferencePatch, preferencesOwnershipResolved } from './preferences-sync.js';
import { fitWindow, type WindowBounds } from './window-snap.js';

// Re-export so existing `import type { AppId } from '$lib/os/windows-store'`
// call sites (Taskbar, app-catalog, WindowManager) keep working.
export type { AppId };

/**
 * View modes for `focused-graph` windows (Phase 1B Lane C):
 *   - `shared`        — only entities reachable from EVERY focal node (intersection)
 *   - `their_worlds`  — union of 1-hop neighbors of any focal node
 *   - `reachable`     — nodes within two hops of any focal node
 */
export type FocusedGraphMode = 'shared' | 'their_worlds' | 'reachable';

type WindowState = {
	id: string;
	appId: AppId;
	entityId: string | null;
	mapTarget?: { id?: string };
	resumeMapId?: string;
	characterDraft?: boolean;
	draftSaving?: boolean;
	parkedEditor?: boolean;
	x: number;
	y: number;
	width: number;
	height: number;
	minimized: boolean;
	maximized: boolean;
	zIndex: number;
	restoreBounds?: WindowBounds | null;
	// FocusedGraph window state. Only set on appId === 'focused-graph'.
	// focalSet writes MUST reassign (`focalSet = [...focalSet, id]`),
	// never push/Object.assign, to keep Svelte 5 $derived invalidation
	// correct downstream. The store's `update` already reassigns the
	// whole window object so mutation through the store helpers below
	// is safe; component-local mirrors must follow the same rule.
	focalSet?: string[];
	layoutKey?: string;
	viewMode?: FocusedGraphMode;
	typeOrder?: EntityType[];
	// When true, the window renders with a boosted z-index that keeps it
	// above all non-pinned windows regardless of focus changes.
	alwaysOnTop?: boolean;
	// True once the user has dragged/resized this window. The one-shot
	// post-hydrate default re-apply (below) skips adjusted windows so it never
	// clobbers a deliberate in-session move.
	geomAdjusted?: boolean;
};

/** Z-index offset applied to `alwaysOnTop` windows so they float above the rest. */
export const PIN_Z_BASE = 10000;

/**
 * Per-app default open size. The Record<AppId, ...> type makes the compiler
 * catch any new AppId that forgets to declare a size — previously this lived
 * as parallel nested ternaries that silently fell through to a default.
 */
export const WINDOW_DEFAULTS: Record<AppId, { width: number; height: number }> = {
	'character-editor': { width: 380, height: 480 },
	'world-map':        { width: 1024, height: 720 },
	'timeline':         { width: 960, height: 480 },
	'entity-detail':    { width: 620, height: 680 },
	'wiki':             { width: 980, height: 700 },
	'story-graph':      { width: 640, height: 500 },
	'focused-graph':    { width: 640, height: 500 },
	'whiteboard':       { width: 1000, height: 680 },
	'notes':            { width: 320, height: 450 },
	'settings':         { width: 720, height: 560 },
	'story-player':     { width: 280, height: 100 }
};

/**
 * Routes an entity type to its default app. Locked 2026-04-29 in
 * /plan-design-review (D10-extension/Issue 19A) for Acts/Events/Scenes;
 * Notes joined in Wiki rework slice 1; Character + Location joined in
 * slice 6 once CharacterEditor's detail surface was extracted into
 * CharacterEditorBody (mounted by EntityDetail's CharacterWikiEditor)
 * and LocationEditor gained read-only linked-entity chips for parity
 * with the WorldMap card UX.
 *
 * The 'character-editor' and 'world-map' app ids still exist as the
 * dock-launcher list views (Characters list / WorldMap canvas) — they
 * just no longer own the per-entity editor surface.
 */
const ENTITY_APP: Record<EntityType, AppId> = {
	Character: 'entity-detail',
	Location: 'entity-detail',
	Event: 'entity-detail',
	Act: 'entity-detail',
	Scene: 'entity-detail',
	Note: 'entity-detail',
	Artifact: 'entity-detail',
	Item: 'entity-detail'
};

let lastOpenX = 80;
let lastOpenY = 80;
let zCounter = 100;

/**
 * Read --taskbar-height from :root. Falls back to the default theme height in
 * SSR / before the stylesheet attaches.
 */
export function readTaskbarHeight(): number {
	if (typeof window === 'undefined') return 44;
	const raw = getComputedStyle(document.documentElement)
		.getPropertyValue('--taskbar-height')
		.trim();
	const parsed = parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : 44;
}

/**
 * Clamp an open position AND size so the window lands fully inside the viewport
 * (minus the taskbar) — Item 3 (A2/F5): a saved default x/y that lands off-screen
 * after a viewport resize is corrected on every open, not just at save. Size is
 * also capped to the usable area so a window taller than (innerHeight - taskbar)
 * never spills its bottom under the fixed taskbar (which would occlude bottom-
 * anchored controls like the map tool palette). No-op in SSR.
 */
function clampOpenGeom(
	x: number,
	y: number,
	width: number,
	height: number
): { x: number; y: number; width: number; height: number } {
	if (typeof window === 'undefined') return { x, y, width, height };
	return fitWindow({ x, y, width, height }, {
		width: window.innerWidth, height: Math.max(0, window.innerHeight - readTaskbarHeight())
	});
}

// Session storage is untrusted and may outlive an app version. Only restore
// known window metadata; story content and editor drafts are never stored here.
function readSessionWindow(value: unknown): WindowState | null {
	if (!value || typeof value !== 'object') return null;
	const w = value as WindowState;
	const validId = (id: unknown): id is string =>
		typeof id === 'string' && /^[a-zA-Z0-9-]{1,200}$/.test(id);
	if (!APP_IDS.includes(w.appId) || !validId(w.id) ||
		!(w.id === w.appId || w.id.startsWith(`${w.appId}-`)) ||
		!(w.entityId === null || validId(w.entityId)) ||
		![w.x, w.y, w.width, w.height].every((n) => typeof n === 'number' && Number.isFinite(n)) ||
		w.width <= 0 || w.height <= 0 ||
		!Number.isSafeInteger(w.zIndex) || w.zIndex < 0 || w.zIndex > 1_000_000 ||
		typeof w.minimized !== 'boolean' || typeof w.maximized !== 'boolean') return null;
	return {
		id: w.id, appId: w.appId, entityId: w.entityId,
		...clampOpenGeom(w.x, w.y, w.width, w.height),
		minimized: w.minimized, maximized: w.maximized, zIndex: w.zIndex,
		alwaysOnTop: w.alwaysOnTop === true,
		geomAdjusted: true,
		...(w.appId === 'world-map' && validId(w.mapTarget?.id) ? { mapTarget: { id: w.mapTarget.id } } : {}),
		...(w.appId === 'world-map' && w.minimized && validId(w.resumeMapId) ? { resumeMapId: w.resumeMapId } : {}),
		restoreBounds: w.restoreBounds &&
			[w.restoreBounds.x, w.restoreBounds.y, w.restoreBounds.width, w.restoreBounds.height]
				.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
			w.restoreBounds.width > 0 && w.restoreBounds.height > 0
			? clampOpenGeom(w.restoreBounds.x, w.restoreBounds.y, w.restoreBounds.width, w.restoreBounds.height)
			: null,
		...(w.appId === 'focused-graph' ? {
			layoutKey: typeof w.layoutKey === 'string' && /^fg-[a-zA-Z0-9,-]+$/.test(w.layoutKey) ? w.layoutKey : undefined,
			focalSet: Array.isArray(w.focalSet) ? [...new Set(w.focalSet.filter(validId))] : [],
			viewMode: w.viewMode === 'shared' || w.viewMode === 'reachable' ? w.viewMode : 'their_worlds' as const,
			typeOrder: Array.isArray(w.typeOrder) ? [...new Set(w.typeOrder.filter((t) => typeof t === 'string' && Object.hasOwn(ENTITY_APP, t)))] : undefined
		} : {})
	};
}

function createWindowStore() {
	const { subscribe, update, set } = writable<WindowState[]>([]);

	/** Restore this tab's windows only after the server identifies its owner. */
	function startSession(userId: string, storyId = userId) {
		const key = storyId === userId ? 'betwixt-windows-v1' : `betwixt-windows-v1:${userId}:${storyId}`;
		let restored: WindowState[] = [];
		try {
			const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
			if (saved?.userId === userId && Array.isArray(saved.windows)) {
				const ids = new Set<string>();
				for (const value of saved.windows) {
					const win = readSessionWindow(value);
					if (win?.layoutKey && restored.some(w => w.layoutKey === win.layoutKey)) win.layoutKey = undefined;
					if (win && !ids.has(win.id)) { ids.add(win.id); restored.push(win); }
				}
			}
		} catch { /* Storage can be unavailable; the workspace still works. */ }
		zCounter = Math.max(100, ...restored.map((w) => w.zIndex));
		set(restored);
		function save() {
			try { sessionStorage.setItem(key, JSON.stringify({ userId, windows: get({ subscribe }).filter(w => !w.characterDraft) })); }
			catch { /* A layout snapshot must never block editing or navigation. */ }
		}
		function onVisibilityChange() { if (document.visibilityState === 'hidden') save(); }
		window.addEventListener('pagehide', save);
		document.addEventListener('visibilitychange', onVisibilityChange);
		return () => {
			window.removeEventListener('pagehide', save);
			document.removeEventListener('visibilitychange', onVisibilityChange);
			save();
			set([]);
		};
	}

	function open(appId: AppId, entityId: string | null = null): string {
		// Keyed graphs are matched by opening set in openFocusedGraph.
		const isMultiInstance = appId === 'story-graph' || appId === 'focused-graph';
		const windowId = isMultiInstance
			? `${appId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
			: entityId ? `${appId}-${entityId}` : appId;

		const existing = get({ subscribe }).find((w) => w.id === windowId);
		if (existing) {
			// Dock uses focus, not open. A fresh target also reopens the same Location in a visible window.
			if (appId === 'world-map') patchWindow(windowId, { resumeMapId: undefined, mapTarget: entityId ? {} : existing.mapTarget });
			focus(windowId);
			return windowId;
		}

		let x = lastOpenX;
		let y = lastOpenY;
		const defaults = WINDOW_DEFAULTS[appId];
		// Item 3: a "set current as default" geometry overrides the hardcoded
		// WINDOW_DEFAULTS. Size applies to every AppId; position only to
		// single-instance apps (persistsPosition) — multi-instance apps keep the
		// open-stagger so instances don't stack.
		const saved = get(preferences).windows.defaults[appId];
		let width = saved?.width ?? defaults.width;
		let height = saved?.height ?? defaults.height;
		const savedPos =
			saved && persistsPosition(appId) && saved.x !== undefined && saved.y !== undefined
				? { x: saved.x, y: saved.y }
				: null;
		if (savedPos) {
			x = savedPos.x;
			y = savedPos.y;
		} else if (appId === 'story-player' && typeof window !== 'undefined') {
			// Anchor the Story Player just above the taskbar so it acts like
			// a transport bar by default. Taskbar height lives in --taskbar-height
			// (src/app.css); read at runtime so the JS math tracks any CSS change.
			const taskbarH = readTaskbarHeight();
			const gap = 12;
			x = Math.max(8, Math.floor((window.innerWidth - width) / 2));
			y = Math.max(8, window.innerHeight - taskbarH - height - gap);
		} else {
			lastOpenX = lastOpenX + 28 > 520 ? 80 : lastOpenX + 28;
			lastOpenY = lastOpenY + 28 > 400 ? 80 : lastOpenY + 28;
		}
		// Clamp every open so a saved (or staggered) position that now lands
		// off-screen is corrected.
		({ x, y, width, height } = clampOpenGeom(x, y, width, height));
		zCounter++;

		update((all) => [
			...all,
			{
				id: windowId,
				appId,
				entityId,
				x,
				y,
				width,
				height,
				minimized: false,
				maximized: false,
				zIndex: zCounter,
				// Seed focused-graph windows with empty focal set + default
				// view mode + undefined typeOrder (caller may set right after).
				...(appId === 'focused-graph'
					? { focalSet: [] as string[], viewMode: 'their_worlds' as FocusedGraphMode }
					: {})
			}
		]);
		return windowId;
	}

	/**
	 * Shallow-merge `patch` into the window matching `id`. Centralizes the
	 * find-and-spread pattern used by every state mutator that doesn't also
	 * advance zCounter or read the current window value.
	 *
	 * Toggle mutators (togglePin, maximize) and ones that bump zCounter
	 * (focus, maximize) stay inline — they need access to the current
	 * window state or to shared counters.
	 */
	function patchWindow(id: string, patch: Partial<WindowState>) {
		update((all) => all.map((w) => (w.id === id ? { ...w, ...patch } : w)));
	}

	/** A single transient editor per workspace. Its contents live in the mounted form. */
	function openCharacterDraft() {
		const id = open('entity-detail');
		patchWindow(id, { characterDraft: true });
	}

	function finishCharacterDraft(id: string, entityId: string) {
		const saved = `entity-detail-${entityId}`;
		if (get({ subscribe }).some(win => win.id === saved)) {
			// The writer opened the saved version for comparison before retrying Done.
			update(all => all.filter(win => win.id !== id));
			return focus(saved);
		}
		patchWindow(id, { id: saved, entityId, characterDraft: false, draftSaving: false });
	}

	function openMap(id: string): string {
		const windowId = open('world-map');
		patchWindow(windowId, { mapTarget: { id } });
		return windowId;
	}

	// The opening set owns the window even after edits to its focal set.
	function openFocusedGraph(focalSet: string[], viewMode: FocusedGraphMode = 'their_worlds'): string {
		const opening = new Set(focalSet);
		const layoutKey = `fg-${[...opening].sort().join(',')}`;
		const existing = get({ subscribe }).find(w => w.layoutKey === layoutKey);
		if (existing) {
			const current = existing.focalSet ?? [];
			if (current.length !== opening.size || !current.every(id => opening.has(id))) setFocalSet(existing.id, [...opening]);
			focus(existing.id);
			return existing.id;
		}
		const windowId = open('focused-graph');
		patchWindow(windowId, { focalSet: [...opening], viewMode, layoutKey });
		return windowId;
	}

	/**
	 * Replace the focal set for a window. Reassigns the array (never mutates)
	 * so Svelte 5 $derived dependencies invalidate correctly.
	 */
	function setFocalSet(windowId: string, focalSet: string[]) {
		patchWindow(windowId, { focalSet: [...focalSet] });
	}

	function setViewMode(windowId: string, viewMode: FocusedGraphMode) {
		patchWindow(windowId, { viewMode });
	}

	function setTypeOrder(windowId: string, typeOrder: EntityType[]) {
		patchWindow(windowId, { typeOrder: [...typeOrder] });
	}

	function openForEntity(entityId: string, entityType: EntityType): string {
		// Fallback covers a legacy pre-migration entity type (e.g. 'Door' before
		// drizzle/0011 rewrites it to Artifact) flowing in via /api/entities on
		// an environment where the migration hasn't run yet. Every current type
		// routes to 'entity-detail' anyway, so this is the right default.
		const appId = ENTITY_APP[entityType] ?? 'entity-detail';
		const windowId = `${appId}-${entityId}`;
		const existing = get({ subscribe }).find((w) => w.id === windowId);
		if (existing) {
			focus(windowId);
			return windowId;
		}
		return open(appId, entityId);
	}

	function close(id: string) {
		const w = get({ subscribe }).find((x) => x.id === id);
		if (w?.draftSaving) return;
		// Only legacy windows own their rows. New layouts outlive the window.
		if (w?.appId === 'focused-graph' && !w.layoutKey && typeof fetch !== 'undefined') {
			void queuePositions(id, () => positionRequest(`/api/canvas-positions/window/${id}`, { method: 'DELETE' }));
		}
		update((all) => all.filter((w) => w.id !== id));
	}

	function focus(id: string) {
		zCounter++;
		const z = zCounter;
		update((all) =>
			all.map((w) => (w.id === id ? { ...w, zIndex: z, minimized: false } : w))
		);
	}

	function minimize(id: string) {
		patchWindow(id, { minimized: true, parkedEditor: get({ subscribe }).some(w => w.id === id && !!w.layoutKey) });
	}

	function showHome() {
		// Home is temporary navigation, not a request to discard local forms.
		// Don't remount windows the user already minimized.
		update(all => all.map(w => w.minimized ? w : { ...w, minimized: true, parkedEditor: true }));
	}

	function move(id: string, x: number, y: number) {
		patchWindow(id, { x, y, geomAdjusted: true });
	}

	function resize(id: string, width: number, height: number) {
		patchWindow(id, { width, height, geomAdjusted: true });
	}

	function setRestoreBounds(id: string, restoreBounds: WindowBounds | null) {
		patchWindow(id, { restoreBounds });
	}

	function maximize(id: string) {
		zCounter++;
		const z = zCounter;
		update((all) =>
			all.map((w) => (w.id === id ? { ...w, maximized: !w.maximized, minimized: false, zIndex: z } : w))
		);
	}

	function togglePin(id: string) {
		update((all) =>
			all.map((w) => (w.id === id ? { ...w, alwaysOnTop: !w.alwaysOnTop } : w))
		);
	}

	function setEntityId(id: string, entityId: string | null) {
		patchWindow(id, { entityId });
	}

	/**
	 * Item 3 — "set current as default": persist this window's settled geometry
	 * as the open default for its AppId. Size for every app; position only for
	 * single-instance apps (persistsPosition). Called from a titlebar click, so
	 * it always reads post-drag geometry (the F5 commit-boundary requirement —
	 * never mid-drag). Maximized windows are skipped (their frame is the
	 * maximized rect, not a meaningful default).
	 */
	function setAsDefault(id: string): void {
		const w = get({ subscribe }).find((x) => x.id === id);
		if (!w || w.maximized) return;
		const visible = clampOpenGeom(w.x, w.y, w.width, w.height);
		const geom: { width: number; height: number; x?: number; y?: number } = {
			width: visible.width,
			height: visible.height
		};
		if (persistsPosition(w.appId)) {
			geom.x = visible.x;
			geom.y = visible.y;
		}
		applyPreferencePatch({ set: { windows: { defaults: { [w.appId]: geom } } } });
	}

	function focusedWindow(): WindowState | undefined {
		const all = get({ subscribe }).filter((w) => !w.minimized);
		return all.reduce<WindowState | undefined>(
			(top, w) => (!top || w.zIndex > top.zIndex ? w : top),
			undefined
		);
	}

	function cycle(direction: 1 | -1) {
		const all = get({ subscribe }).filter((w) => !w.minimized);
		if (all.length < 2) return false;
		// Keep opening order stable while focus changes the stacking order.
		const current = focusedWindow()?.id;
		const index = all.findIndex((w) => w.id === current);
		focus(all[(index + direction + all.length) % all.length].id);
		return true;
	}

	/**
	 * Find any open editor window for an entity, regardless of which app
	 * hosts it. Used by the Timeline's mutex check (D2/Issue 2B-i): clicking
	 * an entity should focus an existing window before opening a new one.
	 * Matches by `entityId` so the check works even during the Wiki PR's
	 * phased migration where some types still use legacy app routing.
	 */
	function findOpenEditorFor(entityId: string): WindowState | undefined {
		return get({ subscribe }).find((w) => w.entityId === entityId);
	}

	// codex P2: a window opened BEFORE the initial /api/preferences hydrate
	// snapshots the built-in WINDOW_DEFAULTS (no saved geometry yet). When
	// ownership first resolves (hydrate installs windows.defaults), re-apply the
	// saved geometry ONCE to every open window the user hasn't moved/resized
	// (geomAdjusted), so a fresh-device window opened in the sub-second before
	// hydrate still lands at the saved size/position. Size for all apps; position
	// only for singleton apps (persistsPosition); clamped to the viewport.
	let _defaultsReapplied = false;
	preferencesOwnershipResolved.subscribe((resolved) => {
		if (!resolved || _defaultsReapplied) return;
		_defaultsReapplied = true;
		const defaults = get(preferences).windows.defaults;
		update((all) =>
			all.map((w) => {
				if (w.geomAdjusted || w.maximized) return w;
				const saved = defaults[w.appId];
				if (!saved) return w;
				let x = w.x;
				let y = w.y;
				if (persistsPosition(w.appId) && saved.x !== undefined && saved.y !== undefined) {
					x = saved.x;
					y = saved.y;
				}
				const clamped = clampOpenGeom(x, y, saved.width, saved.height);
				return { ...w, width: clamped.width, height: clamped.height, x: clamped.x, y: clamped.y };
			})
		);
	});

	return {
		subscribe,
		startSession,
		open,
		openForEntity,
		openCharacterDraft,
		finishCharacterDraft,
		setDraftSaving: (id: string, draftSaving: boolean) => patchWindow(id, { draftSaving }),
		openFocusedGraph,
		openMap,
		rememberMap: (windowId: string, resumeMapId?: string) => patchWindow(windowId, { resumeMapId }),
		setFocalSet,
		setViewMode,
		setTypeOrder,
		close,
		focus,
		minimize,
		showHome,
		maximize,
		move,
		resize,
		setRestoreBounds,
		togglePin,
		setEntityId,
		setAsDefault,
		focusedWindow,
		findOpenEditorFor,
		cycle
	};
}

export const windowStore = createWindowStore();
registerCharacterDraftCheck(() => get(windowStore).some(win => win.characterDraft));
