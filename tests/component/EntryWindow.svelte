<script lang="ts">
	import Window from '$lib/os/Window.svelte';
	import EntityDetail from '$lib/components/EntityDetail.svelte';
	let { entityId, minimized = false }: { entityId: string; minimized?: boolean } = $props();
</script>

<Window id="detail" title="Entry" x={0} y={0} width={640} height={480} zIndex={1} {minimized} maximized={false}>
	<EntityDetail {entityId} initialMode="edit" />
</Window>
