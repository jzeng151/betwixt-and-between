<!--
  Wiki — alphabetical entity browser (Phase 1 wiki-rework, slice 1).

  The sidebar lists every entity (except Notes — Lock 2 in design specs)
  grouped by type with faint dividers. Picking a sidebar entry mounts
  EntityDetail in the content area. Sidebar dim from scope-store and
  cross-entity hyperlinks land in later slices of the same branch.
-->

<script lang="ts">
	import { setContext, onDestroy, tick } from 'svelte';
	import { sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';
	import { conflictingDrafts, draftLabel, recoverableDrafts } from '$lib/util/pending-commit.js';
	import { entities, entityLoadStatus, entitySnapshotReady } from '$lib/stores/entities.js';
	import { intervals as intervalsStore } from '$lib/features/timeline/intervals-store.js';
	import { relationships } from '$lib/stores/relationships.js';
	import { playhead, intervalContainsT } from '$lib/features/timeline/playhead-store.js';
	import { windowStore } from '$lib/os/windows-store.js';
	import { timelineFilter } from '$lib/features/timeline/filter-store.js';
	import { WIKI_NAV, type WikiNavContext } from '$lib/contexts/wiki-nav.js';
	import type { EntityType } from '$lib/server/db/schema.js';
	import { getEntityTypeColor } from '$lib/entity-type-colors.js';
	import EntityDetail, { pendingEditMode } from '$lib/components/EntityDetail.svelte';
	import ContextMenu from '$lib/os/ContextMenu.svelte';
	import EntryMark from '$lib/components/EntryMark.svelte';
	import { ArrowLeft } from 'lucide-svelte';
	import journal from '$lib/assets/springtide/journal.webp';

	interface Props {
		entityId: string | null;
		windowId: string;
	}
	let { entityId, windowId }: Props = $props();

	// Note entities are deliberately excluded from the sidebar (design
	// specs Lock 2 — Notes are sections of their parent entity, not
	// navigable list items). Type order matches the design ASCII.
	const SIDEBAR_TYPES: EntityType[] = [
		'Character',
		'Location',
		'Event',
		'Scene',
		'Act',
		'Artifact',
		'Item'
	];
	const TYPE_LABEL: Record<EntityType, string> = {
		Character: 'Characters',
		Location: 'Locations',
		Event: 'Events',
		Scene: 'Scenes',
		Act: 'Acts',
		Note: 'Notes',
		Artifact: 'Artifacts',
		Item: 'Items'
	};

	function navigate(id: string) {
		windowStore.setEntityId(windowId, id);
	}

	let back = $state<HTMLButtonElement>();
	let search = $state<HTMLInputElement>();
	let selectedRow: HTMLButtonElement | undefined;
	async function selectRow(id: string, row: HTMLButtonElement) {
		selectedRow = row;
		navigate(id);
		await tick();
		// Only the single-pane layout hides the row and exposes the back button.
		if (back?.offsetWidth) back.focus();
	}
	async function showList() {
		windowStore.setEntityId(windowId, null);
		await tick();
		(selectedRow?.isConnected ? selectedRow : search)?.focus();
	}

	let mounted = true;
	onDestroy(() => { mounted = false; });
	let creating = $state(false);
	let createError = $state('');
	async function createEntry(type: 'Character' | 'Location') {
		if (creating) return;
		creating = true;
		createError = '';
		try {
			const created = await entities.createEntity(type, `Untitled ${type}`);
			if (!mounted) return;
			pendingEditMode.add(created.id);
			navigate(created.id);
		} catch {
			createError = `Couldn't create ${type.toLowerCase()}. Please try again.`;
		} finally {
			creating = false;
		}
	}

	// Expose in-window navigation to descendant components. EntityLink
	// chips inside our subtree (relationship chips, [[Name]] hyperlinks,
	// etc.) call this instead of openEntity() so the click swaps the
	// content area rather than spawning a new window. Outside the Wiki
	// subtree (e.g. a popout entity-detail window), getContext returns
	// undefined and consumers fall back to openEntity. See
	// src/lib/contexts/wiki-nav.ts for the ambient-hijack contract.
	setContext<WikiNavContext>(WIKI_NAV, {
		navigate
	});

	let searchQuery = $state('');
	let activeTypes = $state<Set<EntityType>>(new Set(SIDEBAR_TYPES));

	function toggleType(t: EntityType) {
		const next = new Set(activeTypes);
		if (next.has(t)) next.delete(t);
		else next.add(t);
		activeTypes = next;
	}

	const grouped = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		const out: { type: EntityType; entries: typeof $entities }[] = [];
		for (const t of SIDEBAR_TYPES) {
			if (!activeTypes.has(t)) continue;
			const entries = $entities
				.filter((e) => e.type === t)
				.filter((e) => (q ? e.name.toLowerCase().includes(q) : true))
				.sort((a, b) => a.name.localeCompare(b.name));
			if (entries.length > 0) out.push({ type: t, entries });
		}
		return out;
	});

	const totalSidebarEntities = $derived(
		$entities.filter((e) => SIDEBAR_TYPES.includes(e.type as EntityType)).length
	);

	// ── Context menu (right-click on a sidebar entry) ──────────────────
	let contextMenu = $state<{ entityId: string; x: number; y: number } | null>(null);

	function openContextMenu(e: MouseEvent, entityId: string) {
		e.preventDefault();
		contextMenu = { entityId, x: e.clientX, y: e.clientY };
	}
	function keyboardContextMenu(e: KeyboardEvent, entityId: string) {
		if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
		e.preventDefault();
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		contextMenu = { entityId, x: rect.left, y: rect.bottom };
	}

	const contextItems = $derived(
		contextMenu
			? [
					{ label: 'Send to whiteboard…', onSelect: () => { if (contextMenu) sendReferenceToBoard({ kind: 'entity', id: contextMenu.entityId }, $entities.find(e => e.id === contextMenu?.entityId)?.name ?? 'Entity'); } },
					{
						label: 'Open focused graph',
						icon: '◎',
						onSelect: () => {
							if (!contextMenu) return;
							windowStore.openFocusedGraph([contextMenu.entityId]);
						}
					},
					{
						label: 'Open focused timeline',
						icon: '⟶',
						onSelect: () => {
							if (!contextMenu) return;
							timelineFilter.focus(contextMenu.entityId);
							windowStore.open('timeline');
						}
					}
				]
			: []
	);

	// ── Sidebar dim from playhead/scope ────────────────────────────────
	// An entry is "out of scope" at T iff EITHER it has direct intervals
	// and none of them contain T, OR it has no direct intervals but links
	// to at least one entity that has intervals, and none of those linked
	// entities are active at T. Entries with no time-bound signal stay
	// full-opacity (matches the WorldMap dim semantics — design specs
	// Lock 2 — "dim when scope info exists; do nothing otherwise").
	const outOfScopeIds = $derived.by(() => {
		const out = new Set<string>();
		if ($playhead == null) return out;
		const t = $playhead;

		const ivsByEntity = new Map<string, typeof $intervalsStore>();
		for (const iv of $intervalsStore) {
			const list = ivsByEntity.get(iv.entityId) ?? [];
			list.push(iv);
			ivsByEntity.set(iv.entityId, list);
		}
		function entityActiveAtT(eid: string): boolean {
			const ivs = ivsByEntity.get(eid);
			if (!ivs || ivs.length === 0) return false;
			return ivs.some((iv) => intervalContainsT(iv.startPosition, iv.endPosition, t));
		}

		for (const e of $entities) {
			if (!SIDEBAR_TYPES.includes(e.type as EntityType)) continue;
			const ownIvs = ivsByEntity.get(e.id);
			if (ownIvs && ownIvs.length > 0) {
				if (!entityActiveAtT(e.id)) out.add(e.id);
				continue;
			}
			// No direct intervals — fall back to linked-entity inheritance.
			const linkedIds = $relationships
				.filter((r) => r.fromId === e.id || r.toId === e.id)
				.map((r) => (r.fromId === e.id ? r.toId : r.fromId));
			const ivLinks = linkedIds.filter((id) => (ivsByEntity.get(id)?.length ?? 0) > 0);
			if (ivLinks.length === 0) continue; // no time-bound signal → not dimmed
			if (!ivLinks.some(entityActiveAtT)) out.add(e.id);
		}
		return out;
	});
	const conflicts = $derived(conflictingDrafts(entities, $entities));
	const unsaved = $derived(recoverableDrafts(entities, $entities));
