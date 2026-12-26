import type { RequestHandler } from '@sveltejs/kit';

// Better Auth handles its own sessions. Image files and terrain art are public.
export const publicHandlers = [
	'GET auth/[...all]',
	'POST auth/[...all]',
	'GET maps/file/[filename]',
	'GET sprites/[...path]'
];
export const routes = import.meta.glob<Record<string, RequestHandler>>(
	'../../src/routes/api/**/+server.{ts,js}', { eager: true }
);
export const handlers = Object.entries(routes).flatMap(([file, route]) => {
	const path = file.split('/api/')[1].split('/+server.')[0];
	return Object.entries(route)
		.filter(([method]) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|fallback)$/.test(method))
		.map(([method, handle]) => ({ name: `${method} ${path}`, method, handle }));
});
