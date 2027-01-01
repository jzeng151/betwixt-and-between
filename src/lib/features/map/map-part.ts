import { fromStore, get, writable } from 'svelte/store';

// A join asks for one fresh list. Overlapping joins share it. A write
// invalidates an older read. The last join or release decides whether
// to refresh or discard the rows once all writes have settled.
export function mapPart<T>(
	fetchRows: (id: string) => Promise<T>,
	install: (id: string, rows: T) => void,
	clear?: () => void
) {
	const state = writable<'idle' | 'loading' | 'loaded' | 'error'>('idle');
	let reading: Promise<T> | undefined;
	let wanted: (() => void | Promise<void>) | undefined;
	let writes = 0;
	let drained: PromiseWithResolvers<void> | undefined;
	let owner: string | undefined;
	let uncertain = false;
	function flush() {
		if (writes) return;
		drained?.resolve();
		drained = undefined;
		return wanted?.();
	}

	function apply(id: string, rows: T) {
		install(id, rows);
		uncertain = false;
		reading = wanted = undefined;
		state.set('loaded');
	}

	function load(id: string) {
		owner = id;
		if (reading) return;
		wanted = () => read(id);
		return flush();
	}
	async function read(id: string) {
		if (get(state) === 'idle') state.set('loading');
		const request = reading = fetchRows(id);
		try {
			const rows = await request;
			if (reading === request) apply(id, rows);
		} catch (err) {
			if (reading !== request) return;
			reading = wanted = undefined;
			if (get(state) !== 'loaded') state.set('error');
			console.error('Could not refresh map data:', err);
		}
	}
	function write<A extends unknown[], U>(save: (...args: A) => Promise<U>) {
		return async (...args: A) => {
			reading = undefined;
			writes++;
			try { return await save(...args); }
			catch (err) {
				uncertain = true;
				if (owner) void load(owner);
				throw err;
			} finally { writes--; void flush(); }
		};
	}
	async function confirm(id: string) {
		// Keep the last picture usable, but don't base destructive cleanup on it.
		while (writes) await (drained ??= Promise.withResolvers<void>()).promise;
		if (uncertain) await Promise.allSettled([reading ?? read(id)]);
		return !uncertain;
	}
	function reset() {
		owner = undefined;
		wanted = () => {
			reading = wanted = undefined;
			clear?.();
			state.set('idle');
		};
		void flush();
	}
	return { load, apply, write, confirm, reset, subscribe: state.subscribe, status: fromStore(state) };
}
