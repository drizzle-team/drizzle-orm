// Where an import in the app's code leads, for `check`'s code scan: the file a specifier names, as TypeScript and the
// bundlers find it, with no dependency of our own:
//   - relative paths, with the extension left out, a folder's index, or `.js` written for a `.ts` file;
//   - the nearest tsconfig.json's (or jsconfig.json's) `paths` and `baseUrl`, through `extends` (a file or a package);
//   - the workspace's own packages (package.json `workspaces`, pnpm-workspace.yaml), by their package.json `exports`,
//     with a `dist/` target read from `src/` where the build isn't there.
// Packages from the registry are not followed: the app's code is what the scan reads.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The file an import leads to, or undefined: a package from the registry, a builtin, or nothing there */
export type Resolve = (from: string, specifier: string) => string | undefined;

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
/** the conditions of an `exports` entry, the source-like first */
const CONDITIONS = ['source', 'development', 'bun', 'import', 'module', 'default', 'node', 'require'];
const DECLARATION = /\.d\.[mc]?ts$/;

const isFile = (p: string) => {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
};
const isDir = (p: string) => {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
};

/** The files a module path can be: itself, with an extension, or its folder's index; `x.js` also as `x.ts` */
function candidates(base: string): string[] {
	const tries: string[] = [];
	const js = /\.([mc]?)js(x?)$/.exec(base);
	if (js) {
		const stem = base.slice(0, -js[0].length);
		tries.push(`${stem}.${js[1]}ts${js[2]}`, ...(js[2] ? [] : [`${stem}.tsx`]));
	}
	tries.push(base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => join(base, `index${e}`)));
	return tries.filter((p) => !DECLARATION.test(p));
}
const asModule = (base: string): string | undefined => candidates(base).find(isFile);

/** `resolve`, then a relative import among modules given in memory (the tests' sources, with no file on disk) */
export function withModules(resolveImport: Resolve, paths: Set<string>): Resolve {
	return (from, spec) =>
		resolveImport(from, spec)
			?? (spec.startsWith('.') ? candidates(resolve(dirname(from), spec)).find((p) => paths.has(p)) : undefined);
}

/** JSON with comments and trailing commas, as tsconfig.json is written */
export function parseJsonc(text: string): unknown {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
		} else if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end === -1 ? text.length : end + 1;
		} else out += c;
	}
	return JSON.parse(out.replaceAll(/,(\s*[}\]])/g, '$1'));
}

