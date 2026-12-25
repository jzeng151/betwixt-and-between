import { get } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import { entities } from '$lib/stores/entities.js';
import { failedWrites } from '$lib/stores/pending-writes.js';
import {
	_resetPendingCommitRegistry, drainPendingCommit, entityField, retireEntryDrafts
} from '$lib/util/pending-commit.js';

afterEach(() => {
	vi.unstubAllGlobals();
	_resetPendingCommitRegistry();
	failedWrites.set([]);
});

it.each([31, 117, 593, 1823])('keeps the latest intended text through random field events (seed %i)', async seed => {
	function pick(n: number) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor(seed / 2 ** 32 * n);
	}
	let id = 0;
	let saved = 'Original';
	const entry = () => ({ id: String(id), name: 'Place', type: 'Location', data: { body: saved } });
	const mount = () => entityField(entities, String(id), 'body');
	let editor = mount();
	let intended: string | undefined;
	let pending: { sent: string; finish: (success: boolean) => Promise<void> } | undefined;
	let release: (result: Response) => void;
	let started: (value: string) => void;
	vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
		if (init?.method !== 'PATCH') return Promise.resolve(Response.json([entry()]));
		started(JSON.parse(String(init.body)).data.body);
		return new Promise<Response>(resolve => { release = resolve; });
	});
	await entities.load();
	const events = ['type', 'type', 'save', 'succeed', 'fail', 'cancel', 'delete', 'refresh', 'remount'];
	const seen = new Set<string>();
	for (let step = 0; step < 500; step++) {
		const event = events[pick(events.length)];
		switch (event) {
			case 'type': {
				const current = String(get(entities)[0].data.body);
				intended = pick(4) ? `Edit ${step}` : pending?.sent ?? saved;
				editor.edit(intended, current);
				break;
			}
			case 'save': {
				if (pending || !editor.draft) continue;
				const request = new Promise<string>(resolve => { started = resolve; });
				const done = drainPendingCommit();
				const sent = await request;
				expect(sent).toBe(intended);
				pending = { sent, async finish(success) {
					if (success) saved = sent;
					release(success ? Response.json(entry()) : new Response(null, { status: 503 }));
					await done;
				} };
				break;
			}
			case 'succeed':
			case 'fail':
				if (!pending) continue;
				await pending.finish(event === 'succeed');
				pending = undefined;
				break;
			case 'cancel':
				editor.cancel();
				intended = pending?.sent;
				break;
			case 'delete':
				retireEntryDrafts(entities, String(id));
				await pending?.finish(false);
				pending = undefined;
				intended = undefined;
				expect(editor.draft).toBeUndefined();
				id++;
				saved = 'Original';
				await entities.load();
				editor = mount();
				break;
			case 'refresh': await entities.load(); break;
			case 'remount': editor = mount(); break;
		}
		seen.add(event);
		// Only cancellation, deletion, or a later edit supersedes the writer's intent.
		if (intended !== undefined && intended !== saved) {
			expect(editor.draft?.value, `step ${step}: ${event}`).toBe(intended);
		}
	}
	await pending?.finish(true);
	expect(seen).toEqual(new Set(events));
});
