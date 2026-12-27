import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PlayerDock from '$lib/features/timeline/PlayerDock.svelte';
import Timeline from '$lib/features/timeline/Timeline.svelte';
import { timelineFilter } from '$lib/features/timeline/filter-store.js';
import { get } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';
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
	vi.useRealTimers();
	failedWrites.set([]);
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

function actNames(container: HTMLElement) {
	return [...container.querySelectorAll('.act-name')].map((node) => node.textContent);
}

it('shows the saved act order before the read finishes and retries only the read', async () => {
	const view = await openTimeline();
	let rejectRead!: (err: Error) => void;
	const blocked = new Promise<Response>((_, reject) => { rejectRead = reject; });
	const writes: string[] = [];
	const reads = vi.fn().mockReturnValueOnce(blocked).mockResolvedValueOnce(Response.json([
		{ ...entries[1], name: 'Return (updated)' }, entries[0], ...entries.slice(2)
	]));
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') {
			writes.push(url);
			return Response.json({ ...entries[0], position: 1 });
		}
		return url === '/api/entities' ? reads() : Response.json(ranges);
	}));
	await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
	await waitFor(() => expect(reads).toHaveBeenCalledOnce());
	const whilePending = actNames(view.container);
	rejectRead(new Error('Failed to fetch'));
	const alert = await view.findByRole('alert');
	expect(whilePending).toEqual(['Return', 'Setup']);
	expect(actNames(view.container)).toEqual(['Return', 'Setup']);
	expect(alert).toHaveTextContent(/saved.*refresh/i);
	await fireEvent.click(view.getByRole('button', { name: 'Refresh timeline' }));
	await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
	expect(actNames(view.container)).toEqual(['Return (updated)', 'Setup']);
	expect(writes).toEqual(['/api/entities/a']);
});

it('keeps the saved order for drops when Setup is renamed during a failed entity read', async () => {
	const view = await openTimeline();
	let rejectRead!: (error: Error) => void;
	const read = new Promise<Response>((_, reject) => { rejectRead = reject; });
	const readEntities = vi.fn(() => read);
	let finishRename!: (response: Response) => void;
	const rename = new Promise<Response>(resolve => { finishRename = resolve; });
	const drops: string[] = [];
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') return JSON.parse(options.body).name
			? rename : Response.json({ ...entries[0], position: 1 });
		if (url === '/api/entities') return readEntities();
		if (options?.method === 'POST') {
			drops.push(JSON.parse(options.body).startActId);
			return Response.json({ ...ranges[1], id: 'new', startActId: 'b', endActId: 'b' });
		}
		return Response.json([{ ...ranges[0], startPosition: 1, endPosition: 2 }]);
	}));
	await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
	await waitFor(() => expect(readEntities).toHaveBeenCalledOnce());
	const saving = entities.updateEntity('a', { name: 'Renamed' });
	await view.findByRole('button', { name: 'Renamed' });
	rejectRead(new Error('Offline'));
	await view.findByRole('alert');
	await waitFor(() => expect(view.queryByText('Still saving the last change.')).toBeNull());
	const order = actNames(view.container);
	const drop = Object.assign(new MouseEvent('drop', { clientX: 10, bubbles: true }), {
		dataTransfer: { types: ['application/x-betwixt-v2-entity'], getData: () => 'town' }
	});
	await fireEvent(view.getByRole('region', { name: 'Timeline track' }), drop);
	finishRename(Response.json({ ...entries[0], name: 'Renamed', position: 1 }));
	await saving;
	expect({ order, drops }).toEqual({ order: ['Return', 'Renamed'], drops: ['b'] });
});

it('keeps a confirmed cross-act scene move if the entity read fails', async () => {
	const view = await openTimeline();
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') return Response.json({ ...entries[2], parentId: 'b', position: 0 });
		if (url === '/api/entities') throw new Error('Failed to fetch');
		return Response.json(ranges);
	}));
	const cell = view.getByRole('button', { name: /Select Opening/ });
	cell.focus();
	await fireEvent.keyDown(cell, { key: 'ArrowDown', altKey: true });
	await view.findByRole('alert');
	const moved = view.container.querySelector('[data-act-id="b"] .scene-name');
	expect(moved).toHaveTextContent('Opening');
	await waitFor(() => expect(moved?.parentElement).toHaveFocus());
	expect(view.container.querySelector('[data-act-id="a"] .scene-name')).toHaveTextContent('Hook');
});

