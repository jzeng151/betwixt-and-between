<script lang="ts">
	import { onMount, tick } from 'svelte';
	import {
		Maximize2,
		ChevronLeft,
		ChevronRight,
		X,
		ZoomIn,
		ZoomOut,
		Monitor,
		Smartphone,
		Columns2
	} from 'lucide-svelte';
	import { dismiss } from './dismiss';
	import Mode from './Mode.svelte';
	import Playback from './Playback.svelte';
	import mill from '$lib/assets/springtide/mill.webp';
	import bridge from '$lib/assets/springtide/bridge.webp';
	import gate from '$lib/assets/springtide/gate.webp';
	import nell from '$lib/assets/springtide/nell.webp';
	import mara from '$lib/assets/springtide/mara.webp';
	import ivo from '$lib/assets/springtide/ivo.webp';
	import compass from '$lib/assets/springtide/compass.webp';
	import millNight from '$lib/assets/springtide/dark/mill.webp';
	import bridgeNight from '$lib/assets/springtide/dark/bridge.webp';
	import gateNight from '$lib/assets/springtide/dark/gate.webp';
	let { night = $bindable() }: { night: boolean } = $props();
	const shots = {
		empty: [
			'New story',
			'Start a story',
			'Create your first character from Home or add a location in the Wiki.'
		],
		new: [
			'Character',
			'Character editor',
			'Give a character a name and a role, then choose what appears on their Timeline bar.'
		],
		resume: [
			'Draft',
			'Resume a character draft',
			'If you minimize the editor, you can reopen your draft from Home.'
		],
		home: [
			'Overview',
			'Story overview',
			'The outline groups scenes by act and lists them in story order.'
		],
		graph: [
			'Story Graph',
			'Story Graph',
			'Use “Connected only” to hide entries that have no links yet.'
		],
		bond: [
			'Timing',
			'Relationship timing',
			'Set when a relationship starts and ends, and when readers find out about it.'
		],
		wiki: [
			'Wiki',
			'Character profile in the Wiki',
			'Follow links from a character’s profile to the people and places in their story.'
		],
		time12: [
			'Act 1 · Scene 2',
			'Timeline · Act 1 · Scene 2',
			'The gold line starts at Scene 2. Two characters and one location are active.'
		],
		time21: [
			'Act 2 · Scene 1',
			'Timeline · Act 2 · Scene 1',
			'A third character becomes active. One location replaces another.'
		],
		time22: [
			'Act 2 · Scene 2',
			'Timeline · Act 2 · Scene 2',
			'An event begins and two more locations become active. All three characters stay active.'
		],
		timeEnd: [
			'Act 2 · Scene 2',
			'Timeline · End of Act 2, Scene 2',
			'Act 2 ends with three characters, three locations and one event active.'
		],
		graph12: [
			'Story Graph',
			'Story Graph · Act 1 · Scene 2',
			'Two characters and one location stand out. Inactive entries are dimmed.'
		],
		graph21: [
			'Story Graph',
			'Story Graph · Act 2 · Scene 1',
			'The character on the right lights up. The location on the left fades as the one in the middle becomes active.'
		],
		graph22: [
			'Story Graph',
			'Story Graph · Act 2 · Scene 2',
			'The event at the top left and the locations on either side light up.'
		],
		map12: [
			'World Map',
			'World Map · Act 1 · Scene 2',
			'A and B start together on the left bank. C is inactive across the river.'
		],
		map21: [
			'World Map',
			'World Map · Act 2 · Scene 1',
			'A moves onto the bridge. B stays on the left bank. C becomes active on the far bank.'
		],
		map22: [
			'World Map',
			'World Map · Act 2 · Scene 2',
			'A joins C on the far bank. B stays on the left bank.'
		],
		atlas: [
			'Map layers',
			'World Map · Layers',
			'Show or hide the grid, regions and character markers separately.'
		],
		board: [
			'Storyboard',
			'Whiteboard · Storyboard',
			'Connect a character card to an image or a sticky note with an arrow.'
		],
		character: [
			'Character details',
			'Whiteboard · Character details',
			'Open a linked card to check a character’s motivation without leaving the board.'
		]
	} as const;
	type Key = keyof typeof shots;
	const all = Object.keys(shots) as Key[];
	const phoneKeys = all.slice(0, 4);
	const frames: Key[] = ['time12', 'time21', 'time22', 'timeEnd'];
	// The fourth stop is the last visible instant of Scene 2, not the first instant of Act 3.
	const graphFrames: Key[] = ['graph12', 'graph21', 'graph22', 'graph22'];
	const mapFrames: Key[] = ['map12', 'map21', 'map22', 'map22'];
	const views = [
		{ id: 'time', name: 'Timeline', keys: frames, x: 266, y: 107, w: 769, h: 548 },
		{ id: 'graph', name: 'Story Graph', keys: graphFrames, x: 180, y: 110, w: 1060, h: 580 },
		{ id: 'map', name: 'World Map', keys: mapFrames, x: 278, y: 202, w: 882, h: 369 }
	];
	const routes = [
		'A and B start on the left bank. C is inactive across the river.',
		'A moves onto the bridge. C becomes active on the far bank.',
		'A joins C on the far bank. B stays behind.',
		'A and C remain on the far bank. B stays on the left.'
	];
	// Anchor the guide labels to the markers in the unchanged 1440 × 900 captures.
	const crossing: Partial<Record<Key, [number, number]>> = {
		map12: [516, 427],
		map21: [699, 417],
		map22: [909, 370]
	};
	const markerLetters = 'ABC';
	const markerLabel = (key: Key) => (crossing[key] ? ` ${markerLetters}` : '');
	const full = { x: 0, y: 0, w: 1440, h: 900 };
	const sceneLabels = frames.map((key) => shots[key][0]);
	let frame = $state(0);
	const spreads: {
		id: string;
		nav: string;
		label: string;
		heading: string;
		lines: string[];
		options: Key[];
	}[] = [
		{
			id: 'workspace',
			nav: 'Home',
			label: 'Home',
			heading: 'Your story index',
			lines: [
				'Home puts your cast, outline, locations and notes on one page. If you remember a note but not its title, skim the opening lines here.'
			],
			options: ['home', 'empty', 'new', 'resume']
		},
		{
			id: 'cast-tools',
			nav: 'Characters',
			label: 'Wiki & Story Graph',
			heading: 'Character relationships',
			lines: [
				'Two characters can have a history long before the reader knows about it.',
				'Give their connection a name on the Story Graph and choose the scene that reveals it. Keep the backstory in the Wiki.'
			],
			options: ['graph', 'bond', 'wiki']
		},
		{
			id: 'story-time',
			nav: 'Timeline',
			label: 'Timeline & Story Player',
			heading: 'Scene playback',
			lines: [
				'Play back the Timeline or step through one scene at a time. The Story Graph dims inactive entries. The World Map shows where you placed each character in that scene.'
			],
			options: frames
		},
		{
			id: 'atlas',
			nav: 'World Map',
			label: 'World Map',
			heading: 'Character locations',
			lines: [
				'Draw a map or import your own. Mark where characters move from scene to scene, then step back to check who was in the same place.'
			],
			options: ['atlas']
		},
		{
			id: 'notes-board',
			nav: 'Whiteboard',
			label: 'Whiteboard',
			heading: 'Scene planning',
			lines: [
				'Sketch out a scene before you decide where it fits in the outline. Arrange character cards alongside your own images and notes.',
				'To try a different version, start a second board.'
			],
			options: ['board', 'character']
		}
	];
	let selected = $state<Key[]>(spreads.map((part) => part.options[0]));
	let phone = $state(false);
	let current = $state<Key>('home'),
		split = $state(false),
		zoom = $state(false),
		showing = $state(false);
	type View = (typeof views)[number];
	let detailView = $state.raw<View | null>(null);
	let small = $derived(phone && phoneKeys.includes(current));
	let dialog: HTMLDialogElement;
	let viewer = $state<HTMLDivElement>();
	let detailButton = $state<HTMLButtonElement>();
	let compareButton = $state<HTMLButtonElement>();
	// Resolve hashed URLs at build time. Only displayed images are downloaded.
	const images = import.meta.glob<string>('/src/lib/assets/springtide/screens/*.webp', {
		eager: true,
		query: '?url',
		import: 'default'
	});
	function source(key: Key, dark: boolean, mobile = false) {
		const prefix = mobile ? 'phone-' : '';
		const theme = dark ? 'dark' : 'light';
		return images[`/src/lib/assets/springtide/screens/${prefix}${theme}-${key}.webp`];
	}
	const alt = (key: Key, dark: boolean, mobile = false) =>
		`${shots[key][1]}, ${dark ? 'dark' : 'light'} mode${mobile ? ', phone' : ''}. ${shots[key][2]}`;
	const open = async (key: Key, view: View | null = null) => {
		// The native modal restores the opener on close.
		detailView = view;
		current = key;
		zoom = false;
		split = false;
		showing = true;
		await tick();
		dialog.showModal();
	};
	export function start() {
		open('empty');
	}
	function inspect(view: View) {
		detailView = view;
		current = view.keys[frame];
		zoom = false;
	}
	function move(amount: number) {
		if (detailView) {
			frame = Math.max(0, Math.min(frames.length - 1, frame + amount));
			if (
				(frame === 0 && document.activeElement?.matches('.prev')) ||
				(frame === frames.length - 1 && document.activeElement?.matches('.next'))
			) {
				dialog.querySelector<HTMLButtonElement>('.scene-tools [aria-pressed=true]')?.focus();
			}
			inspect(detailView);
			return;
		}
		current = all[(all.indexOf(current) + amount + all.length) % all.length];
		zoom = false;
		if (!phoneKeys.includes(current) && document.activeElement?.matches('.switch'))
			compareButton?.focus();
	}
	function close() {
		// The native close event can arrive after the preview has reopened.
		if (dialog.open) return;
		detailView = null;
		showing = false;
		zoom = false;
	}
	function keys(e: KeyboardEvent) {
		if (!showing || zoom || e.altKey || e.ctrlKey || e.metaKey) return;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			e.preventDefault();
			move(e.key === 'ArrowRight' ? 1 : -1);
		}
	}
	async function magnify(e?: MouseEvent) {
		const r = e && (e.currentTarget as HTMLElement).getBoundingClientRect();
		const x = e && r ? (e.clientX - r.left) / r.width : 0.5;
		const y = e && r ? (e.clientY - r.top) / r.height : 0.5;
		zoom = !zoom;
		split = false;
		await tick();
		if (viewer)
			viewer.scrollTo(
				zoom ? viewer.scrollWidth * x - viewer.clientWidth / 2 : 0,
				zoom ? viewer.scrollHeight * y - viewer.clientHeight / 2 : 0
			);
	}
	function changeDevice() {
		phone = !phone;
		zoom = false;
	}
	function compare() {
		split = !split;
		zoom = false;
	}
	async function chooseTheme(dark: boolean) {
		night = dark;
		split = false;
		await tick();
		detailButton?.focus();
	}
	onMount(() => {
		phone = matchMedia('(max-width:515px)').matches;
		const observer = new IntersectionObserver((entries) => {
			for (const e of entries)
				if (e.isIntersecting) {
					e.target.classList.add('arrived');
					observer.unobserve(e.target);
				}
		});
		document.querySelectorAll('.leaf .arrive').forEach((el) => observer.observe(el));
		return () => observer.disconnect();
	});
