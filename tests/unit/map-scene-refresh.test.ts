import { expect, it, vi } from 'vitest';
import { intervals } from '../../src/lib/features/timeline/intervals-store.js';
import { saveSceneChanges } from '../../src/lib/features/map/region-save.js';
import type { Entity } from '../../src/lib/stores/entities.js';

it('stops before trimming when the split resolves without publishing the right half', async () => {
	const row = { id: 'range', entityId: 'port', startActId: 'act', endActId: 'act',
		startPosition: 0, endPosition: 1, startSceneId: 'a', endSceneId: 'c' };
	const ids = ['a', 'b', 'c'];
	const scenes = new Map([['act', ids.map(id => ({ id }) as Entity)]]);
	vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([row])).mockRejectedValue(new Error('offline')));
	try {
		await intervals.load();
		// A store that records missed reads can resolve despite a failed refresh.
		const split = vi.spyOn(intervals, 'splitIntervalAt').mockResolvedValue(undefined);
		const trim = vi.spyOn(intervals, 'updateInterval').mockResolvedValue({ ...row, createdAt: 0, updatedAt: 0 });
		await expect(saveSceneChanges('port', new Set(ids), new Set(['a', 'c']), scenes)).rejects.toThrow();
		expect(split).toHaveBeenCalledOnce();
		expect(trim).not.toHaveBeenCalled();
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});
