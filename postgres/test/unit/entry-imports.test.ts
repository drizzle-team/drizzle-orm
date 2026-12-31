// Each entry, built from its sources for every export condition, loads only what scripts/entry-imports.mjs lets it:
// no other runtime's transport, no optional library. scripts/pack-check.mjs applies the same rules to the shipped dist.
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import pkg from '../../package.json' with { type: 'json' };
import { forbiddenImport } from '../../scripts/entry-imports.mjs';

const src = (dist: string) =>
	fileURLToPath(new URL(`../../${dist.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')}`, import.meta.url));

describe('entry imports', () => {
	for (const [entry, target] of Object.entries(pkg.exports)) {
		const targets: Record<string, string> = typeof target === 'string' ? { default: target } : target;
		for (const [condition, file] of Object.entries(targets)) {
			if (condition === 'types' || !file.endsWith('.js')) continue;
			test(`${entry} (${condition})`, async () => {
				const result = await Bun.build({
					entrypoints: [src(file)],
					// every bare import stays an import of the output, so its text lists them
					packages: 'external',
					external: ['node:*', 'cloudflare:*'],
					target: 'browser',
				});
				expect(result.success).toBe(true);
				const code = await result.outputs[0]!.text();
				const specs = [
					...code.matchAll(/(?:^|[;\n])\s*(?:import|export)\s*(?:[\w*\s{},$]*?\s*from\s*)?["']([^"'.][^"']*)["']/g),
				]
					.map((m) => m[1]!);
				const problems = specs.flatMap((spec) => {
					const why = forbiddenImport(entry, condition, spec);
					return why ? [`${spec}: ${why}`] : [];
				});
				expect(problems).toEqual([]);
			});
		}
	}
});
