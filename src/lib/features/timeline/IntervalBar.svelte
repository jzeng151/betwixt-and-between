<!--
  IntervalBar — atomic visual unit for the Timeline.
  Renders ONE bar as an <svg> so multi-act spans render as a single
  continuous element with vector hairlines at internal act boundaries.

  Public Props API is stable — Timeline / IntervalRow / Palette callers
  are unaffected. The parent positions the bar via inline style left/width.

  See src/lib/features/timeline/timeline-helpers.ts for the pure helpers used
  here (widthClassForBar). Internal boundary fractions are computed by the
  parent (IntervalRow) and passed in via the internalBoundaries prop —
  they account for non-uniform bar widths AND scene boundaries, which a
  helper taking only (start, end) can't express.
-->

<script lang="ts" module>
  // Module-scoped counter — shared across all IntervalBar instances so that
  // server- and client-rendered clipPath ids stay aligned across hydration.
  // Math.random / crypto.randomUUID would produce different ids on each side.
  let clipCounter = 0;
  function nextClipId(): string {
    clipCounter += 1;
    return `ib-clip-${clipCounter}`;
  }
</script>

<script lang="ts">
  import { widthClassForBar, type WidthClass } from '$lib/features/timeline/timeline-helpers.js';

  interface Props {
    /** Entity name shown on line 1 (Fraunces 13px). */
    name: string;
    /** Optional snippet shown on line 2 when the bar is wide enough. */
    note?: string | null;
    /** Full tooltip text — also goes to aria-label and SVG <title>. */
    tooltipText: string;
    /** Per-character or event color, e.g., "#c8942a". */
    color: string;
    /** The rendered width in pixels — drives the breakpoint class. */
    widthPx: number;
    heightPx?: number;
    /**
     * Fractions in (0, 1) within the bar where vertical hairlines should
     * render — the act boundaries this bar crosses. Empty for single-act bars.
     */
    internalBoundaries?: number[];
    /** Keep the event outline distinct on both light and dark tracks. */
    isEvent?: boolean;
    /** Click on an internal hairline → split the interval at that fraction. */
    onSplit?: (fraction: number, origin: Element) => void;
    /** Enter or Space on the bar selects it. */
    onActivate?: () => void;
  }

  let {
    name,
    note = null,
    tooltipText,
    color,
    widthPx,
    heightPx = 56,
    internalBoundaries = [],
    isEvent = false,
    onSplit,
    onActivate,
  }: Props = $props();

  const widthClass: WidthClass = $derived(widthClassForBar(widthPx));
  const boundaries = $derived([...internalBoundaries].sort((a, b) => a - b));
  const showName = $derived(widthClass !== 'tiny');
  const showNote = $derived(heightPx === 56 && widthClass === 'normal' && note != null && note.trim() !== '');

  const BODY_Y = $derived(heightPx === 56 ? 10 : 2);
  const BODY_H = $derived(heightPx - 2 * BODY_Y);
  const PAD_X = $derived(widthClass === 'tiny' ? 0 : widthClass === 'narrow' ? 6 : 10);

  // Unique clipPath id so multiple instances don't collide.
  const clipId = nextClipId();

  // A user-selected color can be nearly invisible on either theme. Tint the bar, not its text.
  const textColor = 'var(--color-text, #e8e0d0)';
  const nameY = $derived(showNote ? BODY_Y + 4 : BODY_Y + BODY_H / 2);
  const nameBaseline = $derived(showNote ? 'hanging' : 'middle');

  let focused = $state(false);

  function activateFromKeyboard(event: KeyboardEvent) {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    onActivate?.();
  }
</script>

<svg
  class="interval-bar"
  class:event={isEvent}
  width={widthPx}
  height={heightPx}
  style="position: absolute; top: 0; left: 0; overflow: visible;"
  aria-label={`${tooltipText} controls`}
  role="group"
