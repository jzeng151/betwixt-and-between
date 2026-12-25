import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { readdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
	interface ProvidedContext {
		testDbTemplate?: string;
	}
}

function loadMigrations(): string[] {
	const dir = join(__dirname, '..', '..', 'drizzle');
	return readdirSync(dir)
		.filter((file) => file.endsWith('.sql'))
		.sort()
		.flatMap((file) => readFileSync(join(dir, file), 'utf8').split('--> statement-breakpoint'))
		.map((statement) => statement.trim())
		.filter(Boolean);
}

export async function migrateTemplate(statements = loadMigrations()): Promise<Blob> {
	const client = new PGlite({ extensions: { btree_gist } });
	try {
		await client.waitReady;
		for (const statement of statements) await client.exec(statement);
		// Avoid paying for decompression on every restore.
		return await client.dumpDataDir('none');
	} finally {
		await client.close();
	}
}

export function createTemplateRefresh(
	path: string,
	read: () => string[],
	migrate: (statements: string[]) => Promise<Blob>
) {
	let published: string[] | undefined;
	const staging = `${path}.tmp`;
	async function refresh() {
		while (true) {
			const statements = read();
			if (isDeepStrictEqual(statements, published)) return;
			const image = await migrate(statements);
			await writeFile(staging, new Uint8Array(await image.arrayBuffer()));
			// SQL can change again while Postgres boots. Publish a complete,
			// still-current image without truncating a file another worker reads.
			if (isDeepStrictEqual(statements, read())) {
				renameSync(staging, path);
				published = statements;
				return;
			}
			await rm(staging);
		}
	}

	// Vitest can invoke watch callbacks concurrently. Queue the check itself
	// so even an immediate revert waits, and allow retries after a failed run.
	let pending = Promise.resolve();
	return () => {
		pending = pending.then(refresh, refresh);
		return pending;
	};
}

// The closed Postgres and its image leave ~700 MB behind in Vitest's main
// process, which isn't busy enough afterwards for V8 to collect it on its own.
function collectGarbage() {
	setFlagsFromString('--expose-gc');
	runInNewContext('gc')();
	setFlagsFromString('--no-expose-gc');
}

type TemplateProject = Pick<TestProject, 'tmpDir' | 'onTestsRerun'> & {
	vitest: Pick<TestProject['vitest'], 'provide'>;
};

// Vitest owns this directory and removes it when the project closes. Only the
// path crosses the worker boundary, never a live connection or a serialized DB.
export default async function setup(
	project: TemplateProject,
	migrate: (statements: string[]) => Promise<Blob> = migrateTemplate
) {
	const path = join(project.tmpDir, 'test-db.tar');
	const refresh = createTemplateRefresh(path, loadMigrations, migrate);
	async function prepare() {
		await mkdir(project.tmpDir, { recursive: true });
		await refresh();
		collectGarbage();
		// Share with the intervals-math unit tests when both projects are selected.
		project.vitest.provide('testDbTemplate', path);
	}
	// Vitest caches global setup even if it throws. Register recovery before
	// the first attempt so correcting invalid SQL doesn't require a restart.
	project.onTestsRerun(prepare);
	await prepare();
}
