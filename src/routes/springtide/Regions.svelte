<script lang="ts">
	import { tick } from 'svelte';
	import { PenLine, Undo2, X } from 'lucide-svelte';

	let { drawing = $bindable(false), onStart }: { drawing: boolean; onStart: () => void } = $props();
	type Point = [number, number];
	let corners = $state<Point[]>([]);
	let cursor = $state<Point>([242, 238]);
	let surface = $state<HTMLButtonElement>();
	let action = $state<HTMLButtonElement>();
	const directions: Record<string, Point> = {ArrowRight:[60,0], ArrowLeft:[-60,0], ArrowDown:[0,60], ArrowUp:[0,-60]};
	let area = $derived(corners.reduce((sum,[x,y],index) => {
		const [x2, y2] = corners[(index + 1) % corners.length];
		return sum + x * y2 - y * x2;
	}, 0));
	async function changeMode(value: boolean) {
		if (value) onStart();
		drawing = value;
		cursor = [524, 366];
		await tick();
		(value ? surface : action)?.focus({ preventScroll: true });
	}
	function cancel() {
		corners = [];
		changeMode(false);
	}
	function keydown(event: KeyboardEvent) {
		if (event.key === 'Escape') return cancel();
		const delta = directions[event.key];
		if (!delta) return;
		event.preventDefault();
		cursor = [Math.min(1330, Math.max(14,cursor[0]+delta[0])), Math.min(754,Math.max(14,cursor[1]+delta[1]))];
	}
	function point(event: MouseEvent & {currentTarget: HTMLButtonElement}) {
		const box = event.currentTarget.getBoundingClientRect();
		if (event.detail) cursor = [Math.round((event.clientX-box.left)*1344/box.width),Math.round((event.clientY-box.top)*768/box.height)];
		if (!corners.some(([x,y]) => cursor[0] === x && cursor[1] === y)) corners.push([cursor[0], cursor[1]]);
	}
</script>

<svg viewBox="0 0 1344 768" aria-hidden="true">
	{#if !drawing}
		<g>
			<path d="M48 338L267 192 465 212 562 323 548 395 609 469 566 602 340 635 147 533Z" fill="#ffdc8b" />
			<path d="M765 246L935 118 1205 189 1261 315 1106 460 948 522 811 427Z" fill="#8debd5" />
		</g>
	{/if}
	<polygon points={corners.map(p => p.join(',')).join(' ')} />
	{#if drawing}
		{#each corners as [x, y]}<circle cx={x} cy={y} r="10" />{/each}
		<circle class="cursor" cx={cursor[0]} cy={cursor[1]} r="19" />
	{/if}
</svg>
{#if drawing}
	<button class="capture" bind:this={surface} aria-label="Add a corner" aria-describedby="draw-help" onclick={point} onkeydown={keydown}></button>
{/if}
<div class="region-controls">
	{#if drawing}
		<button disabled={!area} onclick={() => changeMode(false)}>Finish region</button>
		<button aria-label="Undo corner" disabled={!corners.length} onclick={() => corners.pop()}><Undo2 size={16}/></button>
		<button aria-label="Cancel drawing" onclick={cancel}><X size={16}/></button>
	{:else}
		<button bind:this={action} onclick={() => corners.length ? cancel() : changeMode(true)}>
			<PenLine size={15}/>{corners.length ? 'Clear region' : 'Draw region'}
		</button>
	{/if}
</div>
{#if drawing}
	<span id="draw-help" aria-live="polite">{corners.length} corners. Pick at least three points on the map or use the arrow keys and Enter.</span>
{/if}

<style>
	svg, .capture { position:absolute; inset:0; width:100%; height:100%; }
	svg { pointer-events:none; }
	g { stroke:#fff4d2; stroke-width:4; fill-opacity:.25; stroke-dasharray:13 5; }
	polygon { fill:#f09077a6; stroke:#fff9dd; stroke-width:5; }
	circle { fill:var(--poppy); stroke:white; stroke-width:4; }
	.cursor { fill:none; stroke:#fff; stroke-width:6; filter:drop-shadow(0 0 3px black); }
	.capture { cursor:crosshair; z-index:2; }
	.capture:focus-visible { outline-offset:-4px; }
	.region-controls { position:absolute; top:10px; left:10px; display:flex; gap:3px; z-index:3; }
	.region-controls button { background:var(--paper); box-shadow:0 1px 8px #18251d3d; min-width:44px; border-radius:32px; font-size:14px; font-weight:600; }
	.region-controls button:first-child { padding:0 15px; }
	.region-controls button:disabled { color:#5d6a5c; background:#e4e6dc; }
	span { pointer-events:none; position:absolute; bottom:0; width:100%; background:#113e37ed; color:var(--paper); padding:8px; text-align:center; font-size:14px; line-height:1.3; z-index:3; }
	@container(max-width:450px) { .region-controls { top:4px; left:4px; } span { font-size:12px; padding:4px; } }
</style>
