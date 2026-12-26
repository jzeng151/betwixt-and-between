import { deletePreview } from './delete-preview.js';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import Wiki from '$lib/components/apps/Wiki.svelte';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import { deletionChecks, entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';

const act = { id: 'a', type: 'Act', name: 'Ledger', data: {} };
const next = { ...act, id: 'b', name: 'Bridge' };
const scene = (id: string) => ({ id, type: 'Scene', name: id, data: {}, parentId: act.id });
const question = () => screen.getByRole('dialog');
const confirm = () => fireEvent.click(within(question()).getByRole('button', { name: 'Delete' }));

async function reviewChangedCount() {
	const remove = within(question()).getByRole('button', { name: 'Delete' });
	expect(remove).toBeDisabled();
	expect(within(question()).getByText('Cancel')).toHaveFocus();
	await vi.advanceTimersByTimeAsync(145);
	await fireEvent.click(remove);
	expect(remove).toBeDisabled();
	await vi.advanceTimersByTimeAsync(900);
	expect(remove).toBeEnabled();
	vi.useRealTimers();
}

async function edit(id: string, label: RegExp) {
	await entities.load();
	const onClose = vi.fn();
	render(EntityDetail, { entityId: id, onClose });
	await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	const opener = screen.getByRole('button', { name: label });
	opener.focus();
	await fireEvent.click(opener);
	if (id === act.id) await within(question()).findByText(/This act contains/);
	return { onClose, opener };
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	failedWrites.set([]);
	deletionChecks.clear();
	vi.unstubAllGlobals();
});

it('counts the scenes in the act editor and offers to move or delete them', async () => {
	let rows = [act, next, scene('Hidden'), scene('River')];
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger', rows);
		if (init?.method === 'DELETE') {
			deletes.push(url);
			rows = [next, ...rows.slice(2).map(row => ({ ...row, parentId: next.id }))];
		}
		return Response.json(url === '/api/entities' ? rows : []);
	});
	const { onClose, opener } = await edit(act.id, /Delete act/);
	expect(document.body).toHaveTextContent('2 scenes');
	expect(question()).toHaveTextContent('Ledger');
	expect(within(question()).getByText('Delete scenes too')).toBeInTheDocument();
	await fireEvent.click(within(question()).getByText('Cancel'));
	expect(opener).toHaveFocus();
	expect(deletes).toEqual([]);
	await fireEvent.click(opener);
	expect(await within(question()).findByRole('combobox')).toHaveDisplayValue('Move to Bridge');
	await confirm();
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	expect(deletes).toEqual(['/api/entities/a?deleteToken=move&moveScenesTo=b']);
	expect(get(entities).filter(row => row.parentId === next.id)).toHaveLength(2);
});

it('asks again after a scene arrives elsewhere, without deleting on the stale answer', async () => {
	const rows = [act, next];
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger', rows);
		if (init?.method === 'DELETE') {
			deletes.push(url);
			if (deletes.length === 1) return deletePreview('Ledger', rows, 409);
			rows.splice(0, rows.length, next);
		}
		return Response.json(url === '/api/entities' ? rows : []);
	});
	const { onClose } = await edit(act.id, /Delete act/);
	expect(question()).toHaveTextContent('0 scenes');
	rows.push(scene('Mirage'));
	expect(get(entities)).toEqual([act, next]);
	expect(question()).toHaveTextContent('0 scenes');
	vi.useFakeTimers();
	await confirm();
	await vi.advanceTimersByTimeAsync(0);
	expect(question()).toHaveTextContent('1 scene');
	await reviewChangedCount();
	expect(question()).toHaveAccessibleDescription(/1 scene/);
	expect(question()).toHaveTextContent('Nothing was deleted');
	expect(deletes).toEqual(['/api/entities/a?deleteToken=delete']);
	expect(onClose).not.toHaveBeenCalled();
	await waitFor(() => expect(get(entities)).toEqual(rows));
	await fireEvent.change(within(question()).getByRole('combobox'), { target: { value: '' } });
	await confirm();
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	expect(deletes[1]).toBe('/api/entities/a?deleteToken=deleteMirage');
});

it.each([409, 403])('does not block story switching after dismissing a %i', async status => {
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => url.includes('deletePreview') ? deletePreview('Ledger') : init?.method === 'DELETE'
		? deletePreview('Ledger', [], status) : Response.json(url === '/api/entities' ? [act] : []));
	await edit(act.id, /Delete act/);
	await confirm();
	await within(question()).findByRole('alert');
	await fireEvent.click(within(question()).getByRole('button', { name: /Cancel|Close/ }));
	expect(screen.queryByRole('dialog')).toBeNull();
	await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it.each(['refused', 'lost'])('keeps the act visible after a %s delete reply', async outcome => {
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') {
			if (outcome === 'lost') throw new TypeError('offline');
			return new Response(null, { status: 403 });
		}
		return Response.json(url === '/api/entities' ? [act] : []);
	});
	const { onClose } = await edit(act.id, /Delete act/);
	await confirm();
	expect(await within(question()).findByRole('alert')).toHaveTextContent(/check|try again/i);
	expect(onClose).not.toHaveBeenCalled();
	expect(get(entities)).toEqual([act]);
});