</script>

{#snippet recovery()}
	{#each conflicts as { owner, value, saved, changed, keepDraft, useSaved } (owner)}
		<section class="recovery" aria-label="Compare Wiki drafts">
			<p role="alert">{owner.name} – {draftLabel(owner.field)} {changed ? 'changed again.' : 'changed elsewhere.'} Compare the saved text with your draft below and choose which to keep.</p>
			<label>Saved text<textarea readonly value={saved}></textarea></label>
			<label>My draft<textarea readonly {value}></textarea></label>
			<button type="button" onclick={useSaved}>Use saved text</button>
			<button type="button" onclick={keepDraft}>Save my draft</button>
		</section>
	{/each}
	{#if unsaved.length}
		<section class="recovery" aria-label="Unsaved Wiki drafts">
			{#if unsaved.some(d => d.missing)}
				<p role="alert">Some entries are missing. Reload the list or copy your text before discarding it.</p>
				<button type="button" disabled={$entityLoadStatus === 'loading'} onclick={() => entities.load().catch(() => {})}>Reload entries</button>
			{/if}
			{#each unsaved as { owner, value, missing, editor } (owner)}
				<label>
					{owner.name} – {draftLabel(owner.field)}
					<textarea readonly {value}></textarea>
				</label>
				{#if editor.unconfirmed}<p>Couldn't confirm the save. Discard draft removes only your local copy.</p>{/if}
				{#if !missing}
					<button type="button" onclick={() => editor.save(true)}>Save my draft</button>
				{/if}
				<button type="button" onclick={editor.cancel}>Discard draft</button>
			{/each}
		</section>
	{/if}
{/snippet}

{#if !$entitySnapshotReady}
	<div class="empty-state">
		{@render recovery()}
		{#if $entityLoadStatus === 'error'}
			<p role="alert">Couldn't load your wiki.</p>
			<button onclick={() => entities.load().catch(() => {})}>Retry</button>
		{:else}
			<p role="status">Loading your wiki…</p>
		{/if}
	</div>
{:else if totalSidebarEntities === 0}
	<div class="empty-state">
		{@render recovery()}
		<p>Your wiki is empty. Start with a character or location.</p>
		<div class="empty-actions">
			<button disabled={creating} onclick={() => createEntry('Character')}>Create a character</button>
			<button disabled={creating} onclick={() => createEntry('Location')}>Create a location</button>
		</div>
		{#if creating}<p role="status">Creating entry…</p>{/if}
		{#if createError}<p role="alert">{createError}</p>{/if}
	</div>
{:else}
	<div class="wiki-layout" class:reading={!!entityId}>
		<aside class="wiki-sidebar">
			<div class="sidebar-toolbar">
				<input
					class="search-input"
					bind:this={search}
					type="search"
					placeholder="Search…"
					aria-label="Search wiki"
					bind:value={searchQuery}
				/>
			</div>

			<div class="sidebar-list">
				{@render recovery()}
				{#each grouped as group (group.type)}
					<div class="type-group" style="--type-color: {getEntityTypeColor(group.type)}">
						<div class="type-divider">
							<span class="type-stripe" aria-hidden="true"></span>
							<span class="type-divider-label">{TYPE_LABEL[group.type]}</span>
						</div>
						{#each group.entries as entry (entry.id)}
							<button
								type="button"
								class="entry"
								class:active={entry.id === entityId}
								class:out-of-scope={outOfScopeIds.has(entry.id)}
								onclick={(event) => selectRow(entry.id, event.currentTarget)}
								oncontextmenu={(e) => openContextMenu(e, entry.id)}
								onkeydown={(e) => keyboardContextMenu(e, entry.id)}
							>
								{#if entry.type === 'Character'}<EntryMark type={entry.type} avatar={entry.data?.avatar} />{/if}
								<span>{entry.name}</span>
							</button>
						{/each}
					</div>
				{/each}
				{#if grouped.length === 0}
					<p class="sidebar-empty">No matches.</p>
				{/if}
			</div>

			<div class="type-filter">
				{#each SIDEBAR_TYPES as t}
					<button
						type="button"
						class="type-pill"
						class:on={activeTypes.has(t)}
						aria-pressed={activeTypes.has(t)}
						style="--type-color: {getEntityTypeColor(t)}"
						onclick={() => toggleType(t)}
						title={`Toggle ${TYPE_LABEL[t]}`}
					>
						{TYPE_LABEL[t]}
					</button>
				{/each}
			</div>
		</aside>

		<section class="wiki-content">
			{#if entityId}
				<button class="back" bind:this={back} onclick={showList}><ArrowLeft size={16} aria-hidden="true" /> All entries</button>
				<EntityDetail entityId={entityId} isPopout={true} />
			{:else}
				<div class="no-selection">
					<img src={journal} width="142" height="142" alt="" />
					<h2>Story wiki</h2>
					<p>Choose an entry to read its notes and follow its connections.</p>
				</div>
			{/if}
		</section>
	</div>

	{#if contextMenu}
		<ContextMenu
			items={contextItems}
			x={contextMenu.x}
			y={contextMenu.y}
			onClose={() => (contextMenu = null)}
		/>
	{/if}
{/if}

<style>
	.recovery {
		display: grid;
		padding: 10px;
		gap: 8px;
		overflow: auto;
		overflow-wrap: anywhere;
	}
	.recovery textarea { display: block; box-sizing: border-box; width: 100%; }

	.wiki-layout {
		display: flex;
		height: 100%;
		min-height: 0;
	}

	.wiki-sidebar {
		flex: 0 0 clamp(216px, 23cqw, 292px);
		min-width: 0;
		display: flex;
		flex-direction: column;
		min-height: 0;
		border-right: 1px solid var(--color-border);
		background: var(--color-surface, #161920);
	}

	.sidebar-toolbar {
		padding: 8px 10px;
		border-bottom: 1px solid var(--color-border);
	}

	.search-input {
		width: 100%;
		background: var(--color-surface-2);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: 6px;
		padding: 6px 10px;
		font-size: 12px;
		font-family: var(--font-ui, 'Inter', sans-serif);
	}
	.search-input:focus {
		outline: none;
		border-color: var(--color-accent);
	}

	.sidebar-list {
		flex: 1 1 0;
		overflow-y: auto;
		padding: 4px 0 8px;
	}

	.type-group {
		margin-top: 6px;
	}

	.type-divider {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 10px 12px 4px;
	}
	.type-stripe {
		display: block;
		width: 3px;
		height: 12px;
		border-radius: 2px;
		background: var(--type-color, var(--color-text-muted));
	}
	.type-divider-label {
		font-size: 13px;
		font-weight: 600;
		color: var(--color-text);
	}

	.entry {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 34px;
		width: 100%;
		text-align: left;
		background: transparent;
		border: none;
		color: var(--color-text);
		font-size: 14px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		padding: 5px 18px;
		cursor: pointer;
		line-height: 1.3;
		transition: opacity 200ms ease;
	}
	.entry span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.entry:hover {
		background: var(--color-surface-2);
	}
	.entry.active {
		background: var(--wash);
		box-shadow: inset 3px 0 var(--color-accent);
		color: var(--ink-accent);
		font-weight: 500;
	}
	.entry.out-of-scope {
		opacity: 0.4;
	}
	.entry.out-of-scope:hover {
		opacity: 1;
	}

	.sidebar-empty {
		padding: 14px;
		font-size: 11px;
		color: var(--color-text-muted);
		font-style: italic;
		text-align: center;
	}

	.type-filter {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		padding: 8px 10px;
		border-top: 1px solid var(--color-border);
	}

	.type-pill {
		background: transparent;
		border: 1px solid var(--color-border);
		color: var(--color-text-muted);
		border-radius: 999px;
		padding: 2px 8px;
		font-size: 10px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		cursor: pointer;
	}
	.type-pill.on {
		color: var(--color-text);
		border-color: var(--type-color, var(--color-accent));
	}
	.type-pill:hover {
		color: var(--color-text);
	}

	.wiki-content {
		flex: 1 1 0;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		background: var(--color-desktop);
		overflow-y: auto;
	}

	.no-selection {
		margin: auto;
		max-width: 330px;
		text-align: center;
		padding: 20px;
		font-size: 15px;
		color: var(--color-text-muted);
	}
	.no-selection h2 { font: 500 32px var(--font-display); color: var(--color-text); margin: 12px 0; }
	.wiki-content :global(.entity-detail-host) { min-height: 0; }
	.back { display: none; }
	@container work (max-width: 615px) {
		.wiki-layout:not(.reading) .wiki-content, .reading .wiki-sidebar { display: none; }
		.wiki-sidebar { flex-basis: 100%; }
		.back { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border: none; background: var(--color-surface); color: var(--ink-accent); }
	}

	.empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
	.empty-state button {
		min-height: 40px;
		padding: 8px 14px;
		border: 1px solid var(--color-border);
		border-radius: 5px;
		background: var(--color-surface-2);
		color: var(--color-text);
		cursor: pointer;
	}
	.empty-state button:disabled { opacity: 0.5; cursor: wait; }
	.empty-state {
		display: flex;
		flex-direction: column;
		gap: 16px;
		align-items: center;
		justify-content: center;
		height: 100%;
		padding: 40px;
		color: var(--color-text-muted);
		font-size: 13px;
		text-align: center;
	}
</style>