it.each(['/api/entities', '/api/intervals'])('shows the saved deletion and reparenting when %s fails', async (blocked) => {
	const view = await openTimeline();
	playhead.scrubTo(2);
	await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
	const remaining = [entries[1], ...entries.slice(2, 4).map((row) => ({ ...row, parentId: 'b' }))];
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'DELETE') return new Response(null, { status: 204 });
		if (url === blocked) throw new Error('Failed to fetch');
		return Response.json(url === '/api/entities' ? remaining : []);
	}));
	await fireEvent.click(view.getByRole('button', { name: 'Delete' }));
	await waitFor(() => expect(view.container.querySelector('.delete-confirm')).toBeNull());
	expect(actNames(view.container)).toEqual(['Return']);
	expect(get(playhead)).toBe(1);
	expect(view.container.querySelectorAll('[data-act-id="b"] .scene-name')).toHaveLength(2);
	expect(await view.findByRole('alert')).toHaveTextContent(/saved.*refresh/i);
	expect(view.getByRole('button', { name: 'Refresh timeline' })).toBeEnabled();
});

it('warns when deleting the only act will also delete its scenes', async () => {
	const list = [...entries.filter(row => row.id !== 'b'), { id: 's3', type: 'Scene', name: 'Clue', parentId: 'a' }];
	vi.stubGlobal('fetch', vi.fn(async url => Response.json(url === '/api/entities' ? list : [])));
	const view = await openTimeline();
	await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
	expect(view.container.querySelector('.delete-confirm-msg')).toHaveTextContent('Its 3 scenes will be deleted too.');
});

it('counts affected time ranges without promising deletion when scenes can move', async () => {
	const view = await openTimeline();
	await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
	expect(view.getByRole('radio', { name: 'Return' })).toBeChecked();
	expect(view.container.querySelector('.delete-confirm-msg')).toHaveTextContent('2 time ranges are affected.');
});

it('keeps a failed delete until Cancel, then clears only that failed write', async () => {
	const other = { message: 'Unsaved note', retryKey: 'note' };
	failedWrites.set([other]);
	const view = await openTimeline();
	await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
	vi.stubGlobal('fetch', vi.fn(async () => new Response('Refused', { status: 400 })));
	await fireEvent.click(view.getByRole('button', { name: 'Delete' }));
	expect(await view.findByRole('alert')).toHaveTextContent(/could not delete/i);
	expect(view.getByRole('button', { name: 'Delete' })).toBeEnabled();
	expect(actNames(view.container)).toEqual(['Setup', 'Return']);
	expect(get(failedWrites)).toContainEqual(expect.objectContaining({ retryKey: 'delete-act:a' }));
	await fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
	expect(get(failedWrites)).toEqual([other]);
});

it('keeps the scene draft after batch rejection, then saves every name once despite a failed refresh', async () => {
	const view = await openTimeline();
	const saved: string[] = [];
	const writes: string[] = [];
	let reject = true;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method !== 'POST') {
			if (saved.length) throw new Error('Failed to fetch');
			return Response.json(entries);
		}
		writes.push(url);
		const body = JSON.parse(options.body);
		const rows = body.entities ?? [body];
		const names = rows.map((row: { name: string }) => row.name);
		if (reject && names.includes('Reveal')) {
			reject = false;
			return new Response('Rejected', { status: 400 });
		}
		saved.push(...names);
		return Response.json(rows.map((row: { name: string }) => ({ ...row, id: row.name })));
	}));
	await fireEvent.click(view.getByText('Break into scenes'));
	const input = view.getByPlaceholderText('One scene name per line');
	await fireEvent.input(input, { target: { value: 'Clue\nReveal' } });
	await fireEvent.click(view.getByText('Save scenes'));
	await waitFor(() => expect(view.container.querySelector('.scene-error')).not.toBeNull());
	expect(input).toHaveValue('Clue\nReveal');
	await fireEvent.click(view.getByText('Save scenes'));
	await waitFor(() => expect(saved).toContain('Reveal'));
	expect(saved).toEqual(['Clue', 'Reveal']);
	expect(writes).toEqual(['/api/entities/batch', '/api/entities/batch']);
	expect(await view.findByRole('alert')).toHaveTextContent(/saved.*refresh/i);
	expect(view.queryByText('Save scenes')).toBeNull();
	expect([...view.container.querySelectorAll('[data-act-id="b"] .scene-name')].map((node) => node.textContent))
		.toEqual(['Clue', 'Reveal']);
});

