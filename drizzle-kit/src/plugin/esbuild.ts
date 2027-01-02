// The drizzle plugin for esbuild and Bun.build: `plugins: [drizzle()]`.
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createPlugin, type DrizzlePluginOptions } from './core';
import { type SourceMap, through } from './sourcemap';

export type { DrizzlePluginOptions } from './core';

type Loader = 'ts' | 'tsx' | 'js' | 'jsx';
type OnLoadResult = { contents: string; loader: Loader; watchFiles?: string[] } | undefined;
/** Bun's build result: the files it wrote */
type BuildResult = { outputs?: Array<{ kind: string; path: string }> } | undefined;

/** The parts of an esbuild (or Bun) plugin this one uses, so neither package is needed to type it */
export interface DrizzleEsbuildPlugin {
	name: string;
	setup(build: {
		initialOptions?: { absWorkingDir?: string };
		onLoad(
			options: { filter: RegExp },
			callback: (args: { path: string; namespace?: string }) => Promise<OnLoadResult>,
		): void;
		onEnd?(callback: (result: BuildResult) => void): void;
	}): void;
}

const loaderOf = (path: string): Loader =>
	/\.[cm]?tsx$/.test(path) ? 'tsx' : /\.[cm]?ts$/.test(path) ? 'ts' : path.endsWith('.jsx') ? 'jsx' : 'js';

const INLINE = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/;

export function drizzle(options: DrizzlePluginOptions = {}): DrizzleEsbuildPlugin {
	return {
		name: 'drizzle',
		setup(build) {
			const plugin = createPlugin(options, build.initialOptions?.absWorkingDir ?? process.cwd());
			// each rewritten module's map, by its path
			const maps = new Map<string, SourceMap>();
			build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
				if ((args.namespace && args.namespace !== 'file') || !plugin.wants(args.path)) return undefined;
				const r = await plugin.transform(await readFile(args.path, 'utf8'), args.path);
				if (!r) return undefined;
				maps.set(args.path, r.map);
				// onLoad takes no map: esbuild reads one from a sourceMappingURL comment in the contents, as it would from
				// a file that came with one, and joins it with the bundle's. Bun drops the comment: see onEnd
				const map = Buffer.from(JSON.stringify(r.map)).toString('base64');
				return {
					contents: `${r.code}//# sourceMappingURL=data:application/json;base64,${map}\n`,
					loader: loaderOf(args.path),
					watchFiles: r.dependencies,
				};
			});
			build.onEnd?.((result) => {
				plugin.done();
				// Bun maps the bundle to the modules as the plugin rewrote them: the maps it wrote are taken on to the
				// modules as written (esbuild's result has no `outputs`: its maps are right already)
				if (maps.size && result?.outputs) {
					for (const out of result.outputs) {
						try {
							fixMap(out.kind, out.path, maps);
						} catch {} // a map that can't be read stays as it is
					}
				}
				maps.clear();
			});
		},
	};
}

/** a map Bun wrote, or a bundle with its map inline, taken through the rewritten modules' maps */
function fixMap(kind: string, path: string, maps: Map<string, SourceMap>): void {
	const inline = kind !== 'sourcemap' && /\.[cm]?js$/.test(path);
	if (kind !== 'sourcemap' && !inline) return;
	const text = readFileSync(path, 'utf8');
	const m = inline ? INLINE.exec(text) : undefined;
	if (inline && !m) return;
	const map = JSON.parse(m ? Buffer.from(m[1]!, 'base64').toString('utf8') : text) as SourceMap & {
		sourceRoot?: string;
	};
	const base = resolve(dirname(path), map.sourceRoot ?? '');
	const fixed = through(map, (source) => maps.get(resolve(base, source)));
	if (fixed === map) return;
	const json = JSON.stringify(fixed);
	writeFileSync(
		path,
		m
			? `${text.slice(0, m.index)}//# sourceMappingURL=data:application/json;base64,${
				Buffer.from(json).toString('base64')
			}\n`
			: json,
	);
}

export default drizzle;
