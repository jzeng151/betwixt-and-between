<script lang="ts">
	import harbor from '$lib/assets/ashenveil-harbor.webp';
	import smallHarbor from '$lib/assets/ashenveil-harbor-small.webp';
	import FieldGuide from '$lib/features/landing/FieldGuide.svelte';
</script>

<svelte:head>
	<title>Betwixt and Between — A worldbuilding workspace for writers</title>
	<meta name="description" content="Connect your cast, plot your timeline, and map the places your characters call home. Explore one story through Betwixt & Between’s illustrated field guide." />
</svelte:head>

<div class="landing">
	<a class="skip" href="#story">Skip to content</a>
	<header>
		<a class="brand" href="/">
			<svg width="28" height="32" viewBox="0 0 28 32" fill="none" aria-hidden="true"><path d="m14 1 3.3 10.5L26 16l-8.7 4.5L14 31l-3.3-10.5L2 16l8.7-4.5Z" stroke="currentColor"/><path d="m14 6 1.5 8.5L21 16l-5.5 1.5L14 26l-1.5-8.5L7 16l5.5-1.5Z" fill="currentColor"/></svg>
			Betwixt <i>&amp;</i> Between
		</a>
		<nav aria-label="Main"><a class="guide-nav" href="#field-guide">Field guide</a><a class="enter" href="/app">Workspace</a></nav>
	</header>
	<main id="story" tabindex="-1">
		<section class="hero" aria-labelledby="hero-title">
			<img class="harbor" src={harbor} srcset="{smallHarbor} 880w, {harbor} 1024w" sizes="100vw" width="1024" height="576" alt="" fetchpriority="high" />
			<div class="hero-content">
				<p class="kicker">Worldbuilding for writers</p>
				<h1 id="hero-title">Build the world<br /><em>behind the story.</em></h1>
				<p class="deck">Give your characters a place on the map, a moment in time, and a reason to cross paths.</p>
				<div class="actions"><a class="primary" href="/app">Open the workspace</a><a class="section-link" href="#field-guide">Explore the field guide</a></div>
			</div>
			<p class="plate"><span aria-hidden="true">✧</span> Ashenveil Harbor, by moonlight</p>
		</section>
		<FieldGuide />
		<section class="closing" aria-labelledby="closing-title">
			<div><p class="kicker">Your writing workspace</p><h2 id="closing-title">Who lives in <em>your world?</em></h2></div>
			<a class="primary" href="/app">Open the workspace</a>
		</section>
	</main>
</div>

<style>
	.landing { --night:#0a141b; --cream:#f7efdf; --gold:#f4c487; --serif:'Fraunces',Georgia,serif; --gutter:clamp(22px, 6vw, 104px); background:var(--night); color:var(--cream); font-family:'Inter',Arial,sans-serif; }
	.landing :global(a:focus-visible) { outline:3px solid #cf8138 !important; outline-offset:4px; }
	a { color:inherit; text-decoration:none; }
	.skip { position:fixed; top:8px; left:12px; transform:translateY(-160%); z-index:5; background:var(--cream); color:var(--night); padding:14px; }
	.skip:focus { transform:none; }
	header { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:12px var(--gutter); border-bottom:1px solid #384043; }
	.brand, nav, .actions { display:flex; align-items:center; }
	.brand { font:400 clamp(17px,2vw,26px)/1 var(--serif); gap:.2em; min-height:44px; }
	.brand svg { color:var(--gold); margin-right:.32em; }
	.brand i { color:var(--gold); }
	nav { gap:28px; font-size:14px; }
	nav a,.section-link { display:inline-flex; align-items:center; min-height:44px; }
	.enter { border:1px solid #87908e; border-radius:3px; padding:0 18px; }
	.enter:hover,.guide-nav:hover { color:var(--gold); }
	.hero { position:relative; isolation:isolate; display:grid; align-items:center; min-height:clamp(590px,78svh,880px); }
	.harbor,.hero::after { position:absolute; inset:0; width:100%; height:100%; z-index:-2; }
	.harbor { object-fit:cover; object-position:70% 47%; }
	.hero::after { content:''; z-index:-1; background:linear-gradient(90deg,rgba(6,15,22,.96),rgba(6,15,22,.83) 31%,rgba(6,15,22,.14) 63%,transparent 76%); }
	.hero-content { padding:72px var(--gutter) 96px; }
	.kicker { font:600 11px/1.6 'Inter',Arial,sans-serif; text-transform:uppercase; letter-spacing:.17em; color:var(--gold); }
	h1,h2 { font-family:var(--serif); font-weight:300; letter-spacing:-.052em; }
	h1 { font-size:clamp(64px,6.55vw,112px); line-height:1.02; margin:22px 0; }
	em { color:var(--gold); font-weight:300; }
	.deck { max-width:400px; color:#f0ece1; font-size:clamp(16px,1.25vw,20px); line-height:1.65; text-wrap:pretty; }
	.actions { flex-wrap:wrap; gap:8px 25px; margin-top:30px; }
	.primary { display:inline-flex; align-items:center; justify-content:center; min-height:48px; padding:10px 21px; background:var(--gold); border-radius:3px; color:#171e1d; font-weight:600; font-size:14px; }
	.primary:hover { background:#ffe0b6; }
	.section-link { text-decoration:underline; text-underline-offset:5px; text-decoration-color:#a5a89d; font-size:14px; }
	.section-link:hover { color:var(--gold); }
	.plate { position:absolute; right:var(--gutter); bottom:18px; color:#efe5cf; background:#0a141be8; padding:6px 10px; font:italic 14px/1.5 Georgia,serif; }
	.plate span { color:var(--gold); margin-right:5px; }
	.closing { padding:clamp(56px,8vw,120px) var(--gutter); display:flex; justify-content:space-between; align-items:center; gap:24px; }
	.closing h2 { font-size:clamp(38px,4.8vw,80px); line-height:1.1; margin-top:12px; }
	@media(max-width:720px) {
		.guide-nav { display:none; }
		.brand svg { width:22px; }
		.enter { padding-inline:12px; }
		.hero { display:flex; flex-direction:column; align-items:stretch; min-height:0; background:#070f17; }
		.hero-content { padding:44px var(--gutter) 18px; }
		.hero::after { display:none; }
		.harbor { position:static; order:1; height:auto; aspect-ratio:16/9; object-fit:contain; z-index:auto; mask-image:linear-gradient(to bottom,transparent,black 8%); }
		h1 { font-size:clamp(45px,9.8vw,69px); margin:15px 0; }
		.actions { margin-top:18px; gap:4px 16px; }
		.plate { bottom:8px; left:12px; right:auto; z-index:1; font-size:12px; }
		.closing { flex-direction:column; align-items:flex-start; }
	}
</style>
