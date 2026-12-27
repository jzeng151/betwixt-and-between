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

<script lang="ts">
	import { untrack } from 'svelte';
	import { editingEntry } from '$lib/util/entry-session.svelte.js';
	const session = editingEntry();
	import { entities as persistedEntities } from '$lib/stores/entities.js';
	import { editorEntities, getCharacterDraft } from '$lib/features/character/character-draft.js';
	const draft = getCharacterDraft();
	const entities = editorEntities();
	import { relationships } from '$lib/stores/relationships.js';
	import { entityField, retireEntryDrafts } from '$lib/util/pending-commit.js';
	import EditableField from './EditableField.svelte';
	import InlineEdit from './InlineEdit.svelte';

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

	$effect(() => {
		const issue = session?.checkNote;
		if (issue) openSet = new Set([...untrack(() => openSet), issue.id]);
	});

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
		const targetId = entityId, edit = session?.current;
		busy = true;
		createError = '';
		try {
			const created = await persistedEntities.createEntity('Note', 'Untitled Note');
			await relationships.createRelationship(created.id, targetId, 'note_of');
			edit?.keep('added note', created.id);
			openSet = new Set([...openSet, created.id]);
		} catch {
			createError = "Couldn't add note.";
		} finally {
			busy = false;
		}
	}

	async function detachNote(id: string) {
		// Deleting the Note also removes the attachment.
		const edit = session?.current;
		try {
			if (draft) draft.removeNote(id);
			else await persistedEntities.deleteEntity(id);
			retireEntryDrafts(entities, id);
			edit?.rows.delete(id);
			if (!edit?.kept.delete(id)) edit?.keep('removed note', id);
		} catch {
			// Surface via the inline create-error slot since failure is rare.
			createError = "Couldn't remove note.";
		}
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
				{@const title = session?.row(note.id).field() ?? entityField(entities, note.id)}
				{@const body = session?.row(note.id).field('body') ?? entityField(entities, note.id, 'body')}
				{#if title.conflict || body.conflict}
					<p role="alert">{note.name}: {title.conflict ? 'title' : 'body'} changed elsewhere. {readOnly ? 'Choose Edit to compare.' : 'Compare the saved text with your draft.'}</p>
				{:else if body.failed || (title.failed && (session || readOnly))}
					<p role="alert">{note.name}: {title.failed ? 'title' : 'body'} was not saved. {readOnly ? 'Choose Edit to retry.' : isOpen ? 'Press Retry.' : 'Open the note to retry.'}</p>
				{/if}
				<details class="note" data-entity-id={draft ? undefined : note.id} open={isOpen}>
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
								<InlineEdit value={title.value} editor={title} />
								{#if title.conflict}
									<label>Saved title<input readonly value={title.conflict.saved} /></label>
									<button type="button" onclick={title.conflict.useSaved}>Use saved text</button>
									<button type="button" onclick={title.conflict.keepDraft}>Save my draft</button>
								{:else if title.failed}
									<span role="alert" class="notes-error">Couldn't save the title.
										<button type="button" onclick={() => title.save(true)}>Retry</button>
									</span>
								{/if}
							{/if}
						</span>
						{#if !readOnly}
							<button
								type="button"
								class="note-detach"
								aria-label="Remove note"
								title="Remove note"
								onclick={(e) => {
									e.stopPropagation();
									detachNote(note.id);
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
		<button type="button" class="add-note" onclick={addNote} disabled={busy}>
			{busy ? '…' : '+ Add note'}
		</button>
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