it.each([
	['Setup', 'a', 's1,s2', 'added', 'b'],
	['Setup', 'a', 's1,s2', 'added', null],
	['Setup', 'a', 's1,s2', 'moved', null],
	['Return', 'b', '', 'added', null],
	['Return', 'b', '', 'moved', null]
] as const)(
	'guards deletion of %s (%s) with scenes [%s] when a scene is %s in another tab (move target: %s)',
	async (name, id, expected, change, target) => {
		const incoming = { id: 'new', type: 'Scene', name: 'New', parentId: id };
		const other = id === 'a' ? 'b' : 'a';
		let list = change === 'moved' ? [...entries, { ...incoming, parentId: other }] : entries;
		const message = 'The scenes in this act have changed. Nothing was deleted. Review the act and try again.';
		const deletes: URLSearchParams[] = [];
		vi.stubGlobal('fetch', vi.fn(async (url, options) => {
			if (options?.method === 'DELETE') {
				deletes.push(new URL(url, 'http://localhost').searchParams);
				return Response.json({ message }, { status: 409 });
			}
			return Response.json(url === '/api/entities' ? list : ranges);
		}));
		const view = await openTimeline();
		const row = (act: string) => view.container.querySelector(`[data-act-id="${act}"]`);
		if (change === 'moved') expect(row(other)).toHaveTextContent('New');
		await fireEvent.click(view.getByRole('button', { name: `Delete ${name}` }));
		if (expected && !target) await fireEvent.click(view.getByText('Delete scenes too'));
		// A background entity refresh must not silently authorize deleting the new scene.
		list = [...entries, incoming];
		await entities.load({ fresh: true });
		await waitFor(() => expect(row(id)).toHaveTextContent('New'));
		const confirm = () => view.getByRole('button', { name: 'Delete' });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await fireEvent.click(confirm());
		await vi.advanceTimersByTimeAsync(0);
		expect(deletes[0].get('expectedSceneIds')).toBe(expected);
		expect(deletes[0].get('moveScenesTo')).toBe(target);
		expect(view.getByRole('alert')).toHaveTextContent(message);
		expect(view.container.querySelector('.reparent-label')).toHaveTextContent(id === 'a' ? 'Move 3 scenes' : 'Move 1 scene');
		expect(confirm()).toBeDisabled();
		await fireEvent.click(confirm());
		expect(deletes).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(confirm()).toBeEnabled();
		await fireEvent.click(confirm());
		await vi.advanceTimersByTimeAsync(0);
		expect(deletes[1].get('expectedSceneIds')).toBe([expected, 'new'].filter(Boolean).join(','));
		expect(deletes[1].get('moveScenesTo')).toBe(id === 'a' ? 'b' : 'a');
	}
);

it('requires a successful prompt refresh after a plain-text conflict, without repeating DELETE', async () => {
	const view = await openTimeline();
	await fireEvent.click(view.getByRole('button', { name: 'Delete Return' }));
	let deletes = 0;
	let offline = true;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'DELETE') {
			deletes++;
			return new Response('The scenes changed. Nothing was deleted.', { status: 409 });
		}
		if (offline) throw new Error('Failed to fetch');
		return Response.json(url === '/api/entities'
			? [...entries, { id: 'new', type: 'Scene', name: 'New', parentId: 'b' }]
			: ranges);
	}));
	const confirm = view.getByRole('button', { name: 'Delete' });
	await fireEvent.click(confirm);
	const retry = await view.findByRole('button', { name: 'Refresh prompt' });
	expect(view.getByRole('alert')).toHaveTextContent('The scenes changed. Nothing was deleted.');
	expect(confirm).toBeDisabled();
	expect(get(failedWrites)).toEqual([]);
	offline = false;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	await fireEvent.click(retry);
	await vi.advanceTimersByTimeAsync(1000);
	expect(confirm).toBeEnabled();
	expect(view.container.querySelector('.reparent-label')).toHaveTextContent('Move 1 scene');
	expect(deletes).toBe(1);
});

