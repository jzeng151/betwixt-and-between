import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { entities } from '../../src/lib/stores/entities.js';
import { relationships } from '../../src/lib/stores/relationships.js';
import { mapPlacements } from '../../src/lib/stores/map-placements.js';
import { intervals } from '../../src/lib/features/timeline/intervals-store.js';
import { failedWrites } from '../../src/lib/stores/pending-writes.js';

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

function random(seed: number) {
	let state = Math.imul(seed, 0x9e3779b9);
	return (length: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor(state / 2 ** 32 * length);
	};
}

// A second tab can edit the same field or an unrelated one. Both writes
// must be observable through a GET or PATCH; there is no push subscription.
it.each(stores)(
	'$path keeps another tab’s changes through overlapping reads and writes', async (store) => {
		for (let seed = 1; seed <= 256; seed++) {
			const pick = random(seed);
			const initialData = store.path === '/api/entities' ? { biography: 'First' }
				: store.path === '/api/map-placements' ? { style: { opacity: 0.4 } } : {};
			const server = { id: `row-${seed}`, updatedAt: seed * 10, data: initialData };
			const replies: Array<() => void> = [];
			const requests: Promise<unknown>[] = [];
			const bodies: unknown[] = [];
			function save(fields: object) {
				Object.assign(server, fields);
				if (seed % 2 === 0) server.updatedAt++;
			}
			vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
				if (init?.body) {
					const body = JSON.parse(String(init.body));
					bodies.push(body);
					save(body);
				}
				const response = Response.json(init?.body ? server : [server]);
				return new Promise<Response>((resolve) => replies.push(() => resolve(response)));
			});
			const initial = store.load();
			replies.shift()!();
			await initial;
			const actions = ['same', 'other', 'read', 'local'];
			while (actions.length || replies.length) {
				const index = pick(actions.length + replies.length);
				if (index >= actions.length) replies.splice(index - actions.length, 1)[0]();
				else {
					// Reserve one local request to observe the last remote commit.
					const lastRequest = !actions.includes('read') || !actions.includes('local');
					const [action] = actions.splice(lastRequest ? 0 : index, 1);
					if (action === 'same' || action === 'other') save(store[action]);
					else requests.push(action === 'read' ? store.load() : store.edit(server.id, 7));
				}
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			await Promise.all(requests);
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
				await new Promise<void>((resolve) => setImmediate(resolve));
				replies.shift()!();
				await next;
				expect(bodies[1], `seed ${seed}`).toEqual({ data: expected });
				expect(store.rows(), `seed ${seed}`).toEqual([server]);
			}
		}
	}
);

// Bound each batch so a busy test worker can still finish within the default timeout.
const schedules = stores.flatMap((store) => [1, 513, 1025, 1537].map((first) => ({ ...store, first })));
it.each(schedules)('$path converges after shuffled edits, refusals, deletes, reads and replies from seed $first', async (store) => {
	for (let seed = store.first; seed < store.first + 512; seed++) {
		const pick = random(seed);
		// Preserve the same actions while forcing every other run to share
		// one timestamp. Replies below can arrive in any order after commit.
		let revision = seed * 100;
		let server = ['a', 'b', 'c'].map((id) => ({ id, data: {}, updatedAt: revision }));
		const replies: Array<() => void> = [];
		const actions = ['edit', 'edit', 'edit', 'edit', 'refresh', 'refresh', 'delete', 'refuseDelete'];
		const requests: Promise<unknown>[] = [];
		let edits = 0;
		let failures = 1; // one refused delete
		const refuse = 1 + pick(3);
		// The server commits in request order; response delivery is independent.
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
			if (!url.startsWith(store.path)) return Promise.resolve(Response.json([]));
			const id = url.split('/').pop();
			let response: Response;
			if (init?.method === 'DELETE') {
				if (id === 'c') response = Response.json({ message: 'refused' }, { status: 400 });
				else {
					server = server.filter((row) => row.id !== id);
					response = new Response(null, { status: 204 });
				}
			} else if (init?.method === 'PATCH') {
				const row = server.find((item) => item.id === id);
				if (++edits === refuse || !row) {
					failures++;
					response = Response.json({ message: 'refused' }, { status: 400 });
				} else {
					Object.assign(row, JSON.parse(String(init.body)), { updatedAt: seed % 2 ? revision : ++revision });
					response = Response.json(row);
				}
			} else response = Response.json(server);
			return new Promise<Response>((resolve) => replies.push(() => resolve(response)));
		});
		const initial = store.load();
		replies.shift()!();
		await initial;
		let value = 3;
		while (actions.length || replies.length) {
			const index = pick(actions.length + replies.length);
			if (index >= actions.length) replies.splice(index - actions.length, 1)[0]();
			else {
				const [action] = actions.splice(index, 1);
				const request = action === 'refresh' ? store.load() : action === 'delete' ? store.remove('b')
					: action === 'refuseDelete' ? store.remove('c') : store.edit(value === 4 ? 'b' : 'a', value++);
				requests.push(request.catch((error) => error));
			}
			// Drain promise handlers, including the next queued network request.
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		const outcomes = await Promise.all(requests);
		expect(outcomes.filter((outcome) => outcome instanceof Error), `seed ${seed}`).toHaveLength(failures);
		expect(store.rows(), `seed ${seed}`).toEqual(server);
	}
});
