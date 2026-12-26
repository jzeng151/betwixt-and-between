import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ActsHeader from '$lib/features/timeline/ActsHeader.svelte';
import type { Entity } from '$lib/stores/entities.js';

beforeEach(cleanup);

describe('ActsHeader keyboard controls', () => {
	it('selects story units and resizes acts without a pointer', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'Act One' },
			{ id: 'act-2', type: 'Act', name: 'Act Two' }
		] as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		const onSelectAct = vi.fn();
		const onSelectScene = vi.fn();
		const onWeightPreview = vi.fn();
		const onWeightCommit = vi.fn();
		const { getByRole } = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map([['act-1', [scene]], ['act-2', []]]),
				weights: [1, 1],
				trackWidthPx: 600,
				onSelectAct,
				onSelectScene,
				onWeightPreview,
				onWeightCommit
			}
		});

		await fireEvent.click(getByRole('button', { name: 'Act One' }));
		await fireEvent.keyDown(getByRole('button', { name: /Select Opening/ }), { key: ' ' });
		const slider = getByRole('slider', { name: /Width of Act One/ });
		await fireEvent.keyDown(slider, { key: 'ArrowRight' });

		expect(onSelectAct).toHaveBeenCalledWith('act-1');
		expect(onSelectScene).toHaveBeenCalledWith('scene-1');
		expect(onWeightPreview).toHaveBeenCalledOnce();
		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
		expect(slider).toHaveAttribute('aria-valuemin', '10');
		expect(slider).toHaveAttribute('aria-valuemax', '90');
	});

	it('selects Delete scenes too by its label without opening the act behind the prompt', async () => {
		const acts = [
			{ id: 'a', type: 'Act', name: 'Setup' },
			{ id: 'b', type: 'Act', name: 'Return' }
		] as Entity[];
		const scene = { id: 's', type: 'Scene', name: 'Opening', parentId: 'a' } as Entity;
		const onSelectAct = vi.fn();
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map([['a', [scene]]]), onSelectAct }
		});

		await fireEvent.click(view.getByRole('button', { name: 'Delete Setup' }));
		await fireEvent.click(view.getByText('Delete scenes too'));
		expect(view.getByRole('radio', { name: 'Delete scenes too' })).toBeChecked();
		expect(onSelectAct).not.toHaveBeenCalled();
		await fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
		await fireEvent.click(view.getByRole('button', { name: 'Setup' }));
		expect(onSelectAct).toHaveBeenCalledWith('a');
	});

	it('serializes repeated act and scene moves from their requested positions', async () => {
		const acts = ['One', 'Two', 'Three'].map((name, index) => ({
			id: `act-${index + 1}`, type: 'Act', name
		})) as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		const patches: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn(async (url, options) => {
			if (options?.method === 'PATCH') patches.push({ url: String(url), ...JSON.parse(String(options.body)) });
			return { ok: true, json: async () => [] } as Response;
		}) as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map([['act-1', [scene]], ['act-2', []], ['act-3', []]]),
				weights: [1, 1, 1],
				trackWidthPx: 600
			}
		});

		const actGrip = view.getByRole('slider', { name: /Reorder One/ });
		await fireEvent.keyDown(actGrip, { key: 'ArrowRight' });
		await fireEvent.keyDown(actGrip, { key: 'ArrowRight' });
		const sceneCell = view.getByRole('button', { name: /Select Opening/ });
		await fireEvent.keyDown(sceneCell, { key: 'ArrowDown', altKey: true });
		await fireEvent.keyDown(sceneCell, { key: 'ArrowDown', altKey: true });
		expect(sceneCell).toHaveAccessibleName(/Three, scene 1 of 1/);

		await waitFor(() => expect(patches).toHaveLength(4));
		expect(patches.filter((patch) => !('parentId' in patch))).toEqual([
			{ url: '/api/entities/act-1', position: 1 }, { url: '/api/entities/act-1', position: 2 }
		]);
		expect(patches.filter((patch) => 'parentId' in patch)).toEqual([
			{ url: '/api/entities/scene-1', parentId: 'act-2', position: 0 },
			{ url: '/api/entities/scene-1', parentId: 'act-3', position: 0 }
		]);
	});

	it('leaves modified slider arrows to the browser', () => {
		const acts = ['One', 'Two'].map((name, index) => ({
			id: `act-${index + 1}`, type: 'Act', name
		})) as Entity[];
		const onWeightPreview = vi.fn();
		globalThis.fetch = vi.fn();
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map(), weights: [1, 1], trackWidthPx: 600, onWeightPreview }
		});

		for (const slider of [
			view.getByRole('slider', { name: /Reorder One/ }),
			view.getByRole('slider', { name: /Width of One/ })
		]) {
			for (const modifier of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
				const event = new KeyboardEvent('keydown', {
					key: 'ArrowRight', bubbles: true, cancelable: true, ...modifier
				});
				slider.dispatchEvent(event);
				expect(event.defaultPrevented).toBe(false);
			}
		}
		expect(globalThis.fetch).not.toHaveBeenCalled();
		expect(onWeightPreview).not.toHaveBeenCalled();
	});

	it('clears newly initialized orders after boundary key presses', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		const opening = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		const props = {
			acts,
			scenesByActId: new Map([['act-1', [opening]], ['act-2', []]]),
			weights: [1, 1],
			trackWidthPx: 600
		};
		const view = render(ActsHeader, { props });

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowLeft' });
		await fireEvent.keyDown(view.getByRole('button', { name: /Select Opening/ }), {
			key: 'ArrowLeft', altKey: true
		});
		const closing = { id: 'scene-2', type: 'Scene', name: 'Closing', parentId: 'act-1' } as Entity;
		await view.rerender({
			...props,
			acts: [...acts, { id: 'act-3', type: 'Act', name: 'Three' } as Entity],
			scenesByActId: new Map([['act-1', [opening, closing]], ['act-2', []], ['act-3', []]]),
			weights: [1, 1, 1]
		});

		expect(view.getByRole('slider', { name: /Reorder Three/ })).toHaveAttribute('aria-valuenow', '3');
		expect(view.getByRole('button', { name: /Select Closing/ })).toHaveAccessibleName(/scene 2 of 2/);
	});

	it('leaves scene movement chords with extra modifiers to the browser', () => {
		const acts = [{ id: 'act-1', type: 'Act', name: 'One' }] as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		globalThis.fetch = vi.fn();
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map([['act-1', [scene]]]), weights: [1], trackWidthPx: 600 }
		});
		const control = view.getByRole('button', { name: /Select Opening/ });

		for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
			const event = new KeyboardEvent('keydown', {
				key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true, ...modifier
			});
			control.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it('derives queued keyboard moves from the optimistic act order', async () => {
		const acts = ['One', 'Two', 'Three'].map((name, index) => ({
			id: `act-${index + 1}`, type: 'Act', name
		})) as Entity[];
		const patchResolvers: Array<(response: Response) => void> = [];
		const patches: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn((url, options) => {
			if (options?.method !== 'PATCH') return Promise.resolve({ ok: true, json: async () => [] } as Response);
			patches.push({ url: String(url), ...JSON.parse(String(options.body)) });
			return new Promise<Response>((resolve) => patchResolvers.push(resolve));
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map(),
				weights: [1, 1, 1],
				trackWidthPx: 600
			}
		});

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowRight' });
		expect(view.getByRole('slider', { name: /Reorder One/ })).toHaveAttribute('aria-valuenow', '2');
		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Two/ }), { key: 'ArrowRight' });
		await waitFor(() => expect(patchResolvers).toHaveLength(1));
		patchResolvers[0]({ ok: true, json: async () => ({}) } as Response);
		await waitFor(() => expect(patchResolvers).toHaveLength(2));
		expect(patches).toEqual([
			{ url: '/api/entities/act-1', position: 1 },
			{ url: '/api/entities/act-2', position: 1 }
		]);
		patchResolvers[1]({ ok: true, json: async () => ({}) } as Response);
	});

	it('captures a queued scene move destination before act order changes', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		let resolveFirst!: (response: Response) => void;
		const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = vi.fn((url, options) => {
			if (options?.method !== 'PATCH') return Promise.resolve({ ok: true, json: async () => [] } as Response);
			patches.push({ url: String(url), body: JSON.parse(String(options.body)) });
			if (patches.length === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
			return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
		}) as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map([['act-1', [scene]], ['act-2', []]]),
				weights: [1, 1],
				trackWidthPx: 600
			}
		});

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowRight' });
		await fireEvent.keyDown(view.getByRole('button', { name: /Select Opening/ }), { key: 'ArrowDown', altKey: true });
		resolveFirst({ ok: true, json: async () => ({}) } as Response);
		await waitFor(() => expect(patches).toHaveLength(2));

		expect(patches[1]).toEqual({ url: '/api/entities/scene-1', body: { parentId: 'act-2', position: 0 } });
	});

	it('serializes sibling scene moves from one optimistic order', async () => {
		const acts = [{ id: 'act-1', type: 'Act', name: 'One' }] as Entity[];
		const scenes = ['A', 'B', 'C'].map((name, index) => ({
			id: `scene-${index + 1}`, type: 'Scene', name, parentId: 'act-1'
		})) as Entity[];
		const patchResolvers: Array<(response: Response) => void> = [];
		const patches: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn((url, options) => {
			if (options?.method !== 'PATCH') return Promise.resolve({ ok: true, json: async () => [] } as Response);
			patches.push({ url: String(url), ...JSON.parse(String(options.body)) });
			return new Promise<Response>((resolve) => patchResolvers.push(resolve));
		}) as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map([['act-1', scenes]]), weights: [1], trackWidthPx: 600 }
		});

		await fireEvent.keyDown(view.getByRole('button', { name: /Select A/ }), { key: 'ArrowRight', altKey: true });
		await fireEvent.keyDown(view.getByRole('button', { name: /Select B/ }), { key: 'ArrowRight', altKey: true });
		await waitFor(() => expect(patchResolvers).toHaveLength(1));
		patchResolvers[0]({ ok: true, json: async () => ({}) } as Response);
		await waitFor(() => expect(patchResolvers).toHaveLength(2));
		expect(patches).toEqual([
			{ url: '/api/entities/scene-1', parentId: 'act-1', position: 1 },
			{ url: '/api/entities/scene-2', parentId: 'act-1', position: 1 }
		]);
		patchResolvers[1]({ ok: true, json: async () => ({}) } as Response);
	});

	it('lets an undersized act recover and keeps its ARIA value in range', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' },
			{ id: 'act-3', type: 'Act', name: 'Three' }
		] as Entity[];
		const onWeightCommit = vi.fn();
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map(),
				weights: [0.1, 1.9, 1],
				trackWidthPx: 600,
				onWeightCommit
			}
		});
		const slider = view.getByRole('slider', { name: /Width of One/ });

		await fireEvent.keyDown(slider, { key: 'ArrowRight' });

		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
		const committed = onWeightCommit.mock.calls[0][0];
		expect(committed['act-1']).toBeCloseTo(0.3);
		expect(committed['act-2']).toBeCloseTo(1.7);
		expect(Number(slider.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(
			Number(slider.getAttribute('aria-valuemin'))
		);
		expect(Number(slider.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(
			Number(slider.getAttribute('aria-valuemax'))
		);
	});

	it('coalesces repeated keyboard width persistence', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		const onWeightPreview = vi.fn();
		const onWeightCommit = vi.fn();
		const view = render(ActsHeader, {
			props: {
				acts, scenesByActId: new Map(), weights: [1, 1], trackWidthPx: 600,
				onWeightPreview, onWeightCommit
			}
		});
		const slider = view.getByRole('slider', { name: /Width of One/ });

		await fireEvent.keyDown(slider, { key: 'ArrowRight' });
		await fireEvent.keyDown(slider, { key: 'ArrowRight' });
		await fireEvent.keyDown(slider, { key: 'ArrowRight' });

		expect(onWeightPreview).toHaveBeenCalledTimes(3);
		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
	});

	it('flushes a pending keyboard commit when pointer resizing starts', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		let resolveKeyboard!: () => void;
		const onWeightCommit = vi.fn()
			.mockReturnValueOnce(new Promise<void>((resolve) => { resolveKeyboard = resolve; }))
			.mockResolvedValue(undefined);
		const props = {
			acts, scenesByActId: new Map<string, Entity[]>(), weights: [1, 1], trackWidthPx: 600,
			onWeightCommit
		};
		const view = render(ActsHeader, {
			props
		});
		const slider = view.getByRole('slider', { name: /Width of One/ });
		slider.setPointerCapture = vi.fn();
		slider.releasePointerCapture = vi.fn();

		await fireEvent.keyDown(slider, { key: 'ArrowRight' });
		await fireEvent.pointerDown(slider, { pointerId: 1, clientX: 0 });
		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
		expect(onWeightCommit).toHaveBeenCalledWith({ 'act-1': 1.05, 'act-2': 0.95 });

		await fireEvent.pointerMove(slider, { pointerId: 1, clientX: 60 });
		await view.rerender({ ...props, weights: [1.2, 0.8] });
		await fireEvent.pointerUp(slider, { pointerId: 1, clientX: 60 });
		expect(onWeightCommit).toHaveBeenCalledOnce();
		resolveKeyboard();
		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledTimes(2));
		expect(onWeightCommit).toHaveBeenLastCalledWith({ 'act-1': 1.2, 'act-2': 0.8 });
	});

	it('announces a map conflict and a failed scene move without showing server details', async () => {
		const acts = ['One', 'Two'].map((name, index) => ({ id: `act-${index + 1}`, type: 'Act', name })) as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		globalThis.fetch = vi.fn()
			.mockResolvedValueOnce(Response.json({
				message: 'The reorder would make two world-map variants for a Location overlap in story-time'
			}, { status: 409 }))
			.mockRejectedValueOnce(new Error('NetworkError'))
			.mockImplementation(async () => Response.json([]));
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map([['act-1', [scene]], ['act-2', []]]) }
		});

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowRight' });
		expect((await view.findByRole('alert')).textContent).toBe('This move would make two maps of the same location overlap in time. Try a different order.');
		await fireEvent.keyDown(view.getByRole('button', { name: /Select Opening/ }), { key: 'ArrowDown', altKey: true });
		await waitFor(() => expect(view.getByRole('alert').textContent).toBe("Couldn't confirm the move. Check the order."));
	});

	it('cancels queued act and scene moves after a failed request', async () => {
		const acts = ['One', 'Two', 'Three'].map((name, index) => ({
			id: `act-${index + 1}`, type: 'Act', name
		})) as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		let resolveAct!: (response: Response) => void;
		let resolveScene!: (response: Response) => void;
		const fetchMock = vi.fn()
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveAct = resolve; }))
			.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveScene = resolve; }))
			.mockImplementation(async () => Response.json([]));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map([['act-1', [scene]], ['act-2', []], ['act-3', []]]),
				weights: [1, 1, 1],
				trackWidthPx: 600
			}
		});

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowRight' });
		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder Three/ }), { key: 'ArrowLeft' });
		expect(fetchMock).toHaveBeenCalledOnce();
		resolveAct(Response.json({ message: 'This change would place "Lee" in two overlapping time spans. Move one span first.' }, { status: 409 }));
		await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('This change would place "Lee" in two overlapping time spans. Move one span first.'));
		expect(fetchMock).toHaveBeenCalledOnce();

		const sceneCell = view.getByRole('button', { name: /Select Opening/ });
		await fireEvent.keyDown(sceneCell, { key: 'ArrowDown', altKey: true });
		await fireEvent.keyDown(sceneCell, { key: 'ArrowUp', altKey: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		resolveScene(Response.json({ message: 'Internal Error' }, { status: 500 }));
		await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent("Couldn't confirm the move. Check the order."));
		expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(2);
		expect(fetchMock.mock.calls.slice(2).map(([path]) => path).sort()).toEqual(['/api/entities', '/api/intervals']);
	});

	it('resolves pointer drop targets against the optimistic act order', async () => {
		const acts = ['One', 'Two', 'Three'].map((name, index) => ({
			id: `act-${index + 1}`, type: 'Act', name
		})) as Entity[];
		let resolveFirst!: (response: Response) => void;
		const patches: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn((url, options) => {
			if (options?.method === 'PATCH') {
				patches.push({ url: String(url), ...JSON.parse(String(options.body)) });
				if (patches.length === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
			}
			return Promise.resolve({ ok: true, json: async () => [] } as Response);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: { acts, scenesByActId: new Map(), weights: [1, 1, 1], trackWidthPx: 600 }
		});
		const values = new Map<string, string>();
		const dataTransfer = {
			types: ['application/x-betwixt-act-reorder'], effectAllowed: 'move', dropEffect: 'move',
			setData: (type: string, value: string) => values.set(type, value),
			getData: (type: string) => values.get(type) ?? ''
		};

		await fireEvent.keyDown(view.getByRole('slider', { name: /Reorder One/ }), { key: 'ArrowRight' });
		await fireEvent.dragStart(view.getByRole('slider', { name: /Reorder Three/ }), { dataTransfer });
		const target = view.container.querySelector<HTMLElement>('.act-col-header[data-entity-id="act-2"]')!;
		target.getBoundingClientRect = () => ({
			x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40,
			toJSON: () => ({})
		}) as DOMRect;
		const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
		Object.defineProperties(dragOver, {
			dataTransfer: { value: dataTransfer },
			clientX: { value: 1 }
		});
		target.dispatchEvent(dragOver);
		const drop = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer });
		target.dispatchEvent(drop);
		resolveFirst({ ok: true, json: async () => ({}) } as Response);

		await waitFor(() => expect(patches).toHaveLength(2));
		expect(patches[1]).toEqual({ url: '/api/entities/act-3', position: 0 });
	});

	it.each(['pointercancel', 'lostpointercapture', 'blur', 'Escape'])('cancels an act drag on %s and allows later edits', async (reason) => {
		const acts = ['One', 'Two'].map((name) => ({ id: name, type: 'Act', name })) as Entity[];
		const onWeightPreview = vi.fn();
		const onWeightCommit = vi.fn();
		const props = {
			acts, scenesByActId: new Map(), weights: [1, 1], trackWidthPx: 600,
			onWeightPreview, onWeightCommit
		};
		const view = render(ActsHeader, { props });
		const slider = view.getByRole('slider', { name: /Width of One/ });
		slider.setPointerCapture = vi.fn();
		await fireEvent.pointerDown(slider, { pointerId: 1, clientX: 0 });
		await fireEvent.pointerMove(slider, { pointerId: 1, clientX: 60 });
		expect(onWeightPreview).toHaveBeenCalledWith({ One: 1.2, Two: 0.8 });
		await view.rerender({ ...props, weights: [1.2, 0.8] });
		if (reason === 'Escape') await fireEvent.keyDown(window, { key: 'Escape' });
		else if (reason === 'blur') await fireEvent.blur(window);
		else await fireEvent(slider, new PointerEvent(reason, { pointerId: 1 }));
		expect(onWeightPreview).toHaveBeenLastCalledWith({ One: 1, Two: 1 });
		await fireEvent.pointerUp(slider, { pointerId: 1 });
		expect(onWeightCommit).not.toHaveBeenCalled();
		await view.rerender(props);
		await fireEvent.pointerDown(slider, { pointerId: 2, clientX: 0 });
		await fireEvent.pointerMove(slider, { pointerId: 2, clientX: 30 });
		expect(onWeightPreview).toHaveBeenLastCalledWith({ One: 1.1, Two: 0.9 });
		await fireEvent.pointerCancel(slider, { pointerId: 2 });
		await fireEvent.keyDown(slider, { key: 'ArrowRight' });
		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
		expect(onWeightCommit).toHaveBeenCalledWith({ One: 1.05, Two: 0.95 });
	});

	it('preserves keyboard width updates from adjacent handles', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' },
			{ id: 'act-3', type: 'Act', name: 'Three' }
		] as Entity[];
		const onWeightCommit = vi.fn();
		const onWeightPreview = vi.fn();
		const weights = [1, 1, 1];
		const props = {
			acts, scenesByActId: new Map(), weights, trackWidthPx: 600,
			onWeightPreview, onWeightCommit
		};
		const view = render(ActsHeader, { props });

		await fireEvent.keyDown(view.getByRole('slider', { name: /Width of One/ }), { key: 'ArrowRight' });
		const preview = onWeightPreview.mock.calls[0][0];
		await view.rerender({ ...props, weights: acts.map(({ id }, i) => preview[id] ?? weights[i]) });
		await fireEvent.keyDown(view.getByRole('slider', { name: /Width of Two/ }), { key: 'ArrowRight' });

		await waitFor(() => expect(onWeightCommit).toHaveBeenCalledOnce());
		expect(onWeightCommit).toHaveBeenCalledWith({
			'act-1': 1.075,
			'act-2': 1,
			'act-3': 0.925
		});
	});

	it('hides width sliders when the minimum widths cannot fit', () => {
		const acts = Array.from({ length: 12 }, (_, index) => ({
			id: `act-${index}`, type: 'Act', name: `Act ${index + 1}`
		})) as Entity[];
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map(),
				weights: acts.map(() => 1),
				trackWidthPx: 700
			}
		});

		expect(view.queryAllByRole('slider', { name: /Width of/ })).toHaveLength(0);
	});

	it('does not restore scene focus after the user moves elsewhere', async () => {
		const acts = [
			{ id: 'act-1', type: 'Act', name: 'One' },
			{ id: 'act-2', type: 'Act', name: 'Two' }
		] as Entity[];
		const scene = { id: 'scene-1', type: 'Scene', name: 'Opening', parentId: 'act-1' } as Entity;
		let resolvePatch!: (response: Response) => void;
		const fetchMock = vi.fn((_url, options) => options?.method === 'PATCH'
			? new Promise<Response>((resolve) => { resolvePatch = resolve; })
			: Promise.resolve({ ok: true, json: async () => [] } as Response)
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const view = render(ActsHeader, {
			props: {
				acts,
				scenesByActId: new Map([['act-1', [scene]], ['act-2', []]]),
				weights: [1, 1],
				trackWidthPx: 600
			}
		});
		const sceneCell = view.getByRole('button', { name: /Select Opening/ });
		const other = view.getByRole('button', { name: 'Two' });
		sceneCell.focus();
		await fireEvent.keyDown(sceneCell, { key: 'ArrowDown', altKey: true });
		other.focus();
		resolvePatch({ ok: true, json: async () => ({}) } as Response);

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
		expect(other).toHaveFocus();
	});
});
