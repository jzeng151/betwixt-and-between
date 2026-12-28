import { get } from 'svelte/store';
import { expect, it, vi } from 'vitest';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, entityForm } from '$lib/util/pending-commit.js';

// Real forms, receipts, read protection and write queue. Only HTTP is simulated:
// commit before releasing the response, and snapshot a read before delivering it.
const A = 'First', B = 'Home', C = 'Outside';
const input = { type: 'Later', A, B, clear: '', append: 'First!' };
const remounts = ['minimise', 'close', 'done-edit'];
const drain = () => flushPendingWrites().catch(() => {});
async function play(events: string[], original = B) {
	const key = original ? 'motivation' : 'body';
	const id = 'cass';
	let stored = original, outside = false, overwritten = false;
	const row = () => ({ id, name: 'Cass', type: 'Character', data: { [key]: stored } });
	const sent = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
	let pause = false, lost = false, recovering = false;
	vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
		if (!init) {
			const snapshot = [row()];
			if (recovering) await read.promise;
			return Response.json(snapshot);
		}
		const { data, expected } = JSON.parse(String(init.body));
		const next = data[key] ?? '';
		const matches = [next, expected.data[key]].flat().includes(stored);
		if (matches) {
			overwritten ||= stored === C && next !== C;
			stored = next;
		}
		const response = Response.json(row(), { status: matches ? 200 : 409 });
		if (pause) { sent.resolve(); await reply.promise; }
		if (lost) { lost = false; recovering = true; throw new TypeError('lost reply'); }
		return response;
	});
	function mount() {
		const form = entityForm(entities, id);
		form.field(key);
		form.mounted = true;
		return form;
	}
	try {
		await entities.load();
		let form = mount(), second: ReturnType<typeof mount> | undefined;
		form.edit(key, A);
		await form.save();
		let target = A, undoTo = original;
		if (events[0] === 'lose-undo') {
			lost = true;
			await form.cancel().catch(() => {});
		}
		pause = true;
		let cancel: Promise<unknown> | undefined;
		// Each run ends with one explicit decision. The held write can
		// settle either side of that decision, including after adoption.
		for (const event of events.slice(1)) {
			if (event in input) {
				target = input[event as keyof typeof input];
				form.edit(key, target);
			} else if (event === 'blur') form.save();
			else if (event === 'second') { second = mount(); second.edit(key, 'Island draft'); }
			else if (remounts.includes(event)) {
				if (event === 'done-edit') form.done();
				else form.save();
				if (events[0] === 'saved') undoTo = A;
				form.mounted = false;
				form = mount();
			} else if (event === 'C') { outside = true; stored = C; }
			else if (event === 'read' && recovering) { read.resolve(); await entities.load(); }
			else if (event === 'answer' || event === 'lose') {
				lost = event === 'lose' && !!form.pending.length;
				reply.resolve();
				await drain();
			} else if (event === 'Done') {
				if (second) { form = second; target = 'Island draft'; }
				form.done();
			}
			else if (event === 'Cancel') { target = undoTo; cancel = form.cancel(); }
			if (event === 'blur' && form.pending.length) await sent.promise;
		}
		read.resolve(); reply.resolve();
		await cancel;
		await drain();
		const field = form.field(key);
		if (overwritten || (outside && stored !== C)) return 'overwrote C';
		if (cancel && second && second.value(key) !== 'Island draft') return 'lost second editor typing';
		if (get(failedWrites).length || field.failed || field.conflict) return;
		if (!outside && stored !== target) return `wanted ${JSON.stringify(target)}, stored ${JSON.stringify(stored)}`;
	} finally {
		read.resolve(); reply.resolve();
		await drain();
		await entities.load();
		_resetPendingCommitRegistry();
		failedWrites.set([]);
		vi.unstubAllGlobals();
	}
}

// One save in flight, one handover, one independent writer. Only deliver
// responses that are outstanding; second-editor typing remains unsubmitted.
function next(path: string[]) {
	const options = ['type', 'A', 'B', 'clear', 'blur'];
	const undo = path[0] === 'lose-undo';
	if (!path.includes('C')) options.push('C');
	if ((undo || path.includes('lose')) && !path.includes('read')) options.push('read');
	if (path.includes('second')) return options.filter(e => ['C', 'read'].includes(e));
	if (!path.includes('answer') && !path.includes('lose')) {
		if (path.includes('blur') || path.some(e => remounts.includes(e))) {
			options.push('answer');
			if (!undo) options.push('lose');
		}
		if (path.some(e => e in input) && !path.some(e => remounts.includes(e))) options.push(...remounts);
	}
	options.push('second');
	return options;
}

it('stores the last edit or shows a draft or warning across delayed saves and handovers', async () => {
	const failures: string[] = [];
	let count = 0;
	async function check(path: string[], original = B) {
		count++;
		const error = await play(path, original);
		if (error) failures.push(`${path.join(' ')}: ${error}`);
	}
	for (const end of ['Done', 'Cancel']) {
		for (const text of ['clear', 'B', 'type']) {
			await check(['lose-undo', 'append', 'A', 'blur', text, 'read', end], '');
		}
		for (const via of remounts) for (const reply of [[], ['answer']]) {
			await check(['lose-undo', 'type', 'blur', via, ...reply, end]);
		}
		for (const text of ['type', 'B', 'clear']) for (const via of ['blur', ...remounts]) {
			await check(['saved', text, via, 'lose', 'A', end]);
		}
	}
	async function walk(path: string[], depth: number) {
		for (const end of ['Done', 'Cancel']) await check([...path, end]);
		if (depth) for (const step of next(path)) await walk([...path, step], depth - 1);
	}
	for (const start of ['lose-undo', 'saved']) await walk([start], 3);
	let seed = 158;
	const pick = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
	for (let i = 0; i < 200; i++) {
		const path = [pick(2) ? 'lose-undo' : 'saved'];
		const length = 5 + pick(8);
		while (path.length < length) {
			const choices = next(path);
			if (!choices.length) break;
			path.push(choices[pick(choices.length)]);
		}
		await check([...path, pick(2) ? 'Done' : 'Cancel']);
	}
	console.info(`${count} schedules, ${failures.length} failures`, failures.slice(0, 12));
	expect(failures.slice(0, 20)).toEqual([]);
}, 15000);
