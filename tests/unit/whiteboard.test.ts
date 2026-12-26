import { expect, it, vi, afterEach } from 'vitest';
import { get } from 'svelte/store';
import { documentError, emptyDocument, assignFrame, moveElements, deleteSelected, duplicateSelected, alignmentRoots, alignElements, isElementLocked, connectorGeometry, type BoardElement } from '$lib/features/whiteboard/model.js';
import { boardDrafts, boardList, loadBoards, loadBoard, createBoard, editBoard, saveBoard, flushBoards, undoBoard, deleteBoard, uploadBoardImage } from '$lib/features/whiteboard/store.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
const element = (extra: Partial<BoardElement> = {}): BoardElement => ({ id: crypto.randomUUID(), type: 'sticky', x: 20, y: 50, width: 100, height: 100, color: '#c8942a', ...extra });
afterEach(() => { vi.unstubAllGlobals(); boardDrafts.set({}); boardList.set([]); failedWrites.set([]); });
it('assigns enclosed items to frames, moves members together, and unlinks items dragged out', () => {
  const frame = element({ type: 'frame', x: 0, y: 0, width: 500, height: 400 }); const note = element();
  const grouped = assignFrame([frame, note], note.id); expect(grouped[1].frameId).toBe(frame.id);
  const moved = moveElements(grouped, frame.id, -40, 100); expect(moved.map(e => [e.x, e.y])).toEqual([[-40, 100], [-20, 150]]);
  expect(assignFrame(moveElements(moved, note.id, 900, 0), note.id)[1].frameId).toBeNull();
});
it('validates strokes, image URLs, unique IDs, and frame membership', () => {
  const valid = { ...emptyDocument(), elements: [element()] }; expect(documentError(valid)).toBeNull();
  for (const patch of [{ type: 'arrow', points: 'bad' }, { type: 'image', url: 'javascript:alert(1)' }, { x: Infinity }, { frameId: crypto.randomUUID() }]) expect(documentError({ ...valid, elements: [{ ...valid.elements[0], ...patch }] })).toBeTruthy();
  expect(documentError({ ...valid, elements: [valid.elements[0], valid.elements[0]] })).toBeTruthy();
});
it('validates attached connectors, self-loops and presentation fields without accepting dangling or cyclic endpoints', () => {
  const first = element(), second = element(), line = element({ type: 'connector', fromId: first.id, toId: second.id, arrow: 'both', dashed: true, bend: -50, opacity: 0.4 });
  const document = { ...emptyDocument(), elements: [first, second, line] };
  expect(documentError(document)).toBeNull();
  expect(documentError({ ...document, elements: [first, { ...line, toId: first.id }] })).toBeNull();
  for (const patch of [{ fromId: undefined }, { toId: crypto.randomUUID() }, { toId: line.id }, { arrow: 'sideways' }, { dashed: 'yes' }, { bend: Infinity }, { opacity: -0.1 }, { locked: 'true' }]) {
    expect(documentError({ ...document, elements: [first, second, { ...line, ...patch }] })).toBeTruthy();
  }
  expect(documentError({ ...document, elements: [first, line, element({ type: 'connector', fromId: line.id, toId: first.id })] })).toBeTruthy();
  const cycle: Record<string, unknown> = { ...document }; cycle.extra = cycle;
  expect(documentError(cycle)).toBe('Invalid board document.');
});
it('moves a frame and selected children once while preserving locked elements and locked frame descendants', () => {
  const frame = element({ type: 'frame', x: 0, y: 0, width: 500, height: 400 });
  const child = element({ frameId: frame.id }), anchored = element({ frameId: frame.id, locked: true });
  const lockedFrame = element({ type: 'frame', locked: true }), protectedChild = element({ frameId: lockedFrame.id });
  const line = element({ type: 'connector', fromId: child.id, toId: anchored.id });
  const elements = [frame, child, anchored, lockedFrame, protectedChild, line];
  expect(moveElements(elements, elements.map(e => e.id), 10, -20).map(e => [e.x, e.y])).toEqual([[10, -20], [30, 30], [20, 50], [20, 50], [20, 50], [20, 50]]);
  expect(isElementLocked(elements, protectedChild.id)).toBe(true);
  const loose = element({ x: 25, y: 80, width: 10, height: 10 });
  expect(assignFrame([lockedFrame, loose], loose.id)[1].frameId).toBeNull();
  expect(assignFrame(elements, anchored.id)[2]).toBe(anchored);
});
it('duplicates complete frames unlocked, remaps internal attachments, and leaves original locks untouched', () => {
  const frame = element({ type: 'frame', locked: true, x: 0, y: 0, width: 500, height: 400 });
  const first = element({ frameId: frame.id, locked: true }), second = element({ frameId: frame.id, x: 180 });
  const line = element({ type: 'connector', fromId: first.id, toId: second.id, text: 'Leads to', locked: true, bend: 80 });
  const result = duplicateSelected([frame, first, second, line], [frame.id, first.id]);
  const [copyFrame, copyFirst, copySecond, copyLine] = result.elements.slice(4);
  expect(result.selected).toEqual([copyFrame.id, copyFirst.id]);
  expect(copyFirst).toMatchObject({ x: 44, y: 74, frameId: copyFrame.id, locked: false });
  expect(copySecond.frameId).toBe(copyFrame.id);
  expect(copyLine).toMatchObject({ fromId: copyFirst.id, toId: copySecond.id, text: 'Leads to', locked: false, bend: 80 });
  expect(documentError({ ...emptyDocument(), elements: result.elements })).toBeNull();
  expect(result.elements[0]).toBe(frame); expect(result.elements[1].locked).toBe(true);
  const detached = duplicateSelected([frame, first], [first.id]);
  expect(detached.elements[2]).toMatchObject({ locked: false, frameId: null });
  const copiedLine = duplicateSelected([first, second, line], [line.id]).elements[3];
  expect(copiedLine).toMatchObject({ fromId: first.id, toId: second.id });
});
it('duplicates standalone connectors and self-loops with visible curves while preserving copied endpoint geometry', () => {
  const first = element(), second = element({ x: 300 });
  for (const bend of [undefined, 80, -80, 20000, -20000]) for (const toId of [first.id, second.id]) {
    const line = element({ type: 'connector', fromId: first.id, toId, bend });
    const result = duplicateSelected([first, second, line], [line.id]);
    const copy = result.elements[3];
    expect(copy).toMatchObject({ fromId: first.id, toId });
    expect(connectorGeometry(copy, result.elements)!.path).not.toBe(connectorGeometry(line, result.elements)!.path);
    expect(documentError({ ...emptyDocument(), elements: result.elements })).toBeNull();
    const partial = duplicateSelected([first, second, line], [first.id, line.id]);
    expect(partial.elements[4]).toMatchObject({ fromId: partial.elements[3].id, bend });
  }
});
it('removes attached connectors with endpoints, ungroups frame children, and preserves locked connector endpoints', () => {
  const frame = element({ type: 'frame' }), first = element({ frameId: frame.id }), second = element();
  const line = element({ type: 'connector', fromId: first.id, toId: second.id });
  expect(deleteSelected([frame, first, second, line], [first.id]).map(e => e.id)).toEqual([frame.id, second.id]);
  expect(deleteSelected([frame, first, second, line], [frame.id])[0]).toMatchObject({ id: first.id, frameId: null });
  const locked = { ...line, locked: true };
  expect(deleteSelected([first, second, locked], [first.id, second.id, line.id])).toEqual([first, second, locked]);
});
it('aligns movable selection roots using their bounds and moves grouped children only once', () => {
  const frame = element({ type: 'frame', x: 100, y: 0, width: 200, height: 300 }), child = element({ frameId: frame.id, x: 120 });
  const other = element({ x: 10 }), locked = element({ x: -100, locked: true });
  const line = element({ type: 'connector', fromId: frame.id, toId: other.id });
  expect(alignmentRoots([frame, child, other, locked, line], [frame.id, child.id, other.id, locked.id, line.id])).toEqual([frame, other]);
  expect(alignmentRoots([frame, child], [frame.id, child.id])).toEqual([frame]);
  expect(alignElements([frame, child], [frame.id, child.id], 'left')).toEqual([frame, child]);
  const result = alignElements([frame, child, other, locked], [frame.id, child.id, other.id, locked.id], 'left');
  expect(result.map(e => e.x)).toEqual([10, 30, 10, -100]);
  const centered = alignElements([element({ x: 0, width: 100, id: frame.id }), element({ x: 200, width: 200, id: other.id })], [frame.id, other.id], 'center');
  expect(centered.map(e => e.x + e.width / 2)).toEqual([200, 200]);
  const ungrouped = alignElements([frame, child, other], [child.id, other.id], 'left');
  expect(ungrouped[1]).toMatchObject({ x: 10, frameId: null });
  expect(moveElements(ungrouped, frame.id, 50, 0)[1].x).toBe(10);
  const entering = element({ x: 600 });
  const grouped = alignElements([frame, child, entering], [child.id, entering.id], 'left');
  expect(grouped[2]).toMatchObject({ x: child.x, frameId: frame.id });
});
it('attaches connector paths to borders, follows movement, and encloses curved parallel edges and self-loops', () => {
  const first = element({ x: 0, y: 0, width: 100, height: 100 }), second = element({ type: 'ellipse', x: 300, y: 0, width: 100, height: 100 });
  const line = element({ type: 'connector', fromId: first.id, toId: second.id });
  const straight = connectorGeometry(line, [first, second])!;
  expect(straight.start).toEqual({ x: 100, y: 50 }); expect(straight.end).toEqual({ x: 300, y: 50 }); expect(straight.label).toEqual({ x: 200, y: 50 });
  const moved = connectorGeometry(line, moveElements([first, second], second.id, 100, 0))!;
  expect(moved.end.x).toBe(400);
  const above = connectorGeometry({ ...line, bend: -80 }, [first, second])!, below = connectorGeometry({ ...line, bend: 80 }, [first, second])!;
  expect(above.label.y).toBeLessThan(50); expect(below.label.y).toBeGreaterThan(50);
  expect(((below.end.x - 350) / 50) ** 2 + ((below.end.y - 50) / 50) ** 2).toBeCloseTo(1);
  const loop = connectorGeometry({ ...line, toId: first.id }, [first])!;
  expect(loop.path).toContain(' C '); expect(loop.bounds.width).toBeGreaterThan(50); expect(loop.bounds.y).toBeLessThan(first.y);
  for (const point of [loop.start, loop.end, loop.label]) {
    expect(point.x).toBeGreaterThanOrEqual(loop.bounds.x); expect(point.x).toBeLessThanOrEqual(loop.bounds.x + loop.bounds.width);
    expect(point.y).toBeGreaterThanOrEqual(loop.bounds.y); expect(point.y).toBeLessThanOrEqual(loop.bounds.y + loop.bounds.height);
  }
  expect(connectorGeometry(line, [first])).toBeNull();
});
it('includes rendered label boxes in straight, curved and self-loop connector bounds', () => {
  const first = element({ x: 0, y: 0, width: 20, height: 20 }), second = element({ x: 0, y: 300, width: 20, height: 20 });
  for (const toId of [first.id, second.id]) for (const bend of [0, 80, -80]) {
    const line = element({ type: 'connector', fromId: first.id, toId, bend });
    const plain = connectorGeometry(line, [first, second])!;
    const { label, bounds } = connectorGeometry({ ...line, text: 'Leads to' }, [first, second])!;
    expect(bounds.x).toBeLessThanOrEqual(label.x - 100);
    expect(bounds.y).toBeLessThanOrEqual(label.y - 18);
    expect(bounds.x + bounds.width + 1e-9).toBeGreaterThanOrEqual(label.x + 100);
    expect(bounds.y + bounds.height + 1e-9).toBeGreaterThanOrEqual(label.y + 30);
    expect(connectorGeometry({ ...line, text: '' }, [first, second])!.bounds).toEqual(plain.bounds);
  }
});
it('fits the actual quadratic and cubic curves rather than their invisible control points', () => {
  const first = element({ x: 0, y: 0, width: 100, height: 100 }), second = element({ x: 300, y: 0, width: 100, height: 100 });
  for (const bend of [-2000, 0, 2000]) for (const toId of [first.id, second.id]) {
    const geometry = connectorGeometry(element({ type: 'connector', fromId: first.id, toId, bend }), [first, second])!;
    const values = geometry.path.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)!.map(Number);
    const points = Array.from({ length: values.length / 2 }, (_, i) => ({ x: values[i * 2], y: values[i * 2 + 1] }));
    const samples = Array.from({ length: 1001 }, (_, i) => {
      const t = i / 1000;
      let curve = points;
      while (curve.length > 1) curve = curve.slice(1).map((p, j) => ({ x: curve[j].x * (1 - t) + p.x * t, y: curve[j].y * (1 - t) + p.y * t }));
      return curve[0];
    });
    for (const axis of ['x', 'y'] as const) {
      const minimum = Math.min(...samples.map(p => p[axis])), maximum = Math.max(...samples.map(p => p[axis]));
      expect(geometry.bounds[axis]).toBeCloseTo(minimum, 2);
      expect(geometry.bounds[axis] + geometry.bounds[axis === 'x' ? 'width' : 'height']).toBeCloseTo(Math.max(minimum + 1, maximum), 2);
    }
  }
});
it('shares a pending board load and saves edits with undo intact when both callers finish', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const late = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockImplementation(async (_url, init) =>
    init?.method === 'PUT' ? Response.json({ ...board, revision: 2 }) : late.promise);
  vi.stubGlobal('fetch', fetcher);
  const opening = loadBoard(id), sending = loadBoard(id);
  await opening;
  const document = { ...board.document, elements: [element({ text: 'Key' })] };
  editBoard(id, document);
  late.resolve(Response.json(board)); await sending;
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, document, undo: [{ document: board.document }] });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await flushBoards();
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ revision: 1, document });
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: false, revision: 2 });
});

