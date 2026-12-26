<!--
  ActsHeader — acts header row + scenes row for the Timeline.

  Renders act names, scene counts, and scene cells.
  Per-act affordances:
    - "Break into scenes" inline form (when act has no scenes yet)
    - "×" delete button with inline confirmation listing interval cascade impact
-->

<script lang="ts">
	import { guardTimeline } from './range-edits.js';
	import { storyFetch } from '$lib/story-fetch.js';
	import { errorMessage } from '$lib/util/api-error-message.js';

	import { registerDirtyField, unregisterDirtyField } from '$lib/util/pending-commit.js';
	import { failedWrites, trackWrite } from '$lib/stores/pending-writes.js';
	import { watchResizeInterruption } from './resize-interruption.js';
	import { onMount, tick } from 'svelte';
	import { entities } from '$lib/stores/entities.js';
	import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
	import { refreshTimelineStores, showSavedChange } from '$lib/features/timeline/loaders.js';
	import type { Entity } from '$lib/stores/entities.js';

	interface Props {
		acts: Entity[];
		loadRanges?: () => Promise<void>;
		scenesByActId: Map<string, Entity[]>;
		/** Currently selected entity id (Act or Scene). Used to render the
		 *  amber top-border on the selected act column header. (D2/2B-i) */
		selectedEntityId?: string | null;
		/** Per-act flex weights (parallel to `acts`). */
		weights?: number[];
		/** Per-act pixel widths (parallel to `acts`). Used directly as
		 *  flex-basis on both .acts-header and .scenes-row so the two rows
		 *  end at identical x. Avoids Firefox flex auto-min-size quirks. */
		actPxWidths?: number[];
		/** Track width in pixels — used to convert drag-dx to weight delta. */
		trackWidthPx?: number;
		/** Click on an act header (not on a button) selects the act. */
		onSelectAct?: (actId: string) => void;
		/** Click on a scene cell selects the scene. */
		onSelectScene?: (sceneId: string) => void;
		/** Live weight preview during act-resize drag. */
		onWeightPreview?: (updates: Record<string, number>) => void;
		/** Weight commit on mouseup (only changed acts). */
		onWeightCommit?: (updates: Record<string, number>) => void | Promise<void>;
	}
	let {
		acts,
		loadRanges = intervalsStore.load,
		scenesByActId,
		selectedEntityId = null,
		weights,
		actPxWidths,
		trackWidthPx = 0,
		onSelectAct,
		onSelectScene,
		onWeightPreview,
		onWeightCommit
	}: Props = $props();

	let needsRefresh = $state(false);
	let refreshing = $state(false);

	async function refreshAfterSave() {
		refreshing = true;
		try {
			await refreshTimelineStores(loadRanges);
			needsRefresh = false;
		} catch {
			needsRefresh = true;
		} finally {
			refreshing = false;
		}
	}

	// ── Break into scenes state ───────────────────────────────────────────────
	let expandingActId: string | null = $state(null);
	let sceneNamesInput = $state('');
	let savingScenes = $state(false);
	let sceneError: string | null = $state(null);

	// A dropped reply is not proof that the batch rolled back. No client IDs
	// identify these rows, so show what exists instead of guessing by name.
	let checkScenesOnly = $state(false);
	let uncertainBatch = $state(false);

	async function checkScenes(actId: string) {
		try {
			await entities.refreshAfterMutation();
			await tick();
		} catch {
			checkScenesOnly = true;
			return 'Could not check whether the scenes were saved. Reconnect and check scenes before retrying.';
		}
		const found = scenesByActId.get(actId) ?? [];
		checkScenesOnly = found.length > 0;
		if (found.length) {
			void loadRanges().catch(() => { needsRefresh = true; });
			return `This act now contains: ${found.map((scene) => scene.name).join(', ')}. Compare the list with your draft before closing it.`;
		} else {
			return 'No scenes found yet. The save may still be in progress. Check the names before trying again.';
		}
	}

	function openSceneForm(actId: string) {
		checkScenesOnly = false;
		uncertainBatch = false;
		expandingActId = actId;
		sceneNamesInput = '';
		sceneError = null;
	}

	function cancelSceneForm() {
		expandingActId = null;
		sceneNamesInput = '';
		sceneError = null;
	}

	$effect(() => {
		if (expandingActId && !acts.some((act) => act.id === expandingActId)) cancelSceneForm();
	});

	const saveScenes = guardTimeline('order', async () => {
		if (!expandingActId || savingScenes) return;
		const actId = expandingActId;
		const names = sceneNamesInput
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		if (names.length === 0) {
			sceneError = 'Enter at least one scene name.';
			return;
		}

		savingScenes = true;
		sceneError = null;
		try {
			if (uncertainBatch) {
				const checking = checkScenesOnly;
				const message = await checkScenes(actId);
				if (checking || checkScenesOnly) {
					sceneError = message;
					return;
				}
			}
			const created = await entities.createEntities(names.map((name, position) => ({
				type: 'Scene', name, parentId: actId, position
			})));
			if (created.length !== names.length) throw new Error('Incomplete batch reply');
		} catch {
			uncertainBatch = true;
			sceneError = await checkScenes(actId);
			return;
		} finally {
			savingScenes = false;
		}
		cancelSceneForm();
		await refreshAfterSave();
	});

	// ── Act-delete state ──────────────────────────────────────────────────────
	let deletingActId: string | null = $state(null);
	let deletingAct: Entity | null = $state(null);
	let deleteCount = $state(0);
	let deletingInProgress = $state(false);
	let deleteError: string | null = $state(null);
	// Reparent target — '__delete__' = cascade-delete scenes; otherwise an actId.
	let reparentTarget: string = $state('__delete__');

	// The confirmation covers only the scenes shown when this prompt opened.
	let expectedSceneIds = $state<string[]>([]);
	const deletingSceneCount = $derived(expectedSceneIds.length);
	let stalePrompt = $state(false);
	let reviewingChanges = $state(false);
	$effect(() => {
		if (!reviewingChanges) return;
		// A double-click must not confirm a new set of scenes.
		const timer = setTimeout(() => { reviewingChanges = false; }, 1000);
		return () => clearTimeout(timer);
	});

	// Other root acts the user could move scenes into.
	const reparentCandidates = $derived(
		deletingActId ? acts.filter((a) => a.id !== deletingActId) : []
	);

	function openDeleteConfirm(act: Entity, refreshed = false) {
		reviewingChanges = refreshed;
		stalePrompt = false;
		expectedSceneIds = (scenesByActId.get(act.id) ?? []).map((scene) => scene.id);
		deletingAct = act;
		deletingActId = act.id;
		deleteError = null;
		// Default: if scenes exist and there are other acts, prefer the next
		// sibling as the reparent target. Otherwise default to delete.
		const others = acts.filter((a) => a.id !== act.id);
		if (deletingSceneCount > 0 && others.length > 0) {
			const idx = acts.findIndex((a) => a.id === act.id);
			reparentTarget = (acts[idx + 1] ?? acts[idx - 1] ?? others[0]).id;
		} else {
			reparentTarget = '__delete__';
		}
		deleteCount = $intervalsStore.filter(
			(iv) => iv.startActId === act.id || iv.endActId === act.id
		).length;
	}

	function clearDeleteFailure(id: string) {
		failedWrites.update(errors => errors.filter(error => error.retryKey !== `delete-act:${id}`));
	}

	function cancelDelete() {
		if (deletingActId) clearDeleteFailure(deletingActId);
		deletingActId = null;
		deletingAct = null;
		deleteError = null;
	}

	async function refreshDeletePrompt() {
		if (!deletingActId) return;
		const id = deletingActId;
		const message = deleteError;
		deletingInProgress = true;
		try {
			await refreshTimelineStores(loadRanges);
			await tick();
			const current = acts.find((act) => act.id === id);
			if (!current) {
				cancelDelete();
				return;
			}
			openDeleteConfirm(current, true);
			deleteError = message;
		} catch {
			stalePrompt = true;
		} finally {
			deletingInProgress = false;
		}
	}

	// Read the focused item's old index before Svelte removes its DOM node.
	let header: HTMLDivElement;
	$effect.pre(() => {
		const currentActs = acts;
		const currentScenes = scenesByActId;
		const focused = document.activeElement;
		if (!header || !focused) return;
		const scene = focused.closest<HTMLElement>('.scene-cell');
		if (scene && scene.closest('.scenes-row') === header.nextElementSibling) {
			const group = scene.parentElement!;
			const actId = group.dataset.actId!;
			if ([...currentScenes.values()].some((list) => list.some((row) => row.id === scene.dataset.entityId))) return;
			const index = [...group.children].indexOf(scene);
			void tick().then(() => {
				if (!header || document.activeElement !== document.body) return;
				const cells = group.querySelectorAll<HTMLElement>('.scene-cell');
				const parent = [...header.querySelectorAll<HTMLElement>('.act-col-header')]
					.find((column) => column.dataset.entityId === actId);
				(cells[index] ?? cells[cells.length - 1] ?? parent?.querySelector<HTMLButtonElement>('.act-name') ?? addControl())?.focus();
			});
			return;
		}
		const column = focused.closest<HTMLElement>('.act-col-header');
		if (column && header.contains(column) && !currentActs.some((row) => row.id === column.dataset.entityId)) {
			void focusAfterDelete([...header.children].indexOf(column));
		}
	});

	function addControl() {
		return header?.closest('.timeline')?.querySelector<HTMLButtonElement>('.act-add-btn');
	}

	async function focusAfterDelete(index: number) {
		await tick();
		if (!header || document.activeElement !== document.body) return;
		const names = header.querySelectorAll<HTMLButtonElement>('.act-name');
		(names[index] ?? names[names.length - 1] ?? addControl())?.focus();
	}

	const confirmDelete = guardTimeline('order', async (event: MouseEvent) => {
		if (!deletingActId || deletingInProgress || stalePrompt || reviewingChanges) return;
		const id = deletingActId;
		const restoreFocus = document.activeElement === event.currentTarget || document.activeElement === document.body;
		const index = acts.findIndex((act) => act.id === id);
		const moveScenesTo = deletingSceneCount > 0 && reparentTarget !== '__delete__' ? reparentTarget : null;
		const query = new URLSearchParams({ expectedSceneIds: expectedSceneIds.join(',') });
		if (moveScenesTo) query.set('moveScenesTo', moveScenesTo);
		deletingInProgress = true;
		deleteError = null;
		try {
			const res = await storyFetch(`/api/entities/${id}?${query}`, { method: 'DELETE' }, {
				retryKey: `delete-act:${id}`
			});
			if (res.status === 409) {
				deleteError = await errorMessage(res) || 'Nothing was deleted. Review the act and try again.';
				clearDeleteFailure(id);
				await refreshDeletePrompt();
				return;
			}
			if (!res.ok) throw new Error();
		} catch {
			deleteError = 'Could not delete the act. Check the timeline and try again.';
			return;
		} finally {
			deletingInProgress = false;
		}
		cancelDelete();
		showSavedChange({ kind: 'delete', id, moveScenesTo });
		if (restoreFocus) void focusAfterDelete(index);
		await refreshAfterSave();
	});

	// ── Insert-between state ──────────────────────────────────────────────────
	// `insertingAtIdx` is the position the new Act will get. Server-side
	// PATCH/POST cascades siblings >= position by +1. (D1/1A + D6/5A)
	let insertingAtIdx: number | null = $state(null);
	let insertName = $state('');
	let savingInsert = $state(false);
	let insertError: string | null = $state(null);

	function openInsertAt(idx: number) {
		insertingAtIdx = idx;
		insertName = '';
		insertError = null;
	}
	function cancelInsert() {
		insertingAtIdx = null;
		insertName = '';
		insertError = null;
	}
	const commitInsert = guardTimeline('order', async () => {
		if (insertingAtIdx == null) return;
		const name = insertName.trim();
		if (!name || savingInsert) return;
		savingInsert = true;
		insertError = null;
		const position = insertingAtIdx;
		try {
			const created = await entities.createEntity('Act', name, { position });
			showSavedChange({ kind: 'act', id: created.id, position });
			cancelInsert();
		} catch {
			insertError = 'Could not confirm the insert. Check the act list before trying again.';
			return;
		} finally {
			savingInsert = false;
		}
		await refreshAfterSave();
	});
	function handleInsertKey(e: KeyboardEvent) {
		if (e.key === 'Enter') commitInsert();
		if (e.key === 'Escape') cancelInsert();
	}

	// ── Act drag-reorder ──────────────────────────────────────────────────────
	const ACT_MIME = 'application/x-betwixt-act-reorder';
	const SCENE_MIME = 'application/x-betwixt-scene-move';

	let dragActId: string | null = $state(null);
	let actDropTarget: { idx: number; actId: string; side: 'left' | 'right' } | null = $state(null);
	let keyboardActOrder: string[] | null = $state(null);
	let keyboardActPending = 0;
	let keyboardActTail: Promise<void> = Promise.resolve();
	let reorderError: string | null = $state(null);

	function actDragStart(e: DragEvent, actId: string) {
		if (!e.dataTransfer) return;
		e.dataTransfer.effectAllowed = 'move';
		e.dataTransfer.setData(ACT_MIME, actId);
		e.dataTransfer.setData('text/plain', actId);
		dragActId = actId;
	}
	function actDragEnd() {
		dragActId = null;
		actDropTarget = null;
	}
	function actDragOver(e: DragEvent, idx: number) {
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === ACT_MIME)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'move';
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		const side: 'left' | 'right' = e.clientX - rect.left < rect.width / 2 ? 'left' : 'right';
		actDropTarget = { idx, actId: acts[idx].id, side };
	}
	const saveMove = guardTimeline('order', async (id: string, move: { position: number; parentId?: string }) => {
		reorderError = null;
		const kind = move.parentId === undefined ? 'act' : 'scene';
		let message = `Could not move the ${kind}. Check the order and try again.`;
		try {
			const res = await storyFetch(`/api/entities/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(move)
			});
			if (res.status === 409) {
				const detail = (await res.json())?.message;
				if (typeof detail === 'string' && detail.trim()) {
					if (detail.includes('world-map variants')) {
						message = 'This move would make two maps of the same location overlap in time. Try a different order.';
					} else if (detail.includes('duplicate temporal bounds')) {
						message = 'This move would create duplicate time ranges. Try a different order.';
					} else {
						// The overlap warning names the entry and both ranges to fix.
						message = detail;
					}
				}
			}
			if (!res.ok) throw new Error(message);
		} catch (err) {
			reorderError = message;
			throw err;
		}
		showSavedChange(move.parentId === undefined
			? { kind: 'act', id, position: move.position }
			: { kind: 'scene', id, parentId: move.parentId, position: move.position });
		void refreshAfterSave();
	});

	async function moveAct(actId: string, targetPos: number) {
		if (!acts.some((act) => act.id === actId)) return;
		await saveMove(actId, { position: targetPos });
	}
	function moveActWithKeyboard(e: KeyboardEvent, actId: string) {
		if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
		e.preventDefault();
		const initializedOrder = keyboardActOrder === null;
		const order = keyboardActOrder ??= acts.map((act) => act.id);
		const from = order.indexOf(actId);
		if (from < 0) {
			if (initializedOrder) keyboardActOrder = null;
			return;
		}
		const target = Math.max(0, Math.min(acts.length - 1, from + (e.key === 'ArrowLeft' ? -1 : 1)));
		if (target === from) {
			if (initializedOrder) keyboardActOrder = null;
			return;
		}
		order.splice(target, 0, order.splice(from, 1)[0]);
		keyboardActPending++;
		const request = keyboardActTail.then(() => moveAct(actId, target));
		keyboardActTail = request;
		void request.catch(() => {}).finally(() => {
			if (--keyboardActPending === 0) {
				keyboardActOrder = null;
				keyboardActTail = Promise.resolve();
			}
		});
	}
	async function actDrop(e: DragEvent, idx: number) {
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === ACT_MIME)) return;
		e.preventDefault();
		const movedId = e.dataTransfer.getData(ACT_MIME);
		const target = actDropTarget ?? { idx, actId: acts[idx].id, side: 'left' as const };
		actDropTarget = null;
		dragActId = null;
		if (!movedId) return;
		const order = keyboardActOrder ??= acts.map((act) => act.id);
		const movedFromIdx = order.indexOf(movedId);
		if (movedFromIdx < 0) return;
		// Convert (idx, side) into a target position. When moving rightward,
		// removal of the moved item from the front shifts indices by one.
		const targetIdx = order.indexOf(target.actId);
		if (targetIdx < 0) return;
		let targetPos = target.side === 'left' ? targetIdx : targetIdx + 1;
		if (movedFromIdx < targetPos) targetPos -= 1;
		if (targetPos === movedFromIdx) {
			if (keyboardActPending === 0) keyboardActOrder = null;
			return;
		}
		order.splice(targetPos, 0, order.splice(movedFromIdx, 1)[0]);
		keyboardActPending++;
		const request = keyboardActTail.then(() => moveAct(movedId, targetPos));
		keyboardActTail = request;
		await request.catch(() => {});
		if (--keyboardActPending === 0) {
			keyboardActOrder = null;
			keyboardActTail = Promise.resolve();
		}
	}

	// ── Scene drag-reorder + cross-act move ──────────────────────────────────
	let dragSceneId: string | null = $state(null);
	let sceneDropTarget: { actId: string; idx: number; beforeSceneId: string | null } | null = $state(null);
	let keyboardSceneOrder: Map<string, string[]> | null = $state(null);
	let keyboardScenePending = 0;
	let keyboardSceneTail: Promise<void> = Promise.resolve();

	function sceneDragStart(e: DragEvent, sceneId: string) {
		if (!e.dataTransfer) return;
		e.dataTransfer.effectAllowed = 'move';
		e.dataTransfer.setData(SCENE_MIME, sceneId);
		e.dataTransfer.setData('text/plain', sceneId);
		dragSceneId = sceneId;
	}
	function sceneDragEnd() {
		dragSceneId = null;
		sceneDropTarget = null;
	}
	function sceneActDragOver(e: DragEvent, actId: string) {
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === SCENE_MIME)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'move';
		const list = scenesByActId.get(actId) ?? [];
		const container = e.currentTarget as HTMLElement;
		const rect = container.getBoundingClientRect();
		const relX = e.clientX - rect.left;
		const cellWidth = list.length > 0 ? rect.width / list.length : rect.width;
		const idx = Math.max(0, Math.min(Math.floor(relX / cellWidth + 0.5), list.length));
		sceneDropTarget = { actId, idx, beforeSceneId: list[idx]?.id ?? null };
	}
	async function moveScene(sceneId: string, targetActId: string, targetPos: number, restoreFocus = false) {
		const focusOwner = restoreFocus && document.activeElement instanceof HTMLElement &&
			document.activeElement.dataset.entityId === sceneId
			? document.activeElement
			: null;
		await saveMove(sceneId, { parentId: targetActId, position: targetPos });
		if (focusOwner) {
			await tick();
			if (document.activeElement === document.body || document.activeElement === focusOwner) {
				[...document.querySelectorAll<HTMLElement>('.scene-cell')]
					.find((element) => element.dataset.entityId === sceneId)
					?.focus();
			}
		}
	}
	function onSceneKeydown(e: KeyboardEvent, scene: Entity) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			onSelectScene?.(scene.id);
			return;
		}
		if (!e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
		e.preventDefault();
		const initializedOrder = keyboardSceneOrder === null;
		const order = keyboardSceneOrder ??= new Map(
			acts.map((act) => [act.id, (scenesByActId.get(act.id) ?? []).map((item) => item.id)])
		);
		const currentActIdx = acts.findIndex((act) => order.get(act.id)?.includes(scene.id));
		const source = order.get(acts[currentActIdx]?.id) ?? [];
		const currentSceneIdx = source.indexOf(scene.id);
		if (currentActIdx < 0 || currentSceneIdx < 0) {
			if (initializedOrder) keyboardSceneOrder = null;
			return;
		}
		let targetActIdx = currentActIdx;
		let targetSceneIdx = currentSceneIdx;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			targetSceneIdx = Math.max(0, Math.min(source.length - 1, currentSceneIdx + (e.key === 'ArrowLeft' ? -1 : 1)));
		} else {
			targetActIdx = currentActIdx + (e.key === 'ArrowUp' ? -1 : 1);
			const targetAct = acts[targetActIdx];
			if (!targetAct) {
				if (initializedOrder) keyboardSceneOrder = null;
				return;
			}
			targetSceneIdx = Math.min(currentSceneIdx, order.get(targetAct.id)?.length ?? 0);
		}
		if (targetActIdx === currentActIdx && targetSceneIdx === currentSceneIdx) {
			if (initializedOrder) keyboardSceneOrder = null;
			return;
		}
		source.splice(currentSceneIdx, 1);
		const targetActId = acts[targetActIdx].id;
		(order.get(targetActId) ?? source).splice(targetSceneIdx, 0, scene.id);
		keyboardSceneOrder = new Map(order);
		keyboardScenePending++;
		const request = keyboardSceneTail.then(() => moveScene(scene.id, targetActId, targetSceneIdx, true));
		keyboardSceneTail = request;
		void request.catch(() => {}).finally(() => {
			if (--keyboardScenePending === 0) {
				keyboardSceneOrder = null;
				keyboardSceneTail = Promise.resolve();
			}
		});
	}
	function scenePositionLabel(scene: Entity): string {
		const order = keyboardSceneOrder;
		const actIdx = acts.findIndex((act) => (order?.get(act.id) ?? scenesByActId.get(act.id) ?? []).some((item) =>
			typeof item === 'string' ? item === scene.id : item.id === scene.id
		));
		const siblings = order?.get(acts[actIdx]?.id) ?? (scenesByActId.get(acts[actIdx]?.id) ?? []).map((item) => item.id);
		return `${acts[actIdx]?.name ?? 'Unknown act'}, scene ${siblings.indexOf(scene.id) + 1} of ${siblings.length}`;
	}
	async function sceneActDrop(e: DragEvent, actId: string) {
		if (!e.dataTransfer?.types.some((t) => t.toLowerCase() === SCENE_MIME)) return;
		e.preventDefault();
		const movedId = e.dataTransfer.getData(SCENE_MIME);
		const target = sceneDropTarget ?? { actId, idx: scenesByActId.get(actId)?.length ?? 0, beforeSceneId: null };
		sceneDropTarget = null;
		dragSceneId = null;
		if (!movedId) return;
		const order = keyboardSceneOrder ??= new Map(
			acts.map((act) => [act.id, (scenesByActId.get(act.id) ?? []).map((item) => item.id)])
		);
		const sourceEntry = [...order].find(([, ids]) => ids.includes(movedId));
		if (!sourceEntry) return;
		const [sourceActId, source] = sourceEntry;
		const targetOrder = order.get(target.actId) ?? [];
		let targetPos = target.beforeSceneId == null
			? targetOrder.length
			: targetOrder.indexOf(target.beforeSceneId);
		if (targetPos < 0) targetPos = targetOrder.length;
		if (sourceActId === target.actId) {
			// Same-act reorder: account for the moved scene being removed
			// from its current position before reinsertion.
			const fromIdx = source.indexOf(movedId);
			if (fromIdx >= 0 && fromIdx < targetPos) targetPos -= 1;
			if (targetPos === fromIdx) {
				if (keyboardScenePending === 0) keyboardSceneOrder = null;
				return;
			}
		}
		source.splice(source.indexOf(movedId), 1);
		(order.get(target.actId) ?? source).splice(targetPos, 0, movedId);
		keyboardSceneOrder = new Map(order);
		keyboardScenePending++;
		const request = keyboardSceneTail.then(() => moveScene(movedId, target.actId, targetPos));
		keyboardSceneTail = request;
		await request.catch(() => {});
		if (--keyboardScenePending === 0) {
			keyboardSceneOrder = null;
			keyboardSceneTail = Promise.resolve();
		}
	}

	// ── Act-width resize ─────────────────────────────────────────────────────
	/* Drag handle on the right edge of each act header (except last) shifts
	   flex weight from the right neighbor to this act (or vice versa).
	   Total weight is preserved so other acts don't reflow. */
	let widthDrag: {
		pointerId: number;
		handle: HTMLElement;
		stopWatching: () => void;
		idx: number;
		startX: number;
		startWeights: number[];
	} | null = $state(null);

	function startWidthDrag(e: PointerEvent, idx: number) {
		if (widthDrag || !weights || idx >= weights.length - 1) return;
		flushKeyboardWeightCommit();
		e.preventDefault();
		e.stopPropagation();
		const handle = e.currentTarget as HTMLElement;
		handle.setPointerCapture(e.pointerId);
		widthDrag = {
			pointerId: e.pointerId,
			handle,
			stopWatching: watchResizeInterruption(() => cancelWidthDrag()),
			idx,
			startX: e.clientX,
			startWeights: [...weights]
		};
	}

	/* Pixel floor that matches the CSS min-width on .act-col-header and
	   .scenes-act below. Keeping JS + CSS in sync prevents the scenes row
	   from shrinking past where the act header stops (scenes have lower
	   natural min-content than the padded act header, so without an
	   explicit floor on both the rows desync visually). */
	const MIN_ACT_PX = 60;

	function moveWidthDrag(e: PointerEvent) {
		if (!widthDrag || e.pointerId !== widthDrag.pointerId || !weights || trackWidthPx === 0) return;
		const dx = e.clientX - widthDrag.startX;
		const totalWeight = widthDrag.startWeights.reduce((a, b) => a + b, 0);
		// One pixel of drag = totalWeight / trackWidthPx in weight units.
		const deltaWeight = (dx / trackWidthPx) * totalWeight;
		const i = widthDrag.idx;
		const wi = widthDrag.startWeights[i] + deltaWeight;
		const wj = widthDrag.startWeights[i + 1] - deltaWeight;
		// Floor in weight units = floor in pixels mapped back via
		// totalWeight/trackWidthPx. Stays consistent with the CSS min-width.
		const minWeight = (MIN_ACT_PX / trackWidthPx) * totalWeight;
		if (wi < minWeight || wj < minWeight) return;
		onWeightPreview?.({
			[acts[i].id]: wi,
			[acts[i + 1].id]: wj
		});
	}

	function clearWidthDrag() {
		if (!widthDrag) return;
		const { handle, pointerId, stopWatching } = widthDrag;
		widthDrag = null;
		stopWatching();
		if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
	}

	function cancelWidthDrag(e?: PointerEvent) {
		if (!widthDrag || (e && e.pointerId !== widthDrag.pointerId)) return;
		const { idx, startWeights } = widthDrag;
		clearWidthDrag();
		onWeightPreview?.({
			[acts[idx].id]: startWeights[idx],
			[acts[idx + 1].id]: startWeights[idx + 1]
		});
	}

	function endWidthDrag(e: PointerEvent) {
		if (!widthDrag || e.pointerId !== widthDrag.pointerId || !weights) return;
		const i = widthDrag.idx;
		const updates: Record<string, number> = {};
		if (Math.abs(weights[i] - widthDrag.startWeights[i]) > 1e-6) {
			updates[acts[i].id] = weights[i];
		}
		if (Math.abs(weights[i + 1] - widthDrag.startWeights[i + 1]) > 1e-6) {
			updates[acts[i + 1].id] = weights[i + 1];
		}
		clearWidthDrag();
		if (Object.keys(updates).length > 0) {
			commitWeights(updates);
		}
	}

	function resizeActWithKeyboard(e: KeyboardEvent, idx: number) {
		if (e.altKey || e.ctrlKey || e.metaKey || widthDrag || !weights || trackWidthPx === 0 || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
		e.preventDefault();
		const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
		const minWeight = (MIN_ACT_PX / trackWidthPx) * totalWeight;
		const delta = totalWeight * 0.025 * (e.key === 'ArrowLeft' ? -1 : 1);
		const pairWeight = weights[idx] + weights[idx + 1];
		if (
			(weights[idx] < minWeight && delta < 0) ||
			(weights[idx] > pairWeight - minWeight && delta > 0)
		) return;
		const left = Math.max(minWeight, Math.min(pairWeight - minWeight, weights[idx] + delta));
		const right = pairWeight - left;
		const updates = { [acts[idx].id]: left, [acts[idx + 1].id]: right };
		onWeightPreview?.(updates);
		pendingKeyboardWeightCommit = { ...pendingKeyboardWeightCommit, ...updates };
		if (keyboardWeightCommitTimer) clearTimeout(keyboardWeightCommitTimer);
		keyboardWeightCommitTimer = setTimeout(flushKeyboardWeightCommit, 150);
	}
	let keyboardWeightCommitTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingKeyboardWeightCommit: Record<string, number> | null = null;
	let weightCommitTail = Promise.resolve();
	function commitWeights(updates: Record<string, number>) {
		const request = weightCommitTail.then(() => onWeightCommit?.(updates));
		weightCommitTail = request.catch(() => {});
		// Requests report their own failures; retain queued work until it settles.
		void trackWrite(weightCommitTail);
	}
	function flushKeyboardWeightCommit() {
		if (keyboardWeightCommitTimer) clearTimeout(keyboardWeightCommitTimer);
		keyboardWeightCommitTimer = null;
		if (pendingKeyboardWeightCommit) commitWeights(pendingKeyboardWeightCommit);
		pendingKeyboardWeightCommit = null;
	}
	onMount(() => {
		const handle = { commitNow: async () => {
			flushKeyboardWeightCommit();
			await weightCommitTail;
		} };
		registerDirtyField(handle);
		return () => {
			clearWidthDrag();
			unregisterDirtyField(handle);
			flushKeyboardWeightCommit();
		};
	});
</script>

{#if needsRefresh}
	<div class="reorder-error">
		<div role="alert">Your change was saved, but the timeline did not refresh.</div>
		<button type="button" onclick={refreshAfterSave} disabled={refreshing}>Refresh timeline</button>
	</div>
{/if}

{#if reorderError}
	<div class="reorder-error">
		<div role="alert">{reorderError}</div>
		<button type="button" onclick={() => reorderError = null}>Dismiss</button>
	</div>
{/if}

<div class="acts-header" bind:this={header}>
	{#each acts as act, actIdx (act.id)}
		{@const sceneCount = scenesByActId.get(act.id)?.length ?? 0}
		{@const totalWeight = weights?.reduce((sum, weight) => sum + weight, 0) ?? 0}
		{@const pairWeight = (weights?.[actIdx] ?? 0) + (weights?.[actIdx + 1] ?? 0)}
		{@const minWidthPercent = weights && trackWidthPx > 0 && pairWeight > 0
			? Math.ceil(MIN_ACT_PX / trackWidthPx * totalWeight / pairWeight * 100)
			: 0}
		{@const currentWidthPercent = Math.max(minWidthPercent, Math.min(
			100 - minWidthPercent,
			Math.round(weights && pairWeight > 0 ? weights[actIdx] / pairWeight * 100 : 50)
		))}
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="act-col-header"
			data-entity-id={act.id}
			class:act-col-header--selected={selectedEntityId === act.id}
			class:act-col-header--dragging={dragActId === act.id}
			class:act-drop-left={actDropTarget?.idx === actIdx && actDropTarget?.side === 'left' && dragActId !== act.id}
			class:act-drop-right={actDropTarget?.idx === actIdx && actDropTarget?.side === 'right' && dragActId !== act.id}
			style={actPxWidths?.[actIdx] != null
				? `flex: 0 0 ${actPxWidths[actIdx]}px;`
				: `flex: ${weights?.[actIdx] ?? 1};`}
			ondragover={(e) => actDragOver(e, actIdx)}
			ondrop={(e) => actDrop(e, actIdx)}
			ondragleave={() => { if (actDropTarget?.idx === actIdx) actDropTarget = null; }}
			onclick={(e) => {
				/* Don't hijack clicks on inner buttons, inputs, textareas, the drag grip, or width-resize handle. */
				const t = e.target as HTMLElement;
				if (t.closest('button, input, textarea, .act-grip, .insert-overlay, .width-handle, .delete-confirm')) return;
				onSelectAct?.(act.id);
			}}
		>
			{#if actIdx < acts.length - 1 && minWidthPercent < 50}
				<!-- Right-edge handle for resizing this act vs. its neighbor. Hidden until hover. -->
					<div
						class="width-handle"
						class:dragging={widthDrag?.idx === actIdx}
						title="Drag to resize {act.name}"
						role="slider"
						aria-orientation="horizontal"
						aria-label="Width of {act.name} relative to {acts[actIdx + 1].name}"
						aria-valuemin={minWidthPercent}
						aria-valuemax={100 - minWidthPercent}
						aria-valuenow={currentWidthPercent}
						tabindex="0"
						onpointerdown={(e) => startWidthDrag(e, actIdx)}
						onpointermove={moveWidthDrag}
						onpointerup={endWidthDrag}
						onpointercancel={cancelWidthDrag}
						onlostpointercapture={cancelWidthDrag}
						onkeydown={(e) => resizeActWithKeyboard(e, actIdx)}
					></div>
			{/if}
			<!-- Insert-between overlay on the act's LEFT boundary. Absolute so it doesn't take flex space (D6/5A). -->
			<div class="insert-overlay" class:active={insertingAtIdx === actIdx}>
				{#if insertingAtIdx === actIdx}
					<!-- svelte-ignore a11y_autofocus -->
					<input
						class="insert-input"
						type="text"
						placeholder="Act name"
						bind:value={insertName}
						onkeydown={handleInsertKey}
						onblur={() => { if (!savingInsert && !insertName.trim()) cancelInsert(); }}
						disabled={savingInsert}
						autofocus
						aria-label="Insert act before {act.name}"
					/>
					{#if insertError}<div class="insert-error" role="alert">{insertError}</div>{/if}
				{:else}
					<button
						class="insert-btn"
						aria-label="Insert act before {act.name}"
						title="Insert act before {act.name}"
						onclick={(e) => { e.stopPropagation(); openInsertAt(actIdx); }}
					>+</button>
				{/if}
			</div>

			<div class="act-col-content">
				<div class="act-name-row">
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<span
						class="act-grip"
						role="slider"
						tabindex="0"
						aria-label="Reorder {act.name} with left and right arrow keys"
						aria-orientation="horizontal"
						aria-valuemin={1}
						aria-valuemax={acts.length}
						aria-valuenow={(keyboardActOrder?.indexOf(act.id) ?? actIdx) + 1}
						title="Drag or use arrow keys to reorder"
						draggable="true"
						ondragstart={(e) => actDragStart(e, act.id)}
						ondragend={actDragEnd}
						onkeydown={(e) => moveActWithKeyboard(e, act.id)}
					>⋮⋮</span>
					<button class="act-name" onclick={() => onSelectAct?.(act.id)}>{act.name}</button>
					<button
						class="act-delete-btn"
						aria-label="Delete {act.name}"
						title="Delete act"
						disabled={deletingInProgress}
						onclick={() => openDeleteConfirm(act)}
					>×</button>
				</div>

			{#if deletingActId === act.id && deletingAct}
				<div class="delete-confirm">
					<span class="delete-confirm-msg">
						Delete <strong>{deletingAct.name}</strong>?
						{#if deletingSceneCount && !reparentCandidates.length}
							Its {deletingSceneCount} scene{deletingSceneCount === 1 ? '' : 's'} will be deleted too.
						{/if}
						{#if deleteCount > 0}
							{deleteCount} time {deleteCount === 1 ? 'range is' : 'ranges are'} affected.
						{/if}
					</span>
					{#if deletingSceneCount > 0 && reparentCandidates.length > 0}
						<div class="reparent-picker">
							<div class="reparent-label">
								Move {deletingSceneCount} scene{deletingSceneCount === 1 ? '' : 's'} to:
							</div>
							{#each reparentCandidates as cand (cand.id)}
								<label class="reparent-opt">
									<input
										type="radio"
										name="reparent-{act.id}"
										value={cand.id}
										bind:group={reparentTarget}
										disabled={deletingInProgress}
									/>
									<span>{cand.name}</span>
								</label>
							{/each}
							<label class="reparent-opt reparent-opt--danger">
								<input
									type="radio"
									name="reparent-{act.id}"
									value="__delete__"
									bind:group={reparentTarget}
									disabled={deletingInProgress}
								/>
								<span>Delete scenes too</span>
							</label>
						</div>
					{/if}
					<div class="delete-confirm-btns">
						<button
							class="btn-danger"
							onclick={confirmDelete}
							disabled={deletingInProgress || stalePrompt || reviewingChanges}
						>{deletingInProgress ? '…' : 'Delete'}</button>
						<button class="btn-cancel" onclick={cancelDelete} disabled={deletingInProgress}>Cancel</button>
					</div>
					{#if deleteError}<div class="scene-error" role="alert">{deleteError}</div>{/if}
					{#if stalePrompt}
						<button onclick={refreshDeletePrompt} disabled={deletingInProgress}>Refresh prompt</button>
					{/if}
				</div>
			{:else if expandingActId === act.id}
				<div class="scene-form">
					<textarea
						class="scene-textarea"
						bind:value={sceneNamesInput}
						placeholder="One scene name per line"
						rows="3"
						disabled={savingScenes}
					></textarea>
					{#if sceneError}<div class="scene-error" role="alert">{sceneError}</div>{/if}
					<div class="scene-form-btns">
						<button class="btn-save" onclick={saveScenes} disabled={savingScenes}>
							{savingScenes ? 'Working…' : checkScenesOnly ? 'Check scenes' : 'Save scenes'}
						</button>
						<button class="btn-cancel" onclick={cancelSceneForm} disabled={savingScenes}>Cancel</button>
					</div>
				</div>
			{:else}
				<div class="act-meta">
					{#if sceneCount > 0}
						{sceneCount} scene{sceneCount === 1 ? '' : 's'}
					{:else}
						<button class="break-btn" disabled={savingScenes || uncertainBatch && expandingActId !== null} onclick={() => openSceneForm(act.id)}>
							Break into scenes
						</button>
					{/if}
				</div>
			{/if}
			</div>
		</div>
	{/each}

	{#if acts.length === 0}
		<div class="acts-empty">No acts yet. Click + Act to begin your story.</div>
	{/if}
</div>


{#if acts.length > 0}
	<div class="scenes-row">
		{#each acts as act, sceneActIdx (act.id)}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				class="scenes-act"
				data-act-id={act.id}
				class:scenes-act--drop={sceneDropTarget?.actId === act.id}
				style={actPxWidths?.[sceneActIdx] != null
					? `flex: 0 0 ${actPxWidths[sceneActIdx]}px;`
					: `flex: ${weights?.[sceneActIdx] ?? 1};`}
				ondragover={(e) => sceneActDragOver(e, act.id)}
				ondrop={(e) => sceneActDrop(e, act.id)}
				ondragleave={() => { if (sceneDropTarget?.actId === act.id) sceneDropTarget = null; }}
			>
				{#if (scenesByActId.get(act.id)?.length ?? 0) > 0}
					{#each scenesByActId.get(act.id)! as scene, k (scene.id)}
						<div
							class="scene-cell"
							role="button"
							tabindex="0"
							aria-label="Select {scene.name}. {scenePositionLabel(scene)}. Alt plus left and right reorders; Alt plus up and down moves between acts."
							data-entity-id={scene.id}
							class:scene-cell--selected={selectedEntityId === scene.id}
							class:scene-cell--dragging={dragSceneId === scene.id}
							title={scene.name}
							draggable="true"
							ondragstart={(e) => sceneDragStart(e, scene.id)}
							ondragend={sceneDragEnd}
							onclick={() => onSelectScene?.(scene.id)}
							onkeydown={(e) => onSceneKeydown(e, scene)}
						><span class="ordinal">S{k + 1}</span><span class="scene-name">{scene.name}</span></div>
					{/each}
				{:else}
					<div class="scenes-act-empty">· · · · ·</div>
				{/if}
			</div>
		{/each}
	</div>
{/if}

<style>
	.acts-header {
		display: flex;
		min-height: 56px;
		background: var(--color-surface-2, #1c1f28);
		border-bottom: 1px solid var(--color-border, #2a2d35);
		align-items: stretch;
		/* Mirror .rows' scrollbar-gutter reservation so act columns end at
		   the same x as the bars below. --tl-gutter is set by Timeline.svelte. */
		padding-right: var(--tl-gutter, 0px);
		box-sizing: border-box;
	}

	/* Insert-between overlay — absolute child of each act-col-header, positioned over the LEFT boundary so it doesn't take flex space. */
	.insert-overlay {
		position: absolute;
		top: 0;
		left: -12px;
		bottom: 0;
		width: 24px;
		display: flex;
		align-items: center;
		justify-content: center;
		/* Sits above .width-handle (z-index: 6) on the previous column so
		   the + isn't covered when the two affordances meet at a boundary. */
		z-index: 10;
		pointer-events: auto;
	}
	.insert-overlay.active {
		width: 160px;
		left: -80px;
		background: var(--color-surface-2, #1c1f28);
	}
	.insert-btn {
		opacity: 0;
		background: var(--color-surface, #161920);
		border: 1px dashed var(--color-text-muted, #6b7280);
		color: var(--color-text-muted, #6b7280);
		border-radius: 4px;
		font-size: 14px;
		line-height: 1;
		padding: 0;
		width: 24px;
		height: 24px;
		cursor: pointer;
		transition: opacity 0.12s, color 0.12s, border-color 0.12s;
	}
	.insert-overlay:hover .insert-btn {
		opacity: 1;
	}
	.insert-btn:focus-visible {
		opacity: 1;
	}
	.insert-btn:hover {
		color: var(--color-accent, #c8942a);
		border-color: var(--color-accent, #c8942a);
	}
	.insert-input {
		width: 100%;
		background: var(--color-surface, #161920);
		color: var(--color-text, #e8e0d0);
		border: 1px solid var(--color-accent, #c8942a);
		border-radius: 4px;
		padding: 4px 6px;
		font-family: var(--font-display, 'Fraunces', Georgia, serif);
		font-size: 13px;
		outline: none;
	}
	.insert-error {
		position: absolute;
		bottom: -14px;
		left: 0;
		right: 0;
		font-size: 10px;
		color: #ef4444;
		text-align: center;
	}
	.act-col-header {
		position: relative;
	}
	.act-col-header {
		border-right: 1px solid var(--color-border, #2a2d35);
		border-top: 2px solid transparent;
		padding: 8px 14px;
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 4px;
		cursor: pointer;
		/* Override flex's default min-width: auto so the column actually
		   shrinks to its flex-allocated width. Without this, intrinsic
		   min-content (~87px from the Fraunces title + grip + delete +
		   "Break into scenes" link) pins the column wider than its flex
		   share, while .scenes-act below it (no padding, just s0/s1 text)
		   shrinks to the lower flex share. The two rows desync by exactly
		   that gap. The visual minimum is now enforced by the JS
		   MIN_ACT_PX clamp in moveWidthDrag instead. */
		min-width: 0;
		box-sizing: border-box;
		/* overflow stays visible so the absolute .insert-overlay can
		   straddle the left edge into the previous column. The inner
		   .act-col-content (added below) clips the flow content. */
	}
	.act-col-content {
		flex: 1;
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 4px;
		min-width: 0;
		overflow: hidden;
	}
	.act-col-header--selected {
		border-top-color: var(--color-accent, #c8942a);
		background: rgba(200, 148, 42, 0.04);
	}
	.act-col-header:last-child {
		border-right: none;
	}

	.act-name-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex: 1;
		gap: 6px;
		/* Break the min-content propagation chain so the parent
		   .act-col-header can actually shrink to its flex allocation. */
		min-width: 0;
	}
	.act-grip {
		opacity: 0;
		cursor: grab;
		color: var(--color-text-muted, #6b7280);
		font-size: 12px;
		letter-spacing: -1px;
		user-select: none;
		width: 24px;
		height: 24px;
		display: grid;
		place-items: center;
		flex-shrink: 0;
		transition: opacity 0.15s, color 0.15s;
	}
	.act-col-header:hover .act-grip {
		opacity: 0.7;
	}
	.act-grip:focus-visible {
		opacity: 1;
	}
	.act-grip:hover {
		opacity: 1 !important;
		color: var(--color-text, #e8e0d0);
	}
	.act-grip:active {
		cursor: grabbing;
	}
	.act-col-header--dragging {
		opacity: 0.5;
	}
	.act-col-header.act-drop-left {
		box-shadow: inset 3px 0 0 var(--color-accent, #c8942a);
	}
	.act-col-header.act-drop-right {
		box-shadow: inset -3px 0 0 var(--color-accent, #c8942a);
	}

	/* Right-edge width-resize handle. Hidden by default; revealed on
	   act-col-header hover. Sits above the inset border so the cursor wins. */
	.width-handle {
		position: absolute;
		top: 0;
		right: -12px;
		bottom: 0;
		width: 24px;
		cursor: ew-resize;
		z-index: 6;
		opacity: 0;
		transition: opacity 0.12s ease;
	}
	.act-col-header:hover .width-handle,
	.width-handle.dragging,
	.width-handle:focus-visible {
		opacity: 1;
	}
	.width-handle::after {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		left: 11px;
		width: 2px;
		background: rgba(200, 148, 42, 0.55);
	}
	.act-name,
	.break-btn {
		min-height: 24px;
	}
	.act-name {
		background: none;
		border: 0;
		padding: 0;
		font-family: var(--font-display, 'Fraunces', Georgia, serif);
		font-size: 17px;
		font-weight: 500;
		color: var(--color-text, #e8e0d0);
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		cursor: pointer;
	}
	.act-delete-btn {
		background: none;
		border: none;
		color: var(--color-text-muted, #6b7280);
		cursor: pointer;
		font-size: 15px;
		line-height: 1;
		width: 24px;
		height: 24px;
		padding: 0;
		border-radius: 3px;
		flex-shrink: 0;
		opacity: 0;
		transition: opacity 0.15s, color 0.15s;
	}
	.act-col-header:hover .act-delete-btn {
		opacity: 1;
	}
	.act-delete-btn:focus-visible {
		opacity: 1;
	}
	.act-delete-btn:hover {
		color: #ef4444;
	}

	.act-meta {
		font-size: 11px;
		color: var(--color-text-muted, #6b7280);
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		text-align: center;
	}

	.break-btn {
		display: block;
		width: 100%;
		text-align: center;
		background: none;
		border: none;
		color: var(--color-text-muted, #6b7280);
		cursor: pointer;
		font-size: 11px;
		padding: 0;
		font-family: inherit;
		text-decoration: underline dotted;
		transition: color 0.15s;
		/* min-width: 0 removes the flex automatic-min-size floor so the column can shrink; overflow + ellipsis handle visual truncation. */
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.break-btn:hover {
		color: var(--color-accent, #c8942a);
	}

	.scene-form {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.scene-textarea {
		background: var(--color-desktop, #0d0f14);
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		color: var(--color-text, #e8e0d0);
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 12px;
		padding: 4px 6px;
		resize: none;
		width: 100%;
		box-sizing: border-box;
	}
	.scene-textarea:focus {
		outline: 2px solid var(--color-focus);
	}
	.scene-error {
		font-size: 11px;
		color: #ef4444;
	}
	.scene-form-btns {
		display: flex;
		gap: 6px;
	}

	.delete-confirm {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 4px 0;
	}
	.delete-confirm-msg {
		font-size: 11px;
		color: var(--color-text, #e8e0d0);
	}
	.delete-confirm-btns {
		display: flex;
		gap: 6px;
	}
	.reparent-picker {
		display: flex;
		flex-direction: column;
		gap: 3px;
		padding: 4px 0;
	}
	.reparent-label {
		font-size: 11px;
		color: var(--color-text-muted, #6b7280);
		margin-bottom: 2px;
	}
	.reparent-opt {
		display: flex;
		align-items: center;
		gap: 5px;
		font-size: 11px;
		color: var(--color-text, #e8e0d0);
		cursor: pointer;
	}
	.reparent-opt input[type='radio'] {
		margin: 0;
		accent-color: var(--color-accent, #c8942a);
	}
	.reparent-opt--danger {
		color: #ef4444;
	}

	/* Shared button styles */
	.btn-save,
	.btn-danger {
		background: var(--color-accent, #c8942a);
		border: none;
		border-radius: 4px;
		color: #0d0f14;
		cursor: pointer;
		font-size: 11px;
		font-family: inherit;
		font-weight: 600;
		padding: 3px 8px;
		transition: opacity 0.15s;
	}
	.btn-danger {
		background: #ef4444;
		color: #fff;
	}
	.btn-save:disabled,
	.btn-danger:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.btn-cancel {
		background: none;
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		color: var(--color-text-muted, #6b7280);
		cursor: pointer;
		font-size: 11px;
		font-family: inherit;
		padding: 3px 8px;
	}
	.btn-cancel:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.acts-empty {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 12px;
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
	}

	.scenes-row {
		display: flex;
		height: 36px;
		background: var(--color-desktop, #0d0f14);
		border-bottom: 1px solid var(--color-border, #2a2d35);
		padding-right: var(--tl-gutter, 0px);
		box-sizing: border-box;
	}
	.scenes-act {
		flex: 1;
		border-right: 1px solid var(--color-border, #2a2d35);
		display: flex;
		/* Match .act-col-header's min-width: 0 + JS-enforced floor. */
		min-width: 0;
		box-sizing: border-box;
	}
	.scenes-act:last-child {
		border-right: none;
	}
	.scene-cell {
		flex: 1;
		container: beat / inline-size;
		min-width: 0; overflow: hidden; gap: 6px;
		border-right: 1px dashed var(--color-border);
		font-size: 10px;
		color: var(--color-text-muted, #6b7280);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		display: flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
	}
	.scene-cell:hover {
		color: var(--color-text, #e8e0d0);
	}
	.scene-cell--selected {
		color: var(--color-accent, #c8942a);
		background: rgba(200, 148, 42, 0.06);
	}
	.scene-cell--dragging {
		opacity: 0.4;
	}
	.scenes-act--drop {
		background: rgba(200, 148, 42, 0.1);
		outline: 1px dashed var(--color-accent, #c8942a);
		outline-offset: -1px;
	}
	.scene-cell:last-child {
		border-right: none;
	}
	.scenes-act-empty {
		flex: 1;
		font-size: 10px;
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.reorder-error {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		justify-content: space-between;
		flex: none;
		max-height: 35%;
		overflow: auto;
		overflow-wrap: anywhere;
		background: var(--color-danger-solid);
		color: var(--color-on-danger);
		font-size: 13px;
		padding: 8px 12px;
	}
	.reorder-error button {
		flex: none;
		cursor: pointer;
		color: inherit;
		background: transparent;
		border: 1px solid currentColor;
		border-radius: 4px;
	}

	.scene-name { display: none; }
	.ordinal { font-weight: 600; }
	@container beat (min-width: 94px) {
		.scene-name {
			display: block; font-size: 13px; text-transform: none; letter-spacing: 0;
			max-width: calc(100% - 44px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
		}
	}
	.scene-cell span { pointer-events: none; }
</style>
