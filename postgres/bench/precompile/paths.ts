// Resolves `drizzle-orm/*` and drizzle-orm's `#postgres/*` to the sources in this repo, so the prototype runs
// without node_modules. Used as a runtime plugin (preload.ts) and as a Bun.build plugin (build.ts).
import type { BunPlugin } from 'bun';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '../../..');
const ORM = join(REPO, 'drizzle-orm/src');
const DRIVER = join(REPO, 'postgres/src');

const file = (dir: string, sub: string): string => {
	const base = join(dir, sub);
	for (const p of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(p)) return p;
	throw new Error(`paths: nothing at ${base}`);
};

export const paths: BunPlugin = {
	name: 'drizzle-repo-paths',
	setup(build) {
		build.onResolve({ filter: /^#postgres(\/.*)?$/ }, (a) => ({ path: file(DRIVER, a.path.slice(10) || 'index') }));
		build.onResolve({ filter: /^drizzle-orm(\/.*)?$/ }, (a) => ({ path: file(ORM, a.path.slice(12) || 'index') }));
		build.onResolve({ filter: /^~\// }, (a) => ({ path: file(ORM, a.path.slice(2).replace(/\.ts$/, '')) }));
	},
};
