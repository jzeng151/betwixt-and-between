<script lang="ts">
	import { Moon, Sun } from 'lucide-svelte';
	let { night = $bindable(), compact = false }: { night: boolean; compact?: boolean } = $props();
	const action = $derived(night ? 'Switch to light mode' : 'Switch to dark mode');
</script>

<button
	type="button"
	class="theme-toggle"
	class:compact
	aria-label={action}
	title={action}
	onclick={() => (night = !night)}
>
	{#if night}
		<Sun size={compact ? 19 : 22} aria-hidden="true" />
	{:else}
		<Moon size={compact ? 19 : 22} aria-hidden="true" />
	{/if}
</button>

<style>
	.theme-toggle {
		width: 48px;
		height: 48px;
		flex: none;
		border-radius: 50%;
		vertical-align: middle;
		color: var(--pine);
		background: var(--paper);
		border: 1px solid color-mix(in srgb, var(--pine) 28%, transparent);
		box-shadow: 0 2px 12px #08212014;
	}
	.theme-toggle.compact {
		width: 44px;
		height: 44px;
		border-color: var(--rule);
		box-shadow: none;
	}
	:global(.night) .theme-toggle {
		color: var(--accent);
	}
	@media (hover: hover) {
		.theme-toggle:hover {
			background: var(--canvas);
			border-color: currentColor;
		}
	}
</style>