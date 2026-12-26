import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import GridBrush from '$lib/features/map/PixiBrushLayer.svelte';
import FreeformBrush from '$lib/features/map/PixiFreeformBrushLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';
import { mapEventsStore } from '$lib/features/map/map-events-store.js';
import type { WorldMap } from '$lib/features/map/types.js';

vi.mock('pixi.js', () => {
	class Container {
		addChild() {}
		destroy() {}
	}
	class Graphics extends Container {
		clear() {}
		moveTo() {}
		lineTo() {}
		stroke() {}
		rect() {}
		fill() {}
	}
	return { Container, Graphics };
});
vi.mock('$lib/features/map/map-events-store.js', () => ({
	mapEventsStore: { create: vi.fn().mockResolvedValue({}), createCommand: vi.fn().mockResolvedValue(undefined) }
}));

const map = { id: 'map-a', width: 100, height: 100, gridType: 'square', gridCellsX: 10, gridCellsY: 10 } as WorldMap;
const pointer = { button: 0, pointerId: 1, getLocalPosition: () => ({ x: 20, y: 20 }) };

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	playhead.pause();
});

describe.each([
	['grid', GridBrush, 'paint_cells'],
	['freeform', FreeformBrush, 'paint_stroke']
] as const)('%s brush gesture', (_name, Brush, kind) => {
	const save = Brush === GridBrush ? mapEventsStore.createCommand : mapEventsStore.create;
	async function setup() {
		const viewport = Object.assign(new EventEmitter(), { addChild() {} });
		const options = {
			props: { active: true, activeMap: map },
			context: new Map([[PIXI_STAGE_CONTEXT, { viewport }]])
		};
		const view = Brush === GridBrush ? render(GridBrush, options) : render(FreeformBrush, options);
		await waitFor(() => expect(viewport.listenerCount('pointerdown')).toBe(1));
		return { viewport, view };
	}

	it('saves at the story time where the gesture started even if playback advances', async () => {
		const { viewport } = await setup();
		playhead.scrubTo(0.25);
		viewport.emit('pointerdown', pointer);
		playhead.scrubTo(1.75);
		viewport.emit('pointerup', pointer);
		const expected = expect.objectContaining({ tPosition: 0.25, kind });
		await waitFor(() => expect(save).toHaveBeenCalledWith('map-a', Brush === GridBrush ? [expected] : expected));
	});

	it.each(['map', 'tool'])('saves an interrupted drag only on its original map after a %s change', async (change) => {
		const { viewport, view } = await setup();
		viewport.emit('pointerdown', pointer);
		viewport.emit('pointermove', { ...pointer, getLocalPosition: () => ({ x: 60, y: 50 }) });
		const next = { active: true, activeMap: { ...map, id: 'map-b' } };
		await view.rerender(change === 'map' ? next : { active: false, activeMap: map });
		expect(save).toHaveBeenCalledTimes(1);
		expect(vi.mocked(save).mock.calls[0][0]).toBe('map-a');
		if (Brush === GridBrush) {
			const [, [chunk]] = vi.mocked(mapEventsStore.createCommand).mock.calls[0];
			expect(chunk.payloadJsonb).toMatchObject({ cells: [{ x: 2, y: 2 }, { x: 6, y: 5 }] });
		}
		await view.rerender(next);
		viewport.emit('pointerup', pointer);
		expect(save).toHaveBeenCalledTimes(1);
		viewport.emit('pointerdown', pointer);
		viewport.emit('pointerup', pointer);
		const expected = expect.objectContaining({ kind });
		await waitFor(() => expect(save).toHaveBeenCalledWith('map-b', Brush === GridBrush ? [expected] : expected));
	});

	it('abandons a cancelled drag and lets the next pointer paint', async () => {
		const { viewport } = await setup();
		viewport.emit('pointerdown', pointer);
		viewport.emit('pointercancel', pointer);
		viewport.emit('pointerup', pointer);
		expect(save).not.toHaveBeenCalled();
		const next = { ...pointer, pointerId: 2 };
		viewport.emit('pointerdown', next);
		viewport.emit('pointerup', next);
		expect(save).toHaveBeenCalledOnce();
	});

	it('ignores other pointers moving or lifting during a drag', async () => {
		const { viewport } = await setup();
		const other = { ...pointer, pointerId: 2, getLocalPosition: () => ({ x: 80, y: 70 }) };
		viewport.emit('pointerdown', pointer);
		viewport.emit('pointermove', other);
		viewport.emit('pointerupoutside', other);
		expect(save).not.toHaveBeenCalled();
		viewport.emit('pointerup', pointer);
		expect(save).toHaveBeenCalledOnce();
		const input = vi.mocked(save).mock.calls[0][1];
		const payload = (Array.isArray(input) ? input[0] : input).payloadJsonb;
		expect(payload).toMatchObject({ [Brush === GridBrush ? 'cells' : 'path']: [expect.anything()] });
	});
});
