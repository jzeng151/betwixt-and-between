<!--
  LocationEditor — declarative shell for editing a Location entity.

  Phase 1 wiki-location-branch + wiki-rework slice 6b. Field set:
  Synopsis, Color, plus a read-only "Linked entities" chip row that
  preserves the at-a-glance relationship summary the WorldMap card
  showed before slice 6 reshaped routing. Edit-mode relationship CRUD
  (add/remove via picker dropdowns) is intentionally NOT here yet —
  WorldMap was read-only for relationships, so this is parity, not a
  step backward. A later polish slice can layer in relationship-picker
  groups similar to CharacterEditorBody's REL_GROUPS.

  Title is rendered by EntityDetail's header InlineEdit. This shell
  only declares the body content, matching ActEditor's shape.
-->

<script lang="ts">
	import { editingEntry } from '$lib/util/entry-session.svelte.js';
	const session = editingEntry();
	import { onMount, untrack } from 'svelte';
	import EntityFields from './EntityFields.svelte';
	import EditableField from './EditableField.svelte';
	import EntityLink, { linkLabel } from './EntityLink.svelte';
	import { entities } from '$lib/stores/entities.js';
	import { relationships } from '$lib/stores/relationships.js';
	import {
		worldMapStore,
		worldMaps,
		worldMapsLoadStatus
	} from '$lib/features/map/store.js';
	import { windowStore } from '$lib/os/windows-store.js';
	import { CHARACTER_COLORS } from '$lib/features/timeline/timeline-helpers.js';
	import {
		buildHierarchyIndex,
		getChildren,
		getParent
	} from '$lib/location-hierarchy.js';

	interface Props {
		entityId: string;
		readOnly?: boolean;
	}
	const { entityId, readOnly = false }: Props = $props();

	onMount(() => {
		void worldMapStore.loadMaps().catch(() => {});
	});

	const entity = $derived($entities.find((e) => e.id === entityId));
	const linkedMaps = $derived($worldMaps.filter((m) => m.locationId === entityId));

	// Location-hierarchy state — derived from part_of relationships
	const hierarchyIndex = $derived(buildHierarchyIndex($relationships));
	const parentId = $derived(getParent(hierarchyIndex, entityId));
	const parentEntity = $derived(
		parentId ? $entities.find((e) => e.id === parentId) ?? null : null
	);
	const childIds = $derived(getChildren(hierarchyIndex, entityId));
	const childEntities = $derived(
		childIds
			.map((id) => $entities.find((e) => e.id === id))
			.filter((e): e is NonNullable<typeof e> => e !== undefined)
	);
	// Candidate parents = every other Location entity not already a descendant.
	// Descendants exclude both `entityId` and anything reachable via childrenOf
	// chains so the picker cannot create a cycle (server would reject anyway).
	const descendantIds = $derived.by(() => {
		const out = new Set<string>([entityId]);
		const queue = [entityId];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const child of getChildren(hierarchyIndex, cur)) {
				if (!out.has(child)) {
					out.add(child);
					queue.push(child);
				}
			}
		}
		return out;
	});
	const parentCandidates = $derived(
		$entities.filter((e) => e.type === 'Location' && !descendantIds.has(e.id))
	);

	// part_of relationship row whose `from` is THIS location (single-parent invariant
	// guarantees at most one). Used to delete / replace on picker change.
	const currentPartOfRel = $derived(
		$relationships.find((r) => r.type === 'part_of' && r.fromId === entityId) ?? null
	);

	let parentAtEdit: string | null;
	$effect(() => { if (session?.current.active) parentAtEdit = untrack(() => parentId); });
	async function setParent(newParentId: string | null) {
		// Single-parent: must clear the existing edge before creating a new one
		// (server's single-parent invariant rejects two simultaneous part_of rows
		// for the same child). If the new edge fails server validation we
		// restore the old one so a failed edit can't leave the Location stranded
		// without a parent.
		const previous = currentPartOfRel, edit = session?.current, original = parentAtEdit;
		if (previous) {
			await relationships.deleteRelationship(previous.id);
		}
		if (!newParentId) return edit?.keep('cleared Part of', 'part_of', !!original);
		try {
			await relationships.createRelationship(entityId, newParentId, 'part_of');
			edit?.keep('Part of', 'part_of', original !== newParentId);
		} catch (err) {
			if (previous) {
				try {
					await relationships.createRelationship(previous.fromId, previous.toId, 'part_of');
				} catch {
					// Restore failed (e.g. another tab raced). Force a reload so the
					// UI shows server truth instead of a stale optimistic state.
					await relationships.load();
				}
			} else {
				await relationships.load();
			}
			throw err;
		}
	}

	let parentError = $state('');
	function onParentChange(event: Event) {
		const value = (event.target as HTMLSelectElement).value;
		const target = entityId;
		parentError = '';
		void setParent(value || null).catch(() => {
			if (target === entityId) parentError = "Couldn't change Part of. Check the parent and try again.";
		});
	}

	function openChild(childId: string) {
		windowStore.open('entity-detail', childId);
	}

	// Open the actual WorldMap app window, keyed by this Location so its
	// entityId effect resolves to a map with locationId === entityId.
	// Note: ENTITY_APP routes Location → entity-detail (the surface we're
	// already in), so we open 'world-map' explicitly rather than via
	// openForEntity.
	function openMap() {
		windowStore.open('world-map', entityId);
	}

	async function createMapForLocation() {
		if (!entity || $worldMapsLoadStatus !== 'ready' || linkedMaps.length > 0) return;
		await worldMapStore.createMap(`${entity.name} map`, entityId);
		windowStore.open('world-map', entityId);
	}

	const colorSwatches = CHARACTER_COLORS.map((hex) => ({
		value: hex,
		label: hex,
		color: hex
	}));

	// Mirrors WorldMap.svelte's linkedChips: every relationship row
	// touching this Location becomes a chip showing the OTHER entity,
	// styled by the relationship type's color via EntityLink.
	const linkedChips = $derived.by(() => {
		const out: { key: string; id: string; name: string; relType: string }[] = [];
		for (const r of $relationships) {
			if (r.fromId !== entityId && r.toId !== entityId) continue;
			const linkedId = r.fromId === entityId ? r.toId : r.fromId;
			const linked = $entities.find((e) => e.id === linkedId);
			if (!linked) continue;
			out.push({ key: r.id, id: linked.id, name: linkLabel(linked, r, $entities, $relationships), relType: r.type });
		}
		return out;
	});
