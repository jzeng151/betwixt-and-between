<!--
  EntityDetail — host-agnostic router that mounts the right editor for the
  given entity. Locked 2026-04-29 in /plan-design-review (D10/Issue 9A) +
  D12 fall-through rule.

  This component is mounted inside both the Timeline's right-side panel
  (when an act/event/scene is selected) and inside a standalone Window
  (when the user clicks "↗ Move to window" or follows an entity-detail
  hyperlink from a future Wiki entry). Same content, different chrome.

  Routing (post slice 7):
    Act       → ActEditor
    Event     → EventEditor
    Scene     → SceneEditor
    Location  → LocationEditor
    Character → CharacterWikiEditor
    Note      → no editor branch — universal Body section below covers it

  After the entity-type editor branch, EntityDetail mounts a universal
  Body textarea (data.body across all entity types) and a NotesSection
  for non-Note entities. NoteWikiEditor was deleted in slice 7 because
  the universal Body field replaced its sole responsibility.

  Title is inline-editable in the panel header (single rename surface per
  D10). Footer has a Delete button with the inline-confirmation pattern
  matching ActsHeader's delete-confirm.

-->

<script module lang="ts">
	// IDs of entities freshly created via a "+ New" affordance elsewhere.
	// Callers add the id BEFORE calling windowStore.open('entity-detail', id);
	// the next EntityDetail mount that matches consumes the entry and lands
	// in edit mode with the name input focused + selected. Mirrors
	// `pendingEditMode` in CharacterEditor.svelte:4 — same pattern for the
	// universal entity-detail surface.
	export const pendingEditMode = new Set<string>();
</script>

