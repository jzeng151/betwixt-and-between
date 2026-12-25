<script lang="ts">
	import { ArrowDown, ArrowUp } from 'lucide-svelte';
	import mark from '$lib/assets/prologue/book.svg';
	import city from '$lib/assets/prologue/citadel.webp';
	import wideCity from '$lib/assets/prologue/citadel-wide.webp';
	import phoneCity from '$lib/assets/prologue/citadel-phone.webp';
	import birds from '$lib/assets/prologue/swifts.webp';
	import night from '$lib/assets/prologue/nightfall.webp';
	import Crossing from './Crossing.svelte';
</script>

<svelte:head>
	<title>Betwixt &amp; Between — Worldbuilding for writers</title>
	<meta name="description" content="Build a cast, arrange scenes on a timeline and map your story world. Try a short interactive example in Betwixt & Between." />
	<link rel="icon" href={mark} type="image/svg+xml" />
</svelte:head>

<div class="book" id="top">
	<a class="skip" href="#intro">Skip to content</a>
	<header>
		<a class="brand" href="#top">
			<img src={mark} width="44" height="37" alt="" />
			<span>Betwixt <i>&amp;</i> Between</span>
		</a>
		<nav aria-label="Explore the workspace">
			<a href="#characters">Characters</a>
			<a href="#timeline">Timeline</a>
			<a href="#map">World map</a>
		</nav>
		<a class="sign-in" href="/app">Sign in</a>
	</header>

	<main id="intro" tabindex="-1">
		<section class="hero" aria-labelledby="headline">
			<div class="landscape">
				<picture>
					<source media="(max-width: 760px)" srcset={phoneCity} width="1030" height="960" />
					<img src={wideCity} srcset="{wideCity} 1442w, {city} 2338w" sizes="100vw"
						width="1442" height="824" fetchpriority="high" alt="A courier in a red cloak crosses a stone bridge to a city above the clouds." />
				</picture>
				<img class="flock" src={birds} alt="" width="250" height="233" />
			</div>
			<div class="opening">
				<h1 id="headline"><span>Give your story</span> <em>a world.</em></h1>
				<p>A workspace for writers to connect characters, plot scenes on a timeline, and map the places they imagine.</p>
				<div class="actions">
					<a class="primary" href="/app">Start your story</a>
					<a class="example" href="#characters">Try an example <ArrowDown size={18} aria-hidden="true" /></a>
				</div>
			</div>
		</section>

		<Crossing />

		<section class="nightfall" aria-labelledby="ending">
			<img src={night} width="1344" height="768" alt="" loading="lazy" />
			<div>
				<h2 id="ending">What happens <em>next?</em></h2>
				<a class="primary" href="/app">Start your story</a>
			</div>
		</section>
	</main>
	<footer>
		<span>Betwixt <i>&amp;</i> Between</span>
		<a href="#top">Back to top <ArrowUp size={17} aria-hidden="true" /></a>
	</footer>
</div>

