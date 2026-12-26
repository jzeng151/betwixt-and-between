<!--
  NotesSection — collapsible disclosures listing every Note entity
  attached to the host entity via the `note_of` relationship.

  Phase 1 wiki-rework slice 5. Mounted by EntityDetail under every
  non-Note entity's editor. Notes themselves don't get a Notes section
  (recursive attachment is intentionally not supported).

  Each note renders as `<details>` with the title in the `<summary>`
  (inline-renamable) and an EditableField textarea for the body. The
  `[+ Add note]` chip creates a Note entity + a note_of relationship
  in one shot; the new disclosure auto-opens so the user can type.
-->

<script module lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	// Keep failed renames available if the writer reopens the character window.
	const renames = new SvelteMap<string, { name: string; failed: boolean }>();
</script>

<script lang="ts">
	import { tick } from 'svelte';
	import { failedWrites } from '$lib/stores/pending-writes.js';
	import { deletionChecks, entities as persistedEntities } from '$lib/stores/entities.js';
	import { editorEntities, getCharacterDraft } from '$lib/features/character/character-draft.js';
	const draft = getCharacterDraft();
	const entities = editorEntities();
	import { relationships } from '$lib/stores/relationships.js';
	import EditableField from './EditableField.svelte';
	import InlineEdit from './InlineEdit.svelte';
	import DeleteQuestion, { protectDraft } from './DeleteQuestion.svelte';

	interface Props {
		entityId: string;
		readOnly?: boolean;
	}
	const { entityId, readOnly = false }: Props = $props();

	const attachedNotes = $derived.by(() => {
		if (draft) return $entities.filter(e => e.type === 'Note');
		const noteIds = new Set<string>();
		for (const r of $relationships) {
			if (r.type !== 'note_of') continue;
			if (r.toId === entityId) noteIds.add(r.fromId);
		}
		return $entities
			.filter((e) => e.type === 'Note' && noteIds.has(e.id))
			.sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
	});

	let openSet = $state<Set<string>>(new Set());
	let createError = $state('');
	let busy = $state(false);

	function toggle(id: string) {
		const next = new Set(openSet);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		openSet = next;
	}

	async function addNote() {
		if (busy || readOnly) return;
		if (draft) {
			openSet = new Set([...openSet, draft.addNote().id]);
			return;
		}
		const targetId = entityId;
		busy = true;
		createError = '';
		try {
			const created = await persistedEntities.createEntity('Note', 'Untitled Note');
			await relationships.createRelationship(created.id, targetId, 'note_of');
			openSet = new Set([...openSet, created.id]);
		} catch {
			createError = "Couldn't add note.";
		} finally {
			busy = false;
		}
	}

	async function renameNote(id: string, name: string) {
		if (draft) return draft.updateEntity(id, { name });
		const attempt = { name, failed: false };
		renames.set(id, attempt);
		try {
			await persistedEntities.updateEntity(id, { name }, `attached-title:${id}`);
			if (renames.get(id) === attempt) renames.delete(id);
		} catch {
			if (renames.get(id) === attempt) renames.set(id, { name, failed: true });
		}
	}

	let removing = $state<(typeof attachedNotes)[number]>();
	let add = $state<HTMLButtonElement>();
	async function removed(id: string) {
		removing = undefined;
		draft?.removeNote(id);
		renames.delete(id);
		failedWrites.update(errors => errors.filter(failure => failure.retryKey !== `attached-title:${id}`));
		await tick();
		add?.focus();
	}
</script>

