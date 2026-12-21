<script lang="ts">
  import SendToWhiteboard from '$lib/features/whiteboard/SendToWhiteboard.svelte';
  import EntityContextMenu from '$lib/components/EntityContextMenu.svelte';
  import { tick } from 'svelte';
  import { ChevronDown } from 'lucide-svelte';
  import { windowStore } from '$lib/os/windows-store.js';
  import {
    entities,
    entityLoadStatus,
    entitySnapshotReady
  } from '$lib/stores/entities.js';

  let { storyName = 'My story', showStories }: { storyName?: string; showStories?: () => void } = $props();
  const hasVisibleWindows = $derived($windowStore.some((window) => !window.minimized));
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

  function openApp(appId: 'wiki') {
    returnFocusKey = appId;
    windowStore.open(appId);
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

  const sections = $derived([
    {
      title: 'Cast',
      entries: $entities.filter((entity) => entity.type === 'Character')
    },
    {
      title: 'Story',
      entries: $entities
        .filter((entity) => entity.type === 'Act' || entity.type === 'Scene' || entity.type === 'Event')
    },
    {
      title: 'World and notes',
      entries: $entities
        .filter((entity) => !['Character', 'Act', 'Scene', 'Event'].includes(entity.type))
    }
  ]);
</script>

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
      <h1 class="story-name">
        <button aria-label={`Switch stories: ${storyName}`} aria-haspopup="dialog" onclick={showStories}>
          <span>{storyName}</span><ChevronDown size={24} aria-hidden="true" />
        </button>
      </h1>
      {#if $entitySnapshotReady}
		{#if $entityLoadStatus === 'error' || retrying}
          <div class="refresh-error" role="alert">
            <span>Couldn't refresh your story. Showing the saved entries.</span>
            <button bind:this={retryButton} disabled={retrying} onclick={retryEntities}>
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        {/if}
		{#if $entities.length > 0}
		<header class="index-heading">
          <h2>The story so far</h2>
          <p>{$entities.length} {$entities.length === 1 ? 'entry' : 'entries'} across your cast, structure, and world.</p>
        </header>

        <div class="index-grid">
          {#each sections as section}
            <section>
              <h2>{section.title}</h2>
              {#if section.entries.length > 0}
                <ul>
                  {#each section.entries as entity}
                    <li>
                      <button data-entity-id={entity.id} data-workspace-return={entity.id} onclick={() => openEntity(entity)}>
                        <span class="entry-name">{entity.name}</span>
                        <span class="entry-type">{entity.type}</span>
                      </button>
                    </li>
                  {/each}
                </ul>
              {:else}
                <p class="section-empty">Nothing here yet.</p>
              {/if}
            </section>
          {/each}
		</div>
		{:else}
		<div class="empty-state">
		  <h2>Start with one true thing.</h2>
		  <p>Give the story a person, a place, or a piece of the world. The shape can come later.</p>
		  <div class="empty-actions">
			<button data-workspace-return="character-editor" class="primary-action" onclick={createCharacter}>Create a character</button>
			<button data-workspace-return="wiki" class="secondary-action" onclick={() => openApp('wiki')}>Open the wiki</button>
		  </div>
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

  .desktop.locked {
    overflow: hidden;
  }

  .story-index {
    width: min(960px, calc(100% - 64px));
    margin: 0 auto;
    padding: clamp(56px, 10vh, 104px) 0 56px;
    pointer-events: auto;
  }

  .story-index.hidden {
    visibility: hidden;
    pointer-events: none;
  }

  .index-heading,
  .empty-state {
    max-width: 620px;
  }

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

  h1 {
    font-family: var(--font-display);
    font-size: clamp(30px, 4vw, 42px);
    font-weight: 600;
    line-height: 1.08;
    color: var(--color-text);
  }

  h1 button {
    display: flex; align-items: center; gap: 10px; max-width: 100%; margin-bottom: 24px;
    background: none; border: 0; border-radius: 6px; text-align: left;
    color: inherit; font: inherit; overflow-wrap: anywhere;
  }
  h1 button :global(svg) { flex: none; color: var(--color-accent); }
  h1 button:is(:hover, :focus-visible) { color: var(--color-focus); }

  .index-heading p,
  .empty-state > p {
    margin-top: 12px;
    color: var(--color-text-muted);
    font-size: 15px;
    line-height: 1.6;
  }

  .index-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 40px;
    margin-top: 52px;
  }

  section h2 {
    margin-bottom: 12px;
    font-size: 13px;
    font-weight: 600;
    color: var(--color-text);
  }

  ul {
    list-style: none;
    border-top: 1px solid var(--color-border);
  }

  li {
    border-bottom: 1px solid var(--color-border);
  }

  li button {
    width: 100%;
    min-height: 44px;
    padding: 10px 0;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    border: 0;
    background: transparent;
    color: var(--color-text);
    text-align: left;
  }

  li button:hover .entry-name {
    color: var(--color-accent);
  }

  .entry-name {
    min-width: 0;
    overflow: hidden;
    font-family: var(--font-display);
    font-size: 16px;
    line-height: 1.25;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .entry-type,
  .section-empty {
    color: var(--color-text-muted);
    font-size: 11px;
  }

  .section-empty {
    padding-top: 12px;
    border-top: 1px solid var(--color-border);
  }

  .empty-actions {
    display: flex;
    gap: 10px;
    margin-top: 24px;
  }

  .empty-actions button {
    min-height: 40px;
    padding: 0 16px;
    border-radius: 5px;
    font-size: 13px;
    font-weight: 600;
  }

  .primary-action {
    border: 1px solid var(--color-accent);
    background: var(--color-accent);
    color: var(--color-on-accent);
  }

  .secondary-action {
    border: 1px solid var(--color-border);
    background: transparent;
    color: var(--color-text);
  }

  .secondary-action:hover {
    background: var(--color-surface);
  }

  @media (max-width: 760px) {
    .story-index {
      width: min(100% - 32px, 560px);
      padding-top: 40px;
    }

    .index-grid {
      grid-template-columns: 1fr;
      gap: 28px;
      margin-top: 36px;
    }
  }
</style>
