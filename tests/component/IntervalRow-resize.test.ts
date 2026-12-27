import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPendingWrites } from '$lib/stores/pending-writes.js';
import IntervalRow from '$lib/features/timeline/IntervalRow.svelte';
import type { Interval } from '$lib/features/timeline/intervals-store.js';
import type { Entity } from '$lib/stores/entities.js';

beforeEach(cleanup);

describe('IntervalRow resize handles', () => {
	it('partitions narrow hit targets and exposes slider values', () => {
		const act = { id: 'act-1', type: 'Act', name: 'Act One' } as Entity;
		const interval = {
			id: 'interval-1',
			entityId: 'character-1',
			startActId: act.id,
			endActId: act.id,
			startSceneId: null,
			endSceneId: null,
			startPosition: 0.2,
			endPosition: 0.4
		} as Interval;
		const { getAllByRole } = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval],
				idx: 0,
				trackWidthPx: 100,
				actCount: 1,
				acts: [act],
				scenesByActId: new Map(),
				colorFor: () => '#c8942a',
				dataNoteSnippet: () => null,
				tooltipFor: () => 'Mara · 20–40% of Act One\nA note',
				posToFrac: (position: number) => position,
				fracToPos: (fraction: number) => fraction,
				pxForRange: () => 10,
				onLockAcquire: vi.fn(),
				onLockRelease: vi.fn()
			}
		});
		const [start, end] = getAllByRole('slider');

		expect(start).toHaveAccessibleName(/Interval start.*Mara · 20–40% of Act One/);
		expect(end).toHaveAccessibleName(/Interval end.*Mara · 20–40% of Act One/);
		expect(start).toHaveAttribute('aria-valuenow', '0.2');
		expect(start).toHaveAttribute('aria-valuemax', '0.3');
		expect(end).toHaveAttribute('aria-valuenow', '0.4');
		expect(end).toHaveAttribute('aria-valuemin', '0.3');
		expect(start).toHaveStyle({ clipPath: 'inset(0 7px 0 0)' });
		expect(end).toHaveStyle({ clipPath: 'inset(0 0 0 7px)' });
	});

	it('stacks only overlapping ranges and names equal dates separately in the keyboard menu', async () => {
		const act = { id: 'act', name: 'Arrival', type: 'Act' } as Entity;
		const first = { id: 'first', entityId: 'm', startActId: act.id, endActId: act.id,
			startPosition: 0, endPosition: 0.5 } as Interval;
		const view = render(IntervalRow, {
			props: {
				entity: { id: 'm', type: 'Character', name: 'Mara' } as Entity,
				intervals: [first, { ...first, id: 'second' }, { ...first, id: 'next', startPosition: 0.5, endPosition: 1 }],
				idx: 0, trackWidthPx: 200, actCount: 1, acts: [act], scenesByActId: new Map(),
				colorFor: () => '#c8942a', dataNoteSnippet: () => null,
				tooltipFor: (_, iv) => `Mara · ${iv.startPosition ? 'last' : 'first'} 50% of Arrival`,
				posToFrac: value => value, fracToPos: value => value, pxForRange: () => 12,
				onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});
		const [a, b, next] = view.container.querySelectorAll<HTMLElement>('.bar-wrapper');
		expect(a.style.top).not.toEqual(b.style.top);
		// Leave the middle third of a very short bar free for selection.
		expect(a.querySelector('.resize-handle--left')).toHaveStyle({ clipPath: 'inset(0 8px 0 0)' });
		expect(next.querySelector('svg')).toHaveAttribute('height', '56');
		expect(next.querySelector('.bar-activate')).toHaveAccessibleName('Mara · last 50% of Arrival');
		const second = view.getByRole('button', { name: /Mara · first 50% of Arrival.*2 of 2/ });
		await fireEvent.keyDown(second, { key: 'F10', shiftKey: true });
		expect(view.getByRole('menuitem', { name: /Send to whiteboard/ })).toBeVisible();
		expect(view.getByRole('menuitem', { name: /Delete range.*2 of 2/ })).toBeVisible();
	});

	it('shrinks a whole-act interval from the keyboard', async () => {
		const act = { id: 'act-1', type: 'Act', name: 'Act One' } as Entity;
		const interval = {
			id: 'interval-1',
			entityId: 'character-1',
			startActId: act.id,
			endActId: act.id,
			startSceneId: null,
			endSceneId: null,
			startPosition: 0,
			endPosition: 1
		} as Interval;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ ...interval, startPosition: 0.1 })
		}) as unknown as typeof fetch;
		const { getAllByRole, container } = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map(), colorFor: () => '#c8942a', dataNoteSnippet: () => null,
				tooltipFor: () => 'Mara interval', posToFrac: (value: number) => value,
				fracToPos: (value: number) => value, pxForRange: () => 100,
				onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});

		await fireEvent.keyDown(getAllByRole('slider')[0], { key: 'ArrowRight' });

		expect(container.querySelector('.bar-wrapper')).toHaveStyle({ left: '10%' });
		expect(globalThis.fetch).not.toHaveBeenCalled();
		await fireEvent.keyDown(getAllByRole('slider')[0], { key: 'Enter' });
		await flushPendingWrites();
		expect(globalThis.fetch).toHaveBeenCalledWith('/api/intervals/interval-1',
			expect.objectContaining({ body: expect.stringContaining('"startPosition":0.1') }));
	});

	it('leaves modified resize arrows to the browser', () => {
		const act = { id: 'act-1', type: 'Act', name: 'Act One' } as Entity;
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: act.id, endActId: act.id,
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 1
		} as Interval;
		globalThis.fetch = vi.fn();
		const view = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map(), colorFor: () => '#c8942a', dataNoteSnippet: () => null,
				tooltipFor: () => 'Mara interval', posToFrac: (value: number) => value,
				fracToPos: (value: number) => value, pxForRange: () => 100,
				onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});
		const slider = view.getAllByRole('slider')[0];

		for (const modifier of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
			const event = new KeyboardEvent('keydown', {
				key: 'ArrowRight', bubbles: true, cancelable: true, ...modifier
			});
			slider.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it.each(['pointercancel', 'blur', 'Escape'])('discards a resize on %s, releases the lock and accepts the next keyboard edit', async (reason) => {
		const act = { id: 'act-1', type: 'Act', name: 'Act One' } as Entity;
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: act.id, endActId: act.id,
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 1
		} as Interval;
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ ...interval, startPosition: 0.1 }));
		globalThis.fetch = fetchMock;
		const onLockAcquire = vi.fn();
		const onLockRelease = vi.fn();
		const { getAllByRole, container } = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map(), colorFor: () => '#c8942a', dataNoteSnippet: () => null,
				tooltipFor: () => 'Mara interval', posToFrac: (value: number) => value,
				fracToPos: (value: number) => value, pxForRange: () => 100,
				onLockAcquire, onLockRelease
			}
		});
		const start = getAllByRole('slider')[0];
		const bar = container.querySelector('.bar-wrapper');
		await fireEvent.pointerDown(start, { pointerId: 1, clientX: 0 });
		await fireEvent.pointerMove(window, { pointerId: 1, clientX: 25 });
		expect(bar).toHaveStyle({ left: '25%' });
		if (reason === 'Escape') await fireEvent.keyDown(window, { key: 'Escape' });
		else if (reason === 'blur') await fireEvent.blur(window);
		else await fireEvent.pointerCancel(window, { pointerId: 1 });
		expect(onLockRelease).toHaveBeenCalledOnce();
		expect(bar).toHaveStyle({ left: '0%' });
		await fireEvent.pointerUp(window, { pointerId: 1 });
		expect(fetchMock).not.toHaveBeenCalled();
		await fireEvent.keyDown(start, { key: 'ArrowRight' });
		await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
		expect(fetchMock.mock.calls[0][1].body).toContain('"startPosition":0.1');
	});

	it('returns focus to the interval after a keyboard split', async () => {
		const act = { id: 'act-1', type: 'Act', name: 'Act One' } as Entity;
		const scenes = [
			{ id: 'scene-1', type: 'Scene', name: 'Opening', parentId: act.id },
			{ id: 'scene-2', type: 'Scene', name: 'Turn', parentId: act.id }
		] as Entity[];
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: act.id, endActId: act.id,
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 1
		} as Interval;
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(Response.json({ left: interval, right: interval }))
			.mockResolvedValueOnce({ ok: true, json: async () => [interval] }) as unknown as typeof fetch;
		const { getByRole } = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map([[act.id, scenes]]), colorFor: () => '#c8942a',
				dataNoteSnippet: () => null, tooltipFor: () => 'Mara interval',
				posToFrac: (value: number) => value, fracToPos: (value: number) => value,
				pxForRange: () => 100, onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});

		const split = getByRole('button', { name: /Split interval at 50%/ });
		split.focus();
		await fireEvent.keyDown(split, { key: 'Enter' });

		await waitFor(() => expect(getByRole('button', { name: 'Mara interval' })).toHaveFocus());
	});

	it('ignores repeated split activation while the first request is pending', async () => {
		const act = { id: 'act-1', type: 'Act', name: 'One' } as Entity;
		const scenes = [
			{ id: 'scene-1', type: 'Scene', name: 'Opening', parentId: act.id },
			{ id: 'scene-2', type: 'Scene', name: 'Turn', parentId: act.id }
		] as Entity[];
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: act.id, endActId: act.id,
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 1
		} as Interval;
		let resolveSplit!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveSplit = resolve; }))
			.mockResolvedValueOnce({ ok: true, json: async () => [interval] });
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map([[act.id, scenes]]), colorFor: () => '#c8942a',
				dataNoteSnippet: () => null, tooltipFor: () => 'Mara interval',
				posToFrac: (value: number) => value, fracToPos: (value: number) => value,
				pxForRange: () => 100, onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});
		const split = view.getByRole('button', { name: /Split interval at 50%/ });

		await fireEvent.keyDown(split, { key: 'Enter' });
		await fireEvent.keyDown(split, { key: 'Enter' });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		resolveSplit(Response.json({ left: interval, right: interval }));
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
	});

	it('converts rendered split fractions back through the weighted timeline', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: 'act-1', endActId: 'act-2',
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 2
		} as Interval;
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({ left: interval, right: interval }))
			.mockResolvedValueOnce({ ok: true, json: async () => [interval] });
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 400, actCount: 2, acts,
				scenesByActId: new Map(), colorFor: () => '#c8942a', dataNoteSnippet: () => null,
				tooltipFor: () => 'Mara interval',
				posToFrac: (position: number) => position <= 1 ? position * 0.25 : 0.25 + (position - 1) * 0.75,
				fracToPos: (fraction: number) => fraction <= 0.25 ? fraction / 0.25 : 1 + (fraction - 0.25) / 0.75,
				pxForRange: () => 400, onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});

		await fireEvent.keyDown(view.getByRole('button', { name: /Split interval at 25%/ }), { key: 'Enter' });

		expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ atPosition: 1 });
	});

	it('preserves a deliberate focus change while a split completes', async () => {
		const act = { id: 'act-1', type: 'Act', name: 'One' } as Entity;
		const scenes = [
			{ id: 'scene-1', type: 'Scene', name: 'Opening', parentId: act.id },
			{ id: 'scene-2', type: 'Scene', name: 'Turn', parentId: act.id }
		] as Entity[];
		const interval = {
			id: 'interval-1', entityId: 'character-1', startActId: act.id, endActId: act.id,
			startSceneId: null, endSceneId: null, startPosition: 0, endPosition: 1
		} as Interval;
		let resolveSplit!: (response: Response) => void;
		globalThis.fetch = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveSplit = resolve; }))
			.mockResolvedValueOnce({ ok: true, json: async () => [interval] }) as unknown as typeof fetch;
		const view = render(IntervalRow, {
			props: {
				entity: { id: 'character-1', type: 'Character', name: 'Mara' } as Entity,
				intervals: [interval], idx: 0, trackWidthPx: 100, actCount: 1, acts: [act],
				scenesByActId: new Map([[act.id, scenes]]), colorFor: () => '#c8942a',
				dataNoteSnippet: () => null, tooltipFor: () => 'Mara interval',
				posToFrac: (value: number) => value, fracToPos: (value: number) => value,
				pxForRange: () => 100, onLockAcquire: vi.fn(), onLockRelease: vi.fn()
			}
		});
		const split = view.getByRole('button', { name: /Split interval at 50%/ });
		const elsewhere = document.body.appendChild(document.createElement('button'));
		split.focus();
		await fireEvent.keyDown(split, { key: 'Enter' });
		elsewhere.focus();
		resolveSplit(Response.json({ left: interval, right: interval }));

		await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
		expect(elsewhere).toHaveFocus();
		elsewhere.remove();
	});
});
