import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';

const character = { id: 'cass', name: 'Cass', type: 'Character', data: { affiliation: 'Guild' } };
const patches: Record<string, string>[] = [];
let respond: (success: boolean) => void;

beforeEach(async () => {
	patches.length = 0;
	const gate = new Promise<boolean>(resolve => { respond = resolve; });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') return Response.json(url === '/api/entities' ? [character] : []);
		const { data } = JSON.parse(String(init.body));
		patches.push(data);
		if (patches.length === 1 && !(await gate)) return new Response('Offline', { status: 503 });
		return Response.json({ ...character, data: { ...data, role: 'Hero' } });
	});
	await entities.load();
});

afterEach(() => {
	respond(false);
	cleanup();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

it.each([true, false])('keeps typing in Motivation while Affiliation settles (success: %s)', async success => {
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const affiliation = ui.getByPlaceholderText('Affiliation');
	const motivation = ui.getByLabelText('Motivation');
	affiliation.focus();
	await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
	motivation.focus();
	await waitFor(() => expect(patches).toHaveLength(1));
	await fireEvent.input(motivation, { target: { value: 'Find her brother' } });
	respond(success);
	if (success) await waitFor(() => expect(get(entities)[0].data.role).toBe('Hero'));
	else await ui.findByText(/couldn’t save|couldn't save/i);
	expect(motivation).toHaveFocus();
	expect(motivation).toHaveValue('Find her brother');
	expect(affiliation).toHaveValue('Rebels');
	motivation.blur();
	await waitFor(() => expect(patches[1]).toMatchObject({
		affiliation: 'Rebels', motivation: 'Find her brother', role: success ? 'Hero' : ''
	}));
});

it('keeps rejected Motivation text for retry', async () => {
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const motivation = ui.getByLabelText('Motivation');
	motivation.focus();
	await fireEvent.input(motivation, { target: { value: 'Win back the throne' } });
	motivation.blur();
	await waitFor(() => expect(patches).toHaveLength(1));
	respond(false);
	await ui.findByText(/couldn’t save|couldn't save/i);
	expect(motivation).toHaveValue('Win back the throne');
	await fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
	await waitFor(() => expect(patches[1].motivation).toBe('Win back the throne'));
	await waitFor(() => expect(ui.queryByRole('alert')).toBeNull());
	expect(get(failedWrites)).toHaveLength(0);
});

it.each([true, false])('moving focus to Cancel leaves Motivation unsaved until leaving Cancel (cancel: %s)', async cancel => {
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const motivation = ui.getByLabelText('Motivation');
	motivation.focus();
	await fireEvent.input(motivation, { target: { value: 'A change of heart' } });
	const button = ui.getByRole('button', { name: 'Cancel' });
	button.focus();
	expect(button).toHaveFocus();
	if (cancel) {
		await fireEvent.click(button);
		await fireEvent.click(ui.getByRole('button', { name: 'Edit' }));
		expect(ui.getByLabelText('Motivation')).toHaveValue('');
		expect(patches).toEqual([]);
	} else {
		expect(get(entities)[0].data.motivation).toBeUndefined();
		ui.getByRole('button', { name: 'Done editing' }).focus();
		await waitFor(() => expect(patches[0].motivation).toBe('A change of heart'));
		respond(true);
		await waitFor(() => expect(get(entities)[0].data.role).toBe('Hero'));
	}
});
