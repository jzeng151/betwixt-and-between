import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import EntityDetail from '$lib/components/EntityDetail.svelte';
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
