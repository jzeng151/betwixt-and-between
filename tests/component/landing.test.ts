import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import Landing from '../../src/routes/+page.svelte';

afterEach(cleanup);

it('offers visitors a readable example before asking them to open a workspace', () => {
	render(Landing);
	const guide = screen.getByRole('link', { name: 'Explore the field guide' });
	expect(guide).toHaveAttribute('href', '#field-guide');
	expect(document.querySelector('#field-guide')).toContainElement(screen.getByRole('heading', { name: 'The Ashenveil crossing' }));
	for (const name of ['Story Graph', 'Timeline', 'World Map']) {
		expect(screen.getByRole('figure', { name })).toBeInTheDocument();
	}
});
