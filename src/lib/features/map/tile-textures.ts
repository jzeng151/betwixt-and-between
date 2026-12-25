import type { Assets, Texture } from 'pixi.js';

// A failed image should leave only its own cells flat.
export async function loadTileTextures(assets: typeof Assets, urls: Set<string>) {
	const textures = new Map<string, Texture>();
	await Promise.allSettled(Array.from(urls, async (url) => {
		textures.set(url, await assets.load<Texture>(url));
	}));
	return textures;
}