<style>
	@font-face {
		font-family: Prose;
		src: url('$lib/assets/prologue/newsreader-normal.woff2') format('woff2');
		font-weight: 200 800;
		font-display: swap;
	}
	@font-face {
		font-family: Prose;
		src: url('$lib/assets/prologue/newsreader-italic.woff2') format('woff2');
		font-style: italic;
		font-weight: 200 800;
		font-display: swap;
	}
	@font-face {
		font-family: Marginalia;
		src: url('$lib/assets/prologue/dm-sans-normal.woff2') format('woff2');
		font-weight: 100 1000;
		font-display: swap;
	}

	.book {
		--paper: #fbf7ed;
		--ink: #161c26;
		--red: #bc371e;
		--rule: #c8c4b8;
		--serif: Prose, 'Times New Roman', serif;
		--gutter: 6.5vw;
		--color-focus: #ae2e13;
		color: var(--ink);
		background: var(--paper);
		font: 500 clamp(15px, 1.12vw, 18px)/1.5 Marginalia, Arial, sans-serif;
	}
	a {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: .55em;
		min-height: 44px;
		color: inherit;
		text-decoration: none;
	}
	.skip {
		position: absolute;
		top: 8px;
		left: 8px;
		z-index: 2;
		padding: 8px 16px;
		background: var(--ink);
		color: var(--paper);
		transform: translateY(-140%);
	}
	.skip:focus { transform: none; }
	header, footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: clamp(18px, 1.8vw, 34px) var(--gutter);
	}
	.brand, footer span {
		font: 560 clamp(23px, 2vw, 38px)/1 var(--serif);
		letter-spacing: -.048em;
	}
	.brand { gap: .4em; }
	.brand img { width: 1.52em; height: auto; transform: translateY(-.12em); }
	i { font-weight: 400; }
	nav { display: flex; margin-left: auto; gap: 3vw; }
	.sign-in {
		margin-left: 3.5vw;
		padding: 8px 1.65em;
		border-radius: 50px;
		border: 1px solid;
	}
	nav a:hover, .example:hover { color: var(--red); }
	.sign-in:hover { color: var(--paper); background: var(--ink); }

	.hero {
		position: relative;
		isolation: isolate;
		background: var(--paper);
		display: grid;
		align-items: center;
		min-height: max(540px, 57.14vw);
		padding: 2vw var(--gutter) 11vw;
		overflow: clip;
	}
	.landscape {
		position: absolute;
		inset: auto 0 0;
		z-index: -1;
		mix-blend-mode: multiply;
	}
	.landscape img, .nightfall img { display: block; width: 100%; height: auto; }
	.landscape .flock {
		position: absolute;
		width: 9.3%;
		top: 19%;
		left: 55.4%;
		mix-blend-mode: multiply;
	}
	h1, h2 {
		font: 435 7.32vw/1.035 var(--serif);
		letter-spacing: -.048em;
	}
	h1 span, h1 em { display: block; width: fit-content; }
	h1 em { color: var(--red); font-weight: 400; letter-spacing: -.035em; }
	.opening p {
		max-width: min(38vw, 39ch);
		margin-top: .62vw;
		font-size: clamp(17px, 1.39vw, 28px);
		line-height: 1.52;
		font-weight: 400;
		text-wrap: pretty;
		color: #363c41;
	}
	.actions { display: flex; align-items: center; gap: 2.2vw; margin-top: 2.45vw; }
	.primary {
		background: var(--red);
		color: #fffdf8;
		font-weight: 600;
		padding: .95em 1.9em;
		border-radius: 60px;
	}
	.primary:hover { background: #9c2914; }
	.nightfall, footer { background: #090c18; color: var(--paper); --color-focus: #fdd297; }
	.nightfall { position: relative; text-align: center; }
	.nightfall div { position: absolute; inset: 0 0 7%; display: grid; place-content: center; justify-items: center; gap: 2.2vw; }
	h2 { font-size: 5.2vw; }
	footer { border-top: 1px solid #393a42; }
	footer span { font-size: clamp(20px, 1.65vw, 30px); }
	footer a:hover { text-decoration: underline; text-underline-offset: 4px; }

	@media (prefers-reduced-motion: no-preference) {
		:global(html:has(.book)) { scroll-behavior: smooth; }
		a { transition: color .2s, background .2s; }
		.flock { animation: glide 2.6s cubic-bezier(.22,.72,.22,1); }
		@keyframes glide { from { transform: translate(55%, 22%) scale(.75); opacity: 0; } }
		@supports (animation-timeline: view()) {
			.hero, .nightfall { view-timeline-name: --scene; }
			.landscape, .nightfall div {
				animation: recede linear both;
				animation-timeline: --scene;
				animation-range: exit 0% exit 100%;
			}
			.nightfall div { animation-range: entry 0% entry 90%; animation-direction: reverse; }
			@keyframes recede { to { transform: translateY(9%); } }
		}
	}
	@media (min-width: 961px) and (min-aspect-ratio: 17/10) {
		.hero { margin-top: -1.5vw; }
		header { position: relative; z-index: 1; }
	}
	@media (max-width: 960px) {
		.book { --gutter: 5vw; }
		.actions { gap: 18px; }
		.primary { padding-inline: 1.45em; }
		.opening p { max-width: 42vw; }
	}
	@media (max-width: 760px) {
		.book { --gutter: 5.5vw; }
		nav { display: none; }
		.brand { font-size: clamp(19px, 5.5vw, 28px); }
		.sign-in { margin: 0; padding-inline: 1.15em; font-size: 14px; }
		.hero { display: flex; flex-direction: column-reverse; padding: 0; min-height: 0; }
		.landscape { position: relative; width: 100%; }
		.landscape .flock { width: 15.2%; left: 27.3%; }
		.opening { width: 100%; text-align: center; padding: clamp(32px, 8vw, 52px) var(--gutter) 0; }
		h1 { font-size: 14.3vw; }
		h1 span, h1 em { margin-inline: auto; }
		.opening p { margin: 12px auto 0; font-size: clamp(16px, 4.2vw, 20px); max-width: 37ch; }
		.actions { justify-content: center; margin: 23px 0 20px; gap: 5vw; flex-wrap: wrap; }
		.nightfall { padding-top: 48px; }
		.nightfall img { mask-image: linear-gradient(transparent, black 25%); }
		.nightfall div { bottom: 20%; gap: 14px; }
		h2 { max-width: 10ch; font-size: clamp(36px, 9vw, 60px); }
		footer { font-size: 13px; }
	}
	@media (max-width: 360px) {
		.actions { font-size: 14px; gap: 12px; }
		.primary { padding-inline: 1.25em; }
	}
</style>
