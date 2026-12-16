<script lang="ts">
	import { Play, Pause, RotateCcw, ChevronLeft, ChevronRight } from 'lucide-svelte';
	import { onMount } from 'svelte';

	let {
		index = $bindable(),
		labels,
		blocked
	}: {
		index: number;
		labels: string[];
		blocked: boolean;
	} = $props();
	let controls: HTMLDivElement;
	let play: HTMLButtonElement;
	let playing = $state(false);
	const last = $derived(labels.length - 1);
	const action = $derived(playing ? 'Pause' : index === last ? 'Replay' : 'Play preview');
	const previous = $derived(index === last ? 'Start of scene' : 'Previous scene');
	const nextLabel = $derived(index >= last - 1 ? 'End of scene' : 'Next scene');

	function frameExample() {
		// Keep the transport and the three views together, even when Play is near the fold.
		const figure = controls.closest('figure')!;
		const top = controls.getBoundingClientRect().top;
		const bottom = figure.querySelector('.change')!.getBoundingClientRect().bottom;
		if (top < 0 || bottom > innerHeight) {
			const inset = Math.max(8, (innerHeight - (bottom - top)) / 2);
			window.scrollBy({ top: top - inset });
		}
	}
	function toggle() {
		if (!playing) frameExample();
		if (!playing && index === last) index = 0;
		playing = !playing;
	}
	function step(amount: number) {
		frameExample();
		playing = false;
		index = Math.max(0, Math.min(index + amount, last));
		if (index === 0 || index === last) play.focus({ preventScroll: true });
	}
	// Three scenes at the pace shown in Story Player, then hold on the end of Act 2.
	$effect(() => {
		if (!playing) return;
		if (blocked || index === last) {
			if (index === last && document.activeElement === controls.lastElementChild)
				play.focus({ preventScroll: true });
			playing = false;
			return;
		}
		const next = index + 1;
		const timer = window.setTimeout(() => {
			index = next;
		}, 4000);
		return () => clearTimeout(timer);
	});
	onMount(() => {
		const stopWhenHidden = () => {
			if (document.hidden) playing = false;
		};
		document.addEventListener('visibilitychange', stopWhenHidden);
		const observer = new IntersectionObserver((entries) => {
			if (!entries[entries.length - 1].isIntersecting) playing = false;
		});
		observer.observe(controls.closest('figure')!);
		return () => {
			document.removeEventListener('visibilitychange', stopWhenHidden);
			observer.disconnect();
		};
	});
</script>

<div class="transport" role="group" aria-label="Timeline preview" bind:this={controls}>
	<button class="play" bind:this={play} onclick={toggle}>
		{#if playing}<Pause size={15} />{:else if index === last}<RotateCcw size={16} />{:else}<Play
				size={15}
				fill="currentColor"
			/>{/if}
		{action}
	</button>
	<button aria-label={previous} title={previous} disabled={index === 0} onclick={() => step(-1)}
		><ChevronLeft size={20} /></button
	>
	{#key index}<span class:playing>{labels[index]}</span>{/key}
	<button aria-label={nextLabel} title={nextLabel} disabled={index === last} onclick={() => step(1)}
		><ChevronRight size={20} /></button
	>
</div>

<style>
	.transport {
		display: flex;
		align-items: center;
		justify-content: center;
		max-width: 100%;
		color: var(--pine);
		font-size: clamp(14px, 1.04vw, 19px);
		font-weight: 610;
		white-space: nowrap;
	}
	.transport button {
		min-width: 44px;
		min-height: 44px;
		border-radius: 32px;
	}
	.transport button:not(:disabled):hover {
		background: var(--canvas);
		color: var(--poppy);
	}
	.transport button:disabled {
		opacity: 0.36;
	}
	.transport .play {
		background: var(--pine);
		color: var(--paper);
		min-width: 9.3em;
		margin-right: 0.6em;
		gap: 7px;
	}
	.transport .play:not(:disabled):hover {
		color: var(--paper);
		background: var(--accent);
	}
	span {
		font-variant-numeric: tabular-nums;
		position: relative;
	}
	@media (prefers-reduced-motion: no-preference) {
		.playing::after {
			content: '';
			position: absolute;
			inset: auto 0 -5px;
			height: 2px;
			background: var(--poppy);
			transform-origin: left;
			animation: elapsed 4s linear both;
		}
		@keyframes elapsed {
			from {
				transform: scaleX(0);
			}
			to {
				transform: scaleX(1);
			}
		}
	}
	@media (max-width: 480px) {
		.transport {
			font-size: 13px;
		}
		.transport .play {
			margin-right: 0;
			min-width: 8.8em;
			gap: 5px;
		}
	}
	@media (max-width: 345px) {
		.transport .play {
			min-width: 8.25em;
		}
		.transport {
			letter-spacing: -0.02em;
		}
	}
	@media (max-width: 480px) {
		.transport .play {
			padding-inline: 5px;
		}
		.transport span {
			white-space: normal;
			text-align: center;
			text-wrap: balance;
		}
	}
	@media (forced-colors: active) {
		.transport .play {
			border: 1px solid ButtonText;
		}
	}
</style>