<script lang="ts">
  import { onMount } from 'svelte';
  import './workspace.css';
  import { windowStore } from '$lib/os/windows-store.js';
  import type { PageData } from './$types.js';

  import Desktop from '$lib/os/Desktop.svelte';
  import Stories, { setCurrentStory } from '$lib/components/apps/Stories.svelte';
  import WindowManager from '$lib/os/WindowManager.svelte';
  import Taskbar from '$lib/os/Taskbar.svelte';
  import TooSmall from '$lib/os/TooSmall.svelte';
  import { entities } from '$lib/stores/entities.js';
  import { relationships } from '$lib/stores/relationships.js';

  let { data }: { data: PageData } = $props();
  const userId = $derived(data.user.id);
  const storyId = $derived(data.story.id);
  let storyName = $derived(data.story.name);
  setCurrentStory({
    get id() { return storyId; },
    get name() { return storyName; },
    set name(value) { storyName = value; }
  });
  $effect(() => windowStore.startSession(userId, storyId));

  let choosingStory = $state(false);
  function showStories() { choosingStory = true; }

  let allowSmallScreen = $state(false);
  let loaded = false;

  function loadCoreStores() {
    if (loaded) return;
    loaded = true;
    void Promise.allSettled([entities.load(), relationships.load()]);
  }

  function continueAtThisSize() {
    allowSmallScreen = true;
    try { sessionStorage.setItem('betwixt-small-screen', 'true'); } catch { /* Storage is optional. */ }
    loadCoreStores();
  }

  onMount(() => {
    try { allowSmallScreen = sessionStorage.getItem('betwixt-small-screen') === 'true'; } catch { /* Storage is optional. */ }
    const supported = window.matchMedia('(min-width: 1280px)');
    function loadIfSupported() {
      if (supported.matches || allowSmallScreen) loadCoreStores();
    }
    loadIfSupported();
    supported.addEventListener('change', loadIfSupported);
    return () => supported.removeEventListener('change', loadIfSupported);
  });
</script>

<svelte:head>
  <title>{storyName} · Betwixt &amp; Between</title>
</svelte:head>

<div class="too-small" class:small-screen-accepted={allowSmallScreen} style="display:none; height:100vh; align-items:center; justify-content:center; background:var(--color-desktop)">
  <TooSmall onContinue={continueAtThisSize} />
</div>

<div class="app-shell" class:small-screen-accepted={allowSmallScreen}>
  <Desktop {storyName} {showStories} />
  <WindowManager />
  <Taskbar {storyName} {showStories} />
  {#if choosingStory}
    <Stories onclose={() => choosingStory = false} />
  {/if}
</div>

<style>
  .app-shell {
    height: 100vh;
    width: 100vw;
    overflow: hidden;
    position: relative;
  }
</style>
