import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { fromStore, writable } from 'svelte/store';
import Login from '../../src/routes/auth/login/+page.svelte';

const { signIn, page } = vi.hoisted(() => ({
	signIn: vi.fn(),
	page: { url: new URL('https://app.example/auth/login') }
}));
vi.mock('$lib/auth-client', () => ({ authClient: { signIn: { magicLink: signIn } } }));
vi.mock('$app/state', () => ({ page }));
vi.mock('$lib/features/landing/theme.js', () => ({
	getPublicTheme: () => {
		const night = fromStore(writable(false));
		return { get night() { return night.current; }, set night(value) { night.current = value; } };
	}
}));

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

it('focuses the confirmation with its address once, then returns to the email field', async () => {
	page.url.search = '';
	signIn.mockResolvedValue({ error: null });
	const ui = render(Login, { data: { googleEnabled: false } });
	const field = ui.getByRole('textbox', { name: 'Email' });
	field.focus();
	await fireEvent.input(field, { target: { value: 'reader@example.test' } });
	await fireEvent.click(ui.getByRole('button', { name: 'Send magic link' }));
	const heading = await ui.findByRole('heading', { name: 'Check your email' });
	expect(heading).toHaveFocus();
	expect(heading).toHaveAccessibleDescription(/reader@example\.test/);
	expect(ui.getByRole('status')).toHaveAttribute('aria-live', 'off');
	await fireEvent.click(ui.getByRole('button', { name: 'Use a different email' }));
	expect(ui.getByRole('textbox', { name: 'Email' })).toHaveFocus();
});

it('keeps the confirmed address and blocks duplicate sends during a resend', async () => {
	vi.useFakeTimers();
	page.url.search = '';
	let finish!: () => void;
	signIn.mockResolvedValueOnce({ error: null }).mockReturnValueOnce(
		new Promise(resolve => { finish = () => resolve({ error: null }); })
	);
	const ui = render(Login, { data: { googleEnabled: false } });
	const field = ui.getByRole('textbox', { name: 'Email' });
	await fireEvent.input(field, { target: { value: 'reader@example.test' } });
	await fireEvent.click(ui.getByRole('button', { name: 'Send magic link' }));
	expect(ui.getByRole('status')).toHaveTextContent('reader@example.test');
	const resend = ui.getByRole('button', { name: /resend link/i });
	expect(resend).toBeDisabled();
	await vi.advanceTimersByTimeAsync(60_000);
	await fireEvent.click(resend);
	expect(resend).toBeDisabled();
	expect(ui.getByRole('button', { name: 'Use a different email' })).toBeDisabled();
	await fireEvent.click(resend);
	expect(signIn).toHaveBeenCalledTimes(2);
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(ui.getByRole('status')).toHaveTextContent(/another link/i);
});

it('applies a server limit to corrected addresses and clears the warning when it ends', async () => {
	vi.useFakeTimers();
	page.url.search = '';
	signIn.mockResolvedValueOnce({ error: { status: 429 } });
	const ui = render(Login, { data: { googleEnabled: false } });
	const field = ui.getByRole('textbox', { name: 'Email' });
	const send = ui.getByRole('button', { name: /send magic link/i });
	await fireEvent.input(field, { target: { value: 'reader@example.test' } });
	await fireEvent.click(send);
	await fireEvent.input(field, { target: { value: 'corrected@example.test' } });
	expect(ui.getByRole('alert')).toHaveTextContent(/wait/i);
	expect(send).toBeDisabled();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(ui.queryByRole('alert')).toBeNull();
	expect(send).toBeEnabled();
});