<section class="notes-section" aria-label="Notes">
	<div class="notes-heading">Notes</div>

	{#if attachedNotes.length === 0}
		<p class="notes-empty">No notes yet.</p>
	{:else}
		<div class="notes-list">
			{#each attachedNotes as note (note.id)}
				{@const isOpen = openSet.has(note.id)}
				{@const rename = renames.get(note.id)}
				{#if deletionChecks.get(note.id)?.check}
					<p role="status">Couldn't confirm the deletion. <button type="button" onclick={deletionChecks.get(note.id)?.check}>Check again</button></p>
				{/if}
				<details {@attach protectDraft(note.id)} class="note" data-entity-id={draft ? undefined : note.id} open={isOpen}>
					<summary
						class="note-summary"
						onclick={(e) => {
							e.preventDefault();
							toggle(note.id);
						}}
					>
						<span class="caret">{isOpen ? '▼' : '▶'}</span>
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<span class="note-title" onclick={(e) => e.stopPropagation()}>
							{#if readOnly}
								<span class="note-title-text">{note.name}</span>
							{:else}
								<InlineEdit value={rename?.name ?? note.name} onSave={(name) => renameNote(note.id, name)} />
								{#if rename?.failed}
									<span role="alert" class="notes-error">Couldn't save the title.
										<button type="button" onclick={() => renameNote(note.id, rename.name)}>Retry</button>
									</span>
								{/if}
							{/if}
						</span>
						{#if !readOnly}
							<button
								type="button"
								class="note-detach" aria-disabled={deletionChecks.has(note.id)}
								aria-label="Remove note"
								title="Remove note"
								onclick={(e) => {
									e.stopPropagation();
									if (!deletionChecks.has(note.id)) removing = { ...note, name: rename?.name ?? note.name };
								}}
							>×</button>
						{/if}
					</summary>
					<div class="note-body">
						<EditableField
							entityId={note.id}
							field="body"
							kind="textarea"
							rows={4}
							{readOnly}
							placeholder="Write the note…"
						/>
					</div>
				</details>
			{/each}
		</div>
	{/if}

	{#if !readOnly}
		<button type="button" class="add-note" bind:this={add} onclick={addNote} disabled={busy}>
			{busy ? '…' : '+ Add note'}
		</button>
	{/if}
	{#if removing && !readOnly}
		{@const note = removing}
		<DeleteQuestion entity={note} draft={!!draft} renaming={renames.has(note.id)} onCancel={() => removing = undefined} onDeleted={() => removed(note.id)} />
	{/if}
	{#if createError}<p class="notes-error">{createError}</p>{/if}
</section>

<style>
	.notes-section {
		padding: 14px 18px;
		border-top: 1px solid var(--color-border, #2a2d35);
	}

	.notes-heading {
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-muted, #6b7280);
		margin-bottom: 8px;
	}

	.notes-empty {
		font-size: 12px;
		color: var(--color-text-muted, #6b7280);
		font-style: italic;
		margin: 0 0 8px;
	}

	.notes-list {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.note {
		border: 1px solid var(--color-border, #2a2d35);
		border-radius: 6px;
		background: var(--color-surface, #161920);
	}

	.note-summary {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 10px;
		cursor: pointer;
		list-style: none;
		font-size: 12px;
	}
	.note-summary::-webkit-details-marker {
		display: none;
	}

	.caret {
		font-size: 10px;
		color: var(--color-text-muted, #6b7280);
		flex: 0 0 auto;
	}

	.note-title {
		flex: 1 1 auto;
		min-width: 0;
		color: var(--color-text);
	}

	.note-detach {
		flex: 0 0 auto;
		background: transparent;
		border: none;
		color: var(--color-text-muted, #6b7280);
		font-size: 14px;
		line-height: 1;
		padding: 0 4px;
		cursor: pointer;
	}
	.note-detach:hover {
		color: var(--color-danger);
	}

	.note-body {
		padding: 4px 10px 10px;
	}

	.add-note {
		display: inline-block;
		margin-top: 8px;
		background: transparent;
		border: 1px dashed var(--color-border, #2a2d35);
		color: var(--color-text-muted, #6b7280);
		border-radius: 999px;
		padding: 3px 12px;
		font-size: 11px;
		font-family: var(--font-ui, 'Inter', sans-serif);
		cursor: pointer;
	}
	.add-note:hover {
		color: var(--color-accent);
		border-color: var(--color-accent);
	}
	.add-note:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.notes-error {
		margin-top: 6px;
		color: var(--color-danger);
		font-size: 11px;
	}
</style>
