<script lang="ts">
	import type { Snippet } from 'svelte';
	import { flip } from 'svelte/animate';
	import { ArrowLeftRight, ChevronLeft, ChevronRight, Pause, Play } from 'lucide-svelte';
	import { scenes, sceneText, type Scene } from './story.js';

	let { preview, active, allies, early, order, scene, playing, step, jump, reorder, toggle, seconds = $bindable(4) }: { preview: Snippet;
		active: boolean; allies: boolean; early: boolean; order: Scene[]; scene: Scene; playing: boolean;
		step: number; jump: (index: number) => void; reorder: () => void; toggle: () => void; seconds: number;
	} = $props();
	let current = $derived(scenes[scene]);
	function duration() {
		return matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 480;
	}
</script>

<section id="timeline" aria-labelledby="time-title">
	<div class="chapter">
		<div class="copy arrive">
			<p class="label">Illustrated example · Timeline &amp; story player</p>
			<h2 id="time-title">When does the <em>bell ring?</em></h2>
			<p>Arrange scenes into acts, then play through them in order. What changes if Nell sounds the alarm before Mara crosses the river?</p>
			{#if active}
				<button class="swap" onclick={reorder}><ArrowLeftRight size={18}/> Ring the bell {early ? 'later' : 'earlier'}</button>
			{/if}
			<details>
				<summary>More timeline tools</summary>
				<p>Move a scene to a different act. Stretch a character’s time on the page across several scenes, or split it when they disappear. The story player shows who’s present on the graph and map as you go.</p>
				{#if active}
					<label>Playback speed
						<select bind:value={seconds}>
							{#each [1, 2, 4, 8] as duration}
								<option value={duration}>{duration}s per scene</option>
							{/each}
						</select>
					</label>
				{/if}
			</details>
			{@render preview()}
		</div>
		<figure class="stage arrive" aria-label="Illustrated scene">
			<div class="painting">
				{#key scene}
					<img src={current.image} srcset="{current.small} 630w, {current.image} 1344w" sizes="(max-width: 800px) 94vw, 55vw" alt={current.alt} loading="lazy" width="1344" height="768" />
				{/key}
			</div>
			<figcaption>
				{#if active}
					<div class="playback" role="group" aria-label="Story player">
						<button class="icon" aria-label="Previous scene" disabled={step === 0} onclick={() => jump(step-1)}><ChevronLeft size={21}/></button>
						<button class="icon play" aria-label={playing ? 'Pause story' : 'Play story'} onclick={toggle}>
							{#if playing}<Pause size={17} fill="currentColor" />{:else}<Play size={17} fill="currentColor" />{/if}
						</button>
						<button class="icon" aria-label="Next scene" disabled={step === order.length-1} onclick={() => jump(step+1)}><ChevronRight size={21}/></button>
					</div>
				{/if}
				<p aria-live="polite">{sceneText(scene, early, allies)}</p>
			</figcaption>
		</figure>
		<div class="score arrive">
			<div class="acts"><span>Act I</span><span>Act II</span></div>
			<ol aria-label="Scene order">
				{#each order as id, i (id)}
					<li animate:flip={{ duration }}>
						<button disabled={!active} aria-pressed={id === scene} onclick={() => jump(i)}>
							<img loading="lazy" src={scenes[id].detail} alt="" width="118" height="104" />
							<span>{scenes[id].name}</span>
						</button>
					</li>
				{/each}
			</ol>
		</div>
	</div>
</section>

<style>
	section { background:#edf3e8; }
	.chapter { display:grid; grid-template-columns:.83fr 1.34fr; gap:clamp(26px,3.7vw,60px) 6%; align-items:center; }
	.copy { padding-bottom:2em; }
	.swap { margin-top:1.6em; border-radius:44px; padding:.74em 1.35em; border:1.4px solid var(--pine); font-weight:620; gap:.64em; }
	.swap:hover { background:#dae9d6; }
	label { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-top:16px; font-size:.95em; }
	select { font:inherit; color:inherit; min-height:44px; border-radius:8px; padding:0 .65em; border:1px solid var(--rule); background:var(--paper); }
	.painting { aspect-ratio:1.75; border-radius:14px; overflow:hidden; background:#dae7d8; }
	.painting img { display:block; width:100%; height:100%; object-fit:cover; }
	figcaption { display:flex; align-items:center; gap:1.4em; margin-top:18px; }
	figcaption p { font:italic 420 clamp(18px,1.48vw,26px)/1.34 var(--serif); min-height:2.68em; display:grid; align-items:center; text-wrap:pretty; }
	.playback { display:flex; flex-shrink:0; align-items:center; }
	.playback .play { background:var(--pine); color:white; width:48px; height:48px; }
	.playback .play:hover { background:#206255; } .icon:disabled { opacity:.34; }
	.score { grid-column:1/-1; }
	.acts { display:grid; grid-template-columns:1fr 1fr; gap:1.5em; }
	.acts span { display:flex; align-items:center; gap:.9em; color:#3a5f53; font-size:clamp(11px,.92vw,16px); text-transform:uppercase; font-weight:710; letter-spacing:.09em; }
	.acts span::before, .acts span::after { content:''; height:1px; flex:1; background:#b8cabb; }
	ol { display:flex; list-style:none; margin-top:14px; --thumb:clamp(85px,8vw,146px); position:relative; }
	ol::before { content:''; position:absolute; top:calc(var(--thumb) + 13px); height:1px; left:12.5%; right:12.5%; background:#84a293; }
	li { flex:1; min-width:0; }
	li button { position:relative; width:100%; flex-direction:column; gap:0; color:#305649; border-radius:12px; }
	li img { width:85%; height:var(--thumb); object-fit:contain; }
	li span { font:465 clamp(19px,1.8vw,32px)/1.1 var(--serif); letter-spacing:-.02em; }
	li span::before { content:''; display:block; margin:8px auto 15px; width:11px; height:11px; border:2px solid #557767; outline:5px solid #edf3e8; border-radius:50%; background:#edf3e8; }
	[aria-pressed=true] span { color:var(--poppy); }
	[aria-pressed=true] span::before { border-color:var(--poppy); background:var(--poppy); box-shadow:0 0 0 3px #edf3e8,0 0 0 4px var(--poppy); outline:none; }
	@media(prefers-reduced-motion:no-preference) {
		.painting img { animation:unfold .65s var(--ease); }
		li img { transition:transform .28s var(--ease); }
		li button:hover img { transform:translateY(-5px); }
		@keyframes unfold { from { opacity:.45; transform:scale(1.045); } }
	}
	@media(max-width:1000px) { .chapter { grid-template-columns:.87fr 1.13fr; gap:28px 4%; } figcaption { gap:.55em; } }
	@media(max-width:800px) {
		.chapter { display:flex; flex-direction:column; gap:30px; }
		.copy { padding-bottom:0; } .swap { margin-top:1.15em; }
		.stage, .score { width:min(100%,580px); }
		figcaption { flex-direction:column; margin-top:10px; gap:10px; text-align:center; }
		figcaption p { max-width:36ch; text-wrap:balance; }
		ol { --thumb:clamp(42px,13.8vw,80px); }
		li span { font-size:clamp(13px,3.5vw,20px); }
		li span::before { margin-bottom:12px; }
	}
	@media(max-width:500px) { li span { width:min-content; } }
</style>
