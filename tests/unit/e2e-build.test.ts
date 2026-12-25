import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assertProductionBuild, ensureE2EBuild, inputs } from '../../scripts/e2e-build.js';

vi.mock('node:fs', async (original) => {
	const fs = await original<typeof import('node:fs')>();
	return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const output = '.svelte-kit/output';
const hook = `${output}/server/entries/hooks.server.js`;
const chunk = `${output}/client/_app/immutable/chunks/lazy.js`;

function fixture() {
	const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'e2e-build-'));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	function write(path: string, data = 'initial') {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), data);
	}
	const remove = (path: string) => rmSync(join(root, path), { recursive: true, force: true });
	write('src/app.html');
	write('static/robots.txt');
	function emit() {
		remove(output);
		for (const path of [
			'server/index.js', 'server/internal.js', 'server/manifest.js', 'client/_app/version.json',
			'client/_app/immutable/entry/app.hash.js', 'client/_app/immutable/entry/start.hash.js'
		]) write(`${output}/${path}`);
		write(hook, "headers.get('x-test-user-id')");
		write(chunk);
	}
	const env: NodeJS.ProcessEnv = { BETWIXT_E2E_PGLITE: '1' };
	const run = (build = emit) => ensureE2EBuild(root, env, build);
	return { root, write, remove, emit, env, run };
}

it('builds once even with existing output, then skips only the unchanged build', () => {
	const { emit, run, write } = fixture();
	emit();
	expect(run()).toBe('built');
	write('tests/e2e/example.spec.ts');
	expect(run(() => { throw new Error('unexpected rebuild'); })).toBe('reused');
});

it('reuses identical inputs and output after timestamp changes, not edits with preserved timestamps', () => {
	const { root, run, write } = fixture();
	run();
	for (const path of ['src', 'src/app.html', 'static/robots.txt', chunk]) {
		utimesSync(join(root, path), 1, 1);
	}
	expect(run()).toBe('reused');
	write('src/app.html', 'changed');
	utimesSync(join(root, 'src/app.html'), 1, 1);
	expect(run()).toBe('built');
});

it('does not reuse another checkout’s output', () => {
	const a = fixture();
	const b = fixture();
	a.run();
	cpSync(join(a.root, output), join(b.root, output), { recursive: true });
	expect(b.run()).toBe('built');
});

it.each([
	'src/routes/new/+page.svelte', 'static/maps/new.png', 'vite.config.ts', 'Vite.Config.js', 'svelte.config.js',
	'postcss.config.ts',
	'tsconfig.json', 'wrangler.jsonc', 'package.json', 'package-lock.json',
	'node_modules/.package-lock.json', 'node_modules/vite/package.json', 'scripts/e2e-build.ts'
])('tracks additions, same-size edits and removals outside git: %s', (path) => {
	const { run, write, remove } = fixture();
	run();
	write(path);
	expect(run()).toBe('built');
	write(path, 'changed');
	expect(run()).toBe('built');
	remove(path);
	expect(run()).toBe('built');
});

it('tracks additions, same-size edits and removals of every PostCSS config spelling', () => {
	const { root, env, write, remove } = fixture();
	const fingerprint = () => inputs(root, env).content;
	const initial = fingerprint();
	for (const path of [
		'.postcssrc', '.postcssrc.json', '.postcssrc.yaml', '.postcssrc.yml', '.PostCSSrc.JSON',
		'PostCSS.config.CJS', ...['ts', 'cts', 'mts', 'js', 'cjs', 'mjs'].flatMap((ext) => [
			`.postcssrc.${ext}`, `postcss.config.${ext}`
		])
	]) {
		write(path);
		const added = fingerprint();
		expect(added, path).not.toBe(initial);
		write(path, 'changed');
		expect(fingerprint(), path).not.toBe(added);
		remove(path);
		expect(fingerprint(), path).toBe(initial);
	}
});

it('hashes ordinary files and descends into credential-like directories in every build mode', () => {
	const { env, root, run, write } = fixture();
	const paths = ['src/lib/secretary.ts', 'static/SecretGarden.png', 'src/secrets/view.ts', 'src/.envoy/app.ts'];
	for (const path of paths) write(path);
	expect(run()).toBe('built');
	for (const path of paths) expect(readFileSync).toHaveBeenCalledWith(join(root, path));
	expect(run()).toBe('reused');
	write('src/secrets/view.ts', 'changed');
	expect(run()).toBe('built');
	env.CI = 'true';
	expect(run()).toBe('built');
	delete env.CI;
	env.BETWIXT_E2E_REBUILD = '1';
	expect(run()).toBe('built');
});

it('tracks credential and dotenv files by metadata without opening them', () => {
	const { root, run, write } = fixture();
	const paths = ['src/credentials.json', 'static/Secrets.local', 'src/.npmrc', 'src/.dev.vars', '.env.test'];
	for (const path of paths) write(path, '');
	const reads = vi.mocked(readFileSync).mockClear();
	expect(run()).toBe('built');
	expect(run()).toBe('reused');
	utimesSync(join(root, 'src/credentials.json'), 1, 1);
	expect(run()).toBe('built');
	const opened = reads.mock.calls.map(([file]) => file);
	expect(opened).toContain(join(root, 'src/app.html'));
	for (const path of paths) expect(opened).not.toContain(join(root, path));
});

