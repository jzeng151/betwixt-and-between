<script module lang="ts">
	import { createContext } from 'svelte';

	export const [getCurrentStory, setCurrentStory] = createContext<{ readonly id: string; name: string }>();

	// Settings and the workspace picker can be open together. Refresh both
	// lists after a write, without sharing either form's unsaved inputs.
	let listVersion = $state(0);
	let lastCreatedId = $state<string>();
	// Both lists publish the current title. Only a successful refresh or rename
	// supersedes an older read, not a failed or cancelled picker request.
	let nameSequence = 0;
	let appliedNameSequence = 0;
</script>

<script lang="ts">
	import { getAbortSignal, onMount } from 'svelte';
	import { X } from 'lucide-svelte';
	import { drainPendingCommit } from '$lib/util/pending-commit.js';
	import { failedWrites, flushPendingWrites, trackWrite, trackCreation, writeRetryKey } from '$lib/stores/pending-writes.js';
	import { notesStore } from '$lib/stores/notes.js';
	import { flushBoards } from '$lib/features/whiteboard/store.js';
	import { flushPendingPreferences } from '$lib/os/preferences-sync.js';
	import { windowStore } from '$lib/os/windows-store.js';

	let { onclose }: { onclose?: () => void } = $props();
	const newNameId = $props.id();
	let picker = $state<HTMLDialogElement>();
	let stories = $state<Array<{ id: string; name: string }>>([]);
	const current = getCurrentStory();
	let renameDraft = $state<string>();
	const name = $derived(renameDraft ?? current.name);
	let newName = $state('');
	let failedInputId = $state<string>();
	let error = $state<{ message: string; creationId?: string; blockedByFailedWrites?: boolean }>();
	let loading = $state(true);
	let loadFailed = $state(false);
	let busy = $state(false);
	let progress: HTMLDialogElement;
	// Keep the current and newly created stories in view even in a long picker.
	const listedStories = $derived(onclose
		? [current, ...stories.filter(story => story.id !== current.id).reverse()]
		: stories.map(story => story.id === current.id ? current : story));
	// New characters and their notes live only in the mounted editor until Done.
	const draft = $derived($windowStore.find(win => win.characterDraft));

	$effect(() => {
		if (error?.blockedByFailedWrites && !$failedWrites.length) error = undefined;
	});

	// A retry in the other form reuses the creation ID, not just the title.
	$effect(() => {
		if (!lastCreatedId) return;
		if (error?.creationId === lastCreatedId) error = undefined;
		if (failedInputId === lastCreatedId) {
			failedInputId = undefined;
			newName = '';
		}
	});

	function resumeDraft() {
		if (!draft) return;
		picker?.close();
		windowStore.focus(draft.id);
	}

	async function load(signal: AbortSignal) {
		const sequence = ++nameSequence;
		loading = true;
		loadFailed = false;
		try {
			const response = await fetch('/api/stories', { signal });
			if (!response.ok) throw new Error('Could not load stories.');
			const list = await response.json();
			if (signal.aborted) return;
			stories = list;
			const refreshed = stories.find(story => story.id === current.id);
			if (refreshed && sequence > appliedNameSequence) {
				appliedNameSequence = sequence;
				current.name = refreshed.name;
			}
		} catch {
			if (!signal.aborted) loadFailed = true;
		} finally {
			if (!signal.aborted) loading = false;
		}
	}
	onMount(() => picker?.showModal());
	$effect(() => {
		listVersion;
		void load(getAbortSignal());
	});

	async function save(create: boolean) {
		if (busy || loading) return;
		busy = true;
		error = undefined;
		const submittedName = (create ? newName : name).trim();
		const key = create ? writeRetryKey('settings:story:create', { name: submittedName }) : `settings:story:rename:${current.id}`;
		try {
			const request = (id?: string) => fetch(create ? '/api/stories' : `/api/stories/${current.id}`, {
				method: create ? 'POST' : 'PATCH', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: submittedName, ...(create ? { id } : {}) })
			}).then(async response => {
				if (!response.ok) throw new Error((await response.json()).message ?? 'Could not save the story name.');
				return id;
			});
			if (create) {
				lastCreatedId = await trackCreation(key, request);
				newName = '';
			} else {
				await trackWrite(request(), key);
				appliedNameSequence = ++nameSequence;
				current.name = submittedName;
				renameDraft = undefined;
			}
			listVersion++;
		} catch (cause) {
			const creationId = $failedWrites.find(failure => failure.retryKey === key)?.creationId;
			if (create) failedInputId = creationId;
			error = { creationId, message: cause instanceof Error ? cause.message : 'Could not save the story name.' };
		} finally { busy = false; }
	}

	async function openStory(id: string) {
		if (busy || draft || id === current.id) return;
		busy = true;
		error = undefined;
		progress.showModal();
		let checkingPendingWrites = false;
		try {
			await drainPendingCommit(true);
			const results = await Promise.allSettled([notesStore.flushDrafts(), flushPendingPreferences(), flushBoards()]);
			for (const result of results) {
				if (result.status === 'rejected') throw result.reason;
				if (result.value === false) throw new Error('Save or retry your notes before switching stories.');
			}
			checkingPendingWrites = true;
			await flushPendingWrites();
			checkingPendingWrites = false;
			// A fresh document clears all per-story stores and undo history. Other
			// tabs keep their URL and cannot redirect this tab's pending writes.
			window.location.replace(`/app?story=${encodeURIComponent(id)}`);
		} catch (cause) {
			error = {
				blockedByFailedWrites: checkingPendingWrites,
				message: cause instanceof Error ? cause.message : 'Could not save changes. Story switching was cancelled.'
			};
			progress.close();
			busy = false;
		}
	}
