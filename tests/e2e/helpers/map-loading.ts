import type { Locator } from '@playwright/test';

// Polling can miss a one-frame flash while the layer composition changes.
export async function watchLoading(win: Locator) {
	return win.evaluateHandle(el => {
		const messages: string[] = [];
		new MutationObserver(changes => {
			for (const change of changes) for (const node of change.addedNodes) {
				if (node instanceof Element && node.matches('.map-loading-overlay')) messages.push(node.textContent!.trim());
			}
		}).observe(el, { subtree: true, childList: true });
		return messages;
	});
}
