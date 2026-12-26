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

// The store serializes requests for one row. Resolve the oldest submitted
// write at arbitrary points between the two windows' inputs and Escapes.
it.each(Array.from({ length: 8 }, (_, i) => i * 100))('overlapping field saves and cancellations (seeds %i through +99)', async start => {
	const badCancel: number[] = [], falseConflict: number[] = [], lost: number[] = [];
	for (let seed = start; seed < start + 100; seed++) {
		let random = seed + 1;
		function pick(n: number) {
			random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
			return Math.floor(random / 2 ** 32 * n);
		}
		const id = `entry-${seed}`;
		const keys = ['body', 'synopsis'] as const;
		type Key = typeof keys[number];
		const saved = { body: 'Mill', synopsis: 'North' };
		const entry = () => ({ id, type: 'Location', name: 'A', data: { ...saved } });
		const windows = [0, 1].map(() => ({ body: entityField(entities, id, 'body'), synopsis: entityField(entities, id, 'synopsis') }));
		const queue: { key: Key; value: string; done: Promise<void>; receipt: PromiseWithResolvers<Response> }[] = [];
		const dispatch = [...queue];
		const intended = { ...saved };
		vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
			if (init?.method !== 'PATCH') return Promise.resolve(Response.json([entry()]));
			const next = dispatch.shift()!;
			const { data } = JSON.parse(String(init.body));
			for (const k of keys) if (data[k] !== (next.key === k ? next.value : saved[k])) badCancel.push(seed);
			return next.receipt.promise;
		});
		await entities.load();
		async function settle() {
			const next = queue[0];
			if (!next) return;
			const accepted = pick(2);
			if (accepted) saved[next.key] = next.value;
			next.receipt.resolve(accepted ? Response.json(entry()) : new Response(null, { status: 422 }));
			await next.done.catch(() => {});
			queue.shift();
		}
		function check() {
			for (const k of keys) {
				const f = windows[0][k];
				if (f.conflict) falseConflict.push(seed);
				if (f.draft?.value !== intended[k] && saved[k] !== intended[k]) lost.push(seed);
				if (!f.draft && get(entities)[0].data[k] !== saved[k]) badCancel.push(seed);
			}
		}
		for (let i = 0; i < 10; i++) {
			const key = keys[pick(2)];
			const field = windows[pick(2)][key];
			const action = pick(5);
			if (action < 3) {
				const value = `${key} ${i}`;
				intended[key] = value;
				field.edit(value, String(get(entities)[0].data[key]));
				field.save();
				const state = field.draft?.state;
				if (state?.kind === 'saving') {
					const item = { key, value, done: state.done, receipt: Promise.withResolvers<Response>() };
					queue.push(item);
					dispatch.push(item);
				}
				await Promise.resolve();
			} else if (action === 3) {
				field.cancel();
				intended[key] = queue.findLast(item => item.key === key)?.value ?? saved[key];
			} else await settle();
			check();
		}
		while (queue.length) { await settle(); check(); }
		for (const key of keys) windows[pick(2)][key].cancel();
		if (keys.some(k => get(entities)[0].data[k] !== saved[k])) badCancel.push(seed);
		retireEntryDrafts(entities, id);
	}
	expect({ wrongValue: [...new Set(badCancel)], falseConflict: [...new Set(falseConflict)], lost: [...new Set(lost)] })
		.toEqual({ wrongValue: [], falseConflict: [], lost: [] });
});
