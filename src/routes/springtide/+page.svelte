<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowUp } from 'lucide-svelte';
	import wide from '$lib/assets/springtide/springtide.webp';
	import square from '$lib/assets/springtide/square.webp';
	import tall from '$lib/assets/springtide/portrait.webp';
	import dusk from '$lib/assets/springtide/dusk.webp';
	import Petals from './Petals.svelte';
	import WorkspaceTour from './WorkspaceTour.svelte';
	import { screens, type Screen } from './screens.js';
	import Cast from './Cast.svelte';
	import Timeline from './Timeline.svelte';
	import Atlas from './Atlas.svelte';
	import Board from './Board.svelte';
	import type { Scene } from './story.js';
	import './springtide.css';

	let tour: WorkspaceTour;
	let book: HTMLElement;
	let active = $state(false);
	let allies = $state(true);
	let early = $state(false);
	let order: Scene[] = $derived(early ? ['letter', 'alarm', 'crossing', 'gate'] : ['letter', 'crossing', 'alarm', 'gate']);
	let step = $state(0);
	let scene = $derived(order[step]);
	let playing = $state(false);
	let seconds = $state(4);

	function jump(index: number) {
		playing = false;
		step = index;
	}
	function reorder() {
		early = !early;
		jump(order.indexOf('alarm'));
	}
	function toggle() {
		if (step === order.length - 1) step = 0;
		playing = !playing;
	}
	$effect(() => {
		if (!playing) return;
		const next = step + 1;
		const timer = setTimeout(() => {
			step = next;
			if (step === order.length - 1) playing = false;
		}, seconds * 1000);
		return () => clearTimeout(timer);
	});

	onMount(() => {
		active = true;
		if (!('IntersectionObserver' in window)) return;
		const observer = new IntersectionObserver(entries => {
			for (const { target, isIntersecting } of entries) {
				if (!isIntersecting) continue;
				target.classList.add('arrived');
				observer.unobserve(target);
			}
		}, { threshold: .08 });
		book.querySelectorAll('.arrive').forEach(part => observer.observe(part));
		return () => observer.disconnect();
	});
</script>

<svelte:head>
	<title>Betwixt &amp; Between — A worldbuilding workspace for writers</title>
	<meta name="description" content="Connect your cast, arrange scenes and draw maps for your story. Follow a courier across a spring valley in this illustrated, interactive example." />
</svelte:head>

