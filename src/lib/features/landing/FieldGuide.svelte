<script lang="ts">
	import { onMount } from 'svelte';
	import elara from '$lib/assets/elara-at-sea.webp';
	import chart from '$lib/assets/ashenveil-chart.webp';

	let guide: HTMLElement;
	onMount(() => {
		if (!('IntersectionObserver' in window)) return;
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				entry.target.classList.add('arrived');
				observer.unobserve(entry.target);
			}
		}, { threshold: 0.12 });
		for (const element of guide.querySelectorAll('.copy, figure')) observer.observe(element);
		return () => observer.disconnect();
	});
</script>

<section class="guide" id="field-guide" bind:this={guide} aria-labelledby="guide-heading">
	<div class="introduction">
		<div><p class="label">Illustrated field guide</p><h2 id="guide-heading">The Ashenveil crossing</h2></div>
		<p>Elara steers toward the harbor just as its beacon goes dark. Here’s how a writer can build a story around that moment.</p>
	</div>
	<section class="spread" aria-labelledby="graph-heading">
		<div class="copy"><p class="label">Story Graph</p><h3 id="graph-heading">Start with someone.</h3>
			<p>Elara Voss knows every rock in Ashenveil Harbor. Give her a character page, link her to the harbor, and see that connection in the graph. Her wiki entry keeps the details close at hand.</p>
		</div>
		<figure class="portrait" aria-label="Story Graph">
			<img src={elara} width="880" height="503" alt="Elara holds the tiller of a small ferry, a lantern burning beside her." loading="lazy" />
			<figcaption><strong>Elara Voss</strong><span>located at</span><strong>Ashenveil Harbor</strong></figcaption>
		</figure>
	</section>
	<section class="spread reverse" aria-labelledby="timeline-heading">
		<div class="copy"><p class="label">Timeline</p><h3 id="timeline-heading">Decide when the light goes out.</h3>
			<p>If the beacon fails before Elara sails, the crossing is a choice. If it fails halfway across, it’s a surprise. Place scenes and events along your acts to see which story you’re telling.</p>
		</div>
		<figure class="log" aria-label="Timeline">
			<figcaption><span class="log-title">The crossing</span><span>Act II</span></figcaption>
			<ol><li><span>Scene</span>Elara leaves the quay</li><li><span>Event</span>The beacon goes dark</li><li><span>Scene</span>A bell sounds in the fog</li></ol>
		</figure>
	</section>
	<section class="spread" aria-labelledby="map-heading">
		<div class="copy"><p class="label">World Map</p><h3 id="map-heading">Give the scene a shore.</h3>
			<p>Put Ashenveil on a map. Mark the harbor mouth and the headland where the beacon stands. When you return to the crossing, you can see what lies between Elara and home.</p>
		</div>
		<figure class="map" aria-label="World Map">
			<div class="chart-art">
				<img src={chart} width="880" height="495" alt="Elara’s crossing traced from the western quay to the beacon on the eastern headland." loading="lazy" />
				<svg viewBox="0 0 880 495" fill="none" aria-hidden="true">
					<path class="route" d="M245 375 C330 374 339 267 444 253 S600 258 645 201 Q675 164 733 164" stroke="#8c4729" stroke-width="3" pathLength="1" />
					<g fill="#f4efe4" stroke="#753c24" stroke-width="3"><circle cx="245" cy="375" r="6"/><circle cx="733" cy="164" r="6"/></g>
				</svg>
			</div>
			<figcaption>Ashenveil Harbor <span>Coastal chart</span></figcaption>
		</figure>
	</section>
</section>

