<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ChevronLeft, ChevronRight, Moon, Sun, Undo2, MapPin, Layers } from 'lucide-svelte';
	import valley from '$lib/assets/springtide/valley.webp';
	import night from '$lib/assets/springtide/night.webp';
	import Regions from './Regions.svelte';
	import { scenes, places, people, type Scene } from './story.js';

	let { preview, active, scene, step, early, jump }: { preview: Snippet;
		active: boolean; scene: Scene; step: number; early: boolean; jump: (index: number) => void;
	} = $props();
	let light = $state<'day' | 'night'>('day');
	let regions = $state(false);
	let drawing = $state(false);
	let moving = $state(false);
	let moves = $state<{ scene: Scene; place: number }[]>([]);
	let inspection = $state<{ scene: Scene; place: number } | null>(null);
	const defaults = { letter: 0, crossing: 1, gate: 2 };
	let lastMove = $derived(moves.findLastIndex(m => m.scene === scene));
	let position = $derived(moves[lastMove]?.place ?? (scene === 'alarm' ? (early ? 0 : 2) : defaults[scene]));
	let selected = $derived(inspection?.scene === scene ? inspection.place : position);
	let place = $derived(places[selected]);
	let marker = $derived(places[position][light]);
	function choose(index: number) {
		if (moving) {
			if (index !== position) moves.push({ scene, place: index });
			moving = false;
		}
		inspection = { scene, place:index };
	}
	function gotoScene(index: number) {
		inspection = null;
		moving = false;
		jump(index);
	}
	function undo() {
		if (lastMove < 0) return;
		moves.splice(lastMove, 1);
		inspection = null;
		moving = false;
	}
</script>

