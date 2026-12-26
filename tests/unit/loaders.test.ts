// Pins the refreshTimelineStores contract: each entity/interval pair loads in
// parallel, while overlapping mutation refreshes run in submission order.
import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/stores/entities.js', async () => {
	const { writable } = await import('svelte/store');
	return { entities: { ...writable([{ id: 'a', position: 0 }]), refreshAfterMutation: vi.fn() }, entityLoadStatus: writable('idle') };
});
vi.mock('$lib/features/timeline/intervals-store.js', () => ({
	intervals: { load: vi.fn() }
}));

import { entities, entityLoadStatus } from '$lib/stores/entities.js';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import { get } from 'svelte/store';
import { refreshTimelineStores, savedChanges, showSavedChange } from '../../src/lib/features/timeline/loaders.js';

const rows = entities as unknown as import('svelte/store').Writable<unknown[]>;
const publish = () => rows.set([{ id: 'a', position: 2 }]);

describe('refreshTimelineStores', () => {
	it('runs each load pair in parallel and serializes overlapping refreshes', async () => {
		let resolveEntities!: () => void;
		let resolveIntervals!: () => void;
		(entities.refreshAfterMutation as ReturnType<typeof vi.fn>).mockReturnValue(
			new Promise<void>((r) => {
				resolveEntities = r;
			})
		);
		(intervals.load as ReturnType<typeof vi.fn>).mockReturnValue(
			new Promise<void>((r) => {
				resolveIntervals = r;
			})
		);

		const first = refreshTimelineStores();
		const second = refreshTimelineStores();
		await Promise.resolve();

		expect(entities.refreshAfterMutation).toHaveBeenCalledTimes(1);
		expect(intervals.load).toHaveBeenCalledTimes(1);

		// Resolving only one is not enough.
		resolveEntities();
		resolveIntervals();
		await first;
		await Promise.resolve();
		expect(entities.refreshAfterMutation).toHaveBeenCalledTimes(2);
		expect(intervals.load).toHaveBeenCalledTimes(2);

		resolveEntities();
		resolveIntervals();
		await second;
	});

	it('does not retire a later saved move when an older read finishes', async () => {
		let finish!: () => void;
		vi.mocked(entities.refreshAfterMutation).mockImplementationOnce(() => new Promise<void>((resolve) => {
			entityLoadStatus.set('loading');
			finish = () => { publish(); entityLoadStatus.set('ready'); resolve(); };
		}));
		vi.mocked(intervals.load).mockResolvedValue(undefined);
		showSavedChange({ kind: 'act', id: 'a', position: 1 });
		const first = refreshTimelineStores();
		await Promise.resolve();
		const next = { kind: 'scene', id: 's', parentId: 'a', position: 0 } as const;
		showSavedChange(next);
		finish();
		await first;
		expect(get(savedChanges)).toEqual([next]);
		vi.mocked(entities.refreshAfterMutation).mockImplementationOnce(async () => {
			entityLoadStatus.set('loading');
			publish();
			entityLoadStatus.set('ready');
		});
		await refreshTimelineStores();
		expect(get(savedChanges)).toEqual([]);
	});

	it('retires the saved order on an entity snapshot even when related reads leave the status in error', () => {
		showSavedChange({ kind: 'act', id: 'a', position: 1 });
		entityLoadStatus.set('loading');
		entityLoadStatus.set('error');
		expect(get(savedChanges)).toHaveLength(1);
		entityLoadStatus.set('loading');
		// Unrelated optimistic edits during the request still retain the original act.
		rows.update(rows => [...rows, { id: 'other' }]);
		expect(get(savedChanges)).toHaveLength(1);
		// The entity store publishes the list before reporting a missed links read.
		publish();
		entityLoadStatus.set('error');
		expect(get(savedChanges)).toEqual([]);
	});
});
