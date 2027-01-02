// The drizzle bundler plugin: builds the app's fixed queries at build time. Each query whose SQL doesn't change from
// call to call is evaluated once, while the app is bundled, and its call site runs a prepared query made from the
// recorded SQL, params and row shape: no query building per call, and on runtimes without eval (Cloudflare Workers,
// Vercel Edge) the row mappers come with the app as plain code instead of interpreted.
//
//   drizzle-kit/vite      Vite, and what builds on it: @cloudflare/vite-plugin, SvelteKit, Nuxt, Astro, Remix
//   drizzle-kit/esbuild   esbuild and Bun.build
//   drizzle-kit/webpack   a webpack loader, also a Turbopack loader (Next.js `turbopack.rules`)
//
// Without the plugin (plain `wrangler deploy`, Vercel functions built without a bundler config) nothing changes: the
// app runs as written. The plugin only rewrites queries of drizzle-orm/postgres dbs; a query it can't prove fixed
// keeps its code, and a module it can't load is left as it was: it never fails a build.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { SourceMap } from './sourcemap';
import type * as Transform from './transform';
import type { Loader, Report } from './transform';

export type { Report } from './transform';

export interface DrizzlePluginOptions {
	/** where the project's tsconfig.json (for its `paths`) is looked for, upwards. Default: the bundler's root, or
	 *  the working directory */
	root?: string;
	/** import aliases the build resolves as the bundler does (`{ '@': '/abs/src' }`), next to tsconfig `paths`.
	 *  The Vite plugin adds Vite's `resolve.alias` entries whose `find` is a string */
	alias?: Record<string, string>;
	/** the modules to look at. Default: .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs files outside node_modules */
	include?: RegExp;
	/** modules to leave alone, after `include` */
	exclude?: RegExp;
	/** what the build did with each module's queries */
	onReport?: (file: string, reports: Report[]) => void;
	/** 'summary' (default): one line at the end of the build; 'verbose': each query; false: nothing */
	log?: 'summary' | 'verbose' | false;
}

export interface DrizzlePlugin {
	/** whether the plugin looks at this module */
	wants(file: string): boolean;
	/** the module rewritten, its source map and the app files its rewrite depends on, or undefined to keep the module
	 *  as it is */
	transform(code: string, file: string): Promise<{ code: string; map: SourceMap; dependencies: string[] } | undefined>;
	/** prints the summary (once per build) */
	done(): void;
}

const INCLUDE = /\.[cm]?[jt]sx?$/;
const NODE_MODULES = /[\\/]node_modules[\\/]/;

/** The drizzle-orm a module imports, found as Node finds it from the module: where it is, its version, and whether it
 *  runs prebuilt queries (drizzle-orm/prebuilt, from the v1 release candidates on). Undefined when it isn't found. */
export type DrizzleOrm = { dir: string; version: string; prebuilt: boolean };
export function drizzleOrmOf(file: string): DrizzleOrm | undefined {
	let entry: string;
	try {
		entry = createRequire(file).resolve('drizzle-orm');
	} catch {
		return undefined;
	}
	for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
		const pkg = join(dir, 'package.json');
		if (!existsSync(pkg)) continue;
		const { name, version } = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string; version?: string };
		if (name !== 'drizzle-orm') continue;
		const prebuilt = ['prebuilt.js', 'prebuilt.cjs', 'prebuilt.mjs'].some((f) => existsSync(join(dir, f)));
		return { dir, version: version ?? 'unknown', prebuilt };
	}
	return undefined;
}

/** What the build says, once, of a drizzle-orm too old for prebuilt queries */
export const updatePrompt = (orm: DrizzleOrm) =>
	`drizzle-orm ${orm.version} (${orm.dir}) can't run prebuilt queries, so the queries of the modules that use it are `
	+ 'left as written. Update it to the v1 release candidate: npm i drizzle-orm@rc. `drizzle-kit check` lists the '
	+ 'changes the upgrade needs in the code.';

export function createPlugin(options: DrizzlePluginOptions = {}, defaultRoot = process.cwd()): DrizzlePlugin {
	const include = options.include ?? INCLUDE;
	const log = options.log ?? 'summary';
	let loader: Promise<Loader> | undefined;
	let modules: Promise<typeof Transform> | undefined;
	let counts = { prebuilt: 0, skipped: 0, versions: 0 };
	// the drizzle-orm of each module's directory, and the old ones the build has already told of
	const orms = new Map<string, DrizzleOrm | undefined>();
	let told = new Set<string>();

	const print = (line: string) => console.log(`[drizzle] ${line}`);

	return {
		wants(file) {
			return include.test(file) && !NODE_MODULES.test(file) && !(options.exclude?.test(file) ?? false)
				&& !file.includes('__drizzle_eval_');
		},
		async transform(code, file) {
			if (!this.wants(file)) return undefined;
			modules ??= import('./transform');
			const { transform, CANDIDATE } = await modules;
			if (!CANDIDATE.test(code)) return undefined;
			const dir = dirname(file);
			if (!orms.has(dir)) orms.set(dir, drizzleOrmOf(file));
			const orm = orms.get(dir);
			if (orm && !orm.prebuilt) {
				if (log && !told.has(orm.dir)) print(updatePrompt(orm));
				told.add(orm.dir);
				return undefined;
			}
			try {
				loader ??= import('./load').then((m) => m.jitiLoader(options.root ?? defaultRoot, options.alias));
				const r = await transform(code, file, await loader);
				options.onReport?.(file, r.reports);
				for (const x of r.reports) {
					if (x.status === 'prebuilt') {
						counts.prebuilt++;
						counts.versions += x.sqls?.length ?? 1;
					} else counts.skipped++;
					if (log === 'verbose') {
						print(
							x.status === 'prebuilt'
								? `${file}:${x.line} prebuilt${(x.sqls?.length ?? 1) > 1 ? ` (${x.sqls!.length} versions)` : ''}`
								: `${file}:${x.line} skipped: ${x.reason}`,
						);
					}
				}
				return r.code === undefined ? undefined : { code: r.code, map: r.map!, dependencies: r.dependencies };
			} catch (e) {
				// the plugin never fails a build: a module it can't handle is bundled as written
				if (log) print(`${file}: left as written (${(e as Error).message.split('\n')[0]})`);
				return undefined;
			}
		},
		done() {
			if (log && counts.prebuilt + counts.skipped > 0) {
				const versions = counts.versions > counts.prebuilt ? ` in ${counts.versions} versions` : '';
				print(
					`${counts.prebuilt} quer${
						counts.prebuilt === 1 ? 'y' : 'ies'
					} prebuilt${versions}, ${counts.skipped} left as written`
						+ (log === 'summary' && counts.skipped ? " (log: 'verbose' says why)" : ''),
				);
			}
			counts = { prebuilt: 0, skipped: 0, versions: 0 };
			// a build in watch mode says it again on its next build, and finds an update made in between
			told = new Set();
			orms.clear();
		},
	};
}