{#snippet brand()}
	<a href="#top" class="brand">
		<svg aria-hidden="true" viewBox="0 0 48 42" fill="currentColor">
			<path d="M23 36Q15 28 3 29V12q14 1 20 15v9m2 0q8-8 20-7V12Q31 13 25 27Z"/>
			<path d="M23 22Q9 17 11 4q11 3 12 18M25 18Q29 6 40 5q-3 11-15 13"/>
			<path d="M6 34Q15 33 24 39Q33 33 42 34" stroke-width="2" stroke-linecap="round" fill="none" stroke="currentColor"/>
		</svg>
		<span>Betwixt <i>&amp;</i> Between</span>
	</a>
{/snippet}

{#snippet screenLink(screen: Screen)}
	{#if active}
		<button class="text-link screen-link" aria-haspopup="dialog" onclick={() => tour.show(screen)}>View {screens[screen].title} screenshot</button>
	{:else}
		<a class="text-link screen-link" href={screens[screen].light}>View {screens[screen].title} screenshot</a>
	{/if}
{/snippet}

<div id="top" class="springtide" data-ready={active || undefined}>
	<a class="skip" href="#workspace">Skip to the workspace</a>
	<main bind:this={book}>
		<section class="opening" aria-labelledby="hero-title">
			<picture>
				<source media="(max-aspect-ratio: 4/5)" srcset={tall} />
				<source media="(max-aspect-ratio: 4/3)" srcset={square} />
				<img class="valley" src={wide} alt="A red-cloaked courier in a flowering valley, above a stone bridge linking a town of windmills to a citadel." width="2048" height="1280" fetchpriority="high" />
			</picture>
			<Petals />
			<header>{@render brand()}</header>
			<div class="title">
				<h1 id="hero-title">Give your story<br /><em>a world.</em></h1>
				<p>Bring your characters, timelines, and maps together in one writing workspace.</p>
				<div class="actions">
					<a href="/app" class="primary">Start your story</a>
					<a href="#workspace" class="text-link">See the workspace</a>
				</div>
			</div>
		</section>
		<WorkspaceTour bind:this={tour} {active} />
		<Cast {active} bind:allies>
			{#snippet preview()}{@render screenLink('wiki')} {@render screenLink('graph')}{/snippet}
		</Cast>
		<Timeline {active} {allies} {early} {order} {scene} {step} {jump} {playing} {toggle} {reorder} bind:seconds>
			{#snippet preview()}{@render screenLink('timeline')}{/snippet}
		</Timeline>
		<Atlas {active} {scene} {step} {early} {jump}>
			{#snippet preview()}{@render screenLink('atlas')}{/snippet}
		</Atlas>
		<Board {active} {scene}>
			{#snippet preview()}{@render screenLink('board')}{/snippet}
		</Board>
		<section class="ending" aria-labelledby="ending-title">
			<img src={dusk} width="1344" height="768" loading="lazy" alt="The courier looks back across the valley in the last light of day." />
			<div class="arrive">
				<h2 id="ending-title">What happens <em>next?</em></h2>
				<a href="/app" class="primary">Start your story</a>
			</div>
		</section>
	</main>
	<footer>{@render brand()}<a class="up" href="#top">Back to top <ArrowUp size={17} /></a></footer>
</div>

<style>
	.screen-link { font-size:.88em; margin-right:1em; text-align:left; }
	.opening { min-height:max(645px,100svh,51vw); background:#ccefe3; position:relative; overflow:clip; text-align:center; }
	.valley { position:absolute; inset:0; width:100%; height:100%; }
	header { position:relative; padding-top:clamp(22px,3.5vh,50px); }
	.brand { font:510 clamp(21px,1.84vw,38px)/1 var(--serif); letter-spacing:-.028em; white-space:nowrap; gap:.4em; }
	.brand svg { width:1.36em; height:1.3em; } .brand i { font-weight:420; }
	.title { position:absolute; left:50%; top:36%; transform:translate(-50%,-50%); width:78%; }
	h1 { font:445 clamp(62px,min(7.12vw,11.45vh),146px)/1 var(--serif); letter-spacing:-.028em; word-spacing:.042em; }
	h1 em { font-weight:395; letter-spacing:-.022em; }
	.title p { font-size:clamp(17px,1.35vw,27px); font-weight:440; text-wrap:balance; letter-spacing:-.015em; max-width:42ch; margin:clamp(14px,1.48vw,25px) auto 0; }
	.actions { display:flex; justify-content:center; align-items:center; gap:clamp(18px,2.1vw,40px); margin-top:clamp(16px,1.6vw,32px); }
	.ending { min-height:clamp(420px,51vw,1020px); display:grid; place-items:center; position:relative; isolation:isolate; text-align:center; overflow:clip; background:#fbeacf; }
	.ending img { z-index:-1; position:absolute; width:100%; height:100%; object-fit:cover; object-position:50% 52%; }
	.ending .arrive { margin:-7% 0 0 8%; }
	.ending h2 { font-size:clamp(46px,5vw,102px); margin:0 auto .45em; }
	footer { display:flex; justify-content:space-between; align-items:center; background:var(--pine); color:var(--paper); padding:24px var(--gutter); }
	.up { font-size:15px; gap:7px; }
	@media(max-width:1024px) {
		.opening { min-height:max(630px,100svh); } .title { top:37%; width:90%; }
		h1 { font-size:clamp(55px,7.9vw,83px); } .title p { max-width:37ch; }
	}
	@media(max-aspect-ratio:4/3) { .title { top:36%; } h1 { font-size:min(8.75vw,10.6vh); } }
	@media(max-aspect-ratio:4/5) {
		header { padding-top:min(9vh,76px); } .brand { font-size:clamp(20px,4.6vw,27px); }
		.title { width:96%; top:34.5%; } h1 { font-size:min(12.1vw,9vh); } .title p { max-width:min(84vw,35ch); margin-top:1.12em; } .actions { margin-top:1.55em; }
	}
	@media(max-width:730px) {
		header { padding-top:clamp(25px,6svh,72px); } .title { width:98%; } .title p { max-width:min(82vw,36ch); } .actions { margin-top:22px; }
		.ending .arrive { margin:-12% 0 0; } .ending h2 { width:8em; font-size:clamp(34px,7vw,48px); }
		.ending img { width:100%; height:auto; bottom:0; mask-image:linear-gradient(to bottom,transparent 0%,black 37%); }
		.ending { background:linear-gradient(var(--paper),#ffecd2 50%); min-height:max(360px,75vw); }
		footer .brand { font-size:18px; } .up { font-size:13px; }
	}
	@media(max-width:550px) {
		.opening { min-height:max(620px,100svh); } header { padding-top:clamp(34px,8.5vh,100px); }
		h1 { font-size:min(12.7vw,7.8vh); } .title { top:34.5%; } .actions { font-size:15px; }
	}
	@media(max-width:730px) and (min-aspect-ratio:4/5) { .title { top:35%; } h1 { font-size:9.5vw; } header { padding-top:22px; } }
	@media(max-height:760px) and (max-width:550px) {
		.title { top:33%; } header { padding-top:4.5vh; } .title p { margin-top:13px; max-width:96vw; } .actions { margin-top:16px; }
	}
	@media(max-width:365px) { .actions { font-size:14px; gap:14px; } .title p { font-size:15px; } footer .brand { font-size:16px; } }
	@media(max-height:620px) { header { padding-top:12px; } .title { top:35%; } }
	@media(max-width:550px) and (max-height:620px) {
		.opening { min-height:max(556px,100svh); } .title { top:32.5%; } .brand { font-size:18px; } h1 { font-size:min(12.2vw,7.4vh); }
	}
</style>
