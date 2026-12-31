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
	const flush = () => { if (!writes) return wanted?.(); };

	function apply(id: string, rows: T) {
		install(id, rows);
		reading = wanted = undefined;
		state.set('loaded');
	}

	function load(id: string) {
		if (reading) return;
		wanted = () => read(id);
		return flush();
	}
	async function read(id: string) {
		if (get(state) !== 'loaded') state.set('loading');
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
			finally { writes--; void flush(); }
		};
	}
	function reset() {
		wanted = () => {
			reading = wanted = undefined;
			clear?.();
			state.set('idle');
		};
		void flush();
	}
	return { load, apply, write, reset, subscribe: state.subscribe, status: fromStore(state) };
}
