import { describe, expect, it, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';
import type { TestDb } from '../helpers/test-db.js';
import { mkUnauthedEvent } from '../helpers/authed-request.js';

// Better Auth handles its own sessions. Image files and terrain art are public.
const publicHandlers = [
	'GET auth/[...all]',
	'POST auth/[...all]',
	'GET maps/file/[filename]',
	'GET sprites/[...path]'
];
const routes = import.meta.glob<Record<string, RequestHandler>>(
	'../../src/routes/api/**/+server.{ts,js}', { eager: true }
);
const handlers = Object.entries(routes).flatMap(([file, route]) => {
	const path = file.split('/api/')[1].split('/+server.')[0];
	return Object.entries(route)
		.filter(([method]) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|fallback)$/.test(method))
		.map(([method, handle]) => ({ name: `${method} ${path}`, method, handle }));
});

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
