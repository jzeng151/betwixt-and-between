<script module lang="ts">
	import { createContext } from 'svelte';

	export const [getCurrentStory, setCurrentStory] = createContext<{ readonly id: string; name: string }>();

	// Settings and the workspace picker can be open together. Refresh both
	// lists after a write, without sharing either form's unsaved inputs.
	let listVersion = $state(0);
	let lastCreatedId = $state<string>();
	// Both lists publish the current title. A failed or cancelled picker read
	// must not suppress an earlier successful read.
	let nameSequence = 0;
	let appliedNameSequence = 0;
	let fencedThrough = 0;
	let previousRead: { title: string; through: number } | undefined;
	let disputedThrough = 0;
	let checking = false;
	let activeReads = 0;
	let failedRefresh = $state.raw<{ sequence: number; savedAttempt?: RenameAttempt }>();
	let lostReceiptAt = -1;
	function beginNameOperation() {
		return { sequence: ++nameSequence, published: appliedNameSequence, concurrent: activeReads > 0 };
	}
	type NameOperation = ReturnType<typeof beginNameOperation>;
	type RenameAttempt = {
		id: string; name: string; start: NameOperation; checkOnFailure: boolean;
		state: 'pending' | 'matched' | 'lost' | 'saved' | 'rejected';
	};
	let renameAttempt = $state.raw<RenameAttempt>();
	let renameQueue = Promise.resolve();

	// One story per document. A matching GET may reflect an earlier attempt
	// with the same name, so only the PATCH settling can release the queue.
	function queueRename(id: string, name: string, send: () => Promise<Response>) {
		const task = renameQueue.then(async () => {
			// A successor replaces the previous failure, but not our need to
			// learn its outcome if no read started after the lost receipt.
			const checkOnFailure = renameAttempt?.id === id && appliedNameSequence <= lostReceiptAt;
			const attempt: RenameAttempt = { id, name, start: beginNameOperation(), state: 'pending', checkOnFailure };
			renameAttempt = attempt;
			// A match can resolve a lost receipt, never a known HTTP rejection.
			const response = await send().catch(cause => {
				if (attempt.state === 'matched') return;
				attempt.state = 'lost';
				// Reads already in flight at dispatch can't confirm this attempt.
				// A conflict check during the PATCH may also predate its commit.
				attempt.checkOnFailure ||= attempt.start.concurrent || fencedThrough >= attempt.start.sequence;
				lostReceiptAt = nameSequence;
				throw cause;
			});
			if (response && !response.ok) {
				const body = await response.json().catch(() => null);
				attempt.state = 'rejected';
				throw new Error(typeof body?.message === 'string' && body.message.trim() ? body.message : 'Could not save the story name.');
			}
			attempt.state = 'saved';
			return attempt;
		});
		renameQueue = task.then(() => {}, () => {});
		return task;
	}
</script>

