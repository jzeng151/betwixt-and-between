<script lang="ts">
	import '$lib/features/landing/springtide.css';
	import { ArrowUp, ArrowRight } from 'lucide-svelte';
	import wide from '$lib/assets/springtide/springtide.webp';
	import square from '$lib/assets/springtide/square.webp';
	import tall from '$lib/assets/springtide/portrait.webp';
	import end from '$lib/assets/springtide/dusk.webp';
	import river from '$lib/assets/springtide/dark/river.webp';
	import garden from '$lib/assets/springtide/dark/square.webp';
	import tower from '$lib/assets/springtide/dark/tall.webp';
	import lantern from '$lib/assets/springtide/dark/end.webp';
	import normal from '$lib/assets/springtide/logo.svg';
	import reverse from '$lib/assets/springtide/logo-reverse.svg';
	import symbol from '$lib/assets/springtide/symbol.svg';
	import symbolReverse from '$lib/assets/springtide/symbol-reverse.svg';
	import Petals from '$lib/features/landing/Petals.svelte';
	import Mode from '$lib/features/landing/Mode.svelte';
	import Tour from '$lib/features/landing/Tour.svelte';

	let night = $state(true);
	let tour: { start(): void };
</script>

<svelte:head>
	<title>Betwixt and Between — A planner for fiction writers</title>
	<meta
		name="description"
		content="Plan scenes, play back your timeline and follow your characters across the map in a connected writing workspace."
	/>
	<link rel="icon" type="image/svg+xml" href={night ? symbolReverse : symbol} />
