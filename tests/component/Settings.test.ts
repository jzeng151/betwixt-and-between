import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import Settings from '$lib/components/apps/Settings.svelte';
import { versionError, PreferencesMigrationError, __setStorageForTesting, __reloadFromStorageForTesting } from '$lib/os/preferences-store.js';
import { __resetSyncForTesting, __setFetchForTesting, hydratePreferences, applyPreferencePatch, flushPendingPreferences } from '$lib/os/preferences-sync.js';

vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __setStorageForTesting(window.localStorage);
  __reloadFromStorageForTesting();
  __resetSyncForTesting();
});

it('opens without saving and warns if another tab upgrades before an editor change', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ profiles: [], builtins: [], user: [] }));
  let raw = JSON.stringify({ schemaVersion: 5 });
  const setItem = vi.fn((_key: string, value: string) => { raw = value; });
  __setStorageForTesting({ getItem: () => raw, setItem });
  __reloadFromStorageForTesting();
  const ui = render(Settings);
  await fireEvent.click(ui.getByRole('button', { name: 'Editor' }));
  expect(setItem).not.toHaveBeenCalled();
  raw = JSON.stringify({ schemaVersion: 6 });
  await fireEvent.click(ui.getByRole('checkbox', { name: /link preview/i }));
  expect(setItem).not.toHaveBeenCalled();
  expect(ui.getByRole('alert')).toHaveTextContent(/reload/i);
});

it('warns when an editor change cannot be saved locally and clears on retry', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ profiles: [], builtins: [], user: [] }));
  const setItem = vi.fn().mockImplementationOnce(() => { throw new Error('quota exceeded'); });
  __setStorageForTesting({ getItem: () => null, setItem });
  __reloadFromStorageForTesting();
  const ui = render(Settings);
  await fireEvent.click(ui.getByRole('button', { name: 'Editor' }));
  const checkbox = ui.getByRole('checkbox', { name: /link preview/i });
  await fireEvent.click(checkbox);
  expect(checkbox).not.toBeChecked();
  expect(ui.getByRole('alert')).toHaveTextContent(/could not save.*browser/i);
  await fireEvent.click(checkbox);
  expect(setItem).toHaveBeenCalledTimes(2);
  expect(ui.queryByRole('alert')).not.toBeInTheDocument();
});

it('warns when the saved settings could not be upgraded', () => {
  vi.stubGlobal('fetch', async () => Response.json({ profiles: [], builtins: [], user: [] }));
  versionError.set(new PreferencesMigrationError());
  const ui = render(Settings);
  expect(ui.getByRole('alert')).toHaveTextContent(/update the app and reload/i);
});

it('explains a paused profile save and lets the writer retry it in Settings', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ profiles: [], builtins: [], user: [] }));
  let profileId = 'original';
  const saved: unknown[] = [];
  __setFetchForTesting(async (_, init) => {
    if (init?.method !== 'PATCH') return Response.json({ data: {}, version: 1, profileId, userId: 'writer', storyId: 'story' });
    if (profileId !== 'original') return Response.json({ message: 'stale version' }, { status: 409 });
    saved.push(JSON.parse(String(init.body)));
    return Response.json({ version: 2 });
  });
  await hydratePreferences();
  const ui = render(Settings);
  applyPreferencePatch({ set: { appearance: { accentColor: '#abcdef' } } });
  profileId = 'other';
  await expect(flushPendingPreferences()).rejects.toThrow(/profile/);
  expect(ui.getByRole('alert')).toHaveTextContent(/accent color.*kept in this tab/i);
  expect(ui.getByRole('button', { name: 'Discard my change' })).toBeEnabled();
  const light = ui.getByRole('radio', { name: 'Light' });
  light.click();
  expect(light).not.toBeChecked();
  expect(light).toBeDisabled();
  expect(ui.getByLabelText('Accent Color')).toBeDisabled();
  await fireEvent.click(ui.getByRole('button', { name: 'Editor' }));
  const preview = ui.getByRole('checkbox', { name: /link preview/i });
  const before = (preview as HTMLInputElement).checked;
  await fireEvent.click(preview);
  expect((preview as HTMLInputElement).checked).toBe(!before);
  await fireEvent.click(ui.getByRole('button', { name: 'Appearance' }));
  profileId = 'original';
  await fireEvent.click(ui.getByRole('button', { name: /retry save/i }));
  await vi.waitFor(() => expect(ui.queryByRole('alert')).not.toBeInTheDocument());
  expect(ui.getByRole('heading', { name: 'Appearance' })).toHaveFocus();
  expect(ui.getByRole('radio', { name: 'Dark' })).toBeChecked();
  expect(ui.getByRole('radio', { name: 'Light' })).toBeEnabled();
  expect(saved).toMatchObject([{ profileId: 'original', set: { appearance: { accentColor: '#abcdef' } } }]);
});

