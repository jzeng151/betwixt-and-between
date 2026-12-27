import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import ActsHeader from '$lib/features/timeline/ActsHeader.svelte';
import { intervals } from '$lib/features/timeline/intervals-store.js';
import type { Entity } from '$lib/stores/entities.js';

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function confirmDelete(onlyAct: boolean) {
	const acts = (onlyAct ? ['One'] : ['One', 'Two']).map((name) => ({ id: name, name, type: 'Act' })) as Entity[];
	const scene = { id: 'opening', type: 'Scene', name: 'Opening', parentId: 'One' } as Entity;
	vi.stubGlobal('fetch', async () => Response.json([{ startActId: 'One', endActId: acts.at(-1)!.id }]));
	await intervals.load();
	const view = render(ActsHeader, {
		props: { acts, scenesByActId: new Map([['One', [scene]]]), weights: acts.map(() => 1), trackWidthPx: 600 }
	});
	await fireEvent.click(view.getByRole('button', { name: 'Delete One' }));
	return view;
}

it('explains range changes and retained map history for either scene choice', async () => {
	const view = await confirmDelete(false);
	expect(view.container).toHaveTextContent('1 time range is affected.');
	expect(view.container).toHaveTextContent(/map history stays visible from the start of the story/i);
	expect(view.getByRole('radio', { name: 'Two' })).toBeChecked();
	await fireEvent.click(view.getByRole('radio', { name: /delete.*scene/i }));
	expect(view.container).toHaveTextContent(/map history stays/i);
});

it('warns that scenes and ranges go with the only act, but map history stays', async () => {
	const view = await confirmDelete(true);
	expect(view.container).toHaveTextContent('Its 1 scene will be deleted too.');
	expect(view.container).toHaveTextContent('1 time range is affected.');
	expect(view.container).toHaveTextContent(/map history stays. You can still see the latest map without any acts/i);
	expect(view.queryByRole('radio')).not.toBeInTheDocument();
});