it('keeps edits made during a discard request but lets the writer discard again', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const reload = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(board))
    .mockReturnValueOnce(reload.promise).mockResolvedValueOnce(Response.json(board)));
  await loadBoard(id);
  editBoard(id, board.document, 'Old draft');
  const discarding = loadBoard(id, true);
  editBoard(id, board.document, 'New draft');
  reload.resolve(Response.json(board)); await discarding;
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, name: 'New draft' });
  await loadBoard(id, true);
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: false, name: 'Clues', undo: [] });
});

it.each(['GET', 'POST'])('keeps edits when %s finishes last while creating and opening a board', async late => {
  const creation = Promise.withResolvers<Response>(), pending = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockReturnValueOnce(creation.promise).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ revision: 1, name: 'New title' }));
  vi.stubGlobal('fetch', fetcher);
  const creating = createBoard('Clues');
  const { id } = JSON.parse(fetcher.mock.calls[0][1].body);
  const board = { id, name: 'Clues', revision: 0, document: emptyDocument() };
  const loading = loadBoard(id);
  if (late === 'GET') { creation.resolve(Response.json(board)); await creating; }
  else { pending.resolve(Response.json(board)); await loading; }
  editBoard(id, board.document, 'New title'); await saveBoard(id);
  if (late === 'GET') pending.resolve(Response.json(board));
  else creation.resolve(Response.json(board));
  await Promise.all([creating, loading]);
  expect(get(boardDrafts)[id]).toMatchObject({ name: 'New title', revision: 1, dirty: false });
});

