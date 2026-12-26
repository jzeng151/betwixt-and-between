import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import Terrain from '$lib/features/map/PixiTerrainTileLayer.svelte';
import Water from '$lib/features/map/PixiWaterLayer.svelte';
import { PIXI_STAGE_CONTEXT } from '$lib/features/map/pixi-context.js';
import type { WorldMap } from '$lib/features/map/types.js';

const { sprites } = vi.hoisted(() => ({ sprites: vi.fn() }));
vi.mock('pixi.js', () => ({
	Container: class {
		addChild() {}
		addChildAt() {}
		removeChildren() { return []; }
		destroy() {}
	},
	Graphics: class {
		rect() { return this; }
		fill() {}
	},
	Sprite: class {
		constructor(texture: string) { sprites(texture); }
	},
	Assets: {
		async load(url: string | string[]) {
			if (url.includes('broken')) throw new Error('missing image');
			return url;
		}
	}
}));
vi.mock('$lib/features/map/terrain-tilesets.js', () => ({
	loadTerrainManifest: async () => ({}),
	isWaterKey: (key: string) => key.startsWith('water'),
	tileUrlForKey: (_: unknown, key: string) => key,
	waterTileUrl: (_: unknown, key: string) => key.replace('water-', '')
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

it.each([['terrain', Terrain, ''], ['water', Water, 'water-']] as const)(
	'%s still draws the working tile when another texture fails', async (_, Layer, prefix) => {
		const onReady = vi.fn();
		const activeMap = { id: 'map', width: 100, height: 100, gridType: 'square', gridCellsX: 2, gridCellsY: 2 } as WorldMap;
		const cells = ['working', 'broken'].map((name, x) => ({ x, y: 0, biome: prefix + name }));
		render(Layer, {
			props: { activeMap, cells, onReady },
			context: new Map([[PIXI_STAGE_CONTEXT, { viewport: { addChild() {} } }]])
		});
		await waitFor(() => expect(onReady).toHaveBeenCalledWith('map'));
		expect(sprites.mock.calls).toEqual([['working']]);
	}
);
