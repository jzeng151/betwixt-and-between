<!--
  CharacterEditorBody — orchestrates the Character detail surface. Holds
  the per-field draft state (role, affiliation, motivation, notes, avatar,
  icon, color, timelineLabel) and owns the multi-field saveAll() commit.

  Renders four section children:
    - CharacterHeader (avatar + role + affiliation + icon-pick toggle)
    - CharacterIconPicker (8-col icon grid, shown when iconPickerOpen)
    - CharacterRelationshipsSection (REL_GROUPS chip rows + + picker)
    - CharacterTimelinePrefs (color + show-on-timeline + snippet)
  …plus the Motivation textarea inline.

  Mounted by two wrappers:
    - CharacterEditor.svelte's detail mode (chrome: name InlineEdit,
      mode toggle, popout/close/delete)
    - CharacterWikiEditor.svelte (used by EntityDetail, which provides
      its own header/footer chrome)

  Local field edits take precedence over store updates until their save
  succeeds. Cancel also undoes fields already saved during this edit.
-->

<script lang="ts">
	import { untrack } from 'svelte';
	import { editorEntities, getCharacterDraft } from './character-draft.js';
	const entities = editorEntities();
	const draft = getCharacterDraft();
	import { HEX_COLOR_RE, type TimelineLabelMode } from '$lib/features/timeline/timeline-helpers.js';
	import CharacterHeader from './CharacterHeader.svelte';
	import CharacterIconPicker from './CharacterIconPicker.svelte';
	import CharacterRelationshipsSection from './CharacterRelationshipsSection.svelte';
	import CharacterTimelinePrefs from './CharacterTimelinePrefs.svelte';

	interface Props {
		entityId: string;
		readOnly?: boolean;
	}
	const { entityId, readOnly = false }: Props = $props();
	const motivationId = $props.id();

	function readData(data: Record<string, unknown> | undefined): Record<string, string> {
		return (data ?? {}) as Record<string, string>;
	}

	const entity = $derived($entities.find((e) => e.id === entityId));

	let saveError = $state('');
	let iconPickerOpen = $state(false);
	let failure = $state<'save' | 'restore'>();

	function storedFields(data: Record<string, unknown> | undefined) {
		const d = readData(data);
		const rawLabel = data?.timelineLabel as TimelineLabelMode | undefined;
		let timelineLabel: TimelineLabelMode = { mode: 'name-and-note' };
		if (rawLabel?.mode === 'name-only') timelineLabel = { mode: 'name-only' };
		if (rawLabel?.mode === 'custom') {
			timelineLabel = { mode: 'custom', field: typeof rawLabel.field === 'string' ? rawLabel.field : '' };
		}
		return {
			role: d.role ?? '', affiliation: d.affiliation ?? '', motivation: d.motivation ?? '',
			notes: d.notes ?? '', avatar: d.avatar ?? '', icon: d.icon ?? '',
			color: typeof d.color === 'string' && HEX_COLOR_RE.test(d.color) ? d.color : null,
			timelineLabel
		};
	}

	type Edits = Partial<ReturnType<typeof storedFields>>;
	let edits = $state<Edits>({});
	let submitted: Edits | undefined;
	const fields = $derived({ ...storedFields(entity?.data), ...edits });
	let editingId: string | undefined;
	$effect(() => {
		if (editingId !== entityId) {
			editingId = entityId;
			submitted = undefined;
			failure = undefined;
			edits = {};
		}
		if (readOnly) {
			edits = { ...submitted };
			iconPickerOpen = false;
			saveError = '';
		}
	});

	let panel = $state<HTMLDivElement>();
	const sessionId = $derived(readOnly || draft ? null : entityId);
	const savedKeys = new Set<string>();
	let cancelling = false;
	let restoreValues: Record<string, unknown> | undefined;

	function cancelButton() {
		return panel?.closest('[data-entity-id]')?.querySelector<HTMLButtonElement>('.mode-cancel');
	}

	// Both hosts own the mode buttons. Capture only this editor's Cancel,
	// before its host switches back to view mode (as Done also does).
	$effect(() => {
		if (!sessionId) return;
		const cancel = cancelButton();
		if (!cancel) return;
		const original = untrack(() => entity?.data ?? {});
		savedKeys.clear();
		cancelling = false;
		function cancelEdit() {
			cancelling = true;
			edits = {};
			if (!savedKeys.size) return;
			// Queue the original values behind any pending PATCH for the same
			// character. Keep unrelated updates made during the edit.
			restoreValues = Object.fromEntries([...savedKeys].map(key => [key, original[key]]));
			void restoreFields();
		}
		cancel.addEventListener('click', cancelEdit);
		return () => cancel.removeEventListener('click', cancelEdit);
	});

	function escapeMotivation(event: KeyboardEvent) {
		if (draft || cancelling || event.key !== 'Escape' || event.isComposing) return;
		const cancel = cancelButton();
		if (!cancel || cancel.disabled) return;
		event.preventDefault();
		event.stopPropagation();
		cancel.focus();
		cancel.click();
	}

	async function restoreFields() {
		if (!restoreValues) return;
		const data = { ...entity?.data, ...restoreValues };
		for (const key in restoreValues) if (restoreValues[key] === undefined) delete data[key];
		await submit({}, data, 'restore');
	}

	async function saveAll(event?: Event) {
		if (readOnly || cancelling) return;
		// Keyboard focus reaches Cancel before its click. Only save if the
		// writer moves on without activating it in this editor.
		const next = event instanceof FocusEvent && event.relatedTarget;
		if (!draft && next instanceof HTMLElement && next === cancelButton()) {
			const id = entityId;
			next.addEventListener('blur', () => {
				if (next.isConnected && entityId === id) void saveAll();
			}, { once: true });
			return;
		}
		if (!Object.keys(edits).length) return;
		await saveFields();
	}

	async function saveFields() {
		const attempt = { ...edits };
		for (const key of Object.keys(attempt)) savedKeys.add(key);
		const data: Record<string, unknown> = { ...entity?.data, ...fields };
		if (!fields.color) delete data.color;
		if (!fields.icon) delete data.icon;
		await submit(attempt, data, 'save');
	}

	async function submit(attempt: Edits, data: Record<string, unknown>, action: 'save' | 'restore') {
		if (!entityId) return;
		failure = undefined;
		saveError = '';
		submitted = attempt;
		try {
			await entities.updateEntity(entityId, { data }, `entity:${entityId}:character-form`,
				Object.keys(action === 'restore' ? (restoreValues ?? {}) : attempt));
			if (submitted !== attempt) return;
			submitted = undefined;
			// An acknowledgement only covers the values sent, not subsequent typing.
			for (const key of Object.keys(attempt) as (keyof Edits)[]) {
				if (edits[key] === attempt[key]) delete edits[key];
			}
		} catch {
			if (submitted === attempt) failure = action;
		}
	}

	async function onAvatarChange(dataUrl: string) {
		edits.avatar = dataUrl;
		edits.icon = '';
		await saveAll();
	}

	async function pickIcon(id: string) {
		edits.icon = id;
		edits.avatar = '';
		iconPickerOpen = false;
		await saveAll();
	}
	async function clearIcon() {
		edits.icon = '';
		iconPickerOpen = false;
		await saveAll();
	}
