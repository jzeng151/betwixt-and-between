/**
 * Settings customization Phase 1 — T3 /api/preferences handlers.
 *
 * Thin route over the T2 helpers: GET returns the active blob + version
 * (lazy-creating Default), PATCH passes {set,unset,version} through. Asserts
 * the HTTP contract (200/400/409/401); the merge/concurrency depth is covered
 * in user-preferences-server.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { mkUnauthedEvent } from '../helpers/authed-request.js';

const route = await import('../../src/routes/api/preferences/+server.js');

let db: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;

function mkEvent(body?: unknown): any {
	return {
		url: new URL('http://localhost/api/preferences'),
		params: {},
		request: { json: async () => body, headers: new Headers() },
		locals: {
			db,
			user: { id: userId, name: 'Test User', email: 'test@test.com', emailVerified: true },
			session: { id: crypto.randomUUID(), userId, expiresAt: new Date(Date.now() + 86400000), token: 't' }
		}
	};
}

async function readJson(res: Response): Promise<any> {
	return JSON.parse(await res.text());
}

describe('/api/preferences', () => {
	beforeEach(async () => {
		db = await createTestDb();
		userId = (await seedTestUser(db)).id;
	});

	it('releases both leave checks after discarding an edit to a deleted profile', async () => {
		const { get } = await import('svelte/store');
		const { isHttpError } = await import('@sveltejs/kit');
		const sync = await import('../../src/lib/os/preferences-sync.js');
		const { preferences } = await import('../../src/lib/os/preferences-store.js');
		const { failedWrites, flushPendingWrites } = await import('../../src/lib/stores/pending-writes.js');
		const profiles = await import('../../src/routes/api/preferences/profiles/+server.js');
		const profile = await import('../../src/routes/api/preferences/profiles/[id]/+server.js');
		const original = await readJson(await route.GET(mkEvent()));
		await route.PATCH(mkEvent({ version: 1, set: { appearance: { accentColor: '#123456' } } }));
		sync.__setFetchForTesting(async (url, init) => {
			if (String(url).endsWith('/profiles')) return profiles.GET(mkEvent());
			if (init?.method !== 'PATCH') return route.GET(mkEvent());
			try {
				return await route.PATCH(mkEvent(JSON.parse(String(init.body))));
			} catch (error) {
				if (!isHttpError(error)) throw error;
				return Response.json(error.body, { status: error.status });
			}
		});
		sync.__setDebounceForTesting(100_000);
		await sync.hydratePreferences();
		sync.applyPreferencePatch({ set: { appearance: { accentColor: '#abcdef' } } });
		const other = await readJson(await profiles.POST(mkEvent({ name: 'Other' })));
		await expect(sync.flushPendingPreferences()).rejects.toThrow(/switched profiles/);
		await profile.DELETE({ ...mkEvent(), params: { id: original.profileId } });
		failedWrites.set([]); // Acknowledging is not permission to discard.
		await expect(sync.flushPendingPreferences()).rejects.toThrow(/deleted/i);
		expect(get(preferences).appearance.accentColor).toBe('#abcdef');
		await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
		await sync.discardProfileChange();
		expect(get(sync.profileConflict)).toBeNull();
		expect(get(sync.preferencesProfileId)).toBe(other.profileId);
		expect(get(preferences).appearance.accentColor).toBe('#123456');
		await sync.flushPendingPreferences();
		await flushPendingWrites();
		expect(await readJson(await route.GET(mkEvent()))).toMatchObject({
			profileId: other.profileId, version: other.version, data: { appearance: { accentColor: '#123456' } }
		});
	});

	it('GET lazily creates Default and returns {data:{}, version:1, initialized:false, userId, profileId}', async () => {
		const body = (await readJson(await route.GET(mkEvent()))) as Record<string, unknown>;
		// initialized:false → a fresh row the client never wrote; signals the
		// first-login reconcile path (codex). userId lets the client scope its
		// localStorage cache to the signed-in user (codex P1). profileId stamps
		// pending PATCHes against the active profile (Phase 3 F2).
		expect(body).toMatchObject({ data: {}, version: 1, initialized: false, userId });
		expect(body.profileId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it('GET returns initialized:true after the first PATCH', async () => {
		await route.GET(mkEvent()); // lazy-create v1 (initialized:false)
		await route.PATCH(mkEvent({ set: { appearance: { theme: 'light' } }, version: 1 }));
		const body = await readJson(await route.GET(mkEvent()));
		expect(body.initialized).toBe(true);
	});

	it('PATCH set merges, bumps version, and persists across GET', async () => {
		await route.GET(mkEvent()); // ensure v1
		const patched = await readJson(
			await route.PATCH(mkEvent({ set: { appearance: { theme: 'light' } }, version: 1 }))
		);
		expect(patched.version).toBe(2);
		expect(patched.data).toMatchObject({ appearance: { theme: 'light' } });

		const reread = await readJson(await route.GET(mkEvent()));
		expect(reread.version).toBe(2);
		expect(reread.data).toMatchObject({ appearance: { theme: 'light' } });
	});

	it('PATCH with a missing version → 400', async () => {
		await route.GET(mkEvent());
		await expect(
			route.PATCH(mkEvent({ set: { appearance: { theme: 'light' } } }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH with malformed JSON → 400 (not 500)', async () => {
		await route.GET(mkEvent());
		const ev = mkEvent();
		ev.request.json = async () => {
			throw new SyntaxError('Unexpected token');
		};
		await expect(route.PATCH(ev)).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH with a non-object body (null) → 400 (not 500)', async () => {
		await route.GET(mkEvent());
		await expect(route.PATCH(mkEvent(null))).rejects.toMatchObject({ status: 400 });
	});

	it('PATCH with a stale version → 409', async () => {
		await route.GET(mkEvent());
		await route.PATCH(mkEvent({ set: { appearance: { theme: 'light' } }, version: 1 })); // → v2
		await expect(
			route.PATCH(mkEvent({ set: { appearance: { accentColor: '#abcdef' } }, version: 1 }))
		).rejects.toMatchObject({ status: 409 });
	});

	it('PATCH with an invalid color → 400', async () => {
		await route.GET(mkEvent());
		await expect(
			route.PATCH(mkEvent({ set: { appearance: { accentColor: 'nope' } }, version: 1 }))
		).rejects.toMatchObject({ status: 400 });
	});

	it('GET unauthenticated → 401', async () => {
		await expect(route.GET(mkUnauthedEvent(db) as any)).rejects.toMatchObject({ status: 401 });
	});

	it('PATCH unauthenticated → 401', async () => {
		await expect(
			route.PATCH(mkUnauthedEvent(db, { body: { set: {}, version: 1 } }) as any)
		).rejects.toMatchObject({ status: 401 });
	});
});