it('allows a fresh check for a deleted profile and reloads the active appearance', async () => {
  let profileId = 'original';
  const profiles = [{ profileId, name: 'Draft', isActive: true }];
  vi.stubGlobal('fetch', async () => Response.json({ profiles, builtins: [], user: [] }));
  __setFetchForTesting(async (url, init) => {
    if (String(url).endsWith('/profiles')) return Response.json({ profiles: [{ profileId, name: 'Other', isActive: true }] });
    if (init?.method === 'PATCH') return Response.json({}, { status: 409 });
    return Response.json({ data: { appearance: { accentColor: '#123456' } }, version: 1, profileId, userId: 'writer', storyId: 'story' });
  });
  await hydratePreferences();
  const ui = render(Settings);
  await ui.findByText('Profile: Draft');
  applyPreferencePatch({ set: { appearance: { accentColor: '#abcdef' } } });
  profileId = 'other';
  await expect(flushPendingPreferences()).rejects.toThrow(/profile/);
  await fireEvent.click(ui.getByRole('button', { name: 'Retry save' }));
  await vi.waitFor(() => expect(ui.getByRole('alert')).toHaveTextContent(/deleted/i));
  expect(ui.getByRole('alert')).toHaveTextContent(/accent.*Draft/i);
  expect(ui.getByRole('button', { name: 'Retry save' })).toBeEnabled();
  await fireEvent.click(ui.getByRole('button', { name: 'Discard my change' }));
  await vi.waitFor(() => expect(ui.queryByRole('alert')).toBeNull());
  expect(ui.getByRole('heading', { name: 'Appearance' })).toHaveFocus();
  expect(ui.getByLabelText('Accent Color')).toHaveValue('#123456');
  expect(ui.getByLabelText('Accent Color')).toBeEnabled();
});

it.each(['GET', 'body', 'profiles', 'PATCH', 'discard'])('unlocks Settings after a stalled %s recovery at 30 seconds', async (stage) => {
  vi.stubGlobal('fetch', async () => Response.json({ profiles: [], builtins: [], user: [] }));
  let profileId = 'original';
  let recovering = false;
  const stuck = new Promise<Response>(() => {});
  __setFetchForTesting(async (url, init) => {
    if (init?.method === 'PATCH') return recovering ? stuck : Response.json({}, { status: 409 });
    if (recovering) {
      if (stage === 'GET' || stage === 'discard' || String(url).endsWith('/profiles')) return stuck;
      if (stage === 'body') return Object.assign(Response.json({}), { json: () => stuck });
    }
    return Response.json({ data: {}, version: 1, profileId, userId: 'writer', storyId: 'story' });
  });
  await hydratePreferences();
  const ui = render(Settings);
  applyPreferencePatch({ set: { graph: { showGhostTrails: true } } });
  profileId = 'other';
  await expect(flushPendingPreferences()).rejects.toThrow(/switched profiles/);
  recovering = true;
  if (stage !== 'profiles') profileId = 'original';
  const button = (name: string) => ui.getByRole('button', { name });
  vi.useFakeTimers();
  try {
    await fireEvent.click(button(stage === 'discard' ? 'Discard my change' : 'Retry save'));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(button('Retry save')).toBeDisabled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.getByRole('alert')).toHaveTextContent(/ghost trails.*connection/i);
    expect(ui.getByRole('alert').textContent?.includes('The last save may already have been stored.')).toBe(stage === 'PATCH');
    for (const name of ['Discard my change', 'Retry save', 'Account', 'Stories']) expect(button(name)).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});

it('fetches profiles once per active ID, even when the list reflects another tab', async () => {
  let profileId = 'local';
  __setFetchForTesting(async () => Response.json({ data: {}, version: 1, profileId }));
  await hydratePreferences();
  let requests = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.endsWith('/profiles')) return Response.json({ builtins: [], user: [] });
    // Bound a runaway refresh so the failing case cannot starve the test runner.
    if (++requests > 2) return new Promise<Response>(() => {});
    return Response.json({ profiles: [{ profileId: 'other', isActive: true, name: `Remote ${requests}` }] });
  });
  const ui = render(Settings);
  await ui.findByText('Profile: Remote 1');
  await tick();
  expect(requests).toBe(1);
  profileId = 'next';
  await hydratePreferences();
  await ui.findByText('Profile: Remote 2');
  await tick();
  expect(requests).toBe(2);
});
