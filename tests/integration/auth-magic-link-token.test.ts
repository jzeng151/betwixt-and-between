/**
 * Magic-link tokens and Google sign-in states are both rows in `verification`.
 * Better-Auth gives the state to whoever starts a Google sign-in, and stores
 * any `additionalData` they send with it. If magic-link tokens are stored as
 * plain text, that state also works as a magic link for whatever email they sent.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAuth } from '../../src/lib/server/auth.js';
import { createTestDb, seedTestUser, type TestDb } from '../helpers/test-db.js';

const BASE = 'https://example.workers.dev';
const headers = { 'content-type': 'application/json', origin: BASE };

const authFor = (db: TestDb) =>
	buildAuth(db as unknown as Parameters<typeof buildAuth>[0], {
		BETTER_AUTH_SECRET: 'a'.repeat(32),
		BETTER_AUTH_URL: BASE,
		GOOGLE_CLIENT_ID: 'client-id',
		GOOGLE_CLIENT_SECRET: 'client-secret',
		RESEND_API_KEY: 'resend-key',
		RESEND_FROM_EMAIL: 'from@example.test'
	});

const post = (path: string, body: unknown) =>
	new Request(`${BASE}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

const verify = (token: string) =>
	new Request(`${BASE}/api/auth/magic-link/verify?token=${encodeURIComponent(token)}`, { headers });

describe('magic-link tokens', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('rejects a Google sign-in state carrying another user\'s email', async () => {
		const db = await createTestDb();
		const victim = await seedTestUser(db);
		const auth = authFor(db);

		const start = await auth.handler(
			post('/sign-in/social', {
				provider: 'google',
				callbackURL: '/app',
				additionalData: { email: victim.email }
			})
		);
		const state = new URL((await start.json()).url).searchParams.get('state');
		expect(state).toBeTruthy();

		const res = await auth.handler(verify(state!));
		expect(res.headers.get('set-cookie') ?? '').not.toContain('session_token');
		expect(res.headers.get('location')).toContain('INVALID_TOKEN');
		expect(await db.query.session.findMany()).toEqual([]);
	});

	it('signs in once with the token from the emailed link', async () => {
		const db = await createTestDb();
		const user = await seedTestUser(db);
		const auth = authFor(db);
		const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));
		vi.stubGlobal('fetch', send);

		const sent = await auth.handler(post('/sign-in/magic-link', { email: user.email }));
		expect(sent.status).toBe(200);
		const { html } = JSON.parse(send.mock.calls[0][1].body as string);
		const token = new URL(html.match(/href="([^"]+)"/)[1]).searchParams.get('token')!;

		const res = await auth.handler(verify(token));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toContain('session_token');
		expect((await db.query.session.findMany()).map((s) => s.userId)).toEqual([user.id]);

		const again = await auth.handler(verify(token));
		expect(again.headers.get('location')).toContain('INVALID_TOKEN');
	});
});