it.each([204, 404])('removes only what the %i confirms when refresh fails', async status => {
	let attempts = 0;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger', [act, scene('River')]);
		if (init?.method === 'DELETE') {
			if (++attempts === 1 && status === 404) throw new TypeError('lost reply');
			return new Response(null, { status });
		}
		if (attempts) throw new TypeError('refresh failed');
		return Response.json(url === '/api/entities' ? [act, scene('River')] : []);
	});
	const { onClose } = await edit(act.id, /Delete act/);
	await confirm();
	if (status === 404) {
		await within(question()).findByRole('alert');
		expect(get(entities)).toHaveLength(2);
		await fireEvent.click(within(question()).getByRole('button', { name: /Delete|Try again/ }));
	}
	expect(get(entities)).toEqual(status === 404 ? [scene('River')] : []);
	expect(onClose).toHaveBeenCalledOnce();
	expect(screen.queryByRole('dialog')).toBeNull();
});

it('moves the scenes locally on a late act deletion even if refresh fails', async () => {
	let answer!: (reply: Response) => void;
	const pending = new Promise<Response>(resolve => { answer = resolve; });
	let deleting = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger', [act, next, scene('River')]);
		if (init?.method === 'DELETE') { deleting = true; return pending; }
		if (deleting) throw new TypeError('refresh failed');
		return Response.json(url === '/api/entities' ? [act, next, scene('River')] : []);
	});
	const { onClose } = await edit(act.id, /Delete act/);
	vi.useFakeTimers();
	await confirm();
	await vi.advanceTimersByTimeAsync(30_001);
	expect(question()).toHaveTextContent("Couldn't confirm the deletion");
	expect(get(entities)).toHaveLength(3);
	answer(new Response(null, { status: 204 }));
	await vi.advanceTimersByTimeAsync(0);
	expect(get(entities)).toEqual([next, { ...scene('River'), parentId: next.id }]);
	expect(onClose).toHaveBeenCalledOnce();
});

const folder = { id: 'harbour', type: 'Note', name: 'Harbour', data: { isFolder: true } };
const preview = { notes: ['Ships', 'Crews'], folders: ['Port'], others: [], revisions: ['1', '2'] };

it.each([{ value: 'false' }, { value: 'unknown' }, { value: [1] }])('deletes a legacy note with isFolder $value as a note', async ({ value }) => {
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') deletes.push(url);
		return Response.json(url === '/api/entities' ? [{ ...folder, data: { isFolder: value } }] : []);
	});
	await edit(folder.id, /Delete (note|folder)/);
	await waitFor(() => expect(within(question()).getByText('Delete')).toBeEnabled());
	await confirm();
	expect(deletes).toEqual(['/api/entities/harbour?deleteToken=delete']);
});

it('recognizes the same true values as the folder route', async () => {
	vi.stubGlobal('fetch', async (url: string) => Response.json(url === '/api/entities'
		? [{ ...folder, data: { isFolder: ' TRu ' } }] : preview));
	await edit(folder.id, /Delete folder/);
	await waitFor(() => expect(question()).toHaveAccessibleDescription(/2 notes/));
});

it.each([true, false])('returns focus after deleting an act in the Wiki (empty: %s)', async empty => {
	let gone = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') gone = true;
		return Response.json(url === '/api/entities' ? [...(gone ? [] : [act]), ...(empty ? [] : [next])] : []);
	});
	await entities.load();
	render(Wiki, { windowId: 'wiki', entityId: act.id });
	await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	await fireEvent.click(screen.getByRole('button', { name: 'Delete act' }));
	await within(question()).findByText(/This act contains/);
	await confirm();
	expect(screen.queryByRole('dialog')).toBeNull();
	await waitFor(() => expect(empty ? screen.getByText('Create a character') : screen.getByRole('searchbox')).toHaveFocus());
});

