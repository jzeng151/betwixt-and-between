<script lang="ts">
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { focusTrap } from '$lib/actions/focus-trap.js';
	import { entities, type Entity } from '$lib/stores/entities.js';
	import { intervals } from '$lib/features/timeline/intervals-store.js';
	import { relationships } from '$lib/stores/relationships.js';
	import { storyFetch } from '$lib/story-fetch.js';

	const { entity, onCancel, onDeleted }: {
		entity: Entity; onCancel: () => void; onDeleted: () => void;
	} = $props();
	const title = $props.id();
	let busy = $state(false);
	let error = $state('');
	let scenes = $state<string[]>([]);
	let targets = $state<Entity[]>([]);
	let moveTo = $state('');
	const spans = $derived($intervals.filter(i => i.startActId === entity.id || i.endActId === entity.id).length);

	// Freeze the choice and membership together, even if another window refreshes the store.
	function count() {
		const rows = get(entities);
		scenes = rows.filter(e => e.type === 'Scene' && e.parentId === entity.id).map(e => e.id);
		targets = rows.filter(e => e.type === 'Act' && e.id !== entity.id);
		moveTo = scenes.length ? targets[0]?.id ?? '' : '';
	}
	onMount(count);

	async function confirm() {
		if (busy) return;
		busy = true;
		error = '';
		try {
			const query = `expectedSceneIds=${scenes.join(',')}` + (moveTo ? `&moveScenesTo=${moveTo}` : '');
			const res = await storyFetch(`/api/entities/${entity.id}?${query}`, { method: 'DELETE' },
				{ retryKey: `delete-act:${entity.id}` });
			if (res.status === 409) {
				await entities.refreshAfterMutation();
				count();
				error = 'The scenes changed. Nothing was deleted. Review the new count.';
				return;
			}
			if (!res.ok) {
				error = "Couldn't delete the act. Check the act and try again.";
				return;
			}
			await Promise.all([entities.refreshAfterMutation(), intervals.load(), relationships.load()]);
			onDeleted();
		} catch {
			error = "Couldn't confirm deletion. Check the story before trying again.";
		} finally {
			busy = false;
		}
	}
</script>

<div class="shade">
	<div role="dialog" aria-modal="true" aria-labelledby={title} tabindex="-1"
		use:focusTrap={{ onEscape: () => !busy && onCancel() }}>
		<strong id={title}>Delete {entity.name}?</strong>
		<p>This act contains {scenes.length} scene{scenes.length === 1 ? '' : 's'}.</p>
		{#if spans}<p>Timeline intervals affected: {spans}.</p>{/if}
		{#if scenes.length && targets.length}
			<select aria-label="Scenes" bind:value={moveTo} disabled={busy}>
				{#each targets as act}<option value={act.id}>Move to {act.name}</option>{/each}
				<option value="">Delete scenes too</option>
			</select>
		{:else if scenes.length}<p>The scenes will be deleted too.</p>{/if}
		{#if error}<p role="alert">{error}</p>{/if}
		<div>
			<button type="button" disabled={busy} onclick={onCancel}>Cancel</button>
			<button type="button" disabled={busy} onclick={confirm}>Delete</button>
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