it('allows a fresh load after a shared failure', async () => {
  const id = crypto.randomUUID();
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(Response.json({ id, name: 'Clues', revision: 1, document: emptyDocument() }));
  vi.stubGlobal('fetch', fetcher);
  const results = await Promise.allSettled([loadBoard(id), loadBoard(id)]);
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
  await loadBoard(id);
  expect(get(boardDrafts)[id].name).toBe('Clues');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('keeps edits made during a save, retries failed drafts, and allows saving after a clean flush', async () => {
  const id = crypto.randomUUID(), document = emptyDocument();
  const pending = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id, name: 'Clues', revision: 0, document })).mockImplementationOnce(() => pending.promise).mockResolvedValueOnce(Response.json({ revision: 2, name: 'Clues' })).mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 })).mockResolvedValueOnce(Response.json({ revision: 3, name: 'Clues' }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); await saveBoard(id);
  editBoard(id, { ...document, elements: [element({ text: 'First' })] }); const saving = saveBoard(id);
  editBoard(id, { ...document, elements: [element({ text: 'Latest' })] }); pending.resolve(Response.json({ revision: 1, name: 'Clues' }));
  expect(await saving).toBe(true); expect(get(boardDrafts)[id]).toMatchObject({ revision: 2, dirty: false });
  expect(JSON.parse(fetcher.mock.calls[2][1].body).document.elements[0].text).toBe('Latest');
  undoBoard(id); expect(await saveBoard(id)).toBe(false); expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, error: 'Unavailable' });
  await flushBoards(); expect(get(boardDrafts)[id]).toMatchObject({ revision: 3, dirty: false });
  expect(JSON.parse(fetcher.mock.calls[4][1].body)).toEqual({
    revision: 2, name: 'Clues', document: { ...document, elements: [expect.objectContaining({ text: 'First' })] }
  });
});

