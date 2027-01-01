import { get, writable } from 'svelte/store';

const pending = new Set<Promise<unknown>>();
const latest = new Map<symbol | string, Promise<unknown>>();
const creations = new Map<string, Promise<unknown>>();
export const failedWrites = writable<Array<{ message: string; unconfirmed?: boolean; retryKey?: symbol | string; creationId?: string; fields?: string[] }>>([]);

// Register the entire submission before its fetch starts. storyFetch owns
// keyed failures, so a refusal unblocks the next save without double reporting.
export function rowWriteQueue() {
	const tails = new Map<string, Promise<void>>();
	return function enqueue<T>(id: string, write: () => Promise<T>): Promise<T> {
		const prior = tails.get(id) ?? Promise.resolve();
		const run = prior.then(write);
		const tail = trackWrite(run.then(() => {}, () => {}));
		tails.set(id, tail);
		void tail.then(() => {
			if (tails.get(id) === tail) tails.delete(id);
		});
		return run;
	};
}

// A list read can expose a new row before its POST returns. Remember
// removals only while an overlapping request could still restore that row.
export function removalHistory() {
	const observers = new Set<Set<string>>();
	return {
		async during<T>(request: (removed: ReadonlySet<string>) => Promise<T>): Promise<T> {
			const removed = new Set<string>();
			observers.add(removed);
			try {
				return await request(removed);
			} finally {
				observers.delete(removed);
			}
		},
		record(id: string) {
			for (const removed of observers) removed.add(id);
		}
	};
}

// Retry uses the workspace's existing read-only warning, not failedWrites.
type Reload = () => Promise<void>;
export const missedReads = writable(new Set<Reload>());

export function sameRows<T>(a: T[], b: T[]) {
	return a.length === b.length && a.every((row, i) => row === b[i] || JSON.stringify(row) === JSON.stringify(b[i]));
}

// A list requested before a write was answered cannot decide that row.
// Keep the writer's result and check once after the last queued write.
export function sharedList<T extends { id: string }>(reload: Reload, overlay?: (row: T, changed: () => void) => T, parents?: (row: T) => string[]) {
	const store = writable<T[]>([]);
	const writes = new Set<{ id?: string }>();
	const reads = new Set<Set<string>>();
	const removals = removalHistory();
	let owed = false;
	const waiting = new Map<() => void, string | undefined>();
	function blocked(id?: string) {
		return owed && [...writes].some((write) => id === undefined || write.id === id);
	}
	function beforeRelatedRead(id?: string) {
		// A stuck save elsewhere must not delay a moved act's bars and links.
		if (blocked(id)) return new Promise<void>((resolve) => waiting.set(resolve, id));
	}
	function release() {
		for (const [resolve, id] of waiting) {
			if (blocked(id)) continue;
			waiting.delete(resolve);
			resolve();
		}
	}
	let checking: Promise<void> | undefined;
	function clearWarning() {
		checking = undefined;
		if (get(missedReads).delete(reload)) missedReads.set(get(missedReads));
	}
	function protect(id: string) {
		removals.record(`edit:${id}`);
		for (const read of reads) read.add(id);
	}
	function check() {
		owed = true;
		release();
		if (writes.size) return;
		owed = false;
		const request = checking = reload();
		return request.catch(() => {
			if (checking === request) missedReads.update((missed) => missed.add(reload));
		});
	}
	function begin(id?: string) {
		const write = { id };
		writes.add(write);
		if (reads.size) owed = true;
		return (refresh = false) => {
			if (id) protect(id);
			writes.delete(write);
			if (refresh || owed) return check();
		};
	}
	async function read(fetchRows: () => Promise<T[]>) {
		const protectedIds = new Set<string>();
		reads.add(protectedIds);
		if (writes.size) owed = true;
		try {
			const rows = await removals.during(async (removed) => (await fetchRows()).filter((row) =>
				!removed.has(row.id) && !parents?.(row).some((id) => removed.has(`entity:${id}`))));
			if (!reads.has(protectedIds)) return;
			// A successful read supersedes outstanding earlier reads. A caller
			// needn't wait for a later read that hasn't returned yet.
			for (const read of reads) {
				reads.delete(read);
				if (read === protectedIds) break;
			}
			install(rows, protectedIds);
		} finally {
			reads.delete(protectedIds);
		}
	}
	function install(rows: T[], protectedIds: Set<string>) {
		const active = new Set([...writes].map((write) => write.id));
		const keep = get(store).filter((row) => protectedIds.has(row.id) || active.has(row.id));
		const saved = new Map(keep.map((row) => [row.id, row]));
		const next: T[] = [];
		let confirmedChanged = false;
		for (const row of rows) {
			if (protectedIds.has(row.id) || active.has(row.id)) {
				const current = saved.get(row.id);
				if (current) next.push(!protectedIds.has(row.id) && overlay ? overlay(row, () => { confirmedChanged = true; }) : current);
				saved.delete(row.id);
			} else next.push(row);
		}
		const merged = [...next, ...saved.values()];
		// Pending edits can hide a change to the confirmed row. Otherwise an equal read is a no-op.
		if (confirmedChanged || !sameRows(get(store), merged)) store.set(merged);
		if (!protectedIds.size && !active.size) clearWarning();
	}
	function applyStaged(rows: T[], changes: ReadonlySet<string>) {
		reset();
		const ids = new Set([...changes].filter((id) => id.startsWith('edit:')).map((id) => id.slice(5)));
		install(rows.filter((row) => !parents?.(row).some((id) => changes.has(`entity:${id}`))), ids);
		if (changes.size || writes.size) void check();
	}
	function remove(id: string) {
		removals.record(id);
		protect(id);
	}
	function removeEntity(id: string) {
		removals.record(`entity:${id}`);
		store.update((rows) => rows.filter((row) => !parents?.(row).includes(id)));
	}
	function reset() {
		reads.clear();
		owed = false;
		release();
		clearWarning();
	}
	return { ...store, begin, read, beforeRelatedRead, protect, remove, reset, removeEntity, observe: removals.during, applyStaged };
}

