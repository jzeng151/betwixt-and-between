<script lang="ts">
	import Stories, { setCurrentStory } from '$lib/components/apps/Stories.svelte';
	let { id }: { id: string } = $props();
	setCurrentStory({ get id() { return id; }, name: 'My story' });
</script>

<Stories />