it('lets the writer leave with a discarded draft and saves only on explicit retry after a failed reload', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const reload = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board))
    .mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }))
    .mockReturnValueOnce(reload.promise).mockImplementation(async () => Response.json({ ...board, revision: 2 }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); editBoard(id, board.document, 'My draft');
  expect(await saveBoard(id)).toBe(false);
  const discarding = loadBoard(id, true);
  const leaving = flushBoards();
  const retry = saveBoard(id);
  reload.reject(new Error('Offline'));
  await expect(discarding).rejects.toThrow('Offline');
  expect.soft(await retry).toBe(false);
  await leaving; await flushBoards(); await flushPendingWrites();
  expect.soft(fetcher).toHaveBeenCalledTimes(3);
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, name: 'My draft', error: 'Unavailable' });
  expect(await saveBoard(id, true)).toBe(true);
  expect(JSON.parse(fetcher.mock.calls[3][1].body)).toMatchObject({ revision: 1, name: 'My draft' });
});

it('ignores a discarded conflict when leaving but protects a new edit after the failed reload', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...board, revision: 2 })).mockRejectedValueOnce(new Error('Offline'));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); editBoard(id, board.document, 'Discarded');
  expect(await saveBoard(id)).toBe(false);
  await expect(loadBoard(id, true)).rejects.toThrow('Offline');
  await flushBoards(); await flushPendingWrites();
  editBoard(id, board.document, 'Keep me');
  await expect(flushBoards()).rejects.toThrow(/newer revision/);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('stops a save loop before sending the next edit when reload is confirmed', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const put = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockReturnValueOnce(put.promise)
    .mockImplementation(async () => Response.json({ ...board, revision: 2 }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); editBoard(id, board.document, 'First');
  const saving = saveBoard(id);
  editBoard(id, board.document, 'Discard me');
  const reload = loadBoard(id, true);
  put.resolve(Response.json({ ...board, revision: 2 }));
  await Promise.all([saving, reload]);
  expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET']);
});