>
  <!--
    No <title> child — the visible tooltip is rendered by IntervalRow's
    .bar-wrapper::before/::after pseudo-elements (matching the locked v2
    mockup). aria-label on the <svg> provides the accessible name for
    screen readers and keyboard focus.
  -->

  <defs>
    <clipPath id={clipId}>
      <rect
        x={PAD_X}
        y={BODY_Y}
        width={Math.max(0, widthPx - PAD_X * 2)}
        height={BODY_H}
      />
    </clipPath>
  </defs>

  <g
    class="bar-activate"
    role="button"
    tabindex="0"
    aria-label={tooltipText}
    onfocus={() => (focused = true)}
    onblur={() => (focused = false)}
    onkeydown={activateFromKeyboard}
    onclick={(event) => event.detail === 0 && onActivate?.()}
  >
    <rect
      x="0"
      y={BODY_Y}
      width={widthPx}
      height={BODY_H}
      rx="4"
      ry="4"
      fill={color}
      fill-opacity="0.18"
      stroke={isEvent ? `color-mix(in srgb, ${color} 38%, ${textColor})` : color}
      stroke-opacity={isEvent ? 1 : 0.5}
      stroke-width="1"
    />

  {#if showName}
    <text
      class="bar-name"
      x={PAD_X}
      y={nameY}
      fill={textColor}
      dominant-baseline={nameBaseline}
      clip-path="url(#{clipId})"
    >
      {name}
    </text>
  {/if}

  {#if showNote}
    <text
      class="bar-note"
      x={PAD_X}
      y={BODY_Y + 21}
      fill={textColor}
      fill-opacity="0.92"
      dominant-baseline="hanging"
      clip-path="url(#{clipId})"
    >
      {note}
    </text>
  {/if}

  {#if focused}
    <rect
      class="focus-ring"
      x="-2"
      y={BODY_Y - 2}
      width={widthPx + 4}
      height={BODY_H + 4}
      rx="6"
      ry="6"
      fill="none"
      stroke="var(--color-focus)"
      stroke-width="2"
    />
  {/if}
  </g>

  <!-- Split controls are siblings of the interval button so accessibility
       APIs preserve each action instead of flattening nested buttons. -->
  {#each boundaries as fraction, index (fraction)}
    {@const center = fraction * widthPx}
    {@const previousMidpoint = index > 0 ? (boundaries[index - 1] * widthPx + center) / 2 : 0}
    {@const nextMidpoint = index < boundaries.length - 1 ? (center + boundaries[index + 1] * widthPx) / 2 : widthPx}
    {@const hitLeft = Math.max(previousMidpoint, center - 12)}
    {@const hitRight = Math.min(nextMidpoint, center + 12)}
    <line class="hairline" x1={center} x2={center} y1={BODY_Y + 4} y2={BODY_Y + BODY_H - 4}
      stroke="rgba(255, 255, 255, 0.18)" stroke-width="1" pointer-events="none" />
    {#if onSplit}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <rect class="hairline-hit" role="button" tabindex="0"
        aria-label={`Split interval at ${Math.round(fraction * 100)}% of this interval`}
        x={hitLeft} y={BODY_Y} width={hitRight - hitLeft} height={BODY_H} fill="transparent"
        onclick={(e) => { e.stopPropagation(); onSplit?.(fraction, e.currentTarget); }}
        onkeydown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          onSplit?.(fraction, e.currentTarget);
        }}
      ><title>Click to split here</title></rect>
    {/if}
  {/each}
</svg>

<style>
  .interval-bar {
    cursor: pointer;
    transition: filter 0.15s ease;
  }
  .interval-bar:hover {
    filter: brightness(1.15);
  }
  .bar-activate:focus {
    outline: none;
  }
  .bar-name {
    font-family: var(--font-display, 'Fraunces', Georgia, serif);
    font-size: 14px;
    font-weight: 500;
    pointer-events: none;
  }
  .hairline,
  .hairline-hit {
    opacity: 0;
    transition: opacity 0.12s ease;
  }
  .interval-bar:hover .hairline,
  .interval-bar:hover .hairline-hit,
  .interval-bar:focus-within .hairline,
  .interval-bar:focus-within .hairline-hit,
  .hairline-hit:focus-visible {
    opacity: 1;
  }
  .hairline-hit {
    cursor: col-resize;
  }
  .hairline-hit:hover {
    fill: rgba(200, 148, 42, 0.15);
  }
  .bar-note {
    font-family: var(--font-ui, 'Inter', sans-serif);
    font-size: 11px;
    pointer-events: none;
  }
</style>
