import { fromStore, get, writable } from 'svelte/store';

// A join asks for one fresh list. Overlapping joins share it. A write
// invalidates an older read and the last writer serves any waiting join.
export function mapPart<T>(fetchRows: (id: string) => Promise<T>, install: (id: string, rows: T) => void) {
	const state = writable<'idle' | 'loading' | 'loaded' | 'error'>('idle');
	let reading: Promise<T> | undefined;
	let wanted: string | undefined;
	let writes = 0;

	function apply(id: string, rows: T) {
		install(id, rows);
		reading = wanted = undefined;
		state.set('loaded');
	}

	async function load(id: string) {
		if (reading) return;
		wanted = id;
		if (get(state) !== 'loaded') state.set('loading');
		if (writes) return;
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
			finally {
				writes--;
				if (!writes && wanted) void load(wanted);
			}
		};
	}
	function reset() {
		reading = wanted = undefined;
		state.set('idle');
	}
	return { load, apply, write, reset, subscribe: state.subscribe, status: fromStore(state) };
}
