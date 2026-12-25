import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import setup, { createTemplateRefresh } from '../helpers/db-template.js';

it('shares the template on a watch retry after the first migration fails', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'db-template-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	let retry: (() => Promise<void> | void) | undefined;
	let shared: string | undefined;
	let attempts = 0;
	const migrate = async () => {
		if (++attempts === 1) throw new Error('invalid migration');
		return new Blob(['corrected']);
	};
	await expect(setup({
		tmpDir: dir,
		onTestsRerun: (callback) => { retry = () => callback([]); },
		vitest: { provide: (_key, path) => { shared = path; } }
	}, migrate)).rejects.toThrow('invalid migration');
	expect(shared).toBeUndefined();
	expect(retry).toBeDefined();
	await retry!();
	await retry!();
	expect(readFileSync(shared!, 'utf8')).toBe('corrected');
	expect(attempts).toBe(2);
});

it('overlapping watch reruns migrate once and never publish a reverted edit', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'db-template-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'template');
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let sql = 'initial';
	const migrations: string[] = [];
	const refresh = createTemplateRefresh(path, () => [sql], async ([statement]) => {
		migrations.push(statement);
		if (statement === 'editing') {
			started.resolve();
			await resume.promise;
		}
		return new Blob([statement]);
	});

	await refresh();
	sql = 'editing';
	const first = refresh();
	await started.promise;
	const duplicate = refresh();
	sql = 'initial';
	const reverted = refresh();
	resume.resolve();
	await Promise.all([first, duplicate, reverted]);
	expect(readFileSync(path, 'utf8')).toBe('initial');
	expect(migrations).toEqual(['initial', 'editing']);

	sql = 'saved';
	await Promise.all([refresh(), refresh()]);
	expect(readFileSync(path, 'utf8')).toBe('saved');
	expect(migrations).toEqual(['initial', 'editing', 'saved']);
});
