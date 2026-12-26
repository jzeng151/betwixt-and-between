// Workers have no native canvas. Follow literal runtime dependencies from
// server and universal entry points, not client-only page components.
import { describe, it, expect } from 'vitest';
import { posix } from 'node:path';
import ts from 'typescript';

function isForbiddenPath(path: string): boolean {
	const file = path.replaceAll('\\', '/');
	return file.startsWith('src/lib/server/') ||
		/(^|\/)(\+server|\+(page|layout)(\.server)?|hooks(\.server)?)\.[tj]s$/.test(file);
}

function runtimeImports(file: string, text: string) {
	const imports: string[] = [];
	function visit(node: ts.Node) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			if (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) return;
			if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
				imports.push(node.moduleSpecifier.text);
			}
		} else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
			(ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
			const arg = node.arguments[0];
			if (arg && ts.isStringLiteralLike(arg)) imports.push(arg.text);
		}
		ts.forEachChild(node, visit);
	}
	const source = file.endsWith('.svelte')
		? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
		: text;
	visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
	return imports;
}

function offendersIn(files: Map<string, string>) {
	const offenders: Array<{ file: string; matched: string }> = [];
	const reachable = new Set([...files.keys()].filter(isForbiddenPath));
	for (const file of reachable) {
		for (const matched of runtimeImports(file, files.get(file)!)) {
			if (/^(pixi\.js|svelte-pixi|paper)(\/|$)/.test(matched)) {
				offenders.push({ file, matched });
				continue;
			}
			const path = matched.startsWith('.')
				? posix.join(posix.dirname(file), matched)
				: matched.replace(/^\$lib\//, 'src/lib/').replace(/^\//, '');
			const base = path.replace(/\.js$/, '');
			const dependency = [path, `${base}.ts`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`]
				.find(candidate => files.has(candidate));
			if (dependency) reachable.add(dependency);
		}
	}
	return offenders;
}

describe('Worker-side Pixi/Paper import guard', () => {
	it('includes Windows paths under the server library', () => {
		expect(isForbiddenPath('src\\lib\\server\\example.ts')).toBe(true);
	});

	it('follows runtime imports through a shared module, ignoring types and cycles', () => {
		const files = new Map([
			['src/routes/+server.ts', `import '$lib/shared'; import type { T } from './client.js';`],
			['src/routes/client.ts', `import 'paper';`],
			['src/lib/shared.ts', `export * from './draw.js';`],
			['src/lib/draw.ts', `import './shared'; const draw = () => import('pixi.js/app');`]
		]);
		expect(offendersIn(files)).toEqual([{ file: 'src/lib/draw.ts', matched: 'pixi.js/app' }]);
	});

	it('keeps canvas libraries out of Worker imports', () => {
		const sources = import.meta.glob<string>('/src/**/*.{ts,js,svelte}', {
			query: '?raw', import: 'default', eager: true
		});
		const files = new Map(Object.entries(sources).map(([path, text]) => [path.slice(1), text]));
		expect([...files.keys()].filter(isForbiddenPath)).toContain('src/hooks.server.ts');
		expect(offendersIn(files)).toEqual([]);
	});
});