it('uses the newer list in both windows when Story Player reloads after a failed move refresh', async () => {
	const view = await openTimeline();
	let reads = 0;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') return Response.json({ ...entries[0], position: 1 });
		if (url !== '/api/entities') return Response.json(ranges);
		if (++reads === 1) throw new Error('Offline');
		return Response.json([
			{ id: 'p', type: 'Act', name: 'Prologue', position: 0 },
			{ ...entries[1], position: 1 }, { ...entries[0], position: 2 }, ...entries.slice(2)
		]);
	}));
	await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
	await view.findByRole('alert');
	expect(actNames(view.container)).toEqual(['Return', 'Setup']);
	playhead.scrubTo(1);
	const load = vi.spyOn(entities, 'load');
	const player = render(PlayerDock, { props: { winId: 'player', pinned: false } });
	// Check both windows when the Player's shared read completes, not halfway through publication.
	await load.mock.results[0].value;
	expect(reads).toBe(2);
	await waitFor(() => expect(actNames(view.container)).toEqual(['Prologue', 'Return', 'Setup']));
	expect(player.container.querySelector('.player-label')).toHaveTextContent('Return');
});

it.each(['lost reply', 'truncated reply', 'offline read'])('checks the scene list before retrying a batch after %s', async (failure) => {
	const view = await openTimeline();
	const saved: Array<{ id: string; name: string }> = [];
	let offline = failure === 'offline read';
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'POST') {
			for (const scene of JSON.parse(options.body).entities) saved.push({ ...scene, id: `scene-${saved.length}` });
			if (failure === 'truncated reply') return new Response('{');
			throw new TypeError('Failed to fetch');
		}
		if (offline) throw new Error('Offline');
		return Response.json(url === '/api/entities' ? [...entries, ...saved] : ranges);
	}));
	await fireEvent.click(view.getByText('Break into scenes'));
	const input = view.getByPlaceholderText('One scene name per line');
	await fireEvent.input(input, { target: { value: 'Clue\nClue\nReveal' } });
	await fireEvent.click(view.getByText('Save scenes'));
	await waitFor(() => expect(view.container).toHaveTextContent("Couldn't confirm the change. Check the acts and scenes."));
	offline = false;
	if (failure === 'offline read') await fireEvent.click(view.getByRole('button', { name: 'Check again' }));
	await waitFor(() => expect(view.container).toHaveTextContent('Clue, Clue, Reveal'));
	await fireEvent.click(view.getByRole('button', { name: /Save scenes|Check scenes/ }));
	expect(saved.map((row) => row.name)).toEqual(['Clue', 'Clue', 'Reveal']);
	await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('Clue, Clue, Reveal'));
	expect(input).toHaveValue('Clue\nClue\nReveal');
	expect(view.queryByText('Save scenes')).toBeNull();
});

it('focuses the adjacent act after deletion and Add act after the final deletion', async () => {
	const view = await openTimeline();
	let rows = [...entries];
	vi.stubGlobal('fetch', vi.fn(async (url: string, options) => {
		if (options?.method === 'DELETE') {
			const id = url.split('?')[0].split('/').pop();
			rows = rows.filter((row) => row.id !== id && row.parentId !== id);
			return new Response(null, { status: 204 });
		}
		return Response.json(url === '/api/entities' ? rows : []);
	}));
	for (const [name, target] of [['Setup', 'Return'], ['Return', 'Add act']]) {
		await waitFor(() => expect(view.getByRole('button', { name: `Delete ${name}` })).toBeEnabled());
		await fireEvent.click(view.getByRole('button', { name: `Delete ${name}` }));
		const confirm = view.getByRole('button', { name: 'Delete' });
		confirm.focus();
		await fireEvent.click(confirm);
		await waitFor(() => expect(confirm).not.toBeInTheDocument());
		await waitFor(() => expect(view.getByRole('button', { name: target })).toHaveFocus());
	}
});

