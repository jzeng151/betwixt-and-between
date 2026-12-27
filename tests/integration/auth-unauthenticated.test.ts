import { describe, expect, it, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';
import type { TestDb } from '../helpers/test-db.js';
import { mkUnauthedEvent } from '../helpers/authed-request.js';
import { handlers, publicHandlers } from './api-handlers.js';

describe('signed-out API requests', () => {
	it('keeps the public exceptions tied to real handlers', () => {
		expect(handlers.map(h => h.name)).toEqual(expect.arrayContaining(publicHandlers));
	});

	it.each(handlers.filter(h => !publicHandlers.includes(h.name)))(
		'$name returns 401 before querying the database', async ({ method, handle }) => {
			const access = vi.fn(() => { throw new Error('Unexpected database access'); });
			const event = mkUnauthedEvent(new Proxy({} as TestDb, { get: access }));
			const request = new Request(event.url, { method: method === 'fallback' ? 'POST' : method });
			await expect(async () => handle({ ...event, request } as unknown as Parameters<RequestHandler>[0]))
				.rejects.toMatchObject({ status: 401 });
			expect(access).not.toHaveBeenCalled();
		}
	);
});
