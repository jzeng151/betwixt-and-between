import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import StoryGraph from '$lib/features/graph/StoryGraph.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

const act = { id: 'a', type: 'Act', name: 'Ledger', data: {} };
const next = { ...act, id: 'b', name: 'Bridge' };
const scene = (id: string) => ({ id, type: 'Scene', name: id, data: {}, parentId: act.id });
const question = () => screen.getByRole('dialog');
const confirm = () => fireEvent.click(within(question()).getByRole('button', { name: 'Delete' }));

async function edit(id: string, label: RegExp) {
	await entities.load();
	const onClose = vi.fn();
	render(EntityDetail, { entityId: id, onClose });
	await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	const opener = screen.getByRole('button', { name: label });
	opener.focus();
	await fireEvent.click(opener);
	return { onClose, opener };
}

afterEach(() => {
	cleanup();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

it('counts the scenes in the act editor and offers to move or delete them', async () => {
	let rows = [act, next, scene('Hidden'), scene('River')];
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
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
	expect(within(question()).getByRole('combobox')).toHaveDisplayValue('Move to Bridge');
	await confirm();
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	expect(deletes).toEqual(['/api/entities/a?expectedSceneIds=Hidden,River&moveScenesTo=b']);
	expect(get(entities).filter(row => row.parentId === next.id)).toHaveLength(2);
});

it('asks again after a scene arrives elsewhere, without deleting on the stale answer', async () => {
	const rows = [act, next];
	const deletes: string[] = [];
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method === 'DELETE') {
			deletes.push(url);
			if (deletes.length === 1) return new Response(null, { status: 409 });
			rows.splice(0, rows.length, next);
		}
		return Response.json(url === '/api/entities' ? rows : []);
	});
	const { onClose } = await edit(act.id, /Delete act/);
	expect(question()).toHaveTextContent('0 scenes');
	rows.push(scene('Mirage'));
	await entities.load();
	expect(question()).toHaveTextContent('0 scenes');
	await confirm();
	await waitFor(() => expect(question()).toHaveTextContent('1 scene'));
	expect(question()).toHaveTextContent('Nothing was deleted');
	expect(deletes).toEqual(['/api/entities/a?expectedSceneIds=']);
	expect(onClose).not.toHaveBeenCalled();
	expect(get(entities)).toEqual(rows);
	await fireEvent.change(within(question()).getByRole('combobox'), { target: { value: '' } });
	await confirm();
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	expect(deletes[1]).toBe('/api/entities/a?expectedSceneIds=Mirage');
});

it.each(['refused', 'lost'])('keeps the act visible after a %s delete reply', async outcome => {
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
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

const folder = { id: 'harbour', type: 'Note', name: 'Harbour', data: { isFolder: true } };
const preview = { notes: ['Ships', 'Crews'], folders: ['Port'], others: [], revisions: ['1', '2'] };

it('names the folder from Home and rechecks its notes on a stale answer', async () => {
	let current = preview;
	const deleted: unknown[] = [];
	let gone = false;
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url === '/api/entities') return Response.json(gone ? [] : [folder]);
		if (url === '/api/notes/folders/harbour') {
			if (init?.method !== 'DELETE') return Response.json(current);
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
	await confirm();
	await waitFor(() => expect(question()).toHaveTextContent('3 notes'));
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
		if (init?.method === 'DELETE') deletes.push(url);
		return Response.json(url === '/api/entities' ? [entry] : preview);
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
		if (init?.method === 'DELETE') {
			deletes.push(url);
			return new Response(null, { status: 409 });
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
	expect(document.body).toHaveTextContent(/1 (child )?scene/i);
	rows.push(scene('Hidden'));
	await fireEvent.click(within(question()).getByRole('button', { name: /^Delete/ }));
	expect(deletes).toEqual(['/api/entities/a?expectedSceneIds=River']);
	await waitFor(() => expect(question()).toHaveTextContent('2 scenes'));
	expect(get(entities)).toEqual(rows);
});