<script lang="ts">
	import { sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';
	import { onDestroy } from 'svelte';
	import { CharacterRefreshFailed, entities as persistedEntities, type Entity } from '$lib/stores/entities.js';
	import { openEntity } from '$lib/navigation.js';
	import { relationships } from '$lib/stores/relationships.js';
	import { entrySession } from '$lib/util/entry-session.svelte.js';
	import { provideCharacterDraft } from '$lib/features/character/character-draft.js';
	import { retireEntryDrafts } from '$lib/util/pending-commit.js';
	import InlineEdit from './InlineEdit.svelte';
	import ActEditor from './ActEditor.svelte';
	import EventEditor from './EventEditor.svelte';
	import SceneEditor from './SceneEditor.svelte';
	import LocationEditor from './LocationEditor.svelte';
	import CharacterWikiEditor from '$lib/features/character/CharacterWikiEditor.svelte';
	import EditableField from './EditableField.svelte';
	import NotesSection from './NotesSection.svelte';
	import StyleEditor from './StyleEditor.svelte';
	import { resolveStyle, type StyleOverride } from '$lib/features/map/style-cascade.js';
	import { resolvePaletteHex } from '$lib/entity-type-colors.js';
	import { buildCharacterIndexById } from '$lib/features/graph/view-builders.js';
	import { preferences } from '$lib/os/preferences-store.js';

	interface Props {
		entityId: string | null;
		characterDraft?: boolean;
		onDraftSaved?: (id: string) => void;
		onDraftSaving?: (saving: boolean) => void;
		/** Called when the user clicks Close on the side-panel chrome. */
		onClose?: () => void;
		/** True when hosted inside a popout Window (hides the
		 *  close-button chrome since the Window itself provides it). */
		isPopout?: boolean;
		/** Initial mode when (re)mounting for a new entityId. Defaults to
		 *  'view'; the Timeline passes 'edit' right after creating an Act
		 *  or Event so the user lands directly in the editor. Resets each
		 *  time entityId changes so view is the default for plain selects. */
		initialMode?: 'view' | 'edit';
	}

	const {
		entityId,
		characterDraft = false,
		onDraftSaved,
		onDraftSaving,
		onClose,
		isPopout = false,
		initialMode = 'view'
	}: Props = $props();

	// The window is rekeyed on Done, remounting the ordinary editor with a real ID.
	// svelte-ignore state_referenced_locally
	const draft = characterDraft ? provideCharacterDraft() : null;
	const entities = draft ?? persistedEntities;
	const entity = $derived($entities.find(e => e.id === (draft?.id ?? entityId)));
	onDestroy(() => draft?.dispose());

	// View/edit mode (Block 5). Default 'view'; resets to initialMode on entityId change.
	// Freshly-created entities flagged in `pendingEditMode` land in 'edit' so
	// the user can rename the `Untitled <Type>` placeholder immediately.
	// Initial values are intentional — the $effect below handles entityId
	// transitions after mount.
	// svelte-ignore state_referenced_locally
	const _initialPending = entityId != null && pendingEditMode.has(entityId);
	// svelte-ignore state_referenced_locally
	if (_initialPending && entityId != null) pendingEditMode.delete(entityId);
	// svelte-ignore state_referenced_locally
	let mode = $state<'view' | 'edit'>(draft || _initialPending ? 'edit' : initialMode);
	// Only reset when entityId changes to a different value — not on every
	// prop re-evaluation. Using a plain variable (not $state) so the effect
	// doesn't track it and avoids an extra re-run cycle.
	// svelte-ignore state_referenced_locally
	let _prevEntityId = entityId;
	$effect(() => {
		if (entityId !== _prevEntityId) {
			_prevEntityId = entityId;

			copyStatus = 'idle';
			if (entityId && pendingEditMode.has(entityId)) {
				pendingEditMode.delete(entityId);
				mode = 'edit';
			} else {
				mode = initialMode;
			}
		}
	});

	let copyStatus = $state<'idle' | 'copied' | 'failed'>('idle');
	async function copyWikiLink() {
		const id = entityId;
		if (!id) return;
		copyStatus = 'idle';
		try {
			await navigator.clipboard.writeText(`[[#${id}]]`);
			if (entityId === id) copyStatus = 'copied';
		} catch {
			if (entityId === id) copyStatus = 'failed';
		}
	}

	const session = entrySession(entities, () => titleId, () => mode === 'edit', () => mode = 'view');
	const questionId = $props.id();

	// Body textarea row count: shrink on small viewports so NotesSection
	// stays in reach on phones (Pass 6 design decision). resize:vertical
	// in field-textarea CSS lets the user grow it manually.
	let viewportWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);
	$effect(() => {
		if (typeof window === 'undefined') return;
		const onResize = () => (viewportWidth = window.innerWidth);
		window.addEventListener('resize', onResize);
		return () => window.removeEventListener('resize', onResize);
	});
	const bodyRows = $derived(viewportWidth < 640 ? 4 : 8);

	// Slice 4 PR-C — entity-level STYLE section (placeable types only: the
	// cascade only renders Character / Artifact / Item as map markers).
	const PLACEABLE_TYPES = ['Character', 'Artifact', 'Item'];
	const isPlaceable = $derived(!!entity && PLACEABLE_TYPES.includes(entity.type));
	const styleValue = $derived(((entity?.data?.style ?? {}) as StyleOverride));
	// The cascade baseline WITHOUT this entity's data.style override, shown as the
	// StyleEditor placeholders so a cleared style field falls back visibly. Uses
	// the resolved palette so the preview tracks a Settings recolor (Phase 2, Item 1).
	// Strip ONLY data.style — keep data.color (the Recolor flow) so the cleared-style
	// baseline matches what the sprite actually resolves to (codex P2): the cascade
	// falls back data.style.color → data.color → cycle → palette.
	const resolvedTypeHex = $derived(resolvePaletteHex($preferences.appearance));
	const inheritedStyle = $derived.by(() => {
		if (!entity) return null;
		const dataNoStyle = { ...((entity.data as Record<string, unknown>) ?? {}) };
		delete dataNoStyle.style;
		return resolveStyle(
			{ ...entity, data: dataNoStyle },
			resolvedTypeHex,
			undefined,
			buildCharacterIndexById($entities).get(entity.id)
		);
	});
	// is_asset defaults true; only an explicit `false` opts the entity out.
	const inPalette = $derived(
		entity ? (entity.data as Record<string, unknown>)?.is_asset !== false : true
	);

	async function persistStyle(next: StyleOverride, field: keyof StyleOverride) {
		if (!entity) return;
		const edit = session.current;
		const data = { ...(entity.data as Record<string, unknown>) };
		// Drop the key entirely when the override is empty so it inherits.
		if (Object.keys(next).length === 0) delete data.style;
		else data.style = next;
		await entities.updateEntity(entity.id, { data }, `entity:${entity.id}:data:style.${field}`, ['style']);
		edit.keep('appearance');
	}

	async function setInPalette(v: boolean) {
		if (!entity) return;
		const edit = session.current;
		const data = { ...(entity.data as Record<string, unknown>) };
		// Default is true → omit the key when shown; persist `false` to opt out.
		if (v) delete data.is_asset;
		else data.is_asset = false;
		await entities.updateEntity(entity.id, { data }, `entity:${entity.id}:data:is_asset`, ['is_asset']);
		edit.keep('palette membership');
	}

	const titleId = $derived(entity?.id);
	const title = $derived(titleId ? session.row(titleId).field() : undefined);

	let confirmingDelete = $state(false);
	let deleting = $state(false);
	let deleteError = $state<string | null>(null);
	let saving = $state(false);
	let saveError = $state('');
	let savedCharacterId = $state<string>();
	async function finishEdit() {
		if (!draft) {
			if (mode === 'edit') return session.done();
			mode = 'edit';
			return;
		}
		if (saving) return;
		// Some input methods activate Done without moving focus from the last field.
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		saving = true;
		saveError = '';
		savedCharacterId = undefined;
		onDraftSaving?.(true);
		try {
			const created = await draft.save();
			onDraftSaved?.(created.id);
		} catch (error) {
			if (error instanceof Error && error.name === 'CharacterDraftConflict' &&
				'characterId' in error && error.characterId === draft.id) {
				saveError = error.message;
				savedCharacterId = draft.id;
			} else if (error instanceof CharacterRefreshFailed) {
				saveError = `${error.message} Your draft is still here. Try Done again.`;
			} else {
				saveError = "Couldn't save character. Your draft is still here. Try Done again.";
			}
		} finally {
			saving = false;
			onDraftSaving?.(false);
		}
	}

	async function openSavedCharacter() {
		if (!savedCharacterId || saving) return;
		saving = true;
		onDraftSaving?.(true);
		try {
			// The original create response was lost, so the saved row may
			// not be present in this window yet. Keep the draft on failure.
			await Promise.all([persistedEntities.refreshAfterMutation(), relationships.load()]);
			if (!$persistedEntities.some(row => row.id === savedCharacterId && row.type === 'Character')) {
				saveError = 'Could not find the saved character. Your draft is still here.';
				return;
			}
			openEntity(savedCharacterId);
		} catch {
			saveError = 'Could not load the saved character. Your draft is still here. Try opening it again.';
		} finally {
			saving = false;
			onDraftSaving?.(false);
		}
	}

	async function confirmDelete() {
		if (!entity) return;
		deleting = true;
		deleteError = null;
		try {
			const id = entity.id;
			await persistedEntities.deleteEntity(id);
			retireEntryDrafts(persistedEntities, id);
			confirmingDelete = false;
			onClose?.();
		} catch (err) {
			deleteError = (err as Error).message;
		} finally {
			deleting = false;
		}
	}

	const eyebrowFor = (e: Entity): string => {
		if (e.type === 'Act') return 'Editing Act';
		if (e.type === 'Event') return 'Editing Event';
		if (e.type === 'Scene') return 'Editing Scene';
		if (e.type === 'Location') return 'Editing Location';
		if (e.type === 'Character') return 'Editing Character';
		if (e.type === 'Note') return 'Editing Note';
		return `Editing ${e.type}`;
	};
