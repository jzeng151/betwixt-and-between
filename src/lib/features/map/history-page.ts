import { storyFetch } from '$lib/story-fetch.js';
import { errorMessage } from '$lib/util/api-error-message.js';

// Keep the server's order with the buffer, not the active map: a cycle can
// prepare a different map while the writer is still drawing on this one.
export type HistoryRows<T> = T[] & { actOrder?: string };

export async function historyRows<T>(mapId: string, part: 'anchors' | 'events') {
	const rows: HistoryRows<T> = [];
	let cursor: string | null = null;
	do {
		const after = cursor ? `?after=${encodeURIComponent(cursor)}` : '';
		const res = await storyFetch(`/api/maps/${mapId}/${part}${after}`);
		if (!res.ok) throw new Error(`Failed to load ${part}: ${await errorMessage(res)}`);
		const page = await res.json();
		if (cursor && rows.actOrder !== page.actOrder) throw new Error('Acts changed during load');
		if (page.actOrder !== undefined) rows.actOrder = page.actOrder;
		rows.push(...page.rows);
		cursor = page.next_cursor;
	} while (cursor != null);
	return rows;
}
