<!--
  Palette — left sidebar for TimelineV2.

  Renders Characters and Events sections as draggable chips matching the
  locked v2 mockup. Drag uses HTML5 DnD with a custom MIME so V1 Timeline
  ignores our drags and we ignore V1's. Already-placed entities (those with
  any existing interval) get a `.placed` greyed treatment so the writer can
  see at a glance who's still missing from the timeline.
-->

<script lang="ts">
  import type { Entity } from '$lib/stores/entities.js';
  import EntryMark from '$lib/components/EntryMark.svelte';
  import { getEntityTypeColor } from '$lib/entity-type-colors.js';

  interface Props {
    characters: Entity[];
    events: Entity[];
    locations: Entity[];
    /** Set of entity ids that already have ≥1 interval on the timeline. */
    placedEntityIds: Set<string>;
    colorFor: (entity: Entity, idx: number) => string;
    /** Create handler — parent creates the event with a default name and
     *  opens the editor. Returns when the create round-trip completes. */
    onCreateEvent: () => Promise<void>;
    /** Create handler for a new Location. Same contract as onCreateEvent. */
    onCreateLocation: () => Promise<void>;
    /** Called when the user clicks (not drags) a character chip. */
    onSelect?: (id: string) => void;
  }
  let {
    characters,
    events,
    locations,
    placedEntityIds,
    colorFor,
    onCreateEvent,
    onCreateLocation,
    onSelect
  }: Props = $props();

  function setDragData(e: DragEvent, id: string) {
    // Custom MIME so V1 Timeline's text/plain drop handlers ignore our drags.
    // text/plain stays for browser DnD compat.
    e.dataTransfer!.setData('application/x-betwixt-v2-entity', id);
    e.dataTransfer!.setData('text/plain', id);
    e.dataTransfer!.effectAllowed = 'copy';
  }

  let searchQuery = $state('');
  const q = $derived(searchQuery.toLowerCase().trim());

  function filterByQuery(list: Entity[], query: string): { entity: Entity; idx: number }[] {
    const indexed = list.map((entity, idx) => ({ entity, idx }));
    return query === ''
      ? indexed
      : indexed.filter(({ entity }) => entity.name.toLowerCase().includes(query));
  }

  const filteredCharacters = $derived(filterByQuery(characters, q));
  const filteredEvents = $derived(filterByQuery(events, q));
  const filteredLocations = $derived(filterByQuery(locations, q));

  let charactersCollapsed = $state(false);

  let savingEvent = $state(false);
  async function addEventClick() {
    if (savingEvent) return;
    savingEvent = true;
    try {
      await onCreateEvent();
    } finally {
      savingEvent = false;
    }
  }

  let savingLocation = $state(false);
  async function addLocationClick() {
    if (savingLocation) return;
    savingLocation = true;
    try {
      await onCreateLocation();
    } finally {
      savingLocation = false;
    }
  }
</script>

