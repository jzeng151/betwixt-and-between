import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { timelineFilter } from '$lib/features/timeline/filter-store.js';
import { get } from 'svelte/store';
import { isPlaying, playhead } from '$lib/features/timeline/playhead-store.js';

vi.mock('$lib/components/EntityDetail.svelte', () => ({ pendingEditMode: new Set() }));

vi.mock('$lib/os/windows-store.js', async () => {
	const { writable } = await import('svelte/store');
	return { windowStore: { ...writable([]), focusedWindow: () => ({ id: 'tl', appId: 'timeline' }) } };
});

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

it('lets the writer show all rows again without closing the focused timeline', async () => {
	timelineFilter.focus('storm');
	const view = await openTimeline();
	expect(view.container.querySelector('.row-dimmed [data-entity-id="town"]')).toBeInTheDocument();
	await fireEvent.click(view.getByRole('button', { name: 'Show all rows' }));
	expect(view.container.querySelector('.row-dimmed')).toBeNull();
	expect(get(timelineFilter).entityId).toBeNull();
});

it('does not carry a focused row into a reopened timeline', async () => {
	timelineFilter.focus('storm');
	const view = await openTimeline();
	expect(view.container.querySelector('.row-dimmed')).toBeInTheDocument();
	view.unmount();
	const reopened = await openTimeline();
	expect(reopened.container.querySelector('.row-dimmed')).toBeNull();
});

it('explains how to keep a location bright at the current moment', async () => {
	const view = await openTimeline();
	await fireEvent.click(view.getByRole('button', { name: 'What is Spotlight?' }));
	expect(view.getByRole('dialog')).toHaveTextContent(/World Map dims locations.*timeline range.*this moment/i);
});

it('pauses playback when the writer grabs the playhead', async () => {
	const view = await openTimeline();
	playhead.play(2, [0, 0.5, 1, 2]);
	const line = await view.findByRole('slider', { name: 'Spotlight position' });
	expect(get(isPlaying)).toBe(true);
	await fireEvent.pointerDown(line, { clientX: 0 });
	await fireEvent.pointerMove(window, { clientX: 300 });
	await fireEvent.pointerUp(window);
	expect(get(isPlaying)).toBe(false);
	expect(get(playhead)).toBeCloseTo(1);
});

it('steps a focused playhead by scene and leaves modified arrows alone', async () => {
	playhead.scrubTo(0);
	const view = await openTimeline();
	const line = await view.findByRole('slider', { name: 'Spotlight position' });
	line.focus();
	await fireEvent.keyDown(line, { key: 'ArrowRight', altKey: true });
	expect(get(playhead)).toBe(0);
	await fireEvent.keyDown(line, { key: 'ArrowRight' });
	expect(line).toHaveAttribute('aria-valuenow', '0.5');
	await fireEvent.keyDown(line, { key: 'ArrowLeft' });
	expect(get(playhead)).toBe(0);
	await fireEvent.keyDown(line, { key: 'End' });
	expect(get(playhead)).toBe(2);
	await fireEvent.keyDown(line, { key: 'Home' });
	expect(get(playhead)).toBe(0);
});
