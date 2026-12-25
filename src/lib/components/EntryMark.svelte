<script lang="ts">
  import { BookOpen, Clapperboard, Flag, MapPin, Notebook, Package, Shapes, Users } from 'lucide-svelte';
  import type { EntityType } from '$lib/server/db/schema.js';

  let { type, avatar, size = 30 }: { type: EntityType; avatar?: unknown; size?: number } = $props();
  const icons = { Character: Users, Location: MapPin, Act: BookOpen, Scene: Clapperboard,
    Event: Flag, Note: Notebook, Artifact: Shapes, Item: Package };
  const Icon = $derived(icons[type] ?? Notebook);
</script>

<span class="entry-mark" style:width="{size}px" style:height="{size}px" aria-hidden="true">
  {#if type === 'Character' && typeof avatar === 'string' && avatar.startsWith('data:image/')}
    <img alt="" src={avatar} width={size} height={size} loading="lazy" />
  {:else}
    <Icon size={Math.min(21, size * .6)} strokeWidth={1.65} />
  {/if}
</span>

<style>
  .entry-mark {
    display: inline-grid; flex: none; place-items: center; overflow: hidden; border-radius: 50%;
    color: var(--ink-accent); background: var(--wash); vertical-align: middle; pointer-events: none;
  }
  img { object-fit: cover; }
</style>
