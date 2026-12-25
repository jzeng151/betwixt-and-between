<script lang="ts">
	import { onMount } from 'svelte';
	import { flip } from 'svelte/animate';
	import { prefersReducedMotion } from 'svelte/motion';
	import { ArrowLeftRight, Check } from 'lucide-svelte';
	import mara from '$lib/assets/prologue/mara.webp';
	import ivo from '$lib/assets/prologue/ivo.webp';
	import letter from '$lib/assets/prologue/letter.webp';
	import bridge from '$lib/assets/prologue/bridge.webp';
	import bell from '$lib/assets/prologue/bell.webp';
	import valley from '$lib/assets/prologue/valley.webp';

	// These choices belong only to this illustrated example, never to a saved story.
	let interactive = $state(false);
	let allies = $state(true);
	let early = $state(false);
	const message = { title: 'The letter', art: letter };
	const crossing = { title: 'The crossing', art: bridge };
	const alarm = { title: 'The alarm', art: bell };
	const scenes = $derived(early ? [message, alarm, crossing] : [message, crossing, alarm]);

	const places = [
		{
			name: 'West gate', x: 29, y: 65,
			early: 'The guards are searching every bag.', late: 'The watch is changing shifts.',
			ally: 'Ivo hides the letter in his coat.', rival: 'Ivo points out the red cloak.'
		},
		{
			name: 'Highbridge', x: 48, y: 55,
			early: 'Hooves thunder across the bridge.', late: 'The bridge is still empty.',
			ally: 'Ivo waves Mara through.', rival: 'Ivo blocks Mara’s path.'
		},
		{
			name: 'Citadel', x: 70, y: 32,
			early: 'The gates are already shut.', late: 'The gates stand open.',
			ally: 'Ivo shows Mara a hidden door.', rival: 'Ivo hands Mara to the king.'
		}
	];
	let meeting = $state.raw(places[1]);
	const outcome = $derived(`${early ? meeting.early : meeting.late} ${allies ? meeting.ally : meeting.rival}`);

	let example: HTMLDivElement;
	onMount(() => {
		interactive = true;
		if (prefersReducedMotion.current || !('IntersectionObserver' in window)) return;

		// Text and drawings cross the fold separately when stacked on a phone.
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				entry.target.classList.add('entered');
				observer.unobserve(entry.target);
			}
		});
		for (const part of example.querySelectorAll('.copy, .cast, ol, .atlas, figcaption')) {
			observer.observe(part);
		}
		return () => observer.disconnect();
	});
</script>

