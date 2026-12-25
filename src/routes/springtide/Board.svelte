<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Plus, RotateCcw, Link2, X } from 'lucide-svelte';
	import journal from '$lib/assets/springtide/journal.webp';
	import quill from '$lib/assets/springtide/quill.webp';
	import compass from '$lib/assets/springtide/compass.webp';
	import { people, scenes, places, type Scene } from './story.js';

	let { preview, active, scene }: { preview: Snippet; active: boolean; scene: Scene } = $props();
	const idea = 'What if the real decree is hidden in the mill?';
	const references = [
		...people.map(p => ({ name:p.name, art:p.portrait })),
		...places.map(p => ({ name:p.name, art:p.art })),
		{ name:'The journal', art:journal }, { name:'Old map', art:compass }
	];
	const start = () => [{ x:21, y:29 }, { x:73, y:24 }, { x:23, y:77 }];
	let positions = $state(start());
	let addition = $state<(typeof references)[number] | null>(null);
	let cards = $derived([references[6], {name:scenes[scene].name, art:scenes[scene].detail}, ...(addition ? [addition] : [])]);
	let note = $state(idea);
	let linked = $state(true);
	let menu = $state(false);
	let surface: HTMLDivElement;
	let addButton = $state<HTMLButtonElement>();
	let drag: {index: number; pointer: number; dx: number; dy: number} | null = null;
	function reset() {
		positions = start(); note = idea; addition = null; menu = false; linked = true;
	}
	function place(index: number, x: number, y: number) {
		positions[index] = {x: Math.min(84, Math.max(16, x)), y:Math.min(79, Math.max(21, y))};
	}
	function startDrag(event: PointerEvent & {currentTarget: HTMLButtonElement}, index: number) {
		if (event.button !== 0 || drag) return;
		event.currentTarget.setPointerCapture(event.pointerId);
		const box = event.currentTarget.getBoundingClientRect();
		drag = {index, pointer:event.pointerId, dx:event.clientX-box.x-box.width/2, dy:event.clientY-box.y-box.height/2};
	}
	function move(event: PointerEvent) {
		if (!drag || drag.pointer !== event.pointerId) return;
		const rect = surface.getBoundingClientRect();
		place(drag.index, (event.clientX-drag.dx-rect.left)/rect.width*100, (event.clientY-drag.dy-rect.top)/rect.height*100);
	}
	function nudge(event: KeyboardEvent, index: number) {
		const moves: Record<string, number[]> = { ArrowLeft:[-3,0], ArrowRight:[3,0], ArrowUp:[0,-3], ArrowDown:[0,3] };
		const delta = moves[event.key];
		if (!delta) return;
		event.preventDefault();
		place(index, positions[index].x+delta[0], positions[index].y+delta[1]);
	}
</script>

