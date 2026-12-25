<script lang="ts">
  import SendToWhiteboard from '$lib/features/whiteboard/SendToWhiteboard.svelte';
  import EntityContextMenu from '$lib/components/EntityContextMenu.svelte';
  import { tick } from 'svelte';
  import { Plus, Flag, MapPin, Notebook, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-svelte';
  import { windowStore } from '$lib/os/windows-store.js';
  import { getActs, getScenesByActId } from '$lib/story-structure.js';
  import EntryMark from '$lib/components/EntryMark.svelte';
  import {
    entities,
    entityLoadStatus,
    entitySnapshotReady
  } from '$lib/stores/entities.js';

  let { storyName = 'My story', showStories }: { storyName?: string; showStories?: () => void } = $props();
  const hasVisibleWindows = $derived($windowStore.some((window) => !window.minimized));
  const draft = $derived($windowStore.find(w => w.characterDraft));
  let returnFocusKey = $state<string | null>(null);
  let overviewElement: HTMLElement;
  let retryButton = $state<HTMLButtonElement>();
  let retrying = $state(false);

  async function retryEntities() {
    if (retrying) return;
    const focusOwner = retryButton;
    retrying = true;
    try {
      await entities.load();
    } catch {
      // The load status renders the error; keep the click handler settled.
    } finally {
      retrying = false;
      await tick();
      if (!hasVisibleWindows && (document.activeElement === focusOwner || document.activeElement === document.body)) {
        (retryButton?.isConnected ? retryButton : overviewElement)?.focus();
      }
    }
  }

  function openEntity(entity: (typeof $entities)[number]) {
    returnFocusKey = entity.id;
    windowStore.openForEntity(entity.id, entity.type);
  }

  function createCharacter() {
    returnFocusKey = 'character-editor';
    windowStore.openCharacterDraft();
  }

  $effect(() => {
    if (hasVisibleWindows || !returnFocusKey) return;
    const key = returnFocusKey;
    returnFocusKey = null;
    queueMicrotask(() => {
      const target = [...document.querySelectorAll<HTMLElement>('[data-workspace-return]')]
        .find((element) => element.dataset.workspaceReturn === key);
      (target ?? overviewElement)?.focus();
    });
  });

  const pageSize = 12;
  let search = $state('');
  let page = $state(0);
  const cast = $derived($entities.filter(e => e.type === 'Character').sort((a, b) => a.name.localeCompare(b.name)));
  const paged = $derived(cast.length > pageSize);
  const query = $derived(paged ? search.trim().toLowerCase() : '');
  const matches = $derived(query ? cast.filter(e => e.name.toLowerCase().includes(query)) : cast);
  const lastPage = $derived(Math.max(0, Math.ceil(matches.length / pageSize) - 1));
  const first = $derived(Math.min(page, lastPage) * pageSize);
  const acts = $derived(getActs($entities));
  const scenes = $derived(getScenesByActId($entities));
  // Keep a short outline readable in full. In a long one, expand only the acts the writer chooses.
  const compactOutline = $derived(acts.length > 6 || $entities.filter(e => e.type === 'Scene').length > 18);
  let expanded = $state<Record<string, boolean>>({});
  const unplaced = $derived.by(() => {
    const parents = new Set(acts.map(a => a.id));
    return $entities.filter(e => (e.type === 'Scene' && (!e.parentId || !parents.has(e.parentId))) ||
      (e.type === 'Act' && !parents.has(e.id)));
  });
  const events = $derived($entities.filter(e => e.type === 'Event'));
  const world = $derived($entities.filter(e => !['Character', 'Act', 'Scene', 'Event', 'Note'].includes(e.type)));
  const notes = $derived($entities.filter(e => e.type === 'Note'));
</script>

{#snippet characterAction()}
  <button class="create" class:resume={!!draft} data-workspace-return="character-editor" onclick={createCharacter}>
    {#if !draft}<Plus size={17} aria-hidden="true" />{/if}
    {draft ? 'Resume character draft' : 'Create a character'}
  </button>
{/snippet}

<SendToWhiteboard />
<EntityContextMenu />

<div class="desktop" class:locked={hasVisibleWindows}>
    <main
      class="story-index"
      class:hidden={hasVisibleWindows}
      bind:this={overviewElement}
      aria-hidden={hasVisibleWindows}
      aria-label="Story workspace overview"
      tabindex="-1"
    >
      {#if $entitySnapshotReady}
        {#if $entityLoadStatus === 'error' || retrying}
          <div class="refresh-error" role="alert">
            <span>Couldn't refresh your story. Showing the saved entries.</span>
            <button bind:this={retryButton} disabled={retrying} onclick={retryEntities}>
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        {/if}
        <header class="index-heading">
          <h1 class="story-name">
            <button aria-label={`Switch stories: ${storyName}`} aria-haspopup="dialog" onclick={showStories}>
              <span>{storyName}</span><ChevronDown size={24} aria-hidden="true" />
            </button>
          </h1>
        </header>
        {#if !$entities.length}
          <div class="first-entry">
            <h2>Who’s in your story?</h2>
            {@render characterAction()}
            <p>Starting with a place instead? You can add one in the Wiki.</p>
          </div>
        {:else}
          <div class="index-grid">
            <section aria-label="Cast">
              <h2>Cast</h2>
              {#if paged}
                <input type="search" aria-label="Search cast" placeholder="Search cast…" bind:value={search} oninput={() => page = 0} />
                <div class="pages">
                  <button aria-label="Previous characters" disabled={!first} onclick={() => page = first / pageSize - 1}>
                    <ChevronLeft size={17} aria-hidden="true" />
                  </button>
                  <small role="status">{matches.length ? `${first + 1}–${Math.min(first + pageSize, matches.length)} of ${matches.length}` : 'No matches'}</small>
                  <button aria-label="Next characters" disabled={first + pageSize >= matches.length} onclick={() => page = first / pageSize + 1}>
                    <ChevronRight size={17} aria-hidden="true" />
                  </button>
                </div>
                {@render characterAction()}
              {/if}
              {#each matches.slice(first, first + pageSize) as person (person.id)}
                <button class="person" data-entity-id={person.id} data-workspace-return={person.id} onclick={() => openEntity(person)}>
                  <EntryMark type={person.type} avatar={person.data.avatar} size={62} />
                  <span><b>{person.name}</b><small>{typeof person.data.role === 'string' && person.data.role || 'Character'}</small></span>
                </button>
              {/each}
              {#if !paged}{@render characterAction()}{/if}
            </section>
            <section aria-label="Outline">
              <h2>Outline</h2>
              {#each acts as act, i (act.id)}
                {@const children = scenes.get(act.id) ?? []}
                <div class="act-row">
                  <button class="act" data-entity-id={act.id} data-workspace-return={act.id} onclick={() => openEntity(act)}>
                    <small>Act {i + 1}</small> <b>{act.name}</b>
                  </button>
                  {#if compactOutline && children.length}
                    <button class="toggle-scenes" aria-label="Scenes in Act {i + 1}: {act.name}"
                      aria-expanded={expanded[act.id] ?? false} onclick={() => expanded[act.id] = !expanded[act.id]}>
                      {children.length} {children.length === 1 ? 'scene' : 'scenes'}
                      <ChevronRight size={15} aria-hidden="true" />
                    </button>
                  {/if}
                </div>
                {#if !compactOutline || expanded[act.id]}
                  {#each children as scene (scene.id)}
                    <button class="scene" data-entity-id={scene.id} data-workspace-return={scene.id} onclick={() => openEntity(scene)}>
                      <span class="stem" aria-hidden="true"></span>{scene.name}
                    </button>
                  {/each}
                {/if}
              {/each}
              {#each [...unplaced, ...events] as entry (entry.id)}
                <button class="event" data-entity-id={entry.id} data-workspace-return={entry.id} onclick={() => openEntity(entry)}>
                  {#if entry.type === 'Event'}<Flag size={15} aria-hidden="true" />{/if}
                  <small>{entry.type}</small> <b>{entry.name}</b>
                </button>
              {/each}
              {#if !acts.length && !unplaced.length && !events.length}<p>No scenes yet.</p>{/if}
            </section>
            <section aria-label="World and notes">
              <h2>World</h2>
              {#each world as entry (entry.id)}
                <button class="place" data-entity-id={entry.id} data-workspace-return={entry.id} onclick={() => openEntity(entry)}>
                  {#if entry.type === 'Location'}<MapPin size={18} strokeWidth={1.65} aria-hidden="true" />
                  {:else}<EntryMark type={entry.type} size={24} />{/if}
                  <b>{entry.name}</b>{#if entry.type !== 'Location'}<small>{entry.type}</small>{/if}
                </button>
              {/each}
              {#if !world.length}<p>No places yet.</p>{/if}
              {#if notes.length}
                <h2 class="notes">Notes</h2>
                {#each notes as note (note.id)}
                  <button class="note" data-entity-id={note.id} data-workspace-return={note.id} onclick={() => openEntity(note)}>
                    <Notebook size={17} aria-hidden="true" />
                    <span><b>{note.name}</b>{#if typeof note.data.body === 'string'}<small>{note.data.body}</small>{/if}</span>
                  </button>
                {/each}
              {/if}
            </section>
          </div>
        {/if}
      {:else if $entityLoadStatus === 'error' || retrying}
        <div class="empty-state" role="alert">
          <p>Couldn't load your story.</p>
          <div class="empty-actions">
            <button bind:this={retryButton} class="secondary-action" disabled={retrying} onclick={retryEntities}>
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        </div>
      {:else if $entityLoadStatus === 'idle' || $entityLoadStatus === 'loading'}
        <div class="empty-state" role="status"><p>Loading your story…</p></div>
      {/if}
    </main>
</div>

<style>
  .desktop {
    position: fixed;
    inset: 0;
    bottom: var(--taskbar-height);
    overflow: auto;
    background: var(--color-desktop);
    pointer-events: auto;
  }

  .desktop.locked { overflow: hidden; }

  .story-index {
    --line: var(--color-border);
    --mark: #ffca85;
    --number: #edb38b;
    --divider: color-mix(in srgb, var(--color-text) 12%, transparent);
    width: min(1170px, 90%);
    margin: 0 auto;
    padding: clamp(24px, 7vh, 96px) 0 48px;
  }
  :global([data-theme='light']) .story-index { --line: #c1ccbc; --mark: #196958; --number: #95432d; }
  .story-index.hidden { visibility: hidden; pointer-events: none; }
  .empty-state { max-width: 620px; }

  .refresh-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 24px;
    padding: 10px 12px;
    border: 1px solid var(--color-danger);
    color: var(--color-text);
    font-size: 12px;
  }

  .refresh-error button {
    border: 0;
    background: transparent;
    color: var(--color-accent);
    font-weight: 600;
  }

  .index-heading {
    display: flex; align-items: center; gap: clamp(16px, 2.6vw, 44px);
    margin-bottom: clamp(38px, 6.6vh, 76px);
  }
  .index-heading::before, .index-heading::after { content: ''; flex: 1; border-top: 1px solid var(--line); }
  h1 {
    min-width: 0;
    font: 400 clamp(41px, 4.45vw, 68px)/1.12 var(--font-story);
    text-align: center; overflow-wrap: anywhere; letter-spacing: -.02em;
  }
  h1 button {
    display: flex; align-items: center; gap: 10px; max-width: 100%;
    background: none; border: 0; border-radius: 8px;
    color: inherit; font: inherit; letter-spacing: inherit; overflow-wrap: anywhere;
  }
  h1 button:is(:hover, :focus-visible) { color: var(--mark); }
  h2 { font: 500 clamp(21px, 1.72vw, 26px)/1.35 var(--font-tool); letter-spacing: -.025em; }
  section h2 { margin-bottom: 10px; padding-bottom: 13px; border-bottom: 1px solid var(--line); }
  small, p { font: 450 14px/1.48 var(--font-ui); color: var(--color-text-muted); }
  b { font: 480 19px/1.35 var(--font-display); letter-spacing: -.012em; }
  .index-grid { display: grid; grid-template-columns: .94fr 1.12fr .94fr; gap: clamp(30px, 5.8vw, 94px); }
  section, button span { min-width: 0; }
  .index-grid button, .create {
    display: flex; align-items: center; gap: 13px;
    width: 100%; min-height: 44px; border: 0; background: none;
    font: inherit; color: inherit; text-align: left; overflow-wrap: anywhere;
  }
  button :global(svg) { flex: none; color: var(--mark); }
  .index-grid button:not(.create, :disabled):is(:hover, :focus-visible) { color: var(--mark); background: var(--wash); }
  .first-entry {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    min-height: 47vh; text-align: center; gap: 18px;
  }
  .first-entry h2 { font-size: clamp(23px, 2vw, 32px); }
  .first-entry p { max-width: 330px; text-wrap: balance; }
  button.create { color: var(--mark); font-size: 14px; font-weight: 620; gap: 7px; width: fit-content; max-width: 100%; }
  .person + .create { margin-top: 9px; }
  .first-entry .create, .index-grid .resume {
    padding: 11px 18px; background: var(--color-text); color: var(--color-desktop); border-radius: 8px;
  }
  .create :global(svg) { color: inherit; }
  .create:hover { text-decoration: underline; text-underline-offset: 4px; }
  .index-grid .person { padding: 12px 0; gap: 17px; }
  .person :global(.entry-mark) {
    box-shadow: 0 0 0 2px var(--color-desktop), 0 0 0 3px var(--line); margin-left: 3px;
  }
  .person small { display: block; margin-top: 3px; }
  input[type='search'] {
    width: 100%; padding: 10px; background: var(--color-surface); border: 1px solid var(--line);
    border-radius: 7px; color: inherit; font: inherit;
  }
  .pages { display: flex; justify-content: space-between; align-items: center; }
  .pages button { width: 44px; justify-content: center; }
  .pages button:disabled { opacity: .4; }
  .act b { font-size: 20px; }
  .act-row { display: flex; align-items: center; }
  .act-row:not(:first-of-type) { margin-top: 11px; padding-top: 6px; border-top: 1px solid var(--divider); }
  .act-row .act { min-width: 0; }
  .act-row .toggle-scenes { width: auto; flex: none; gap: 4px; padding-left: 6px; color: var(--mark); font-size: 13px; }
  .toggle-scenes[aria-expanded='true'] :global(svg) { transform: rotate(90deg); }
  .act small, .event small { color: var(--number); font: 600 13px var(--font-ui); flex: none; min-width: 37px; }
  .index-grid .scene { font-size: 15px; gap: 16px; padding-left: 17px; min-height: 40px; }
  .stem { width: 18px; position: relative; border-left: 1px solid var(--line); align-self: stretch; flex-shrink: 0; }
  .stem::after { content: ''; position: absolute; width: 13px; top: 50%; border-top: 1px solid var(--line); }
  .scene:not(:has(+ .scene)) .stem { align-self: start; height: 21px; }
  .index-grid .event { margin-top: 16px; gap: 8px; border-top: 1px solid var(--line); padding-top: 12px; }
  .event b { font-size: 17px; }
  .event :global(svg) { color: var(--number); }
  .index-grid .place { gap: 14px; min-height: 52px; border-bottom: 1px solid var(--divider); }
  .place b, .note b { font-size: 18px; }
  .notes { margin-top: 36px; font-size: 21px; }
  .index-grid .note { align-items: flex-start; padding: 10px 0; }
  .note :global(svg) { margin-top: 4px; }
  .note small {
    margin-top: 6px; line-height: 1.55; display: -webkit-box;
    -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
  }

  .empty-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 24px;
  }

  .empty-actions button {
    min-height: 40px;
    padding: 0 16px;
    border-radius: 8px; display: flex; align-items: center; gap: 8px;
    font-size: 14px;
    font-weight: 600;
  }

  .secondary-action {
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text);
  }

  .secondary-action:hover { background: var(--color-surface-2); }

  @media (max-width: 940px) {
    .index-grid { gap: 28px; }
    .index-grid .person { gap: 11px; }
    .person :global(.entry-mark) { width: 44px !important; height: 44px !important; }
    .person :global(.entry-mark img) { width: 100%; height: 100%; }
    b, .act b { font-size: 17px; }
    .place b { font-size: 16px; }
  }
  @media (max-width: 760px) {
    .story-index { width: min(100% - 32px, 560px); padding-top: 25px; }
    .index-heading { margin-bottom: 30px; }
    h1 { font-size: 35px; }
    .index-grid { grid-template-columns: 1fr; gap: 29px; }
    .index-grid .person { padding: 8px 0; }
    .index-grid .scene { min-height: 44px; }
    .notes { margin-top: 25px; }
    .first-entry { min-height: 56vh; }
  }
</style>
