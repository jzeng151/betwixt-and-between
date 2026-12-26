import { afterEach, expect, it, vi } from 'vitest';
import { buildAuth } from '../../src/lib/server/auth.js';
import { createTestDb } from '../helpers/test-db.js';

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it('buildAuth refuses a magic link outside development without email delivery', async () => {
	const db = await createTestDb();
	vi.stubEnv('DEV', false);
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected delivery'));
	const base = 'https://app.example';
	const auth = buildAuth(db as unknown as Parameters<typeof buildAuth>[0], {
		BETTER_AUTH_SECRET: crypto.randomUUID(),
		BETTER_AUTH_URL: base
	});
	await expect(auth.api.signInMagicLink({
		headers: new Headers({ origin: base }),
		body: { email: 'writer@example.test', callbackURL: '/app' }
	})).rejects.toThrow(/refusing to deliver a magic link outside dev/);
	expect(log.mock.calls.length).toBe(0);
	expect(send).not.toHaveBeenCalled();
});
