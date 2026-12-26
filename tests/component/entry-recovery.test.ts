import { Blob } from 'node:buffer';
import { get } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { createTestDb, seedTestUser } from '../helpers/test-db.js';
import { GET as list, POST } from '../../src/routes/api/entities/+server.js';
import { GET, PATCH } from '../../src/routes/api/entities/[id]/+server.js';
import EntityDetail from '$lib/components/EntityDetail.svelte';
import Account from '$lib/components/apps/AccountSettings.svelte';
import { entities } from '$lib/stores/entities.js';
import { failedWrites, flushPendingWrites } from '$lib/stores/pending-writes.js';
import { _resetPendingCommitRegistry } from '$lib/util/pending-commit.js';

vi.mock('$app/navigation', () => ({ invalidateAll: async () => {} }));
vi.mock('$lib/auth-client.js', () => ({ authClient: { signOut: vi.fn() } }));

let db: Awaited<ReturnType<typeof createTestDb>>;
let user: NonNullable<App.Locals['user']>;
let id: string;
function event(body?: unknown, key = id): any {
	return { locals: { db, user }, params: { id: key }, url: new URL('http://localhost/'), request: { json: async () => body } };
}
const saved = async () => (await GET(event())).json();
const requests = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(async () => {
	vi.stubGlobal('Blob', Blob);
	db = await createTestDb();
	user = { ...await seedTestUser(db), emailVerified: true };
	id = (await (await POST(event({ type: 'Location', name: 'Mill', data: { body: 'Stream' } }))).json()).id;
	requests.mockReset().mockImplementation(async (url, init) => {
		if (init?.method === 'PATCH') {
			try { return await PATCH(event(JSON.parse(String(init.body)), url.split('/').at(-1))); }
			catch (err: any) { if (err.status) return Response.json(err.body, { status: err.status }); throw err; }
		}
		if (url === '/api/entities') return list(event());
		return Response.json([]);
	});
	vi.stubGlobal('fetch', requests);
	await entities.load();
});

afterEach(() => {
	cleanup();
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	vi.unstubAllGlobals();
});

function open() {
	const ui = render(EntityDetail, { entityId: id, initialMode: 'edit' });
	return { ...ui, body: ui.container.querySelector<HTMLTextAreaElement>('[data-field="body"] textarea')!,
		title: ui.container.querySelector<HTMLInputElement>('.inline-edit-input')! };
}

async function type(input: HTMLElement, value: string) {
	await fireEvent.input(input, { target: { value } });
	await fireEvent.blur(input);
}

it('shows unexpected stored objects as empty text and can replace one after a conflict', async () => {
	const ui = open();
	await PATCH(event({ data: { body: { old: true } } }));
	await type(ui.body, 'Readable');
	const savedText = await ui.findByLabelText('Saved text');
	expect.soft(savedText).toHaveValue('');
	await fireEvent.click(ui.getByRole('button', { name: 'Save my draft' }));
	await expect.soft(flushPendingWrites()).resolves.toBeUndefined();
	expect((await saved()).data.body).toBe('Readable');
	expect(ui.queryByLabelText('Saved text')).toBeNull();
});

it('a stuck recovery read expires, releases future refreshes and cannot publish late', async () => {
	const ui = open();
	const delayed = Promise.withResolvers<Response>();
	const old = await list(event());
	requests.mockResolvedValueOnce(new Response(null, { status: 503 })).mockReturnValueOnce(delayed.promise);
	vi.useFakeTimers();
	try {
		await type(ui.body, 'Draft');
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.mock.calls.at(-1)?.[0]).toBe('/api/entities');
		const settled = vi.fn();
		const read = entities.load().then(settled, settled);
		await vi.advanceTimersByTimeAsync(30000);
		expect.soft(settled).toHaveBeenCalledOnce();
		expect.soft(get(failedWrites)).toHaveLength(1);
		delayed.resolve(old);
		await read;
	} finally {
		vi.useRealTimers();
		delayed.resolve(old);
		await flushPendingWrites().catch(() => {});
	}
	await entities.refreshAfterMutation();
	expect(ui.body).toHaveValue('Draft');
});

it.each([400, 503])('reports a %i immediately even if the recovery list stalls and arrives after a new save', async status => {
	const ui = open();
	const account = render(Account, { user });
	const delayed = Promise.withResolvers<Response>();
	const old = await list(event());
	requests.mockClear();
	if (status === 503) requests.mockResolvedValueOnce(new Response(null, { status }));
	else requests.mockImplementationOnce(requests.getMockImplementation()!);
	requests.mockReturnValueOnce(delayed.promise);
	try {
		await type(ui.body, status === 400 ? 'x'.repeat(20000) : 'Rejected');
		await waitFor(() => expect(requests.mock.calls[1]?.[0]).toBe('/api/entities'));
		expect((await requests.mock.settledResults[0].value as Response).status).toBe(status);
		const recovery = entities.load();
		await waitFor(() => expect(get(failedWrites).length).toBe(1));
		expect(account.container.querySelector('li')).toBeVisible();
		expect(ui.getByRole('button', { name: 'Retry' })).toBeVisible();
		await type(ui.body, 'Shorter');
		await flushPendingWrites();
		expect((await saved()).data.body).toBe('Shorter');
		delayed.resolve(old);
		await recovery;
	} finally {
		delayed.resolve(old);
		await flushPendingWrites().catch(() => {});
	}
	expect(ui.body).toHaveValue('Shorter');
	expect(entities.confirmed(id)?.data.body).toBe('Shorter');
});