</script>

{#if entity}
	<div bind:this={panel} class="char-detail" class:view-mode={readOnly}>
		<CharacterHeader
			entityName={entity.name}
			avatar={fields.avatar}
			icon={fields.icon}
			bind:role={() => fields.role, value => edits.role = value}
			bind:affiliation={() => fields.affiliation, value => edits.affiliation = value}
			{readOnly}
			{iconPickerOpen}
			onSaveAll={saveAll}
			onToggleIconPicker={() => (iconPickerOpen = !iconPickerOpen)}
			{onAvatarChange}
		/>

		{#if iconPickerOpen && !readOnly}
			<CharacterIconPicker
				selectedIcon={fields.icon}
				onPick={pickIcon}
				onClear={clearIcon}
			/>
		{/if}

		{#if failure === 'restore'}
			<p class="save-error" role="alert">
				Couldn't restore your original character details. Retry to undo your edits.
				<button type="button" onclick={restoreFields}>Retry restore</button>
			</p>
		{:else if failure === 'save'}
			<p class="save-error" role="alert">
				Couldn't save these character details. Your edits are still here.
				<button type="button" onclick={saveFields}>Retry</button>
			</p>
		{/if}
		{#if saveError}<p class="save-error">{saveError}</p>{/if}

		{#if draft}
			<p class="draft-hint">Choose Done to save this character and their notes. You can add relationships after saving.</p>
		{:else}
			<div class="connections">
				<CharacterRelationshipsSection {entityId} {readOnly} onError={(msg) => (saveError = msg)} />
			</div>
		{/if}

		<div class="details">
			{#snippet timelineFields()}
				<CharacterTimelinePrefs {entityId} {readOnly} onSaveAll={saveAll}
					bind:color={() => fields.color, value => edits.color = value}
					bind:timelineLabel={() => fields.timelineLabel, value => edits.timelineLabel = value}
					bind:notes={() => fields.notes, value => edits.notes = value}
				/>
			{/snippet}
			{#if readOnly}
				<details class="timeline-fields">
					<summary>Timeline appearance</summary>
					<div class="fields">{@render timelineFields()}</div>
				</details>
			{:else}
				{@render timelineFields()}
			{/if}

			{#if !readOnly}
				<label class="field-label" for={motivationId}>Motivation</label>
				<textarea
					id={motivationId}
					onkeydown={escapeMotivation}
					class="field-textarea"
					placeholder="What drives this character?"
					bind:value={() => fields.motivation, value => edits.motivation = value}
					onblur={saveAll}
					rows="3"
				></textarea>
			{:else}
				<span class="field-label">Motivation</span>
				<p class="field-display" class:field-empty={!fields.motivation}>
					{fields.motivation || 'Not set.'}
				</p>
			{/if}
			<!-- saveError renders once near the top of the body (line ~187,
			     above the relationships section) — second render dropped
			     2026-05-21 to avoid the same error string appearing in two
			     places simultaneously. -->
		</div>
	</div>
{/if}

<style>
	.char-detail {
		display: flex;
		flex-direction: column;
		gap: 14px;
		padding: 14px 18px;
		/* Scroll internally when the body's natural height exceeds the
		   space the wrapping flex-column gives us. Without this, overflow
		   bubbles up to ancestors — in the Wiki app it dragged the
		   sidebar along with the character content. Matches the pattern
		   used by ActEditor / SceneEditor / LocationEditor. */
		flex: 1 1 0;
		overflow-y: auto;
		min-height: 0;
	}

	.draft-hint { font-size: 13px; line-height: 1.5; color: var(--color-text-muted); }
	.connections { display: grid; gap: 14px; }
	.view-mode .connections { display: flex; flex-wrap: wrap; gap: 18px 36px; }
	.view-mode .connections:not(:has(:global(.rel-group))) { display: none; }
	.view-mode .field-display { font: 460 19px/1.45 var(--font-display); }
	.view-mode .field-label { color: var(--ink-accent); font-size: 13px; }
	.timeline-fields { order: 1; margin-top: 10px; color: var(--color-text-muted); }
	.timeline-fields summary { width: fit-content; padding: 5px 0; cursor: pointer; font-size: 13px; }
	.fields { display: grid; gap: 8px; margin-top: 8px; }
	@container article (min-width: 680px) {
		.char-detail { padding: 26px 5cqw; gap: 24px; }
		.char-detail.view-mode {
			display: grid; grid-template-columns: minmax(220px, 32%) minmax(0, 1fr);
			column-gap: 4cqw; align-items: start;
		}
		.view-mode .connections { grid-column: 1 / -1; grid-row: 2; padding: 18px 22px; background: var(--color-surface-2); border-radius: 12px; }
		.view-mode .details { grid-column: 2; grid-row: 1; padding: 8px 0 0 4cqw; border-left: 1px solid var(--color-border); }
		.view-mode .field-display { font-size: clamp(20px, 2.3cqw, 28px); }
		.view-mode .save-error { grid-column: 1 / -1; }
	}

	.details {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.field-label {
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-muted, #6b7280);
	}

	.field-display {
		font-size: 13px;
		color: var(--color-text);
		margin: 0;
		white-space: pre-wrap;
		word-wrap: break-word;
	}
	.field-empty {
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
	}

	.field-textarea {
		background: var(--color-surface-2, #1c1f28);
		color: var(--color-text);
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 4px;
		padding: 6px 8px;
		font-size: 13px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		line-height: 1.5;
		resize: vertical;
	}
	.field-textarea:focus {
		outline: none;
		border-color: var(--color-accent);
	}

	.save-error { color: var(--color-danger); font-size: 12px; }
</style>
