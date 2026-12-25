<script lang="ts">
	import { onMount } from 'svelte';
	import { Pause, Play } from 'lucide-svelte';
	import branch from '$lib/assets/springtide/branch.webp';

	let paused = $state(true);
	let ready = $state(false);
	let visible = $state(false);
	let canvas: HTMLCanvasElement;
	let time = 0;

	onMount(() => {
		const media = matchMedia('(prefers-reduced-motion: reduce)');
		const followSystem = () => paused = media.matches;
		followSystem();
		media.addEventListener('change', followSystem);
		const observer = new IntersectionObserver(([entry]) => visible = entry.isIntersecting);
		observer.observe(canvas);
		ready = true;
		return () => {
			media.removeEventListener('change', followSystem);
			observer.disconnect();
		};
	});

	$effect(() => {
		if (!ready || !visible || paused) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const petal = new Path2D('M-1 0Q-.25 -.97 .88 -.33L.65 -.02L.96 .11Q.22 .92 -1 0');
		let w = 0, h = 0, frame = 0, previous = 0;
		const fit = () => {
			w = canvas.clientWidth;
			h = canvas.clientHeight;
			const scale = Math.min(1.5, devicePixelRatio);
			canvas.width = w * scale;
			canvas.height = h * scale;
			ctx.setTransform(scale, 0, 0, scale, 0, 0);
		};
		fit();
		const resize = new ResizeObserver(fit);
		resize.observe(canvas);
		function draw(now: number) {
			if (!ctx) return;
			if (previous) time += Math.min(now - previous, 60) / 1000;
			previous = now;
			ctx.clearRect(0, 0, w, h);
			for (let i = 0; i < (w < 640 ? 23 : 43); i++) {
				const progress = (i * .617 + time / (9 + i % 11)) % 1;
				const phase = i * 3.7 + time * (1.05 + i % 6 / 5);
				const drift = .03 + (i * .173) % .23 + progress * .26 + Math.sin(phase * .73) * .055;
				const x = i % 2 ? drift : 1 - drift;
				const y = .04 + (i % 5) * .027 + progress + Math.cos(phase) * .016;
				const radius = (3.4 + (i * 7) % 9) * Math.min(1.1, w / 1400 + .34);
				ctx.save();
				ctx.translate(x * w, y * h);
				ctx.rotate(phase * .61 + Math.sin(phase));
				ctx.scale(radius, radius * (.12 + .8 * Math.abs(Math.cos(phase * 1.16))));
				const overType = y < .65 && x > (w < 750 ? .11 : .22) && x < (w < 750 ? .89 : .62);
				ctx.globalAlpha = Math.min(1, progress * 12) * (overType ? .12 : .83);
				ctx.fillStyle = Math.cos(phase * 1.16) > 0 ? '#ffbbb6' : '#f28f92';
				ctx.fill(petal);
				ctx.restore();
			}
			frame = requestAnimationFrame(draw);
		}
		frame = requestAnimationFrame(draw);
		return () => { cancelAnimationFrame(frame); resize.disconnect(); };
	});
</script>

<div class="bough" class:moving={visible && !paused}><img src={branch} width="815" height="575" alt="" /></div>
<canvas aria-hidden="true" bind:this={canvas}></canvas>
{#if ready}
	<button class="motion" aria-label={paused ? 'Play petals' : 'Pause petals'} onclick={() => paused = !paused}>
		{#if paused}<Play size={16} />{:else}<Pause size={16} />{/if}
	</button>
{/if}

<style>
	.bough { position:absolute; top:-2.6%; left:-1.2%; width:33%; transform-origin:0 56%; animation:sway 8.6s ease-in-out infinite alternate paused; pointer-events:none; }
	.bough img { display:block; width:100%; height:auto; transform-origin:0 55%; animation:quiver 3.9s ease-in-out infinite alternate paused; }
	.moving, .moving img { animation-play-state:running; }
	@keyframes sway { 0% { transform:rotate(-1.4deg) } 38% { transform:rotate(1.5deg) } 68% { transform:rotate(.65deg) } 100% { transform:rotate(2.1deg) } }
	@keyframes quiver { 0%,100% { transform:skewY(-.44deg) } 65% { transform:skewY(.75deg) } }
	@media(max-width:850px) { .bough { width:30%; } }
	@media(max-aspect-ratio:4/5) { .bough { width:45%; left:-9%; top:-2%; } }
	@media(max-width:620px) and (max-height:765px) { .bough { width:38%; left:-12%; top:-3%; } }
	canvas { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
	button.motion { position:absolute; bottom:18px; right:18px; z-index:2; width:44px; height:44px; border:1px solid #ffffff80; border-radius:50%; background:#123d34db; color:white; }
	button.motion:hover { background:#0e362f; }
</style>