</script>

<svelte:window onkeydown={keys} />
{#snippet markers(key: Key, area = full)}
	{@const a = crossing[key]}
	{#if a}
		{#each [a, [462, 416], [987, 374]] as point, i}
			<span
				class="pin"
				class:inactive={i === 2 && key === 'map12'}
				aria-hidden="true"
				style:left={`${(100 * (point[0] - area.x)) / area.w}%`}
				style:top={`${(100 * (point[1] - area.y)) / area.h}%`}>{markerLetters[i]}</span
			>
		{/each}
	{/if}
{/snippet}
{#snippet device()}
	<button
		class="tool switch"
		aria-label={phone ? 'Show desktop view' : 'Show phone view'}
		title={phone ? 'Show desktop view' : 'Show phone view'}
		onclick={changeDevice}
		>{#if phone}<Monitor size={18} />{:else}<Smartphone size={18} />{/if}</button
	>
{/snippet}
{#each spreads as part, i}
	{@const playback = part.id === 'story-time'}
	{@const key = playback ? frames[frame] : selected[i]}
	{@const mobile = i === 0 && phone}
	<section class="leaf" id={part.id} class:map={i === 3} aria-labelledby={part.id + '-title'}>
		<div class="spread" class:linked={playback} class:reverse={i === 1 || i === 4}>
			<div class="writing arrive">
				{#if i === 1}
					<div class="cast" aria-hidden="true">
						{#each [nell, mara, ivo] as face}<img
								src={face}
								alt=""
								width="420"
								height="620"
								loading="lazy"
							/>{/each}
					</div>
				{:else if i === 3}
					<img class="compass" src={compass} alt="" width="384" height="384" loading="lazy" />
				{:else}
					<img
						class="wash"
						width="1344"
						height="768"
						alt=""
						loading="lazy"
						src={i === 0
							? night
								? millNight
								: mill
							: i === 2
								? night
									? bridgeNight
									: bridge
								: night
									? gateNight
									: gate}
					/>
				{/if}
				<div>
					<p class="label">{part.label}</p>
					<h2 id={part.id + '-title'}>{part.heading}</h2>
				</div>
				<div class="lines">
					{#each part.lines as line}<p>{line}</p>{/each}
				</div>
			</div>
			<figure>
				<div class="controls">
					{#if playback}
						<Playback bind:index={frame} labels={sceneLabels} blocked={showing} />
					{:else}
						<div class="choices" role="group" aria-label={part.label}>
							{#each part.options as choice}
								{#if part.options.length > 1}<button
										aria-pressed={key === choice}
										onclick={() => (selected[i] = choice)}>{shots[choice][0]}</button
									>
								{:else}<span>{shots[choice][0]}</span>{/if}
							{/each}
						</div>
					{/if}
					<div class="tools">
						{#if !i}{@render device()}{/if}<Mode compact bind:night />
					</div>
				</div>
				{#if playback}
					<div class="synchronized">
						{#each views as view}
							{@const capture = view.keys[frame]}
							{@const label =
								view.name + (view.id === 'time' && frame === 3 ? ' · End of scene' : '')}
							<button
								class="slice"
								data-view={view.id}
								aria-haspopup="dialog"
								aria-label={`${label}${markerLabel(capture)} — enlarge ${sceneLabels[frame]}`}
								title={'Open full ' + view.name + ' screenshot'}
								onclick={() => open(capture, view)}
							>
								<span class="view-title">{label}<Maximize2 size={15} /></span>
								<span class="crop" style:aspect-ratio={`${view.w}/${view.h}`}>
									<img
										loading="lazy"
										alt={alt(capture, night)}
										width="1440"
										height="900"
										src={source(capture, night)}
										style:width={`${144000 / view.w}%`}
										style:left={`${(-100 * view.x) / view.w}%`}
										style:top={`${(-100 * view.y) / view.h}%`}
									/>
									{@render markers(capture, view)}
								</span>
							</button>
						{/each}
						<div class="change" aria-live="polite" aria-atomic="true">
							<span class="sr-only">{sceneLabels[frame]}{frame === 3 ? ' · End' : ''}.</span>
							<p>{shots[key][2]} {routes[frame]}</p>
						</div>
					</div>
				{:else}
					<button
						class="shot"
						class:mobile
						aria-haspopup="dialog"
						aria-label={'Enlarge ' + shots[key][1]}
						onclick={() => open(key)}
					>
						<img
							loading="lazy"
							alt={alt(key, night, mobile)}
							width={mobile ? 390 : 1440}
							height={mobile ? 844 : 900}
							src={source(key, night, mobile)}
						/>
					</button>
					<figcaption>
						<p aria-live="polite">{shots[key][2]}</p>
						<button
							class="expand"
							aria-label={'Enlarge ' + shots[key][1]}
							aria-haspopup="dialog"
							onclick={() => open(key)}><Maximize2 size={15} />Enlarge</button
						>
					</figcaption>
				{/if}
			</figure>
		</div>
		{#if i === 0}<nav aria-label="Workspace features">
				{#each spreads.slice(1) as next}<a class="text-link" href={'#' + next.id}>{next.nav}</a
					>{/each}
			</nav>{/if}
	</section>
{/each}
<dialog use:dismiss bind:this={dialog} aria-label="Workspace preview" onclose={close}>
	{#if showing}
		{@const backward = detailView
			? frame === 3
				? 'Start of scene'
				: 'Previous scene'
			: 'Previous view'}
		{@const forward = detailView ? (frame >= 2 ? 'End of scene' : 'Next scene') : 'Next view'}
		<div class="frame">
			<div class="toolbar" class:inspecting={detailView !== null}>
				{#if detailView}
					<div class="choices scene-tools" role="group" aria-label="Scene views">
						{#each views as view}
							<button aria-pressed={detailView.id === view.id} onclick={() => inspect(view)}
								>{view.name}</button
							>
						{/each}
					</div>
				{:else}
					<strong>{shots[current][1]}</strong>
				{/if}
				<div class="tools">
					{#if phoneKeys.includes(current)}{@render device()}{/if}
					{#if !split}<Mode compact bind:night />{/if}
					<button
						class="tool pair"
						bind:this={compareButton}
						aria-label="Compare light and dark"
						aria-pressed={split}
						title="Compare light and dark"
						onclick={compare}><Columns2 size={18} /><span>Compare</span></button
					>
					<button
						class="tool enlarge"
						aria-label={zoom ? 'Fit image' : 'Zoom in'}
						title={zoom ? 'Fit image' : 'Zoom in'}
						onclick={() => magnify()}
						>{#if zoom}<ZoomOut size={20} />{:else}<ZoomIn size={20} />{/if}</button
					>
					<button
						class="tool close"
						aria-label="Close preview"
						title="Close preview (Esc)"
						onclick={() => dialog.close()}><X size={21} /></button
					>
				</div>
			</div>
			<div class="viewport">
				<div class="viewer" class:zoom class:split class:small bind:this={viewer}>
					{#if split}
						{#each [false, true] as dark}
							<div class="half">
								<span>{dark ? 'Dark' : 'Light'}</span>
								<button
									aria-label={'View ' + (dark ? 'dark' : 'light') + ' only' + markerLabel(current)}
									onclick={() => chooseTheme(dark)}
									><img
										alt={alt(current, dark, small)}
										src={source(current, dark, small)}
									/>{@render markers(current)}</button
								>
							</div>
						{/each}
					{:else}
						<button
							class="detail"
							bind:this={detailButton}
							aria-label={(zoom ? 'Fit to window' : 'View at full size') + markerLabel(current)}
							onclick={(e) => magnify(e.detail ? e : undefined)}
						>
							<img
								draggable="false"
								alt={alt(current, night, small)}
								src={source(current, night, small)}
							/>
							{@render markers(current)}
						</button>
					{/if}
				</div>
			</div>
			<div class="pager">
				<button
					class="tool prev"
					disabled={!!detailView && frame === 0}
					aria-label={backward}
					title={backward + ' (←)'}
					onclick={() => move(-1)}><ChevronLeft size={22} /></button
				>
				<div aria-live="polite" aria-atomic="true">
					{#if detailView}<span class="sr-only">{detailView.name}.</span>{/if}
					{#if detailView}<span>{sceneLabels[frame]}{frame === 3 ? ' · End' : ''}</span>
					{:else}<span>{all.indexOf(current) + 1} / {all.length}</span>
						<b>{shots[current][1]}</b>{/if}
					<p>{shots[current][2]}</p>
				</div>
				<button
					class="tool next"
					disabled={!!detailView && frame === frames.length - 1}
					aria-label={forward}
					title={forward + ' (→)'}
					onclick={() => move(1)}><ChevronRight size={22} /></button
				>
			</div>
		</div>
	{/if}
</dialog>

<style>
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.leaf {
		margin: auto;
		width: min(91%, 1760px);
		padding: clamp(60px, 6.2vw, 132px) 0;
		border-bottom: 1px solid var(--rule);
	}
	.leaf:first-of-type {
		border: 0;
	}
	.spread {
		display: grid;
		grid-template-columns: minmax(0, 0.87fr) minmax(0, 1.78fr);
		gap: 5.4%;
		align-items: center;
	}
	.reverse {
		grid-template-columns: minmax(0, 1.78fr) minmax(0, 0.87fr);
	}
	.reverse figure {
		grid-area: 1 / 1;
	}
	.writing {
		padding-inline-start: 1.1vw;
	}
	.reverse .writing {
		padding-inline: 0 1.1vw;
	}
	.wash {
		display: block;
		width: 121%;
		height: auto;
		margin: -6% -10% -1%;
		mask-image: radial-gradient(ellipse 52% 50%, black 49%, #000e 61%, #0006 81%, transparent 100%);
	}
	.cast {
		display: flex;
		align-items: end;
		justify-content: center;
		width: 100%;
		margin: 0 auto 1.4em;
		mask-image: linear-gradient(black 75%, transparent);
	}
	.cast img {
		width: 31%;
		height: auto;
		margin-inline: -1%;
	}
	.cast img:nth-child(2) {
		width: 36%;
		z-index: 1;
	}
	.writing h2 {
		font: 453 clamp(40px, 4vw, 78px)/1.04 var(--serif);
		letter-spacing: -0.035em;
		margin: 0.23em 0 0.37em;
	}
	.lines {
		font-size: clamp(16px, 1.24vw, 23px);
		font-weight: 438;
		color: var(--text);
		line-height: 1.56;
		letter-spacing: -0.012em;
		text-wrap: pretty;
	}
	.lines p + p {
		margin-top: 0.7em;
	}
	figure {
		min-width: 0;
		max-width: 100%;
	}
	.shot {
		display: block;
		line-height: 0;
		width: 100%;
		overflow: hidden;
		border-radius: clamp(7px, 1vw, 15px);
		box-shadow:
			0 0 0 1px var(--rule),
			0 12px 32px -10px var(--halo);
		cursor: zoom-in;
	}
	.shot:hover {
		box-shadow:
			0 0 0 2px var(--accent),
			0 12px 36px -8px var(--halo);
	}
	.shot img {
		display: block;
		width: 100%;
		height: auto;
	}
	.mobile {
		width: min(100%, 320px);
		margin: auto;
	}
	figcaption,
	.controls,
	.toolbar,
	.pager {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 14px;
	}
	figcaption {
		margin-top: 9px;
		font-size: clamp(14px, 1vw, 18px);
		color: var(--muted);
		line-height: 1.4;
		min-height: 52px;
	}
	figcaption p {
		text-wrap: pretty;
		max-width: 72ch;
	}
	.expand {
		font-weight: 650;
		flex-shrink: 0;
		color: var(--pine);
	}
	.expand:hover {
		text-decoration: underline;
		text-underline-offset: 4px;
	}
	.tools {
		display: flex;
		align-items: center;
		gap: 7px;
	}
	.tool {
		height: 44px;
		min-width: 44px;
		border-radius: 40px;
		color: var(--pine);
	}
	.tool:hover,
	.tool[aria-pressed='true'] {
		background: var(--canvas);
		color: var(--accent);
	}
	.switch {
		border: 1px solid var(--rule);
	}
	.controls {
		margin-bottom: 15px;
		flex-wrap: wrap;
		gap: 8px;
	}
	@media (min-width: 921px) {
		#story-time {
			scroll-margin-top: clamp(-115px, -5.5vw, -40px);
		}
	}
	.linked {
		display: block;
		max-width: 1250px;
		margin: auto;
	}
	.linked .writing {
		display: grid;
		grid-template-columns: 21% 1fr 40%;
		align-items: center;
		gap: 3%;
		padding: 0;
		margin-bottom: 1.6em;
	}
	.linked h2 {
		margin: 0.17em 0 0;
	}
	.linked .wash {
		width: 117%;
		margin: -5% -10%;
	}
	.linked figure {
		width: min(100%, max(780px, 139svh));
		margin: auto;
	}
	.linked .controls {
		margin-bottom: 8px;
	}
	.synchronized {
		display: grid;
		grid-template-columns: 1.27fr 1fr;
		column-gap: 3%;
		grid-template-rows: auto 1fr auto;
	}
	.slice {
		display: block;
		min-width: 0;
		width: 100%;
		cursor: zoom-in;
		align-self: start;
	}
	.slice[data-view='time'] {
		grid-area: 1/1/3;
	}
	.slice[data-view='graph'] {
		grid-area: 1/2;
	}
	.slice[data-view='map'] {
		grid-area: 2/2/4;
		margin-top: 8px;
	}
	.view-title {
		display: flex;
		align-items: center;
		justify-content: space-between;
		height: 37px;
		font-weight: 660;
		color: var(--pine);
		font-size: clamp(15px, 1.15vw, 19px);
	}
	.crop {
		display: block;
		position: relative;
		width: 100%;
		overflow: hidden;
		border-radius: 8px;
		box-shadow:
			0 0 0 1px var(--rule),
			0 8px 26px -12px var(--halo);
	}
	.pin {
		position: absolute;
		display: grid;
		place-items: center;
		transform: translate(-50%, -50%);
		width: 1.35em;
		height: 1.35em;
		border: 1px solid #10272c;
		border-radius: 50%;
		font:
			800 clamp(12px, 2.7cqw, 20px)/1 'Spring DM',
			sans-serif;
		color: #10272c;
		background: #f39579;
		pointer-events: none;
		letter-spacing: normal;
	}
	.pin:nth-of-type(2) {
		background: #83d9b8;
	}
	.pin:nth-of-type(3) {
		background: #96bfeb;
	}
	.pin.inactive {
		background: #163249;
		color: white;
		border: 1px dashed white;
	}
	.crop {
		container-type: inline-size;
	}
	@container (width < 270px) {
		.crop .pin:first-of-type {
			transform: translate(-50%, -18%);
		}
		.crop .pin:nth-of-type(2) {
			transform: translate(-50%, -82%);
		}
	}
	.crop img {
		position: absolute;
		max-width: none;
		height: auto;
		display: block;
	}
	.slice:hover .view-title {
		color: var(--accent);
	}
	.slice:hover .crop {
		box-shadow: 0 0 0 2px var(--accent);
	}
	.change {
		grid-area: 3/1;
		font-size: clamp(15px, 1.17vw, 18px);
		line-height: 1.45;
		color: var(--text);
		padding-top: 13px;
		min-height: 5.3em;
		text-wrap: pretty;
	}
	.choices {
		display: flex;
		align-items: center;
		gap: clamp(13px, 1.5vw, 28px);
		flex-wrap: wrap;
		font-size: clamp(14px, 1.04vw, 20px);
		font-weight: 600;
		color: var(--muted);
	}
	.choices button {
		position: relative;
	}
	.choices button:hover {
		color: var(--pine);
	}
	.choices [aria-pressed='true'],
	.choices span {
		color: var(--accent);
	}
	.choices [aria-pressed='true']::after {
		content: '';
		position: absolute;
		inset: auto 0 1px;
		height: 2px;
		background: currentColor;
	}
	nav {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: clamp(18px, 4vw, 80px);
		margin: clamp(28px, 4vw, 60px) auto -1.5em;
		flex-wrap: wrap;
	}
	.map .spread {
		max-width: 1250px;
		margin: auto;
		display: block;
	}
	.map .writing {
		display: grid;
		grid-template-columns: 11% 1fr 39%;
		align-items: center;
		gap: 3%;
		padding: 0;
		margin-bottom: 2.4em;
	}
	.map h2 {
		max-width: 10em;
		margin: 0.18em 0 0;
	}
	.compass {
		display: block;
		width: 100%;
		height: auto;
	}
	.map figure {
		width: min(100%, max(700px, 112vh));
		margin: auto;
	}
	:global(html:has(.springtide dialog[open])) {
		overflow: hidden;
	}
	dialog {
		position: fixed;
		inset: 0;
		background: var(--panel);
		color: var(--pine);
		margin: auto;
		width: min(95vw, 1800px);
		height: 94dvh;
		max-width: 100vw;
		max-height: 100dvh;
		border: 1px solid var(--rule);
		border-radius: 18px;
		overflow: auto;
		overscroll-behavior: contain;
	}
	dialog::backdrop {
		background: #020a0dda;
		backdrop-filter: blur(5px);
	}
	.frame {
		display: grid;
		min-height: 100%;
		height: 100%;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(110px, 1fr) auto;
	}
	.viewport {
		position: relative;
		min-width: 0;
		min-height: 0;
	}
	/* The bitmap scrolls inside this ring, not with it. */
	.viewport:has(.detail:focus-visible)::after {
		content: '';
		position: absolute;
		inset: 0;
		pointer-events: none;
		z-index: 1;
		border: 3px solid ivory;
		box-shadow:
			inset 0 0 0 4px #1462ba,
			inset 0 0 0 6px ivory;
	}
	@supports selector(:has(*)) {
		.viewport .detail:focus-visible {
			outline: none !important;
			box-shadow: none;
		}
	}
	.viewer {
		position: absolute;
		inset: 0;
	}
	.detail,
	.half button {
		position: relative;
		container-type: inline-size;
	}
	.detail .pin,
	.half .pin {
		font-size: clamp(10px, 1.65cqw, 32px);
	}
	@container (width < 440px) {
		.detail .pin,
		.half .pin {
			font-size: 10px;
		}
		.detail .pin:first-of-type,
		.half .pin:first-of-type {
			transform: translate(-50%, 0);
		}
		.detail .pin:nth-of-type(2),
		.half .pin:nth-of-type(2) {
			transform: translate(-50%, -100%);
		}
		.detail .pin:nth-of-type(3),
		.half .pin:nth-of-type(3) {
			transform: translate(-50%, -100%);
		}
	}
	.half button:focus-visible {
		outline-offset: -5px;
	}
	.toolbar button:focus-visible,
	.pager button:focus-visible {
		outline-offset: -3px;
	}
	.toolbar .tool:focus-visible,
	.pager .tool:focus-visible {
		box-shadow: none;
	}
	@media (forced-colors: active) {
		.choices [aria-pressed='true']::after {
			border-bottom: 3px solid ButtonText;
		}
		.viewport:has(.detail:focus-visible)::after {
			border: 4px solid Highlight;
			outline: 2px solid Canvas;
			outline-offset: -6px;
		}
		.pair[aria-pressed='true'] {
			border: 3px double Highlight;
		}
		.pin {
			border: 1px solid ButtonText;
		}
	}
	.toolbar,
	.pager {
		padding: 9px 14px;
		gap: 6px;
	}
	.toolbar strong {
		font-size: clamp(16px, 1.3vw, 21px);
		font-weight: 640;
		padding-left: 7px;
	}
	.pair {
		font-size: 14px;
		font-weight: 620;
		padding: 0 13px;
		border: 1px solid var(--rule);
	}
	.viewer {
		display: flex;
		align-items: center;
		justify-content: center;
		container-type: size;
		min-width: 0;
		min-height: 0;
		overflow: auto;
		overscroll-behavior: contain;
		background: #070e12;
	}
	.detail,
	.half button {
		display: block;
		width: min(100cqw, 160cqh);
		height: auto;
		cursor: zoom-in;
		min-height: 0;
	}
	.detail img,
	.half img {
		display: block;
		width: 100%;
		height: auto;
		user-select: none;
	}
	.small .detail {
		width: min(100cqw, 46.2085cqh);
	}
	.viewer.zoom {
		display: block;
	}
	.zoom .detail {
		cursor: zoom-out;
		margin: auto;
		width: max(1440px, 175cqw);
	}
	.zoom.small .detail {
		width: max(490px, 75cqw);
	}
	.split {
		gap: 6px;
	}
	.half {
		color: white;
		height: 100%;
		width: calc(50% - 3px);
		display: flex;
		align-items: center;
		justify-content: center;
		flex-direction: column;
		gap: 8px;
		font-size: 14px;
	}
	.half button {
		width: min(100%, calc((100cqh - 40px) * 1.6));
	}
	.split.small .half button {
		width: min(100%, calc((100cqh - 40px) * 0.462085));
	}
	.pager {
		width: min(100%, 1030px);
		margin: auto;
		text-align: center;
		font-size: clamp(14px, 1.1vw, 18px);
	}
	.pager span:not(.sr-only) {
		font-variant-numeric: tabular-nums;
		color: var(--accent);
		margin-right: 10px;
	}
	.pager b {
		display: none;
	}
	.pager > div {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.pager .sr-only {
		margin: 0;
	}
	.pager p {
		display: inline;
		font-weight: 480;
	}
	.pager button {
		flex: none;
		border: 1px solid var(--rule);
	}
	.pager button:disabled {
		opacity: 0.4;
	}
	.scene-tools {
		column-gap: clamp(14px, 2vw, 32px);
		padding: 0 5px;
	}
	@media (max-width: 690px) {
		.inspecting {
			flex-direction: column-reverse;
			gap: 0;
			padding-block: 3px;
		}
	}
	@media (max-height: 460px) and (min-width: 580px) {
		.toolbar.inspecting {
			flex-direction: row;
			justify-content: space-around;
		}
		.toolbar.inspecting .tools {
			width: auto;
		}
	}
	@media (max-aspect-ratio: 6/5) {
		.split:not(.small) {
			flex-direction: column;
		}
		.split:not(.small) .half {
			width: 100%;
			height: calc(50% - 4px);
		}
		.split:not(.small) .half button {
			width: min(100%, calc((50cqh - 38px) * 1.6));
		}
	}
	@media (max-width: 1080px) {
		.spread,
		.reverse {
			gap: 4%;
		}
		.writing,
		.reverse .writing {
			padding: 0;
		}
		.writing h2 {
			font-size: 3.9vw;
		}
		.choices {
			gap: 14px;
			font-size: 14px;
		}
		.map .writing {
			margin-bottom: 1.5em;
		}
	}
	@media (max-width: 920px) {
		.leaf {
			width: min(90%, 760px);
			padding: 54px 0;
		}
		.spread,
		.reverse {
			display: block;
		}
		.writing,
		.map .writing {
			display: block;
			text-align: center;
			margin: 0 auto 1.5em;
			max-width: 580px;
		}
		.wash {
			width: min(100%, 380px);
			margin: -12px auto 0;
		}
		.cast {
			max-width: 320px;
			margin-bottom: 1em;
		}
		.writing h2,
		.map h2 {
			font-size: clamp(35px, 6.7vw, 54px);
			margin: 0.22em auto 0.35em;
			max-width: 100%;
		}
		.lines {
			font-size: clamp(16px, 2.15vw, 19px);
			max-width: 52ch;
			margin: auto;
		}
		.compass {
			width: 102px;
			margin: 0 auto 1em;
		}
		.toolbar strong {
			font-size: 15px;
		}
		.pair span {
			display: none;
		}
		.pair {
			padding: 0;
		}
		.linked .writing {
			display: block;
		}
		.linked .wash {
			width: min(100%, 320px);
			margin: -12px auto 0;
		}
		.linked h2 {
			margin: 0.2em 0 0.35em;
		}
		.change {
			font-size: 14px;
			min-height: 6.8em;
		}
	}
	@media (max-width: 690px) {
		.toolbar strong {
			display: none;
		}
		.toolbar {
			justify-content: center;
			padding: 7px 3px;
		}
		.toolbar .tools {
			width: 100%;
			justify-content: space-evenly;
			gap: 1px;
		}
		.pager b {
			display: inline;
			font-weight: 620;
		}
		.pager p {
			display: block;
			margin-top: 3px;
			font-size: 13px;
		}
		.pager {
			padding: 9px 5px;
		}
		dialog {
			width: 97vw;
			height: 96dvh;
		}
		.controls {
			justify-content: center;
			flex-direction: column-reverse;
			gap: 5px;
			margin-bottom: 13px;
		}
		.choices {
			gap: clamp(10px, 3vw, 18px);
			justify-content: center;
		}
		.controls .tools {
			gap: 14px;
		}
		.map .choices {
			display: none;
		}
		.linked .controls {
			flex-direction: row;
			margin-bottom: 3px;
			justify-content: space-between;
		}
		nav {
			column-gap: 20px;
			row-gap: 0;
			font-size: 15px;
		}
		figcaption {
			display: block;
			text-align: center;
			font-size: 14px;
			margin-top: 14px;
		}
	}
	@media (max-width: 500px) {
		.synchronized {
			display: flex;
			flex-direction: column;
			align-items: center;
		}
		.slice {
			width: min(100%, max(225px, calc(59svh - 99px)));
			align-self: center;
		}
		.slice[data-view='map'] {
			margin: 0;
		}
		.view-title {
			height: 32px;
			font-size: 14px;
		}
		.change {
			min-height: 6.9em;
		}
		.linked .controls {
			justify-content: center;
			flex-direction: column-reverse;
			gap: 2px;
		}
	}
	@media (min-width: 501px) and (max-height: 530px) {
		.linked figure {
			max-width: max(485px, calc(225svh - 376px));
		}
		.linked .controls {
			margin-bottom: 0;
		}
		.view-title {
			height: 28px;
			font-size: 14px;
		}
		.slice[data-view='map'] {
			margin: 0;
		}
		.change {
			font-size: 14px;
		}
	}
	@media (max-width: 390px) {
		.choices {
			font-size: 13px;
			gap: 10px;
		}
		.map h2,
		.writing h2 {
			font-size: 34px;
		}
		.pager span {
			margin-right: 2px;
		}
	}
	@media (max-height: 520px) {
		dialog {
			width: 99vw;
			height: 99dvh;
		}
		.frame {
			grid-template-rows: auto minmax(76px, 1fr) auto;
		}
		.toolbar {
			padding-block: 2px;
		}
		.pager {
			padding-block: 4px;
			gap: 4px;
			line-height: 1.3;
		}
		.pager p {
			margin-top: 2px;
		}
		.viewer.split:not(.small) {
			flex-direction: row;
		}
		.viewer.split:not(.small) .half {
			height: 100%;
			width: calc(50% - 3px);
		}
		.viewer.split:not(.small) .half button {
			width: min(100%, calc((100cqh - 40px) * 1.6));
		}
	}
</style>