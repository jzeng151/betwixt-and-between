import { storyFetch } from '$lib/story-fetch.js';
import { trackWrite } from '$lib/stores/pending-writes.js';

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
