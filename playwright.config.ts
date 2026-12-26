import { defineConfig, devices } from '@playwright/test';
import { ignoreForShard } from './scripts/e2e-shards.mjs';
import { PGLITE_URL } from './tests/e2e/pglite-config.js';

// webServer.env is injected into the preview subprocess at spawn time —
// before the subprocess calls server.init() / loadEnv(). If DATABASE_URL
// were set only in globalSetup (which runs AFTER the webServer plugin),
// the preview would have already initialised its db singleton with the
// Neon URL from .env and would silently wipe your real database on every
// test run.

export default defineConfig({
	forbidOnly: !!process.env.CI,
	globalSetup: './tests/e2e/global-setup.ts',
	webServer: {
		// Only the verified E2E build can be reused locally. CI and
		// BETWIXT_E2E_REBUILD=1 always rebuild; preview always starts fresh.
		command: 'node --import tsx scripts/e2e-build.ts && npm run preview',
		port: 4173,
		// Always boot fresh: the PGlite instance dies at process exit,
		// so reusing a stale preview from a previous run would point at
		// a dead socket.
		reuseExistingServer: false,
		timeout: 60_000,
		// These land in the subprocess's process.env before vite preview
		// calls loadEnv(), so they override the Neon URL in .env.
		env: {
			DATABASE_URL: PGLITE_URL,
			BETWIXT_E2E_PGLITE: '1',
			// buildAuth requires BETTER_AUTH_SECRET + BETTER_AUTH_URL
			// unconditionally (a previous test-mode skip-the-secret-guard was
			// removed because it shipped a publicly-visible fallback secret).
			// A fixed value here makes signed cookies stable across the preview
			// process and Playwright workers.
			BETTER_AUTH_SECRET: 'test-secret-deterministic-for-e2e-only',
			BETTER_AUTH_URL: 'http://localhost:4173'
		}
	},
	testDir: 'tests/e2e',
	testIgnore: ignoreForShard(process.env.E2E_SHARD),
	// A single transient flake (e.g. a slow on-mount store load on a loaded CI
	// runner) otherwise sinks the whole deploy gate — there are no per-test
	// retries by default. Retry twice in CI only; keep local runs at 0 so flakes
	// surface loudly during development.
	retries: process.env.CI ? 2 : 0,
	// Tests share a single PGlite instance, so they must run serially
	// to avoid one test's beforeEach cleanup racing with another test's
	// data creation.
	workers: 1,
	projects: [
		{
			name: 'firefox',
			use: { ...devices['Desktop Firefox'] }
		}
	]
});
