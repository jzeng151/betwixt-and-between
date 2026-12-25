<script lang="ts">
	import { ArrowRight, ChevronLeft, ChevronRight, Expand, Moon, Sun, X } from 'lucide-svelte';
	import { screens, type Screen } from './screens.js';

	let { active }: { active: boolean } = $props();
	const views = Object.values(screens);
	let current = $state(0);
	let theme = $state<'light' | 'dark'>('light');
	let view = $derived(views[current]);
	let dialog: HTMLDialogElement;
	let enlarged = $state(false);

	export function show(screen: Screen) {
		current = views.indexOf(screens[screen]);
		enlarged = true;
		dialog.showModal();
	}

	function step(by: number) {
		current = (current + by + views.length) % views.length;
	}
</script>

{#snippet appearance()}
	<div class="themes" role="group" aria-label="Screenshot theme">
		<button aria-pressed={theme === 'light'} onclick={() => theme = 'light'}><Sun size={16} aria-hidden="true" />Light</button>
		<button aria-pressed={theme === 'dark'} onclick={() => theme = 'dark'}><Moon size={16} aria-hidden="true" />Dark</button>
	</div>
{/snippet}

<section id="workspace" class="chapter" aria-labelledby="workspace-title">
	<div class="arrive intro">
		<h2 id="workspace-title">Inside the <em>workspace</em></h2>
		<p>These are screenshots of <cite>The Last Crossing</cite>, a sample story. The portraits, map and scene art are images added to that story.</p>
		<div class="views" role="group" aria-label="Workspace screenshots">
			{#each views as item, index}
				{#if active}
					<button aria-pressed={current === index} onclick={() => current = index}>
						{item.title}{#if current === index}<ArrowRight size={18} aria-hidden="true" />{/if}
					</button>
				{:else}
					<a href={item.light}>{item.title}</a>
				{/if}
			{/each}
		</div>
	</div>
	<figure class="arrive">
		<div class="bar">
			<span class="label">{view.title}</span>
			{#if active}{@render appearance()}{/if}
		</div>
		{#if active}
			<button class="shot" aria-label="Enlarge {view.title} screenshot" aria-haspopup="dialog"
				onclick={() => { enlarged = true; dialog.showModal(); }}>
				{#key view[theme]}
					<img data-workspace-screen src={view[theme]} width="1440" height="900" alt="{view.title}: {view.alt}" loading="lazy" />
				{/key}
			</button>
		{:else}
			<a class="shot" href={view.light}><img src={view.light} width="1440" height="900" alt="{view.title}: {view.alt}" loading="lazy" /></a>
		{/if}
		<figcaption aria-live="polite">{view.caption}</figcaption>
	</figure>
	<div class="example">
		<p>Follow Mara through a short illustrated story. The choices below are just for this example and won’t change your workspace.</p>
		<a class="primary" href="#characters">Try an example</a>
	</div>
</section>

<dialog bind:this={dialog} aria-label="{view.title} screenshot" onclose={() => enlarged = false}
	onkeydown={event => {
		if (event.key === 'ArrowRight') step(1);
		if (event.key === 'ArrowLeft') step(-1);
	}}>
	<div class="lightbox">
		<div class="bar">
			<strong aria-live="polite">{view.title}</strong>
			{@render appearance()}
			<button class="icon" aria-label="Close screenshot" onclick={() => dialog.close()}><X size={22} /></button>
		</div>
		{#if enlarged}
			<img src={view[theme]} alt="{view.title}: {view.alt}" width="1440" height="900" />
		{/if}
		<div class="bar">
			<button class="icon" aria-label="Previous screenshot" onclick={() => step(-1)}><ChevronLeft /></button>
			<a href={view[theme]} target="_blank" rel="noopener"><Expand size={16} />Open full size</a>
			<button class="icon" aria-label="Next screenshot" onclick={() => step(1)}><ChevronRight /></button>
		</div>
	</div>
</dialog>

<style>
	.chapter { display:grid; grid-template-columns:minmax(260px, .38fr) 1fr; gap:clamp(30px,4vw,72px); align-items:center; }
	.intro h2 { font-size:clamp(38px,4vw,70px); margin:0 0 .42em; }
	p, figcaption { color:#385c51; text-wrap:pretty; }
	.views { margin-top:1.4em; border-top:1px solid var(--rule); }
	.views :is(button, a) { width:100%; border-bottom:1px solid var(--rule); justify-content:space-between; padding: .55em .3em; }
	.views button[aria-pressed=true] { color:var(--poppy); font-weight:720; }
	.views button:hover { background:#edf3e8; }
	figure { min-width:0; margin:0; }
	.bar { display:flex; align-items:center; gap:10px; justify-content:space-between; }
	figure .bar { margin-bottom:12px; }
	.themes { display:flex; font-size:14px; font-weight:600; }
	.themes button { padding:0 12px; border-radius:22px; }
	.themes button[aria-pressed=true] { color:white; background:var(--pine); }
	.shot { display:block; width:100%; padding:0; border:1px solid #1f4a3a2b; border-radius:12px; overflow:hidden; cursor:zoom-in; box-shadow:0 16px 45px #20463618; }
	img { width:100%; display:block; height:auto; }
	figcaption { padding-top:1em; min-height:4em; font-size:.94em; }
	.example { grid-column:1/-1; display:flex; align-items:center; justify-content:space-between; gap:24px; border-block:1px solid var(--rule); padding:26px 0; }
	.example p { max-width:68ch; } .primary { flex:none; }
	dialog { margin:auto; width:min(96vw,1440px); max-width:none; max-height:96dvh; border:0; padding:0; color:var(--pine); background:var(--paper); border-radius:12px; }
	dialog::backdrop { background:#092723db; }
	.lightbox { display:flex; flex-direction:column; }
	.lightbox img { max-height:calc(96dvh - 112px); object-fit:contain; background:#102523; }
	.lightbox .bar { padding:6px 12px; }
	.lightbox strong { margin-right:auto; }
	.lightbox a { font-size:14px; font-weight:600; }
	:global(html:has(.springtide dialog[open])) { overflow:hidden; }
	@media (prefers-reduced-motion:no-preference) {
		.shot img { animation:turn .24s var(--ease); }
		@keyframes turn { from { opacity:.55; } }
	}
	@media (max-width:950px) {
		.chapter { grid-template-columns:1fr; gap:20px; }
		.intro h2 { font-size:clamp(36px,7vw,54px); }
		.views { display:grid; grid-template-columns:repeat(3,1fr); margin-top:18px; }
		.views :is(button,a) { font-size:clamp(13px,2.5vw,16px); justify-content:center; }
		.views :global(svg) { display:none; }
		.views button[aria-pressed=true] { box-shadow:inset 0 -2px; }
		.example { flex-direction:column; align-items:start; gap:14px; }
	}
	@media (max-width:450px) {
		.lightbox .bar { gap:2px; padding-inline:6px; font-size:14px; }
		.lightbox .themes button { padding:0 7px; }
		.lightbox .themes :global(svg) { display:none; }
	}
</style>
