import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { entities, entityLoadStatus } from '../../src/lib/stores/entities.js';
import { relationships } from '../../src/lib/stores/relationships.js';
import { mapPlacements } from '../../src/lib/stores/map-placements.js';
import { intervals } from '../../src/lib/features/timeline/intervals-store.js';
import { failedWrites, flushPendingWrites } from '../../src/lib/stores/pending-writes.js';

const stores = [
	{
		same: { name: 'Remote' }, other: { data: { biography: 'Second' } }, local: { name: '7' },
		path: '/api/entities', load: entities.load, rows: () => get(entities), remove: entities.deleteEntity,
		edit: (id: string, value: number) => entities.updateEntity(id, { name: String(value) })
	},
	{
		same: { x: 0.9 }, other: { data: { style: { opacity: 0.8 } } }, local: { x: 0.07 },
		path: '/api/map-placements', load: mapPlacements.load, rows: () => get(mapPlacements), remove: mapPlacements.delete,
		edit: (id: string, value: number) => mapPlacements.update(id, { x: value / 100 })
	},
	{
		same: { label: 'Remote' }, other: { revealedAtPosition: 2 }, local: { label: '7' },
		path: '/api/relationships', load: relationships.load, rows: () => get(relationships), remove: relationships.deleteRelationship,
		edit: (id: string, value: number) => relationships.updateRelationship(id, { label: String(value) })
	},
	{
		same: { endPosition: 9 }, other: { startPosition: 2 }, local: { endPosition: 7 },
		path: '/api/intervals', load: intervals.load, rows: () => get(intervals), remove: intervals.deleteInterval,
		edit: (id: string, value: number) => intervals.updateInterval(id, { endPosition: value })
	}
];

afterEach(() => {
	vi.unstubAllGlobals();
	failedWrites.set([]);
});

it.each([
	{ area: 'Wiki', first: { role: 'Lead' }, next: { biography: 'Bio' } },
	{ area: 'timeline', first: { timelineWeight: 2 }, next: { color: '#aabbcc' } },
	{ area: 'style', first: { color: '#aabbcc' }, next: { opacity: 0.8 } },
	{ area: 'map', first: { color: '#aabbcc' }, next: { opacity: 0.8 } }
].flatMap((test) => [true, false].map((keyed) => ({ ...test, keyed }))))(
	'does not retry a refused $area field or forget it on a different save (field keys: $keyed)',
	async ({ area, first, next, keyed }) => {
		const style = area === 'map' || area === 'style';
		const wrap = (data: Record<string, unknown>) => style ? { style: data } : data;
		const store = area === 'map' ? mapPlacements : entities;
		const update = area === 'map' ? mapPlacements.update : entities.updateEntity;
		const prefix = `${area === 'map' ? 'placement' : 'entity'}:one:data:${style ? 'style.' : ''}`;
		const key = (field: object) => keyed ? prefix + Object.keys(field)[0] : undefined;
		for (const status of [503, 400, 0]) {
			const row = { id: 'one', data: {} };
			const bodies: unknown[] = [];
			vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
				if (!init?.method) return Response.json([row]);
				const { data } = JSON.parse(String(init.body));
				bodies.push(data);
				if (bodies.length > 1) return Response.json({ ...row, data });
				if (!status) throw new TypeError('offline');
				return new Response('refused', { status });
			});
			await store.load();
			const refused = update(row.id, { data: wrap(first) }, key(first));
			const other = update(row.id, { data: wrap({ ...first, ...next }) }, key(next));
			await expect(refused).rejects.toThrow();
			await other;
			expect(bodies).toEqual([wrap(first), wrap(next)]);
			await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
			expect(get(failedWrites)).toHaveLength(1);
			await update(row.id, { data: wrap({ ...next, ...first }) }, key(first));
			await expect(flushPendingWrites()).resolves.toBeUndefined();
		}
	}
);