<section id="board" aria-labelledby="board-title">
	<div class="chapter">
		<div class="copy arrive">
			<p class="label">Illustrated example · Whiteboard</p>
			<h2 id="board-title">What’s still <em>missing?</em></h2>
			<p>Collect characters, scenes and places on a canvas. Connect them to a question you’re still working out. The scene here follows your place on the timeline.</p>
			{#if active}
				<p id="instructions">Edit the yellow note. Drag a picture or use the arrow keys to move it.</p>
				<div class="tools">
					<button class="add" bind:this={addButton} aria-expanded={menu} onclick={() => menu = !menu}>
						{#if menu}<X size={17}/>{:else}<Plus size={17}/>{/if}{addition ? 'Swap picture' : 'Add from story'}
					</button>
					<button class="icon" title="Connect pictures" aria-label="Connect pictures" aria-pressed={linked} onclick={() => linked = !linked}><Link2 size={19}/></button>
					<button class="icon" title="Reset board" aria-label="Reset board" onclick={reset}><RotateCcw size={17}/></button>
				</div>
				{#if menu}
					<div class="picker" role="group" aria-label="Story references">
						{#each references as item}
							{#if item.art !== cards[0].art && item.art !== cards[1].art}
								<button onclick={() => { addition = item; menu = false; addButton?.focus(); }}>
									<img src={item.art} width="30" height="32" alt="" />{item.name}
								</button>
							{/if}
						{/each}
					</div>
				{/if}
				<div class="fine">This practice board clears when you reload.</div>
			{/if}
			<details>
				<summary>More whiteboard tools</summary>
				<p>Send a map to the board, sketch a second crossing with the pen, then group the clues in a frame. Keep a separate board for another theory or bring in your own images.</p>
			</details>
			{@render preview()}
		</div>
		<div class="surface arrive" bind:this={surface} role="group" aria-label="Practice whiteboard">
			{#if linked}
				<svg class="lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
					{#each cards as _, i}
						<path d="M{positions[i].x} {positions[i].y} Q{positions[i].x} 69 68 69"/>
					{/each}
				</svg>
			{/if}
			{#each cards as card, i}
				<button class="scrap" disabled={!active} aria-label="Move {card.name}" aria-describedby={active ? 'instructions' : undefined}
					style:left="{positions[i].x}%" style:top="{positions[i].y}%"
					onpointerdown={e => startDrag(e,i)} onpointermove={move} onlostpointercapture={() => drag = null} onkeydown={e => nudge(e,i)}>
					<img src={card.art} loading="lazy" width="155" height="134" draggable="false" alt="" />
					<span>{card.name}</span>
				</button>
			{/each}
			<textarea aria-label="Story idea" disabled={!active} maxlength="140" spellcheck="false" bind:value={note}></textarea>
			<img class="quill" src={quill} width="384" height="384" alt="" loading="lazy" />
		</div>
	</div>
</section>

<style>
	section { background:linear-gradient(#f8f1df,#fdfbf2); }
	.chapter { display:grid; grid-template-columns: .91fr 1.18fr; gap:8%; align-items:center; }
	.tools, .picker { display:flex; gap:10px; align-items:center; margin-top:1.35em; flex-wrap:wrap; }
	.add, .icon { border:1px solid var(--pine); border-radius:44px; }
	.add { padding:0 1em; font-weight:610; }
	.tools [aria-pressed=true], .add:hover, .tools .icon[aria-pressed=true]:hover { color:var(--paper); background:var(--pine); }
	.picker { margin-top:12px; padding:9px; border:1px solid var(--rule); border-radius:12px; background:#fffdf5; gap:0; }
	.picker button { padding:3px 8px; font-size:15px; }
	.picker button:hover { background:#e5efdd; border-radius:8px; } .picker img { object-fit:contain; }
	.fine { margin-top:1.05em; }
	.surface { container-type:inline-size; position:relative; background-color:#f5efdc; background-image:radial-gradient(#94804e52 1.05px,transparent 1.25px); background-size:18px 18px; aspect-ratio:1.32; border-radius:16px; isolation:isolate; }
	.lines { position:absolute; width:100%; height:100%; inset:0; fill:none; stroke:#4b7264; stroke-width:.44; stroke-linecap:round; }
	.scrap { position:absolute; transform:translate(-50%,-50%) rotate(-6deg); width:28%; height:37%; gap:2%; padding:1% 1% 2%; flex-direction:column; background:#fffef8; border-radius:3px; box-shadow:0 3px 9px #503f2e22; font:480 clamp(13px,3.3cqw,30px)/1.06 var(--serif); touch-action:none; cursor:grab; user-select:none; }
	.scrap::before { content:''; position:absolute; top:-4%; width:37%; height:11%; background:#b9cdbdc9; transform:rotate(3deg); }
	.scrap:nth-of-type(2) { transform:translate(-50%,-50%) rotate(7deg); }
	.scrap:nth-of-type(2)::before { background:#f1c4acc9; transform:rotate(-11deg); }
	.scrap:focus, .scrap:active { z-index:3; } .scrap:active { cursor:grabbing; }
	.scrap img { height:78%; width:93%; object-fit:contain; pointer-events:none; }
	.scrap span { pointer-events:none; }
	textarea { display:block; position:absolute; left:46%; top:53%; width:43%; height:35%; resize:none; transform:rotate(-3deg); background:#ffeca7; color:#2d422e; border:none; font:italic 415 clamp(14px,3.78cqw,35px)/1.2 var(--serif); padding:3.3%; box-shadow:0 3px 6px #3c31191a; }
	textarea:focus { z-index:4; } .quill { position:absolute; width:33%; height:auto; right:-11%; bottom:-10%; pointer-events:none; }
	@media(max-width:1000px) { .chapter { gap:5%; grid-template-columns:1fr 1fr; } .tools { font-size:15px; gap:7px; } }
	@media(max-width:800px) {
		.chapter { display:flex; flex-direction:column; gap:35px; } .surface { width:min(100%,540px); } .quill { right:-6%; width:26%; }
	}
	@media(max-width:480px) { .surface { aspect-ratio:1.05; } .scrap { height:33%; } textarea { width:46%; height:39%; left:43%; } }
</style>
