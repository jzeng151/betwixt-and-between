import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { pendingRowEdits, sharedList, missedReads, failedWrites, flushPendingWrites, trackWrite, trackCreation, writeRetryKey } from '$lib/stores/pending-writes.js';

afterEach(() => failedWrites.set([]));

it('a successful retry clears only its own failure, including repeated failures', async () => {
  const creation = Symbol();
  await expect(trackWrite(Promise.reject(new Error('Unavailable')))).rejects.toThrow();
  await expect(trackWrite(Promise.reject(new Error('Unavailable')), creation)).rejects.toThrow();
  await expect(trackWrite(Promise.reject(new Error('Unavailable')), creation)).rejects.toThrow();
  expect(get(failedWrites)).toHaveLength(2);
  await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
  await trackWrite(Promise.resolve('created'), creation);
  expect(get(failedWrites)).toHaveLength(1);
  await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
  failedWrites.set([]);
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it.each(['older succeeds', 'older fails'])(
  'only the latest overlapping attempt determines failure state: %s',
  async (order) => {
    const retryKey = 'settings:profile:rename';
    const older = Promise.withResolvers<void>();
    const newer = Promise.withResolvers<void>();
    const first = trackWrite(older.promise, retryKey);
    const second = trackWrite(newer.promise, retryKey);
    if (order === 'older succeeds') {
      newer.reject(new Error('Latest rename failed'));
      await expect(second).rejects.toThrow('Latest rename failed');
      older.resolve();
      await first;
      await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
      expect(get(failedWrites)).toEqual([{ message: 'Latest rename failed', retryKey }]);
    } else {
      newer.resolve();
      await second;
      older.reject(new Error('Superseded rename failed'));
      await expect(first).rejects.toThrow('Superseded rename failed');
      await expect(flushPendingWrites()).resolves.toBeUndefined();
      expect(get(failedWrites)).toEqual([]);
    }
  }
);

it('creation retry identity ignores object key order but preserves source state and array order', () => {
  const appearance = { theme: 'dark', roleColors: { Ally: '#abcdef', Rival: '#123456' } };
  const reordered = { roleColors: { Rival: '#123456', Ally: '#abcdef' }, theme: 'dark' };
  const key = writeRetryKey('preset', { name: 'Colors', appearance });
  expect(writeRetryKey('preset', { appearance: reordered, name: 'Colors' })).toBe(key);
  expect(writeRetryKey('preset', { name: 'Colors', appearance: { ...appearance, theme: 'light' } })).not.toBe(key);
  const source = { name: 'Copy', profileId: 'A', preferences: { appearance } };
  expect(writeRetryKey('profile', { ...source, profileId: 'B' })).not.toBe(writeRetryKey('profile', source));
  expect(writeRetryKey('profile', { ...source, preferences: { appearance: { ...appearance, theme: 'light' } } }))
    .not.toBe(writeRetryKey('profile', source));
  expect(writeRetryKey('ordered', [1, 2])).not.toBe(writeRetryKey('ordered', [2, 1]));
});

it('creation retries share an ID and in-flight request, then retire the ID on success or acknowledgement', async () => {
  const ids: string[] = [];
  const pending = Promise.withResolvers<string>();
  const first = trackCreation('new preset', (id) => { ids.push(id); return pending.promise; });
  expect(trackCreation('new preset', () => { throw new Error('must share pending request'); })).toBe(first);
  pending.reject(new Error('response lost'));
  await expect(first).rejects.toThrow('response lost');
  await trackCreation('new preset', async (id) => { ids.push(id); return 'saved'; });
  expect(ids[1]).toBe(ids[0]);
  await expect(flushPendingWrites()).resolves.toBeUndefined();
  await expect(trackCreation('new preset', async (id) => { ids.push(id); throw new Error('next attempt'); })).rejects.toThrow();
  expect(ids[2]).not.toBe(ids[0]);
  failedWrites.set([]);
  await trackCreation('new preset', async (id) => { ids.push(id); });
  expect(ids[3]).not.toBe(ids[2]);
});

it('waits for a related write without Promise.withResolvers in the browser', async () => {
  const list = sharedList(async () => {});
  const finish = list.begin('act');
  await list.read(async () => []);
  const original = Object.getOwnPropertyDescriptor(Promise, 'withResolvers')!;
  let waiting;
  try {
    Object.defineProperty(Promise, 'withResolvers', { value: undefined });
    waiting = list.beforeRelatedRead();
  } finally {
    Object.defineProperty(Promise, 'withResolvers', original);
    await finish();
  }
  await expect(waiting).resolves.toBeUndefined();
});

it('reset releases callers waiting for an overlapping write', async () => {
  const list = sharedList(async () => {});
  const finish = list.begin('act');
  await list.read(async () => []);
  const released = vi.fn();
  const waiting = list.beforeRelatedRead()!.then(released);
  list.reset();
  await Promise.resolve();
  expect(released).toHaveBeenCalledOnce();
  await finish();
  await waiting;
});

it.each(['success', 'reset'])('ignores a failed extra read superseded by %s', async (by) => {
  const old = Promise.withResolvers<{ id: string }[]>();
  const reload = (): Promise<void> => list.read(() => old.promise);
  const list = sharedList(reload);
  const finish = list.begin('act');
  await list.read(async () => []);
  const extra = finish();
  if (by === 'reset') list.reset();
  else await list.read(async () => [{ id: 'new' }]);
  old.reject(new Error('stale'));
  await extra;
  expect(get(missedReads).has(reload)).toBe(false);
});

it('an equal refresh keeps the list during edits but a hidden confirmed change still notifies', async () => {
  const original = { id: 'scout', name: 'Scout', data: {} };
  const pending = pendingRowEdits<typeof original>();
  const list = sharedList<typeof original>(async () => {}, pending.refresh);
  const finish = list.begin(original.id);
  const edit = pending.queue(original, { name: 'Draft' });
  const visible = [{ ...original, ...edit.optimistic }];
  list.set(visible);
  await list.read(async () => [{ ...original }]);
  expect(get(list)).toBe(visible);
  await list.read(async () => [{ ...original, name: 'Elsewhere' }]);
  expect(get(list)).not.toBe(visible);
  expect(get(list)).toEqual(visible);
  expect(edit.finish()?.name).toBe('Elsewhere');
  await finish();
});
