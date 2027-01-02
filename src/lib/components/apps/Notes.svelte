<script lang="ts">
  import { notesStore, noteFolders, noteEntries, type FolderPreview, type NoteEntry } from '$lib/stores/notes.js';
  import { onMount, onDestroy, tick } from 'svelte';
  import { focusTrap } from '$lib/actions/focus-trap.js';
  import ContextMenu from '$lib/os/ContextMenu.svelte';
  import { windowStore } from '$lib/os/windows-store.js';
  import { sendReferenceToBoard } from '$lib/features/whiteboard/send-to-board.js';

  let { entryId = null }: { entryId?: string | null } = $props();

  let selectedFolderId = $state<string | null>(null);
  let selectedEntryId = $state<string | null>(null);
  const deletingNote = $derived(selectedEntryId !== null && notesStore.deletingNotes.has(selectedEntryId));
  const draft = $derived(selectedEntryId ? notesStore.drafts.get(selectedEntryId) : undefined);
  let typedTitle = $state<string | null>(null);
  const saveState = notesStore.saveState;
  const listStatus = notesStore.listStatus;
  let loadError = $state(false);
  let loadRequest = 0;
  let navigation = 0;

  // Tweak 1: New folder dialog
  let showNewFolderDialog = $state(false);
  let newFolderName = $state('');
  let creatingFolder = $state(false);
  let creatingEntry = $state(false);
  let bodyInput = $state<HTMLTextAreaElement>();
  let folderCreateError = $state(false);
  let entryCreateError = $state(false);

  // Tweak 2: Context menu
  let contextMenu = $state<{ folderId: string; x: number; y: number } | null>(null);
  let confirmDeleteEntryId = $state<string | null>(null);
  let deletingEntry = $state(false);
  let deleteError = $state(false);
  let confirmDeleteFolderId = $state<string | null>(null);
  let preview = $state.raw<FolderPreview | null>(null);
  let countError = $state('');
  let countRequest = 0;
  let deletingFolder = $state(false);

  // Tweak 4: Inline rename
  let renamingFolderId = $state<string | null>(null);
  let renameDraft = $state('');

  const folderEntries = $derived(
    selectedFolderId
      ? $noteEntries.filter((e: NoteEntry) => e.folderId === selectedFolderId)
      : []
  );

  const selectedEntry = $derived(
    selectedEntryId ? $noteEntries.find((e: NoteEntry) => e.id === selectedEntryId) ?? null : null
  );

  const conflict = $derived(selectedEntry && notesStore.conflicts(selectedEntry));
  const otherConflict = $derived($noteEntries.find((entry) => notesStore.drafts.get(entry.id)?.deleted || notesStore.conflicts(entry)));
  const failedNotes = $derived($noteEntries.flatMap(entry => {
    const failed = notesStore.failedDraft(entry.id);
    if (!failed) return [];
    const field = failed.name === undefined ? 'body' : failed.body === undefined ? 'title' : 'title and body';
    return [{ entry, field }];
  }));
  let resolutionError = $state('');

  // The other field can move under a second tap, which can also have detail=1.
  let lastChoiceAt = -Infinity;
  function choose(event: MouseEvent, choice: 'draft' | 'saved', field: 'name' | 'body') {
    if (event.timeStamp - lastChoiceAt < 500) return;
    lastChoiceAt = event.timeStamp;
    void resolve(choice, field);
  }

  async function resolve(choice: 'draft' | 'saved' | 'copy' | 'discard', field?: 'name' | 'body') {
    const entry = selectedEntry;
    if (!entry) return;
    resolutionError = '';
    try {
      if (choice === 'draft' || choice === 'saved') {
        if (field) await notesStore.resolveConflict(entry, choice, field);
        return;
      }
      const created = await notesStore.recoverDraft(entry, choice === 'copy');
      if (selectedEntryId !== entry.id || notesStore.drafts.has(entry.id)) return;
      if (created) {
        selectedFolderId = created.folderId;
        selectEntry(created.id);
      } else {
        selectedEntryId = null;
      }
    } catch {
      if (selectedEntryId === entry.id) resolutionError = choice === 'copy'
        ? "Couldn't save a new note. Your draft is here. Try again."
        : "Couldn't check the saved note. Your draft is here. Try again.";
    }
  }

  $effect(() => {
    if (!entryId) return;
    const entry = $noteEntries.find((note) => note.id === entryId);
    if (!entry) return;
    selectedFolderId = entry.folderId;
    selectEntry(entry.id);
    windowStore.setEntityId('notes', null);
  });

  const selectedFolderName = $derived(
    selectedFolderId ? $noteFolders.find((f) => f.id === selectedFolderId)?.name ?? '' : ''
  );

  const viewMode = $derived<'empty' | 'entries-list' | 'editor'>(
    selectedEntryId ? 'editor' : selectedFolderId ? 'entries-list' : 'empty'
  );

  // ── Context menu items ──────────────────────────────────────────────────
  const contextMenuItems = $derived.by(() => {
    if (!contextMenu) return [];
    const id = contextMenu.folderId;
    return [
      { label: 'Open', onSelect: () => selectFolder(id) },
      {
        label: 'New Note...',
        onSelect: async () => {
          const opener = document.activeElement;
          if (await selectFolder(id)) await addEntryInFolder(id, opener);
        }
      },
      {
        label: 'Rename',
        onSelect: () => {
          const folder = $noteFolders.find((f) => f.id === id);
          if (folder) {
            renameDraft = folder.name;
            renamingFolderId = id;
          }
        }
      },
      { label: 'Delete', onSelect: () => countFolder(id) }
    ];
  });

  // ── Helpers ─────────────────────────────────────────────────────────────

  function editField(field: 'name' | 'body', value: string) {
    if (field === 'name') typedTitle = value;
    if (selectedEntryId) notesStore.editDraft(selectedEntryId, { [field]: value });
  }

  async function selectFolder(id: string | null): Promise<boolean> {
    const action = ++navigation;
    if (selectedEntryId && !await notesStore.flushDrafts(selectedEntryId)) return false;
    if (action !== navigation) return false;
    confirmDeleteEntryId = null;
    selectedFolderId = id;
    selectedEntryId = null;
    renamingFolderId = null;
    if (!id) return true;
    const request = ++loadRequest;
    try {
      await notesStore.loadEntries(id);
      if (request === loadRequest) loadError = false;
      return action === navigation;
    } catch {
      if (request === loadRequest) loadError = true;
      return false;
    }
  }

  function selectEntry(id: string) {
    ++navigation;
    if (selectedEntryId !== id) lastChoiceAt = -Infinity;
    typedTitle = null;
    resolutionError = '';
    confirmDeleteEntryId = null;
    selectedEntryId = id;
  }

  // Tweak 1: New folder dialog
  function openNewFolderDialog() {
    newFolderName = '';
    folderCreateError = false;
    showNewFolderDialog = true;
  }

  async function confirmNewFolder() {
    const name = newFolderName.trim();
    if (!name || creatingFolder) return;
    creatingFolder = true;
    folderCreateError = false;
    try {
      if (selectedEntryId && !await notesStore.flushDrafts(selectedEntryId)) {
        folderCreateError = true;
        return;
      }
      const folder = await notesStore.createFolder(name);
      showNewFolderDialog = false;
      newFolderName = '';
      void selectFolder(folder.id);
    } catch {
      folderCreateError = true;
    } finally {
      creatingFolder = false;
    }
  }

  function cancelNewFolder() {
    if (creatingFolder) return;
    showNewFolderDialog = false;
    newFolderName = '';
  }

  function handleNewFolderKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') confirmNewFolder();
  }

  // Entries
  async function addEntryInFolder(folderId: string, opener = document.activeElement) {
    if (folderId !== selectedFolderId || creatingEntry) return;
    const action = navigation;
    creatingEntry = true;
    entryCreateError = false;
    try {
      const entry = await notesStore.createEntry('Untitled', folderId);
      if (action === navigation && folderId === selectedFolderId && !selectedEntryId &&
          folderEntries.some(row => row.id === entry.id)) {
        selectEntry(entry.id);
        await tick();
        const focus = document.activeElement;
        if (selectedEntryId === entry.id && !showNewFolderDialog && (focus === opener || focus === document.body)) {
          bodyInput?.focus();
        }
      }
    } catch {
      entryCreateError = true;
    } finally {
      creatingEntry = false;
    }
  }

  async function removeEntry(id: string) {
    if (deletingEntry) return;
    deletingEntry = true;
    deleteError = false;
    try {
      await notesStore.deleteEntry(id);
      confirmDeleteEntryId = null;
      if (selectedEntryId === id) selectedEntryId = null;
    } catch {
      deleteError = true;
    } finally {
      deletingEntry = false;
    }
  }

  async function countFolder(id: string) {
    if (deletingFolder) return;
    const request = ++countRequest;
    confirmDeleteFolderId = id;
    preview = null;
    countError = '';
    try {
      const result = await notesStore.previewFolder(id);
      if (request === countRequest) preview = result;
    } catch {
      if (request === countRequest) countError = "Couldn't count the notes.";
    }
  }

  async function removeFolder(id: string) {
    const pending = notesStore.uncertainDeletes.get(id);
    if (deletingFolder || (!pending && (!preview || confirmDeleteFolderId !== id))) return;
    deletingFolder = true;
    try {
      const result = await notesStore.deleteFolder(id, pending ?? preview ?? undefined);
      if (result !== 'deleted') {
        confirmDeleteFolderId = id;
        countError = result === 'changed' ? 'Folder contents changed. Check the count again.'
          : "Couldn't delete the folder. Check the count before trying again.";
      } else confirmDeleteFolderId = null;
      if (selectedEntryId && !selectedEntry) selectedEntryId = null;
      if (selectedEntry) selectedFolderId = selectedEntry.folderId;
      else if (!$noteFolders.some(folder => folder.id === selectedFolderId)) selectedFolderId = null;
    } catch {
      // Keep the check available even if the folder disappeared from the sidebar.
      confirmDeleteFolderId = null;
    } finally {
      deletingFolder = false;
      preview = null;
    }
  }

  // Tweak 2: Context menu
  function onFolderContextMenu(e: MouseEvent, folderId: string) {
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    e.preventDefault();
    contextMenu = { folderId, x: e.clientX, y: e.clientY };
  }

  function handleRenameKeydown(e: KeyboardEvent, folderId: string) {
    if (e.key === 'Enter') {
      commitRename(folderId);
    } else if (e.key === 'Escape') {
      renamingFolderId = null;
    }
  }

  function commitRename(folderId: string) {
    // Removing the input after Escape or Enter can also fire blur.
    if (renamingFolderId !== folderId) return;
    const name = renameDraft.trim();
    if (name) {
      notesStore.renameFolder(folderId, name);
    }
    renamingFolderId = null;
  }

  async function loadNotes() {
    const request = ++loadRequest;
    try {
      await Promise.all([notesStore.loadFolders(), notesStore.loadEntries()]);
      if (request === loadRequest) loadError = false;
    } catch {
      if (request === loadRequest) loadError = true;
    }
  }

  onMount(() => notesStore.entryRevision.subscribe(() => { void loadNotes(); }));
  onDestroy(() => { ++navigation; ++loadRequest; void notesStore.flushDrafts(); });
