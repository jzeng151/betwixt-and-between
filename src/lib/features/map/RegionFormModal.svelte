<script lang="ts">
	// Region form: create or edit one polygon's linked Location + color +
	// active-scene range. Form state is bindable so the parent owns the
	// values for the post-save side-effects (interval rewriting, store
	// reload). Inline "+ new Location" affordance is bindable too.
	// Styles come from WorldMap.svelte's :global(.modal-*), :global(.region-*),
	// :global(.color-*), :global(.scene-*), :global(.act-*) rules.

	import type { Entity } from '$lib/stores/entities.js';
	import { focusTrap } from '$lib/actions/focus-trap.js';
	import { MAP_PALETTE as PALETTE } from './color-palette.js';

	let {
		isEditing,
		regionFormLocations,
		acts,
		scenesByAct,
		locationId = $bindable(),
		color = $bindable(),
		sceneIds,
		creatingLocation = $bindable(),
		newLocationName = $bindable(),
		newLocationError,
		newLocationBusy,
		phase,
		error = '',
		onCheck,
		onSave,
		onCancel,
		onStartCreateLocation,
		onCancelCreateLocation,
		onCommitCreateLocation,
		onToggleScene
	}: {
		isEditing: boolean;
		regionFormLocations: Entity[];
		acts: Entity[];
		scenesByAct: Map<string, Entity[]>;
		locationId: string | null;
		color: string;
		sceneIds: Set<string>;
		creatingLocation: boolean;
		newLocationName: string;
		newLocationError: string;
		newLocationBusy: boolean;
		onCheck?: () => void;
		phase?: 'outline' | 'scenes';
		error?: string;
		onSave: () => void;
		onCancel: () => void;
		onStartCreateLocation: () => void;
		onCancelCreateLocation: () => void;
		onCommitCreateLocation: () => void;
		onToggleScene: (sceneId: string) => void;
	} = $props();

	const saving = $derived(!!phase);
	const titleId = $props.id();
</script>

<div
	class="modal-overlay"
	role="dialog"
	aria-modal="true"
	aria-labelledby={titleId}
	tabindex="-1"
	use:focusTrap={{ onEscape: () => phase !== 'outline' && !newLocationBusy && onCancel() }}
>
	<div class="modal-content">
		<h3 id={titleId}>{isEditing ? 'Edit Region' : 'New Region'}</h3>

		{#if onCheck}
			<p role="alert">Couldn't confirm that this was saved. {error}</p>
			<button class="btn-primary" onclick={onCheck}>Try again</button>
		{:else}
		<label>
			Linked Location
			{#if creatingLocation}
				<div class="region-new-loc-row">
					<!-- svelte-ignore a11y_autofocus -->
					<input
						class="region-new-loc-input"
						type="text"
						placeholder="Name of new location…"
						aria-label="Name of new location"
						data-escape-contained
						bind:value={newLocationName}
						autofocus
						disabled={newLocationBusy}
						onkeydown={(e) => {
							if (e.key === 'Enter') onCommitCreateLocation();
							if (e.key === 'Escape') {
								e.preventDefault();
								e.stopPropagation();
								onCancelCreateLocation();
							}
						}}
					/>
					<button type="button" onclick={onCommitCreateLocation} disabled={newLocationBusy}>Add</button>
					<button type="button" onclick={onCancelCreateLocation} disabled={newLocationBusy}>Cancel</button>
				</div>
				{#if newLocationError}
					<span class="region-new-loc-error" role="alert">{newLocationError}</span>
				{/if}
			{:else}
				<div class="region-loc-row">
					<select disabled={saving} bind:value={locationId}>
						<option value={null}>None (unlinked)</option>
						{#each regionFormLocations as loc}
							<option value={loc.id}>{loc.name}</option>
						{/each}
					</select>
					<button
						type="button"
						class="btn-icon"
						disabled={saving}
						onclick={onStartCreateLocation}
						title="Create a new Location and link this region to it"
						aria-label="New location"
					>+</button>
				</div>
			{/if}
		</label>

		<label>
			Color
			<div class="color-palette">
				{#each PALETTE as c}
					<button
						class="color-swatch"
						disabled={saving}
						class:active={color === c}
						aria-label="Color {c}"
						style="background: {c}"
						onclick={() => (color = c)}
					></button>
				{/each}
			</div>
		</label>

		{#if locationId}
			<label>
				Active during
				<div class="scene-tree">
					{#each acts as act}
						{@const scenes = scenesByAct.get(act.id) ?? []}
						{#if scenes.length > 0}
							<div class="act-group">
								<div class="act-label">{act.name}</div>
								{#each scenes as scene}
									<label class="scene-check">
										<input
											type="checkbox"
											disabled={saving}
											checked={sceneIds.has(scene.id)}
											onchange={() => onToggleScene(scene.id)}
										/>
										{scene.name}
									</label>
								{/each}
							</div>
						{/if}
					{/each}
					{#if acts.length === 0 || acts.every((a) => (scenesByAct.get(a.id) ?? []).length === 0)}
						<span class="hint">Create acts and scenes in the Timeline first.</span>
					{/if}
				</div>
			</label>
		{/if}

		{#if error}<p role="alert">{error}</p>{/if}
		{/if}
		{#if phase === 'scenes'}<p role="status">Saving scenes… Cancel closes this form without stopping the save.</p>{/if}
		<div class="modal-actions">
			<button class="btn-secondary" onclick={onCancel} disabled={phase === 'outline' || newLocationBusy}>Cancel</button>
			{#if !onCheck}<button class="btn-primary" onclick={onSave} disabled={saving || creatingLocation}>Save Region</button>{/if}
		</div>
	</div>
</div>