<style>
	.guide { --ink:#182826; --paper:#f4efe4; --rule:#bdb8a9; background:var(--paper); color:var(--ink); padding:0 var(--gutter); }
	.introduction,.spread { max-width:1300px; margin-inline:auto; display:grid; align-items:center; }
	.introduction { grid-template-columns:1.3fr 1fr; gap:6vw; padding:clamp(48px,5.2vw,82px) 0; }
	.label,.log figcaption > span:last-child,.map figcaption span { color:#76502f; font:600 11px/1.55 'Inter',Arial,sans-serif; letter-spacing:.16em; text-transform:uppercase; }
	h2,h3,.log-title { font-family:var(--serif); font-weight:400; letter-spacing:-.047em; text-wrap:balance; }
	h2 { font-size:clamp(37px,4.2vw,72px); line-height:1.06; margin-top:12px; }
	.introduction > p,.copy > p:last-child { color:#3e4944; max-width:44ch; font-size:clamp(16px,1.28vw,19px); line-height:1.65; text-wrap:pretty; }
	.spread { grid-template-columns:minmax(0,.9fr) minmax(0,1.12fr); gap:clamp(28px,8vw,136px); border-top:1px solid var(--rule); padding:clamp(48px,6.4vw,100px) 0; }
	.reverse { grid-template-columns:minmax(0,1.12fr) minmax(0,.9fr); }
	.reverse figure { grid-area:1/1; }
	.reverse .copy { grid-column:2; }
	h3 { font-size:clamp(38px,4.35vw,72px); line-height:1.05; margin:14px 0 20px; }
	figure { margin:0; }
	figure img { display:block; width:100%; height:auto; }
	.chart-art { position:relative; }
	.chart-art svg { position:absolute; inset:0; width:100%; height:100%; }
	.portrait figcaption,.map figcaption { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:6px 12px; font:400 clamp(16px,1.7vw,27px)/1.35 var(--serif); border-bottom:1px solid var(--rule); padding:12px 0; }
	.portrait figcaption span { flex:1; display:flex; align-items:center; gap:8px; font:italic 14px/1.35 Georgia,serif; color:#575e52; }
	.portrait figcaption span::before,.portrait figcaption span::after { content:''; flex:1; height:1px; background:var(--rule); }
	.portrait strong { font-weight:400; }
	.log { background:#122c2c; color:#fff2da; padding:clamp(24px,3.6vw,60px); border:6px double #67827a; }
	.log figcaption { display:flex; align-items:baseline; justify-content:space-between; gap:8px; padding-bottom:20px; border-bottom:1px solid #60766d; }
	.log-title { font-size:clamp(27px,3vw,48px); }
	.log figcaption > span:last-child { color:#eabf87; white-space:nowrap; }
	.log ol { margin:25px 0 0; padding:0; list-style:none; }
	.log li { position:relative; padding:0 0 20px 27px; font:400 clamp(18px,1.65vw,26px)/1.4 var(--serif); }
	.log li:not(:last-child)::before { content:''; position:absolute; left:4px; top:8px; bottom:-8px; width:1px; background:#98afa3; }
	.log li::after { content:''; position:absolute; left:0; top:5px; width:9px; height:9px; border:1px solid #ecc798; background:#122c2c; transform:rotate(45deg); }
	.log li:nth-child(2)::after { background:#ecc798; }
	.log li:last-child { padding-bottom:0; }
	.log li span { display:block; color:#c5d6c9; font:500 11px/1.65 'Inter',Arial,sans-serif; letter-spacing:.12em; text-transform:uppercase; }
	@media(prefers-reduced-motion:no-preference) {
		.copy:global(.arrived),figure:global(.arrived) { animation:arrive 650ms cubic-bezier(.2,.75,.25,1) both; }
		figure:global(.arrived) { animation-duration:850ms; }
		.log:global(.arrived) li { animation:arrive 600ms ease-out both; }
		.log:global(.arrived) li:nth-child(2) { animation-delay:120ms; }
		.log:global(.arrived) li:nth-child(3) { animation-delay:240ms; }
		.map:global(.arrived) .route { stroke-dasharray:1; animation:trace 1100ms ease-out both; }
		@keyframes trace { from { stroke-dashoffset:1; } to { stroke-dashoffset:0; } }
		@keyframes arrive { from { opacity:.65; transform:translateY(20px); } to { opacity:1; transform:none; } }
	}
	@media(max-width:720px) {
		.introduction,.spread,.reverse { grid-template-columns:minmax(0,1fr); gap:22px; }
		.introduction { padding:42px 0; }
		.reverse figure,.reverse .copy { grid-area:auto; }
		h3 { margin:10px 0 14px; }
		.portrait figcaption { gap:6px; }
		.portrait figcaption span { gap:4px; }
	}
</style>