it('keeps a shared form warning until all refused keys are retried or discarded', async () => {
	const row = { id: 'person', data: { affiliation: 'Guild' } };
	const key = 'entity:person:character-form';
	let refuse = true;
	vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
		if (!init?.method) return Response.json([row]);
		if (refuse) return new Response(null, { status: 503 });
		return Response.json({ ...row, ...JSON.parse(String(init.body)) });
	});
	await entities.load();
	const data = { affiliation: 'Rebels', motivation: 'Find brother' };
	const submit = (...keys: string[]) => entities.updateEntity(row.id, { data }, key, keys);
	await expect(submit('affiliation', 'motivation')).rejects.toThrow();
	refuse = false;
	await submit('motivation');
	expect(get(entities)[0].data).toEqual({ affiliation: 'Guild', motivation: 'Find brother' });
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	await submit('affiliation');
	await expect(flushPendingWrites()).resolves.toBeUndefined();
	refuse = true;
	await expect(submit('motivation')).rejects.toThrow();
	await expect(flushPendingWrites()).rejects.toThrow(/failed to save/);
	failedWrites.update((errors) => errors.filter((error) => error.retryKey !== key));
	await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it.each([true, false])('drops dependent rows after character deletion even with a pending POST (visible: %s)', async (visible) => {
	const character = { id: 'person', name: 'Mara', type: 'Character', data: {} };
	const bar = { entityId: character.id, startActId: 'act', endActId: 'act' };
	const pin = { placeableId: character.id, mapId: 'map', x: 0.5, y: 0.5 };
	const link = { fromId: character.id, toId: 'other' };
	const release = Promise.withResolvers<void>();
	vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
		if (init?.method === 'POST') {
			await release.promise;
			return Response.json({ id: path, ...JSON.parse(String(init.body)) });
		}
		if (init?.method === 'DELETE') return new Response(null, { status: 204 });
		if (visible && path === '/api/map-placements') return Response.json([{ id: 'prior', ...pin }]);
		return Response.json(path === '/api/entities' ? [character] : []);
	});
	await Promise.all(stores.map((store) => store.load()));
	const posting = Promise.all([
		intervals.createInterval(bar),
		mapPlacements.create(pin),
		relationships.createRelationship(link.fromId, link.toId, 'other')
	]);
	await entities.deleteEntity(character.id);
	release.resolve();
	await posting;
	expect(stores.map((store) => store.rows())).toEqual([[], [], [], []]);
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

it.each(stores)('$path keeps an answered edit over a pre-commit read in either reply order', async (store) => {
	for (const readFirst of [true, false]) {
		const old = { id: 'a', data: {}, updatedAt: 1 };
		const saved = { ...old, ...store.local };
		const patch = Promise.withResolvers<Response>();
		const read = Promise.withResolvers<Response>();
		const check = Promise.withResolvers<Response>();
		const send = vi.fn().mockResolvedValueOnce(Response.json([old])).mockReturnValueOnce(patch.promise)
			.mockReturnValueOnce(read.promise).mockReturnValueOnce(check.promise);
		vi.stubGlobal('fetch', send);
		await store.load();
		const saving = store.edit(old.id, 7);
		await tick();
		const loading = store.load();
		const snapshot = Response.json([old]);
		if (readFirst) {
			read.resolve(snapshot);
			await loading;
		}
		patch.resolve(Response.json(saved));
		await saving;
		if (!readFirst) read.resolve(snapshot);
		await loading;
		await tick();
		const visible = store.rows();
		check.resolve(Response.json([saved]));
		await tick();
		expect.soft(visible, `read first: ${readFirst}`).toEqual([saved]);
		expect.soft(send).toHaveBeenCalledTimes(4);
	}
});

it('keeps a biography changed after a rename in the next age save once the overlap is settled', async () => {
	const old = { id: 'a', name: 'Old', data: { biography: 'First' }, updatedAt: 1 };
	const saved = { ...old, name: 'New', updatedAt: 2 };
	const fresh = { ...saved, data: { biography: 'Second' }, updatedAt: 3 };
	const read = Promise.withResolvers<Response>();
	const check = Promise.withResolvers<Response>();
	const send = vi.fn().mockResolvedValueOnce(Response.json([old])).mockReturnValueOnce(read.promise)
		.mockResolvedValueOnce(Response.json(saved)).mockImplementation(async (_path, init) => init?.body
			? Response.json({ ...fresh, ...JSON.parse(init.body) }) : check.promise);
	vi.stubGlobal('fetch', send);
	await entities.load();
	const loading = entities.load();
	await entities.updateEntity('a', { name: 'New' });
	read.resolve(Response.json([fresh]));
	await loading;
	check.resolve(Response.json([fresh]));
	await tick();
	const [visible] = get(entities);
	await entities.updateEntity('a', { data: { ...visible.data, age: 12 } });
	expect(JSON.parse(send.mock.calls.at(-1)![1].body)).toEqual({ data: { biography: 'Second', age: 12 } });
	expect(visible).toEqual(fresh);
	expect(send).toHaveBeenCalledTimes(5);
});

it.each(stores)('$path needs no extra read for an ordinary edit', async (store) => {
	const old = { id: 'a', data: {}, updatedAt: 0 };
	const send = vi.fn().mockResolvedValueOnce(Response.json([old])).mockResolvedValueOnce(Response.json({ ...old, ...store.local }));
	vi.stubGlobal('fetch', send);
	await store.load();
	await store.edit('a', 7);
	await tick();
	expect(send).toHaveBeenCalledTimes(2);
});

