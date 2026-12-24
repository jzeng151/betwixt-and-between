import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import Desktop from '$lib/os/Desktop.svelte';
import { entities, entityLoadStatus, entitySnapshotReady } from '$lib/stores/entities.js';
import { windowStore } from '$lib/os/windows-store.js';

function response(body: unknown, ok = true, status = 200): Response {
	return { ok, status, json: async () => body, text: async () => String(body) } as Response;
}

beforeEach(async () => {
	cleanup();
	for (const win of get(windowStore)) windowStore.close(win.id);
	globalThis.fetch = vi.fn().mockResolvedValue(response([])) as unknown as typeof fetch;
	await entities.load();
});

describe('Desktop workspace overview', () => {
	it.each(['loading', 'error'] as const)('opens the story picker during initial entity %s', async (status) => {
		entitySnapshotReady.set(false);
		entityLoadStatus.set(status);
		const showStories = vi.fn();
		const view = render(Desktop, { props: { storyName: 'The river road', showStories } });

		if (status === 'loading') {
			expect(view.getByRole('status')).toHaveTextContent('Loading your story…');
		} else {
			expect(view.getByRole('alert')).toHaveTextContent("Couldn't load your story.");
			expect(view.getByRole('button', { name: 'Retry' })).toBeEnabled();
		}
		expect(view.queryByRole('button', { name: 'Create a character' })).toBeNull();
		await fireEvent.click(view.getByRole('button', { name: 'Switch stories: The river road' }));
		expect(showStories).toHaveBeenCalledOnce();
	});

	it('opens the story picker from the title and keeps a single creation action', async () => {
		const showStories = vi.fn();
		const view = render(Desktop, { props: { storyName: 'The river road', showStories } });
		expect(view.getByRole('heading', { level: 1 })).toHaveTextContent('The river road');
		expect(view.getByRole('heading', { name: 'Who’s in your story?' })).toBeInTheDocument();
		const title = view.getByRole('button', { name: 'Switch stories: The river road' });
		expect(view.getAllByRole('button')).toEqual([title, view.getByRole('button', { name: 'Create a character' })]);
		await fireEvent.click(title);
		expect(showStories).toHaveBeenCalledOnce();
	});

	it('keeps a large cast browsable and finds characters beyond the first page', async () => {
		const people = Array.from({ length: 1200 }, (_, i) => ({
			id: `c${i}`, type: 'Character', name: `Courier ${String(i).padStart(4, '0')}`,
			data: {}, parentId: null, position: null
		}));
		vi.mocked(fetch).mockResolvedValue(response(people.reverse()));
		await entities.load();
		const view = render(Desktop);
		expect(view.getByRole('button', { name: /Courier 0000/ })).toBeInTheDocument();
		expect(view.queryByRole('button', { name: /Courier 1199/ })).toBeNull();
		await fireEvent.click(view.getByRole('button', { name: 'Next characters' }));
		expect(view.queryByRole('button', { name: /Courier 0000/ })).toBeNull();
		const search = view.getByRole('searchbox', { name: 'Search cast' });
		await fireEvent.input(search, { target: { value: 'courier 1199' } });
		expect(view.getAllByRole('button', { name: /Courier/ })).toHaveLength(1);
		expect(view.getByRole('button', { name: /Courier 1199/ })).toBeInTheDocument();
		await fireEvent.input(search, { target: { value: '' } });
		expect(view.getByRole('button', { name: /Courier 0000/ })).toBeInTheDocument();
	});

	it('keeps a long outline at act level until the writer asks for its scenes', async () => {
		const acts = Array.from({ length: 30 }, (_, i) => ({
			id: `a${i}`, type: 'Act', name: `Crossing ${i + 1}`, data: {}, parentId: null, position: i
		}));
		const scenes = acts.map(act => ({
			id: `s${act.id}`, type: 'Scene', name: `Bridge ${act.position + 1}`, data: {}, parentId: act.id, position: 0
		}));
		vi.mocked(fetch).mockResolvedValue(response([
			...acts.reverse(), ...scenes, { ...scenes[0], id: 'loose', name: 'Unplaced', parentId: null }
		]));
		await entities.load();
		const view = render(Desktop);
		expect(view.getByRole('button', { name: /Act 30 Crossing 30/ })).toBeInTheDocument();
		expect(view.getByRole('button', { name: /Unplaced/ })).toBeInTheDocument();
		expect(view.queryByRole('button', { name: /Bridge/ })).toBeNull();
		const toggle = view.getByRole('button', { name: 'Scenes in Act 30: Crossing 30' });
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-expanded', 'true');
		expect(view.getByRole('button', { name: /Bridge/ })).toHaveTextContent('Bridge 30');
		await fireEvent.click(toggle);
		expect(view.queryByRole('button', { name: /Bridge/ })).toBeNull();
	});

	it('keeps cached entries visible after a refresh failure', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(response([
			{ id: 'char-1', type: 'Character', name: 'Elara', data: {}, parentId: null, position: null }
		])) as unknown as typeof fetch;
		await entities.load();
		const view = render(Desktop);
		globalThis.fetch = vi.fn().mockResolvedValue(response('offline', false, 503)) as unknown as typeof fetch;

		await expect(entities.load()).rejects.toThrow();

		expect(view.getByRole('button', { name: /Elara/ })).toBeInTheDocument();
		expect(view.getByRole('alert')).toHaveTextContent('Showing the saved entries');
	});

	it('keeps a confirmed empty workspace after a refresh failure', async () => {
		const view = render(Desktop);
		globalThis.fetch = vi.fn().mockResolvedValue(response('offline', false, 503)) as unknown as typeof fetch;

		await expect(entities.load()).rejects.toThrow();

		expect(view.getByRole('heading', { name: 'Who’s in your story?' })).toBeInTheDocument();
		expect(view.getByRole('alert')).toHaveTextContent('Showing the saved entries');
	});

	it('keeps retry focus stable after another load failure', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(response('offline', false, 503)) as unknown as typeof fetch;
		await expect(entities.load()).rejects.toThrow();
		const view = render(Desktop);
		const retry = view.getByRole('button', { name: 'Retry' });

		await fireEvent.click(retry);

		await waitFor(() => expect(view.getByRole('button', { name: 'Retry' })).toHaveFocus());
	});

	it('focuses the overview when the invoking entity was deleted', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(response([
			{ id: 'char-1', type: 'Character', name: 'Elara', data: {}, parentId: null, position: null }
		])) as unknown as typeof fetch;
		await entities.load();
		const view = render(Desktop);
		await fireEvent.click(view.getByRole('button', { name: /Elara/ }));
		globalThis.fetch = vi.fn().mockResolvedValue(response([])) as unknown as typeof fetch;
		await entities.load();
		windowStore.close('entity-detail-char-1');

		await waitFor(() => expect(view.getByRole('main')).toHaveFocus());
	});

	it('does not steal retry focus from a newly opened window', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(response('offline', false, 503)) as unknown as typeof fetch;
		await expect(entities.load()).rejects.toThrow();
		const view = render(Desktop);
		let resolveRetry!: (response: Response) => void;
		globalThis.fetch = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
			resolveRetry = resolve;
		})) as unknown as typeof fetch;
		await fireEvent.click(view.getByRole('button', { name: 'Retry' }));
		const windowControl = document.createElement('button');
		document.body.append(windowControl);
		windowControl.focus();
		windowStore.open('wiki');
		resolveRetry(response([]));

		await waitFor(() => expect(view.container.querySelector('.desktop')).toHaveClass('locked'));
		expect(windowControl).toHaveFocus();
		windowControl.remove();
	});

	it('does not steal focus when the user leaves a pending retry', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(response('offline', false, 503)) as unknown as typeof fetch;
		await expect(entities.load()).rejects.toThrow();
		const view = render(Desktop);
		let resolveRetry!: (response: Response) => void;
		globalThis.fetch = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
			resolveRetry = resolve;
		})) as unknown as typeof fetch;
		await fireEvent.click(view.getByRole('button', { name: 'Retry' }));
		const taskbarControl = document.body.appendChild(document.createElement('button'));
		taskbarControl.focus();
		resolveRetry(response('offline', false, 503));

		await waitFor(() => expect(view.getByRole('button', { name: 'Retry' })).not.toBeDisabled());
		expect(taskbarControl).toHaveFocus();
		taskbarControl.remove();
	});
});
