<script lang="ts">
	import { page } from '$app/state';

	const message = $derived(page.status === 404 ? 'Page not found' : page.error?.message ?? 'Request failed');
</script>

<svelte:head>
	<title>{page.status}: {message} — Betwixt &amp; Between</title>
</svelte:head>

<main>
	<h1>{page.status}: {message}</h1>
	<a href="/">Return to the home page</a>
</main>
