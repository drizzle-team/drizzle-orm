// The app's entry points and what each one does against the database: its flow of queries and calls in the order
// they run, the middleware that runs before it, its round trips, and the round-trip findings in the code it runs.
// The data of the visualiser.
//
// An entry point is found, not listed: a function of the app that reaches the database, that no function of the app
// calls, and that no flow takes in as its own (a transaction's callback, one run per item). Something outside the
// app calls it: a framework, a queue, a test. What it is, is then read from how it is handed over:
//   - HTTP: `app.get('/path', handler)` and the other verbs (Hono, Express, Fastify, Koa routers), Hono's
//     `app.openapi(createRoute({ method, path }), handler)`, under the prefixes `.route('/x', router)` and
//     `.use('/x', router)` mount them at; Next.js `app/**/route.ts` exports (GET, POST, …);
//   - tRPC: `createTRPCRouter({ name: procedure.query(fn) })` (or `router({…})`), nested routers by their key;
//   - MCP: `server.registerTool('name', config, handler)`, `server.tool('name', …, handler)`;
//   - jobs: trigger.dev `task({ id, run })` / `schemaTask(…)`, BullMQ `new Worker('queue', handler)`, and a class
//     extending a *Processor / *Worker / *Job with a `process` (or `handle`, `run`, `execute`) method;
//   - middleware: a function that runs before routes (`app.use(mw)`, a route's `middleware: […]`, a tRPC
//     procedure's `.use(mw)`): shown before each route it runs for, and on its own;
//   - other: handed to any other call outside the app (`bot.onMessage(fn)`, `trpcServer({ createContext })`), named by
//     that call;
//   - script: a function of a scripts/ or bin/ file (or seed, migrate) that nothing calls: run by hand;
//   - not called: reached by nothing in the code scanned (unused, or called from code outside it).
import { relative } from 'node:path';
import { loadParser, type N, parseSource, type Source, walkAll } from './ast';
import { sourceFiles } from './files';
import { importedFrom } from './index';
import { createResolver, type Resolve } from './resolve';
import { type Finding, type FlowFn, type FlowTrips, program } from './roundtrips';

export type EntryKind = 'http' | 'trpc' | 'mcp' | 'job' | 'middleware' | 'other' | 'script' | 'uncalled';
export type Entry = {
	id: string;
	kind: EntryKind;
	/** GET, POST, …, or query / mutation for tRPC */
	method?: string;
	/** the route, the procedure's dotted path, the tool's or job's name, or how it is handed over */
	name: string;
	at: string;
	/** the handler's flow: `fns[fn]` */
	fn: string;
	/** the middleware that runs before it and reaches the database, in order: `fns[id]` */
	before: string[];
	/** the handler's and its middleware's, on the path that makes the most */
	trips: FlowTrips;
	/** the same when every cache it checks has the value: only when fewer */
	hit?: FlowTrips;
	/** indexes into `findings`: those in the code the entry runs */
	findings: number[];
	/** round trips the findings would save, at most (the counted ones) */
	saves: number;
	/** middleware: the routes it runs before */
	routes?: number;
};
export type FlowReport = {
	root: string;
	files: number;
	entries: Entry[];
	fns: Record<string, FlowFn>;
	findings: Finding[];
	notes: string[];
};

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head']);
const NEXT_VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const JOB_CLASS = /(Processor|Worker|Job|Consumer|Handler|Task)$/;
const JOB_METHODS = new Set(['process', 'handle', 'run', 'execute', 'perform']);
const TEST_FILE = /(?:\.(?:test|spec|e2e)\.[cm]?[jt]sx?$)|(?:^|[/\\])(?:__tests__|tests?)[/\\]/;
const SCRIPT = /(?:^|[/\\])(?:scripts?|bin|seeds?)[/\\]|(?:^|[/\\])(?:seed|migrate)\.[cm]?[jt]s$/;
const isFn = (n: N) => /Function/.test(n?.type ?? '');

const text = (n: N): string | undefined =>
	n?.type === 'Literal' && typeof n.value === 'string'
		? n.value
		: n?.type === 'TemplateLiteral' && n.expressions.length === 0
		? n.quasis[0]?.value.cooked
		: undefined;