const readJson = (path: string): any => {
	try {
		return parseJsonc(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
};

/** A package name and the subpath after it: `@a/b/c/d` is `@a/b` and `c/d` */
function splitPackage(spec: string): { name: string; sub: string } | undefined {
	const parts = spec.split('/');
	const n = spec.startsWith('@') ? 2 : 1;
	if (parts.length < n || parts.slice(0, n).some((p) => !p)) return undefined;
	return { name: parts.slice(0, n).join('/'), sub: parts.slice(n).join('/') };
}

/** `*` in a `paths` or `exports` key: the longest matching prefix wins, as TypeScript and Node choose */
function matchPattern(keys: string[], spec: string): { key: string; star: string } | undefined {
	if (keys.includes(spec)) return { key: spec, star: '' };
	let best: { key: string; star: string } | undefined;
	for (const key of keys) {
		const at = key.indexOf('*');
		if (at === -1) continue;
		const pre = key.slice(0, at);
		const post = key.slice(at + 1);
		if (spec.length < pre.length + post.length || !spec.startsWith(pre) || !spec.endsWith(post)) continue;
		if (!best || pre.length > best.key.indexOf('*')) {
			best = { key, star: spec.slice(pre.length, spec.length - post.length) };
		}
	}
	return best;
}

/** The workspace's packages, by name: folders that package.json `workspaces` or pnpm-workspace.yaml list */
function workspacePackages(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const globs: string[] = [];
	const pkg = readJson(join(root, 'package.json'));
	const ws = pkg?.workspaces;
	if (Array.isArray(ws)) globs.push(...ws);
	else if (Array.isArray(ws?.packages)) globs.push(...ws.packages);
	try {
		const yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
		const list = /^packages:\s*\n((?:[ \t]+-.*\n?|[ \t]*#.*\n?|\s*\n)*)/m.exec(yaml)?.[1] ?? '';
		for (const m of list.matchAll(/^[ \t]+-[ \t]*['"]?([^'"#\n]+?)['"]?[ \t]*(?:#.*)?$/gm)) globs.push(m[1]!);
	} catch {}
	const skip = globs.filter((g) => g.startsWith('!')).map((g) => resolve(root, g.slice(1)));
	const expand = (dir: string, parts: string[], depth: number): string[] => {
		if (!parts.length) return [dir];
		const [head, ...rest] = parts;
		if (head === '**') {
			if (depth > 4) return [];
			const subs = listDirs(dir);
			return [...expand(dir, rest, depth), ...subs.flatMap((d) => expand(d, parts, depth + 1))];
		}
		if (head!.includes('*')) {
			const re = new RegExp(`^${head!.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
			return listDirs(dir).filter((d) => re.test(d.slice(dir.length + 1))).flatMap((d) => expand(d, rest, depth));
		}
		return expand(join(dir, head!), rest, depth);
	};
	for (const g of globs) {
		if (g.startsWith('!')) continue;
		for (const dir of expand(root, g.replace(/^\.\//, '').replace(/\/$/, '').split('/'), 0)) {
			if (skip.some((s) => dir === s || dir.startsWith(`${s}/`))) continue;
			const name = readJson(join(dir, 'package.json'))?.name;
			if (typeof name === 'string' && !out.has(name)) out.set(name, dir);
		}
	}
	return out;
}

function listDirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
			.map((e) => join(dir, e.name));
	} catch {
		return [];
	}
}

/** The targets an `exports` value names, the source-like conditions first */
function targetsOf(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value)) return value.flatMap(targetsOf);
	if (!value || typeof value !== 'object') return [];
	const entries = Object.entries(value as Record<string, unknown>);
	const rank = (k: string) => (CONDITIONS.includes(k) ? CONDITIONS.indexOf(k) : CONDITIONS.length);
	return entries.sort((a, b) => rank(a[0]) - rank(b[0])).flatMap(([, v]) => targetsOf(v));
}

/** A package's file: `dist/x.js` read from `src/x.ts` when that is there, as a workspace's packages are often unbuilt */
function packageFile(dir: string, target: string): string | undefined {
	const path = resolve(dir, target);
	const src = path.replace(/([/\\])(?:dist|build|lib|out)([/\\])/, '$1src$2').replace(DECLARATION, '.ts');
	return (src !== path ? asModule(src) : undefined) ?? asModule(path);
}

function fromPackage(dir: string, sub: string): string | undefined {
	const pkg = readJson(join(dir, 'package.json')) ?? {};
	let exp = pkg.exports;
	if (exp !== undefined) {
		if (typeof exp === 'string' || Array.isArray(exp) || !Object.keys(exp).some((k) => k.startsWith('.'))) {
			exp = { '.': exp };
		}
		const hit = matchPattern(Object.keys(exp), sub ? `./${sub}` : '.');
		if (!hit) return undefined; // not exported: not importable
		for (const t of targetsOf(exp[hit.key])) {
			const file = packageFile(dir, t.replaceAll('*', hit.star));
			if (file) return file;
		}
		return undefined;
	}
	if (sub) return packageFile(dir, sub);
	for (const field of ['source', 'module', 'main', 'types', 'typings']) {
		const file = typeof pkg[field] === 'string' ? packageFile(dir, pkg[field]) : undefined;
		if (file) return file;
	}
	return asModule(join(dir, 'index')) ?? asModule(join(dir, 'src', 'index'));
}

type Config = { baseUrl?: string; paths?: { dir: string; map: Record<string, string[]> } };

export function createResolver(): Resolve {
	const configs = new Map<string, Config>(); // by folder: the nearest tsconfig's
	const workspaces = new Map<string, Map<string, string> | undefined>(); // by folder: the workspace it is in
	const cache = new Map<string, string | undefined>();

	/** the packages of the workspace a folder is in: the nearest folder up with `workspaces` or a pnpm-workspace.yaml */
	const workspaceOf = (dir: string): Map<string, string> | undefined => {
		if (workspaces.has(dir)) return workspaces.get(dir);
		const pkg = readJson(join(dir, 'package.json'));
		const here = pkg?.workspaces || isFile(join(dir, 'pnpm-workspace.yaml')) ? workspacePackages(dir) : undefined;
		const parent = dirname(dir);
		const out = here ?? (parent === dir ? undefined : workspaceOf(parent));
		workspaces.set(dir, out);
		return out;
	};

	/** a package from the workspace, or (for a tsconfig's `extends` alone) from node_modules */
	const packageDir = (from: string, name: string, registry: boolean): string | undefined => {
		const own = workspaceOf(from)?.get(name);
		if (own || !registry) return own;
		for (let dir = from;; dir = dirname(dir)) {
			const p = join(dir, 'node_modules', name);
			if (isDir(p)) return p;
			if (dirname(dir) === dir) return undefined;
		}
	};

	const extendsFile = (spec: string, dir: string): string | undefined => {
		const withJson = (p: string) => (isFile(p) ? p : isFile(`${p}.json`) ? `${p}.json` : undefined);
		if (spec.startsWith('.') || isAbsolute(spec)) return withJson(resolve(dir, spec));
		const pkg = splitPackage(spec);
		const pdir = pkg && packageDir(dir, pkg.name, true);
		if (!pdir) return undefined;
		if (pkg.sub) return withJson(join(pdir, pkg.sub));
		const field = readJson(join(pdir, 'package.json'))?.tsconfig;
		return withJson(join(pdir, typeof field === 'string' ? field : 'tsconfig.json'));
	};

	const loadConfig = (file: string, seen: Set<string>): Config => {
		if (seen.has(file)) return {};
		seen.add(file);
		const json = readJson(file);
		if (!json || typeof json !== 'object') return {};
		const out: Config = {};
		const ext = Array.isArray(json.extends) ? json.extends : json.extends ? [json.extends] : [];
		for (const e of ext) {
			const f = typeof e === 'string' ? extendsFile(e, dirname(file)) : undefined;
			if (f) Object.assign(out, loadConfig(f, seen));
		}
		const co = json.compilerOptions ?? {};
		if (typeof co.baseUrl === 'string') out.baseUrl = resolve(dirname(file), co.baseUrl);
		if (co.paths && typeof co.paths === 'object') out.paths = { dir: dirname(file), map: co.paths };
		return out;
	};

	const configOf = (dir: string): Config => {
		const known = configs.get(dir);
		if (known) return known;
		const file = ['tsconfig.json', 'jsconfig.json'].map((n) => join(dir, n)).find(isFile);
		const parent = dirname(dir);
		const out = file ? loadConfig(file, new Set()) : parent === dir ? {} : configOf(parent);
		configs.set(dir, out);
		return out;
	};

	const resolveUncached = (dir: string, spec: string): string | undefined => {
		if (spec.startsWith('.') || isAbsolute(spec)) return asModule(resolve(dir, spec));
		if (/^[a-z]+:/i.test(spec)) return undefined; // node:fs, bun:test, https:
		const cfg = configOf(dir);
		if (cfg.paths) {
			const hit = matchPattern(Object.keys(cfg.paths.map), spec);
			if (hit) {
				// relative to baseUrl when there is one, else to the tsconfig that has `paths`
				const base = cfg.baseUrl ?? cfg.paths.dir;
				for (const t of cfg.paths.map[hit.key] ?? []) {
					const file = typeof t === 'string' ? asModule(resolve(base, t.replaceAll('*', hit.star))) : undefined;
					if (file) return file;
				}
			}
		}
		if (cfg.baseUrl) {
			const file = asModule(resolve(cfg.baseUrl, spec));
			if (file) return file;
		}
		const pkg = splitPackage(spec);
		const pdir = pkg && packageDir(dir, pkg.name, false);
		return pdir ? fromPackage(pdir, pkg.sub) : undefined;
	};

	return (from, spec) => {
		const dir = dirname(from);
		const key = `${dir}\0${spec}`;
		if (!cache.has(key)) cache.set(key, resolveUncached(dir, spec));
		return cache.get(key);
	};
}
