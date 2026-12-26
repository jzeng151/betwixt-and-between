import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import ts from 'typescript';

// SvelteKit empties output before a build, including normal (non-E2E) builds.
const marker = '.e2e-build.sha256';

const envFile = /^\.(env|dev\.vars)/i;
const credentials = /^(\.npmrc|betwixt-backup\.conf|\.?(credentials?|secrets?)([._-].*)?|.*\.(pem|key|pfx))$/i;
const config = /^(?:(?:vite|svelte)\.config\.[cm]?[jt]s|[jt]sconfig.*\.json|wrangler\.(jsonc?|toml))$/i;
const postcss = /^(?:\.postcssrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?|postcss\.config\.[cm]?[jt]s)$/i;

function fingerprint(root: string, paths: string[], context: unknown = null) {
	const hash = createHash('sha256').update(JSON.stringify([root, context]));
	// Only compare timestamps across a build, to catch edits reverted while
	// Vite was running. A touch between completed builds is not a code change.
	const metadata = createHash('sha256');
	function visit(path: string) {
		const file = join(root, path);
		const stat = lstatSync(file, { bigint: true });
		if (!stat.isDirectory() && !stat.isFile()) {
			throw new Error('Cannot verify a linked or special build file');
		}
		const stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		metadata.update(JSON.stringify([path, stamp]));
		hash.update(JSON.stringify([path, stat.isDirectory()]));
		if (stat.isDirectory()) {
			for (const child of readdirSync(file).sort()) visit(`${path}/${child}`);
		} else {
			// Track dotenv and credential files by metadata only, never by contents.
			const name = basename(file);
			if (envFile.test(name) || credentials.test(name)) hash.update(stamp);
			else hash.update(createHash('sha256').update(readFileSync(file)).digest());
		}
	}
	for (const path of paths.sort()) visit(path);
	return { content: hash.digest('hex'), metadata: metadata.digest('hex') };
}

export function inputs(root: string, env: NodeJS.ProcessEnv) {
	const tools = ['vite', 'svelte', 'typescript', '@sveltejs/kit', '@sveltejs/adapter-cloudflare',
		'@sveltejs/vite-plugin-svelte', 'wrangler', 'rolldown'];
	const paths = [
		'src', 'static', 'scripts/e2e-build.ts', 'package.json', 'package-lock.json', 'VERSION',
		'node_modules/.package-lock.json', ...tools.map((tool) => `node_modules/${tool}/package.json`),
		...readdirSync(root).filter((name) => envFile.test(name) || config.test(name) || postcss.test(name))
	];
	const flags = Object.keys(env).filter((key) => /^(PUBLIC_|VITE_|NODE_ENV$)/.test(key))
		.sort().map((key) => [key, env[key]]);
	return fingerprint(root, paths.filter((path) => existsSync(join(root, path))),
		[process.version, process.platform, process.arch, flags]);
}

function artifacts(output: string) {
	return fingerprint(output, readdirSync(output).filter((name) => name !== marker)).content;
}

// Check the preview entry points and the branch stripped from production before
// stamping. On reuse, checking the whole tree also covers lazy chunks and assets.
function assertComplete(output: string) {
	const entry = 'client/_app/immutable/entry';
	const files = readdirSync(join(output, entry));
	const required = ['server/index.js', 'server/internal.js', 'server/manifest.js', 'client/_app/version.json'];
	for (const name of ['app', 'start']) {
		const file = files.find((f) => f.startsWith(`${name}.`) && f.endsWith('.js'));
		if (!file) throw new Error(`Missing preview client entry: ${name}`);
		required.push(`${entry}/${file}`);
	}
	for (const path of required) {
		const stat = lstatSync(join(output, path));
		if (!stat.isFile() || !stat.size) throw new Error('Incomplete E2E preview build');
	}
	const hook = readFileSync(join(output, 'server/entries/hooks.server.js'), 'utf8');
	if (!/\.get\(['"]x-test-user-id['"]\)/.test(hook)) throw new Error('Not an E2E preview build');
}

export function ensureE2EBuild(root: string, env: NodeJS.ProcessEnv, build: () => void) {
	if (env.BETWIXT_E2E_PGLITE !== '1') throw new Error('E2E build requires Playwright test mode');
	const output = join(root, '.svelte-kit/output');
	const stamp = join(output, marker);
	for (const dir of [join(root, '.svelte-kit'), output]) {
		if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Linked E2E output');
	}
	const before = inputs(root, env);
	if (!env.CI && env.BETWIXT_E2E_REBUILD !== '1' && lstatSync(stamp, { throwIfNoEntry: false })?.isFile()) {
		const saved = readFileSync(stamp, 'utf8');
		if (saved.startsWith(before.content) && saved === before.content + artifacts(output)) return 'reused';
	}
	rmSync(stamp, { force: true });
	build();
	const built = artifacts(output);
	assertComplete(output);
	const after = inputs(root, env);
	if (before.content !== after.content || before.metadata !== after.metadata) {
		throw new Error('E2E inputs changed during build; rerun tests');
	}
	if (!env.CI) writeFileSync(stamp, before.content + built, { flag: 'wx' });
	return 'built';
}

function importsPixi(node: ts.Node): true | undefined {
	let specifier: ts.Node | undefined;
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
		specifier = node.moduleSpecifier;
	} else if (ts.isCallExpression(node)) {
		const callee = node.expression;
		if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
			specifier = node.arguments[0];
		}
	}
	if (specifier && ts.isStringLiteralLike(specifier) && /^(?:pixi\.js|pixi-viewport|@pixi)(?:\/|$)/.test(specifier.text)) {
		return true;
	}
	return ts.forEachChild(node, importsPixi);
}

// The Worker imports the server tree and adapter manifest. Browser assets in
// cloudflare/_app legitimately include Pixi and are not Worker code.
export function assertProductionBuild(root: string) {
	const kit = join(root, '.svelte-kit');
	const server = join(kit, 'output/server');
	const files = readdirSync(server, { recursive: true, encoding: 'utf8' })
		.filter(path => /\.[cm]?js$/.test(path));
	if (!files.includes(join('entries', 'hooks.server.js'))) throw new Error('Missing production server hook');
	for (const path of [
		join(kit, 'cloudflare/_worker.js'), join(kit, 'cloudflare-tmp/manifest.js'),
		...files.map(file => join(server, file))
	]) {
		const source = readFileSync(path, 'utf8');
		if (/x-test-user-id/i.test(source)) throw new Error(`Unexpected x-test-user-id in production server file: ${path}`);
		// The manifest also lists assets. Check JS dependencies and bundled module origins, not filenames.
		const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
		const bundled = /^\s*\/\/\s*(?:#region\s+)?[^\n]*node_modules\/(?:pixi\.js|pixi-viewport|@pixi)\//m;
		if (importsPixi(file) || bundled.test(source)) {
			throw new Error(`Unexpected Pixi module in production server file: ${path}`);
		}
	}
}

if (process.argv[1] && basename(process.argv[1]) === 'e2e-build.ts') {
	if (process.argv[2] === '--check-production') {
		assertProductionBuild(process.cwd());
	} else {
		const status = ensureE2EBuild(process.cwd(), process.env, () => execSync('npm run build', { stdio: 'inherit' }));
		console.log(`[e2e] Preview build: ${status}`);
	}
}
