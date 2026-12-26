import { expect, it } from 'vitest';
import { load } from '../../src/routes/app/+layout.server.js';

it.each([
	['INVALID_TOKEN', '/auth/login?error=INVALID_TOKEN'],
	['TOKEN_EXPIRED', '/auth/login?error=TOKEN_EXPIRED'],
	['untrusted-text', '/auth/login']
])('only forwards known sign-in errors: %s', async (code, location) => {
	const event = {
		locals: { user: null },
		url: new URL(`https://app.example/app?error=${code}&other=ignored`)
	} as Parameters<typeof load>[0];
	await expect(load(event)).rejects.toMatchObject({ status: 302, location });
});
