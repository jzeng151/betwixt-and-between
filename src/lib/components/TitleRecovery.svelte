<script lang="ts">
	import type { entityField } from '$lib/util/pending-commit.js';
	const { title, readOnly, note }: {
		title?: ReturnType<typeof entityField>;
		readOnly: boolean;
		note?: string;
	} = $props();
</script>

{#if title?.conflict}
	<p role="alert">{note ? `${note}: title` : 'This title'} {title.conflict.changed ? 'changed again. Review the new saved title.' : 'changed elsewhere.'}
		{readOnly ? 'Choose Edit to compare the titles.' : 'Choose which text to keep.'}</p>
	{#if !readOnly}
		<label>Saved text<input readonly value={title.conflict.saved} /></label>
		<button type="button" onclick={title.conflict.useSaved}>Use saved text</button>
		<button type="button" onclick={title.conflict.keepDraft}>Save my draft</button>
	{/if}
{:else if title?.failed}
	<p role="alert">{note ? `${note}: ${title.unconfirmed ? "Couldn't confirm the title was saved." : 'title was not saved.'}`
		: title.unconfirmed ? "Couldn't confirm the title was saved." : "Couldn't save the title."}
		{#if readOnly}Choose Edit to retry.
		{:else}<button type="button" onclick={() => title?.save(true)}>Retry</button>{/if}
	</p>
{/if}
