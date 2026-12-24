<script lang="ts">
  import { focusTrap, isActiveFocusTrapTarget } from '$lib/actions/focus-trap.js';
  import type { Relationship } from '$lib/stores/relationships.js';
  import type { RelationshipType } from '$lib/server/db/schema.js';
  import { REL_TYPES } from '$lib/relationship-colors.js';

  interface Act {
    id: string;
    name: string;
    position: number | null;
  }

  interface Scene {
    id: string;
    name: string;
    actId: string;
    position: number;
  }

  interface Props {
    relationship: Relationship;
    acts: Act[];
    scenes?: Scene[];
    onSave: (fields: {
      type: RelationshipType;
      label: string | null;
      startActId: string | null;
      startSceneId: string | null;
      endActId: string | null;
      endSceneId: string | null;
      revealedAtPosition: number | null;
    }) => Promise<void>;
    onClose: () => void;
  }

  let { relationship, acts, scenes = [], onSave, onClose }: Props = $props();
  const titleId = $props.id();

  let editType = $state<RelationshipType>('allied_with');
  let editLabel = $state('');
  let editStartActId = $state('');
  let editStartSceneId = $state('');
  let editEndActId = $state('');
  let editEndSceneId = $state('');
  let editRevealedAtPosition = $state<number | null>(null);

  // Opening a map reloads the relationship store. An identical new object
  // must not replace an unfinished edit in a parked graph window.
  const sourceFields = ['id', 'type', 'label', 'startActId', 'startSceneId',
    'endActId', 'endSceneId', 'revealedAtPosition'] as const;
  let previous: Relationship | undefined;
  $effect(() => {
    if (previous && sourceFields.every(key => previous?.[key] === relationship[key])) return;
    previous = relationship;
    editType = relationship.type;
    editLabel = relationship.label ?? '';
    editStartActId = relationship.startActId ?? '';
    editStartSceneId = relationship.startSceneId ?? '';
    editEndActId = relationship.endActId ?? '';
    editEndSceneId = relationship.endSceneId ?? '';
    editRevealedAtPosition = relationship.revealedAtPosition;
  });

  // Scenes selectable for the chosen start/end act. A scene's parent act must
  // match its act FK (computeIntervalPositions throws otherwise), so the
  // dropdown only offers scenes of the selected act, and changing the act
  // clears the scene (see the onchange handlers below). Setting
  // start-scene === end-scene === sceneX yields the [sceneX.start, sceneX.end)
  // window — i.e. "visible only during scene X" (ADR 0006 scope model).
  const scenesForAct = (actId: string) => scenes.filter((s) => s.actId === actId);
  let startScenes = $derived(scenesForAct(editStartActId));
  let endScenes = $derived(scenesForAct(editEndActId));
  let saving = $state(false);
  let saveError = $state('');

  async function handleSave() {
    if (saving) return;
    if ((editStartActId && !editEndActId) || (!editStartActId && editEndActId)) {
      saveError = 'Set both a start and end act, or neither.';
      return;
    }
    saving = true;
    saveError = '';
    try {
      await onSave({
        type: editType,
        label: editLabel.trim() || null,
        startActId: editStartActId || null,
        // A scene only travels with its act. If no act is set the row is
        // hidden and the scene is forced null (whole-act / timeless).
        startSceneId: editStartActId ? editStartSceneId || null : null,
        endActId: editEndActId || null,
        endSceneId: editEndActId ? editEndSceneId || null : null,
        revealedAtPosition: editRevealedAtPosition
      });
    } catch (err) {
      saveError = (err as Error)?.message ?? 'Save failed';
    } finally {
      saving = false;
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Enter' || e.shiftKey || e.repeat || e.isComposing || e.defaultPrevented) return;
    if (!isActiveFocusTrapTarget(e.currentTarget) || (e.target instanceof Element && e.target.closest('button'))) return;
    e.preventDefault();
    void handleSave();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="backdrop" onclick={onClose} role="presentation"></div>

<div
  class="modal"
  role="dialog"
  aria-modal="true"
  aria-labelledby={titleId}
  tabindex="-1"
  onkeydown={onKeydown}
  use:focusTrap={{ onEscape: () => !saving && onClose() }}
>
  <h2 class="modal-title" id={titleId}>Edit relationship</h2>

  <div class="field-row">
    <label for="{titleId}-type">Type</label>
    <select id="{titleId}-type" bind:value={editType}>
      {#each REL_TYPES as t}
        <option value={t}>{t.replace(/_/g, ' ')}</option>
      {/each}
    </select>
  </div>

  <div class="field-row">
    <label for="{titleId}-label">Label</label>
    <input
      id="{titleId}-label"
      type="text"
      placeholder="Optional"
      bind:value={editLabel}
      autocomplete="off"
    />
  </div>

  {#if acts.length > 0}
    <div class="field-row">
      <label for="{titleId}-start">Starts</label>
      <select
        id="{titleId}-start"
        bind:value={editStartActId}
        onchange={() => (editStartSceneId = '')}
      >
        <option value="">Any time</option>
        {#each acts as act}
          <option value={act.id}>{act.name}</option>
        {/each}
      </select>
    </div>

    {#if editStartActId && startScenes.length > 0}
      <div class="field-row">
        <label for="{titleId}-start-scene">↳ start scene</label>
        <select id="{titleId}-start-scene" bind:value={editStartSceneId}>
          <option value="">Whole act</option>
          {#each startScenes as scene}
            <option value={scene.id}>{scene.name}</option>
          {/each}
        </select>
      </div>
    {/if}

    <div class="field-row">
      <label for="{titleId}-end">Ends</label>
      <select id="{titleId}-end" bind:value={editEndActId} onchange={() => (editEndSceneId = '')}>
        <option value="">Forever</option>
        {#each acts as act}
          <option value={act.id}>{act.name}</option>
        {/each}
      </select>
    </div>

    {#if editEndActId && endScenes.length > 0}
      <div class="field-row">
        <label for="{titleId}-end-scene">↳ end scene</label>
        <select id="{titleId}-end-scene" bind:value={editEndSceneId}>
          <option value="">Whole act</option>
          {#each endScenes as scene}
            <option value={scene.id}>{scene.name}</option>
          {/each}
        </select>
      </div>
    {/if}

    <div class="field-row">
      <label for="{titleId}-reveal">Revealed at</label>
      <select
        id="{titleId}-reveal"
        value={editRevealedAtPosition}
        onchange={(e) => {
          const v = (e.currentTarget as HTMLSelectElement).value;
          editRevealedAtPosition = v ? Number(v) : null;
        }}
      >
        <option value="">Always visible</option>
        {#each acts as act, i}
          <option value={i}>{act.name}</option>
          {#each scenesForAct(act.id) as scene}
            <option value={scene.position}>  ↳ {scene.name}</option>
          {/each}
        {/each}
      </select>
    </div>
  {/if}

  {#if saveError}
    <p class="error" role="alert">{saveError}</p>
  {/if}

  <div class="actions">
    <button onclick={onClose} disabled={saving}>Cancel</button>
    <button class="primary" onclick={handleSave} disabled={saving}>
      {saving ? 'Saving…' : 'Save'}
    </button>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    z-index: 100;
    cursor: pointer;
  }

  .modal {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 101;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 8px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
    padding: 22px 24px;
    width: min(380px, calc(100vw - 48px));
    color: var(--color-text);
    font-family: var(--font-ui);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .modal-title {
    margin: 0;
    font-family: var(--font-display, var(--font-ui));
    font-size: 17px;
    font-weight: 500;
    color: var(--color-text);
  }

  .field-row {
    display: grid;
    grid-template-columns: 90px 1fr;
    align-items: center;
    gap: 8px;
  }

  .field-row label {
    font-size: 12px;
    color: var(--color-text-muted);
    text-align: right;
  }

  .field-row select,
  .field-row input {
    background: var(--color-surface-2, var(--color-surface));
    border: 1px solid var(--color-border);
    border-radius: 4px;
    color: var(--color-text);
    font-family: var(--font-ui);
    font-size: 13px;
    padding: 4px 8px;
    width: 100%;
  }

  .error {
    margin: 0;
    font-size: 12px;
    color: var(--color-danger);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .actions button {
    padding: 6px 14px;
    border-radius: 5px;
    border: 1px solid var(--color-border);
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-ui);
    font-size: 13px;
    cursor: pointer;
  }

  .actions button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .actions button.primary {
    background: var(--color-accent);
    border-color: var(--color-accent);
    color: var(--color-on-accent);
  }
</style>
