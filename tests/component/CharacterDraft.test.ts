import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { failedWrites } from '$lib/stores/pending-writes.js';
import { CharacterDraftConflict, provideCharacterDraft } from '$lib/features/character/character-draft.js';

// Stand in only for the editor's Svelte context. Use the real store and POST.
vi.mock('svelte', async importOriginal => ({
	...await importOriginal<typeof import('svelte')>(),
	getContext: () => undefined,
	setContext: (_key: symbol, value: unknown) => value
}));

const message = 'This character was already saved and has changed since. Open the saved character to review your changes.';

afterEach(() => {
	vi.unstubAllGlobals();
	failedWrites.set([]);
});

it.each([message, JSON.stringify({ message })])('keeps the saved character ID and conflict message after a lost response: %s', async body => {
	const send = vi.fn().mockRejectedValueOnce(new Error('Lost response'))
		.mockResolvedValueOnce(new Response(body, { status: 409 }));
	vi.stubGlobal('fetch', send);
	const draft = provideCharacterDraft();
	await expect(draft.save()).rejects.toThrow('Lost response');
	draft.updateEntity(draft.id, { name: 'Aster' });
	const retry = draft.save();
	await expect(retry).rejects.toBeInstanceOf(CharacterDraftConflict);
	await expect(retry).rejects.toMatchObject({
		name: 'CharacterDraftConflict', characterId: draft.id, message
	});
	expect(get(draft)[0].name).toBe('Aster');
	expect(send.mock.calls.map(([, init]) => JSON.parse(init.body).draftId)).toEqual([draft.id, draft.id]);
});

it('does not offer to open a saved character for an unavailable ID', async () => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Character draft ID unavailable', { status: 409 })));
	await expect(provideCharacterDraft().save()).rejects.toMatchObject({ name: 'Error', message: 'Character draft ID unavailable' });
});