it.each(stores)('$path checks many overlaps once and retries only the failed read', async (store) => {
	const old = { id: 'a', data: {}, updatedAt: 1 };
	const saved = { ...old, ...store.local };
	const fresh = { ...saved, ...store.other };
	const patch = Promise.withResolvers<Response>();
	let reads = 0;
	let writes = 0;
	const send = async (url: string, init?: RequestInit) => {
		if (init?.body) { writes++; return patch.promise; }
		if (url !== store.path) return Response.json([]);
		reads++;
		if (reads === 5) return new Response(null, { status: 503 });
		return Response.json([reads > 5 ? fresh : old]);
	};
	vi.stubGlobal('fetch', send);
	await entities.load();
	if (store.path !== '/api/entities') await store.load();
	const saving = store.edit('a', 7);
	await tick();
	for (let i = 0; i < 3; i++) await store.load();
	expect(reads).toBe(4);
	patch.resolve(Response.json(saved));
	await saving;
	await tick();
	expect(reads).toBe(5);
	expect(store.rows()).toEqual([saved]);
	expect(get(entityLoadStatus)).toBe('error');
	expect(get(failedWrites)).toEqual([]);
	await entities.load(); // Workspace Retry
	expect(store.rows()).toEqual([fresh]);
	expect(get(entityLoadStatus)).toBe('ready');
	expect({ reads, writes }).toEqual({ reads: 6, writes: 1 });
});

it('keeps a saved split when the read for its two halves fails', async () => {
	const original = { id: 'a', startPosition: 1, endPosition: 3 };
	const halves = [{ ...original, endPosition: 2 }, { ...original, id: 'b', startPosition: 2 }];
	const send = vi.fn().mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([original]))
		.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json(halves));
	vi.stubGlobal('fetch', send);
	await entities.load();
	await intervals.load();
	await expect(intervals.splitIntervalAt('a', 2)).resolves.toBeUndefined();
	expect(get(entityLoadStatus)).toBe('error');
	await entities.load();
	expect(get(intervals)).toEqual(halves);
	expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

function random(seed: number) {
	let state = Math.imul(seed, 0x9e3779b9);
	return (length: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor(state / 2 ** 32 * length);
	};
}

// Dispatch, server commit (or snapshot) and response delivery are three
// different events. The other tab can commit even after both local commits.
// Bound the work per test even on a busy worker.
const schedules = stores.flatMap((store) => Array.from({ length: 8 }, (_, batch) => ({ ...store, first: batch * 512 + 1 })));
it.each(schedules)('$path reconciles another tab’s writes from seed $first', async (store) => {
	for (let seed = store.first; seed < store.first + 512; seed++) {
		const pick = random(seed);
		const initialData = store.path === '/api/entities' ? { biography: 'First' }
			: store.path === '/api/map-placements' ? { style: { opacity: 0.4 } } : {};
		const server = { id: `row-${seed}`, updatedAt: 0, data: initialData };
		vi.stubGlobal('fetch', async () => Response.json([server]));
		await store.load();
		const events: Array<() => void> = [];
		const requests: Promise<unknown>[] = [];
		const bodies: unknown[] = [];
		let reads = 0;
		let confirmed = false;
		let checked = false;
		let snapshotReady: (() => void) | undefined;
		let answer: (() => void) | undefined;
		function save(fields: object) {
			Object.assign(server, fields);
			if (seed % 2 === 0) server.updatedAt++;
		}
		vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
			if (!init?.body) reads++;
			const validation = reads > 1;
			events.push(() => {
				if (init?.body) {
					const body = JSON.parse(String(init.body));
					bodies.push(body);
					save(body);
					const receipt = Response.json(server);
					if (bodies.length === 1) answer = () => { confirmed = true; resolve(receipt); };
					else events.push(() => resolve(receipt));
				} else {
					const snapshot = Response.json([server]);
					if (validation) events.push(() => { checked = true; resolve(snapshot); });
					else snapshotReady = () => resolve(snapshot);
				}
			});
		}));
		// Arrange a real overlap. Both remote changes must be observable by
		// the post-write read, not an invisible edit after the last response.
		let remote = 2;
		events.push(() => { save(store.same); remote--; }, () => { save(store.other); remote--; },
			() => requests.push(store.load()), () => requests.push(store.edit(server.id, 7)));
		while (events.length || answer || snapshotReady) {
			// Hold the first read until both requests are in flight.
			if (snapshotReady && requests.length === 2) {
				events.push(snapshotReady);
				snapshotReady = undefined;
			}
			if (answer && !remote && reads) {
				events.push(answer);
				answer = undefined;
			}
			const [step] = events.splice(pick(events.length), 1);
			step();
			await tick();
			if (confirmed && !checked) expect(store.rows()[0], `seed ${seed}`).toMatchObject(store.local);
		}
		await Promise.all(requests);
		expect(reads, `seed ${seed}`).toBe(2);
		expect(bodies, `seed ${seed}`).toEqual([store.local]);
		expect(store.rows(), `seed ${seed}`).toEqual([server]);
		// These editors send the whole data object. Check the next request
		// against the server *before* it can overwrite the other tab's data.
		if (store.path === '/api/entities' || store.path === '/api/map-placements') {
			const change = store.path === '/api/entities' ? { age: 12 } : { style: { opacity: 0.8, scale: 2 } };
			const expected = { ...server.data, ...change };
			const placementData = get(mapPlacements)[0]?.data;
			const next = store.path === '/api/entities'
				? entities.updateEntity(server.id, { data: { ...get(entities)[0].data, age: 12 } })
				: mapPlacements.update(server.id, { data: {
					...placementData, style: { ...placementData.style as object, scale: 2 }
				} });
			await tick();
			while (events.length) { events.shift()!(); await tick(); }
			await next;
			expect(bodies[1], `seed ${seed}`).toEqual({ data: expected });
			expect(store.rows(), `seed ${seed}`).toEqual([server]);
		}
	}
});

