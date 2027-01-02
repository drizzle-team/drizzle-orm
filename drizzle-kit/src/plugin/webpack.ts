// The drizzle plugin as a webpack loader, which Turbopack runs too. It must see the module before its types are
// stripped: in webpack a rule with `enforce: 'pre'`, in Turbopack a `turbopack.rules` entry.
//
//   // next.config.ts
//   webpack: (config, { isServer }) => {
//     if (isServer) config.module.rules.push({ test: /\.[jt]sx?$/, exclude: /node_modules/, enforce: 'pre',
//       use: 'drizzle-kit/webpack' });
//     return config;
//   },
//   turbopack: { rules: { '*.ts': { loaders: ['drizzle-kit/webpack'], as: '*.ts' } } },
import { createPlugin, type DrizzlePlugin, type DrizzlePluginOptions } from './core';
import { compose, type SourceMap } from './sourcemap';

export type { DrizzlePluginOptions } from './core';

/** The parts of webpack's loader context this loader uses, which Turbopack's has too */
export interface LoaderContext {
	resourcePath: string;
	rootContext?: string;
	async(): (error: Error | null, code?: string, map?: unknown) => void;
	getOptions?(): DrizzlePluginOptions;
	addDependency?(file: string): void;
}

const plugins = new Map<string, DrizzlePlugin>();
let exitHook = false;

export default function drizzle(this: LoaderContext, source: string, map?: unknown): void {
	const callback = this.async();
	const options = this.getOptions?.() ?? {};
	const root = options.root ?? this.rootContext ?? process.cwd();
	const key = `${root}\0${options.log ?? ''}`;
	let plugin = plugins.get(key);
	if (!plugin) {
		plugins.set(key, plugin = createPlugin(options, root));
		// a loader has no end-of-build hook: the summary prints when the process is done
		if (!exitHook) {
			exitHook = true;
			process.once('beforeExit', () => {
				for (const p of plugins.values()) p.done();
			});
		}
	}
	plugin.transform(source, this.resourcePath).then(
		(r) => {
			if (!r) return callback(null, source, map);
			for (const f of r.dependencies) this.addDependency?.(f);
			// a loader in front of this one (rare before types are stripped) mapped the file to what this one read: the
			// map goes through it to the file
			const before = typeof map === 'string' ? JSON.parse(map) as SourceMap : map as SourceMap | undefined;
			callback(null, r.code, before?.mappings ? compose(r.map, before) : r.map);
		},
		() => callback(null, source, map),
	);
}