<div class="example" bind:this={example}>
	<section id="characters" aria-labelledby="cast-heading">
		<div class="copy">
			<p class="label">Story graph</p>
			<h2 id="cast-heading">Who can she <em>trust?</em></h2>
			<p>Give each character a page, then link them in the story graph to see who’s on whose side.</p>
			<p>Mara carries a letter that could bring down a king. Ivo guards the only road to his city.</p>
			{#if interactive}
				<div class="choices" role="group" aria-label="Choose Mara and Ivo’s relationship">
					{#each ['Allies', 'Rivals'] as bond}
						{@const selected = allies === (bond === 'Allies')}
						<button aria-pressed={selected} onclick={() => allies = bond === 'Allies'}>
							{#if selected}<Check size={16} aria-hidden="true" />{/if}{bond}
						</button>
					{/each}
				</div>
			{/if}
		</div>
		<figure aria-label="Story graph" class="cast">
			<div class="person">
				<img src={mara} width="480" height="660" loading="lazy" alt="" />
				Mara <span>Courier</span>
			</div>
			<div class="bond" class:rivals={!allies}>
				{#key allies}
					<svg viewBox="0 0 180 50" aria-hidden="true">
						<path d={allies ? 'M5 8 Q90 72 175 8' : 'M5 8 L87 38 84 12 102 35 175 8'} fill="none" stroke="currentColor" stroke-width="2" pathLength="1" />
						<circle cx="5" cy="8" r="4"/><circle cx="175" cy="8" r="4"/>
					</svg>
				{/key}
				{allies ? 'Allies' : 'Rivals'}
			</div>
			<div class="person">
				<img src={ivo} width="480" height="660" loading="lazy" alt="" />
				Ivo <span>Gatekeeper</span>
			</div>
		</figure>
	</section>

	<section id="timeline" aria-labelledby="order-heading">
		<div class="copy">
			<p class="label">Timeline</p>
			<h2 id="order-heading">When does the <em>bell ring?</em></h2>
			<p>Lay out your acts and scenes on a timeline. Move one scene to change what’s at stake in the next.</p>
			{#if interactive}
				<button class="swap" onclick={() => early = !early}>
					<ArrowLeftRight size={17} aria-hidden="true" /> Ring the bell {early ? 'later' : 'earlier'}
				</button>
			{/if}
		</div>
		<figure aria-label="Timeline">
			<ol aria-label="Scene order">
				{#each scenes as scene (scene.title)}
					<li animate:flip={{ duration: prefersReducedMotion.current ? 0 : 500 }}>
						<img src={scene.art} width="360" height="360" loading="lazy" alt="" />
						<span>{scene.title}</span>
					</li>
				{/each}
			</ol>
			<figcaption aria-live="polite">
				<span>{early ? 'The alarm sounds. Mara has to run for the bridge.' : 'Mara crosses the bridge before the alarm sounds.'}</span>
			</figcaption>
		</figure>
	</section>

	<section id="map" aria-labelledby="map-heading">
		<div class="copy">
			<p class="label">World map</p>
			<h2 id="map-heading">Where do they <em>meet?</em></h2>
			<p>Draw regions on a map and place characters where the action happens.</p>
			{#if interactive}<p>Pick a meeting place to see how your choices play out for Mara and Ivo.</p>{/if}
		</div>
		<figure aria-label="World map">
			<div class="atlas">
				<img src={valley} alt="Highbridge spans a gorge between the west gate and the citadel." width="1344" height="768" loading="lazy" />
				<svg viewBox="0 0 1344 768" class="road" fill="none" aria-hidden="true">
					<path pathLength="1" d="M390 499 Q510 453 645 422 T825 393 Q869 381 898 346 L941 246" />
				</svg>
				{#each places as place}
					<div class="pin" style:left="{place.x}%" style:top="{place.y}%">
						{#if interactive}
							<button aria-pressed={meeting === place} onclick={() => meeting = place}>{place.name}</button>
						{:else}
							<span>{place.name}</span>
						{/if}
					</div>
				{/each}
			</div>
			<figcaption aria-live="polite">{#key outcome}<span>{outcome}</span>{/key}</figcaption>
		</figure>
	</section>
</div>

<style>
	.example { margin: 0 var(--gutter); }
	section {
		display: grid;
		align-items: center;
		grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
		gap: 7vw;
		padding: clamp(72px, 8vw, 168px) 0;
	}
	section + section { border-top: 1px solid var(--rule); }
	#timeline { grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); }
	section:not(#timeline) figure { grid-area: 1 / 1; }
	.label, .person span {
		text-transform: uppercase;
		font: 650 clamp(12px, .92vw, 18px)/1.4 Marginalia, sans-serif;
		letter-spacing: .14em;
		color: var(--red);
	}
	h2 {
		margin: .34em 0 .27em;
		font: 440 clamp(46px, 4.8vw, 98px)/1.02 var(--serif);
		letter-spacing: -.046em;
		text-wrap: balance;
	}
	em { font-weight: 400; }
	.copy p:not(.label) {
		color: #3b4147;
		max-width: 41ch;
		font-size: clamp(16px, 1.31vw, 25px);
		font-weight: 400;
		line-height: 1.58;
		text-wrap: pretty;
	}
	.copy p + p { margin-top: .75em; }
	button, .pin span {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: .5em;
		border-radius: 50px;
		border: 1px solid var(--ink);
		padding: .7em 1.35em;
		min-height: 44px;
		background: var(--paper);
		color: inherit;
		font: inherit;
	}
	button:hover { background: #ede5d5; }
	button[aria-pressed='true'] { color: var(--paper); background: var(--ink); }
	.choices, .swap { margin-top: 1.7em; }
	.choices { display: flex; gap: 10px; }
	.choices button { width: 7.2em; }
	figure { text-align: center; }
	img { display: block; width: 100%; height: auto; }
	.cast, ol, .atlas img { mix-blend-mode: multiply; }
	.cast { display: grid; grid-template-columns: 35% 30% 35%; }
	.person { font: 480 clamp(26px, 2.5vw, 56px)/1.12 var(--serif); letter-spacing: -.035em; }
	.person img { margin: 0 auto .55em; }
	.person span { display: block; margin-top: .4em; font-size: clamp(10px, .8vw, 16px); color: #505253; }
	.bond { font: italic 460 clamp(21px, 2vw, 42px)/1 var(--serif); margin-top: 64%; }
	.bond.rivals { color: var(--red); }
	.bond svg { display: block; width: 90%; margin: 0 auto .3em; fill: currentColor; }
	ol {
		position: relative;
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		list-style: none;
		font: 460 clamp(17px, 1.7vw, 34px)/1.2 var(--serif);
		letter-spacing: -.02em;
	}
	ol::before {
		content: '';
		position: absolute;
		bottom: 2.17em;
		left: 16.666%;
		right: 16.666%;
		border-top: 1px solid var(--red);
	}
	li img { width: 84%; margin: 0 auto; }
	li span::before {
		content: '';
		display: block;
		width: .46em;
		height: .46em;
		background: var(--red);
		margin: .75em auto;
		transform: rotate(45deg);
	}
	figcaption {
		font: italic 410 clamp(21px, 1.88vw, 38px)/1.32 var(--serif);
		letter-spacing: -.015em;
		max-width: 38ch;
		margin: 1.5em auto 0;
		text-wrap: balance;
		min-height: 2.64em;
	}
	.atlas { position: relative; }
	.road {
		position: absolute;
		inset: 0;
		width: 100%;
		stroke: var(--red);
		stroke-width: 6;
		filter: drop-shadow(0 0 1px var(--paper));
	}
	.pin {
		--point: 50%;
		--lead: clamp(22px, 3vw, 72px);
		position: absolute;
		padding-bottom: var(--lead);
		transform: translate(calc(-1 * var(--point)), -100%);
	}
	.pin:first-of-type { --point: 85%; }
	.pin:last-of-type { --point: 17%; --lead: clamp(28px, 5.6vw, 116px); }
	.pin button, .pin span {
		white-space: nowrap;
		font-size: clamp(13px, 1.04vw, 20px);
		font-weight: 600;
		padding-inline: 1.05em;
		box-shadow: 0 2px 6px #1e19132b;
	}
	.pin button[aria-pressed='true'] { background: var(--red); border-color: var(--red); color: white; }
	.pin::before, .pin::after {
		content: '';
		position: absolute;
		left: var(--point);
		bottom: 0;
		background: var(--ink);
	}
	.pin::before { height: var(--lead); width: 1px; box-shadow: 0 0 2px var(--paper); }
	.pin::after {
		transform: translate(-50%, 50%);
		width: 12px;
		height: 12px;
		border: 2px solid var(--paper);
		border-radius: 50%;
	}
	.pin:has([aria-pressed='true'])::after { background: var(--red); border-radius: 0; transform: translate(-50%, 50%) rotate(45deg); }
	figcaption span { display: block; }
	@media (prefers-reduced-motion: no-preference) {
		.example { --ease: cubic-bezier(.16,.74,.24,1); }
		button { transition: color .2s, background .2s, border-color .2s; }
		.copy:global(.entered) > *, figcaption:global(.entered) span {
			animation: rise .68s var(--ease) backwards;
		}
		.copy:global(.entered) h2 { animation-delay: 65ms; }
		.copy:global(.entered) p:not(.label) { animation-delay: 120ms; }
		.cast:global(.entered) .person { animation: approach .95s var(--ease) backwards; }
		.person:first-child { --start: -14%; }
		.cast:global(.entered) .bond { animation: rise .6s .22s var(--ease) backwards; }
		.cast:global(.entered) path, .atlas:global(.entered) path {
			stroke-dasharray: 1;
			animation: trace .78s .24s ease-in-out backwards;
		}
		ol:global(.entered)::before { transform-origin: left; animation: unwind 1s var(--ease); }
		ol:global(.entered) img { animation: rise .72s var(--ease) backwards; }
		ol:global(.entered) li:nth-child(2) img { animation-delay: .14s; }
		ol:global(.entered) li:nth-child(3) img { animation-delay: .28s; }
		.atlas:global(.entered) img { animation: engrave 1s var(--ease); }
		.atlas:global(.entered) .pin { animation: rise .52s var(--ease) backwards; }
		.atlas:global(.entered) .pin:nth-of-type(2) { animation-delay: .23s; }
		.atlas:global(.entered) .pin:last-child { animation-delay: .46s; }
		@keyframes rise { from { opacity: .18; translate: 0 24px; } }
		@keyframes approach { from { opacity: .1; translate: var(--start, 14%) 20px; } }
		@keyframes trace { from { stroke-dashoffset: 1; } }
		@keyframes unwind { from { transform: scaleX(0); } }
		@keyframes engrave { from { clip-path: inset(0 95% 0 0); } to { clip-path: inset(0); } }
	}
	@media (max-width: 1100px) {
		section { gap: 4vw; }
		.pin:first-of-type { --point: 92%; }
	}
	@media (max-width: 760px) {
		section, #timeline { grid-template-columns: minmax(0,1fr); padding: 58px 0; gap: 36px; }
		section:not(#timeline) figure { grid-area: auto; }
		h2 { font-size: clamp(39px, 9.8vw, 58px); }
		.copy p:not(.label) { max-width: 50ch; }
		.choices, .swap { margin-top: 20px; }
		figure { width: min(100%, 480px); margin: auto; }
		.atlas { margin-top: 20px; }
		figcaption { margin-top: 22px; }
		.pin button, .pin span { font-size: 12px; padding: 6px 9px; }
		.person span { letter-spacing: .09em; }
		ol { font-size: clamp(15px, 4.5vw, 22px); }
	}
</style>