</script>

<div class="notes-app">
  <!-- Sidebar: folders only -->
  <div class="sidebar">
    <div class="sidebar-header">
      <span class="sidebar-title">Folders</span>
      <button class="icon-btn" onclick={openNewFolderDialog} title="New folder">+</button>
    </div>
    <div class="folder-list">
      {#each $noteFolders as folder (folder.id)}
        <div
          class="folder-item"
          class:selected={selectedFolderId === folder.id}
          role="button"
          tabindex="0"
          onclick={() => { if (renamingFolderId !== folder.id) void selectFolder(folder.id); }}
          onkeydown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); void selectFolder(folder.id); } }}
          oncontextmenu={(e) => onFolderContextMenu(e, folder.id)}
        >
          {#if renamingFolderId === folder.id}
            <input
              class="rename-input"
              type="text"
              bind:value={renameDraft}
              onkeydown={(e) => handleRenameKeydown(e, folder.id)}
              onblur={() => commitRename(folder.id)}
            />
          {:else}
            <span class="folder-name">{folder.name}</span>
          {/if}
        </div>
        {#if confirmDeleteFolderId === folder.id}
          <div class="confirm-delete-bar">
            <div role="status">
              {#if countError}
                <span>{countError}</span> <button onclick={() => countFolder(folder.id)}>Try again</button>
              {:else if preview}
                <span>Delete "{folder.name}" and the {preview.notes.length} {preview.notes.length === 1 ? 'note' : 'notes'} inside?</span>
                {#if preview.folders.length}Subfolders also deleted: {preview.folders.length}.{/if}
                {#if preview.others.length}Other items also deleted: {preview.others.length}.{/if}
              {:else}Counting notes…{/if}
            </div>
            <div class="confirm-delete-actions">
              <button class="confirm-btn cancel" disabled={deletingFolder} onclick={() => (confirmDeleteFolderId = null)}>Cancel</button>
              <button class="confirm-btn delete" disabled={!preview || deletingFolder} onclick={() => removeFolder(folder.id)}>Delete</button>
            </div>
          </div>
        {/if}
      {/each}
    </div>
  </div>

  <!-- Content area: entries list or editor -->
  <div class="content" data-entity-id={selectedEntryId ?? undefined}>
    {#if loadError || $listStatus === 'error'}
      <div role="alert">Couldn't load notes. <button onclick={loadNotes}>Retry loading</button></div>
    {/if}
    {#if entryCreateError}
      <div role="alert">Couldn't create the note. Check the folder and try again.</div>
    {/if}
    <div class="save-status" role="status">
      {#if notesStore.uncertainDeletes.size}
        {#each notesStore.uncertainDeletes.keys() as id (id)}
          <span>We don't know whether "{$noteFolders.find(f => f.id === id)?.name ?? 'this folder'}" was deleted. Your text is kept as unsaved.</span>
          <button disabled={deletingFolder} onclick={() => removeFolder(id)}>Check again</button>
        {/each}
      {:else if deletingNote}
        Deleting folder… This note is read-only.
      {:else if draft?.deleted}
        This note was deleted. Copy your draft, save it as a new note, or discard it.
      {:else if conflict}
        This note changed elsewhere. Choose which version to keep{conflict.name && conflict.body ? ' for each field' : ''}.
      {:else if otherConflict}
        <button onclick={() => {
          if (!otherConflict) return;
          selectedFolderId = otherConflict.folderId;
          selectEntry(otherConflict.id);
        }}>{notesStore.drafts.get(otherConflict.id)?.deleted ? 'Recover draft of' : 'Review changes to'} {otherConflict.name}</button>
      {:else if $saveState === 'saving'}Saving...
      {:else if $saveState === 'unsaved'}Unsaved changes
      {:else if $saveState === 'saved'}Saved{/if}
      {#each failedNotes as { entry, field } (entry.id)}
        <div>Couldn't save the {field} of “{entry.name || 'Untitled note'}”. Your draft is kept in this session.
          <button onclick={() => notesStore.flushDrafts(entry.id)}>Retry saving</button>
        </div>
      {/each}
    </div>
    {#if viewMode === 'editor' && selectedEntry}
      {#if resolutionError}<div role="alert">{resolutionError}</div>{/if}
      <div class="entry-actions">
        {#if draft?.deleted}
          <button disabled={draft.copying} onclick={() => resolve('copy')}>Save as new note</button>
          <button disabled={draft.copying} onclick={() => resolve('discard')}>Discard draft</button>
        {:else}
          <button onclick={() => selectFolder(selectedFolderId)}>Back to notes</button>
          <button onclick={() => selectedEntry && sendReferenceToBoard({ kind: 'entity', id: selectedEntry.id }, selectedEntry.name)}>Send to whiteboard…</button>
        {/if}
      </div>
      <!-- The server trims names. Keep a space typed before an autosave pause. -->
      <input
        class="entry-title"
        aria-label={conflict?.name ? 'My draft title' : 'Entry title'}
        readonly={deletingNote || draft?.copying}
        type="text"
        value={draft?.name ?? (typedTitle?.trim() === selectedEntry.name ? typedTitle : selectedEntry.name)}
        onblur={() => (typedTitle = null)}
        oninput={(event) => editField('name', event.currentTarget.value)}
        placeholder="Entry title"
      />
      {#snippet choices(field: 'name' | 'body')}
        {@const suffix = conflict?.name && conflict.body ? (field === 'name' ? ' for title' : ' for body') : ''}
        <div class="entry-actions">
          <button onclick={event => choose(event, 'saved', field)}>Use saved text{suffix}</button>
          <button onclick={event => choose(event, 'draft', field)}>Save my draft{suffix}</button>
        </div>
      {/snippet}
      {#if conflict?.name}
        <label class="saved-text">Saved title
          <input readonly value={selectedEntry.name} />
        </label>
        {@render choices('name')}
      {/if}
      {#if conflict?.body}
        <label class="saved-text">Saved text
          <textarea readonly value={selectedEntry.body}></textarea>
        </label>
        {@render choices('body')}
      {/if}
      <textarea
        aria-label={conflict?.body ? 'My draft' : 'Note body'}
        class="entry-body"
        readonly={deletingNote || draft?.copying}
        bind:this={bodyInput}
        value={draft?.body ?? selectedEntry.body}
        oninput={(event) => editField('body', event.currentTarget.value)}
        placeholder="Start writing..."
      ></textarea>
    {:else if viewMode === 'entries-list'}
      <div class="entries-list-header">
        <span class="entries-list-title">{selectedFolderName}</span>
        <button class="icon-btn" onclick={() => selectedFolderId && addEntryInFolder(selectedFolderId)} title="New note" disabled={creatingEntry}>+</button>
      </div>
      <div class="content-entry-list">
        {#each folderEntries as entry (entry.id)}
          <div
            class="content-entry-item"
            data-entity-id={entry.id}
          >
            <button
              id={`note-name-${entry.id}`}
              class="content-entry-name"
              disabled={deletingEntry && confirmDeleteEntryId === entry.id}
              onclick={() => selectEntry(entry.id)}
            >{entry.name}</button>
            <button
              class="icon-btn small"
              title="Delete entry"
              aria-label="Delete entry"
              aria-describedby={`note-name-${entry.id}`}
              aria-expanded={confirmDeleteEntryId === entry.id}
              disabled={deletingEntry}
              onclick={() => { deleteError = false; confirmDeleteEntryId = entry.id; }}
            >&times;</button>
          </div>
          {#if confirmDeleteEntryId === entry.id}
            <div class="confirm-delete-bar" role="group" aria-label={`Delete ${entry.name}?`}>
              <span>Delete "{entry.name}"?</span>
              <div class="confirm-delete-actions">
                <button class="confirm-btn cancel" disabled={deletingEntry} onclick={() => (confirmDeleteEntryId = null)}>Cancel</button>
                <button class="confirm-btn delete" disabled={deletingEntry} onclick={() => removeEntry(entry.id)}>Delete</button>
              </div>
            </div>
            {#if deleteError}<div role="alert">Couldn't delete the note. Try again.</div>{/if}
          {/if}
        {/each}
      </div>
    {:else}
      <div class="editor-empty">
        {#if !$noteFolders.length && !loadError && $listStatus !== 'error'}
          <p>Keep ideas together in a folder.</p>
          <button class="first-folder" onclick={openNewFolderDialog}>Create a folder</button>
        {:else}
          <p>Select a folder to view notes</p>
        {/if}
      </div>
    {/if}
  </div>

  <!-- New folder dialog -->
  {#if showNewFolderDialog}
    <div class="dialog-backdrop" role="presentation" onclick={cancelNewFolder}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-label="New folder" tabindex="-1"
      use:focusTrap={{ onEscape: cancelNewFolder }}>
      <div class="dialog-title">New Folder</div>
      <label class="dialog-field">
        <span>Name</span>
        <input
          type="text"
          bind:value={newFolderName}
          disabled={creatingFolder}
          onkeydown={handleNewFolderKeydown}
        />
      </label>
      {#if folderCreateError}
        <div role="alert">Couldn't create the folder. Check your connection and try again.</div>
      {/if}
      <div class="dialog-actions">
        <button class="dialog-btn" onclick={cancelNewFolder} disabled={creatingFolder}>Cancel</button>
        <button class="dialog-btn primary" onclick={confirmNewFolder} disabled={creatingFolder || !newFolderName.trim()}>Create</button>
      </div>
    </div>
  {/if}

  <!-- Context menu -->
  {#if contextMenu}
    <ContextMenu
      items={contextMenuItems}
      x={contextMenu.x}
      y={contextMenu.y}
      onClose={() => (contextMenu = null)}
    />
  {/if}
</div>

<style>
  .save-status { padding: 8px 16px; color: var(--color-text-muted); }
  .entry-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 16px; }
  .notes-app {
    display: flex;
    height: 100%;
    position: relative;
    background: var(--color-surface);
    color: var(--color-text);
    font-size: 13px;
  }

  /* ── Sidebar ─────────────────────────────────────────────────────────── */

  .sidebar {
    width: 35%;
    min-width: 100px;
    max-width: 200px;
    flex-shrink: 0;
    border-right: 1px solid var(--color-border);
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    background: var(--color-surface-2);
  }

  .sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-border);
  }

  .sidebar-title {
    font-weight: 600;
    font-size: 11px;
    color: var(--color-text-muted);
  }

  .icon-btn {
    background: none;
    border: none;
    color: var(--color-text-muted);
    cursor: pointer;
    font-size: 16px;
    padding: 2px 6px;
    border-radius: 4px;
    line-height: 1;
  }

  .icon-btn:hover {
    background: var(--color-border);
    color: var(--color-text);
  }

  .icon-btn.small {
    font-size: 12px;
    padding: 1px 4px;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .content-entry-item:hover .icon-btn.small,
  .icon-btn.small:focus {
    opacity: 1;
  }

  .folder-list {
    list-style: none;
    margin: 0;
    padding: 4px 0;
  }

  .folder-item {
    display: flex;
    align-items: center;
    padding: 6px 10px;
    cursor: pointer;
    border-radius: 4px;
    margin: 0 4px;
  }

  .folder-item:hover {
    background: var(--color-border);
  }

  .folder-item.selected {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }

  .folder-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .rename-input {
    flex: 1;
    border: none;
    border-bottom: 1.5px solid var(--color-accent);
    background: transparent;
    color: inherit;
    font: inherit;
    outline: none;
    padding: 0;
  }

  /* ── Delete confirmation ─────────────────────────────────────────────── */

  .confirm-delete-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    overflow-wrap: anywhere;
    padding: 6px 10px;
    margin: 2px 4px;
    border-radius: 4px;
    background: rgba(239, 68, 68, 0.08);
    font-size: 11px;
    color: var(--color-text-muted);
  }

  .confirm-delete-actions {
    display: flex;
    gap: 6px;
  }

  .confirm-btn {
    border: none;
    border-radius: 4px;
    padding: 3px 8px;
    font-size: 11px;
    cursor: pointer;
  }

  .confirm-btn.cancel {
    background: var(--color-border);
    color: var(--color-text);
  }

  .confirm-btn.delete {
    background: var(--color-danger-solid);
    color: var(--color-on-danger);
  }

  .confirm-btn.delete:hover {
    background: #dc2626;
  }

  /* ── Content area ─────────────────────────────────────────────────────── */

  .saved-text { display: grid; gap: 4px; margin: 0 14px; }
  .saved-text textarea { min-height: 5em; }
  .saved-text input, .saved-text textarea {
    min-width: 0;
    font: inherit;
    color: inherit;
    background: var(--color-surface-2);
  }
  .content:has(.saved-text) .entry-body { min-height: 7em; }
  .content {
    overflow-y: auto;
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .entries-list-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 14px;
    border-bottom: 1px solid var(--color-border);
  }

  .entries-list-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    font-size: 14px;
  }

  .content-entry-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .content-entry-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-right: 14px;
    border-bottom: 1px solid var(--color-border);
  }

  .content-entry-item:hover {
    background: var(--color-surface-2);
  }

  .content-entry-name {
    min-width: 0;
    padding: 10px 14px;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    font-size: 14px;
  }

  .entry-title {
    border: none;
    border-bottom: 1px solid var(--color-border);
    padding: 10px 14px;
    font: 480 clamp(20px, 3cqw, 36px) var(--font-display);
    background: transparent;
    color: var(--color-text);
    outline: none;
  }

  .entry-body {
    flex: 1;
    border: none;
    padding: 18px 14px;
    font-size: 16px;
    font-family: inherit;
    background: transparent;
    color: var(--color-text);
    resize: none;
    outline: none;
    line-height: 1.6;
  }

  .first-folder { padding: 8px 12px; border-radius: 7px; border: none; background: var(--color-accent); color: var(--color-on-accent); font-weight: 600; }
  .editor-empty {
    flex: 1;
    padding: 14px; gap: 12px; flex-direction: column; text-align: center;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--color-text-muted);
  }

  /* ── New folder dialog ───────────────────────────────────────────────── */

  .dialog-backdrop {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    z-index: 100;
  }

  .dialog {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 101;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 20px;
    min-width: 280px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.2);
  }

  .dialog-title {
    font-weight: 600;
    font-size: 15px;
    margin-bottom: 16px;
  }

  .dialog-field {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 16px;
  }

  .dialog-field span {
    font-size: 13px;
    color: var(--color-text-muted);
    min-width: 40px;
  }

  .dialog-field input {
    flex: 1;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    padding: 6px 8px;
    font-size: 13px;
    background: var(--color-surface-2);
    color: var(--color-text);
    outline: none;
  }

  .dialog-field input:focus {
    border-color: var(--color-accent);
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .dialog-btn, .entry-actions button {
    border: none;
    border-radius: 4px;
    padding: 6px 14px;
    font-size: 13px;
    cursor: pointer;
    background: var(--color-border);
    color: var(--color-text);
  }

  .dialog-btn:hover, .entry-actions button:hover {
    opacity: 0.9;
  }

  .dialog-btn.primary {
    background: var(--color-accent);
    color: var(--color-on-accent);
    font-weight: 600;
  }

  .dialog-btn.primary:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  @container work (min-width: 660px) {
    .notes-app { font-size: 15px; }
    .entry-title, .entry-body { padding-inline: clamp(20px, 6cqw, 132px); }
    .editor-empty { font: 500 23px var(--font-display); }
    .sidebar { max-width: 245px; }
  }
</style>