<aside class="palette" aria-label="Timeline palette">
  <div class="palette-search">
    <input
      class="palette-search-input"
      type="search"
      placeholder="Search…"
      aria-label="Search characters and events"
      bind:value={searchQuery}
    />
  </div>

  <section class="palette-section" style="--type-color: {getEntityTypeColor('Character')}">
    <header class="palette-label">
      <span class="palette-label-text"><span class="palette-stripe" aria-hidden="true"></span>Characters</span>
      <button
        class="palette-filter"
        aria-label={charactersCollapsed ? 'none: Show characters' : 'all: Hide characters'}
        aria-expanded={!charactersCollapsed}
        onclick={() => (charactersCollapsed = !charactersCollapsed)}
      >{charactersCollapsed ? 'none' : 'all'} <span class="palette-filter-chevron" aria-hidden="true">{charactersCollapsed ? '▸' : '▾'}</span></button>
    </header>
    {#if !charactersCollapsed || q}
      {#each filteredCharacters as { entity: char, idx } (char.id)}
        <div
          class="palette-item"
          class:placed={placedEntityIds.has(char.id)}
          data-entity-id={char.id}
          draggable="true"
          role="button"
          tabindex="0"
          aria-label="Drag {char.name} onto timeline"
          ondragstart={(e) => setDragData(e, char.id)}
          onclick={() => onSelect?.(char.id)}
          onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect?.(char.id); }}
        >
          <span class="palette-portrait" style:border-color={colorFor(char, idx)}>
            <EntryMark type="Character" avatar={char.data?.avatar} />
          </span>
          <span class="palette-name">{char.name}</span>
          <span class="palette-grip" aria-hidden="true">⋮⋮</span>
        </div>
      {/each}
      {#if characters.length === 0}
        <div class="palette-empty">No characters yet.</div>
      {:else if filteredCharacters.length === 0}
        <div class="palette-empty">No matches.</div>
      {/if}
    {/if}
  </section>

  <section class="palette-section" style="--type-color: {getEntityTypeColor('Event')}">
    <header class="palette-label">
      <span class="palette-label-text"><span class="palette-stripe" aria-hidden="true"></span>Events</span>
      <button
        class="palette-add-btn"
        aria-label="Add event"
        title="Add event"
        disabled={savingEvent}
        onclick={addEventClick}
      >+</button>
    </header>
    {#each filteredEvents as { entity: ev, idx } (ev.id)}
      <div
        class="palette-item"
        class:placed={placedEntityIds.has(ev.id)}
        data-entity-id={ev.id}
        draggable="true"
        role="button"
        tabindex="0"
        aria-label="Drag {ev.name} onto timeline"
        ondragstart={(e) => setDragData(e, ev.id)}
        onclick={() => onSelect?.(ev.id)}
        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect?.(ev.id); }}
      >
        <span class="palette-dot" style="background: {colorFor(ev, idx)}" aria-hidden="true"></span>
        <span class="palette-name">{ev.name}</span>
        <span class="palette-grip" aria-hidden="true">⋮⋮</span>
      </div>
    {/each}
    {#if events.length === 0}
      <div class="palette-empty">No events yet.</div>
    {:else if filteredEvents.length === 0}
      <div class="palette-empty">No matches.</div>
    {/if}
  </section>

  <section class="palette-section" style="--type-color: {getEntityTypeColor('Location')}">
    <header class="palette-label">
      <span class="palette-label-text"><span class="palette-stripe" aria-hidden="true"></span>Locations</span>
      <button
        class="palette-add-btn"
        aria-label="Add location"
        title="Add location"
        disabled={savingLocation}
        onclick={addLocationClick}
      >+</button>
    </header>
    {#each filteredLocations as { entity: loc, idx } (loc.id)}
      <div
        class="palette-item"
        class:placed={placedEntityIds.has(loc.id)}
        data-entity-id={loc.id}
        draggable="true"
        role="button"
        tabindex="0"
        aria-label="Drag {loc.name} onto timeline"
        ondragstart={(e) => setDragData(e, loc.id)}
        onclick={() => onSelect?.(loc.id)}
        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect?.(loc.id); }}
      >
        <span class="palette-dot" style="background: {colorFor(loc, idx)}" aria-hidden="true"></span>
        <span class="palette-name">{loc.name}</span>
        <span class="palette-grip" aria-hidden="true">⋮⋮</span>
      </div>
    {/each}
    {#if locations.length === 0}
      <div class="palette-empty">No locations yet.</div>
    {:else if filteredLocations.length === 0}
      <div class="palette-empty">No matches.</div>
    {/if}
  </section>
</aside>

<style>
  .palette {
    width: 240px;
    flex-shrink: 0;
    background: var(--color-surface-2, #1c1f28);
    border-right: 1px solid var(--color-border, #2a2d35);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .palette-search {
    padding: 10px 12px 8px;
    border-bottom: 1px solid var(--color-border, #2a2d35);
  }
  .palette-search-input {
    width: 100%;
    box-sizing: border-box;
    background: var(--color-surface);
    border: 1px solid var(--color-border, #2a2d35);
    border-radius: 5px;
    color: var(--color-text, #e8e0d0);
    font-family: var(--font-ui, 'Inter', sans-serif);
    font-size: 12px;
    padding: 5px 8px;
    outline: none;
    transition: border-color 0.12s;
  }
  .palette-search-input::placeholder {
    color: var(--color-text-muted, #6b7280);
  }
  .palette-search-input:focus {
    border-color: var(--color-accent, #c8942a);
  }
  /* Remove browser default search cancel button styling inconsistencies */
  .palette-search-input::-webkit-search-cancel-button {
    opacity: 0.4;
    cursor: pointer;
  }
  .palette-section {
    padding: 18px 16px 12px;
    border-bottom: 1px solid var(--color-border, #2a2d35);
  }
  .palette-section:last-child {
    border-bottom: none;
  }
  .palette-label {
    font-size: 13px;
    font-weight: 600;
    color: var(--color-text);
    margin-bottom: 10px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .palette-label-text {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .palette-stripe {
    display: inline-block;
    width: 3px;
    height: 12px;
    border-radius: 2px;
    background: var(--type-color, var(--color-text-muted));
  }
  .palette-filter {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-size: 10px;
    color: var(--color-text-muted, #6b7280);
    text-transform: none;
    letter-spacing: 0;
    background: transparent;
    border: none;
    padding: 0;
    cursor: pointer;
    font-family: var(--font-ui, 'Inter', sans-serif);
    font-weight: 600;
  }
  .palette-filter:hover {
    color: var(--color-text, #e8e0d0);
  }
  .palette-filter-chevron {
    font-size: 14px;
  }
  .palette-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border-radius: 6px;
    margin-bottom: 4px;
    cursor: grab;
    transition: background 0.15s ease, opacity 0.15s ease;
  }
  .palette-item:active {
    cursor: grabbing;
  }
  .palette-item:hover {
    background: rgba(255, 255, 255, 0.03);
  }
  /* Already-placed entities get a subtle greyed treatment so the writer can
     see who's still missing from the timeline at a glance. They remain
     draggable (per the locked design — drag-again creates a gap). */
  .palette-item.placed .palette-name { color: var(--color-text-muted); }
  .palette-portrait { display: flex; border: 2px solid; border-radius: 50%; pointer-events: none; }
  .palette-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .palette-name {
    flex: 1;
    font-family: var(--font-display, 'Fraunces', Georgia, serif);
    font-size: 15px;
    font-weight: 400;
    color: var(--color-text, #e8e0d0);
  }
  .palette-grip {
    color: var(--color-text-muted, #6b7280);
    font-size: 15px;
    line-height: 1;
    letter-spacing: -1px;
    user-select: none;
  }
  .palette-empty {
    font-size: 12px;
    color: var(--color-text-muted, #6b7280);
    font-style: italic;
    padding: 4px 10px;
  }
  .palette-add-btn {
    background: transparent;
    border: 1px solid var(--color-border, #2a2d35);
    color: var(--color-text-muted, #6b7280);
    border-radius: 4px;
    width: 18px;
    height: 18px;
    line-height: 1;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: color 0.12s, border-color 0.12s, background 0.12s;
  }
  .palette-add-btn:hover {
    color: var(--color-accent, #c8942a);
    border-color: var(--color-accent, #c8942a);
    background: rgba(200, 148, 42, 0.08);
  }
  .palette-add-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