it('does not revive a discarded save when another board delays the flush with an upload', async () => {
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const upload = Promise.withResolvers<Response>(), read = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json({ ...board, id: other }))
    .mockReturnValueOnce(upload.promise).mockReturnValueOnce(read.promise).mockImplementation(async () => Response.json({ ...board, revision: 2 }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); await loadBoard(other);
  const adding = uploadBoardImage(other, new File(['png'], 'photo.png'), { x: 0, y: 0 });
  editBoard(id, board.document, 'My draft');
  const reload = loadBoard(id, true);
  const leaving = flushBoards();
  read.reject(new Error('Offline'));
  await expect(reload).rejects.toThrow('Offline');
  upload.resolve(Response.json({ url: `/api/maps/file/${crypto.randomUUID()}_1790395600000.png`, width: 40, height: 20 }));
  await adding;
  await leaving; await flushPendingWrites();
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url)).toEqual([`/api/whiteboards/${other}`]);
  expect(get(boardDrafts)[id].dirty).toBe(true);
});

it('counts a pending save against the reload timeout without sending a late read', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const put = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockReturnValueOnce(put.promise)
    .mockImplementation(async () => Response.json(board));
  vi.stubGlobal('fetch', fetcher);
  vi.useFakeTimers();
  try {
    await loadBoard(id); editBoard(id, board.document, 'Mine');
    const saving = saveBoard(id);
    let failure = '';
    const reload = loadBoard(id, true).catch(error => { failure = error.message; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect.soft(failure).toMatch(/too long/);
    put.resolve(Response.json({ message: 'Unavailable' }, { status: 503 }));
    await Promise.all([saving, reload]);
    await flushBoards(); await flushPendingWrites();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, name: 'Mine' });
  } finally { vi.useRealTimers(); }
});

