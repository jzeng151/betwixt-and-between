import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { timelineFilter } from '$lib/features/timeline/filter-store.js';
import { playhead } from '$lib/features/timeline/playhead-store.js';

vi.mock('$lib/components/EntityDetail.svelte', () => ({ pendingEditMode: new Set() }));

const entries = [
	{ id: 'a', type: 'Act', name: 'Setup' },
	{ id: 'b', type: 'Act', name: 'Return' },
	{ id: 's1', type: 'Scene', name: 'Opening', parentId: 'a' },
	{ id: 's2', type: 'Scene', name: 'Hook', parentId: 'a' },
	{ id: 'storm', type: 'Event', name: 'Storm', data: { color: '#2dd4bf' } },
	{ id: 'town', type: 'Location', name: 'Harbor' }
];
const ranges = ['storm', 'town'].map((entityId) => ({
	id: `${entityId}-1`, entityId, startActId: 'a', endActId: 'a', startPosition: 0, endPosition: 1
}));

beforeEach(() => {
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(600);
	vi.stubGlobal('fetch', vi.fn(async (url) => Response.json(url === '/api/entities' ? entries : ranges)));
});

afterEach(() => {
	cleanup();
	playhead.dismiss();
	timelineFilter.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function openTimeline() {
	const view = render(Timeline);
	await waitFor(() => expect(view.queryByText('Loading…')).not.toBeInTheDocument());
	return view;
}

it('shows the chosen event color on its bar and palette dot', async () => {
	const { container } = await openTimeline();
	expect(container.querySelector('.interval-bar.event .bar-activate rect')).toHaveAttribute('fill', '#2dd4bf');
	expect(container.querySelector('[data-entity-id="storm"] .palette-dot')).toHaveStyle({ background: '#2dd4bf' });
});
