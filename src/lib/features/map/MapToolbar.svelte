<script module lang="ts">
	export const copyDetails = 'Layout only: regions, base image, size and grid settings. Does not include the map’s location link, time range, painted terrain, ownership changes or history.';
</script>
<script lang="ts">
	import { Copy, ImagePlus } from 'lucide-svelte';
	import { sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';
	import { tick } from 'svelte';
	import { mapGeometrySaving } from './store.js';
	// Map editor toolbar: switcher, rename, new/delete, image upload, linked-
	// Location picker + inline new-Location creation, variant chip, duplicate.
	// Styles come from WorldMap.svelte's :global(.map-*), :global(.btn-icon)
	// rules; rename/inline-new-location share state with the orchestrator via
	// $bindable so the post-commit side effects (worldMapStore updates) stay
	// in WorldMap.svelte.

	import type { Entity } from '$lib/stores/entities.js';
	import type { WorldMap } from './types.js';
	import MapGridSettings from './MapGridSettings.svelte';

	let {
		worldMaps,
		activeMap,
		activeMapId,
		hasCanvas,
		preparingCanvas,
		gridSettingsOpen = $bindable(false),
		height = $bindable(0),
		locations,
		duplicating,
		renamingMapName = $bindable(),
		creatingToolbarLocation = $bindable(),
		toolbarNewLocationName = $bindable(),
		toolbarNewLocationBusy,
		variantLabel,
		onSwitchMap,
		onCreateMap,
		onOpenDeleteConfirm,
		onImageUpload,
		onImagePickerOpen,
		onChangeLinkedLocation,
		onStartRename,
		onCommitRename,
		onCancelRename,
		onStartCreateToolbarLocation,
		onCommitCreateToolbarLocation,
		onCancelCreateToolbarLocation,
		onOpenVariantForm,
		onDuplicate
	}: {
		worldMaps: WorldMap[];
		activeMap: WorldMap | null;
		activeMapId: string | null;
		hasCanvas: boolean;
		preparingCanvas: boolean;
		gridSettingsOpen?: boolean;
		height?: number;
		locations: Entity[];
		duplicating: boolean;
		renamingMapName: string | null;
		creatingToolbarLocation: boolean;
		toolbarNewLocationName: string;
		toolbarNewLocationBusy: boolean;
		variantLabel: (map: WorldMap | null) => string;
		onSwitchMap: (id: string) => void;
		onCreateMap: () => void;
		onOpenDeleteConfirm: () => void;
		onImageUpload: (e: Event) => void;
		// Fired when the "Replace image" file dialog opens, so the parent can pin the
		// view and suspend cycling for the open→pick gap (Codex PR #72 #954).
		onImagePickerOpen?: () => void;
		onChangeLinkedLocation: (value: string) => void;
		onStartRename: () => void;
		onCommitRename: () => void;
		onCancelRename: () => void;
		onStartCreateToolbarLocation: () => void;
		onCommitCreateToolbarLocation: (confirm?: boolean) => void;
		onCancelCreateToolbarLocation: () => void;
		onOpenVariantForm: () => void;
		onDuplicate: () => void;
	} = $props();
	let gridButton = $state<HTMLButtonElement>();
	let gridRevision = $derived(JSON.stringify([activeMapId, activeMap?.gridType, activeMap?.gridCellsX, activeMap?.gridCellsY, activeMap?.gridScaleValue, activeMap?.gridScaleUnit]));
	let viewedGridRevision = '';
	$effect(() => {
		if ($mapGeometrySaving.has(activeMapId ?? '')) return;
		if (gridRevision !== viewedGridRevision) {
			viewedGridRevision = gridRevision;
			if (gridSettingsOpen && gridButton?.parentElement?.contains(document.activeElement)) void closeGridSettings();
			else gridSettingsOpen = false;
		}
	});
	$effect(() => {
		activeMapId;
		gridSettingsOpen = false;
	});
	async function closeGridSettings(savedMapId?: string) {
		if (savedMapId && savedMapId !== activeMapId) return;
		gridSettingsOpen = false;
		await tick();
		gridButton?.focus();
	}
</script>

<div class="map-toolbar" bind:offsetHeight={height}>
	<select
		class="map-switcher"
		aria-label="Active map"
		value={activeMapId}
		onchange={(e) => onSwitchMap((e.target as HTMLSelectElement).value)}
	>
		{#each worldMaps as m}
			<option value={m.id}>{m.name}</option>
		{/each}
	</select>
	{#if renamingMapName !== null}
		<!-- svelte-ignore a11y_autofocus -->
		<input
			class="map-name-input"
			type="text"
			bind:value={renamingMapName}
			autofocus
			onblur={onCommitRename}
			onkeydown={(e) => {
				if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
				if (e.key === 'Escape') onCancelRename();
			}}
		/>
	{:else}
		<button
			class="btn-icon"
			onclick={onStartRename}
			title="Rename map"
			aria-label="Rename map"
			disabled={!activeMap}
		>
			<svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
				<path d="M7.5 1.5 l2 2 -6 6 -2.5 0.5 0.5-2.5 6-6z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>
			</svg>
		</button>
	{/if}
	<button class="btn-icon map-send" disabled={!activeMap} title="Send map to whiteboard" onclick={() => activeMap && sendReferenceToBoard({ kind: 'map', id: activeMap.id }, activeMap.name)}>Send to whiteboard…</button>
	<button class="btn-icon" onclick={onCreateMap} title="New map">+</button>
	<button
		class="btn-icon btn-danger"
		onclick={onOpenDeleteConfirm}
		title="Delete map"
		disabled={!activeMap}
	>×</button>
	{#if hasCanvas}
		<label class="btn-icon" title={activeMap?.baseImageUrl ? 'Replace image' : 'Import image'}>
			<ImagePlus size={16} aria-hidden="true" />
			<!-- onclick fires as the dialog opens → parent pins to suspend cycling (#954). -->
			<input
				type="file" aria-label={activeMap?.baseImageUrl ? 'Replace image' : 'Import image'}
				accept=".jpg,.jpeg,.png,.webp"
				onclick={() => onImagePickerOpen?.()}
				onchange={onImageUpload}
				disabled={preparingCanvas || $mapGeometrySaving.has(activeMapId ?? '')}
				class="image-picker"
			/>
		</label>
	{/if}
	{#if activeMap && hasCanvas}
		<button class="btn-icon grid-toggle" type="button" title="Grid settings" aria-haspopup="dialog" aria-expanded={gridSettingsOpen}
			disabled={$mapGeometrySaving.has(activeMap.id)}
			bind:this={gridButton} onclick={() => (gridSettingsOpen = !gridSettingsOpen)}>Grid</button>
	{/if}
	{#if activeMap}
		{#if creatingToolbarLocation}
			<!-- svelte-ignore a11y_autofocus -->
			<input
				class="map-location-new-input"
				type="text"
				placeholder="Name of new location…"
				aria-label="Name of new location"
				bind:value={toolbarNewLocationName}
				autofocus
				disabled={toolbarNewLocationBusy}
				onblur={() => onCommitCreateToolbarLocation()}
				onkeydown={(e) => {
					if (e.key === 'Enter') onCommitCreateToolbarLocation(true);
					if (e.key === 'Escape') onCancelCreateToolbarLocation();
				}}
			/>
		{:else}
			<select
				class="map-location-picker"
				title="Linked location — what this map depicts"
				aria-label="Linked location"
				value={activeMap.locationId ?? ''}
				aria-disabled={toolbarNewLocationBusy}
				onchange={(e) => {
					const choice = e.currentTarget.value;
					// Keep the saved value until the map store confirms the change.
					e.currentTarget.value = activeMap?.locationId ?? '';
					if (!toolbarNewLocationBusy) onChangeLinkedLocation(choice);
				}}
			>
				<option value="">(no linked location)</option>
				{#each locations as loc}
					<option value={loc.id}>{loc.name}</option>
				{/each}
			</select>
			<button
				class="btn-icon"
				disabled={toolbarNewLocationBusy}
				onclick={onStartCreateToolbarLocation}
				title="Create a new Location and link it to this map"
				aria-label="New location"
			>+</button>
		{/if}
		{#if activeMap.locationId}
			<button
				class="map-variant-chip"
				onclick={onOpenVariantForm}
				title="Edit variant scene range"
			>
				{variantLabel(activeMap)}
			</button>
		{/if}
		<button
			class="btn-icon"
			onclick={onDuplicate}
			disabled={duplicating || $mapGeometrySaving.has(activeMap.id)}
			title={`Duplicate map. ${copyDetails}`}
			aria-label={`Duplicate map. ${copyDetails}`}
		>
			<Copy size={15} aria-hidden="true" />
		</button>
	{/if}
	{#if activeMap && hasCanvas && gridSettingsOpen}
		{#key activeMap.id}<MapGridSettings map={activeMap} onClose={closeGridSettings} />{/key}
	{/if}
</div>

<style>
	.map-toolbar { max-width: calc(100% - 120px); flex-wrap: wrap; border-radius: 10px; }
	.map-toolbar > :is(button, label, select) { min-height: 32px; }
	.map-toolbar select { max-width: min(180px, 100%); }
	.map-toolbar .btn-icon { min-width: 32px; border-radius: 6px; }
	.btn-icon.map-send, button.grid-toggle { width: auto; padding: 0 10px; font-size: 13px; }
	.image-picker { position: absolute; width: 1px; height: 1px; opacity: 0; }
	label:focus-within { outline: 2px solid var(--color-focus); }
</style>