it.each(['refused', 'offline'])('applies a confirmed reload after a pending retry is %s without a new edit', async outcome => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const retry = Promise.withResolvers<Response>();
  const unavailable = () => Response.json({ message: 'Unavailable' }, { status: 503 });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(unavailable())
    .mockReturnValueOnce(retry.promise).mockResolvedValueOnce(Response.json(board)));
  await loadBoard(id);
  editBoard(id, board.document, 'Unsent');
  expect(await saveBoard(id)).toBe(false);
  const saving = saveBoard(id);
  const reload = loadBoard(id, true);
  if (outcome === 'offline') retry.reject(new Error('Offline'));
  else retry.resolve(unavailable());
  expect(await saving).toBe(false);
  await reload;
  expect(get(boardDrafts)[id]).toMatchObject({ ...board, dirty: false, error: '', undo: [] });
  await flushPendingWrites();
});

it('recovers a lost save reply on retry and uses the saved revision for the next edit', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const document = { ...board.document, elements: [element({ text: 'Key' })] };
  const saved = { ...board, revision: 2, document: { elements: document.elements, viewport: document.viewport, version: 1 } };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockRejectedValueOnce(new Error('Interrupted'))
    .mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(Response.json({ ...saved, name: 'Next', revision: 3 }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); editBoard(id, document);
  expect(await saveBoard(id)).toBe(false);
  expect(await saveBoard(id)).toBe(true);
  expect(get(boardDrafts)[id]).toMatchObject({ ...saved, dirty: false, conflict: false, undo: [{ document: board.document }] });
  await flushPendingWrites();
  editBoard(id, document, 'Next'); await flushBoards();
  expect(JSON.parse(fetcher.mock.calls[4][1].body)).toEqual({ name: 'Next', document, revision: 2 });
});

it('keeps a conflict for the same name with a different document', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const note = element({ text: 'Mine' });
  const document = { ...board.document, elements: [note] };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(board))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...board, revision: 2, document: { ...document, elements: [{ ...note, text: 'Different' }] } })));
  await loadBoard(id); editBoard(id, document);
  expect(await saveBoard(id)).toBe(false);
  expect(get(boardDrafts)[id]).toMatchObject({ document, revision: 1, dirty: true, conflict: true });
});

it('ends the save and blocks leaving after ten seconds without a conflict read', async () => {
  vi.useFakeTimers();
  try {
    const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
    const read = Promise.withResolvers<Response>();
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board))
      .mockResolvedValueOnce(Response.json({}, { status: 409 })).mockReturnValueOnce(read.promise);
    vi.stubGlobal('fetch', fetcher);
    await loadBoard(id); editBoard(id, board.document, 'Mine');
    const saving = saveBoard(id);
    const leaving = flushBoards().catch(error => error);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(get(boardDrafts)[id].saving).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(get(boardDrafts)[id]).toMatchObject({ saving: false, dirty: true, conflict: true, name: 'Mine' });
    expect(await saving).toBe(false);
    expect(await leaving).toMatchObject({ message: expect.stringMatching(/download.*reload/i) });
    read.resolve(Response.json({ ...board, name: 'Mine', revision: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, conflict: true, revision: 1 });
  } finally { vi.useRealTimers(); }
});

