// Bundles app/main.ts with esbuild or Bun.build, with or without the prebuild plugin, into dist/<bundler>-<kind>.js.
//   bun --preload ../precompile/preload.ts build.ts --bundler=esbuild|bun [--prebuild]
// The preload resolves drizzle-orm in this process too: the plugin evaluates the queries here.
import { build as esbuild } from 'esbuild';
import { resolve } from 'node:path';
import { paths } from '../precompile/paths.ts';
import { prebuild } from './plugin.ts';

const bundler = process.argv.find((a) => a.startsWith('--bundler='))?.slice(10) ?? 'esbuild';
const on = process.argv.includes('--prebuild');
const app = process.argv.find((a) => a.startsWith('--entry='))?.slice(8) ?? 'main';
const entry = resolve(import.meta.dir, `app/${app}.ts`);
const outfile = resolve(
	import.meta.dir,
	`dist/${app === 'main' ? '' : `${app}-`}${bundler}-${on ? 'prebuilt' : 'plain'}.js`,
);

let prebuilt = 0;
const plugins = [
	paths,
	...(on
		? [prebuild({
			log: (file, r) => {
				if (r.status === 'prebuilt') prebuilt++;
				else console.error(`  ${file}:${r.line} skipped: ${r.reason}`);
			},
		})]
		: []),
];

const t0 = performance.now();
if (bundler === 'esbuild') {
	await esbuild({
		entryPoints: [entry],
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'esnext',
		outfile,
		external: ['bun'],
		logLevel: 'warning',
		plugins: plugins as never,
	});
} else {
	const r = await Bun.build({ entrypoints: [entry], target: 'bun', format: 'esm', plugins: plugins as never });
	if (!r.success) throw new AggregateError(r.logs, 'Bun.build failed');
	await Bun.write(outfile, r.outputs[0]!);
}
const ms = (performance.now() - t0).toFixed(0);
console.error(
	`${bundler}${on ? ' + prebuild' : ''}: ${outfile} in ${ms} ms${on ? `, ${prebuilt} queries prebuilt` : ''}`,
);
process.exit(0);