it('names the folder from Home and rechecks its notes on a stale answer', async () => {
	let current = preview;
	let resume!: () => void;
	const deleted: unknown[] = [];
	let gone = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Response.json(gone ? [] : [folder]);
		if (url === '/api/notes/folders/harbour') {
			if (init?.method !== 'DELETE') {
				if (deleted.length) await new Promise<void>(resolve => resume = resolve);
				return Response.json(current);
			}
			deleted.push(JSON.parse(String(init.body)));
			if (init.body !== JSON.stringify(current)) return new Response(null, { status: 409 });
			gone = true;
		}
		return Response.json([]);
	});
	const { onClose } = await edit(folder.id, /Delete (note|folder)/);
	await waitFor(() => expect(document.body).toHaveTextContent('2 notes'));
	expect(question()).toHaveTextContent(/folder.*Harbour/i);
	expect(question()).toHaveTextContent(/1 subfolder/);
	current = { ...preview, notes: [...preview.notes, 'Wharf'], revisions: ['1', '2', '3'] };
	vi.useFakeTimers();
	await confirm();
	await vi.advanceTimersByTimeAsync(0);
	expect(question()).toHaveTextContent('Counting notes…');
	resume();
	await vi.advanceTimersByTimeAsync(0);
	expect(question()).toHaveTextContent('3 notes');
	await reviewChangedCount();
	expect(question()).toHaveAccessibleDescription(/3 notes/);
	expect(question()).toHaveTextContent('Nothing was deleted');
	expect(deleted).toEqual([preview]);
	expect(gone).toBe(false);
	expect(onClose).not.toHaveBeenCalled();
	await confirm();
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	expect(deleted).toEqual([preview, current]);
	expect(get(entities)).toEqual([]);
});

it.each(['refused', 'lost'])('checks the notebook after a %s folder delete reply', async outcome => {
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') {
			deletes.push(url);
			if (outcome === 'lost') throw new TypeError('offline');
			return new Response(null, { status: 403 });
		}
		if (url === '/api/notes/folders/harbour') return Response.json(preview);
		if (url === '/api/notes/entries') return Response.json([]);
		return Response.json(outcome === 'lost' && deletes.length ? [] : [folder]);
	});
	const { onClose } = await edit(folder.id, /Delete (note|folder)/);
	await waitFor(() => expect(question()).toHaveTextContent('2 notes'));
	await confirm();
	if (outcome === 'lost') {
		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
		expect(get(entities)).toEqual([]);
	} else {
		expect(await within(question()).findByRole('alert')).toHaveTextContent(/check|try again/i);
		expect(onClose).not.toHaveBeenCalled();
		expect(get(entities)).toEqual([folder]);
	}
	expect(deletes).toEqual(['/api/notes/folders/harbour']);
});

it.each([act, folder])('returns focus after Escape in the $name question', async entry => {
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') deletes.push(url);
		return Response.json(url === '/api/entities' ? [entry] : entry === folder ? preview : []);
	});
	const { opener } = await edit(entry.id, /Delete (act|folder)/);
	expect(question()).toContainElement(document.activeElement as HTMLElement);
	await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(opener).toHaveFocus();
	expect(deletes).toEqual([]);
});

it('asks before discarding a local draft note without sending a delete', async () => {
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger');
		if (init?.method === 'DELETE') deletes.push(url);
		return Response.json([]);
	});
	render(EntityDetail, { entityId: null, characterDraft: true });
	await fireEvent.click(screen.getByText('+ Add note'));
	const body = screen.getByPlaceholderText('Write the note…');
	await fireEvent.input(body, { target: { value: 'A clue' } });
	await fireEvent.blur(body);
	const remove = screen.getByRole('button', { name: 'Remove note' });
	await fireEvent.click(remove);
	expect(question()).toHaveTextContent('draft');
	expect(question()).not.toHaveTextContent('notebook');
	await fireEvent.click(within(question()).getByText('Cancel'));
	expect(body).toHaveValue('A clue');
	await fireEvent.click(remove);
	await confirm();
	expect(screen.getByText('No notes yet.')).toBeVisible();
	expect(deletes).toEqual([]);
});

it.each(['node', 'menu'])('checks which scenes the Story Graph %s will delete', async path => {
	const deletes: string[] = [];
	const rows = [act, scene('River')];
	vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.includes('deletePreview')) return deletePreview('Ledger', rows);
		if (init?.method === 'DELETE') {
			deletes.push(url);
			return deletePreview('Ledger', rows, 409);
		}
		return Response.json(url === '/api/entities' ? rows : []);
	});
	await entities.load();
	render(StoryGraph);
	const node = await screen.findByRole('button', { name: /Open Ledger/ });
	node.focus();
	if (path === 'node') {
		await fireEvent.click(await screen.findByRole('button', { name: 'Delete node' }));
	} else {
		await fireEvent.contextMenu(node);
		await fireEvent.click(await screen.findByText('Delete…'));
	}
	expect(await within(question()).findByText(/1 (child )?scene/i)).toBeVisible();
	rows.push(scene('Hidden'));
	await fireEvent.click(within(question()).getByRole('button', { name: /^Delete/ }));
	expect(deletes).toEqual(['/api/entities/a?deleteToken=deleteRiver']);
	await waitFor(() => expect(question()).toHaveTextContent('2 scenes'));
	await waitFor(() => expect(get(entities)).toEqual(rows));
});