it('blocks leaving without resending a conflicting draft until the writer reloads the saved board', async () => {
  const id = crypto.randomUUID(), board = { id, name: 'Clues', revision: 1, document: emptyDocument() };
  const latest = { ...board, name: 'Other tab', revision: 2 };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(board)).mockImplementation(async (_url, init) => {
    if (init?.method !== 'PUT') return Response.json(latest);
    const body = JSON.parse(init.body);
    if (body.revision !== latest.revision) return Response.json({ message: 'Conflict' }, { status: 409 });
    return Response.json({ ...body, revision: 3 });
  });
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id);
  editBoard(id, board.document, 'My draft');
  expect(await saveBoard(id)).toBe(false);
  editBoard(id, board.document, 'Keep me');
  expect(get(boardDrafts)[id].error).not.toMatch(/another tab/i);
  await expect(flushBoards()).rejects.toThrow(/whiteboard.*newer revision/i);
  expect(await saveBoard(id)).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET']);
  expect(get(boardDrafts)[id]).toMatchObject({ name: 'Keep me', revision: 1, dirty: true, error: expect.stringMatching(/download.*reload/i) });
  await expect(flushPendingWrites()).rejects.toThrow('Some changes failed');
  boardList.set([{ id, name: board.name }]);
  await loadBoard(id, true);
  expect(get(boardList)).toEqual([{ id, name: latest.name }]);
  expect(get(boardDrafts)[id]).toMatchObject({ ...latest, dirty: false, error: '', undo: [] });
  await flushPendingWrites();
  editBoard(id, board.document, 'Next'); await flushBoards();
  expect(JSON.parse(fetcher.mock.calls[4][1].body)).toMatchObject({ name: 'Next', revision: 2 });
});

it('keeps a deleted board in the picker until its unsaved draft can be recovered', async () => {
  const id = crypto.randomUUID();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id, name: 'Draft', revision: 0, document: emptyDocument() })).mockResolvedValueOnce(Response.json({ message: 'Board not found' }, { status: 404 })).mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json({ message: 'Board not found' }, { status: 404 }));
  vi.stubGlobal('fetch', fetcher);
  await loadBoard(id); editBoard(id, { ...emptyDocument(), elements: [element({ text: 'Keep me' })] });
  await saveBoard(id); await loadBoards();
  expect(get(boardList)).toContainEqual({ id, name: 'Draft' });
  expect(get(boardDrafts)[id]).toMatchObject({ dirty: true, error: 'Board not found' });
  await deleteBoard(id); expect(get(boardDrafts)[id]).toBeUndefined(); expect(get(boardList)).toEqual([]);
  expect(get(failedWrites)).toEqual([]);
});

it('flushes an in-flight image into the board before allowing the workspace to leave', async () => {
  const id = crypto.randomUUID(), upload = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id, name: 'Images', revision: 0, document: emptyDocument() })).mockImplementationOnce(() => upload.promise).mockResolvedValueOnce(Response.json({ revision: 1, name: 'Images' }));
  vi.stubGlobal('fetch', fetcher); await loadBoard(id);
  const adding = uploadBoardImage(id, new File(['png'], 'image.png', { type: 'image/png' }), { x: 10, y: 20 });
  let left = false; const leaving = flushBoards().then(() => { left = true; });
  await Promise.resolve(); expect(left).toBe(false);
  upload.resolve(Response.json({ url: `/api/maps/file/${crypto.randomUUID()}_1790395600000.png`, width: 40, height: 20 }));
  await adding; await leaving;
  const saved = JSON.parse(fetcher.mock.calls[2][1].body); expect(saved.document.elements[0]).toMatchObject({ type: 'image', x: 10, y: 20, width: 320, height: 160 });
  expect(get(boardDrafts)[id].dirty).toBe(false);
});

it('keeps upload failures visible to workspace flushing after the board window closes', async () => {
  const id = crypto.randomUUID();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ id, name: 'Images', revision: 0, document: emptyDocument() })).mockResolvedValueOnce(Response.json({ message: 'Upload failed. Choose the image again.' }, { status: 503 })));
  await loadBoard(id);
  await expect(uploadBoardImage(id, new File(['png'], 'image.png'), { x: 0, y: 0 })).rejects.toThrow('Upload failed');
  await expect(flushPendingWrites()).rejects.toThrow('Some changes failed');
  expect(get(failedWrites)[0].message).toContain('Choose the image again');
});