type Data = Record<string, unknown>;

// Editors submit whole JSON objects, including siblings copied from another
// optimistic edit. Keep just this change, including explicit key removals.
function dataEdit(before: Data, after: Data, fields?: string[], named?: readonly string[], prefix = 'data.'): (base: Data) => Data {
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	const changes = named ?? [...keys].filter((key) => before[key] !== after[key] &&
		JSON.stringify(before[key]) !== JSON.stringify(after[key]));
	// The style picker edits individual keys inside the override object.
	// Clearing the last setting omits `style`. That removes only the keys
	// visible in the editor, not a setting introduced by a later refresh.
	const style = !named && changes.includes('style') && (after.style === undefined || typeof after.style === 'object')
		? dataEdit((before.style ?? {}) as Data, (after.style ?? {}) as Data, fields, undefined, 'data.style.') : null;
	for (const key of changes) if (!style || key !== 'style') fields?.push(prefix + key);
	const values = Object.fromEntries(changes.map((key) => [key, after[key]]));
	return (base) => {
		const result = { ...base, ...values };
		for (const key of changes) {
			if (!Object.hasOwn(after, key) || after[key] === undefined) delete result[key];
		}
		if (style) {
			const next = style((base.style ?? {}) as Data);
			if (Object.keys(next).length) result.style = next;
			else delete result.style;
		}
		return result;
	};
}