it.each(schedules)('$path converges after shuffled edits, refusals, deletes, reads and replies from seed $first', async (store) => {
	for (let seed = store.first; seed < store.first + 512; seed++) {
		const pick = random(seed);
		// Preserve the same actions while forcing every other run to share
		// one timestamp. Replies below can arrive in any order after commit.
		let revision = seed * 100;
		let server = ['a', 'b', 'c'].map((id) => ({ id, data: {}, updatedAt: revision }));
		vi.stubGlobal('fetch', async () => Response.json(server));
		await store.load();
		const events: Array<() => void> = [];
		const requests: Promise<unknown>[] = [];
		let edits = 0;
		let failures = 1; // one refused delete
		const refuse = 1 + pick(3);
		let deleted = false;
		const refused = new Set<number>();
		let confirmed = 0;
		const key = Object.keys(store.local)[0];
		// A monotonically increasing value identifies the local submission.
		const valueOf = (row: object) => Number(Reflect.get(row, key) ?? 0);
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
			if (!url.startsWith(store.path)) return Promise.resolve(Response.json([]));
			const id = url.split('/').pop();
			return new Promise<Response>((resolve) => events.push(() => {
				if (init?.method === 'DELETE') {
					if (id === 'c') events.push(() => resolve(new Response(null, { status: 400 })));
					else {
						server = server.filter((row) => row.id !== id);
						events.push(() => { deleted = true; resolve(new Response(null, { status: 204 })); });
					}
				} else if (init?.method === 'PATCH') {
					const row = server.find((item) => item.id === id);
					const body = JSON.parse(String(init.body));
					if (++edits === refuse || !row) {
						failures++;
						events.push(() => { refused.add(valueOf(body)); resolve(new Response(null, { status: 400 })); });
					} else {
						Object.assign(row, body, { updatedAt: seed % 2 ? revision : ++revision });
						const receipt = Response.json(row);
						events.push(() => {
							if (id === 'a') confirmed = valueOf(body);
							resolve(receipt);
						});
					}
				} else {
					const snapshot = Response.json(server);
					events.push(() => resolve(snapshot));
				}
			}));
		});
		let value = 3;
		for (const action of ['edit', 'edit', 'edit', 'edit', 'refresh', 'refresh', 'delete', 'refuseDelete']) {
			events.push(() => {
				const request = action === 'refresh' ? store.load() : action === 'delete' ? store.remove('b')
					: action === 'refuseDelete' ? store.remove('c') : store.edit(value === 4 ? 'b' : 'a', value++);
				requests.push(request.catch((error) => error));
			});
		}
		while (events.length) {
			events.splice(pick(events.length), 1)[0]();
			await tick();
			for (const row of store.rows()) {
				if (deleted && row.id === 'b') throw new Error(`seed ${seed}: deleted row returned`);
				if (row.id === 'a' && valueOf(row) < confirmed) throw new Error(`seed ${seed}: confirmed edit rewound`);
				if (refused.has(valueOf(row))) {
					throw new Error(`seed ${seed}: refused edit returned`);
				}
			}
		}
		const outcomes = await Promise.all(requests);
		expect(outcomes.filter((outcome) => outcome instanceof Error), `seed ${seed}`).toHaveLength(failures);
		expect(store.rows(), `seed ${seed}`).toEqual(server);
	}
});
