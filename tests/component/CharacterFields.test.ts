import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import CharacterEditor from '$lib/features/character/CharacterEditor.svelte';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';
import { confirmUndo } from './confirm-undo.js';

const character = { id: 'cass', name: 'Cass', type: 'Character', data: { affiliation: 'Guild', role: '' } };
const patches: Record<string, string>[] = [];
let respond: (success: boolean) => void;

beforeEach(async () => {
	patches.length = 0;
	let saved = character.data;
	const gate = new Promise<boolean>(resolve => { respond = resolve; });
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') return Response.json(url === '/api/entities' ? [{ ...character, data: saved }] : []);
		const { data } = JSON.parse(String(init.body));
		patches.push(data);
		if (patches.length === 1 && !(await gate)) return new Response('Offline', { status: 503 });
		saved = { ...data, role: 'Ally' };
		return Response.json({ ...character, data: saved });
	});
	await entities.load();
});

afterEach(() => {
	respond(false);
	cleanup();
	_resetPendingCommitRegistry();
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
	if (success) await waitFor(() => expect(get(entities)[0].data.role).toBe('Ally'));
	else await ui.findByText(/couldn't confirm these character details were saved/i);
	expect(motivation).toHaveFocus();
	expect(motivation).toHaveValue('Find her brother');
	expect(affiliation).toHaveValue('Rebels');
	motivation.blur();
	await waitFor(() => expect(patches[1]).toMatchObject({
		affiliation: 'Rebels', motivation: 'Find her brother', role: success ? 'Ally' : ''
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
	await ui.findByText(/couldn't confirm these character details were saved/i);
	expect(motivation).toHaveValue('Win back the throne');
	await fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
	await waitFor(() => expect(patches[1].motivation).toBe('Win back the throne'));
	await waitFor(() => expect(ui.queryByRole('alert')).toBeNull());
	await flushPendingWrites();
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
		await confirmUndo();
		await fireEvent.click(await ui.findByRole('button', { name: 'Edit' }));
		expect(ui.getByLabelText('Motivation')).toHaveValue('');
		expect(patches).toEqual([]);
	} else {
		expect(get(entities)[0].data.motivation).toBeUndefined();
		ui.getByRole('button', { name: 'Done editing' }).focus();
		await waitFor(() => expect(patches[0].motivation).toBe('A change of heart'));
		respond(true);
		await waitFor(() => expect(get(entities)[0].data.role).toBe('Ally'));
	}
});

it('Escape in Motivation cancels editing without submitting the focused value', async () => {
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const motivation = ui.getByLabelText('Motivation');
	motivation.focus();
	await fireEvent.input(motivation, { target: { value: 'Do not save' } });
	await fireEvent.keyDown(motivation, { key: 'Escape' });
	await confirmUndo();
	await fireEvent.click(await ui.findByRole('button', { name: 'Edit' }));
	expect(ui.getByLabelText('Motivation')).toHaveValue('');
	expect(patches).toEqual([]);
});

it.each(['pending', 'saved', 'retry'])('Cancel restores the starting values after blur (%s)', async state => {
	let saved = { affiliation: 'Guild', motivation: 'Find home' };
	const request = vi.fn(async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') {
			return Response.json(url === '/api/entities' ? [{ ...character, data: saved }] : []);
		}
		const { data } = JSON.parse(String(init.body));
		patches.push(data);
		if (patches.length === 1) await firstSave;
		if (patches.length === 2 && state === 'retry') return new Response('Offline', { status: 503 });
		saved = data;
		return Response.json({ ...character, data: saved });
	});
	const firstSave = new Promise<boolean>(resolve => { respond = resolve; });
	vi.stubGlobal('fetch', request);
	await entities.load();
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const motivation = ui.getByLabelText('Motivation');
	motivation.focus();
	await fireEvent.input(motivation, { target: { value: 'Leave forever' } });
	ui.getByLabelText('Timeline snippet').focus();
	await waitFor(() => expect(patches[0]?.motivation).toBe('Leave forever'));
	if (state !== 'pending') {
		respond(true);
		await flushPendingWrites();
		expect(saved.motivation).toBe('Leave forever');
	}
	const cancel = ui.getByRole('button', { name: 'Cancel' });
	if (state === 'pending') cancel.focus();
	await fireEvent.click(cancel);
	await confirmUndo();
	respond(true);
	if (state === 'retry') {
		expect(await ui.findByRole('alert')).toHaveTextContent(/couldn't confirm whether your changes were undone/i);
		expect(saved.motivation).toBe('Leave forever');
		await fireEvent.click(cancel);
		await confirmUndo();
	}
	await flushPendingWrites();
	expect(saved.motivation).toBe('Find home');
	expect(get(entities)[0].data.motivation).toBe('Find home');
	const edit = await ui.findByRole('button', { name: 'Edit' });
	expect(ui.queryByRole('alert')).toBeNull();
	await fireEvent.click(edit);
	expect(ui.getByLabelText('Motivation')).toHaveValue('Find home');
});

it('the Characters panel keeps Cancel through mouse down to undo a completed blur save', async () => {
	const ui = render(CharacterEditor, { winId: 'w1', entityId: 'cass' });
	await fireEvent.click(ui.getByText('Edit'));
	const affiliation = ui.getByPlaceholderText('Affiliation');
	affiliation.focus();
	await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
	affiliation.blur();
	respond(true);
	await flushPendingWrites();
	expect(patches[0].affiliation).toBe('Rebels');
	const cancel = ui.getByRole('button', { name: 'Cancel' });
	await fireEvent.mouseDown(cancel);
	expect(cancel).toBeVisible();
	await fireEvent.click(cancel);
	await flushPendingWrites();
	expect(patches.at(-1)?.affiliation).toBe('Guild');
});

it('Done establishes the next Cancel baseline without undoing an unrelated field', async () => {
	const ui = render(EntityDetail, { entityId: 'cass', initialMode: 'edit' });
	const affiliation = ui.getByPlaceholderText('Affiliation');
	affiliation.focus();
	await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
	affiliation.blur();
	respond(true);
	await flushPendingWrites();
	await fireEvent.click(ui.getByRole('button', { name: 'Done editing' }));
	await fireEvent.click(await ui.findByRole('button', { name: 'Edit' }));
	const next = ui.getByPlaceholderText('Affiliation');
	next.focus();
	await fireEvent.input(next, { target: { value: 'Legion' } });
	const motivation = ui.getByLabelText('Motivation');
	motivation.focus();
	await flushPendingWrites();
	await fireEvent.input(motivation, { target: { value: 'Go west' } });
	motivation.blur();
	await flushPendingWrites();
	await entities.updateEntity('cass', { data: { ...get(entities)[0].data, body: 'Biography' } });
	await fireEvent.click(ui.getByRole('button', { name: 'Cancel' }));
	await confirmUndo();
	await flushPendingWrites();
	expect(patches.at(-1)).toMatchObject({ affiliation: 'Rebels', body: 'Biography' });
	expect(patches.at(-1)).not.toHaveProperty('motivation');
});
