<script lang="ts">
	import type { characterSession } from './character-session.js';
	import { untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { entityForm } from '$lib/util/pending-commit.js';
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
		session: ReturnType<typeof characterSession>;
	}
	const { entityId, readOnly = false, session }: Props = $props();
	const motivationId = $props.id();

	const entity = $derived($entities.find(e => e.id === entityId));
	const labels = { role: 'Role', affiliation: 'Affiliation', motivation: 'Motivation', notes: 'Timeline snippet' };
	const keys = Object.keys(labels) as (keyof typeof labels)[];
	const id = $derived(entityId);
	const editing = $derived(!readOnly);
	const form = $derived.by(() => {
		// Register inherited drafts once per session, not on every store emission.
		const currentId = id;
		const open = editing;
		return untrack(() => {
			const editor = entityForm(entities, currentId);
			if (open) for (const key of keys) editor.field(key);
			return editor;
		});
	});
	const failed = $derived(keys.some(key => form.field(key).failed));
	let iconPickerOpen = $state(false);
	let saveError = $state('');
	let notice = $state('');
	const refused = "Couldn't undo your changes. They are still saved. Press Cancel to try again, or Done to keep them.";
	let undoFailed = $state('');
	let cancelling: Promise<void | string> | undefined;

	$effect(() => {
		if (!editing) return;
		const current = form;
		notice = saveError = undoFailed = '';
		iconPickerOpen = false;
		cancelling = undefined;
		session.finish = async function finish(cancel) {
			if (cancel && !cancelling) cancelling = current.cancel();
			if (cancelling) {
				try {
					const message = await cancelling;
					if (session.finish !== finish) return false;
					undoFailed = '';
					notice = message ?? '';
				} catch (error) {
					if (session.finish !== finish) { current.clearRestoreError(); return false; }
					const status = (error as { status?: number })?.status ?? 0;
					undoFailed = status >= 400 && status < 500 ? refused : "Couldn't confirm the undo. Press Cancel to try again, or Done to check what's saved.";
				} finally {
					if (session.finish === finish) cancelling = undefined;
				}
			}
			if (cancel) return !undoFailed && !keys.some(key => current.field(key).owned);
			if (!undoFailed) return true;
			try { notice = undoFailed === refused ? '' : await current.checkRestore(); }
			catch { current.save(false, true); undoFailed = "Couldn't check what's saved. Press Done to check again."; return false; }
			current.clearRestoreError();
			undoFailed = '';
			if (notice) await current.save();
			return !notice;
		};
		return () => {
			session.finish = undefined;
			current.clearRestoreError();
			if (!cancelling) current.save();
		};
	});

	function onTextKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape' || event.isComposing || draft) return;
		event.preventDefault();
		event.stopPropagation();
		session.cancel();
	}

	async function saveAll(event?: Event) {
		if (readOnly || cancelling || (undoFailed && undoFailed !== refused)) return;
		const cancelButton = session.button;
		if (event instanceof FocusEvent && cancelButton && event.relatedTarget === cancelButton) {
			const current = form;
			cancelButton.addEventListener('blur', () => {
				if (current === form && !cancelling) current.save();
			}, { once: true });
			return;
		}
		await form.save();
	}

	const data = $derived(entity?.data ?? {});
	const color = $derived(typeof data.color === 'string' && HEX_COLOR_RE.test(data.color) ? data.color : null);
	const timelineLabel = $derived((data.timelineLabel ?? { mode: 'name-and-note' }) as TimelineLabelMode);
	const appearance = new SvelteMap<string, { id: string; retry?: () => void }>();
	async function changeAppearance(change: Record<string, unknown>) {
		iconPickerOpen = false;
		const keys = Object.keys(change);
		const key = `entity:${id}:data:${'icon' in change ? 'icon' : keys[0]}`;
		const attempt = { id };
		appearance.set(key, attempt);
		const next = { ...data, ...change };
		for (const k of keys) if (!next[k]) delete next[k];
		try {
			await entities.updateEntity(id, { data: next }, key, keys);
			if (appearance.get(key) === attempt) appearance.delete(key);
		} catch {
			if (appearance.get(key) === attempt) appearance.set(key, { ...attempt, retry: () => changeAppearance(change) });
		}
	}
</script>

{#if entity}
	<div class="char-detail" class:view-mode={readOnly}>
		<CharacterHeader
			entityName={entity.name}
			avatar={String(data.avatar ?? '')}
			icon={String(data.icon ?? '')}
			bind:role={() => form.field('role').value, value => form.edit('role', value)}
			bind:affiliation={() => form.field('affiliation').value, value => form.edit('affiliation', value)}
			{readOnly}
			{iconPickerOpen}
			onSaveAll={saveAll}
			{onTextKeydown}
			onToggleIconPicker={() => (iconPickerOpen = !iconPickerOpen)}
			onAvatarChange={avatar => changeAppearance({ avatar, icon: '' })}
		/>

		{#if iconPickerOpen && !readOnly}
			<CharacterIconPicker
				selectedIcon={String(data.icon ?? '')}
				onPick={icon => changeAppearance({ icon, avatar: '' })}
				onClear={() => changeAppearance({ icon: '' })}
			/>
		{/if}

		{#if undoFailed}
			<p class="save-error" role="alert">{undoFailed}</p>
		{:else if notice}<p role="status">{notice}</p>{/if}
		{#each appearance.values() as attempt}
			{#if attempt.id === id && attempt.retry}
				<p class="save-error" role="alert">Couldn't save the appearance. <button type="button" onclick={attempt.retry}>Retry</button></p>
			{/if}
		{/each}
		{#if failed}
			<p class="save-error" role="alert">Couldn't save these character details. Your edits are still here.
				<button type="button" onclick={() => form.save(true)}>Retry</button>
			</p>
		{/if}
		{#each keys as key}
			{@const conflict = form.field(key).conflict}
			{#if conflict}
				<p role="alert">{labels[key]} {conflict.changed ? 'changed again. Review the new saved text.' : 'changed elsewhere.'} Choose which text to keep.</p>
				<label>Saved text<textarea readonly value={conflict.saved}></textarea></label>
				<button type="button" onclick={conflict.useSaved}>Use saved text</button>
				<button type="button" onclick={conflict.keepDraft}>Save my draft</button>
			{/if}
		{/each}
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
				<CharacterTimelinePrefs {entityId} {readOnly} onSaveNotes={saveAll} {onTextKeydown}
					bind:color={() => color, color => changeAppearance({ color })}
					bind:timelineLabel={() => timelineLabel, timelineLabel => changeAppearance({ timelineLabel })}
					bind:notes={() => form.field('notes').value, value => form.edit('notes', value)}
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
					onkeydown={onTextKeydown}
					class="field-textarea"
					placeholder="What drives this character?"
					bind:value={() => form.field('motivation').value, value => form.edit('motivation', value)}
					onblur={saveAll}
					rows="3"
				></textarea>
			{:else}
				<span class="field-label">Motivation</span>
				<p class="field-display" class:field-empty={!form.field('motivation').value}>
					{form.field('motivation').value || 'Not set.'}
				</p>
			{/if}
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
