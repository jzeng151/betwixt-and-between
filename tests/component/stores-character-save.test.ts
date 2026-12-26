import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { get } from 'svelte/store';
import CharacterEditor from '$lib/features/character/CharacterEditor.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	failedWrites.set([]);
});

it.each([503, 400, 'offline'])('keeps both character fields when the first blur fails (%s)', async (failure) => {
	const character = { id: 'char-1', type: 'Character', name: 'Jo', data: { affiliation: 'Guild' } };
	const patches: Record<string, unknown>[] = [];
	const first = Promise.withResolvers<Response>();
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') return Response.json(url === '/api/entities' ? [character] : []);
		const { data } = JSON.parse(String(init.body));
		patches.push(data);
		if (patches.length === 1) return first.promise;
		return Response.json({ ...character, data });
	});
	await entities.load();
	const view = render(CharacterEditor, { props: { winId: 'w1', entityId: character.id } });
	await fireEvent.click(view.getByText('Edit'));
	const affiliation = view.getByPlaceholderText('Affiliation') as HTMLInputElement;
	const motivation = view.getByLabelText('Motivation') as HTMLTextAreaElement;
	await fireEvent.input(affiliation, { target: { value: 'Rebels' } });
	await fireEvent.blur(affiliation);
	await vi.waitFor(() => expect(patches[0]).toMatchObject({ affiliation: 'Rebels' }), { interval: 1 });
	await fireEvent.input(motivation, { target: { value: 'Find brother' } });
	await fireEvent.blur(motivation);
	expect(patches).toHaveLength(1);
	if (typeof failure === 'number') first.resolve(new Response(null, { status: failure }));
	else first.reject(new TypeError('offline'));
	await flushPendingWrites();
	expect(patches[1]).toMatchObject({ affiliation: 'Rebels', motivation: 'Find brother' });
	expect(affiliation.value).toBe('Rebels');
	expect(motivation.value).toBe('Find brother');
	expect(view.queryByText("Couldn't save.")).toBeNull();
	expect(get(failedWrites)).toEqual([]);
});
