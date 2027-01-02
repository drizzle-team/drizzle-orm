// Advice for an app from its code: indexes (what every query the prebuild evaluated searches by, against the
// schema) and round trips (query sequences that wait for each other when they needn't). Nothing is written.
//   bun --preload ../precompile/preload.ts advise.ts [--entry=main,roundtrips] [--only=indexes|roundtrips] [--json]
// See ADVICE.md for every rule.
import { build, transform as stripTypes } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { paths } from '../precompile/paths.ts';
import { advise, type Site, toText as indexText } from './advisor.ts';
import { seenTables } from './evaluate.ts';
import { prebuild, sourceLines } from './plugin.ts';
import { analyze, type Module, toText as roundtripText } from './roundtrips.ts';
import type { Usage } from './usage.ts';

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const entries = (arg('entry') ?? 'main').split(',');
const only = arg('only');
const usages: Array<{ site: Site; usage: Usage }> = [];
const skipped: string[] = [];
const modules: Module[] = [];

// every app module's code, types stripped, for the round-trip analysis; the next plugin still loads it
const collect = {
	name: 'collect-modules',
	setup(b: { onLoad(o: { filter: RegExp }, cb: (a: { path: string }) => Promise<undefined>): void }) {
		b.onLoad({ filter: /\.[mc]?[jt]sx?$/ }, async ({ path }) => {
			if (/node_modules|\/drizzle-orm\/src\/|\/postgres\/src\//.test(path)) return undefined;
			const loader = /\.[mc]?tsx?$/.test(path) ? 'ts' : 'js';
			const { code, map } = await stripTypes(await readFile(path, 'utf8'), {
				loader,
				format: 'esm',
				sourcemap: 'external',
			});
			modules.push({ path, file: relative(process.cwd(), path), js: code, lineOf: sourceLines(map) });
			return undefined;
		});
	},
};

await build({
	entryPoints: entries.map((e) => resolve(import.meta.dir, `app/${e}.ts`)),
	bundle: true,
	write: false,
	outdir: '/tmp/unused',
	platform: 'node',
	format: 'esm',
	external: ['bun'],
	logLevel: 'warning',
	plugins: [
		paths,
		collect,
		prebuild({
			log: (file, r) => {
				if (r.status !== 'prebuilt') return void skipped.push(`${file}:${r.line}: ${r.reason}`);
				for (const usage of r.usages ?? []) usages.push({ site: { file, line: r.line }, usage });
			},
		}),
	] as never,
});

const indexes = advise(usages, seenTables);
// call sites the prebuild skipped have no fixed query: the index advisor can't see what they search by
indexes.notes.push(...skipped.map((s) => `${s} (not prebuilt)`));
const roundtrips = analyze(modules);

if (process.argv.includes('--json')) {
	console.log(
		JSON.stringify(
			only === 'indexes' ? { indexes } : only === 'roundtrips' ? { roundtrips } : { indexes, roundtrips },
			null,
			2,
		),
	);
} else {
	if (only !== 'roundtrips') console.log(`== Indexes ==\n\n${indexText(indexes)}`);
	if (only !== 'indexes') console.log(`== Round trips ==\n\n${roundtripText(roundtrips)}`);
}
process.exit(0);
