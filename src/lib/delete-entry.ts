import { get } from 'svelte/store';
import { entities } from '$lib/stores/entities.js';
import { notesStore } from '$lib/stores/notes.js';
import { storyFetch } from '$lib/story-fetch.js';

type Impact = { token: string; links: number; spans: number; rescoped: number };
export type DeletePreview = { name: string; scenes: { id: string; name: string }[]; cascade: Impact; move: Impact };

async function preview(reply: Response): Promise<DeletePreview> {
	const data = await reply.json();
	if (!data?.cascade?.token || !data.move?.token || !Array.isArray(data.scenes)) throw new Error('Missing delete preview');
	return data;
}

export async function loadDeletePreview(id: string, signal?: AbortSignal) {
	const scenes = get(entities).filter(row => row.type === 'Scene' && row.parentId === id);
	await Promise.all([notesStore.waitForSave(id), entities.waitForSave(id), ...scenes.map(row => entities.waitForSave(row.id))]);
	const reply = await storyFetch(`/api/entities/${id}?deletePreview=1`, { signal, cache: 'no-store' });
	if (!reply.ok) throw new Error('Could not load delete preview');
	return preview(reply);
}

export async function deleteWithToken(id: string, shown: DeletePreview, moveTo = '', signal?: AbortSignal) {
	const query = new URLSearchParams({ deleteToken: (moveTo ? shown.move : shown.cascade).token });
	if (moveTo) query.set('moveScenesTo', moveTo);
	const reply = await storyFetch(`/api/entities/${id}?${query}`, { method: 'DELETE', signal }, { required: false });
	if (reply.status === 409) return { status: 'changed', preview: await preview(reply) } as const;
	return { status: reply.ok ? 'deleted' : reply.status === 404 ? 'gone' : reply.status >= 500 ? 'unknown' : 'present' } as const;
}
