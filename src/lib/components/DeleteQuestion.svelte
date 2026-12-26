<script lang="ts">
	import { onMount } from 'svelte';
	import { notesStore, type FolderPreview } from '$lib/stores/notes.js';
	import { get } from 'svelte/store';
	import { focusTrap } from '$lib/actions/focus-trap.js';
	import { entities, type Entity } from '$lib/stores/entities.js';
	import { intervals } from '$lib/features/timeline/intervals-store.js';
	import { relationships } from '$lib/stores/relationships.js';
	import { trackWrite } from '$lib/stores/pending-writes.js';
	import { storyFetch } from '$lib/story-fetch.js';

	const { entity, onCancel, onDeleted, draft = false }: {
		entity: Entity; draft?: boolean; onCancel: () => void; onDeleted: () => void;
	} = $props();
	const title = $props.id();
	let cancel: HTMLButtonElement;
	let retry = $state(false);
	let busy = $state(false);
	let error = $state('');
	const folder = $derived(entity.type === 'Note' && !!entity.data.isFolder);
	let preview = $state<FolderPreview>();
	let scenes = $state<string[]>([]);
	let targets = $state<Entity[]>([]);
	let moveTo = $state('');
	const spans = $derived($intervals.filter(i => i.entityId === entity.id || i.startActId === entity.id || i.endActId === entity.id).length);
	const links = $derived($relationships.filter(r => r.fromId === entity.id || r.toId === entity.id).length);

	// Freeze the choice and membership together, even if another window refreshes the store.
	function count() {
		if (folder) {
			preview = undefined;
			void notesStore.previewFolder(entity.id).then(result => preview = result)
				.catch(() => error = "Couldn't count the notes. Cancel and try again.");
			return;
		}
		if (entity.type !== 'Act') return;
		const rows = get(entities);
		scenes = rows.filter(e => e.type === 'Scene' && e.parentId === entity.id).map(e => e.id);
		targets = rows.filter(e => e.type === 'Act' && e.id !== entity.id);
		moveTo = scenes.length ? targets[0]?.id ?? '' : '';
	}
	onMount(count);

	async function remove() {
		const { id, type } = entity;
		if (folder) {
			const result = await notesStore.deleteFolder(id, preview);
			if (result !== 'deleted') return result;
		} else if (!draft) {
			const target = moveTo, ids = scenes;
			const query = type === 'Act' ? `?expectedSceneIds=${ids.join(',')}` + (target ? `&moveScenesTo=${target}` : '') : '';
			const res = await storyFetch(`/api/entities/${id}${query}`, { method: 'DELETE' }, { required: false });
			if (res.status === 409 && type === 'Act') {
				await entities.refreshAfterMutation();
				return 'changed';
			}
			if (!res.ok && res.status !== 404) return 'present';
			void entities.confirmRemoval(id, type, { scenes: ids, moveTo: target });
		}
		if (cancel?.isConnected) onDeleted();
		return 'deleted';
	}

	async function confirm() {
		if (busy || (folder && !preview)) return;
		busy = true;
		error = '';
		// Bound the wait, not the request: even after Close a late success still counts.
		let timer: ReturnType<typeof setTimeout>;
		const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 30_000); });
		const key = `delete-${folder ? 'folder' : entity.type.toLowerCase()}:${entity.id}`;
		const result = await trackWrite(Promise.race([remove(), deadline]).catch(() => null), key);
		clearTimeout(timer!);
		busy = false;
		if (result === 'deleted') return;
		if (result === 'changed') {
			retry = false;
			error = `${folder ? 'Folder contents' : 'The scenes'} changed. Nothing was deleted. Review the new count.`;
			count();
		} else {
			retry = true;
			error = "Couldn't confirm the deletion. Check the story before trying again.";
		}
	}
</script>

<div class="shade">
	<div role="dialog" aria-modal="true" aria-labelledby={title} tabindex="-1"
		use:focusTrap={{ onEscape: () => !busy && onCancel() }}>
		<strong id={title}>Delete {folder ? 'folder ' : ''}{entity.name}?</strong>
		{#if folder}
			{#if preview}
				<p>Also deleted: {preview.notes.length} note{preview.notes.length === 1 ? '' : 's'}.
					{#if preview.folders.length}{preview.folders.length} subfolder{preview.folders.length === 1 ? '' : 's'}.{/if}
					{#if preview.others.length}Other items: {preview.others.length}.{/if}</p>
			{:else if !error}<p>Counting notes…</p>{/if}
		{:else if entity.type === 'Note'}
			<p>{draft ? 'This removes the note from this draft.' : 'This deletes the note from the notebook too.'}
				Cancel in the editor won’t restore it.</p>
		{:else}
			<p>This act contains {scenes.length} scene{scenes.length === 1 ? '' : 's'}.</p>
			{#if spans}<p>Timeline intervals affected: {spans}.</p>{/if}
			{#if links}<p>Relationships removed: {links}.</p>{/if}
			{#if scenes.length && targets.length}
				<select aria-label="Scenes" bind:value={moveTo} disabled={busy || retry}>
					{#each targets as act}<option value={act.id}>Move to {act.name}</option>{/each}
					<option value="">Delete scenes too</option>
				</select>
			{:else if scenes.length}<p>The scenes will be deleted too.</p>{/if}
		{/if}
		{#if error}<p role="alert">{error}</p>{/if}
		<div>
			<button type="button" bind:this={cancel} disabled={busy} onclick={onCancel}>{retry ? 'Close' : 'Cancel'}</button>
			<button type="button" disabled={busy || (folder && !preview)} onclick={confirm}>{retry ? 'Try again' : 'Delete'}</button>
		</div>
	</div>
</div>

<style>
	.shade { position: fixed; inset: 0; z-index: 10000; display: grid; place-items: center; background: #0008; }
	[role=dialog] { padding: 16px; background: var(--color-surface); color: var(--color-text); border-radius: 8px;
		max-width: 95%; max-height: 95%; overflow: auto; overflow-wrap: anywhere; font-size: 14px; }
	button, select { max-width: 100%; padding: 6px 10px; margin-top: 8px; cursor: pointer; }
	button:last-child { background: var(--color-danger-solid); color: var(--color-on-danger); }
</style>
