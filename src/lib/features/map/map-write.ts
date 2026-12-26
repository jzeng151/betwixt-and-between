import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';

export async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, ms = 30_000) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => { controller.abort(); reject(new Error('Map request timed out.')); }, ms);
	});
	try { return await Promise.race([run(controller.signal), timeout]); }
	finally { clearTimeout(timer!); }
}

// A conflict is a definite refusal. The caller reports it and rolls back the
// edit. Still wait for the response before leaving, and keep uncertain failures.
export function mapWrite(url: string, init: RequestInit, retryKey: string): Promise<Response> {
	const request = storyFetch(url, init, { required: false });
	void trackWrite(request.then((response) => {
		if (!response.ok && response.status !== 409) {
			throw new Error(`Could not save the map change (${response.status}). Retry it or review it in Account.`);
		}
	}), retryKey).catch(() => {});
	return request;
}