it('moves focus from a removed scene to its sibling or parent, not away from other controls', async () => {
	const view = await openTimeline();
	const opening = view.getByRole('button', { name: /Select Opening/ });
	opening.focus();
	let rows = entries.filter((row) => row.id !== 's1');
	vi.stubGlobal('fetch', vi.fn(async () => Response.json(rows)));
	await entities.load({ fresh: true });
	await waitFor(() => expect(opening).not.toBeInTheDocument());
	expect(view.getByRole('button', { name: /Select Hook/ })).toHaveFocus();
	rows = rows.filter((row) => row.id !== 's2');
	await entities.load({ fresh: true });
	await waitFor(() => expect(view.getByRole('button', { name: 'Setup' })).toHaveFocus());
	const add = view.getByRole('button', { name: 'Add act' });
	add.focus();
	rows = rows.filter((row) => row.id !== 'a');
	await entities.load({ fresh: true });
	expect(add).toHaveFocus();
});

it('releases a failed scene draft when its act is deleted', async () => {
	let rows = entries.slice(0, 2);
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'POST') return new Response('Refused', { status: 400 });
		if (options?.method === 'DELETE') {
			rows = [entries[1]];
			return new Response(null, { status: 204 });
		}
		return Response.json(url === '/api/entities' ? rows : []);
	}));
	const view = await openTimeline();
	await fireEvent.click(view.getAllByText('Break into scenes')[0]);
	await fireEvent.input(view.getByRole('textbox'), { target: { value: 'Lost scene' } });
	await fireEvent.click(view.getByText('Save scenes'));
	await view.findByRole('alert');
	await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
	await fireEvent.click(view.getByRole('button', { name: 'Delete' }));
	await waitFor(() => expect(actNames(view.container)).toEqual(['Return']));
	const next = view.getByText('Break into scenes');
	await waitFor(() => expect(next).toBeEnabled());
	await fireEvent.click(next);
	expect(view.getByRole('textbox')).toHaveValue('');
});

it.each(['/api/entities', '/api/intervals'])('does not submit Insert before twice after a saved insert when %s fails', async (blocked) => {
	const view = await openTimeline();
	const inserted = { id: 'p', name: 'Prologue', type: 'Act', position: 0 };
	let posts = 0;
	let offline = true;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'POST') {
			posts++;
			return Response.json(inserted);
		}
		if (offline && url === blocked) throw new Error('Offline');
		return Response.json(url === '/api/entities' ? [inserted, ...entries] : ranges);
	}));
	await fireEvent.click(view.getByRole('button', { name: 'Insert act before Setup' }));
	const input = view.getByRole('textbox', { name: 'Insert act before Setup' });
	await fireEvent.input(input, { target: { value: 'Prologue' } });
	await fireEvent.keyDown(input, { key: 'Enter' });
	await waitFor(() => expect(view.container.querySelector('.insert-error, [role="alert"]')).not.toBeNull());
	if (input.isConnected) await fireEvent.keyDown(input, { key: 'Enter' });
	expect(posts).toBe(1);
	expect(input).not.toBeInTheDocument();
	expect(actNames(view.container)).toEqual(['Prologue', 'Setup', 'Return']);
	offline = false;
	await fireEvent.click(view.getByRole('button', { name: 'Refresh timeline' }));
	await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
	expect(posts).toBe(1);
});

const stormRanges = [
	{ ...ranges[0], id: 'in-setup' },
	{ ...ranges[0], id: 'in-return', startActId: 'b', endActId: 'b', startPosition: 1, endPosition: 2 }
];

