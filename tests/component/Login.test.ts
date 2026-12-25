import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import Login from '../../src/routes/auth/login/+page.svelte';

const { signIn, page } = vi.hoisted(() => ({
	signIn: vi.fn(),
	page: { url: new URL('https://app.example/auth/login') }
}));
vi.mock('$lib/auth-client', () => ({ authClient: { signIn: { magicLink: signIn } } }));
vi.mock('$app/state', () => ({ page }));
vi.mock('$lib/features/landing/theme.js', () => ({ getPublicTheme: () => ({ get night() { return false; } }) }));

afterEach(() => {
	cleanup();
	signIn.mockReset();
	vi.useRealTimers();
});

it('shows a new link prompt for an expired link', () => {
	page.url.search = '?error=TOKEN_EXPIRED';
	const ui = render(Login, { data: { googleEnabled: false } });
	expect(ui.getByRole('alert')).toHaveTextContent(/no longer works.*new link/i);
	expect(ui.getByRole('textbox', { name: 'Email' })).toBeEnabled();
});
