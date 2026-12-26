<script module lang="ts">
	import { deletionChecks, entities, type Entity } from '$lib/stores/entities.js';
	import { notesStore, type FolderPreview } from '$lib/stores/notes.js';
	import { hasEntryDraft } from '$lib/util/pending-commit.js';
	export const hasUnsavedChanges = (id: string) => notesStore.drafts.has(id) || hasEntryDraft(entities, id);
	// Keep the mounted draft selectable. View mode would show the last saved text.
	export const protectDraft = (id: string) => (node: HTMLElement) => {
		if (!deletionChecks.has(id)) return;
		const fields = [...node.querySelectorAll('input:not([readonly]), textarea:not([readonly]), select:enabled, button:enabled')]
			.filter(el => el.closest('[data-entity-id]') === node && !el.closest('.shade, .check-delete, .entity-detail-close, .copy-link, [aria-disabled]'));
		const lock = (active: boolean) => fields.forEach(el => el.toggleAttribute('readOnly' in el ? 'readonly' : 'disabled', active));
		lock(true);
		return () => lock(false);
	};
	// Match the folder route's accepted true spellings, not JS truthiness.
	export function isFolder(value: unknown) {
		return value === true || value === 1 || (typeof value === 'string' &&
			['t', 'tr', 'tru', 'true', 'y', 'ye', 'yes', 'on', '1'].includes(value.replace(/^[ 	\n\v\f\r]+|[ 	\n\v\f\r]+$/g, '').toLowerCase()));
	}
</script>

<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
	import { focusTrap } from '$lib/actions/focus-trap.js';
	import { intervals } from '$lib/features/timeline/intervals-store.js';
	import { relationships } from '$lib/stores/relationships.js';
	import { trackWrite } from '$lib/stores/pending-writes.js';
	import { storyFetch } from '$lib/story-fetch.js';

	const { entity, onCancel, onDeleted, draft = false, renaming = false }: {
		entity: Entity; draft?: boolean; renaming?: boolean; onCancel: () => void; onDeleted: () => void;
	} = $props();
	const title = $props.id();
	let cancel = $state<HTMLButtonElement>();
	let reviewing = $state(false);
	let retry = $state(false);
	let busy = $state(false);
	let error = $state('');
	const folder = $derived(entity.type === 'Note' && isFolder(entity.data.isFolder));
	let preview = $state<FolderPreview>();
	let counted = $state(false);
	const blocked = $derived(busy || reviewing || (folder ? !preview : !draft && !counted));
	let scenes = $state<string[]>([]);
	let targets = $state<Entity[]>([]);
	let moveTo = $state('');
	const removed = $derived(new Set(moveTo ? [entity.id] : [entity.id, ...scenes]));
	const spans = $derived($intervals.filter(i => removed.has(i.entityId) || i.startActId === entity.id || i.endActId === entity.id).length);
	const links = $derived($relationships.filter(r => removed.has(r.fromId) || removed.has(r.toId)).length);

	// Freeze the choice and membership together, even if another window refreshes the store.
	function count() {
		if (folder) {
			preview = undefined;
			return notesStore.previewFolder(entity.id).then(result => preview = result)
				.catch(() => error = "Couldn't count the notes. Cancel and try again.");
		}
		if (draft) return;
		counted = false;
		const rows = entity.type === 'Act' ? get(entities) : [];
		scenes = rows.filter(e => e.type === 'Scene' && e.parentId === entity.id).map(e => e.id);
		targets = rows.filter(e => e.type === 'Act' && e.id !== entity.id);
		moveTo = scenes.length ? targets[0]?.id ?? '' : '';
		return bounded(() => Promise.all([intervals.load(), relationships.load()])).then(result => {
			if (result) counted = true;
			else error = "Couldn't count what goes with it. Cancel and try again.";
		});
	}
	onMount(() => { void count(); });

	async function bounded<T>(run: (signal: AbortSignal) => Promise<T>) {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const deadline = new Promise<null>(resolve => {
			timer = setTimeout(() => { controller.abort(); resolve(null); }, 30_000);
		});
		return Promise.race([run(controller.signal), deadline]).catch(() => null).finally(() => clearTimeout(timer));
	}

	function close() {
		if (busy) return;
		void deletionChecks.get(entity.id)?.check?.();
		onCancel();
	}

	async function remove(signal: AbortSignal) {
		const { id, type } = entity;
		if (folder) {
			const result = await notesStore.deleteFolder(id, preview);
			if (result !== 'deleted') return result;
		} else if (!draft) {
			const target = moveTo, ids = scenes;
			const query = type === 'Act' ? `?expectedSceneIds=${ids.join(',')}` + (target ? `&moveScenesTo=${target}` : '') : '';
			const path = `/api/entities/${id}`, locked = removed;
			const pending = { get check() { return busy ? undefined : check; } };
			const unlock = () => locked.forEach(key => { if (deletionChecks.get(key) === pending) deletionChecks.delete(key); });
			async function check() {
				const reply = await bounded(signal => storyFetch(path, { signal, cache: 'no-store' }));
				if (reply?.status === 404) void entities.confirmRemoval(id, type, {});
				if (reply?.ok || reply?.status === 404) unlock();
			}
			for (const key of locked) deletionChecks.set(key, pending);
			const res = await storyFetch(path + query, { method: 'DELETE', signal }, { required: false });
			if (res.status < 500) unlock();
			if (res.status === 409 && type === 'Act') {
				await entities.refreshAfterMutation();
				return 'changed';
			}
			if (!res.ok && res.status !== 404) return 'present';
			void entities.confirmRemoval(id, type, res.ok ? { scenes: ids, moveTo: target } : {});
		}
		if (cancel?.isConnected) onDeleted();
		return 'deleted';
	}

	async function confirm() {
		if (blocked) return;
		busy = true;
		error = '';
		const key = `delete-${folder ? 'folder' : entity.type.toLowerCase()}:${entity.id}`;
		const result = await trackWrite(bounded(remove), key);
		busy = false;
		if (result === 'deleted') return;
		if (result === 'changed') {
			retry = false;
			error = `${folder ? 'Folder contents' : 'The scenes'} changed. Nothing was deleted. Review the new count.`;
			reviewing = true;
			await count();
			await tick();
			cancel?.focus();
			setTimeout(() => reviewing = false, 1_000);
		} else {
			retry = true;
			error = "Couldn't confirm the deletion. Check the story before trying again.";
		}
	}
