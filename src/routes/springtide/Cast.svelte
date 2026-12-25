<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Check, X, BookOpen, ArrowRight } from 'lucide-svelte';
	import { people } from './story.js';

	let { preview, allies = $bindable(true), active }: { preview: Snippet; allies: boolean; active: boolean } = $props();
	let selected = $state(0);
	let person = $derived(people[selected]);
	let notes = $state(people.map(p => p.note));
	let profile: HTMLDialogElement;
	let title: HTMLHeadingElement;
	function visit(index: number) {
		selected = index;
		if (!profile.open) profile.showModal();
		title.focus();
	}
</script>

<section id="characters" class="chapter cast" aria-labelledby="cast-title">
	<div class="copy arrive">
		<p class="label">Illustrated example · Characters &amp; story graph</p>
		<h2 id="cast-title">Who can Mara <em>trust?</em></h2>
		<p>Mara carries proof that the king’s decree is a forgery. Her sister Nell can sound a warning. But Ivo holds the keys to the city.</p>
		{#if active}
			<p>Open a portrait to read a character’s wiki, follow a link or edit a note. Then change the bond between Mara and Ivo.</p>
		{:else}
			<p>Character pages keep aliases, motives and notes together. The graph shows how a sister, an ally or a rival fits into the story.</p>
		{/if}
		{#if active}
			<div class="chooser" role="group" aria-label="Mara and Ivo’s relationship">
				{#each ['Allies', 'Rivals'] as label, i}
					<button aria-pressed={allies === !i} onclick={() => allies = !i}>
						{#if allies === !i}<Check size={16} />{/if}{label}
					</button>
				{/each}
			</div>
		{/if}
		<p class="aside" aria-live="polite">{allies ? 'Ivo knows a way in, even after the gates close.' : 'Ivo has promised the watch he’ll stop her.'}</p>
		<details>
			<summary>More character tools</summary>
			<p>Give Mara a timeline color, add a custom field for the names she travels under, or link her to the mills. Filter the graph by relationship to see just her allies or rivals.</p>
		</details>
		{@render preview()}
	</div>
	<figure class="graph arrive" aria-label="Story graph of the three characters">
		<svg class="threads" viewBox="0 0 600 485" preserveAspectRatio="none" aria-hidden="true">
			<path d="M153 115 Q265 69 376 150" />
			<path class:rivals={!allies} d={allies ? 'M149 170 Q238 386 460 374' : 'M149 170 L240 323 L247 290 L276 350 L460 374'} />
		</svg>
		<span class="edge sisters">Sisters</span><span class="edge bond" class:rivals={!allies}>{allies ? 'Allies' : 'Rivals'}</span>
		{#each people as p, index}
			<button class="portrait" class:mara={index === 0} class:ivo={index === 1} class:nell={index === 2} disabled={!active} aria-haspopup="dialog" onclick={() => visit(index)}>
				<img loading="lazy" src={p.portrait} width="420" height="620" alt="" />
				<strong>{p.name}</strong> <span>{p.role}</span>
			</button>
		{/each}
	</figure>
</section>

<dialog bind:this={profile} aria-labelledby="profile-title">
	<button class="icon close" aria-label="Close character" onclick={() => profile.close()}><X size={19}/></button>
	<div class="profile">
		<img src={person.portrait} alt="" width="420" height="620" loading="lazy" />
		<div><p class="label"><BookOpen size={15}/> Character wiki</p>
			<h3 tabindex="-1" id="profile-title" bind:this={title}>{person.name}</h3>
			<p>{person.role} · {person.alias}</p>
		</div>
	</div>
	<p>{person.bio}</p>
	<p class="motivation"><img src={person.object} loading="lazy" width="52" height="52" alt=""/><span><strong>Motivation</strong> &nbsp;{person.motive}</span></p>
	<label for="cast-note">Attached note</label>
	<textarea id="cast-note" rows="3" maxlength="400" bind:value={notes[selected]}></textarea>
	<p class="fine">Your edits stay in this example until you reload.</p>
	<div class="links">
		{#each people as p, index}
			{#if index !== selected}<button class="text-link" onclick={() => visit(index)}>{p.name} <ArrowRight size={15}/></button>{/if}
		{/each}
	</div>
</dialog>

<style>
	.cast { display:grid; grid-template-columns:1.2fr 1fr; align-items:center; gap:6%; }
	.graph { grid-area:1/1; position:relative; aspect-ratio:600/485; container-type:inline-size; }
	.threads { position:absolute; inset:0; height:100%; width:100%; fill:none; stroke:var(--pine); stroke-width:1.8; stroke-linecap:round; }
	.threads path { stroke-dasharray:5 6; }
	.threads .rivals { stroke:var(--poppy); }
	.edge { position:absolute; font:italic 440 clamp(15px,3.7cqw,30px)/1.15 var(--serif); background:var(--paper); padding:3px 6px; transform:translate(-50%,-50%); }
	.sisters { top:21%; left:43%; } .bond { top:71%; left:48%; } .rivals { color:var(--poppy); }
	button.portrait { position:absolute; flex-direction:column; line-height:1.12; gap:0; border-radius:50% 50% 12px 12px; }
	.portrait img { width:100%; height:auto; display:block; }
	.portrait strong { font:500 clamp(21px,5cqw,40px)/1.1 var(--serif); margin:3% 0 4%; letter-spacing:-.03em; }
	.portrait span { font-size:clamp(10px,2.2cqw,16px); color:#3e6456; }
	.mara { left:1%; top:2%; width:32%; }
	.ivo { left:72%; top:36%; width:28%; }
	.nell { left:49%; top:-3%; width:21.5%; }
	@media(hover:hover) { .portrait:enabled:hover strong { text-decoration:underline; text-underline-offset:5px; } }
	@media(prefers-reduced-motion:no-preference){
		.portrait img { transition:transform .3s ease; } .portrait:enabled:hover img { transform:translateY(-4%); }
		.graph:global(.arrived) .portrait { animation:meet .8s var(--ease) backwards; }
		.graph:global(.arrived) .nell { animation-delay:.12s; }.graph:global(.arrived) .ivo { animation-delay:.24s; }
		@keyframes meet { from { opacity:.2; translate:0 18px; } }
	}
	dialog { margin:auto; width:min(510px,92vw); max-height:90svh; padding:clamp(20px,4vw,40px); border:none; border-radius:22px; background:var(--paper); color:var(--pine); font:inherit; line-height:1.55; }
	dialog::backdrop { background:#102f2bbc; } .close { position:absolute; right:10px; top:10px; }
	.profile { display:flex; align-items:center; gap:1.3em; margin:0 0 1.1em; }
	.profile img { width:25%; height:auto; }
	.profile h3 { font:460 clamp(38px,5vw,57px)/1.2 var(--serif); margin:.08em 0; }
	.profile .label { display:flex; align-items:center; gap:7px; font-size:11px; }
	.motivation { margin:1em 0; display:flex; align-items:center; gap:12px; } .motivation img { object-fit:contain; } label { font-weight:670; }
	textarea { display:block; resize:vertical; width:100%; margin:6px 0; border-radius:10px; padding:12px; font:inherit; border:1px solid #8aa699; background:#fffef9; color:inherit; }
	.links { display:flex; gap:24px; margin-top:12px; }
	@media(max-width:800px){
		.cast { display:flex; flex-direction:column; gap:36px; }
		.graph { width:min(100%,520px); margin-bottom:18px; }
	}
</style>
