// The bundler plugin: esbuild's plugin API, which Bun.build also takes. For each app module it strips types with
// esbuild.transform, rewrites the drizzle queries it can prebuild, and hands the bundler plain JS.
// The build process must resolve drizzle-orm the way the app does: the queries are evaluated in it.
import { transform as stripTypes } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { CANDIDATE, type Report, transform } from './transform.ts';

type Build = {
	onLoad(
		o: { filter: RegExp },
		cb: (a: { path: string }) => Promise<{ contents: string; loader: 'js' } | undefined>,
	): void;
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** From a source map, generated line (1-based) -> the source line of its first mapping (1-based) */
export function sourceLines(map: string): (line: number) => number {
	const { mappings } = JSON.parse(map) as { mappings: string };
	const firstOf: number[] = [];
	let src = 0;
	for (const line of mappings.split(';')) {
		let first: number | undefined;
		for (const seg of line.split(',')) {
			if (!seg) continue;
			// VLQ fields: generated column, source index, source line, source column, name; all but the first relative
			const fields: number[] = [];
			let value = 0;
			let shift = 0;
			for (const ch of seg) {
				const d = B64.indexOf(ch);
				value += (d & 31) << shift;
				if (d & 32) shift += 5;
				else {
					fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
					value = shift = 0;
				}
			}
			if (fields.length >= 4) {
				src += fields[2]!;
				first ??= src;
			}
		}
		firstOf.push(first ?? -1);
	}
	return (line) => (firstOf[line - 1] ?? -1) + 1 || line;
}

export function prebuild(opts: { log?: (file: string, r: Report) => void; skip?: RegExp } = {}) {
	const skip = opts.skip ?? /node_modules|\/drizzle-orm\/src\/|\/postgres\/src\/|\/bench\/prebuild\/[^/]+\.ts$/;
	return {
		name: 'drizzle-prebuild',
		setup(build: Build) {
			build.onLoad({ filter: /\.[mc]?[jt]sx?$/ }, async ({ path }) => {
				if (skip.test(path)) return undefined;
				const source = await readFile(path, 'utf8');
				if (!CANDIDATE.test(source)) return undefined;
				const loader = /\.[mc]?tsx?$/.test(path) ? (path.endsWith('x') ? 'tsx' : 'ts') : 'js';
				const { code: js, map } = await stripTypes(source, {
					loader,
					format: 'esm',
					target: 'esnext',
					sourcefile: path,
					sourcemap: 'external',
				});
				const { code, reports } = await transform(js, path);
				// reports count lines in the stripped code: give the source's
				const lineOf = sourceLines(map);
				for (const r of reports) opts.log?.(relative(process.cwd(), path), { ...r, line: lineOf(r.line) });
				return code === undefined ? undefined : { contents: code, loader: 'js' };
			});
		},
	};
}