it('reloads ranges when Story Player discovers Prologue and deletes only the named Setup range', async () => {
	vi.stubGlobal('fetch', vi.fn(async url => Response.json(url === '/api/entities' ? entries : stormRanges)));
	const view = await openTimeline();
	const deleted: string[] = [];
	const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
	let offline = true;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (url === '/api/entities') return Response.json([{ id: 'p', name: 'Prologue', type: 'Act' }, ...entries]);
		if (options?.method === 'DELETE') {
			deleted.push(url);
			return new Response(null, { status: 204 });
		}
		if (offline) throw new Error('Offline');
		return Response.json(stormRanges.map(iv => ({ ...iv, startPosition: iv.startPosition + 1, endPosition: iv.endPosition + 1 })));
	}));
	const player = render(PlayerDock, { props: { winId: 'player', pinned: false } });
	await waitFor(() => expect(actNames(view.container)).toEqual(['Prologue', 'Setup', 'Return']));
	player.unmount();
	const removeSetup = async () => {
		const bar = view.getByRole('button', { name: 'Storm · Setup' });
		await fireEvent.contextMenu(bar);
		await fireEvent.click(view.getByRole('menuitem', { name: /Delete range.*Setup/ }));
	};
	if (view.queryByRole('button', { name: 'Storm · Setup' })) await removeSetup();
	expect(deleted).toEqual([]);
	const retry = await view.findByRole('button', { name: /Retry ranges/ });
	expect(view.container.querySelector('.bar-wrapper')).toBeNull();
	offline = false;
	await fireEvent.click(retry);
	await view.findByRole('button', { name: 'Storm · Setup' });
	await removeSetup();
	expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Storm · Setup'));
	await waitFor(() => expect(deleted).toEqual(['/api/intervals/in-setup']));
});

it('removes old range controls and their menu until the saved reorder has fresh ranges', async () => {
	const view = await openTimeline();
	await fireEvent.contextMenu(view.getByRole('button', { name: 'Storm · Setup' }));
	await view.findByRole('menuitem', { name: /Delete range/ });
	let offline = true;
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') return Response.json({ ...entries[0], position: 1 });
		if (url === '/api/entities') return Response.json([entries[1], entries[0], ...entries.slice(2)]);
		if (offline) throw new Error('Offline');
		return Response.json([{ ...ranges[0], startPosition: 1, endPosition: 2 }]);
	}));
	await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
	const refresh = await view.findByRole('button', { name: 'Refresh timeline' });
	expect(view.queryByRole('menuitem', { name: /Delete range/ })).toBeNull();
	expect(view.container.querySelector('.bar-wrapper')).toBeNull();
	offline = false;
	await fireEvent.click(refresh);
	await view.findByRole('button', { name: 'Storm · Setup' });
});

it.each(['act', 'scene'])('keeps dimmed, inert bars during a pending %s reorder read', async (kind) => {
	const view = await openTimeline();
	await fireEvent.contextMenu(view.getByRole('button', { name: 'Storm · Setup' }));
	await view.findByRole('menuitem', { name: /Delete range/ });
	const target = () => view.container.querySelector<HTMLElement>(`[data-interval-id="storm-1"] ${kind === 'act' ? '.resize-handle--right' : '.bar-activate'}`)!;
	target().focus();
	let release!: (value: Response) => void;
	const read = new Promise<Response>(resolve => { release = resolve; });
	const load = vi.fn(() => read);
	const reordered = kind === 'act' ? [entries[1], entries[0], ...entries.slice(2)]
		: [entries[0], entries[1], entries[3], entries[2], ...entries.slice(4)];
	vi.stubGlobal('fetch', vi.fn(async url => url === '/api/entities' ? Response.json(reordered) : load()));
	await entities.load({ fresh: true });
	await waitFor(() => expect(load).toHaveBeenCalledOnce());
	const bar = view.container.querySelector('[data-interval-id="storm-1"]');
	expect(bar).toBeVisible();
	expect(bar?.closest('.row-wrap')).toHaveClass('row-dimmed');
	expect(bar?.closest('.row-wrap')).toHaveProperty('inert', true);
	expect(view.queryByRole('slider', { name: /Interval end/ })).toBeNull();
	expect(view.queryByRole('menuitem', { name: /Delete range/ })).toBeNull();
	release(Response.json(ranges));
	await waitFor(() => expect(view.queryByText('Loading…')).not.toBeInTheDocument());
	const fresh = view.getByRole('button', { name: 'Storm · Setup' });
	expect(fresh.closest('.row-wrap')).toHaveProperty('inert', false);
	expect(fresh.closest('.row-wrap')).not.toHaveClass('row-dimmed');
	expect(target()).toHaveFocus();
});

