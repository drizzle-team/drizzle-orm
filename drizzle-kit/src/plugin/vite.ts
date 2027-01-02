// The drizzle plugin for Vite (and Rollup): `plugins: [drizzle(), cloudflare()]`. It runs in `vite build` only,
// before Vite strips types, and only on server code: a client bundle has no db to query.
import { createPlugin, type DrizzlePluginOptions } from './core';
import type { SourceMap } from './sourcemap';

export type { DrizzlePluginOptions } from './core';

/** The parts of a Vite/Rollup plugin this one uses, so neither package is needed to type it */
export interface DrizzleVitePlugin {
	name: string;
	enforce: 'pre';
	apply: 'build';
	configResolved(config: { root: string; resolve?: { alias?: Array<{ find: unknown; replacement: string }> } }): void;
	transform(
		this: { addWatchFile?(file: string): void; environment?: { config?: { consumer?: string } } },
		code: string,
		id: string,
		options?: { ssr?: boolean },
	): Promise<{ code: string; map: SourceMap } | undefined>;
	buildEnd(): void;
}

export function drizzle(options: DrizzlePluginOptions = {}): DrizzleVitePlugin {
	let plugin = createPlugin(options);
	return {
		name: 'drizzle',
		enforce: 'pre',
		apply: 'build',
		configResolved(config) {
			// Vite's own aliases (`/^\/@vite\//` and the like) are regexps: only the app's string ones carry over
			const alias: Record<string, string> = {};
			for (const a of config.resolve?.alias ?? []) {
				if (typeof a.find === 'string' && typeof a.replacement === 'string') alias[a.find] = a.replacement;
			}
			plugin = createPlugin({ ...options, alias: { ...alias, ...options.alias } }, options.root ?? config.root);
		},
		async transform(code, id, opts) {
			// Vite 6+ names each build's consumer; before that, `ssr` marks server code
			const consumer = this.environment?.config?.consumer;
			if (consumer ? consumer === 'client' : !opts?.ssr) return undefined;
			if (id.startsWith('\0')) return undefined;
			const r = await plugin.transform(code, id.replace(/[?#].*$/, ''));
			if (!r) return undefined;
			for (const f of r.dependencies) this.addWatchFile?.(f);
			// Rollup joins the map with those of the steps after this one (Vite's type stripping, minifying)
			return { code: r.code, map: r.map };
		},
		buildEnd() {
			plugin.done();
		},
	};
}

export default drizzle;