</script>

<div class="shade">
	<div role="dialog" aria-modal="true" aria-labelledby={title} aria-describedby="{title}-details {title}-impact" tabindex="-1"
		use:focusTrap={{ onEscape: close }}>
		<strong id={title}>Delete {folder ? 'folder ' : ''}{entity.name}?</strong>
		{#if folder}
			{#if preview}
				<p id="{title}-details">Also deleted: {preview.notes.length} note{preview.notes.length === 1 ? '' : 's'}.
					{#if preview.folders.length}{preview.folders.length} subfolder{preview.folders.length === 1 ? '' : 's'}.{/if}
					{#if preview.others.length}Other items: {preview.others.length}.{/if}</p>
			{:else if !error}<p id="{title}-details">Counting notes…</p>{/if}
		{:else if !draft && !counted}
			{#if !error}<p id="{title}-details" role="status">Counting…</p>{/if}
		{:else if entity.type === 'Note'}
			<p id="{title}-details">{draft ? 'This removes the note from this draft.' : 'This deletes the note from the notebook too.'}
				Cancel in the editor won’t restore it.</p>
		{:else}
			<p id="{title}-details">This act contains {scenes.length} scene{scenes.length === 1 ? '' : 's'}.</p>
			{#if scenes.length && targets.length}
				<select aria-label="Scenes" bind:value={moveTo} disabled={busy || retry}>
					{#each targets as act}<option value={act.id}>Move to {act.name}</option>{/each}
					<option value="">Delete scenes too</option>
				</select>
			{:else if scenes.length}<p>The scenes will be deleted too.</p>{/if}
		{/if}
		<div id="{title}-impact" aria-live="polite">
			{#if counted && spans}<p>Timeline intervals affected: {spans}.</p>{/if}
			{#if counted && links}<p>Relationships removed: {links}.</p>{/if}
			{#if draft || renaming || hasUnsavedChanges(entity.id) || preview?.notes.some(hasUnsavedChanges)}<p>This includes unsaved changes.</p>{/if}
			{#each $entities.filter(row => row.type === 'Scene' && removed.has(row.id) && hasUnsavedChanges(row.id)) as scene}
				<p>Unsaved changes in "{scene.name}" are deleted too.</p>
			{/each}
		</div>
		{#if error}<p role="alert">{error}</p>{/if}
		<div>
			<button type="button" bind:this={cancel} disabled={busy} onclick={close}>{retry ? 'Close' : 'Cancel'}</button>
			<button type="button" disabled={blocked} onclick={confirm}>{retry ? 'Try again' : 'Delete'}</button>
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