<script lang="ts">
	import { getAbortSignal, onMount } from 'svelte';
	import { X } from 'lucide-svelte';
	import { drainPendingCommit, requireSavedEntryDrafts } from '$lib/util/pending-commit.js';
	import { failedWrites, flushPendingWrites, trackWrite, trackCreation, writeRetryKey } from '$lib/stores/pending-writes.js';
	import { notesStore } from '$lib/stores/notes.js';
	import { flushBoards } from '$lib/features/whiteboard/store.js';
	import { flushPendingPreferences } from '$lib/os/preferences-sync.js';
	import { windowStore } from '$lib/os/windows-store.js';

	type SwitchBlocker = 'notes' | 'writes' | 'other';

	let { onclose }: { onclose?: () => void } = $props();
	const newNameId = $props.id();
	let picker = $state<HTMLDialogElement>();
	let stories = $state<Array<{ id: string; name: string }>>([]);
	const current = getCurrentStory();
	const renameKey = $derived(`settings:story:rename:${current.id}`);
	const renameFailure = $derived($failedWrites.find(failure => failure.retryKey === renameKey));
	const failedName = $derived(renameFailure && renameAttempt?.id === current.id ? renameAttempt.name : undefined);
	let renameDraft = $state<string>();
	const name = $derived(renameDraft ?? failedName ?? current.name);
	const canRename = $derived(!!name.trim() && (name.trim() !== current.name || name.trim() === failedName));
	let newName = $state('');
	let failedInputId = $state<string>();
	let createError = $state<{ message: string; creationId?: string }>();
	let switchWarning = $state<{ message: string; source: SwitchBlocker }>();
	const noteSaveState = notesStore.saveState;
	let retryVersion = $state(0);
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
		if (switchWarning?.source === 'writes' && !$failedWrites.length) switchWarning = undefined;
		if (switchWarning?.source === 'notes' && $noteSaveState === 'saved') switchWarning = undefined;
	});

	// A retry in the other form reuses the creation ID, not just the title.
	$effect(() => {
		if (!lastCreatedId) return;
		if (createError?.creationId === lastCreatedId) createError = undefined;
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

	async function fetchStories(signal?: AbortSignal): Promise<typeof stories> {
		activeReads++;
		try {
			const response = await fetch('/api/stories', { signal });
			if (!response.ok) throw new Error('Could not load stories.');
			return await response.json();
		} finally { activeReads--; }
	}

	// Neither a PATCH outcome nor a matching GET orders competing snapshots.
	// Fence reads on rejection too, but never publish the rejected draft.
	function settleRename(attempt: RenameAttempt, start = attempt.start) {
		const saved = attempt.state === 'saved';
		const overlap = start.concurrent || nameSequence > start.sequence;
		// A rejection changes nothing on the server. Reuse a conflict check
		// begun during this request; a save can still postdate that snapshot.
		if (attempt.state === 'rejected' && fencedThrough >= start.sequence) return;
		if (!saved && !overlap && !attempt.checkOnFailure) return;
		if (saved) {
			if (appliedNameSequence <= start.published) current.name = attempt.name;
			appliedNameSequence = ++nameSequence;
		}
		failedRefresh = undefined;
		if (overlap || !saved) return reconcileName(attempt.id, saved ? attempt : undefined);
	}

	function publishRead(read: NameOperation, title: string) {
		const { sequence } = read;
		// Record even fenced results. If consecutive responses disagree, every
		// GET already started when the first arrived can have a stale snapshot.
		// A GET started after both responses is outside that dispute.
		if (previousRead && previousRead.title !== title) disputedThrough = previousRead.through;
		previousRead = { title, through: nameSequence };

		// Evidence of a lost write survives a newer title, independently of
		// whether this read is still allowed to publish its own title.
		const attempt = renameAttempt?.id === current.id ? renameAttempt : undefined;
		let confirmed: RenameAttempt | undefined;
		if (attempt && sequence > attempt.start.sequence && title === attempt.name) {
			if (attempt.state === 'lost') {
				// The form that started the check may no longer be subscribed.
				failedWrites.update(errors => errors.filter(failure => failure.retryKey !== renameKey));
				attempt.state = 'saved';
				confirmed = attempt;
			}
			if (attempt.state === 'pending') attempt.state = 'matched';
		}

		// A fenced read can challenge a newer publication, never replace it.
		// Coalesce conflicts until the pending check observes them too. Its
		// successor starts after all those responses and cannot repeat them.
		const fenced = sequence <= fencedThrough;
		const conflict = fenced
			? appliedNameSequence > fencedThrough && title !== current.name
			: sequence <= disputedThrough;
		if (conflict && !checking) void reconcileName(current.id, attempt?.state === 'saved' ? attempt : undefined);
		if (fenced || conflict || sequence <= appliedNameSequence) return;
		if (confirmed && !checking) {
			void settleRename(confirmed, read);
			return;
		}
		appliedNameSequence = sequence;
		current.name = title;
		if (failedRefresh && sequence > failedRefresh.sequence) failedRefresh = undefined;
	}

	// An overlapping read could precede the commit or show another tab's
	// later rename. Keep the last read until we know, even across remounts.
	async function reconcileName(id: string, savedAttempt?: RenameAttempt) {
		// A new PATCH settlement can supersede an in-flight check.
		fencedThrough = nameSequence;
		checking = true;
		const read = beginNameOperation();
		const refreshed = await fetchStories().then(list => list.find(story => story.id === id)).catch(() => undefined);
		if (current.id !== id) return;
		if (read.sequence > fencedThrough) checking = false;
		if (refreshed) publishRead(read, refreshed.name);
		else if (read.sequence > fencedThrough && (read.sequence > appliedNameSequence || appliedNameSequence <= disputedThrough)) {
			failedRefresh = { sequence: read.sequence, savedAttempt };
		}
	}

	async function load(signal: AbortSignal) {
		const read = beginNameOperation();
		loading = true;
		loadFailed = false;
		try {
			const list = await fetchStories(signal);
			if (signal.aborted) return;
			stories = list;
			const refreshed = list.find(story => story.id === current.id);
			if (refreshed) publishRead(read, refreshed.name);
		} catch {
			if (!signal.aborted) loadFailed = true;
		} finally {
			if (!signal.aborted) loading = false;
		}
	}
	onMount(() => picker?.showModal());
	$effect(() => {
		// Successful writes refresh both forms. A manual retry is local so it
		// cannot abort a successful read still in flight in the other form.
		listVersion;
		retryVersion;
		void load(getAbortSignal());
	});

	async function save(create: boolean) {
		if (busy || loading) return;
		busy = true;
		if (create) createError = undefined;
		const submittedName = (create ? newName : name).trim();
		const storyId = current.id;
		const key = create ? writeRetryKey('settings:story:create', { name: submittedName }) : renameKey;
		try {
			const request = (id?: string) => fetch(create ? '/api/stories' : `/api/stories/${storyId}`, {
				method: create ? 'POST' : 'PATCH', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: submittedName, ...(create ? { id } : {}) })
			});
			if (create) {
				lastCreatedId = await trackCreation(key, async id => {
					const response = await request(id);
					if (!response.ok) throw new Error((await response.json()).message ?? 'Could not save the story name.');
					return id;
				});
				newName = '';
			} else {
				// Track the whole wait, not just the request once dispatched.
				const attempt = await trackWrite(queueRename(storyId, submittedName, request), key);
				if (renameAttempt !== attempt || current.id !== attempt.id) return;
				const refresh = settleRename(attempt);
				if (refresh) {
					await refresh;
					return;
				}
			}
			listVersion++;
		} catch (cause) {
			if (create) {
				failedInputId = $failedWrites.find(failure => failure.retryKey === key)?.creationId;
				createError = { creationId: failedInputId, message: cause instanceof Error ? cause.message : 'Could not save the story name.' };
			} else if (renameAttempt?.id === storyId && (renameAttempt.state === 'rejected' || renameAttempt.checkOnFailure)) {
				void settleRename(renameAttempt);
			}
		} finally {
			if (!create) renameDraft = undefined;
			busy = false;
		}
	}

	async function openStory(id: string) {
		if (busy || draft || id === current.id) return;
		busy = true;
		switchWarning = undefined;
		progress.showModal();
		let source: SwitchBlocker = 'other';
		try {
			await drainPendingCommit(true, { includeDrafts: false });
			const results = await Promise.allSettled([notesStore.flushDrafts(), flushPendingPreferences(), flushBoards()]);
			for (const result of results) {
				if (result.status === 'rejected') throw result.reason;
				if (result.value === false) {
					source = 'notes';
					throw new Error('Save or retry your notes before switching stories.');
				}
			}
			source = 'writes';
			await flushPendingWrites().finally(requireSavedEntryDrafts);
			source = 'other';
			// A fresh document clears all per-story stores and undo history. Other
			// tabs keep their URL and cannot redirect this tab's pending writes.
			// Stay doesn't throw from replace. Release the dialogs after the native prompt.
			window.addEventListener('beforeunload', event => {
				if (event.defaultPrevented) setTimeout(() => { progress.close(); picker?.close(); busy = false; });
			}, { once: true });
			window.location.replace(`/app?story=${encodeURIComponent(id)}`);
		} catch (cause) {
			switchWarning = {
				source,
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
	{#if createError}<p role="alert" class="error">{createError.message}</p>{/if}
	{#if loadFailed || failedRefresh}
		<p role="alert" class="error">{failedRefresh?.savedAttempt && failedRefresh.savedAttempt === renameAttempt
			? 'Your rename was saved, but we couldn’t refresh the story list.' : 'Could not load stories. Try again.'}</p>
		<button onclick={() => retryVersion++} disabled={busy || loading}>Retry loading stories</button>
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
	{#if switchWarning}<p role="alert" class="error">{switchWarning.message}</p>{/if}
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
		<div class="row"><input id="story-name" value={name} oninput={event => renameDraft = event.currentTarget.value} required maxlength="100" disabled={busy || loading} /><button disabled={busy || loading || !canRename}>Rename</button></div>
		{#if renameFailure}<p role="alert" class="error">{renameFailure.message}</p>{/if}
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
	.draft-notice { display: grid; justify-items: start; gap: 8px; padding: 12px; background: var(--color-surface-2); border-radius: 8px; }
	.error { color: var(--color-danger); }
	dialog { margin: auto; border: 1px solid var(--color-border); border-radius: 8px; padding: 16px 24px; background: var(--color-surface); color: var(--color-text); }
	dialog::backdrop { background: rgb(0 0 0 / 45%); }
	.picker {
		width: min(460px, 94vw); max-height: 85dvh; padding: 18px clamp(16px, 4vw, 24px);
		box-shadow: var(--window-shadow); border-radius: var(--window-radius);
	}
	header { display: flex; align-items: center; justify-content: space-between; }
	header h2 { margin: 0; font: 600 22px/1.35 var(--font-ui); }
	header button { display: grid; place-items: center; padding: 8px; border: 0; }
	.picker ul { max-height: 45dvh; overflow-y: auto; padding: 0 5px; }
	.picker button:enabled:is(:hover, :focus-visible) { background: var(--color-surface-2); color: var(--color-text); }
</style>
