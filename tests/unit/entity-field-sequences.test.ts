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
				intended = pick(4) ? `Edit ${step}` : pending?.sent ?? saved;
				editor.edit(intended);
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
const batches = Array.from({ length: 8 }, (_, i) => i * 100);
it.each(batches.flatMap(start => [false, true].map(incoming => ({ start, incoming }))))(
	'overlapping edits and Escape (100 seeds from $start; outside writes: $incoming)', async ({ start, incoming }) => {
	const badCancel: number[] = [], falseConflict: number[] = [], lost: number[] = [], missed: number[] = [];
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
		const queue: { key: Key; value: string; done: Promise<void>; started: PromiseWithResolvers<string>; receipt: PromiseWithResolvers<Response> }[] = [];
		const dispatch: typeof queue = [];
		const intended = { ...saved };
		let outside: Key | undefined;
		vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
			if (init?.method !== 'PATCH') return Promise.resolve(Response.json([entry()]));
			const next = dispatch.shift()!;
			const { data, expected } = JSON.parse(String(init.body));
			expect(Object.keys(expected.data)).toEqual([next.key]);
			next.started.resolve(expected.data[next.key]);
			for (const k of keys) {
				// Unobserved writes are protected by the server merging only the named field.
				if (k !== next.key && k === outside && !(seed % 2)) continue;
				if (data[k] !== (next.key === k ? next.value : saved[k])) badCancel.push(seed);
			}
			return next.receipt.promise;
		});
		// A refused edit may still be refreshing the previous seed. Load this fixture afresh.
		await entities.refreshAfterMutation();
		async function settle() {
			const next = queue[0];
			if (!next) return;
			const base = await next.started.promise;
			const conflict = base !== saved[next.key] && next.value !== saved[next.key];
			const accepted = pick(2) && !conflict;
			if (accepted) saved[next.key] = next.value;
			next.receipt.resolve(conflict ? Response.json(entry(), { status: 409 })
				: accepted ? Response.json(entry()) : new Response(null, { status: 422 }));
			await next.done.catch(() => {});
			queue.shift();
		}
		function check() {
			for (const k of keys) {
				const f = windows[0][k];
				if (f.conflict && outside !== k) falseConflict.push(seed);
				if (f.draft?.value !== intended[k] && saved[k] !== intended[k]) lost.push(seed);
				if (!f.draft && get(entities)[0].data[k] !== saved[k]) badCancel.push(seed);
			}
		}
		for (let i = 0; i < 10 || (i === 10 && incoming && !queue.length); i++) {
			const key = keys[pick(2)];
			const field = windows[pick(2)][key];
			const action = i === 10 ? 0 : pick(5);
			if (action < 3) {
				const value = `${key} ${i}`;
				intended[key] = value;
				field.edit(value);
				field.save();
				const state = field.draft?.state;
				if (state?.kind === 'saving') {
					const item = { key, value, done: state.done, started: Promise.withResolvers<string>(), receipt: Promise.withResolvers<Response>() };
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
		// Deliver an outside change beneath a randomly selected pending edit.
		// A stale comparison must fail at commit, even without a refresh.
		if (incoming) {
			await queue[0].started.promise;
			outside = queue[pick(queue.length)].key;
			saved[outside] = 'From elsewhere';
			if (seed % 2) await entities.applyNoteMutation({ saved: { ...entities.confirmed(id)!, data: { ...saved } } });
		}
		while (queue.length) { await settle(); check(); }
		if (outside && windows[0][outside].conflict?.saved !== 'From elsewhere') missed.push(seed);
		for (const key of keys) windows[pick(2)][key].cancel();
		if (keys.some(k => get(entities)[0].data[k] !== saved[k])) badCancel.push(seed);
		retireEntryDrafts(entities, id);
	}
	expect({ wrongValue: [...new Set(badCancel)], falseConflict: [...new Set(falseConflict)], lost: [...new Set(lost)], missed })
		.toEqual({ wrongValue: [], falseConflict: [], lost: [], missed: [] });
});