// Only keep a confirmed base while edits are queued. A refresh can advance
// that base, but it must not erase local edits or adopt a refused one.
export function pendingRowEdits<T extends { id: string; data: Data }>() {
	type Edit = (base: T) => Partial<T>;
	const rows = new Map<string, { saved: T; edits: Set<Edit> }>();
	function refresh(row: T, changed?: () => void): T {
		const pending = rows.get(row.id);
		if (!pending) return row;
		if (changed && !sameRows([pending.saved], [row])) changed();
		pending.saved = row;
		let visible = pending.saved;
		for (const edit of pending.edits) visible = { ...visible, ...edit(visible) };
		return visible;
	}
	function queue(visible: T | undefined, patch: Partial<T>, dataKeys?: readonly string[]) {
		if (!visible) return { fields: undefined, optimistic: patch, queued: () => false, body: () => patch, finish: (saved?: T) => saved };
		const { id } = visible;
		const pending = rows.get(id) ?? { saved: visible, edits: new Set<Edit>() };
		const fields = Object.keys(patch).filter((key) => key !== 'data');
		const data = patch.data ? dataEdit(visible.data ?? {}, patch.data, fields, dataKeys) : null;
		const edit: Edit = (base) => data ? { ...patch, data: data(base.data ?? {}) } : patch;
		pending.edits.add(edit);
		let sent = pending.saved;
		rows.set(id, pending);
		return {
			fields: patch.data ? fields : undefined,
			optimistic: dataKeys ? edit(visible) : patch,
			queued: () => pending.edits.size > 0,
			body: () => {
				sent = pending.saved;
				return edit(sent);
			},
			finish(saved?: T) {
				pending.edits.delete(edit);
				// A queued full-object save must retain sibling fields seen while
				// waiting. Apply the confirmed changes, not a copy of the old base.
				if (saved && pending.edits.size && sent !== pending.saved) {
					saved = { ...saved, data: dataEdit(sent.data, saved.data)(pending.saved.data) };
				}
				const result = refresh(saved ?? pending.saved);
				if (!pending.edits.size) rows.delete(id);
				return result;
			}
		};
	}
	return { queue, refresh, saved: (id: string) => rows.get(id)?.saved };
}

// Retry identity follows JSON values, independent of object insertion order.
export function writeRetryKey(operation: string, payload: unknown): string {
	return `${operation}:${JSON.stringify(payload, (_key, value) =>
		value && typeof value === 'object' && !Array.isArray(value)
			? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
			: value
	)}`;
}

export function trackCreation<T>(retryKey: string, create: (id: string) => Promise<T>): Promise<T> {
	const inFlight = creations.get(retryKey);
	if (inFlight) return inFlight as Promise<T>;
	const id = get(failedWrites).find((failure) => failure.retryKey === retryKey)?.creationId ?? crypto.randomUUID();
	const task = trackWrite(create(id), retryKey, id).finally(() => creations.delete(retryKey));
	creations.set(retryKey, task);
	return task;
}

export function trackWrite<T>(task: Promise<T>, retryKey?: symbol | string, creationId?: string, fields?: string[]): Promise<T> {
	pending.add(task);
	if (retryKey) latest.set(retryKey, task);
	void task.then(
		() => {
			pending.delete(task);
			if (retryKey && latest.get(retryKey) === task) {
				latest.delete(retryKey);
				// A shared form may save only some of the fields that failed.
				failedWrites.update((errors) => errors.flatMap((failure) => {
					if (failure.retryKey !== retryKey) return [failure];
					const remaining = failure.fields?.filter((field) => !fields?.includes(field));
					return remaining?.length ? [{ ...failure, fields: remaining }] : [];
				}));
			}
		},
		(error) => {
			pending.delete(task);
			if (retryKey) {
				if (latest.get(retryKey) !== task) return;
				latest.delete(retryKey);
			}
			failedWrites.update((errors) => {
				const prior = retryKey && errors.find((failure) => failure.retryKey === retryKey);
				const refused = new Set([...(prior && prior.fields || []), ...(fields ?? [])]);
				return [
					...errors.filter((failure) => !retryKey || failure.retryKey !== retryKey),
					{ message: error instanceof Error ? error.message : 'A change could not be saved', retryKey,
						...(error?.unconfirmed ? { unconfirmed: true } : {}),
						...(creationId ? { creationId } : {}), ...(refused.size ? { fields: [...refused] } : {}) }
				];
			});
		}
	);
	return task;
}

export async function flushPendingWrites(): Promise<void> {
	while (pending.size) await Promise.allSettled(pending);
	const failures = get(failedWrites);
	if (failures.some(f => f.unconfirmed)) throw Object.assign(new Error('Some saves could not be confirmed. Review them in Account before leaving this workspace.'), { unconfirmed: true });
	if (failures.length) throw new Error('Some changes failed to save. Review them in Account before leaving this workspace.');
}