</script>

<EntityFields type="Location" {readOnly}>
	<EditableField
		{readOnly}
		{entityId}
		field="synopsis"
		label="Synopsis"
		kind="textarea"
		rows={6}
		placeholder="A few sentences describing this place…"
	/>
	<EditableField
		{readOnly}
		{entityId}
		field="color"
		label="Color"
		kind="swatches"
		swatchOptions={colorSwatches}
	/>

	<section class="hierarchy-section" aria-label="Location hierarchy">
		<p class="section-label">Part of</p>
		{#if readOnly}
			<p class="hierarchy-readonly">
				{parentEntity ? parentEntity.name : 'No parent location'}
			</p>
		{:else}
			<select
				class="hierarchy-select"
				value={parentId ?? ''}
				onchange={onParentChange}
				aria-label="Select parent location"
			>
				<option value="">— no parent —</option>
				{#each parentCandidates as candidate (candidate.id)}
					<option value={candidate.id}>{candidate.name}</option>
				{/each}
			</select>
			{#if parentError}<p role="alert">{parentError}</p>{/if}
		{/if}

		{#if childEntities.length > 0}
			<p class="section-label" style="margin-top: 6px;">Sublocations</p>
			<div class="chip-row">
				{#each childEntities as child (child.id)}
					<button
						type="button"
						class="sublocation-chip"
						onclick={() => openChild(child.id)}
						title="Open {child.name}"
					>
						{child.name}
					</button>
				{/each}
			</div>
		{/if}
	</section>

	<section class="maps-section" aria-label="Maps">
		<p class="section-label">Maps</p>
		{#if linkedMaps.length > 0}
			<button type="button" class="maps-cta" onclick={openMap}>
				Open map{linkedMaps.length > 1 ? `s (${linkedMaps.length})` : ''}
			</button>
		{:else if $worldMapsLoadStatus === 'ready'}
			<button
				type="button"
				class="maps-cta"
				onclick={createMapForLocation}
				disabled={readOnly}
				title={readOnly ? 'Switch to edit mode to create a map' : ''}
			>
				+ Create a map for this Location
			</button>
		{:else if $worldMapsLoadStatus === 'error'}
			<button type="button" class="maps-cta" onclick={() => void worldMapStore.loadMaps().catch(() => {})}>
				Retry loading maps
			</button>
		{:else}
			<p class="linked-empty" role="status">Checking for maps…</p>
		{/if}
	</section>

	<section class="linked-section" aria-label="Linked entities">
		<p class="section-label">Linked entities</p>
		{#if linkedChips.length === 0}
			<p class="linked-empty">
				Nothing links here yet. Characters, events, and scenes that
				reference this location will appear here.
			</p>
		{:else}
			<div class="chip-row">
				{#each linkedChips as chip (chip.key)}
					<EntityLink
						id={chip.id}
						name={chip.name}
						relationshipType={chip.relType as never}
					/>
				{/each}
			</div>
		{/if}
	</section>
</EntityFields>

<style>
	.maps-section,
	.linked-section,
	.hierarchy-section {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.hierarchy-select {
		align-self: flex-start;
		background: var(--color-surface, transparent);
		color: var(--color-text);
		border: 1px solid var(--color-border, #555);
		border-radius: 4px;
		padding: 4px 8px;
		font-size: 11px;
		font-family: inherit;
		min-width: 180px;
	}

	.hierarchy-readonly {
		margin: 0;
		font-size: 11px;
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
	}

	.sublocation-chip {
		background: var(--color-surface, transparent);
		color: var(--color-text);
		border: 1px solid var(--color-rel-loc, var(--color-border, #555));
		border-radius: 12px;
		padding: 2px 8px;
		font-size: 11px;
		font-family: inherit;
		cursor: pointer;
	}

	.sublocation-chip:hover {
		border-color: var(--color-accent);
		color: var(--color-accent);
	}

	.maps-cta {
		align-self: flex-start;
		background: var(--color-surface, transparent);
		color: var(--color-text);
		border: 1px solid var(--color-border, #555);
		border-radius: 4px;
		padding: 4px 10px;
		font-size: 11px;
		cursor: pointer;
	}

	.maps-cta:hover:not(:disabled) {
		border-color: var(--color-accent);
		color: var(--color-accent);
	}

	.maps-cta:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.section-label {
		margin: 0;
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-muted, #6b7280);
	}

	.linked-empty {
		margin: 0;
		font-size: 11px;
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
	}

	.chip-row {
		display: flex;
		flex-wrap: wrap;
		gap: 5px;
	}
</style>
