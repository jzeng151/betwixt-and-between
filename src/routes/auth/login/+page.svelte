<script lang="ts">
	import { tick } from 'svelte';
	import { Mail, MailCheck } from 'lucide-svelte';
	import '$lib/features/landing/springtide.css';
	import Mode from '$lib/features/landing/Mode.svelte';
	import { getPublicTheme } from '$lib/features/landing/theme.js';
	import day from '$lib/assets/springtide/dusk.webp';
	import nightfall from '$lib/assets/springtide/dark/end.webp';
	import logo from '$lib/assets/springtide/logo.svg';
	import reverse from '$lib/assets/springtide/logo-reverse.svg';
	import symbol from '$lib/assets/springtide/symbol.svg';
	import symbolReverse from '$lib/assets/springtide/symbol-reverse.svg';
	import { authClient } from '$lib/auth-client';
	import { page } from '$app/state';
	import { isLinkError } from './link-error.js';
	import type { PageData } from './$types.js';

	// Server-driven Google button visibility (Codex P2 fix). +page.server.ts
	// reads GOOGLE_CLIENT_ID/SECRET from runtime env (the same vars buildAuth
	// uses) and passes a googleEnabled flag down. Previous code checked
	// VITE_GOOGLE_CLIENT_ID, a separate build-time env that could disagree
	// with server config and hide the button while the backend was enabled.
	let { data }: { data: PageData } = $props();

	const theme = getPublicTheme();
	let field = $state<HTMLInputElement>();
	let confirmation = $state<HTMLHeadingElement>();
	let email = $state('');
	let loading = $state(false);
	let error = $derived(isLinkError(page.url.searchParams.get('error'))
		? 'This sign-in link no longer works. Enter your email to get a new link.'
		: '');
	let sent = $state(false);
	const showGoogle = $derived(data.googleEnabled);
	const signOutUnconfirmed = $derived(page.url.searchParams.get('signOut') === 'unconfirmed');

	let resent = $state(false);
	let until = $state(0);
	let now = $state(0);
	let limitedAddress = $state('');
	const remaining = $derived(Math.max(0, Math.ceil((until - now) / 1000)));
	const waiting = $derived(remaining > 0 && (!limitedAddress || limitedAddress === email.toLowerCase()));
	const warning = $derived(waiting && !limitedAddress
		? 'Too many requests. Wait for the countdown to end, then try again.'
		: error);

	// A successful send should not delay a typo correction. A server limit applies to all sends.
	function waitToSend(seconds: number, address = '') {
		limitedAddress = address.toLowerCase();
		now = Date.now();
		until = now + seconds * 1000;
	}

	$effect(() => {
		if (now >= until) return;
		const timer = setTimeout(() => now = Date.now(), 1000);
		return () => clearTimeout(timer);
	});

	async function handleMagicLink(e: Event) {
		e.preventDefault();
		if (loading || waiting) return;
		loading = true;
		error = '';

		try {
			let retryAfter = 0;
			const result = await authClient.signIn.magicLink({
				email,
				callbackURL: '/app',
				fetchOptions: {
					onError: ({ response }) => {
						const headers = response.headers;
						retryAfter = Number(headers.get('X-Retry-After') ?? headers.get('Retry-After'));
					}
				}
			});
			if (result.error?.status === 429) {
				waitToSend(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60);
			} else if (result.error) {
				error = 'We couldn’t send the link. Try again.';
			} else {
				resent = sent;
				sent = true;
				waitToSend(60, email);
				void tick().then(() => confirmation?.focus());
			}
		} catch {
			error = 'We couldn’t send the link. Try again.';
		} finally {
			loading = false;
		}
	}

	async function changeEmail() {
		sent = false;
		error = '';
		await tick();
		field?.focus();
		field?.select();
	}

	async function handleGoogle() {
		await authClient.signIn.social({
			provider: 'google',
			callbackURL: '/app',
		});
	}
</script>

<svelte:head>
	<title>{signOutUnconfirmed ? 'Sign-out not confirmed' : 'Sign in'} — Betwixt &amp; Between</title>
	<link rel="icon" type="image/svg+xml" href={theme.night ? symbolReverse : symbol} />
</svelte:head>

