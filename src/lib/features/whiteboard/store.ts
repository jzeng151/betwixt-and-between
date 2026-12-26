import { SvelteMap } from 'svelte/reactivity';
import { get, writable } from 'svelte/store';
import { storyFetch } from '$lib/story-fetch.js';
import { failedWrites, trackCreation, trackWrite, writeRetryKey } from '$lib/stores/pending-writes.js';
import { documentError, assignFrame, type Point, type Board, type BoardDocument, type BoardElement } from './model.js';

type Snapshot = Pick<Board, 'name' | 'document'>;
type Draft = Board & { dirty: boolean; discarded: boolean; saving: boolean; conflict: boolean; error: string; undo: Snapshot[]; redo: Snapshot[] };
export const boardList = writable<Array<{ id: string; name: string }>>([]);
export const boardDrafts = writable<Record<string, Draft>>({});
export const activeBoardId = writable<string | null>(null);
const selectionKey = () => `betwixt-board:${new URL(window.location.href).searchParams.get('story') ?? 'default'}`;
activeBoardId.subscribe(id => {
  if (id && typeof window !== 'undefined') try { sessionStorage.setItem(selectionKey(), id); } catch { /* Storage may be disabled. */ }
});
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const loads = new SvelteMap<string, Promise<void>>();
export function reloadingBoard(id: string) {
  return loads.has(id);
}
const saves = new Map<string, Promise<boolean>>();
const uploads = new SvelteMap<Promise<void>, string>();
export function uploadingImage(id: string) {
  return [...uploads.values()].includes(id);
}
const key = (id: string) => `whiteboard:${id}`;
function needsSave(draft: Draft) { return draft.dirty && !draft.discarded; }
function clearFailure(id: string) {
  failedWrites.update(all => all.filter(f => f.retryKey !== key(id)));
}
function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ''; }
function patch(id: string, values: Partial<Draft>) {
  boardDrafts.update(all => ({ ...all, [id]: { ...all[id], ...values } }));
  updateUnloadGuard();
}
function updateUnloadGuard() {
  if (typeof window !== 'undefined') {
    if (uploads.size || Object.values(get(boardDrafts)).some(needsSave)) window.addEventListener('beforeunload', warn);
    else window.removeEventListener('beforeunload', warn);
  }
}
async function responseData(response: Response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.message ?? 'Could not save the board. Try again.');
  return data;
}
async function withDeadline<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('The board took too long to load. Try reloading it again.'));
      controller.abort();
    }, timeoutMs);
  });
  try { return await Promise.race([run(controller.signal), timeout]); }
  finally { clearTimeout(timer!); }
}
function readBoard(id: string, timeoutMs: number, priorSave?: Promise<boolean>): Promise<Board> {
  return withDeadline(timeoutMs, async signal => {
    if (priorSave) await priorSave;
    signal.throwIfAborted();
    return responseData(await storyFetch(`/api/whiteboards/${id}`, { signal }));
  });
}
export async function loadBoards() {
  const boards: Array<{ id: string; name: string }> = await responseData(await storyFetch('/api/whiteboards'));
  // Keep unsaved drafts reachable even if another tab deleted their saved board.
  for (const draft of Object.values(get(boardDrafts))) if (draft.dirty && !boards.some(b => b.id === draft.id)) boards.push({ id: draft.id, name: draft.name });
  boardList.set(boards);
  let selected = get(activeBoardId);
  if (!selected && typeof window !== 'undefined') try { selected = sessionStorage.getItem(selectionKey()); } catch { /* Storage may be disabled. */ }
  activeBoardId.set(boards.some(b => b.id === selected) ? selected : boards[0]?.id ?? null);
}
export async function loadBoard(id: string, discard = false) {
  const pending = loads.get(id);
  if (pending) return pending;
  const draft = get(boardDrafts)[id];
  if (draft && !discard && !draft.discarded) return;
  if (draft) {
    patch(id, { discarded: true });
    clearFailure(id);
  }
  clearTimeout(timers.get(id));
  const task = (async () => {
    const board: Board = draft ? await readBoard(id, 30_000, saves.get(id)) : await responseData(await storyFetch(`/api/whiteboards/${id}`));
    // Even a confirmed discard applies only to the draft the writer saw.
    const current = get(boardDrafts)[id];
    if (current?.document !== draft?.document || current?.name !== draft?.name || current?.undo !== draft?.undo) return;
    patch(id, { ...board, dirty: false, discarded: false, saving: false, conflict: false, error: '', undo: [], redo: [] });
    if (draft) boardList.update(all => all.map(b => b.id === id ? { id, name: board.name } : b));
  })().finally(() => loads.delete(id));
  loads.set(id, task);
  return task;
}
export async function createBoard(name: string) {
  const board: Board = await trackCreation(writeRetryKey('whiteboard:create', { name }), async id => responseData(await storyFetch('/api/whiteboards', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, name })
  }, { required: false })));
  const draft = get(boardDrafts)[board.id];
  boardList.update(all => [...all.filter(b => b.id !== board.id), { id: board.id, name: draft?.name ?? board.name }]);
  if (!draft) patch(board.id, { ...board, dirty: false, discarded: false, saving: false, conflict: false, error: '', undo: [], redo: [] });
  activeBoardId.set(board.id);
  return board.id;
}
export function editBoard(id: string, document: BoardDocument, name?: string, history = true) {
  const current = get(boardDrafts)[id];
  if (!current) return;
  if (name !== undefined && (!name.trim() || name.trim().length > 100)) throw new Error('Use a name between 1 and 100 characters.');
  const invalid = documentError(document);
  if (invalid) throw new Error(invalid);
  // Pan and zoom skip history without restoring a name (unlike undo and redo).
  if (current.discarded && !history && name === undefined) {
    patch(id, { document });
    return;
  }
  // ponytail: 20 whole-document undo snapshots; use operation history for larger boards.
  patch(id, { document, name: name ?? current.name, dirty: true, discarded: false,
    ...(history ? { undo: [...current.undo, { name: current.name, document: current.document }].slice(-20), redo: [] } : {}) });
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => { void saveBoard(id); }, 500));
}
export function undoBoard(id: string, redo = false) {
  const current = get(boardDrafts)[id];
  const from = redo ? current.redo : current.undo, to = redo ? current.undo : current.redo;
  const previous = from.at(-1);
  if (!previous) return;
  editBoard(id, previous.document, previous.name, false);
  patch(id, { [redo ? 'redo' : 'undo']: from.slice(0, -1), [redo ? 'undo' : 'redo']: [...to, { name: current.name, document: current.document }] });
}
export function saveBoard(id: string, retry = false): Promise<boolean> {
  clearTimeout(timers.get(id)); timers.delete(id);
  const draft = get(boardDrafts)[id];
  if (draft?.discarded) {
    if (!retry || reloadingBoard(id)) return Promise.resolve(false);
    patch(id, { discarded: false, conflict: false });
  } else if (draft?.conflict) return Promise.resolve(false);
  if (saves.has(id)) return saves.get(id)!;
  if (!draft?.dirty) return Promise.resolve(true);
  const task = (async () => {
    patch(id, { saving: true, error: '' });
    try {
      while (get(boardDrafts)[id]?.dirty) {
        const submitted = get(boardDrafts)[id];
        if (submitted.discarded) return false;
        const response = await storyFetch(`/api/whiteboards/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: submitted.name, revision: submitted.revision, document: submitted.document }) }, { retryKey: key(id) });
        let saved: Board;
        if (response.status === 409) {
          // A previous save may have succeeded without its reply reaching us.
          const latest: Board | null = await readBoard(id, 10_000).catch(() => null);
          if (!latest || latest.id !== id || latest.revision <= submitted.revision || latest.name !== submitted.name ||
              writeRetryKey(id, latest.document) !== writeRetryKey(id, submitted.document)) {
            patch(id, { conflict: true, error: 'This board has a newer revision. Download your draft, then reload the saved board to continue.' });
            return false;
          }
          saved = latest;
          clearFailure(id);
        } else saved = await responseData(response);
        const current = get(boardDrafts)[id];
        patch(id, { revision: saved.revision, dirty: current.document !== submitted.document || current.name !== submitted.name });
        boardList.update(all => all.map(b => b.id === id ? { id, name: saved.name } : b));
      }
      return true;
    } catch (cause) { patch(id, { error: cause instanceof Error ? cause.message : 'Could not save. Your draft is kept in this session.' }); return false; }
    finally {
      // A retry sent before confirmation can fail after the writer discarded it.
      // storyFetch records a lost connection one step after this catch runs.
      if (get(boardDrafts)[id]?.discarded) { await null; clearFailure(id); }
      patch(id, { saving: false }); saves.delete(id);
    }
  })();
  saves.set(id, task);
  return task;
}
export function boardImageRetryKey(id: string, file: File) {
  return writeRetryKey('whiteboard:upload', { id, name: file.name, size: file.size, lastModified: file.lastModified });
}
export function uploadBoardImage(id: string, file: File, position: Point, caption?: string): Promise<void> {
  const task = trackWrite((async () => {
    const form = new FormData(); form.set('file', file);
    const image = await responseData(await storyFetch(`/api/whiteboards/${id}/upload-image`, { method: 'POST', body: form }, { required: false }));
    const current = get(boardDrafts)[id];
    if (!current) throw new Error('The board closed before the image could be added. Upload it again.');
    const element = { id: crypto.randomUUID(), type: 'image' as const, ...position, url: image.url, text: file.name, color: '#c8942a', width: 320, height: Math.min(20000, Math.max(20, 320 * image.height / image.width)) };
    if (caption !== undefined) {
      const frameId = crypto.randomUUID(), captionHeight = Math.max(112, Math.ceil(caption.length / 100) * 22);
      const width = 800, height = Math.min(20000 - captionHeight - 80, Math.max(20, width * image.height / image.width));
      const added: BoardElement[] = [
        { id: frameId, type: 'frame', ...position, width: width + 48, height: height + captionHeight + 80, color: '#c8942a', text: file.name.replace(/\.png$/, '') },
        { ...element, x: position.x + 24, y: position.y + 48, width, height, frameId },
        { id: crypto.randomUUID(), type: 'text', x: position.x + 24, y: position.y + height + 64, width, height: captionHeight, color: '#c8942a', text: caption, frameId }
      ];
      editBoard(id, { ...current.document, elements: [...current.document.elements, ...added],
        viewport: { x: position.x - 24, y: position.y - 24, zoom: Math.max(0.1, Math.min(1, 850 / (width + 96), 480 / (height + captionHeight + 128))) } });
    } else editBoard(id, { ...current.document, elements: assignFrame([...current.document.elements, element], element.id) });
  })(), boardImageRetryKey(id, file));
  uploads.set(task, id); updateUnloadGuard();
  void task.finally(() => { uploads.delete(task); updateUnloadGuard(); }).catch(() => {});
  return task;
}
export async function flushBoards() {
  const uploaded = await Promise.allSettled(uploads.keys());
  await Promise.all(Object.values(get(boardDrafts)).filter(needsSave).map(b => saveBoard(b.id)));
  const unsaved = Object.values(get(boardDrafts)).filter(needsSave);
  if (uploaded.some(result => result.status === 'rejected')) throw new Error('An image could not be uploaded. Retry the upload before leaving.');
  if (unsaved.some(b => b.conflict)) throw new Error('A whiteboard has a newer revision. Download your draft and reload the saved board before leaving.');
  if (unsaved.length) throw new Error('Save or download your whiteboard drafts before leaving.');
}
export async function deleteBoard(id: string, revision = get(boardDrafts)[id].revision, checkOnly = false): Promise<Board | 'unknown' | 'unavailable' | undefined> {
  const draft = get(boardDrafts)[id];
  const url = `/api/whiteboards/${id}`;
  if (!checkOnly) {
    // Track only the bounded attempt. A refusal isn't a failed draft save.
    const response = await trackWrite(withDeadline(30_000, async signal => {
      await Promise.allSettled(uploads.keys());
      if (saves.has(id)) await saves.get(id);
      signal.throwIfAborted();
      const current = get(boardDrafts)[id];
      if (current?.document !== draft.document || current.name !== draft.name) return null;
      clearTimeout(timers.get(id));
      return storyFetch(`${url}?revision=${Math.max(revision, current.revision)}`, { method: 'DELETE', signal }, { required: false });
    }).catch(() => null));
    if (!response?.ok && response?.status !== 404 && timers.has(id) && get(boardDrafts)[id] === draft && needsSave(draft))
      timers.set(id, setTimeout(() => { void saveBoard(id); }, 500));
    if (!response || (!response.ok && response.status !== 404 && response.status !== 409)) return 'unknown';
    checkOnly = response.status === 409;
  }
  if (checkOnly) {
    // Refresh the question, never the writer's draft.
    const latest = await withDeadline(10_000, async signal => {
      const response = await storyFetch(url, { signal });
      if (response.status === 404) return null;
      const board: Board = await responseData(response);
      return board?.id === id && Number.isInteger(board.revision) && Array.isArray(board.document?.elements) ? board : undefined;
    }).catch(() => undefined);
    if (latest !== null) return latest ?? 'unavailable';
  }
  const current = get(boardDrafts)[id];
  if (current?.document !== draft.document || current.name !== draft.name) return 'unknown';
  clearFailure(id);
  boardList.update(all => all.filter(b => b.id !== id));
  patch(id, { dirty: false });
  boardDrafts.update(all => { const next = { ...all }; delete next[id]; return next; });
  if (get(activeBoardId) === id) activeBoardId.set(null);
}