const keyOf = (
	p: N,
): string | undefined => (p?.type === 'Property' && !p.computed ? p.key.name ?? p.key.value : undefined);
const prop = (obj: N, name: string): N =>
	obj?.type === 'ObjectExpression' ? obj.properties.find((p: N) => keyOf(p) === name)?.value : undefined;
const joinPath = (a: string, b: string) => {
	const s = `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
	return s.length > 1 ? s.replace(/\/+$/, '') || '/' : s;
};
const sliceOf = (mod: Source, n: N, max = 60) => {
	const s = mod.text.slice(n.start, n.end).replaceAll(/\s+/g, ' ');
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

type Fn = { node: N; path: string; name: string };
type FnAt = (path: string, n: N) => Fn | undefined;

export async function scanFlows(opts: { root: string }): Promise<FlowReport> {
	const root = opts.root;
	const report: FlowReport = { root, files: 0, entries: [], fns: {}, findings: [], notes: [] };
	const parse = await loadParser();
	if (!parse) {
		report.notes.push("The scan needs the 'oxc-parser' package: npm i -D oxc-parser");
		return report;
	}
	const sources: Source[] = [];
	for (const f of sourceFiles(root).files) {
		const s = parseSource(parse, f, root);
		if (s) sources.push(s);
	}
	report.files = sources.length;
	const resolveImport = createResolver();
	const context = importedFrom(sources, resolveImport, (path) => {
		const s = parseSource(parse, path, root);
		if (s) s.context = true;
		return s;
	});
	const all = [...sources, ...context.sources];
	const p = program(all, resolveImport, { all: true });
	report.findings = p.findings;
	const app = sources.filter((s) => !TEST_FILE.test(s.file));

	// every function of the app, and its flow: what calls what
	const names = new Map<N, { mod: Source; name: string }>();
	for (const mod of app) {
		walkAll(mod.ast, (n: N, parent: N) => {
			if (!isFn(n) || !n.body) return;
			const name = n.id?.name
				?? (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier'
					? parent.id.name
					: parent?.type === 'MethodDefinition' || parent?.type === 'Property'
					? parent.key?.name ?? parent.key?.value
					: undefined)
				?? '(anonymous)';
			names.set(n, { mod, name });
		});
	}
	for (const [node, { mod, name }] of names) p.flow(node, mod.path, name);
	const fns = p.fns();
	const called = new Set<string>();
	const walkFlow = (nodes: FlowFn['body'], visit: (id: string) => void) => {
		for (const x of nodes) {
			if (x.t === 'call') visit(x.fn);
			if (x.t === 'if') {
				walkFlow(x.then, visit);
				walkFlow(x.else, visit);
			}
			if (x.t === 'loop' || x.t === 'tx' || x.t === 'callback' || x.t === 'background') walkFlow(x.body, visit);
			if (x.t === 'parallel') { for (const it of x.items) walkFlow(it, visit); }
		}
	};
	for (const f of fns.values()) walkFlow(f.body, (id) => called.add(id));
	const inlined = p.inlined();
	const trips = (f: FlowFn | undefined) => !!f && (f.trips.n > 0 || f.trips.perItem > 0);

	const found = findEntries(app, all, resolveImport, p.fnAt);
	const labelled = new Map<N, Found>();
	for (const e of found) if (!labelled.has(e.node)) labelled.set(e.node, e);
	// middleware: the functions that run before some route, and how many routes each runs for
	const middleware = new Map<N, { fn: Fn; routes: number }>();
	for (const e of found) {
		for (const b of e.before) {
			const m = middleware.get(b.node) ?? { fn: b, routes: 0 };
			m.routes++;
			middleware.set(b.node, m);
		}
	}
	const flowOfFn = (fn: Fn) => {
		const f = p.flowAt(fn.node) ?? p.flow(fn.node, fn.path, fn.name);
		// an inline middleware or handler: named by how it is registered
		if (f && f.name === '(anonymous)' && fn.name !== '(anonymous)') f.name = fn.name;
		return f;
	};

	// the call outside the app a function is handed to, and the name it gets there
	const handed = handedOver(app, p.fnAt);
	const modOf = new Map(all.map((s) => [s.path, s]));
	const entries: Array<
		{ kind: EntryKind; method?: string; name: string; at: string; fn: FlowFn; before: FlowFn[]; routes?: number }
	> = [];
	for (const e of found) {
		const f = flowOfFn(e);
		const before = e.before.map(flowOfFn).filter((x): x is FlowFn => trips(x));
		if (!trips(f) && !before.length) continue;
		entries.push({ kind: e.kind, method: e.method, name: e.name, at: e.at, fn: f!, before });
	}
	for (const [node, { mod, name }] of names) {
		if (labelled.has(node) || inlined.has(node)) continue;
		const f = p.flowAt(node);
		if (!trips(f) || called.has(f!.id)) continue;
		const at = `${mod.file}:${mod.lineAt(node.start)}`;
		const mw = middleware.get(node);
		if (mw) {
			entries.push({ kind: 'middleware', name: mw.fn.name, at, fn: f!, before: [], routes: mw.routes });
			continue;
		}
		const h = handed.get(node);
		if (h) entries.push({ kind: 'other', name: name === '(anonymous)' ? h : `${h} → ${name}`, at, fn: f!, before: [] });
		else entries.push({ kind: SCRIPT.test(mod.file) ? 'script' : 'uncalled', name, at, fn: f!, before: [] });
	}
	// middleware that reaches the database, even when an entry point above already shows it
	for (const { fn, routes } of middleware.values()) {
		const f = flowOfFn(fn);
		if (!trips(f) || entries.some((e) => e.kind === 'middleware' && e.fn === f)) continue;
		const mod = modOf.get(fn.path);
		entries.push({
			kind: 'middleware',
			name: fn.name,
			at: mod ? `${mod.file}:${mod.lineAt(fn.node.start)}` : f!.file,
			fn: f!,
			before: [],
			routes,
		});
	}

	// the findings in the code an entry runs: in its handler, its middleware, or a function their flows call
	const reach = new Map<string, Set<string>>();
	const reached = (id: string): Set<string> => {
		const known = reach.get(id);
		if (known) return known;
		const out = new Set<string>([id]);
		reach.set(id, out);
		walkFlow(fns.get(id)?.body ?? [], (c) => {
			for (const r of reached(c)) out.add(r);
		});
		return out;
	};
	const numeric = (s: string) => (/^\d+$/.test(s) ? Number(s) : undefined);
	for (const e of entries) {
		const ids = new Set([e.fn.id, ...e.before.map((b) => b.id)].flatMap((id) => [...reached(id)]));
		const ranges = [...ids].map((id) => fns.get(id)!).filter(Boolean);
		const entry: Entry = {
			id: `${e.kind} ${e.method ?? ''} ${e.name} ${e.at}`,
			kind: e.kind,
			method: e.method,
			name: e.name,
			at: e.at,
			fn: e.fn.id,
			before: e.before.map((b) => b.id),
			trips: [...e.before, e.fn].reduce((t, f) => ({ n: t.n + f.trips.n, perItem: t.perItem + f.trips.perItem }), {
				n: 0,
				perItem: 0,
			}),
			findings: [],
			saves: 0,
			routes: e.routes,
		};
		const hit = [...e.before, e.fn].reduce(
			(t, f) => ({ n: t.n + (f.hit ?? f.trips).n, perItem: t.perItem + (f.hit ?? f.trips).perItem }),
			{ n: 0, perItem: 0 },
		);
		if (hit.n !== entry.trips.n || hit.perItem !== entry.trips.perItem) entry.hit = hit;
		report.findings.forEach((f, i) => {
			const cut = f.at.lastIndexOf(':');
			const file = f.at.slice(0, cut);
			const line = Number(f.at.slice(cut + 1));
			if (!ranges.some((r) => r.file === file && r.line <= line && line <= r.end)) return;
			entry.findings.push(i);
			const now = numeric(f.trips.now);
			const possible = numeric(f.trips.possible);
			if (now !== undefined && possible !== undefined) entry.saves += now - possible;
		});
		report.entries.push(entry);
	}
	// the flows an entry shows: its own, its middleware's, and what they call
	const shown = new Set(report.entries.flatMap((e) => [e.fn, ...e.before]).flatMap((id) => [...reached(id)]));
	for (const id of shown) report.fns[id] = fns.get(id)!;
	report.entries.sort((a, b) =>
		b.trips.perItem - a.trips.perItem || b.trips.n - a.trips.n || a.name.localeCompare(b.name, 'en')
	);
	// a db made with another driver than drizzle's own: the advice is for drizzle's, which the app should switch to
	for (const f of report.findings) {
		if (f.rule === 'roundtrip.driver') report.notes.push(`${f.at}: ${f.why}. ${f.do?.[0]?.code ?? ''}`);
	}
	if (context.sources.length) {
		report.notes.push(
			`${context.sources.length} file(s) outside ${
				relative(process.cwd(), root) || '.'
			} were read for what the code imports`,
		);
	}
	return report;
}

/** For the functions of the app handed to a call outside it, that call's name: `bot.onNewMention(…)`,
 *  `registerResource('invoices')`, `trpcServer({ createContext })`. A wrapper of the app's own
 *  (`withErrorHandling(fn)`) is looked through */
function handedOver(modules: Source[], fnAt: FnAt): Map<N, string> {
	const out = new Map<N, string>();
	for (const mod of modules) {
		const parents = new Map<N, N>();
		walkAll(mod.ast, (n: N, parent: N) => void (parent && parents.set(n, parent)));
		const nameOf = (start: N): string | undefined => {
			let key: string | undefined;
			let cur = start;
			for (let up = parents.get(cur); up; cur = up, up = parents.get(up)) {
				if (isFn(up)) return undefined; // defined in a function, and not handed over on the way
				if (up.type === 'Property' && up.value === cur) key ??= keyOf(up);
				if ((up.type === 'CallExpression' || up.type === 'NewExpression') && up.callee !== cur) {
					if (up.type === 'CallExpression' && fnAt(mod.path, up.callee)) continue; // the app's own wrapper
					const callee = sliceOf(mod, up.callee, 40);
					const literal = up.arguments.map(text).find((x: string | undefined) => x !== undefined);
					const args = literal !== undefined ? `'${literal}'` : key ? `{ ${key} }` : '…';
					return `${up.type === 'NewExpression' ? 'new ' : ''}${callee}(${args})`;
				}
			}
			return undefined;
		};
		walkAll(mod.ast, (n: N, parent: N) => {
			if (isFn(n) && n.body && !n.id && parent?.type !== 'VariableDeclarator') {
				const name = nameOf(n);
				if (name) out.set(n, name);
				return;
			}
			// a named function, passed by its name: not as the callee
			if (n.type !== 'Identifier' || !parent || (parent.type === 'CallExpression' && parent.callee === n)) return;
			if (parent.type === 'MemberExpression' && parent.property === n) return;
			const fn = fnAt(mod.path, n);
			if (!fn || out.has(fn.node)) return;
			const name = nameOf(n);
			if (name) out.set(fn.node, name);
		});
	}
	return out;
}

type Found = Fn & { kind: EntryKind; method?: string; at: string; before: Fn[] };

/** The entry points of the modules that match a framework's pattern, with their handlers and middleware. `all`: the
 *  modules to read names from (the app's and the ones it imports) */
export function findEntries(modules: Source[], all: Source[], resolveImport: Resolve, fnAt: FnAt): Found[] {
	const out: Found[] = [];
	const byPath = new Map(all.map((m) => [m.path, m]));
	const at = (mod: Source, n: N) => `${mod.file}:${mod.lineAt(n.start)}`;
	/** the handler an argument is: a function, a named one, or the function a wrapper takes (`withAuth(async () => …)`) */
	const handlerOf = (mod: Source, n: N, depth = 0): Fn | undefined => {
		if (!n || depth > 3) return undefined;
		if (isFn(n)) return { node: n, path: mod.path, name: '(anonymous)' };
		if (n.type === 'Identifier' || n.type === 'MemberExpression') return fnAt(mod.path, n);
		if (n.type === 'CallExpression') {
			for (const a of [...n.arguments].reverse()) {
				const h = handlerOf(mod, a, depth + 1);
				if (h) return h;
			}
		}
		return undefined;
	};
	const constantsCache = new Map<string, Map<string, N>>();
	const constants = (mod: Source) => {
		const known = constantsCache.get(mod.path);
		if (known) return known;
		const c = new Map<string, N>();
		for (const st of mod.ast.body) {
			const d = st.type === 'ExportNamedDeclaration' ? st.declaration : st;
			if (d?.type !== 'VariableDeclaration') continue;
			for (const x of d.declarations) if (x.id.type === 'Identifier' && x.init) c.set(x.id.name, x.init);
		}
		constantsCache.set(mod.path, c);
		return c;
	};
	const importOf = (mod: Source, local: string): { path: string; name: string } | undefined => {
		for (const st of mod.ast.body) {
			if (st.type !== 'ImportDeclaration') continue;
			const s = st.specifiers.find((x: N) => x.local.name === local);
			if (!s) continue;
			const path = resolveImport(mod.path, st.source.value);
			if (!path) return undefined;
			return {
				path,
				name: s.type === 'ImportDefaultSpecifier'
					? 'default'
					: s.type === 'ImportNamespaceSpecifier'
					? '*'
					: s.imported.name ?? s.imported.value,
			};
		}
		return undefined;
	};
	/** what a name holds: a module constant of its own, or an imported one */
	const valueOf = (mod: Source, name: string, depth = 0): { mod: Source; value: N; name: string } | undefined => {
		const local = constants(mod).get(name);
		if (local) return { mod, value: local, name };
		const imp = depth < 4 ? importOf(mod, name) : undefined;
		const target = imp && byPath.get(imp.path);
		return target && imp!.name !== '*' ? valueOf(target, imp!.name, depth + 1) : undefined;
	};

	/** the middleware functions an expression names: a function, a list, a spread, a `t.middleware(fn)`, or what a
	 *  factory (`withRequiredScope('x')`) returns */
	const middlewareOf = (mod: Source, n: N, depth = 0): Fn[] => {
		if (!n || depth > 5) return [];
		if (isFn(n)) return [{ node: n, path: mod.path, name: '(middleware)' }];
		if (n.type === 'SpreadElement') return middlewareOf(mod, n.argument, depth + 1);
		if (n.type === 'ArrayExpression') return n.elements.flatMap((e: N) => middlewareOf(mod, e, depth + 1));
		if (n.type === 'Identifier') {
			const fn = fnAt(mod.path, n);
			if (fn) return [fn];
			const v = valueOf(mod, n.name);
			if (!v) return [];
			// `const withX = t.middleware(async (opts) => …)`: the middleware is withX; a list keeps its items' names
			const fns = middlewareOf(v.mod, v.value, depth + 1);
			return v.value.type === 'ArrayExpression' ? fns : fns.map((m) => ({ ...m, name: v.name }));
		}
		if (n.type === 'CallExpression') {
			const factory = fnAt(mod.path, n.callee);
			const fmod = factory && byPath.get(factory.path);
			if (factory && fmod) {
				// what the factory returns: `return async (c, next) => …`, or `(scope) => async (c, next) => …`
				const body = factory.node.body;
				let ret: N = body.type === 'BlockStatement' ? undefined : body;
				if (!ret) {
					walkAll(body, (x: N) => {
						if (ret) return false;
						if (isFn(x) && x !== body) return false;
						if (x.type === 'ReturnStatement' && isFn(x.argument)) ret = x.argument;
					});
				}
				const name = `${factory.name}(${n.arguments.map((a: N) => sliceOf(mod, a, 30)).join(', ')})`;
				if (isFn(ret)) return [{ node: ret, path: factory.path, name }];
			}
			const h = handlerOf(mod, n);
			return h ? [{ ...h, name: h.name === '(anonymous)' ? sliceOf(mod, n.callee, 40) : h.name }] : [];
		}
		return [];
	};

	// HTTP: where each module's router is mounted, with the middleware registered before the mount
	type Use = { obj: string; start: number; path?: string; fns: Fn[] };
	const uses = new Map<string, Use[]>(); // module → its .use() calls
	const mounts = new Map<string, Array<{ from: Source; obj: string; start: number; prefix: string }>>();
	const objOf = (callee: N): string | undefined =>
		callee.type === 'MemberExpression' && callee.object.type === 'Identifier' ? callee.object.name : undefined;
	for (const mod of modules) {
		const list: Use[] = [];
		walkAll(mod.ast, (n: N) => {
			if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return;
			const member = n.callee.property.name;
			const obj = objOf(n.callee);
			if (!obj) return;
			const prefix = text(n.arguments[0]);
			const router = n.arguments[1];
			if (
				(member === 'route' || member === 'use' || member === 'register') && prefix !== undefined
				&& router?.type === 'Identifier'
			) {
				const target = importOf(mod, router.name)?.path;
				if (target && !fnAt(mod.path, router)) {
					const m = mounts.get(target) ?? [];
					m.push({ from: mod, obj, start: n.start, prefix });
					mounts.set(target, m);
					return;
				}
			}
			if (member === 'use') {
				const args = prefix !== undefined ? n.arguments.slice(1) : n.arguments;
				const fns = args.flatMap((a: N) => middlewareOf(mod, a)).map((f: Fn) =>
					f.name === '(middleware)' ? { ...f, name: `${obj}.use(${prefix !== undefined ? `'${prefix}'` : ''})` } : f
				);
				if (fns.length) list.push({ obj, start: n.start, path: prefix, fns });
			}
		});
		uses.set(mod.path, list);
	}
	// `/mcp/*` covers `/mcp` too, as Hono matches it
	const matches = (pattern: string | undefined, path: string) => {
		if (!pattern) return true;
		const re = pattern.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\/\*$/, '(?:/.*)?').replaceAll('*', '.*');
		return new RegExp(`^${re}$`).test(path);
	};
	const prefixOf = (path: string, seen = new Set<string>()): string => {
		if (seen.has(path)) return '';
		seen.add(path);
		const m = mounts.get(path)?.[0];
		return m ? joinPath(prefixOf(m.from.path, seen), m.prefix) : '';
	};
	/** the middleware before a route registered on `obj` at `start` in a module, with its mounts' */
	const httpBefore = (mod: Source, obj: string, start: number, route: string, seen = new Set<string>()): Fn[] => {
		if (seen.has(mod.path)) return [];
		seen.add(mod.path);
		const m = mounts.get(mod.path)?.[0];
		const outer = m ? httpBefore(m.from, m.obj, m.start, route, seen) : [];
		const own = (uses.get(mod.path) ?? []).filter((u) =>
			u.obj === obj && u.start < start && matches(u.path && joinPath(prefixOf(mod.path), u.path), route)
		);
		return [...outer, ...own.flatMap((u) => u.fns)];
	};

	// tRPC: routers by (module, variable), and where each is nested
	type Router = { mod: Source; name: string; obj: N };
	const routers: Router[] = [];
	const parentOf = new Map<string, { router: string; key: string }>();
	const routerKey = (path: string, name: string) => `${path}#${name}`;
	const isRouterCall = (n: N) =>
		n?.type === 'CallExpression' && n.arguments[0]?.type === 'ObjectExpression'
		&& /(?:^|\.)(?:createTRPCRouter|router|createRouter|mergeRouters)$/i.test(
			n.callee.type === 'Identifier'
				? n.callee.name
				: n.callee.type === 'MemberExpression'
				? `x.${n.callee.property.name}`
				: '',
		);
	for (const mod of modules) {
		for (const [name, init] of constants(mod)) {
			if (isRouterCall(init)) routers.push({ mod, name, obj: init.arguments[0] });
		}
	}
	for (const r of routers) {
		for (const p of r.obj.properties) {
			if (p.type !== 'Property' || p.value.type !== 'Identifier') continue;
			const imp = importOf(r.mod, p.value.name);
			const child = imp ? routerKey(imp.path, imp.name) : routerKey(r.mod.path, p.value.name);
			parentOf.set(child, { router: routerKey(r.mod.path, r.name), key: keyOf(p)! });
		}
	}
	const procPath = (r: Router): string[] => {
		const path: string[] = [];
		const seen = new Set<string>();
		let parent = parentOf.get(routerKey(r.mod.path, r.name));
		while (parent && !seen.has(parent.router)) {
			seen.add(parent.router);
			path.unshift(parent.key);
			parent = parentOf.get(parent.router);
		}
		return path;
	};
	/** a procedure's middleware: the `.use(mw)` calls of its chain and of the procedure it builds on */
	const procBefore = (mod: Source, n: N, depth = 0): Fn[] => {
		if (!n || depth > 6) return [];
		const own: Fn[][] = [];
		let cur = n;
		while (cur?.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
			if (cur.callee.property.name === 'use') own.unshift(cur.arguments.flatMap((a: N) => middlewareOf(mod, a)));
			cur = cur.callee.object;
		}
		const base = cur?.type === 'Identifier' ? valueOf(mod, cur.name) : undefined;
		return [...(base ? procBefore(base.mod, base.value, depth + 1) : []), ...own.flat()];
	};
	const procedures = (r: Router, base: string[]) => {
		for (const p of r.obj.properties) {
			if (p.type !== 'Property') continue;
			// blocklist: createTRPCRouter({ … }), nested in place
			if (isRouterCall(p.value)) {
				procedures({ ...r, obj: p.value.arguments[0] }, [...base, keyOf(p)!]);
				continue;
			}
			let call = p.value;
			while (call?.type === 'CallExpression' && call.callee.type === 'MemberExpression') {
				const method = call.callee.property.name;
				if (method === 'query' || method === 'mutation' || method === 'subscription') {
					const h = handlerOf(r.mod, call.arguments[0]);
					if (h) {
						out.push({
							...h,
							kind: 'trpc',
							method,
							name: [...base, keyOf(p)].join('.'),
							at: at(r.mod, p),
							before: procBefore(r.mod, call.callee.object),
						});
					}
					break;
				}
				call = call.callee.object;
			}
		}
	};
	for (const r of routers) procedures(r, procPath(r));

	for (const mod of modules) {
		const consts = constants(mod);
		walkAll(mod.ast, (n: N) => {
			if (n.type === 'NewExpression' && n.callee.name === 'Worker') {
				// new Worker('queue', handler)
				const name = text(n.arguments[0]);
				const h = name ? handlerOf(mod, n.arguments[1]) : undefined;
				if (name && h) out.push({ ...h, kind: 'job', name, at: at(mod, n), before: [] });
				return;
			}
			if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.superClass && n.id) {
				// class XProcessor extends BaseProcessor { async process(job) { … } }
				const sup = n.superClass.type === 'Identifier' ? n.superClass.name : n.superClass.property?.name ?? '';
				if (!JOB_CLASS.test(sup) && !JOB_CLASS.test(n.id.name)) return;
				const method = n.body.body.find((x: N) =>
					x.type === 'MethodDefinition' && JOB_METHODS.has(x.key.name) && x.value?.body
				);
				if (method) {
					out.push({ node: method.value, path: mod.path, name: n.id.name, kind: 'job', at: at(mod, n), before: [] });
				}
				return;
			}
			if (n.type !== 'CallExpression') return;
			const callee = n.callee;
			const member = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : undefined;
			const fnName = callee.type === 'Identifier' ? callee.name : member;
			const obj = member ? objOf(callee) : undefined;
			// app.get('/path', …handlers)
			if (member && VERBS.has(member) && n.arguments.length >= 2) {
				const path = text(n.arguments[0]);
				if (path !== undefined && /^[/*]/.test(path)) {
					const h = handlerOf(mod, n.arguments[n.arguments.length - 1]);
					const name = joinPath(prefixOf(mod.path), path);
					const inline = n.arguments.slice(1, -1).flatMap((a: N) => middlewareOf(mod, a));
					if (h) {
						out.push({
							...h,
							kind: 'http',
							method: member.toUpperCase(),
							name,
							at: at(mod, n),
							before: [...(obj ? httpBefore(mod, obj, n.start, name) : []), ...inline],
						});
					}
					return;
				}
			}
			// app.openapi(createRoute({ method, path, middleware }), handler)
			if (member === 'openapi' && n.arguments.length >= 2) {
				let route = n.arguments[0];
				if (route?.type === 'Identifier') route = consts.get(route.name);
				const cfg = route?.type === 'CallExpression' ? route.arguments[0] : route;
				const method = text(prop(cfg, 'method'));
				const path = text(prop(cfg, 'path'));
				const h = handlerOf(mod, n.arguments[1]);
				if (method && path !== undefined && h) {
					const name = joinPath(prefixOf(mod.path), path.replaceAll(/\{(\w+)\}/g, ':$1'));
					out.push({
						...h,
						kind: 'http',
						method: method.toUpperCase(),
						name,
						at: at(mod, n),
						before: [
							...(obj ? httpBefore(mod, obj, n.start, name) : []),
							...middlewareOf(mod, prop(cfg, 'middleware')),
						],
					});
				}
				return;
			}
			// server.registerTool('name', config, handler), server.tool('name', …, handler), registerAppTool(server, 'name',
			// …); server.registerResource('name', uri, …, handler)
			if (fnName && /^(?:register\w*Tool|tool|register\w*Resource|resource)$/.test(fnName) && n.arguments.length >= 2) {
				const name = n.arguments.map(text).find((x: string | undefined) => x !== undefined);
				const h = handlerOf(mod, n.arguments[n.arguments.length - 1]);
				const resource = /Resource$|^resource$/.test(fnName);
				if (name && h) {
					out.push({ ...h, kind: 'mcp', name: resource ? `resource ${name}` : name, at: at(mod, n), before: [] });
				}
				return;
			}
			// task({ id, run }), schemaTask({ id, run }), schedules.task({ id, run })
			if ((fnName === 'task' || fnName === 'schemaTask') && n.arguments[0]?.type === 'ObjectExpression') {
				const id = text(prop(n.arguments[0], 'id'));
				const h = handlerOf(mod, prop(n.arguments[0], 'run'));
				if (id && h) out.push({ ...h, kind: 'job', name: id, at: at(mod, n), before: [] });
			}
		});
		// Next.js: app/**/route.ts exports GET, POST, …
		const next = /(?:^|[/\\])app[/\\](.*?)[/\\]?route\.[cm]?[jt]sx?$/.exec(mod.file);
		if (next) {
			const path = `/${
				next[1]!.split(/[/\\]/).filter((s) => !/^\(.*\)$/.test(s)).map((s) => s.replace(/^\[(.+)\]$/, ':$1')).join('/')
			}`;
			for (const st of mod.ast.body) {
				const d = st.type === 'ExportNamedDeclaration' ? st.declaration : undefined;
				const decls: Array<[string, N]> = d?.type === 'FunctionDeclaration' && d.id
					? [[d.id.name, d]]
					: d?.type === 'VariableDeclaration'
					? d.declarations.map((x: N) => [x.id.name, x.init])
					: [];
				for (const [name, fn] of decls) {
					if (!NEXT_VERBS.has(name)) continue;
					const h = handlerOf(mod, fn);
					if (h) out.push({ ...h, kind: 'http', method: name, name: path, at: at(mod, st), before: [] });
				}
			}
		}
	}
	// one entry per handler, in case two rules saw it; a middleware once per route
	const seen = new Set<N>();
	return out.filter((e) => !seen.has(e.node) && (seen.add(e.node), true)).map((e) => {
		const once = new Set<N>();
		return { ...e, before: e.before.filter((b) => b.node !== e.node && !once.has(b.node) && (once.add(b.node), true)) };
	});
}
