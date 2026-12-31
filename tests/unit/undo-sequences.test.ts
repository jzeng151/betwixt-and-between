import { get } from 'svelte/store';
import { expect, it, vi } from 'vitest';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry, conflictingDrafts, entityForm, recoverableDrafts } from '$lib/util/pending-commit.js';

// Real forms, edit histories, read protection and write queue. Only HTTP is simulated:
// commit before releasing the response, and snapshot a read before delivering it.
// A separate tab has its own row queue and never sees this document’s drafts.
vi.resetModules();
const { entities: tab } = await import('$lib/stores/entities.js');
const A = 'First', B = 'Home', C = 'Outside';
const input = { type: 'Later', A, B, clear: '', append: 'First!' };
const remounts = ['minimise', 'close', 'done-edit'];
const drain = () => flushPendingWrites().catch(() => {});
const originals = { motivation: B, biography: '', note: 'Ink', title: 'Cass', group: B, noteTitle: 'Letter' };
type Kind = keyof typeof originals;
type Exits = Record<string, number>;
async function play(events: string[], exits: Exits, kind: Kind) {
	const [start, mode, action, whoCancels] = events;
	const original = mode === 'continue' ? 'Rosee' : originals[kind];
	const key = kind === 'title' || kind === 'noteTitle' ? '' : kind === 'note' || kind === 'biography' ? 'body' : 'motivation';
	const id = 'cass';
	let stored: string = original, sibling = 'Guild', outside = false, overwritten = false;
	const row = () => ({ id, name: key ? 'Cass' : stored, type: kind === 'note' || kind === 'noteTitle' ? 'Note' : 'Character',
		data: { ...(key ? { [key]: stored } : {}), affiliation: sibling } });
	const sent = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
	let pause = false, lost = false, recovering = false, refused = false, grouped = false;
	let answer = '', decided = false;
	vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
		if (!init) {
			const snapshot = [row()];
			if (recovering) await read.promise;
			return Response.json(snapshot);
		}
		const { data, name, expected } = JSON.parse(String(init.body));
		if (lost && events[0] === 'offline') { lost = false; recovering = true; throw new TypeError('offline'); }
		if (lost && events[0] === 'refuse') { lost = false; refused = true; return new Response(null, { status: 400 }); }
		const outcome = answer;
		answer = '';
		if (outcome === 'during' || (pause && ['400', '422', '500'].includes(outcome))) { sent.resolve(); await reply.promise; }
		if (['400', '422', '429', '500', '503'].includes(outcome)) return new Response(null, { status: Number(outcome) });
		if (outcome === '409') stored = C;
		const next = key ? data[key] ?? '' : name.trim();
		const other = expected.data?.affiliation;
		const matches = [next, key ? expected.data[key] : expected.name].flat().includes(stored) &&
			(other === undefined || [other, data.affiliation].flat().includes(sibling));
		const unchanged = stored === next ? [key] : [];
		if (other !== undefined && data.affiliation === sibling) unchanged.push('affiliation');
		if (matches) {
			overwritten ||= stored === C && next !== C && !decided;
			stored = next;
			if (other !== undefined) { sibling = data.affiliation; grouped ||= key in expected.data; }
		} else refused = true;
		const response = Response.json(matches && outcome !== 'legacy' ? { ...row(), unchanged } : row(), { status: matches ? 200 : 409 });
		if (pause) { sent.resolve(); await reply.promise; }
		if (outcome === '504') return new Response(null, { status: 504 });
		if (outcome === 'broken') return new Response('{');
		if (outcome === 'lost') throw new TypeError('lost reply');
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
		if (['queue', 'transfer', 'edited', 'same', 'continue'].includes(mode)) {
			const other = mount(), first = form.value(key);
			const write = (text: string) => {
				form.edit(key, text);
				if (kind === 'motivation' || kind === 'group') form.save(); else form.field(key).save();
			};
			const check = (label: string, want: string) => {
				if (stored !== want || overwritten) throw new Error(`${label}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(stored)}`);
			};
			try {
				if (mode === 'continue') {
					// Both reply orders have the same oracle. An unconfirmed save followed
					// by a matching Retry is ours; a refused save rescued elsewhere isn't.
					const prior = action === 'prior' || action === 'outside';
					if (prior) { write('Ro'); await drain(); check('prior', 'Ro'); }
					const retry = start === 'retry' || start === 'rescued';
					if (retry) {
						answer = start === 'retry' ? 'lost' : '422';
						write('Rose'); await drain(); await entities.load();
						if (!form.field(key).failed) throw new Error('missing Retry');
					}
					const matched = start === 'match' || start === 'rescued';
					const peer = entityForm(tab, id);
					async function outsideSave(text: string) {
						await tab.load(); peer.edit(key, text); await peer.save(); check('outside', text);
					}
					if (matched) await outsideSave('Rose');
					if (kind === 'group') form.edit('affiliation', 'Town');
					answer = start;
					pause = true;
					if (retry) form.save(true); else write('Rose');
					await sent.promise;
					if (whoCancels === 'answer-first') { reply.resolve(); await drain(); }
					const author = form;
					if (action === 'handover') form = other;
					if (action === 'release') { form.mounted = false; form = mount(); }
					if (form.value(key) !== 'Rose') throw new Error('wrong text before continuing');
					if (kind === 'group') form.edit('affiliation', 'Coast');
					const next = action === 'split' ? 'Rosie' : 'Rose Smith';
					if (action === 'split') form.edit(key, 'Rosi');
					else if (action === 'typing') form.edit(key, next);
					else write(next);
					if (action === 'two') write('Third');
					if (action === 'again') { write('Rose'); write('Third'); }
					if (action === 'reopen') { form.mounted = false; form = mount(); }
					reply.resolve(); await drain();
					if (action === 'split') {
						if (form.value(key) !== 'Rosi') throw new Error('lost typing across reply');
						write(next); await drain();
					}
					if (action === 'typing') { await form.save(); await drain(); }
					const last = action === 'two' || action === 'again' ? 'Third' : next;
					check('continued', last);
					if (kind === 'group' && sibling !== 'Coast') throw new Error('missing sibling');
					if (action === 'handover') { await author.cancel(); check('handover', last); }
					if (action === 'outside') await outsideSave('Ro');
					await form.cancel();
					check('continued Cancel', action === 'outside' ? 'Ro' : matched ? 'Rose' : first);
					if (kind === 'group' && (!grouped || sibling !== 'Guild')) throw new Error('wrong grouped undo');
				} else if (mode === 'same') {
					await tab.load();
					const shared = action === 'takeover';
					const peer = shared ? other : entityForm(tab, id);
					const correct = async () => {
						peer.edit(key, A);
						await peer.save();
						check('peer stored', A);
					};
					if (start === 'before') await correct();
					answer = start;
					pause = shared || action === 'queued';
					if (kind === 'group') form.edit('affiliation', 'Town');
					write(A);
					if (pause || start === 'during') await sent.promise;
					if (start === 'during') await correct();
					if (pause) {
						// Queue the same text again before the first reply. A data group
						// includes the pending field; titles are trimmed on submission.
						const editor = shared ? peer : form;
						editor.edit(key, key ? A : ` ${A} `);
						if (key) editor.edit('affiliation', 'Coast');
						editor.save();
					}
					reply.resolve();
					await drain();
					if (action === 'rescue') {
						check('refused', start === '409' ? C : first);
						if (start === '409') { decided = true; await tab.load(); }
						await correct();
					} else if (start === 'after') await correct();
					else if (action === 'retry') {
						await entities.load();
						await form.save(true);
					} else if (action === 'repeat') {
						write('Second'); await drain(); check('middle', 'Second');
						write(A); await drain();
					}
					check('same text', A);
					const author = whoCancels === 'author';
					const peerStored = start === 'before' || start === 'during' || action === 'rescue';
					const own = shared ? false : author !== peerStored;
					await (author ? form : peer).cancel();
					check('identical Cancel', own ? start === '409' ? C : first : A);
					if (kind === 'group' && (!grouped || sibling !== (author ? 'Guild' : 'Town'))) throw new Error('wrong sibling');
					if (!author && action === 'rescue') form.field(key).cancel();
				} else if (mode === 'queue') {
					answer = start;
					pause = true;
					write(!key && action === 'padded' ? '  First  ' : A);
					await sent.promise;
					if (action !== 'single') write('Second');
					if (action === 'three') write('Third');
					reply.resolve();
					await drain();
					await entities.load();
					const last = action === 'single' ? A : action === 'three' ? 'Third' : 'Second';
					const before = start === '409' ? C : last;
					check('queued', before);
					if (whoCancels === 'other') {
						await other.cancel();
						check('other Cancel', before);
						if (start === '409' && !form.field(key).conflict) throw new Error('lost conflict');
					}
					await form.cancel();
					check('Cancel', start === '409' ? before : first);
				} else if (mode === 'edited') {
					const draft = 'Stranded at home', back = events[4] === 'back';
					const blur = (editor: typeof form, retry = false) => kind === 'motivation'
						? editor.save(retry, [key]) : editor.field(key).save(retry);
					const revise = (editor: typeof form) => {
						if (editor.value(key) !== draft) throw new Error('missing shared draft');
						editor.edit(key, draft + '!');
						if (back) editor.edit(key, draft);
					};
					answer = start;
					write(draft);
					await drain();
					await entities.load();
					if (action === 'release') { form.mounted = false; form = mount(); }
					revise(other);
					const revised = other.value(key);
					if (action === 'lateConflict') {
						stored = C;
						await entities.load();
						await blur(other, true);
						await drain();
					}
					if (start === '409' || action === 'lateConflict') {
						decided = true;
						const choice = action === 'list' ? conflictingDrafts(entities, [row()])[0] : other.field(key).conflict!;
						choice.keepDraft();
					} else if (action === 'list') await recoverableDrafts(entities, [row()])[0].editor.save(true);
					else if (action === 'Done') other.done();
					else if (action === 'blur') await blur(other);
					else {
						await blur(other);
						await drain();
						if (!other.field(key).failed) throw new Error('missing Retry');
						if (action === 'twice') answer = '503';
						await blur(action === 'sender' ? form : other, true);
						await drain();
						if (action === 'twice') {
							const third = mount();
							revise(third);
							await blur(third, true);
						}
					}
					await drain();
					check('after decision', revised);
					const author = whoCancels === 'author';
					if (author) { other.done(); await drain(); }
					const cancel = author ? form : other;
					const sentHere = author ? action === 'sender' : !['sender', 'list', 'twice'].includes(action);
					const undoTo = author ? first : decided ? C : draft;
					const asks = cancel.needsQuestion();
					await cancel.cancel();
					check('edited Cancel', sentHere ? undoTo : revised);
					if (!sentHere && asks) throw new Error('asked about adopted prose');
					if (action === 'twice') {
						await (author ? other : form).cancel();
						check('second takeover', revised);
					}
				} else {
					if (start !== 'recover') { write(A); await drain(); }
					const conflict = start === 'keep' || start === 'use';
					answer = conflict ? '409' : '400';
					write('Second');
					await drain();
					await entities.load();
					const previous = stored;
					const list = action === 'list';
					if (conflict) {
						const choice = list ? conflictingDrafts(entities, [row()])[0] : other.field(key).conflict!;
						if (start === 'use') choice.useSaved();
						else { decided = true; choice.keepDraft(); }
					} else if (list) await recoverableDrafts(entities, [row()])[0].editor.save(true);
					else if (kind === 'motivation') await other.save(true);
					else await other.field(key).save(true);
					await drain();
					const adopted = start === 'use' ? C : 'Second';
					check('decision', adopted);
					if (form.needsQuestion()) throw new Error('asked about transferred prose');
					if (whoCancels === 'author') {
						await form.cancel();
						check('author Cancel', adopted);
					} else {
						await other.cancel();
						check('other Cancel', list ? adopted : previous);
						await form.cancel();
						check('both Cancel', list ? adopted : conflict ? C : first);
					}
				}
				await drain();
				if (form.field(key).draft || get(failedWrites).length) throw new Error('unsettled decision');
				exits.clean = (exits.clean ?? 0) + 1;
				return '';
			} catch (error) { return String(error); }
		}
		lost = start === 'lose-save';
		form.edit(key, A);
		await form.save();
		let target: string = A, undoTo: string = original;
		if (start !== 'saved' && start !== 'lose-save') {
			lost = true;
			await form.cancel().catch(() => {});
		}
		const editors = [form];
		let error = '';
		function check(label: string, want: string, got: string) {
			if (want !== got) error ||= `${label}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
		}
		if (mode === 'pair') {
			if (start !== 'lose-save') { read.resolve(); await entities.load(); }
			second = mount();
			editors.push(second);
			const before = editors.map(editor => editor.value(key));
			check('owner', A, before[0]);
			check('other', start === 'lose-undo' ? original : A, before[1]);
			const undo = [original, before[1]];
			let last = -1, pending: string | undefined;
			for (const step of events.slice(2)) {
				const who = Number(step[0]), action = step.slice(1), editor = editors[who];
				if (action === 'type' || action === 'back') {
					before[who] = editor.value(key);
					if (last !== who && last !== -1) undo[who] = before[who];
					editor.edit(key, action === 'back' ? original : who ? 'Second' : 'Later');
					if (kind === 'group') editor.edit('affiliation', 'Town');
				} else if (action === 'hold') {
					last = who;
					pending = editor.value(key);
					pause = true;
					editor.save();
					await sent.promise;
				} else if (action === 'Escape') {
					editor.field(key).cancel();
					check('Escape', before[who], editor.value(key));
				} else if (action === 'Cancel') {
					read.resolve();
					const otherWon = last !== -1 && last !== who;
					const expected = otherWon ? pending ?? stored : undo[who];
					const answer = editor.cancel();
					reply.resolve();
					await answer;
					check('Cancel', expected, stored);
					if (kind === 'group' && !otherWon) check('group Cancel', 'Guild', sibling);
				} else {
					const shown = editor.value(key);
					const untouched = editor.field(key).draft?.state.kind === 'kept' && action !== 'Done';
					if (action === 'Done') editor.done(); else editor.save();
					if (action !== 'blur') editor.mounted = false;
					reply.resolve();
					await drain();
					if (!untouched && start !== 'lose-save') check(action, shown, stored);
					if (action !== 'blur') editors[who] = mount();
					last = who;
					pending = undefined;
				}
			}
			read.resolve(); await entities.load();
			if (kind === 'group' && !grouped) error ||= 'missing joint write';
			if (kind === 'group' && events.at(-1)?.endsWith('Cancel') === false) check('group save', 'Town', sibling);
		} else {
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
					if (!outside) check('screen at Done', target, form.value(key));
					form.done();
				}
				else if (event === 'Cancel') { target = undoTo; cancel = form.cancel(); }
				if (event === 'blur' && form.pending.length) await sent.promise;
			}
			read.resolve(); reply.resolve();
			await cancel;
			await drain();
			if (second) editors.push(second);
			if (cancel && second) check('second', 'Island draft', second.value(key));
			if (!outside && !form.field(key).failed && !form.field(key).conflict) check('exit', target, stored);
		}
		await drain();
		const field = form.field(key);
		if (overwritten || (outside && stored !== C)) error ||= 'overwrote C';
		// C can land after the last response. Deliver a snapshot taken *after* C, not a reused older read.
		if (outside) await entities.refreshAfterMutation();
		const warning = get(failedWrites).length > 0;
		const conflict = !!field.conflict;
		const draft = field.draft && field.draft.state.kind !== 'kept';
		// Count each exit once. A comparison or Retry is more specific than its Account warning.
		const exit = conflict ? outside ? 'outsideConflict' : 'unexpectedConflict'
			: draft ? field.failed ? 'retry' : 'typing' : warning ? 'warning' : 'clean';
		exits[exit] = (exits[exit] ?? 0) + 1;
		if (conflict && !outside) error ||= 'unnecessary conflict';
		if ((warning || field.failed) && !recovering && !refused) error ||= 'spurious warning';
		if (draft && !warning && !second && !outside) error ||= 'stranded draft';
		if (!draft && !warning) for (const editor of editors) check('display', stored, editor.value(key));
		return error;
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
	const exits: Exits = {};
	async function check(path: string[], kind: Kind = 'motivation') {
		count++;
		const error = await play(path, exits, kind);
		if (error) failures.push(`${kind} ${path.join(' ')}: ${error}`);
	}
	for (const kind of ['motivation', 'biography', 'note', 'title', 'noteTitle', 'group'] as const) {
		for (const order of ['answer-first', 'typing-first']) {
			for (const reply of ['match', '422', 'lost', 'ok', 'retry', 'rescued']) {
				for (const action of ['typing', 'split', 'one', 'two', 'prior', 'again']) await check([reply, 'continue', action, order], kind);
			}
			if (kind === 'group') continue;
			for (const action of ['outside', 'handover', 'release']) await check(['match', 'continue', action, order], kind);
			// Only entries adopt a save already in flight. Opening a note doesn't claim it.
			if (kind !== 'note' && kind !== 'noteTitle') await check(['match', 'continue', 'reopen', order], kind);
		}
		for (const exit of ['author', 'peer']) {
			for (const timing of ['before', 'during', 'after']) await check([timing, 'same', 'correct', exit], kind);
			if (kind === 'group') continue;
			for (const refusal of ['400', '409', '422', '429']) await check([refusal, 'same', 'rescue', exit], kind);
			for (const lost of ['lost', '504', 'broken']) await check([lost, 'same', 'retry', exit], kind);
			for (const answer of ['ok', '422']) await check([answer, 'same', 'queued', exit], kind);
			for (const action of ['repeat', 'takeover']) await check(['ok', 'same', action, exit], kind);
			await check(['legacy', 'same', 'single', exit], kind);
		}
	}
	for (const kind of ['motivation', 'biography', 'note', 'title', 'noteTitle'] as const) {
		for (const first of ['503', '504', 'lost', '409']) for (const exit of ['author', 'other']) {
			for (const edit of ['back', 'change']) {
				const actions = first === '409' ? ['keep', 'list'] : edit === 'back'
					? ['retry', 'list', 'sender', 'release', 'twice', 'lateConflict'] : ['blur', 'Done', 'list'];
				for (const action of actions) await check([first, 'edited', action, exit, edit], kind);
			}
		}
		for (const first of ['400', '409', '500', 'lost', '504', 'broken', 'ok']) {
			for (const action of ['two', 'three']) for (const exit of ['author', 'other']) {
				await check([first, 'queue', action, exit], kind);
			}
			if (['504', 'broken', 'lost'].includes(first)) await check([first, 'queue', 'single', 'author'], kind);
		}
		if (kind === 'title' || kind === 'noteTitle') await check(['ok', 'queue', 'padded', 'author'], kind);
		for (const choice of ['retry', 'recover', 'keep', 'use']) for (const where of ['editor', 'list']) {
			for (const exit of ['author', 'both']) await check([choice, 'transfer', where, exit], kind);
		}
	}
	for (const kind of ['motivation', 'biography', 'note', 'title', 'group'] as const) {
		await check(['lose-save', 'pair', '0back', '0blur'], kind);
		for (const start of ['saved', 'offline', 'lose-undo', 'refuse']) for (const who of [0, 1]) {
			for (const end of ['blur', 'Done', 'Cancel', 'minimise', 'close']) {
				const path = [start, 'pair', `${who}type`];
				await check([...path, `${who}blur`, `${who}${end}`], kind);
				if (kind !== 'group') await check([...path, `${who}Escape`, `${who}${end}`], kind);
				if (kind !== 'group') {
					await check([...path, `${who}hold`, `${1 - who}type`, `${1 - who}${end}`], kind);
					await check([...path, `${who}hold`, `${1 - who}type`, `${1 - who}Escape`, `${1 - who}${end}`], kind);
				}
				if (kind !== 'group' && end === 'Cancel') {
					for (const finish of [who, 1 - who]) {
						await check([...path, `${who}blur`, `${1 - who}type`, `${1 - who}blur`, `${finish}Cancel`], kind);
					}
					await check([...path, `${who}blur`, `${1 - who}type`, `${1 - who}Escape`, `${1 - who}Done`], kind);
				}
			}
		}
	}
	for (const end of ['Done', 'Cancel']) {
		for (const text of ['clear', 'B', 'type']) {
			await check(['lose-undo', 'append', 'A', 'blur', text, 'read', end], 'biography');
		}
		for (const via of remounts) for (const reply of [[], ['answer']]) {
			await check(['lose-undo', 'type', 'blur', via, ...reply, end]);
		}
		for (const text of ['type', 'B', 'clear']) for (const via of ['blur', ...remounts]) {
			for (const after of ['A', 'B', 'clear', 'type']) {
				await check(['saved', text, via, 'lose', after, end]);
				await check(['saved', text, via, after, 'lose', end]);
			}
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
	console.info(`${count} schedules, ${failures.length} failures`, exits, failures.slice(0, 12), failures.reduce<Record<string, number>>((counts, error) => {
		const [, start, mode, action, who, edit] = error.split(' ');
		const path = [start, mode, action, who, edit].join(' ');
		counts[path] = (counts[path] ?? 0) + 1;
		return counts;
	}, {}));
	expect(failures.slice(0, 20)).toEqual([]);
}, 15000);