<main class="springtide login" class:night={theme.night}>
	<img class="scene" src={theme.night ? nightfall : day} alt="" width="1344" height="768" />
	<div class="page">
		<header>
			<a href="/" class="brand"><img src={theme.night ? reverse : logo} alt="Betwixt &amp; Between" width="710" height="100" /></a>
			<Mode bind:night={theme.night} compact />
		</header>
		<div class="entry">
			{#if signOutUnconfirmed}
				<p class="error" role="alert">Your workspaces were closed, but sign-out could not be confirmed. You may still be signed in. <a href="/app">Return to the workspace</a> to try again.</p>
			{/if}
			{#if sent}
				<!-- Focus announces the heading and its description; avoid a second live announcement. -->
				<div role="status" aria-live="off">
					<MailCheck size={36} strokeWidth={1.5} aria-hidden="true" />
					<h1 bind:this={confirmation} tabindex="-1" aria-describedby="sent-address">Check your email</h1>
					{#if resent}
						<p id="sent-address">We sent another link to <strong>{email}</strong>. Open it to sign in.</p>
					{:else}
						<p id="sent-address">Open the link we sent to <strong>{email}</strong> to sign in to your workspace.</p>
					{/if}
				</div>
				{#if warning}<p class="error" role="alert">{warning}</p>{/if}
				<button class="primary" onclick={handleMagicLink} disabled={loading || waiting}>
					{loading ? 'Sending…' : waiting ? `Resend link in ${remaining}s` : 'Resend link'}
				</button>
				<button class="text-link" onclick={changeEmail} disabled={loading}>Use a different email</button>
			{:else}
				<h1>Welcome to Betwixt</h1>
				<p>We’ll email you a link to sign in to your writing workspace. No password needed.</p>
				<form onsubmit={handleMagicLink}>
					<label for="email">Email</label>
					<input id="email" type="email" autocomplete="email" bind:this={field} bind:value={email}
						oninput={() => error = ''} placeholder="you@example.com" required disabled={loading} />
					{#if warning}<p class="error" role="alert">{warning}</p>{/if}
					<button class="primary" type="submit" disabled={loading || waiting || !email}>
						<Mail size={18} aria-hidden="true" />
						{loading ? 'Sending…' : waiting ? `Send magic link in ${remaining}s` : 'Send magic link'}
					</button>
				</form>
				{#if showGoogle}
					<div class="divider">or</div>
					<button class="google" onclick={handleGoogle} disabled={loading}>Sign in with Google</button>
				{/if}
			{/if}
		</div>
	</div>
</main>

<style>
	.login {
		position: relative;
		display: grid;
		grid-template-columns: 1fr max(46%, 30rem);
		min-height: 100dvh;
		font-size: 1rem;
	}
	.scene {
		position: absolute;
		grid-column: 1 / 2;
		width: 110%;
		height: 100%;
		object-fit: cover;
		object-position: left 80%;
		mask-image: linear-gradient(to right, black 50%, transparent 95%);
	}
	.page {
		grid-column: 2;
		position: relative;
		display: flex;
		flex-direction: column;
		width: min(100%, 33rem);
		padding: clamp(20px, 5vh, 64px) 2.5rem;
		justify-self: center;
		overflow-wrap: anywhere;
	}
	header, .divider { display: flex; align-items: center; gap: 1rem; }
	header { justify-content: space-between; }
	.brand { width: min(68%, 16rem); }
	.brand img { width: 100%; height: auto; }
	.entry { margin-block: auto; padding: 3rem 0 5.5rem; }
	h1 {
		font: 440 clamp(2.5rem, 4.6vw, 4.25rem)/1.04 var(--serif);
		letter-spacing: -.04em;
		text-wrap: balance;
		margin-bottom: 1rem;
	}
	p { color: var(--text); line-height: 1.6; text-wrap: pretty; }
	form { margin-top: 1.75rem; }
	label { font-weight: 650; }
	input, .google, .primary { width: 100%; min-height: 3.25rem; }
	input, .google { color: inherit; font: inherit; border: 1px solid var(--muted); }
	input { margin: .45rem 0 1rem; padding: .8rem 1rem; background: var(--canvas); border-radius: .7rem; }
	input::placeholder { color: var(--muted); }
	.login .primary:disabled { background: var(--panel); color: var(--muted); cursor: not-allowed; }
	.google { border-radius: 3rem; font-weight: 600; }
	.google:hover { background: var(--canvas); }
	.divider { color: var(--muted); font-size: .9rem; margin-block: .9rem; }
	.divider::before, .divider::after { content: ''; flex: 1; border-top: 1px solid var(--rule); }
	.error { color: var(--poppy); margin-bottom: 1.25rem; }
	.error a { display: inline; text-decoration: underline; text-underline-offset: 3px; }
	.text-link { margin-top: 1.25rem; }
	[role='status'] { margin-bottom: 1.25rem; }
	[role='status'] :global(svg) { color: var(--accent); margin-bottom: 1rem; }
	@media (max-width: 52.5rem) {
		.login { display: flex; flex-direction: column; }
		.page { margin-inline: auto; padding: 1.4rem clamp(20px, 6vw, 40px) 0; }
		.entry { padding: clamp(2rem, 7vh, 5rem) 0 1.5rem; }
		.scene {
			position: static;
			order: 1;
			flex: 1 0 auto;
			width: 100%;
			height: 52vw;
			mask-image: linear-gradient(to bottom, transparent, black 38%);
		}
	}
</style>