<section id="map" class="chapter" aria-labelledby="atlas-title">
	<div class="intro arrive">
		<p class="label">Illustrated example · World map</p>
		<h2 id="atlas-title">Where does the road <em>lead?</em></h2>
		<p>Bring in a map, draw regions and place characters in each scene. Follow Mara across the valley or move her to a different stop.</p>
	</div>
	<div class="spread arrive">
		{#if active}
			<div class="tools">
				<div class="chooser" role="group" aria-label="Map version">
					<button aria-pressed={light === 'day'} onclick={() => light = 'day'}><Sun size={17}/>Day</button>
					<button aria-pressed={light === 'night'} onclick={() => light = 'night'}><Moon size={16}/>Night</button>
				</div>
				<button class="layer" disabled={drawing} aria-pressed={regions} onclick={() => { regions = !regions; moving = false; }}><Layers size={17}/>Regions</button>
			</div>
		{/if}
		<figure aria-label="Map of the valley">
			<img class="terrain" src={valley} loading="lazy" alt="A bridge joins the West Mills on the left to the Citadel on the right." width="1344" height="768" />
			{#if light === 'night'}<img class="terrain overlay" src={night} alt="" width="1344" height="768" />{/if}
			<div hidden={!regions}><Regions bind:drawing onStart={() => moving = false} /></div>
			<svg class="overlay" viewBox="0 0 1344 768" aria-hidden="true">
				<path class="underlay" d="M431 446 Q473 387 558 417 L778 401 Q804 356 859 337"/>
				<path class="trail" d="M431 446 Q473 387 558 417 L778 401 Q804 356 859 337"/>
			</svg>
			{#each places as landmark, i}
				<button class="pin" class:here={i === position} class:target={moving && i !== position} disabled={!active || drawing}
					aria-pressed={selected === i} aria-label="{landmark.name} pin" onclick={() => choose(i)}
					style:left="{landmark[light][0] / 1344 * 100}%" style:top="{landmark[light][1] / 768 * 100}%">
					<span></span>
				</button>
			{/each}
			<div class="traveller" style:left="{marker[0] / 1344 * 100}%" style:top="{marker[1] / 768 * 100}%">
				<img src={people[0].portrait} alt="" width="420" height="620" loading="lazy" />
			</div>
		</figure>
		<div class="register">
			<div class="locator">
				{#if active}
					<button class="icon" aria-label="Previous scene" disabled={step === 0} onclick={() => gotoScene(step-1)}><ChevronLeft size={21}/></button>
				{/if}
				<div aria-live="polite"><strong>{scenes[scene].name}</strong><p>Mara is at {position === 2 ? 'the ' : ''}{places[position].name}.</p></div>
				{#if active}
					<button class="icon" aria-label="Next scene" disabled={step === 3} onclick={() => gotoScene(step+1)}><ChevronRight size={21}/></button>
				{/if}
			</div>
			{#if active}
				<div class="move-tools">
					<button class="move" disabled={drawing} aria-pressed={moving && !drawing} onclick={() => moving = !moving}><MapPin size={17}/>{moving && !drawing ? 'Cancel move' : 'Move Mara'}</button>
					<button class="icon" disabled={lastMove < 0 || drawing} aria-label="Undo move" title="Undo move in this scene" onclick={undo}><Undo2 size={18}/></button>
				</div>
			{/if}
		</div>
	</div>
	<aside class="arrive" aria-label="Location details">
		<p class="label">{moving ? 'Choose a destination' : 'Location guide'}</p>
		<div class="places">
			{#each places as landmark, i}
				<button class="place" disabled={!active} aria-pressed={selected === i} onclick={() => choose(i)}>
					<img src={landmark.art} alt="" width="100" height="100" loading="lazy" />{landmark.name}
				</button>
			{/each}
		</div>
		<p class="lore" aria-live="polite">{moving ? 'Pick a pin or a place name to move Mara in this scene only.' : place.detail}</p>
		<details>
			<summary>More map tools</summary>
			<p>Paint forests and rivers, add a grid or import your own drawing. Make a second version of a location for a range of scenes, like the valley after dark.</p>
		</details>
		{@render preview()}
	</aside>
</section>

<style>
	.chapter { display:grid; grid-template-columns:2.4fr 1fr; gap:clamp(30px,3vw,60px) 5%; align-items:center; }
	.intro { grid-column:1/-1; text-align:center; }
	.intro p:not(.label) { font-size:clamp(17px,1.33vw,24px); line-height:1.55; max-width:61ch; margin:auto; text-wrap:balance; color:#294940; font-weight:435; }
	.spread { position:relative; min-width:0; }
	.tools, .register, .locator, .move-tools { display:flex; align-items:center; }
	.tools { justify-content:space-between; margin-bottom:15px; font-size:clamp(14px,1.02vw,18px); }
	.tools .chooser button { min-width:auto; padding-inline:1.05em; }
	.layer, .move { font-weight:620; font-size:1em; padding:0 1em; border-radius:40px; }
	.layer[aria-pressed=true], .move[aria-pressed=true] { background:var(--pine); color:#fff; }
	.layer[aria-pressed=false]:hover, .move[aria-pressed=false]:hover { background:#e7eede; }
	figure { position:relative; border-radius:14px; isolation:isolate; overflow:clip; width:100%; aspect-ratio:1.75; container-type:inline-size; background:#d9e7d4; }
	.terrain { width:100%; height:100%; display:block; } .overlay { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
	.underlay, .trail { fill:none; stroke-width:8px; stroke-linecap:round; stroke:#fffae8; }
	.trail { stroke:var(--poppy); stroke-dasharray:8 12; stroke-width:4.5px; }

	.pin { position:absolute; width:44px; height:44px; transform:translate(-50%,-50%); border-radius:50%; }
	.pin span { width:clamp(15px,2.5cqw,30px); aspect-ratio:1; background:var(--pine); border:3px solid #fff9e8; border-radius:50%; box-shadow:0 2px 6px #10312577; }
	.pin[aria-pressed=true] span, .pin.target span, .pin:hover span { background:var(--poppy); outline:2px solid var(--poppy); }
	.pin.here span { width:12px; background:var(--poppy); border:2px solid #fff9e8; }
	.traveller { pointer-events:none; position:absolute; transform:translate(-50%,calc(-100% - 7px)); width:clamp(36px,8.5cqw,88px); aspect-ratio:1; filter:drop-shadow(0 4px 6px #2536294d); }
	.traveller img { width:100%; height:100%; object-fit:cover; object-position:50% 15%; border-radius:50%; border:3px solid var(--paper); background:#ffecba; }
	.traveller::before { content:''; width:22%; aspect-ratio:1; background:var(--paper); position:absolute; bottom:-3%; left:39%; transform:rotate(45deg); z-index:-1; }
	.register { justify-content:space-between; gap:12px; margin-top:20px; font-size:clamp(14px,1.06vw,20px); }
	.locator { text-align:center; gap:10px; }
	.locator strong { font:490 1.5em/1.25 var(--serif); } .locator p { min-width:13em; }
	.move-tools { gap:7px; } .move { border:1px solid; }
	.icon { border:1px solid var(--rule); } .icon:disabled { opacity:.43; }
	aside { padding-block:1.2em; } .places { display:flex; flex-direction:column; margin:1.2em 0; }
	.place { justify-content:flex-start; font:455 clamp(23px,2.1vw,38px)/1 var(--serif); gap:.65em; padding:.33em 0; letter-spacing:-.025em; }
	.place img { width:clamp(58px,6.3vw,105px); height:auto; object-fit:contain; }
	.place[aria-pressed=true], .place:hover { color:var(--poppy); text-decoration:underline; text-decoration-thickness:1px; text-underline-offset:6px; }
	.lore { font:italic 405 clamp(19px,1.56vw,28px)/1.4 var(--serif); min-height:4.2em; border-top:1px solid var(--rule); padding-top:1em; }
	@media(prefers-reduced-motion:no-preference) {
		.traveller { transition:top .68s var(--ease),left .68s var(--ease); }
		.overlay.terrain { animation:change .48s ease-out; }
		@keyframes change { from { opacity:0; } }
		.spread:global(.arrived) .trail { animation:path 1.6s var(--ease); }
		@keyframes path { from { stroke-dashoffset:180; } }
	}
	@media(max-width:1000px) {
		.chapter { grid-template-columns:1.9fr 1fr; gap:28px 4%; }
		.register { flex-direction:column; }
		.place { font-size:22px; }
	}
	@media(max-width:800px) {
		.chapter { display:flex; flex-direction:column; align-items:stretch; }
		.intro, aside { max-width:580px; width:100%; margin:auto; text-align:center; padding:0; }
		.spread { width:min(100%,630px); margin:auto; }
		.places { flex-direction:row; justify-content:space-between; margin:9px 0 18px; }
		.place { flex-direction:column; width:33.33%; gap:.4em; font-size:clamp(15px,4.3vw,24px); }
		.place img { width:68%; max-width:93px; } .lore { min-height:5.2em; text-wrap:balance; }
		.locator { justify-content:space-between; width:100%; max-width:380px; gap:4px; }
		.layer { padding-inline:.6em; } .register { margin-top:14px; }
	}
	@media(max-width:400px) { .tools .chooser button { padding-inline:.75em; gap:5px; } .layer { padding-inline:.5em; gap:5px; } .pin { width:38px; height:38px; } }
</style>