</script>

{#snippet selection()}
	<form onsubmit={(event) => { event.preventDefault(); void save(true); }}>
		<label for={newNameId}>New story name</label>
		<div class="row">
			<input id={newNameId} bind:value={newName} oninput={() => failedInputId = undefined} required maxlength="100" disabled={busy || loading} />
			<button disabled={busy || loading || !newName.trim()}>Create story</button>
		</div>
	</form>
	{#if error}<p role="alert" class="error">{error.message}</p>{/if}
	{#if loadFailed}
		<p role="alert" class="error">Could not load stories. Try again.</p>
		<button onclick={() => listVersion++} disabled={busy}>Retry loading stories</button>
	{/if}
	{#if draft}
		<div class="draft-notice">
			<p>Finish or cancel your character draft before switching stories.</p>
			<button disabled={busy || draft.draftSaving} onclick={resumeDraft}>Resume character draft</button>
		</div>
	{/if}
	{#if loading}
		<p role="status">Loading stories...</p>
	{:else}
		<ul>
			{#each listedStories as story (story.id)}
				<li>
					<span>{story.name}</span>
					{#if story.id === current.id}
						<span class="current" aria-current="true">Current story</span>
					{:else}
						<button disabled={busy || !!draft} onclick={() => openStory(story.id)} aria-label={`Open ${story.name}`}>Open</button>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
{/snippet}

{#if onclose}
	<dialog class="picker" bind:this={picker} aria-label="Stories" {onclose}
		oncancel={(event) => { if (busy) event.preventDefault(); }} onkeydown={(event) => event.stopPropagation()}>
		<header>
			<h2>Stories</h2>
			<button aria-label="Close stories" disabled={busy} onclick={() => picker?.close()}><X size={18} aria-hidden="true" /></button>
		</header>
		{@render selection()}
	</dialog>
{:else}
	<h2>Stories</h2>
	<p>Stories keep data, appearance, profiles, saved presets, and open windows separate.</p>
	{@render selection()}
	<form onsubmit={(event) => { event.preventDefault(); void save(false); }}>
		<label for="story-name">Current story name</label>
		<div class="row"><input id="story-name" value={name} oninput={event => renameDraft = event.currentTarget.value} required maxlength="100" disabled={busy || loading} /><button disabled={busy || loading || !name.trim() || name.trim() === current.name}>Rename</button></div>
	</form>
	<p>Switching saves pending changes in this tab. Other tabs keep their current story. Existing data is in your first story.</p>
{/if}
<dialog bind:this={progress} aria-label="Switching stories" oncancel={(event) => event.preventDefault()} onkeydown={(event) => event.stopPropagation()}><p role="status">Saving changes before switching stories...</p></dialog>

<style>
	h2 { margin: 0 0 16px; font-size: 18px; }
	p { line-height: 1.5; }
	form { margin: 12px 0; }
	label { display: block; margin-bottom: 6px; }
	.row { display: flex; gap: 8px; }
	input { min-width: 0; flex: 1; padding: 8px; border: 1px solid var(--color-border); border-radius: 4px; color: var(--color-text); background: var(--color-surface); }
	button { padding: 8px 14px; border: 1px solid var(--color-border); border-radius: 6px; background: var(--color-surface); color: var(--color-text); cursor: pointer; }
	button:disabled { opacity: 0.6; cursor: default; }
	ul { list-style: none; padding: 0; }
	li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 8px 0; border-bottom: 1px solid var(--color-border); }
	li > span:first-child { font: 400 19px/1.35 var(--font-story); overflow-wrap: anywhere; }
	.current { color: var(--color-text-muted); white-space: nowrap; }
	.draft-notice { display: grid; justify-items: start; gap: 8px; padding: 12px; background: var(--wash); border-radius: 8px; }
	.error { color: var(--color-danger); }
	dialog { margin: auto; border: 1px solid var(--color-border); border-radius: 8px; padding: 16px 24px; background: var(--color-surface); color: var(--color-text); }
	dialog::backdrop { background: rgb(0 0 0 / 45%); }
	.picker {
		width: min(460px, 94vw); max-height: 85dvh; padding: 18px clamp(16px, 4vw, 24px);
		box-shadow: var(--window-shadow); border-radius: var(--window-radius);
	}
	header { display: flex; align-items: center; justify-content: space-between; }
	header h2 { margin: 0; font: 500 22px/1.35 var(--font-tool); }
	header button { display: grid; place-items: center; padding: 8px; border: 0; }
	.picker ul { max-height: 45dvh; overflow-y: auto; padding: 0 5px; }
	.picker button:enabled:is(:hover, :focus-visible) { background: var(--wash); color: var(--ink-accent); }
</style>
