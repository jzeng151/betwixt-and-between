import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import Window from '$lib/os/Window.svelte';

vi.mock('$lib/features/character/draft-window.svelte.js', () => ({
	provideDraftWindow: () => ({ edited: true, markEdited: vi.fn() })
}));

it('describes the consequences of discarding a character in the same window', () => {
	const { container } = render(Window, {
		id: 'draft', title: 'New Character', x: 0, y: 0, width: 600, height: 600,
		zIndex: 101, minimized: false, maximized: false
	});
	const prompt = container.querySelector('dialog')!;
	prompt.open = true;
	expect(prompt).toHaveAccessibleName('Discard this character draft?');
	expect(prompt).toHaveAccessibleDescription('Your edits and any attached notes will be lost.');
});