it('tracks public build variables and metadata-only changes to empty dotenv files', () => {
	const { env, root, run, write } = fixture();
	write('.env.production.local', '');
	run();
	utimesSync(join(root, '.env.production.local'), 1, 1);
	expect(run()).toBe('built');
	for (const key of ['PUBLIC_OPTION', 'VITE_OPTION', 'NODE_ENV']) {
		env[key] = 'test';
		expect(run()).toBe('built');
	}
	env.PRIVATE_OPTION = 'ignored';
	expect(run()).toBe('reused');
});

it('always builds on CI or explicit rebuild and refuses non-E2E invocations', () => {
	const { env, run } = fixture();
	run();
	env.CI = 'true';
	expect(run()).toBe('built');
	expect(run()).toBe('built');
	delete env.CI;
	expect(run()).toBe('built');
	expect(run()).toBe('reused');
	env.BETWIXT_E2E_REBUILD = '1';
	expect(run()).toBe('built');
	delete env.BETWIXT_E2E_PGLITE;
	expect(() => run()).toThrow(/E2E/);
});

it('rebuilds if output changes underneath the stamp, including a production replacement', () => {
	const { run, write, remove } = fixture();
	run();
	write(chunk, 'changed');
	expect(run()).toBe('built');
	remove(chunk);
	expect(run()).toBe('built');
	write(`${output}/server/new.js`);
	expect(run()).toBe('built');
	write(hook, 'production');
	expect(run()).toBe('built');
	remove(`${output}/server/manifest.js`);
	expect(run()).toBe('built');
	write(`${output}/.e2e-build.sha256`, 'malformed');
	expect(run()).toBe('built');
});

it('invalidates before building, even when a forced build fails without touching output', () => {
	const { run, env } = fixture();
	run();
	env.BETWIXT_E2E_REBUILD = '1';
	expect(() => run(() => { throw new Error('build failed'); })).toThrow('build failed');
	delete env.BETWIXT_E2E_REBUILD;
	expect(run()).toBe('built');
});

it('rejects partial and production-only builds before preview', () => {
	const { run, emit, remove, write } = fixture();
	for (const path of ['server/manifest.js', 'client/_app/immutable/entry']) {
		expect(() => run(() => {
			emit();
			remove(`${output}/${path}`);
		})).toThrow();
	}
	expect(() => run(() => {
		emit();
		write(hook, 'production');
	})).toThrow();
	expect(run()).toBe('built');
});

it('rejects a build raced by source edits and does not bless it after a revert', () => {
	const { run, emit, write } = fixture();
	expect(() => run(() => {
		emit();
		write('src/app.html', 'changed');
	})).toThrow(/changed/);
	write('src/app.html');
	expect(run()).toBe('built');
});

it('rejects an input edited and restored while building', () => {
	const { root, run, emit, write } = fixture();
	utimesSync(join(root, 'src/app.html'), 1, 1);
	expect(() => run(() => {
		write('src/app.html', 'temporary');
		emit();
		write('src/app.html');
	})).toThrow(/changed/);
});

it('distinguishes a Pixi import after a regex from an asset method call', () => {
	const { root, write } = fixture();
	write('.svelte-kit/cloudflare/_worker.js');
	write('.svelte-kit/cloudflare-tmp/manifest.js');
	const check = () => assertProductionBuild(root);
	write(hook, 'export const mdFence = /^```/m; export function load() { return import("pixi.js"); }');
	expect.soft(check).toThrow(/Unexpected Pixi module/);
	write(hook, 'assets.require("pixi.js")');
	expect(check).not.toThrow();
});

it('keeps the test login and Pixi out of the Worker, not the browser assets', () => {
	const { emit, root, write, remove } = fixture();
	const worker = '.svelte-kit/cloudflare/_worker.js';
	const lazy = `${output}/server/chunks/lazy.js`;
	emit();
	write(worker);
	write('.svelte-kit/cloudflare-tmp/manifest.js', `new Set(['pixie.png', 'pixi.js', 'icons/pixi.svg'])`);
	write(chunk, 'pixi.js');
	const check = () => assertProductionBuild(root);
	expect(check).toThrow(/x-test-user-id/);
	write(hook, 'production');
	expect(check).not.toThrow();
	write(lazy, `const caption = "A pixie named Pixi";`);
	expect(check).not.toThrow();
	for (const source of [
		'import "pixi.js"', 'import { Viewport } from "pixi-viewport"', 'export * from "@pixi/core"',
		'import("pixi.js/app")', 'require("pixi.js")', '//#region node_modules/pixi.js/lib/app/index.mjs'
	]) {
		write(lazy, source);
		expect(check, source).toThrow(/pixi/i);
	}
	write(lazy, 'production');
	write(worker, 'x-test-user-id');
	expect(check).toThrow(/x-test-user-id/);
	remove(worker);
	expect(check).toThrow();
});