</svelte:head>
{#snippet brand(inverse = false)}
	<a href="#top" class="brand" aria-label="Betwixt &amp; Between"
		><img src={inverse ? reverse : normal} alt="" width="710" height="100" /></a
	>
{/snippet}
<div id="top" class="springtide" class:night>
	<a class="skip" href="#workspace">Skip to the workspace</a>
	<main>
		<section class="opening" aria-labelledby="hero-title">
			<picture>
				<source media="(max-aspect-ratio: 4/5), (max-width:600px)" srcset={night ? tower : tall} />
				<source media="(max-aspect-ratio: 4/3)" srcset={night ? garden : square} />
				<img
					class="valley"
					src={night ? river : wide}
					alt={night
						? 'A red-cloaked courier looks across the moonlit river toward the lights of the citadel.'
						: 'A red-cloaked courier looks across a flowering valley toward the citadel.'}
					width="2048"
					height="1280"
					fetchpriority="high"
				/>
			</picture>
			<div class="sky"></div>
			<Petals {night} />
			<header>{@render brand(night)}</header>
			<div class="lightbox"><Mode bind:night /></div>
			<div class="title">
				<h1 id="hero-title">A planner for fiction writers</h1>
				<p>
					Plan scenes on the <a
						class="timeline-link"
						href="#story-time"
						aria-label="Explore the Timeline">Timeline</a
					>, play them back in order and follow your characters across the map.
				</p>
				<div class="actions">
					<a href="/app" class="primary">Open the workspace <ArrowRight size={18} /></a>
					<button class="text-link" aria-haspopup="dialog" onclick={() => tour.start()}
						>Preview a new story</button
					>
				</div>
			</div>
		</section>
		<Tour bind:night bind:this={tour} />

		<section class="ending" aria-labelledby="ending-title">
			<img
				src={night ? lantern : end}
				width="1344"
				height="768"
				loading="lazy"
				alt="The courier stops in a pool of golden light at an open door."
			/>
			<div>
				<h2 id="ending-title">Your first character</h2>
				<a href="/app" class="primary">Open the workspace</a>
			</div>
		</section>
	</main>
	<footer>
		{@render brand(true)}<a class="up" href="#top">Back to top <ArrowUp size={17} /></a>
	</footer>
</div>

<style>
	.opening {
		min-height: max(685px, 100svh, 51vw);
		background: #ccefe3;
		position: relative;
		overflow: clip;
		text-align: center;
		padding-bottom: max(240px, 36svh, 19vw);
	}
	.valley {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
	}
	header {
		position: relative;
		padding-top: clamp(22px, 3.5vh, 50px);
	}
	.brand {
		font: 510 clamp(21px, 1.84vw, 38px)/1 var(--serif);
		letter-spacing: -0.028em;
		white-space: nowrap;
		gap: 0.4em;
	}
	.brand img {
		display: block;
		width: auto;
		height: 1.46em;
	}
	footer .brand img {
		height: 1.38em;
	}
	.title {
		position: relative;
		margin: clamp(24px, calc(15svh - 70px), 145px) auto 0;
		width: 78%;
	}
	h1 {
		font: 445 clamp(3.5rem, min(7.12vw, 11.45vh), 7rem)/1 var(--serif);
		letter-spacing: -0.028em;
		word-spacing: 0.042em;
		overflow-wrap: anywhere;
		max-width: 7.65em;
		margin-inline: auto;
		text-wrap: balance;
	}
	.title p {
		font-size: clamp(1.0625rem, 1.35vw, 1.6875rem);
		font-weight: 440;
		text-wrap: balance;
		letter-spacing: -0.015em;
		max-width: 49ch;
		margin: clamp(14px, 1.48vw, 25px) auto 0;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		row-gap: 6px;
		justify-content: center;
		align-items: center;
		column-gap: clamp(18px, 2.1vw, 40px);
		margin-top: clamp(16px, 1.6vw, 32px);
	}
	footer {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		background: #113e37;
		color: #fffbef;
		padding: 24px var(--gutter);
	}
	.up {
		font-size: 15px;
		gap: 7px;
	}
	@media (max-width: 1024px) {
		.opening {
			min-height: max(690px, 100svh);
		}
		.title {
			margin-top: clamp(32px, calc(17svh - 75px), 120px);
			width: 90%;
		}
		h1 {
			font-size: clamp(3.5rem, 7.9vw, 5.2rem);
		}
		.title p {
			max-width: 37ch;
		}
	}
	@media (max-aspect-ratio: 4/3) {
		h1 {
			font-size: clamp(3.5rem, min(8.5vw, 10.6vh), 7rem);
		}
	}
	@media (max-aspect-ratio: 4/5) {
		header {
			padding-top: min(9vh, 76px);
		}
		.brand {
			font-size: clamp(20px, 4.6vw, 27px);
		}
		.title {
			width: 96%;
			margin-top: clamp(22px, 6svh, 100px);
		}
		h1 {
			font-size: clamp(2.5rem, min(11.45vw, 9vh), 7rem);
		}
		.title p {
			max-width: min(84vw, 35ch);
			margin-top: 1.12em;
		}
		.actions {
			margin-top: 1.55em;
		}
	}
	@media (max-width: 730px) {
		header {
			padding-top: clamp(25px, 6svh, 72px);
		}
		.title {
			width: 98%;
		}
		.title p {
			max-width: min(82vw, 36ch);
		}
		.actions {
			margin-top: 22px;
		}
		footer .brand {
			font-size: 18px;
		}
		.up {
			font-size: 13px;
		}
	}
	@media (max-width: 550px) {
		.opening {
			min-height: max(620px, 100svh);
		}
		header {
			padding-top: clamp(34px, 8.5vh, 100px);
		}
		.actions {
			font-size: 15px;
		}
	}
	@media (max-width: 730px) and (min-aspect-ratio: 4/5) {
		.title {
			margin-top: 34px;
		}
		header {
			padding-top: 22px;
		}
	}
	@media (max-height: 760px) and (max-width: 550px) {
		.title {
			margin-top: clamp(24px, 5svh, 44px);
		}
		header {
			padding-top: 4.5vh;
		}
		.title p {
			margin-top: 13px;
			max-width: 96vw;
		}
		.actions {
			margin-top: 16px;
		}
	}
	@media (max-width: 365px) {
		.actions {
			font-size: 14px;
			gap: 14px;
		}
		.title p {
			font-size: 15px;
		}
		footer .brand {
			font-size: 16px;
		}
	}
	@media (max-height: 620px) {
		header {
			padding-top: 12px;
		}
		.title {
			margin-top: 32px;
		}
	}
	@media (max-width: 550px) and (max-height: 620px) {
		.opening {
			min-height: max(556px, 100svh);
		}
		.title {
			margin-top: 26px;
		}
		.brand {
			font-size: 18px;
		}
	}

	.springtide {
		--text: #294940;
		--muted: #46655c;
		--panel: #f3f2e6;
		--canvas: #fffdf5;
		--accent: #81362c;
		--halo: #18332526;
	}
	.springtide.night {
		--pine: #fff8e9;
		--paper: #101e20;
		--text: #e0ece7;
		--panel: #17292b;
		--canvas: #203538;
		--rule: #39575a;
		--muted: #b9cfcb;
		--poppy: #ffb197;
		--accent: #ffce81;
		--halo: #0004;
		color-scheme: dark;
	}
	.night .opening {
		background: #0f2844;
	}
	.night footer {
		background: #0c181a;
	}
	.night :global(.primary) {
		background: #ffb197;
		color: #172829;
		text-shadow: none;
	}
	.night :global(.primary:hover) {
		background: #ffc8ac;
	}
	.night .title {
		text-shadow: 0 0.08em 0.42em #092031ab;
	}
	.night .sky {
		position: absolute;
		inset: 0;
		background: radial-gradient(ellipse 32% 33% at 51% 41%, #071e3890, transparent);
	}
	.lightbox {
		position: absolute;
		right: clamp(18px, 2.5vw, 55px);
		top: clamp(22px, 3.5vh, 50px);
		z-index: 2;
	}
	.timeline-link {
		display: inline;
		min-height: 0;
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-underline-offset: 0.17em;
		text-decoration-color: currentColor;
	}
	.timeline-link:hover {
		text-underline-offset: 0.28em;
	}
	.ending {
		position: relative;
		display: grid;
		place-items: start center;
		isolation: isolate;
		min-height: max(440px, 53vw);
		text-align: center;
	}
	.ending .primary {
		max-width: 100%;
		overflow-wrap: anywhere;
	}
	.ending img {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
		object-position: 22% 80%;
		z-index: -1;
	}
	.ending div {
		max-width: 100%;
		padding: clamp(50px, 8.7vw, 180px) 0 0 13%;
	}
	.ending h2 {
		overflow-wrap: anywhere;
		position: relative;
		margin-bottom: 0.45em;
	}
	/* Keep the local wash with the heading as it wraps across the branches. */
	.springtide:not(.night) .ending h2::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: -1;
		background: #fff7dac9;
		box-shadow: 0 0 0.45em 0.3em #fff7dac9;
		filter: blur(0.23em);
	}
	@media (min-width: 826px) {
		.springtide:not(.night) .ending h2::before {
			display: none;
		}
	}
	/* Wrap the soft backing with the link when the type grows over the tree. */
	.actions .text-link {
		position: relative;
		isolation: isolate;
	}
	.actions .text-link::before {
		content: '';
		position: absolute;
		inset: 14% -3%;
		z-index: -1;
		background: var(--veil);
		box-shadow: 0 0 0.9em 0.55em var(--veil);
		filter: blur(0.5em);
	}
	.opening {
		--veil: #eff8ddc4;
	}
	.night .opening {
		--veil: #122f50c9;
	}
	@media (min-width: 961px) and (min-height: 640px) {
		.actions .text-link::before {
			opacity: 0.4;
		}
	}
	@media (forced-colors: active) {
		.title,
		.ending h2 {
			background: Canvas;
			color: CanvasText;
			text-shadow: none;
		}
		.actions :global(.primary),
		.ending :global(.primary) {
			border: 1px solid ButtonText;
		}
	}
	@media (min-aspect-ratio: 4/5) and (max-aspect-ratio: 4/3) and (min-width: 601px) {
		.night .sky {
			background: radial-gradient(ellipse 34% 37% at 53% 40%, #0c2742ca 12%, transparent);
		}
		.title p {
			max-width: min(34ch, 51vw);
		}
	}
	@media (min-width: 601px) and (max-width: 960px) and (min-aspect-ratio: 4/5) {
		.valley {
			width: 107%;
		}
		.actions :global(svg) {
			display: none;
		}
		.actions,
		.actions .primary {
			font-size: 14px;
		}
		.actions .primary {
			padding-inline: 1.3em;
		}
		.title h1 {
			font-size: clamp(3.5rem, 8.25vw, 5rem);
		}
		.title p {
			max-width: min(32ch, 51vw);
		}
		.night .sky {
			background: radial-gradient(ellipse 25% 30% at 66% 43%, #0a264894, transparent);
		}
	}
	@media (max-width: 825px) {
		.title p {
			font-size: 1rem;
		}
		.ending {
			min-height: 450px;
		}
		.ending div {
			padding: 38px 5% 0 25%;
		}
		.ending h2 {
			font-size: clamp(35px, 6vw, 50px);
		}
	}
	@media (max-width: 600px) {
		.lightbox {
			bottom: 18px;
			top: auto;
			left: 18px;
			right: auto;
		}
		.actions {
			gap: 6px 15px;
		}
		.actions .primary {
			padding: 0.88em 1.17em;
		}
		.actions :global(svg) {
			display: none;
		}
		.title p {
			max-width: min(85vw, 34ch);
			font-weight: 480;
		}
		.title h1 {
			font-size: clamp(2.5rem, min(12.55vw, 8svh), 4.125rem);
		}
		.night .sky {
			background: radial-gradient(ellipse 70% 30% at 50% 40%, #0a253d80, transparent);
		}
		.ending {
			min-height: 490px;
		}
		.ending div {
			padding: 66px 4% 0 35%;
		}
		.ending img {
			object-position: 12% center;
		}
		.ending h2 {
			font-size: clamp(32px, 8.5vw, 40px);
			max-width: 7.3em;
			margin-inline: auto;
		}
		.ending::before {
			content: '';
			position: absolute;
			inset: 0;
			z-index: -1;
			background: radial-gradient(ellipse 46% 27% at 65% 21%, #fff7daef 32%, transparent);
		}
		.night .ending::before {
			background: radial-gradient(ellipse 42% 24% at 63% 21%, #071829e6 20%, transparent);
		}
	}
	@media (max-width: 400px) {
		.actions,
		.actions .primary {
			font-size: 14px;
		}
	}
	@media (max-width: 345px) {
		.actions,
		.actions .primary {
			font-size: 13px;
		}
		.actions {
			gap: 6px 11px;
		}
		.title p {
			font-size: 0.9375rem;
			max-width: 94vw;
		}
	}
	@media (max-height: 680px) and (max-width: 550px) {
		.title p {
			margin-top: 10px;
		}
		.actions {
			margin-top: 14px;
		}
	}
	@media (max-width: 550px) and (min-aspect-ratio: 4/5) {
		.title h1 {
			font-size: 3.5rem;
		}
	}
</style>