</script>

{#if entity}
	<!-- The scrollable character region must be reachable by keyboard in read-only mode. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div oninputcapture={session.typed} class="entity-detail-host" data-entity-id={draft ? undefined : entity.id} data-entity-type={entity.type} inert={saving}
		role={entity.type === 'Character' ? 'region' : undefined}
		aria-label={entity.type === 'Character' ? 'Character details' : undefined}
		tabindex={entity.type === 'Character' ? 0 : undefined}>
		<div class="entity-detail-header">
			<div class="entity-detail-eyebrow-row">
				<span class="entity-detail-eyebrow">{mode === 'edit' ? eyebrowFor(entity) : entity.type}</span>
				<!-- A double-click must not activate the action that replaces the first button. -->
				<div class="entity-detail-actions" onclickcapture={e => { if (e.detail > 1) e.stopPropagation(); }}>
					{#if !draft}
						<button type="button" class="copy-link" onclick={() => sendReferenceToBoard({ kind: 'entity', id: entity.id }, entity.name)}>Send to whiteboard…</button>
						<button type="button" class="copy-link" onclick={copyWikiLink}>Copy Wiki link</button>
					{/if}
					{#if mode === 'edit'}
						<button
							type="button"
							class="mode-cancel" bind:this={session.controls.button}
							onmousedown={(event) => event.preventDefault()}
							onclick={() => draft ? onClose?.() : session.cancel()}
							disabled={deleting}
						>Cancel</button>
					{/if}
					<button
						type="button"
						class="mode-toggle"
						aria-label={mode === 'view' ? 'Edit' : 'Done editing'}
						title={mode === 'view' ? 'Edit' : 'Done editing'}
						disabled={deleting}
						onclick={finishEdit}
					>
						{saving ? 'Saving…' : mode === 'view' ? 'Edit' : 'Done'}
					</button>
					{#if !isPopout && onClose}
						<button
							type="button"
							class="entity-detail-close"
							aria-label="Close panel"
							onclick={onClose}
						>×</button>
					{/if}
				</div>
			</div>
			<p class="copy-status" role="status">{copyStatus === 'copied' ? 'Wiki link copied.' : copyStatus === 'failed' ? 'Could not copy. Select and copy the link below.' : ''}</p>
			{#if copyStatus === 'failed'}
				<input aria-label="Wiki link" readonly value={`[[#${entity.id}]]`} onclick={(event) => event.currentTarget.select()} />
			{/if}
			{#if session.notice}<p role="alert">{session.notice}</p>{/if}
			{#if session.kept}<p role="status">{session.kept}</p>{/if}
			{#if mode === 'edit' && !draft}
				<dialog onkeydown={e => e.stopPropagation()} bind:this={session.controls.question} role="alertdialog" aria-labelledby={questionId} aria-describedby="{questionId}-why">
					<strong id={questionId}>Undo changes to {entity.name}?</strong>
					<p id="{questionId}-why">This will also undo writing already saved in the body or an attached note.</p>
					<button type="button" class="mode-toggle" onclick={() => session.controls.question?.close()}>Keep editing</button>
					<button type="button" class="copy-link" onclick={() => { session.controls.question?.close(); session.cancel(true); }}>Undo changes</button>
				</dialog>
			{/if}
			{#if saveError}<p role="alert">{saveError}</p>{/if}
			{#if savedCharacterId}
				<button type="button" disabled={saving} onclick={openSavedCharacter}>Open saved character</button>
			{/if}
			<div class="entity-detail-title">
				{#if mode === 'edit' && title}
					<InlineEdit value={entity.name} editor={title} forceEditing />
				{:else}
					<span class="entity-detail-title-text">{entity.name}</span>
				{/if}
			</div>
			{#if title?.conflict}
				<p role="alert">This title {title.conflict.changed ? 'changed again. Review the new saved title.' : 'changed elsewhere.'} {mode === 'edit' ? 'Choose which text to keep.' : 'Choose Edit to compare the titles.'}</p>
				{#if mode === 'edit'}
					<label>Saved text<input readonly value={title.conflict.saved} /></label>
					<button type="button" onclick={title.conflict.useSaved}>Use saved text</button>
					<button type="button" onclick={title.conflict.keepDraft}>Save my draft</button>
				{/if}
			{:else if title?.failed}
				<p role="alert">
					Couldn't save the title.
					{#if mode === 'edit'}
						<button type="button" onclick={() => title?.save(true)}>Retry</button>
					{:else}
						Choose Edit to retry.
					{/if}
				</p>
			{/if}
		</div>

		{#if entity.type === 'Act'}
			<ActEditor entityId={entity.id} readOnly={mode === 'view'} />
		{:else if entity.type === 'Event'}
			<EventEditor entityId={entity.id} readOnly={mode === 'view'} />
		{:else if entity.type === 'Scene'}
			<SceneEditor entityId={entity.id} readOnly={mode === 'view'} />
		{:else if entity.type === 'Location'}
			<LocationEditor entityId={entity.id} readOnly={mode === 'view'} />
		{:else if entity.type === 'Character'}
			<CharacterWikiEditor entityId={entity.id} readOnly={mode === 'view'} />
		{:else if entity.type === 'Note'}
			<!-- Note has no structured-fields editor branch — the universal
			     Body section below covers Note's editing surface entirely
			     (slice 7 unified data.body across all entity types). -->
		{:else}
			<!-- Defensive fall-through for any future EntityType added to
			     the schema before its editor lands. -->
			<div class="entity-detail-stub">
				Editor for {entity.type} entities lives in its dedicated app for now.
			</div>
		{/if}

		{#if isPlaceable && mode !== 'view' && inheritedStyle}
			<!-- Slice 4 PR-C — marker style + palette membership. Edit-mode only;
			     edits propagate to every placement of this entity (reference
			     model). Per-placement overrides live in the map marker popover. -->
			<div class="entity-detail-style" data-testid="entity-style-section">
				<hr class="body-divider" />
				<p class="body-eyebrow">Style</p>
				<StyleEditor value={styleValue} inherited={inheritedStyle} onChange={persistStyle} />
				<label class="is-asset-toggle">
					<input
						type="checkbox"
						data-testid="is-asset-toggle"
						checked={inPalette}
						onchange={(e) => setInPalette((e.currentTarget as HTMLInputElement).checked)}
					/>
					Show in placeables palette
				</label>
			</div>
		{/if}

		<!-- Universal Body field. Wikipedia convention: structured fields
		     (infobox) above, prose body, then notes. Note skips the divider
		     + 'BODY' eyebrow since it has nothing above to separate from
		     (Pass 7b design decision). -->
		<div class="entity-detail-body" class:no-divider={entity.type === 'Note'}>
			{#if entity.type !== 'Note'}
				<hr class="body-divider" />
				<p class="body-eyebrow">{entity.type === 'Character' ? 'Biography' : 'Body'}</p>
			{/if}
			<EditableField
				readOnly={mode === 'view'}
				entityId={entity.id}
				field="body"
				label=""
				kind="textarea"
				rows={bodyRows}
				placeholder={entity.type === 'Note'
					? 'Write the note…'
					: `Tell ${entity.name}'s story. Link to entries with [[Name]] or [[Name|label]], or paste a copied Wiki link.`}
			/>
		</div>

		{#if entity.type !== 'Note'}
			<NotesSection entityId={entity.id} readOnly={mode === 'view'} />
		{/if}

		{#if mode !== 'view' && !draft}
		<div class="entity-detail-footer">
			{#if confirmingDelete}
				<div class="delete-confirm">
					<span class="delete-confirm-msg">
						Delete <strong>{entity.name}</strong>?
					</span>
					<div class="delete-confirm-btns">
						<button
							type="button"
							class="btn-cancel"
							disabled={deleting}
							onclick={() => (confirmingDelete = false)}
						>Cancel</button>
						<button
							type="button"
							class="btn-danger"
							disabled={deleting}
							onclick={confirmDelete}
						>{deleting ? '…' : 'Delete'}</button>
					</div>
					{#if deleteError}<div class="delete-error">{deleteError}</div>{/if}
				</div>
			{:else}
				<button
					type="button"
					class="btn-delete"
					onclick={() => (confirmingDelete = true)}
				>Delete {entity.type.toLowerCase()}</button>
			{/if}
		</div>
		{/if}
	</div>
{/if}

<style>
	.entity-detail-host {
		container: article / inline-size;
		display: flex;
		flex-direction: column;
		height: 100%;
		background: var(--color-surface-2, #1c1f28);
		color: var(--color-text, #e8e0d0);
	}
	.entity-detail-host[data-entity-type='Character'] {
		/* Scroll the whole entry, rather than squeezing the portrait and fields
		   into the space left over after Style, Body, and Notes. */
		display: block;
		overflow-y: auto;
		background: var(--color-surface);
	}
	.entity-detail-header {
		padding: 14px 18px;
		background: linear-gradient(120deg, var(--wash), transparent 70%);
		border-bottom: 1px solid var(--color-border, #2a2d35);
	}
	.entity-detail-eyebrow-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	.entity-detail-eyebrow {
		text-transform: uppercase;
		letter-spacing: .12em;
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-muted, #6b7280);
	}
	.entity-detail-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
	}
	dialog {
		max-width: min(24rem, 90vw);
		background: var(--color-surface);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: 8px;
	}
	dialog::backdrop { background: #0007; }
	.mode-toggle {
		background: var(--color-accent, #c8942a);
		color: var(--color-on-accent);
		border: none;
		border-radius: 4px;
		padding: 3px 10px;
		font-size: 11px;
		font-weight: 600;
		font-family: var(--font-ui, 'Inter', sans-serif);
		cursor: pointer;
	}
	.mode-toggle:hover {
		filter: brightness(1.1);
	}
	.mode-cancel, .copy-link {
		background: transparent;
		color: var(--color-text-muted, #6b7280);
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		padding: 3px 10px;
		font-size: 11px;
		font-weight: 600;
		font-family: var(--font-ui, 'Inter', sans-serif);
		cursor: pointer;
	}
	.mode-cancel:hover, .copy-link:hover {
		color: var(--color-text, #e8e0d0);
		border-color: var(--color-text, #e8e0d0);
	}
	.copy-status { margin: 0; font-size: 11px; color: var(--color-text-muted); }
	.entity-detail-title-text {
		display: inline-block;
		padding: 2px 0;
	}
	.entity-detail-close {
		background: transparent;
		border: 1px solid var(--color-border, #2a2d35);
		color: var(--color-text-muted, #6b7280);
		border-radius: 4px;
		width: 24px;
		height: 22px;
		font-size: 13px;
		cursor: pointer;
		padding: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}
	.entity-detail-close:hover {
		color: var(--color-text, #e8e0d0);
		border-color: var(--color-text-muted, #6b7280);
	}
	.entity-detail-title {
		font-family: var(--font-display, 'Fraunces', Georgia, serif);
		font-size: 25px;
		overflow-wrap: anywhere;
		font-weight: 500;
		margin-top: 4px;
	}
	.entity-detail-actions button { font-size: 12px; min-height: 30px; border-radius: 6px; }
	@container article (min-width: 680px) {
		.entity-detail-title { font-size: clamp(32px, 4cqw, 48px); letter-spacing: -.035em; margin-top: 12px; }
		.entity-detail-header { padding: 24px 5cqw; }
		.entity-detail-actions button { font-size: 14px; padding: 7px 14px; }
		.entity-detail-host .entity-detail-body { padding: 8px 5cqw 24px; }
		.entity-detail-body :global(.readonly-textarea) { font-size: 16px; line-height: 1.75; max-width: 76ch; }
		.entity-detail-host :global(.notes-section) { padding-inline: 5cqw; }
	}
	.entity-detail-stub {
		padding: 24px 18px;
		color: var(--color-text-muted, #6b7280);
		font-size: 13px;
		font-style: italic;
		text-align: center;
	}

	/* Universal Body section. For non-Note entities, sits below the
	   structured-fields editor branch with a hairline divider + 'BODY'
	   eyebrow. Note skips both (no structured fields above). Locked
	   in /plan-design-review Pass 1 + Pass 7b. */
	.entity-detail-style {
		padding: 0 18px;
	}
	.is-asset-toggle {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-top: 10px;
		font-size: 11px;
		color: var(--color-text, #e8e0d0);
		cursor: pointer;
	}
	.is-asset-toggle input {
		accent-color: var(--color-accent, #c8942a);
	}
	.entity-detail-body {
		padding: 14px 18px;
	}
	.entity-detail-body.no-divider {
		padding-top: 0; /* Note: textarea is the entire editor surface; remove top padding so it hugs the header */
	}
	.body-divider {
		border: none;
		border-top: 1px solid var(--color-border, #2a2d35);
		margin: 0 0 10px;
	}
	.body-eyebrow {
		margin: 0 0 8px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-muted, #6b7280);
	}
	.entity-detail-footer {
		margin-top: auto;
		padding: 12px 18px;
		border-top: 1px solid var(--color-border, #2a2d35);
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	.btn-delete {
		background: transparent;
		border: 1px solid var(--color-border, #2a2d35);
		color: var(--color-danger);
		border-radius: 4px;
		padding: 6px 10px;
		font-size: 12px;
		cursor: pointer;
	}
	.btn-delete:hover {
		border-color: var(--color-danger);
	}
	.delete-confirm {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.delete-confirm-msg {
		font-size: 13px;
	}
	.delete-confirm-btns {
		display: flex;
		gap: 8px;
		justify-content: flex-end;
	}
	.btn-danger {
		background: var(--color-danger-solid);
		color: var(--color-on-danger);
		border: none;
		border-radius: 4px;
		padding: 6px 12px;
		font-size: 12px;
		cursor: pointer;
	}
	.btn-danger:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.btn-cancel {
		background: transparent;
		border: 1px solid var(--color-border, #2a2d35);
		color: var(--color-text-muted, #6b7280);
		border-radius: 4px;
		padding: 6px 12px;
		font-size: 12px;
		cursor: pointer;
	}
	.delete-error {
		color: var(--color-danger);
		font-size: 11px;
	}
</style>
