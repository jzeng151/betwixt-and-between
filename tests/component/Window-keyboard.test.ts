import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Window from '$lib/os/Window.svelte';
import { windowStore } from '$lib/os/windows-store.js';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	document.documentElement.style.removeProperty('--taskbar-height');
});

describe('Window keyboard resizing', () => {
	it('leaves geometry shortcuts with extra modifiers to the browser', () => {
		const focus = vi.spyOn(windowStore, 'focus').mockImplementation(() => {});
		const view = render(Window, {
			props: {
				id: 'window-1', title: 'Test', x: 0, y: 0, width: 300, height: 248,
				zIndex: 1, minimized: false, maximized: false
			}
		});
		const titlebar = view.getByRole('toolbar');
		for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
			const event = new KeyboardEvent('keydown', {
				key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true, ...modifier
			});
			titlebar.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		expect(focus).not.toHaveBeenCalled();
	});

	it('caps growth at the usable viewport edge', async () => {
		Object.defineProperties(window, {
			innerWidth: { value: 800, configurable: true },
			innerHeight: { value: 600, configurable: true }
		});
		const resize = vi.spyOn(windowStore, 'resize').mockImplementation(() => {});
		const view = render(Window, {
			props: {
				id: 'window-1', title: 'Test', x: 500, y: 300, width: 300, height: 248,
				zIndex: 1, minimized: false, maximized: false
			}
		});
		const titlebar = view.getByRole('toolbar');

		await fireEvent.keyDown(titlebar, { key: 'ArrowRight', altKey: true, shiftKey: true });
		await fireEvent.keyDown(titlebar, { key: 'ArrowDown', altKey: true, shiftKey: true });

		expect(resize).toHaveBeenNthCalledWith(1, 'window-1', 300, 248);
		expect(resize).toHaveBeenNthCalledWith(2, 'window-1', 300, 256);
	});

	it.each([
		{ height: 212, top: 300, grown: 220 },
		{ height: 248, top: 272, grown: 248 }
	])('keeps a $height px window above a taller dock without shrinking it on Grow', async ({ height, top, grown }) => {
		Object.defineProperties(window, {
			innerWidth: { value: 800, configurable: true },
			innerHeight: { value: 600, configurable: true }
		});
		document.documentElement.style.setProperty('--taskbar-height', '80px');
		const resize = vi.spyOn(windowStore, 'resize').mockImplementation(() => {});
		const view = render(Window, {
			props: {
				id: 'window-1', title: 'Test', x: 500, y: 300, width: 300, height,
				zIndex: 1, minimized: false, maximized: false
			}
		});

		expect(view.getByRole('dialog').style.top).toBe(`${top}px`);
		await fireEvent.keyDown(view.getByRole('toolbar'), {
			key: 'ArrowDown', altKey: true, shiftKey: true
		});

		expect(resize).toHaveBeenCalledWith('window-1', 300, grown);
	});
});