it('names the actual start and end anchors in the range and delete question, not the ruler positions', async () => {
	const list = [...entries, { id: 's3', type: 'Scene', name: 'Closing', parentId: 'b' }];
	const anchored = { ...ranges[0], startSceneId: 's2', endActId: 'b', endSceneId: 's3' };
	vi.stubGlobal('fetch', vi.fn(async url => Response.json(url === '/api/entities' ? list : [anchored])));
	const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
	const view = await openTimeline();
	const label = /Storm.*Setup.*Hook.*Return.*Closing/;
	const bar = view.container.querySelector('.bar-activate')!;
	expect(bar).toHaveAccessibleName(label);
	await fireEvent.contextMenu(bar);
	await fireEvent.click(view.getByRole('menuitem', { name: /Delete range/ }));
	expect(confirm).toHaveBeenCalledWith(expect.stringMatching(label));
});

it('checks the range anchors again if a name changes with the menu open', async () => {
	const view = await openTimeline();
	const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
	await fireEvent.contextMenu(view.getByRole('button', { name: 'Storm · Setup' }));
	const remove = view.getByRole('menuitem', { name: /Delete range/ });
	vi.stubGlobal('fetch', vi.fn(async () => Response.json([{ ...entries[0], name: 'Opening act' }, ...entries.slice(1)])));
	await entities.load({ fresh: true });
	await view.findByRole('button', { name: 'Storm · Opening act' });
	await fireEvent.click(remove);
	expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Storm · Opening act'));
});

it('times out a stalled range refresh at 30 seconds and lets a later conflict refresh its prompt', async () => {
	const view = await openTimeline();
	let stalled = true;
	let release!: (response: Response) => void;
	const read = new Promise<Response>(resolve => { release = resolve; });
	vi.stubGlobal('fetch', vi.fn(async (url, options) => {
		if (options?.method === 'PATCH') return Response.json({ ...entries[0], position: 1 });
		if (options?.method === 'DELETE') return new Response('Review the changed scenes.', { status: 409 });
		if (url === '/api/entities') return Response.json([entries[1], entries[0], ...entries.slice(2)]);
		return stalled ? read : Response.json(ranges);
	}));
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Setup/ }), { key: 'ArrowRight' });
		await vi.advanceTimersByTimeAsync(29_999);
		expect(view.getByText('Loading…')).toBeInTheDocument();
		await vi.advanceTimersByTimeAsync(1);
		expect(view.getByRole('button', { name: 'Retry ranges' })).toBeEnabled();
		stalled = false;
		await fireEvent.click(view.getByRole('button', { name: 'Delete Return' }));
		await fireEvent.click(view.getByRole('button', { name: 'Delete' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(view.getByText('Review the changed scenes.')).toBeInTheDocument();
		expect(view.getByRole('button', { name: 'Cancel' })).toBeEnabled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(view.getByRole('button', { name: 'Delete' })).toBeEnabled();
	} finally {
		release(Response.json(ranges));
		vi.useRealTimers();
	}
});

it('numbers same-named acts on bars and their resize handles', async () => {
	const list = entries.map(entry => entry.type === 'Act' ? { ...entry, name: 'Journey' } : entry);
	vi.stubGlobal('fetch', vi.fn(async url => Response.json(url === '/api/entities' ? list : stormRanges)));
	const view = await openTimeline();
	for (const [index, range] of stormRanges.entries()) {
		const bar = view.container.querySelector(`[data-interval-id="${range.id}"]`)!;
		const name = `Storm · Journey (Act ${index + 1})`;
		expect(bar.querySelector('.bar-activate')).toHaveAccessibleName(name);
		const handles = bar.querySelectorAll('.resize-handle');
		expect(handles).toHaveLength(2);
		for (const handle of handles) {
			expect(handle.getAttribute('aria-label')).toContain(name);
		}
	}
});
