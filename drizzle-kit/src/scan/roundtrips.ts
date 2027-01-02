// Round trips the code makes one after another when it needn't: read from the code, which a database can't see
// (it gets the queries one at a time and never knows the second one was ready all along).
//
// Per function, each block's statements in order: a statement that awaits a query (or a call of a function that
// does, in this module or another) is a step. A step depends on an earlier one when it reads a variable the earlier
// one's result flowed into. From that:
//   - steps that don't depend on each other wait for each other anyway: db.pipeline (or db.batch, all or none), with
//     the edits that make it when the change is mechanical;
//   - a step that only needs what the previous one returned: one statement (a data-modifying CTE);
//   - a read whose result decides a write to the same table: one conditional statement (and, outside a
//     transaction, a race);
//   - a query per item of a loop: one statement for all items, or a pipeline;
//   - a builder that is never awaited, returned or executed: drizzle builders are lazy, so it never runs.
// Where the choice depends on what the code means (atomic or not), the finding asks.
//
// The measured numbers in the advice come from the drizzle postgres driver's bench (bench/prebuild: cte-lab.ts,
// tx-cost-lab.ts, fanout-lab.ts), on PostgreSQL 14 with a 2 ms round trip where it says so.
import { chainOf as chain, isFn, type N, patternNames, short, type Source, walk, walkAll, walkAncestors } from './ast';
import { createResolver, type Resolve, withModules } from './resolve';

type Module = Source;

/** A change to a file that makes an action: `text` in place of `start`…`end` (character offsets) */
export type Edit = { path: string; start: number; end: number; text: string };
/** `edits`: the action as changes to the files, when it is mechanical: apply them all or none */
/** `at` and `name`: the function the action changes, when it is one (a helper to return its query) */
export type Action = { rule: string; code: string; note?: string; edits?: Edit[]; at?: string; name?: string };
export type Answer = { answer: string; because?: string; do: Action[]; then?: Question[] };
export type Question = { id: string; ask: string; answers: Answer[] };
export type Finding = {
	rule: string;
	at: string; // file:line of the first step
	steps: string[]; // file:line and the query, per step
	/** round trips now, and with the steps that don't depend on each other overlapped */
	trips: { now: string; possible: string };
	why: string;
	do?: Action[];
	question?: Question;
	/** why the suggestion is no mechanical change, when it is not */
	manual?: string;
	/** of its kind, round trips and steps' code: what a `// drizzle-ignore <kind>#<hash>` comment names (ignore.ts) */
	hash?: string;
	/** the hash of a drizzle-ignore comment for it that no longer matches: the code changed since it was left */
	ignoredAs?: string;
};

type Kind =
	| 'select'
	| 'insert'
	| 'update'
	| 'delete'
	| 'execute'
	| 'count'
	| 'relational'
	| 'multi'
	| 'bulk'
	| 'transaction'
	| 'call';
type Trips = { n: number; perItem: number };
type Step = {
	node: N;
	line: number;
	trips: Trips;
	kinds: Set<Kind>;
	reads: Set<string>;
	writes: Set<string>;
	queries: N[]; // builder expressions, for code sketches
	calls: string[]; // helper calls
	helpers: Array<{ node: N; name: string; mod: Module }>; // the functions those calls reach
	uses: Set<string>;
	defs: Set<string>;
	deps: Set<number>;
	conditional: boolean; // the step is an if: what it runs depends on its test
	exits: boolean; // an if whose branch ends in return or throw: the steps after it run only when it doesn't
	mayExit?: boolean; // an if that returns or throws on some of its ways, not all: the steps after it wait for it
	loop: boolean;
	tx: boolean; // a whole transaction
};

const ENTRY = new Set([
	'select',
	'selectDistinct',
	'selectDistinctOn',
	'insert',
	'update',
	'delete',
	'execute',
	'$count',
	'findFirst',
	'findMany',
	'batch',
	'pipeline',
	'parallel',
	'bulkInsert',
	'bulkUpdate',
	'transaction',
]);
/** drizzle-orm's drivers, as the paths a db is made from (`drizzle-orm/<driver>`) */
const DRIVERS = new Set([
	'aws-data-api/pg',
	'better-sqlite3',
	'bun-sql',
	'bun-sql/mysql',
	'bun-sql/postgres',
	'bun-sql/sqlite',
	'bun-sqlite',
	'cockroach',
	'd1',
	'durable-sqlite',
	'effect-d1',
	'effect-libsql',
	'effect-mysql2',
	'effect-pglite',
	'effect-postgres',
	'effect-sqlite-bun',
	'effect-sqlite-do',
	'effect-sqlite-node',
	'effect-sqlite-wasm',
	'expo-sqlite',
	'expo-sqlite/async',
	'libsql',
	'mysql-proxy',
	'mysql2',
	'neon-http',
	'neon-serverless',
	'netlify-db',
	'node-mssql',
	'node-postgres',
	'node-postgres/dsql',
	'node-sqlite',
	'op-sqlite',
	'pg-proxy',
	'pglite',
	'planetscale-serverless',
	'postgres',
	'postgres-js',
	'postgres-js/dsql',
	'postgres/aurora',
	'postgres/effect',
	'postgres/effect/aurora',
	'postgres/effect/http',
	'postgres/effect/neon-http',
	'postgres/http',
	'postgres/neon-http',
	'singlestore',
	'singlestore-proxy',
	'sql-js',
	'sqlite-cloud',
	'sqlite-proxy',
	'tidb-serverless',
	'tursodatabase-serverless',
	'tursodatabase-sync',
	'vercel-postgres',
]);
/** the drivers whose db has bulkInsert / bulkUpdate: drizzle-orm/postgres's own connection, not its http ones */
const BULK_DRIVERS = new Set(['postgres', 'postgres/effect']);
/** the findings about one step and one it needs: true on any path through the code that runs both */
const PAIRS = new Set(['roundtrip.check-then-act', 'roundtrip.dependent', 'roundtrip.write-then-read']);
/** the tables of a write whose SQL the scan can't read (db.execute): any */
const ANY_TABLE = '*';
/** a test's round trips are the test's own business: not reported */
const TEST_FILE = /(?:\.(?:test|spec|e2e)\.[cm]?[jt]sx?$)|(?:^|[/\\])(?:__tests__|tests?)[/\\]/;
const LOOPS = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement', 'DoWhileStatement']);
const fmt = (t: Trips) => (t.perItem ? `${t.n ? `${t.n} + ` : ''}${t.perItem} per item` : `${t.n}`);
const add = (a: Trips, b: Trips): Trips => ({ n: a.n + b.n, perItem: a.perItem + b.perItem });
/** the longer of two paths: more per item first, then more in all */
const longer = (
	a: Trips,
	b: Trips,
): Trips => (a.perItem !== b.perItem ? (a.perItem > b.perItem ? a : b) : a.n >= b.n ? a : b);
/** drizzle's Postgres drivers that drizzle-orm/postgres replaces, and its entry for each */
const OTHER_DRIVERS: Record<string, string> = {
	'drizzle-orm/node-postgres': 'drizzle-orm/postgres',
	'drizzle-orm/postgres-js': 'drizzle-orm/postgres',
	'drizzle-orm/vercel-postgres': 'drizzle-orm/postgres',
	'drizzle-orm/neon-serverless': 'drizzle-orm/postgres/neon-ws',
	'drizzle-orm/neon-http': 'drizzle-orm/postgres/neon-http',
	'drizzle-orm/aws-data-api/pg': 'drizzle-orm/postgres/aurora',
	'drizzle-orm/pglite': 'drizzle-orm/postgres/pglite',
};

/** a module that may build drizzle queries: the others are read only for the helpers they export */
export const CANDIDATE =
	/\.(select|selectDistinct|insert|update|delete|execute|\$count|findFirst|findMany|transaction)\(/;

/** `modules` with the files they import from outside the folder (`context`), which are read for the functions they
 *  export and not reported */
export function analyze(modules: Module[], resolveOnDisk: Resolve = createResolver()): Finding[] {
	return program(modules, resolveOnDisk).findings;
}

/** What a function does against the database, in the order it runs: for the visualiser */
export type FlowNode =
	| { t: 'query'; at: string; code: string; kind: string; reads: string[]; writes: string[] }
	/** a call of a function of the app's that runs queries: its flow is `fns[fn]` */
	| { t: 'call'; at: string; code: string; fn: string }
	/** `cache`: the if checks what a cache's get gave (`if (!user) user = await …`): `miss` is its way to the database */
	| { t: 'if'; at: string; test: string; then: FlowNode[]; else: FlowNode[]; cache?: FlowCache }
	/** `each`: a callback run per item (`items.map(async (x) => …)`, `forEach`) */
	| { t: 'loop'; at: string; head: string; body: FlowNode[]; each?: boolean }
	/** Promise.all: its items go out at once; `perItem`: Promise.all(items.map(…)), one body per item */
	| { t: 'parallel'; at: string; code: string; items: FlowNode[][]; perItem?: boolean }
	| { t: 'tx'; at: string; code: string; body: FlowNode[] }
	/** a function passed to another one (`withErrorHandling(async () => …)`), taken to run there */
	| { t: 'callback'; at: string; code: string; body: FlowNode[] }
	/** a call nothing waits for (`notify(db, id);`, no await): its queries run, but off the path */
	| { t: 'background'; at: string; code: string; body: FlowNode[] };
export type FlowTrips = { n: number; perItem: number };
/** a cache in front of queries: `name.get(key)`, and the way of the if that goes to the database when it has nothing */
export type FlowCache = { name: string; key: string; miss: 'then' | 'else' };
export type FlowFn = {
	id: string;
	name: string;
	file: string;
	line: number;
	end: number;
	body: FlowNode[];
	/** round trips on the path that makes the most */
	trips: FlowTrips;
	/** the same when every cache it checks has the value: only when fewer */
	hit?: FlowTrips;
};

/** The round-trip findings, and the means to follow a function's flow. `all`: report the modules read from outside the
 *  folder too */
export function program(modules: Module[], resolveOnDisk: Resolve = createResolver(), opts: { all?: boolean } = {}) {
	const resolveImport = withModules(resolveOnDisk, new Set(modules.map((m) => m.path)));
	const hidden = (mod: Module) => !opts.all && !!mod.context;
	type Fn = { node: N; mod: ParsedModule; name: string };
	type Ref = { path: string; name: string };
	type ParsedModule = Module & {
		fns: Map<string, Fn>;
		imports: Map<string, Ref>;
		namespaces: Map<string, string>; // `import * as q from './queries'`: q → its path
		reexports: Map<string, Ref>; // `export { a as b } from './x'`, `export { a as b }`: by the exported name
		stars: string[]; // `export * from './x'`
		prepared: Set<string>; // module constants holding a .prepare()d query
		tables: Set<string>; // imported names, for telling a table from a local
	};
	const byPath = new Map<string, ParsedModule>();
	const nameOf = (n: N): string => (n?.type === 'Identifier' ? n.name : n?.value ?? 'default');

	for (const m of modules) {
		byPath.set(m.path, {
			...m,
			fns: new Map(),
			imports: new Map(),
			namespaces: new Map(),
			reexports: new Map(),
			stars: [],
			prepared: new Set(),
			tables: new Set(),
		});
	}
	for (const mod of byPath.values()) {
		for (const st of mod.ast.body) {
			if (st.type === 'ImportDeclaration') {
				const path = resolveImport(mod.path, st.source.value);
				for (const s of st.specifiers) {
					mod.tables.add(s.local.name);
					if (!path) continue;
					if (s.type === 'ImportNamespaceSpecifier') mod.namespaces.set(s.local.name, path);
					else {mod.imports.set(s.local.name, {
							path,
							name: s.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(s.imported),
						});}
				}
				continue;
			}
			if (st.type === 'ExportAllDeclaration') {
				const path = resolveImport(mod.path, st.source.value);
				if (path && !st.exported) mod.stars.push(path);
				continue;
			}
			if (st.type === 'ExportNamedDeclaration' && !st.declaration) {
				const path = st.source ? resolveImport(mod.path, st.source.value) : mod.path;
				for (const s of path ? st.specifiers : []) {
					const name = nameOf(s.exported);
					const local = nameOf(s.local);
					if (path !== mod.path || name !== local) mod.reexports.set(name, { path: path!, name: local });
				}
				continue;
			}
			const decl = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration' ? st.declaration : st;
			if (decl?.type === 'FunctionDeclaration' && decl.id) {
				mod.fns.set(decl.id.name, { node: decl, mod, name: decl.id.name });
			}
			if (decl?.type === 'VariableDeclaration') {
				for (const d of decl.declarations) {
					if (d.id.type !== 'Identifier' || !d.init) continue;
					if (isFn(d.init)) mod.fns.set(d.id.name, { node: d.init, mod, name: d.id.name });
					else if (/\.prepare\(/.test(m(mod, d.init))) mod.prepared.add(d.id.name);
				}
			}
		}
	}
	function m(mod: Module, n: N) {
		return mod.text.slice(n.start, n.end);
	}
	// db.bulkInsert / db.bulkUpdate come with drizzle-orm/postgres: the drivers the app makes its db with
	const drivers = new Set<string>();
	for (const mod of byPath.values()) {
		for (const st of mod.ast.body) {
			const src = st.type === 'ImportDeclaration' ? st.source.value : undefined;
			const driver = typeof src === 'string' ? /^drizzle-orm\/([\w/-]+)$/.exec(src)?.[1] : undefined;
			if (driver && DRIVERS.has(driver)) drivers.add(driver);
		}
	}
	const bulkDriverNote = (): string[] =>
		[...drivers].some((d) => BULK_DRIVERS.has(d))
			? []
			: [
				`db.bulkInsert comes with the drizzle-orm/postgres driver${
					drivers.size ? `; this app makes its db with ${[...drivers].map((d) => `drizzle-orm/${d}`).join(', ')}` : ''
				}`,
			];
	const lineOfNode = (mod: Module, n: N) => mod.lineAt(n.start);

	/** A drizzle query expression: what it does and to which tables, or undefined */
	const queryOf = (mod: ParsedModule, n: N): { kind: Kind; reads: string[]; writes: string[] } | undefined => {
		// .then/.catch/.finally run the query as await does
		while (
			n?.type === 'CallExpression' && n.callee.type === 'MemberExpression'
			&& ['then', 'catch', 'finally'].includes(n.callee.property.name)
		) n = n.callee.object;
		const calls: Array<{ name: string; node: N }> = [];
		let cur = n;
		while (cur?.type === 'CallExpression' && cur.callee.type === 'MemberExpression' && !cur.callee.computed) {
			calls.unshift({ name: cur.callee.property.name, node: cur });
			cur = cur.callee.object;
		}
		if (!calls.length) return undefined;
		const names = calls.map((c) => c.name);
		const [base] = calls;
		const arg0 = base!.node.arguments[0];
		const text = (x: N) => (x ? m(mod, x) : '?');
		// a .prepare()d query held in a module constant, run with .execute(values)
		if (cur?.type === 'Identifier' && mod.prepared.has(cur.name) && names[0] === 'execute') {
			return { kind: 'select', reads: [cur.name], writes: [] };
		}
		if (!ENTRY.has(base!.name)) return undefined;
		const from = calls.find((c) => c.name === 'from')?.node.arguments[0];
		switch (base!.name) {
			case 'select':
			case 'selectDistinct':
			case 'selectDistinctOn': {
				// the joined tables are read too: a write to one of them must stay before
				const joined = calls.filter((c) => /^(?:left|right|inner|full|cross)?Join(?:Lateral)?$|^join$/i.test(c.name))
					.map((c) => c.node.arguments[0])
					.filter((a) => a?.type === 'Identifier' || a?.type === 'MemberExpression')
					.map(text);
				return from ? { kind: 'select', reads: [...new Set([text(from), ...joined])], writes: [] } : undefined;
			}
			case 'insert':
				return names.includes('values') || names.includes('select')
					? { kind: 'insert', reads: [], writes: [text(arg0)] }
					: undefined;
			case 'update':
				return names.includes('set') ? { kind: 'update', reads: [], writes: [text(arg0)] } : undefined;
			case 'delete':
				// Map#delete and alike take a key: a table is an import, and a delete query usually has a where
				return arg0 && (names.includes('where') || (arg0.type === 'Identifier' && mod.tables.has(arg0.name)))
					? { kind: 'delete', reads: [], writes: [text(arg0)] }
					: undefined;
			case 'execute': {
				if (calls.length !== 1 || (arg0?.type !== 'TaggedTemplateExpression' && arg0?.type !== 'Literal')) {
					return undefined;
				}
				// what the statement starts with: a setting (SET LOCAL …) touches no table, a plain select only reads
				const head = String(arg0.type === 'Literal' ? arg0.value : arg0.quasi.quasis[0]?.value.raw ?? '').trimStart();
				if (/^(?:set|reset|show)\b/i.test(head)) return { kind: 'execute', reads: [], writes: [] };
				if (/^select\b/i.test(head) && !/\b(?:insert|update|delete|merge)\b/i.test(m(mod, arg0))) {
					return { kind: 'execute', reads: ['?'], writes: [] };
				}
				return { kind: 'execute', reads: ['?'], writes: ['?'] };
			}
			case '$count':
				return arg0 ? { kind: 'count', reads: [text(arg0)], writes: [] } : undefined;
			case 'findFirst':
			case 'findMany': {
				const q = cur?.type === 'MemberExpression' && cur.object.type === 'MemberExpression'
					&& cur.object.property.name === 'query';
				return q ? { kind: 'relational', reads: [cur.property.name], writes: [] } : undefined;
			}
			case 'batch':
			case 'pipeline':
			case 'parallel': {
				if (arg0?.type !== 'ArrayExpression') return undefined;
				// the tables of its queries: what comes after it keeps its order with them
				const reads = new Set<string>();
				const writes = new Set<string>();
				for (const e of arg0.elements) {
					const q = e && queryOf(mod, e);
					q?.reads.forEach((t: string) => reads.add(t));
					q?.writes.forEach((t: string) => writes.add(t));
					const fn = e?.type === 'CallExpression' && !q ? fnOf(mod, e.callee) : undefined;
					if (fn) {
						const t = tablesOf(fn);
						t.reads.forEach((x) => reads.add(x));
						t.writes.forEach((x) => writes.add(x));
					}
				}
				return { kind: 'multi', reads: [...reads], writes: [...writes] };
			}
			case 'bulkInsert':
			case 'bulkUpdate':
				return { kind: 'bulk', reads: [], writes: [text(arg0)] };
			case 'transaction':
				return isFn(arg0) ? { kind: 'transaction', reads: [], writes: [] } : undefined;
		}
		return undefined;
	};

	/** the function a module exports under a name: its own, or one it re-exports, through barrels */
	const exported = (path: string, name: string, seen = new Set<string>()): Fn | undefined => {
		const key = `${path}\0${name}`;
		if (seen.has(key)) return undefined;
		seen.add(key);
		const mod = byPath.get(path);
		if (!mod) return undefined;
		const own = mod.fns.get(name);
		if (own) return own;
		const re = mod.reexports.get(name) ?? mod.imports.get(name); // `export { a }` of an imported a
		if (re) return exported(re.path, re.name, seen);
		for (const star of mod.stars) {
			const fn = exported(star, name, seen);
			if (fn) return fn;
		}
		return undefined;
	};

	/** Whether a module imports a function from a module that builds queries, or a namespace of such functions: the
	 *  code that calls a package's queries (`import { getUser } from '@app/db/queries'`) has none in its own text */
	const queryModule = (path: string) => {
		const t = byPath.get(path);
		return !!t && (CANDIDATE.test(t.text) || t.stars.some((s) => CANDIDATE.test(byPath.get(s)?.text ?? '')));
	};
	const reachesQueries = (mod: ParsedModule): boolean =>
		[...mod.imports.values()].some((r) => {
			const fn = exported(r.path, r.name);
			return !!fn && CANDIDATE.test(fn.mod.text);
		}) || [...mod.namespaces.values()].some(queryModule);

	/** the function a call reaches: a local one, an import's, or a namespace import's member (`q.getUser`) */
	const fnOf = (mod: ParsedModule, callee: N): Fn | undefined => {
		if (
			callee?.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier'
			&& mod.namespaces.has(callee.object.name)
		) return exported(mod.namespaces.get(callee.object.name)!, callee.property.name);
		if (callee?.type !== 'Identifier') return undefined;
		const local = mod.fns.get(callee.name);
		if (local) return local;
		const imp = mod.imports.get(callee.name);
		return imp ? exported(imp.path, imp.name) : undefined;
	};

	/** Whether a function's whole body returns one query (`return await q`, `return q`, `async () => q`): returning
	 *  the query itself makes its calls fit db.batch / db.pipeline / db.parallel */
	const returnsQuery = (fn: { node: N; mod: Module }): boolean => {
		const body = fn.node.body;
		const ret = body.type !== 'BlockStatement'
			? body
			: body.body.length === 1 && body.body[0].type === 'ReturnStatement'
			? body.body[0].argument
			: undefined;
		const q = ret?.type === 'AwaitExpression' ? ret.argument : ret;
		const kind = q && queryOf(fn.mod as ParsedModule, q)?.kind;
		return !!kind && !['multi', 'bulk', 'transaction'].includes(kind);
	};

	/** the result names of the pipelines suggested in a module so far: each gets its own */
	const pipeNames = new Map<Module, Set<string>>();
	/** How each function of the app is called: the parent of each call, by the function. Made on first use */
	let calledAs: Map<N, string[]> | undefined;
	const callsOf = (fn: N): string[] => {
		if (!calledAs) {
			calledAs = new Map();
			for (const mod of byPath.values()) {
				walkAll(mod.ast, (n, parent) => {
					if (n.type !== 'CallExpression') return;
					const f = fnOf(mod, n.callee);
					if (!f) return;
					const list = calledAs!.get(f.node) ?? [];
					const member = parent?.type === 'MemberExpression' && parent.object === n ? parent.property.name : undefined;
					list.push(member ? `.${member}` : parent?.type ?? '');
					calledAs!.set(f.node, list);
				});
			}
		}
		return calledAs.get(fn) ?? [];
	};
	/** A helper that awaits its one query, rewritten to return it: `async (db) => await q` → `(db) => q`. A query
	 *  builder runs when it is awaited, so every call must await it, return it or hand it on (no call that fires and
	 *  forgets it, which would then never run) */
	const returnQueryEdits = (fn: { node: N; mod: Module }): Edit[] | undefined => {
		const n = fn.node;
		const body = n.body;
		const ret = body.type !== 'BlockStatement' ? body : body.body[0]?.argument;
		const promised = n.returnSpan && /Promise\s*</.test(m(fn.mod, n.returnSpan));
		// it returns its query already
		if (!n.async && ret?.type !== 'AwaitExpression' && !promised) return [];
		const ok = new Set(['AwaitExpression', 'ReturnStatement', 'ArrowFunctionExpression', 'ArrayExpression', '.then']);
		if (!callsOf(n).every((p) => ok.has(p))) return undefined;
		const edits: Edit[] = [];
		const text = m(fn.mod, n);
		if (n.async) {
			const kw = /^async\s+/.exec(text);
			if (!kw) return undefined; // a method: `async` is the method's, before its name
			edits.push({ path: fn.mod.path, start: n.start, end: n.start + kw[0].length, text: '' });
		}
		// `: Promise<Row[]>` would type the call as a promise, which db.pipeline doesn't take
		if (promised) edits.push({ path: fn.mod.path, start: n.returnSpan.start, end: n.returnSpan.end, text: '' });
		if (ret?.type === 'AwaitExpression') {
			edits.push({ path: fn.mod.path, start: ret.start, end: ret.argument.start, text: '' });
		}
		return edits;
	};

	/** Whether a function writes or locks rows: a write (or a select … for update) in its body, or in what it calls.
	 *  db.execute() counts as a write: its SQL can't be read here */
	const writesOf = (fn: { node: N; mod: Module }, seen = new Set<N>()): boolean => {
		if (seen.has(fn.node)) return false;
		seen.add(fn.node);
		const mod = fn.mod as ParsedModule;
		let writes = false;
		walkAll(fn.node.body, (n) => {
			if (writes || n.type !== 'CallExpression') return;
			const q = queryOf(mod, n);
			if (q && (q.writes.length || ['bulk', 'transaction'].includes(q.kind) || /\.for\(/.test(m(mod, n)))) {
				writes = true;
			}
			const callee = fnOf(mod, n.callee);
			if (callee && writesOf(callee, seen)) writes = true;
		});
		return writes;
	};

	/** The tables a function reads and writes, with what it calls: so that a call of `updateUser` and then one of
	 *  `getUserById` are seen to touch the same table, and stay in that order */
	const tablesKnown = new Map<N, { reads: Set<string>; writes: Set<string> }>();
	const tablesOf = (fn: { node: N; mod: Module }): { reads: Set<string>; writes: Set<string> } => {
		const known = tablesKnown.get(fn.node);
		if (known) return known;
		const out = { reads: new Set<string>(), writes: new Set<string>() };
		tablesKnown.set(fn.node, out); // recursion: what is known so far
		const mod = fn.mod as ParsedModule;
		walkAll(fn.node.body, (n) => {
			if (n.type !== 'CallExpression') return;
			const q = queryOf(mod, n);
			q?.reads.forEach((t) => out.reads.add(t));
			q?.writes.forEach((t) => out.writes.add(t));
			// db.execute(sql`…`): its SQL can't be read here, so it may write any table
			if (q && /\.execute\(/.test(m(mod, n))) out.writes.add(ANY_TABLE);
			const callee = fnOf(mod, n.callee);
			if (callee && callee.node !== fn.node) {
				const t = tablesOf(callee);
				t.reads.forEach((x) => out.reads.add(x));
				t.writes.forEach((x) => out.writes.add(x));
			}
		});
		return out;
	};

	const findings: Finding[] = [];
	const summaries = new Map<N, Trips>();
	const analyzed = new Set<N>();

	/** The round trips a call of `fn` makes: its steps', in sequence */
	const summary = (fn: Fn): Trips => {
		const known = summaries.get(fn.node);
		if (known) return known;
		summaries.set(fn.node, { n: 0, perItem: 0 }); // recursion: count it once
		const t = analyzeFunction(fn.node, fn.mod, false, true);
		summaries.set(fn.node, t);
		return t;
	};

	// ---- what a loop runs the same for every item: a read whose every input is set before the loop and left as it is
	// in it, of tables the loop writes none of. Followed into the functions the loop calls: an argument that doesn't
	// change from item to item makes the parameter it binds one that doesn't either
	/** a read the same each item: a query, or a call of `fn`, a function that only reads; `via`: the functions it is in */
	/** `maybe`: some of `written` only may be, through SQL the scan can't read the tables of */
	/** `sites`: the calls it is reached by, from the loop's own down */
	type Invariant = {
		node: N;
		mod: ParsedModule;
		via: string[];
		fn?: Fn;
		written?: string[];
		maybe?: boolean;
		sites?: Array<{ mod: ParsedModule; node: N }>;
	};
	/** the names an expression reads: its identifiers, less property names and object keys */
	const namesIn = (n: N): Set<string> => {
		const out = new Set<string>();
		walkAll(n, (x, p) => {
			if (x.type !== 'Identifier') return;
			if (p?.type === 'MemberExpression' && p.property === x && !p.computed) return;
			if (p?.type === 'Property' && p.key === x && !p.computed) return;
			out.add(x.name);
		});
		return out;
	};
	const MUTATES = new Set([
		'add',
		'set',
		'delete',
		'push',
		'pop',
		'shift',
		'unshift',
		'splice',
		'clear',
		'sort',
		'reverse',
		'fill',
	]);
	/** the names a piece of code declares: its variables, its functions' parameters, its catch clauses' */
	const declaredIn = (n: N): Set<string> => {
		const out = new Set<string>();
		walkAll(n, (x) => {
			if (x.type === 'VariableDeclarator') patternNames(x.id).forEach((v) => out.add(v));
			else if (isFn(x)) x.params.forEach((p: N) => patternNames(p).forEach((v) => out.add(v)));
			else if (x.type === 'CatchClause' && x.param) patternNames(x.param).forEach((v) => out.add(v));
		});
		return out;
	};
	/** the names a piece of code declares or changes */
	const changedIn = (mod: ParsedModule, n: N): Set<string> => new Set([...declaredIn(n), ...mutatedIn(mod, n)]);
	/** the names a piece of code assigns or changes in place (`seen.add(x)`, `row.n = 1`) */
	const mutatedIn = (mod: ParsedModule, n: N): Set<string> => {
		const out = new Set<string>();
		const root = (x: N): N => (x?.type === 'MemberExpression' ? root(x.object) : x);
		walkAll(n, (x) => {
			if (x.type === 'AssignmentExpression') {
				const r = root(x.left);
				if (r?.type === 'Identifier') out.add(r.name);
				else patternNames(x.left).forEach((v) => out.add(v));
			} else if (x.type === 'UpdateExpression' && root(x.argument)?.type === 'Identifier') {
				out.add(root(x.argument).name);
			} else if (
				x.type === 'CallExpression' && x.callee.type === 'MemberExpression' && !x.callee.computed
				&& MUTATES.has(x.callee.property.name) && root(x.callee.object)?.type === 'Identifier'
				&& !queryOf(mod, x) // db.delete(table) is a query, and leaves db as it is
			) out.add(root(x.callee.object).name);
		});
		return out;
	};
	const READS = new Set<Kind>(['select', 'relational', 'count']);
	/** the reads under `n` whose inputs pass `same`, and those of the functions it calls with such arguments */
	/** a function that gets a value from a cache and checks it before it queries: `const hit = cache.get(key); if (hit) …` */
	const cachesFirst = (fn: Fn): boolean => {
		const body = fn.node.body?.type === 'BlockStatement' ? fn.node.body.body : [];
		const got = new Set<string>();
		for (const st of body) {
			if (st.type === 'VariableDeclaration') {
				for (const d of st.declarations) {
					const init = d.init?.type === 'AwaitExpression' ? d.init.argument : d.init;
					if (
						d.id.type === 'Identifier' && init?.type === 'CallExpression' && init.callee.type === 'MemberExpression'
						&& !init.callee.computed && /^(?:get|getItem|hget)$/.test(init.callee.property.name)
						&& /cache/i.test(m(fn.mod, init.callee.object))
					) got.add(d.id.name);
				}
			} else if (st.type === 'IfStatement' && got.size && [...namesIn(st.test)].some((v) => got.has(v))) return true;
		}
		return false;
	};
	const sameReads = (
		mod: ParsedModule,
		n: N,
		same: (name: string) => boolean,
		via: string[],
		seen: Set<N>,
	): Invariant[] => {
		const out: Invariant[] = [];
		walk(n, (x, parent) => {
			if (x.type !== 'CallExpression') return;
			const q = queryOf(mod, x);
			if (q) {
				// a builder runs when awaited, returned or sent in a list: one held for later, or a subquery, doesn't
				const runs = parent?.type === 'AwaitExpression' || parent?.type === 'ReturnStatement'
					|| parent?.type === 'ArrowFunctionExpression' || parent?.type === 'ArrayExpression';
				if (runs && READS.has(q.kind) && [...namesIn(x)].every(same)) out.push({ node: x, mod, via });
				return false;
			}
			const fn = fnOf(mod, x.callee);
			if (!fn || seen.has(fn.node) || !fn.node.body || via.length >= 4) return;
			const t = summary(fn);
			if (!t.n && !t.perItem) return false;
			// a function that looks in a cache first reads the database once per key, not per item
			if (cachesFirst(fn)) return false;
			// a function that only reads, called with what doesn't change: the whole call is the same each time
			if (!tablesOf(fn).writes.size && x.arguments.every((a: N) => [...namesIn(a)].every(same))) {
				out.push({ node: x, mod, via, fn });
				return false;
			}
			out.push(
				...sameInCall(fn, x.arguments, same, [...via, fn.name], new Set([...seen, fn.node])).map((r) => ({
					...r,
					sites: [{ mod, node: x }, ...(r.sites ?? [])],
				})),
			);
			return false;
		});
		return out;
	};
	const sameInCall = (fn: Fn, args: N[], same: (name: string) => boolean, via: string[], seen: Set<N>): Invariant[] => {
		const fixed = new Set<string>(); // the function's names that hold the same value each call
		const keys = new Map<string, Set<string>>(); // a parameter given an object: its keys that do
		const argSame = (a: N) => !!a && [...namesIn(a)].every(same);
		const bind = (p: N, a: N) => {
			if (p?.type === 'AssignmentPattern') return bind(p.left, a);
			if (p?.type === 'Identifier') {
				if (!a || argSame(a)) fixed.add(p.name);
				else if (a.type === 'ObjectExpression') keys.set(p.name, keysOf(a));
			} else if (p?.type === 'ObjectPattern') {
				const ks = a?.type === 'ObjectExpression' ? keysOf(a) : argSame(a) ? undefined : new Set<string>();
				for (const prop of p.properties) {
					if (prop.type !== 'Property' || prop.computed) continue;
					if (!ks || ks.has(prop.key.name)) patternNames(prop.value).forEach((v) => fixed.add(v));
				}
			}
		};
		const keysOf = (o: N) =>
			new Set<string>(
				o.properties.flatMap((
					p: N,
				) => (p.type === 'Property' && !p.computed && argSame(p.value) ? [p.key.name ?? p.key.value] : [])),
			);
		fn.node.params.forEach((p: N, i: number) => bind(p, args[i]));
		const locals = changedIn(fn.mod, fn.node.body);
		fn.node.params.forEach((p: N) => patternNames(p).forEach((v) => locals.add(v)));
		// names set once from fixed ones: `const { teamId } = params`, `const since = daysAgo(n)`; and left so
		const assigned = mutatedIn(fn.mod, fn.node.body);
		const ok = (v: string) => !locals.has(v) || (fixed.has(v) && !assigned.has(v));
		if (fn.node.body.type === 'BlockStatement') {
			for (const st of fn.node.body.body) {
				if (st.type !== 'VariableDeclaration' || st.kind !== 'const') continue;
				for (const d of st.declarations) {
					if (!d.init || d.init.type === 'AwaitExpression') continue; // a query's result: a read of its own
					if (d.id.type === 'ObjectPattern' && d.init.type === 'Identifier' && keys.has(d.init.name)) {
						const ks = keys.get(d.init.name)!;
						for (const prop of d.id.properties) {
							if (prop.type === 'Property' && !prop.computed && ks.has(prop.key.name)) {
								patternNames(prop.value).forEach((v) => fixed.add(v));
							}
						}
					} else if ([...namesIn(d.init)].every(ok)) patternNames(d.id).forEach((v) => fixed.add(v));
				}
			}
		}
		return sameReads(fn.mod, fn.node.body, ok, via, seen);
	};
	/** the reads a loop runs with the same inputs for every item; `written`: the tables of theirs the loop writes, which
	 *  an item may want to see the earlier items' writes in */
	const loopInvariants = (mod: ParsedModule, loop: N, writes: Set<string>): Invariant[] => {
		const changed = changedIn(mod, loop);
		const found = sameReads(mod, loop.body, (v) => !changed.has(v), [], new Set());
		const seen = new Set<N>();
		const out: Invariant[] = [];
		for (const x of found) {
			if (seen.has(x.node)) continue;
			seen.add(x.node);
			const reads = x.fn ? [...tablesOf(x.fn).reads] : queryOf(x.mod, x.node)!.reads;
			if (!reads.length || reads.includes(ANY_TABLE) || reads.includes('?')) continue;
			// a write the scan can't read the table of (raw SQL, a table in a variable) may be of any of them
			const unknown = writes.has(ANY_TABLE) || writes.has('?');
			const known = reads.filter((t) => writes.has(t));
			out.push({ ...x, written: unknown ? [...reads] : known, maybe: unknown && known.length < reads.length });
		}
		return out;
	};
	/** a name the loop changes and a query in it reads: one item's work decides the next's */
	const carriedIn = (mod: ParsedModule, loop: N, inner: Step[]): string[] => {
		const own = declaredIn(loop.body);
		const changed = [...mutatedIn(mod, loop.body)].filter((v) => !own.has(v));
		const read = new Set(inner.flatMap((s) => (s.queries.length ? s.queries.flatMap((q) => [...namesIn(q)]) : [])));
		return changed.filter((v) => read.has(v));
	};

	const analyzeFunction = (fn: N, mod: ParsedModule, inTx: boolean, quiet = false): Trips => {
		// a module from outside the folder is read for what its functions do, and never reported: not even the
		// transaction callback in one the folder's code calls
		const report = !quiet && !analyzed.has(fn) && !hidden(mod);
		if (report) analyzed.add(fn);
		if (fn.body.type !== 'BlockStatement') {
			// `async () => query` or `async () => helper()`: awaited by the caller
			if (queryOf(mod, fn.body)) return { n: 1, perItem: 0 };
			const callee = fn.body.type === 'CallExpression' ? fnOf(mod, fn.body.callee) : undefined;
			return callee ? summary(callee) : { n: 0, perItem: 0 };
		}
		return block(fn.body.body, mod, inTx, fn.async, report ? findings : []).trips;
	};

	/** The steps of a statement list, its findings, and its round trips in sequence */
	const block = (
		stmts: N[],
		mod: ParsedModule,
		inTx: boolean,
		isAsync: boolean,
		out: Finding[],
	): { trips: Trips; steps: Step[] } => {
		const steps: Step[] = [];
		const taint = new Map<string, Set<number>>(); // variable -> the steps its value came from
		const guards = new Set<number>(); // steps an early exit tested: everything after depends on them

		// try blocks and bare blocks run in line: their statements are this sequence's
		const flat: N[] = [];
		const flatten = (s: N) => {
			if (s.type === 'BlockStatement') s.body.forEach(flatten);
			else if (s.type === 'TryStatement') {
				s.block.body.forEach(flatten);
				if (s.finalizer) s.finalizer.body.forEach(flatten);
			} else flat.push(s);
		};
		stmts.forEach(flatten);

		for (const s of flat) {
			const step: Step = {
				node: s,
				line: lineOfNode(mod, s),
				trips: { n: 0, perItem: 0 },
				kinds: new Set(),
				reads: new Set(),
				writes: new Set(),
				queries: [],
				calls: [],
				helpers: [],
				uses: new Set(),
				defs: new Set(),
				deps: new Set(),
				conditional: false,
				exits: false,
				loop: false,
				tx: false,
			};
			const absorb = (q: { kind: Kind; reads: string[]; writes: string[] }, node: N, trips: Trips) => {
				step.kinds.add(q.kind);
				q.reads.forEach((r) => step.reads.add(r));
				q.writes.forEach((w) => step.writes.add(w));
				step.queries.push(node);
				step.trips = add(step.trips, trips);
			};

			if (LOOPS.has(s.type)) {
				const body = s.body.type === 'BlockStatement' ? s.body.body : [s.body];
				const inner = block(body, mod, inTx, isAsync, out);
				// a loop of multi-row inserts (`.values(chunk.map(…))`) inserts in chunks, one statement each: on purpose
				// (a statement takes at most 65535 parameters), and not a query per item. db.bulkInsert does the chunking,
				// and pipelines the chunks
				// `.values(batch)` with `const batch = data.slice(…)` in the loop is a chunk too
				const sliced = new Map<string, N>();
				for (const st of body) {
					if (st.type !== 'VariableDeclaration') continue;
					for (const d of st.declarations) if (d.id.type === 'Identifier' && d.init) sliced.set(d.id.name, d.init);
				}
				const rowsArg = (v: N, depth = 0): boolean =>
					(v?.type === 'CallExpression' && v.callee.type === 'MemberExpression'
						&& ['map', 'flatMap', 'filter', 'slice'].includes(v.callee.property.name))
					|| (v?.type === 'ArrayExpression' && v.elements.length > 1)
					|| (v?.type === 'Identifier' && depth < 3 && sliced.has(v.name) && rowsArg(sliced.get(v.name), depth + 1));
				const chunks = inner.steps.length > 0 && inner.steps.every((st) => {
					const ins = chunkInsert(st);
					return !!ins && rowsArg(chainOf(ins.q).find((c) => c.name === 'values')?.node.arguments[0]);
				});
				if (inner.trips.n || inner.trips.perItem) {
					step.loop = true;
					step.trips = { n: 0, perItem: inner.trips.n + inner.trips.perItem };
					for (const st of inner.steps) {
						st.kinds.forEach((k) => step.kinds.add(k));
						st.reads.forEach((r) => step.reads.add(r));
						st.writes.forEach((w) => step.writes.add(w));
						step.queries.push(...st.queries);
						step.calls.push(...st.calls);
					}
					// a page at a time: `cursor = page.nextCursor` of a query's result, which the next query reads. Each
					// waits for the one before it by design: nothing to put together
					const results = new Set(inner.steps.flatMap((st) => (st.queries.length ? [...st.defs] : [])));
					const carried = new Set<string>();
					walkAll({ type: 'Program', body: [...body, ...(s.test ? [s.test] : [])] }, (n) => {
						if (isFn(n)) return false;
						if (n.type !== 'AssignmentExpression' || n.left.type !== 'Identifier') return;
						let fromResult = false;
						walkAll(n.right, (x) => void (x.type === 'Identifier' && results.has(x.name) && (fromResult = true)));
						if (fromResult) carried.add(n.left.name);
					});
					const paged = inner.steps.some((st) => st.queries.length && [...carried].some((c) => st.uses.has(c)));
					if (paged) {
						// counted, not reported
					} else if (!chunks) {
						out.push(inTransaction(loopFinding(mod, s, step, inner.steps, carriedIn(mod, s, inner.steps)), inTx, step));
					} else {
						const f = chunkFinding(mod, s, inner.steps, inTx);
						if (f) out.push(f);
					}
					const same = loopInvariants(mod, s, step.writes);
					if (same.length) {
						// a loop in a loop: what is the same for every item of the outer one is said there, once
						for (let i = out.length - 1; i >= 0; i--) {
							const had = invariantOf.get(out[i]!);
							// only a loop inside this one: another loop that calls the same function keeps its own
							if (!had || had.mod !== mod || had.loop === s || had.loop.start < s.start || had.loop.end > s.end) {
								continue;
							}
							const left = had.same.filter((x) => !same.some((y) => y.node === x.node));
							if (!left.length) out.splice(i, 1);
							else if (left.length < had.same.length) out[i] = invariantFinding(mod, had.loop, left);
						}
						out.push(invariantFinding(mod, s, same));
					}
				}
			} else if (s.type === 'IfStatement') {
				const branch = (
					b: N,
				) => (b ? block(b.type === 'BlockStatement' ? b.body : [b], mod, inTx, isAsync, out) : undefined);
				const [c, a] = [branch(s.consequent), branch(s.alternate)];
				for (const r of [c, a]) {
					if (!r) continue;
					for (const st of r.steps) {
						st.kinds.forEach((k) => step.kinds.add(k));
						st.reads.forEach((x) => step.reads.add(x));
						st.writes.forEach((x) => step.writes.add(x));
						step.queries.push(...st.queries);
					}
				}
				const tc = c?.trips ?? { n: 0, perItem: 0 };
				const ta = a?.trips ?? { n: 0, perItem: 0 };
				step.trips = tc.n + tc.perItem >= ta.n + ta.perItem ? tc : ta;
				step.conditional = true;
				// `if (…) { …; return … }`, no else: what the branch runs and what comes after never run in one call
				const ends = (b: N): boolean => {
					const last = b.type === 'BlockStatement' ? b.body[b.body.length - 1] : b;
					return last?.type === 'ReturnStatement' || last?.type === 'ThrowStatement';
				};
				step.exits = !s.alternate && ends(s.consequent);
				// an if that leaves on some of its ways (`if (code) { … if (token) return …; }`): the steps after it run only
				// when it didn't, so they wait for it
				if (!step.exits) {
					walk(s, (n) => void (/^(?:Return|Throw)Statement$/.test(n.type) && (step.mayExit = true)));
				}
			} else {
				// the awaits of this statement, in source order; and a returned query, which the caller awaits
				walk(s, (n) => {
					const arg = n.type === 'AwaitExpression'
						? n.argument
						: n.type === 'ReturnStatement' && isAsync && n.argument?.type === 'CallExpression'
						? n.argument // `return q` from an async function: the caller awaits it
						: undefined;
					if (arg) {
						const q = queryOf(mod, arg);
						if (q?.kind === 'transaction') {
							const cb = (() => {
								let c = arg;
								while (c.callee.property.name !== 'transaction') c = c.callee.object;
								return c.arguments[0];
							})();
							const inner = analyzeFunction(cb, mod, true);
							step.tx = true;
							absorb(q, arg, { n: inner.n + 2, perItem: inner.perItem }); // + begin, + commit
							return false;
						}
						if (q) {
							absorb(q, arg, { n: 1, perItem: 0 });
							return false;
						}
						// Promise.all([...]): its queries run together, one round trip
						if (
							arg?.type === 'CallExpression' && arg.callee.type === 'MemberExpression'
							&& arg.callee.object.name === 'Promise' && arg.arguments[0]?.type === 'ArrayExpression'
						) {
							step.trips = add(step.trips, { n: 1, perItem: 0 });
							step.kinds.add('multi');
							return false;
						}
						const fn = arg?.type === 'CallExpression' ? fnOf(mod, arg.callee) : undefined;
						if (fn) {
							const t = summary(fn);
							if (t.n || t.perItem) {
								step.kinds.add('call');
								step.calls.push(m(mod, arg));
								step.helpers.push(fn);
								step.queries.push(arg);
								step.trips = add(step.trips, t);
								const tables = tablesOf(fn);
								tables.reads.forEach((x) => step.reads.add(x));
								tables.writes.forEach((x) => step.writes.add(x));
							}
							return false;
						}
					}
					// a builder as a statement of its own: never awaited, so never run
					if (n.type === 'ExpressionStatement') {
						const q = queryOf(mod, n.expression);
						if (q && !['multi', 'bulk', 'transaction'].includes(q.kind) && !/\.execute\(/.test(m(mod, n.expression))) {
							out.push({
								rule: 'roundtrip.never-runs',
								at: `${mod.file}:${lineOfNode(mod, n)}`,
								steps: [`${mod.file}:${lineOfNode(mod, n)}  ${short(m(mod, n.expression))}`],
								trips: { now: '0', possible: '0' },
								why:
									'drizzle builders are lazy: nothing runs until the builder is awaited, returned from an async function '
									+ 'or .execute()d, so this query never reaches the database',
								do: [{ rule: 'roundtrip.never-runs', code: `await ${short(m(mod, n.expression))}` }],
							});
						}
					}
				});
			}

			// what the step reads and declares
			walkAll(s, (n) => {
				if (n.type === 'Identifier') step.uses.add(n.name);
				else if (n.type === 'VariableDeclarator') patternNames(n.id).forEach((x) => step.defs.add(x));
				else if (n.type === 'AssignmentExpression') patternNames(n.left).forEach((x) => step.defs.add(x));
			});
			for (const d of step.defs) step.uses.delete(d);
			const from = new Set<number>();
			for (const u of step.uses) taint.get(u)?.forEach((i) => from.add(i));

			const isStep = step.trips.n > 0 || step.trips.perItem > 0;
			// `if (!row) return …`: whether the rest runs at all depends on what the test read
			if (!isStep && s.type === 'IfStatement') {
				let exits = false;
				walk(
					s,
					(n) =>
						void (['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'].includes(n.type)
							&& (exits = true)),
				);
				if (exits) from.forEach((i) => guards.add(i));
			}
			if (isStep) {
				step.deps = new Set([...from, ...guards]);
				const me = steps.length;
				steps.push(step);
				for (const d of step.defs) taint.set(d, new Set([...from, me]));
				// an if with queries that returns: the steps after it run only when its test is false, so they wait for
				// what the test read, even once the if itself leaves their sequence
				if (step.exits) {
					walkAll(s.test, (n) => void (n.type === 'Identifier' && taint.get(n.name)?.forEach((i) => guards.add(i))));
				}
				if (step.mayExit) {
					guards.add(me);
					walkAll(s.test, (n) => void (n.type === 'Identifier' && taint.get(n.name)?.forEach((i) => guards.add(i))));
				}
			} else {
				for (const d of step.defs) taint.set(d, from);
			}
		}

		// the steps that can run in one call: an if that returns leaves the sequence the steps after it run in (its
		// branch's own steps were looked at with the branch)
		const exclusive = new Set(steps.filter((s, i) => s.exits && i < steps.length - 1));
		const path = steps.filter((s) => !exclusive.has(s));
		const index = new Map(path.map((s, i) => [steps.indexOf(s), i]));
		const onPath = path.map((s) => ({
			...s,
			deps: new Set([...s.deps].flatMap((d) => (index.has(d) ? [index.get(d)!] : []))),
		}));
		// an interactive transaction is about the whole body, every branch in it: its advice takes the transaction's place
		if (inTx && steps.length >= 3 && steps.some((s) => s.deps.size)) {
			out.push(...sequenceFindings(mod, steps, inTx, flat));
		} else {
			if (onPath.length >= 2) {
				out.push(...sequenceFindings(mod, onPath, inTx, flat.filter((s) => ![...exclusive].some((e) => e.node === s))));
			}
			// the path that takes an if that returns: the steps before it, then the if. Its pairs with earlier steps (a
			// read that decides its write) hold whichever way the code goes; its sequence is the other path's
			for (const e of exclusive) {
				const k = steps.indexOf(e);
				const taken = steps.slice(0, k + 1).filter((s) => s === e || !exclusive.has(s));
				const idx = new Map(taken.map((s, i) => [steps.indexOf(s), i]));
				const remapped = taken.map((s) => ({
					...s,
					deps: new Set([...s.deps].flatMap((d) => (idx.has(d) ? [idx.get(d)!] : []))),
				}));
				const mine = `${mod.file}:${e.line}  `;
				out.push(
					...sequenceFindings(mod, remapped, inTx, flat).filter((f) =>
						PAIRS.has(f.rule) && f.steps.some((s) => s.startsWith(mine))
					),
				);
			}
		}
		// the round trips of one call: of the path that runs every if that returns as false, or of one that returns in
		// an if, whichever is longer; never both
		let trips = path.reduce((a, s) => add(a, s.trips), { n: 0, perItem: 0 });
		for (const e of exclusive) {
			const k = steps.indexOf(e);
			trips = longer(
				trips,
				steps.slice(0, k + 1).filter((s) => s === e || !exclusive.has(s)).reduce((a, s) => add(a, s.trips), {
					n: 0,
					perItem: 0,
				}),
			);
		}
		return { trips, steps };
	};

	/** The calls of a builder chain in order: db.insert(t).values(v).returning(r) gives insert, values, returning */
	const chainOf = (n: N): Array<{ name: string; node: N }> => chain(n).calls;

	/** How many rows a query gives back, read from its code: an insert of one object, one (none with
	 *  onConflictDoNothing); a filter on `id` or limit(1), none or one (the analyzer has no schema, so a key is a
	 *  column named id); anything else, many */
	type Rows = 'one' | 'maybe' | 'many';
	const rowsOf = (mod: ParsedModule, s: Step): Rows => {
		if (s.kinds.has('count')) return 'one';
		const calls = chainOf(s.queries[0]);
		const names = calls.map((c) => c.name);
		const arg = (name: string) => calls.find((c) => c.name === name)?.node.arguments[0];
		if (names[0] === 'insert') {
			const v = arg('values');
			const single = v?.type === 'ObjectExpression' || (v?.type === 'ArrayExpression' && v.elements.length === 1);
			return !single ? 'many' : names.includes('onConflictDoNothing') ? 'maybe' : 'one';
		}
		const limit = arg('limit');
		if (limit && m(mod, limit) === '1') return 'maybe';
		const where = arg('where');
		const byKey = where?.type === 'CallExpression' && where.callee.type === 'Identifier' && where.callee.name === 'eq'
			&& m(mod, where.arguments[0]).endsWith('.id');
		return byKey ? 'maybe' : 'many';
	};

	/**
	 * Inside one transaction run in the database (db.batch, a procedure), an update of a row that inserts reference (a
	 * counter, a balance on the parent) goes before those inserts. Each insert's foreign-key check share-locks the
	 * parent row until the commit; an update after it then works around every other session's share lock (multixacts),
	 * and calls on that row slow down. Measured, 16 sessions on one row: 3.9k calls/s insert first, 26.5k update first,
	 * 4.6 multixacts a call against none (bench/prebuild/tx-cost-lab.ts). The analyzer has no schema, so it moves any
	 * update that uses no insert's result and writes another table before the first such insert.
	 */
	const updatesFirst = (steps: Step[]): { order: Step[]; moved: Array<{ update: Step; before: Step }> } => {
		const order = [...steps];
		const moved: Array<{ update: Step; before: Step }> = [];
		for (const u of steps) {
			if (!u.kinds.has('update') || u.conditional) continue;
			const k = order.indexOf(u);
			const first = order.slice(0, k).find((i) =>
				i.kinds.has('insert') && !u.deps.has(steps.indexOf(i)) && ![...u.writes].some((t) => i.writes.has(t))
			);
			if (!first) continue;
			order.splice(k, 1);
			order.splice(order.indexOf(first), 0, u);
			moved.push({ update: u, before: first });
		}
		return { order, moved };
	};
	const movedNote = (mod: ParsedModule, moved: Array<{ update: Step; before: Step }>) =>
		moved.map(({ update, before }) =>
			`the update at ${mod.file}:${update.line} goes before the insert at ${mod.file}:${before.line}: when the insert `
			+ "references the row it updates (a counter on the parent), the insert's foreign-key check share-locks that row "
			+ "and the update would then wait on every other session's lock (measured, 16 sessions on one row: 26.5k calls/s "
			+ 'update first, 3.9k insert first)'
		).join('. ');

	/**
	 * A transaction's queries as one statement of data-modifying CTEs, written out: each query but the last becomes a
	 * $with part, and what a query read of an earlier result (`u.id`) reads that part instead:
	 *   - into an insert's values, from a part that returns exactly one row: (select id from q1), a subquery in
	 *     .values(), so plain values stay plain and anything but one row fails loudly;
	 *   - from a part that returns none or many rows, or after a check on a part: insert … select … from that part,
	 *     one row per row it returns, none when it returns none;
	 *   - anywhere else (a where): the subquery, or inArray(…, select … from the part) when it returns many.
	 * Parts that would miss rows an earlier part wrote (`conflicting`) are left out, with what to fold where.
	 */
	const cteStatement = (
		mod: ParsedModule,
		steps: Step[],
		conflicting: Map<number, number>,
		logic: N[],
		used: Set<string> = new Set(), // variables the code reads after the queries
	): Action => {
		const lineOf = (n: N) => `${mod.file}:${lineOfNode(mod, n)}`;
		const kept = steps.map((_, i) => i).filter((i) => !conflicting.has(i));
		const final = kept[kept.length - 1]!;
		// a statement gives back its last query's rows: when the code uses an earlier part's rows and not the last's,
		// every query becomes a part, and the statement ends selecting that part
		const usedRows = (i: number) => [...steps[i]!.defs].some((d) => used.has(d));
		const readBack = usedRows(final) ? undefined : kept.find((i) => i !== final && usedRows(i));
		const cte = new Map<number, string>();
		(readBack === undefined ? kept.slice(0, -1) : kept).forEach((i, k) => cte.set(i, `q${k + 1}`));
		const owner = new Map<string, number>(); // a variable holding a step's rows → the step
		steps.forEach((s, i) => s.defs.forEach((d) => owner.set(d, i)));
		const rows = steps.map((s) => rowsOf(mod, s));

		type Ref = { node: N; parent: N; from: number; col: string };
		const refsOf = (i: number): Ref[] => {
			const out: Ref[] = [];
			walk(steps[i]!.queries[0], (n, parent) => {
				if (n.type !== 'MemberExpression' || n.computed || n.object.type !== 'Identifier') return;
				const d = owner.get(n.object.name);
				if (d === undefined || d >= i) return;
				out.push({ node: n, parent, from: d, col: n.property.name });
				return false;
			});
			return out;
		};
		// a select whose rows a check (if … throw) tests before this step: the step runs only when the check passes
		const guardsOf = (i: number): number[] =>
			steps.flatMap((e, d) => {
				if (d >= i || !e.kinds.has('select') || !cte.has(d)) return [];
				const checked = logic.some((l) => {
					if (l.start < e.node.end || l.start > steps[i]!.node.start) return false;
					let uses = false;
					walk(l, (n) => void (n.type === 'Identifier' && e.defs.has(n.name) && (uses = true)));
					return uses;
				});
				return checked ? [d] : [];
			});
		// a constant written in the code goes in as SQL (a number, a boolean, null: nothing to escape); any other value
		// is bound as a parameter
		const literal = (v: N) =>
			v.type === 'Literal' && (typeof v.value === 'number' || typeof v.value === 'boolean' || v.value === null);
		const sub = (d: number, col: string) => `sql\`(select \${${cte.get(d)}.${col}} from \${${cte.get(d)}})\``;

		const refs = steps.map((_, i) => refsOf(i));
		const cols = new Map<number, Set<string>>(); // the columns later parts read of each part
		for (const r of refs.flat()) cols.set(r.from, new Set([...(cols.get(r.from) ?? []), r.col]));

		const render = (i: number): { code: string; notes: string[] } => {
			const s = steps[i]!;
			const q = s.queries[0];
			const calls = chainOf(q);
			const edits: Array<{ start: number; end: number; text: string }> = [];
			const notes: string[] = [];
			const mine = refs[i]!.filter((r) => cte.has(r.from));
			for (const r of refs[i]!.filter((r) => !cte.has(r.from))) {
				notes.push(`${m(mod, r.node)} comes from ${lineOf(steps[r.from]!.node)}, which is left out below`);
			}
			const guards = guardsOf(i).filter((d) => !mine.some((r) => r.from === d));
			const values = calls.find((c) => c.name === 'values')?.node;
			// the part the rows come from: a check, or a part that may return no row or many
			const sources = [...new Set([...guards, ...mine.filter((r) => rows[r.from] !== 'one').map((r) => r.from)])];
			if (calls[0]?.name === 'insert' && values?.arguments[0]?.type === 'ObjectExpression' && sources.length === 1) {
				const from = sources[0]!;
				const fields = values.arguments[0].properties.map((p: N) => {
					const key = m(mod, p.key);
					const v = p.shorthand ? p.key : p.value;
					const ref = mine.find((r) => r.node === v);
					if (ref) return `${key}: ${ref.from === from ? `${cte.get(from)}.${ref.col}` : sub(ref.from, ref.col)}`;
					return `${key}: sql\`${literal(v) ? String(v.value) : `\${${m(mod, v)}}`}\``;
				});
				edits.push({
					start: values.callee.object.end,
					end: values.end,
					text: `.select((qb) => qb.select({ ${fields.join(', ')} }).from(${cte.get(from)}))`,
				});
				notes.push(
					guards.includes(from)
						? `no row from ${cte.get(from)} (the check failed): nothing is written, so throw when nothing comes back`
						: rows[from] === 'maybe'
						? `${cte.get(from)} may return no row: then nothing is written, so check what comes back`
						: `one row for each row ${cte.get(from)} returns`,
				);
			} else {
				for (const r of mine) {
					const many = rows[r.from] === 'many';
					const isEq = r.parent?.type === 'CallExpression' && r.parent.callee.type === 'Identifier'
						&& r.parent.callee.name === 'eq' && r.parent.arguments[1] === r.node;
					if (many && isEq) {
						edits.push({
							start: r.parent.start,
							end: r.parent.end,
							text: `inArray(${m(mod, r.parent.arguments[0])}, db.select({ ${r.col}: ${
								cte.get(r.from)
							}.${r.col} }).from(${cte.get(r.from)}))`,
						});
					} else {
						edits.push({ start: r.node.start, end: r.node.end, text: sub(r.from, r.col) });
						if (many) notes.push(`${cte.get(r.from)} may return many rows: the subquery fails then`);
					}
				}
				for (const d of guards) {
					notes.push(
						`only when ${cte.get(d)} has a row (the check): add exists(db.select().from(${cte.get(d)})) to the where`,
					);
				}
			}
			// a write whose rows a later part reads returns them
			const wanted = cols.get(i);
			if (
				wanted && !calls.some((c) => c.name === 'returning')
				&& (s.kinds.has('insert') || s.kinds.has('update') || s.kinds.has('delete'))
			) {
				const table = m(mod, calls[0]!.node.arguments[0]);
				edits.push({
					start: q.end,
					end: q.end,
					text: `.returning({ ${[...wanted].map((c) => `${c}: ${table}.${c}`).join(', ')} })`,
				});
			}
			// a check on this part: a filter in the statement
			for (const l of logic) {
				let uses = false;
				walk(l, (n) => void (n.type === 'Identifier' && s.defs.has(n.name) && (uses = true)));
				if (uses && l.start > s.node.end) {
					notes.push(`the check at ${lineOf(l)}, as a filter: add its condition to the where`);
				}
			}
			let code = '';
			let pos = q.start;
			for (const e of edits.sort((a, b) => a.start - b.start)) {
				code += mod.text.slice(pos, e.start) + e.text;
				pos = e.end;
			}
			code += mod.text.slice(pos, q.end);
			// a builder over lines (`db\n  .insert(…)\n  .values(…)`) on one line, without its root
			code = code.replaceAll(/\/\* @__PURE__ \*\/\s*/g, '').replaceAll(/\s*\n\s*\./g, '.').replaceAll(/\s+/g, ' ')
				.replace(/^\w+\./, '');
			return { code, notes };
		};

		const lines: string[] = [];
		for (const i of kept) {
			const { code, notes } = render(i);
			const comment = notes.length ? `  // ${notes.join('; ')}` : '';
			lines.push(
				cte.has(i)
					? `const ${cte.get(i)} = db.$with('${cte.get(i)}').as(db.${code});${comment}`
					: `const result = await db${cte.size ? `.with(${[...cte.values()].join(', ')})` : ''}.${code};${comment}`,
			);
		}
		if (readBack !== undefined) {
			const names = [...steps[readBack]!.defs].filter((d) => used.has(d)).join(', ');
			lines.push(
				`const result = await db.with(${[...cte.values()].join(', ')}).select().from(${cte.get(readBack)});`
					+ `  // ${names}: the rows the code uses, from ${cte.get(readBack)}`,
			);
		}
		for (const [i, j] of conflicting) {
			lines.push(
				`// ${lineOf(steps[i]!.node)} ${short(m(mod, steps[i]!.node), 60)}: left out, as it would not see the rows `
					+ `${lineOf(steps[j]!.node)} writes. Fold it into that ${j === final ? 'query' : `part (${cte.get(j)})`}, `
					+ 'or compute it from what that part returns',
			);
		}
		return {
			rule: 'roundtrip.transaction-cte',
			code: lines.join('\n'),
			note: 'in place of the transaction: one statement, so one round trip, atomic, and no migration. Each part '
				+ 'sees the database from before the statement and reads earlier parts only through their returning '
				+ 'columns; every part runs, and no row may be changed by two parts. Foreign-key checks run at the end of '
				+ 'the statement, after every part, so an update of a row the inserts reference (a counter, a balance) '
				+ 'never waits behind them',
		};
	};

	/** `flat`: every statement of the block, the steps among them */
	const sequenceFindings = (mod: ParsedModule, steps: Step[], inTx: boolean, flat: N[]): Finding[] => {
		const out: Finding[] = [];
		const at = (s: Step) => `${mod.file}:${s.line}`;
		// an if: its test, then the query it runs (the if's own text starts with what the branch does first)
		const label = (s: Step) =>
			s.conditional && s.queries[0]
				? `${at(s)}  if (${short(m(mod, s.node.test), 50)}) … ${short(m(mod, s.queries[0]))}`
				: `${at(s)}  ${short(m(mod, s.node))}`;
		// the longest chain of steps that need each other: what overlapping can't remove
		const depth: number[] = [];
		steps.forEach((s, i) => {
			depth[i] = s.trips.n + Math.max(0, ...[...s.deps].map((d) => depth[d]!));
		});
		const now = steps.reduce((a, s) => add(a, s.trips), { n: 0, perItem: 0 });
		const possible = Math.max(...depth);
		// the statements between the queries: work outside the database (awaited), and logic (checks, branches)
		const others = flat.filter((s) => !steps.some((st) => st.node === s));
		const outside = others.filter((s) => {
			let awaits = false;
			walk(s, (n) => void (n.type === 'AwaitExpression' && (awaits = true)));
			return awaits;
		});
		const logic = [
			...others.filter((s) => ['IfStatement', 'ThrowStatement', 'SwitchStatement'].includes(s.type)),
			...steps.filter((s) => s.conditional).map((s) => s.node),
		];
		const lineOfStmt = (s: N) => `${mod.file}:${lineOfNode(mod, s)}`;

		// an interactive transaction whose queries wait on each other's results: each wait is a round trip with the
		// transaction's locks held. In the database, the whole body is one round trip.
		if (inTx && steps.length >= 3 && steps.some((s) => s.deps.size)) {
			// the driver waits for BEGIN before the callback runs, and for COMMIT after: two round trips of their own
			const withCommit = fmt(add(now, { n: 2, perItem: 0 }));
			const dependent = steps.filter((s) => s.deps.size).length;
			const f: Finding = {
				rule: 'roundtrip.interactive-transaction', // its actions: one statement (transaction-cte), or a procedure
				at: at(steps[0]!),
				steps: flat.map((s) => `${lineOfStmt(s)}  ${short(m(mod, s))}`),
				trips: { now: withCommit, possible: '1' },
				why: `an interactive transaction of ${steps.length} queries, ${dependent} of them waiting on earlier results`
					+ (logic.length ? ', with checks in JS between them' : '')
					+ `: ${withCommit} round trips with the begin and the commit, its locks held across all of them`,
			};
			// the procedure is written by the user (or an LLM) in drizzle's procedure DSL, in the schema: drizzle-kit compiles
			// it to PL/pgSQL and migrates it with the tables. The advice names the API and what to port, and writes no SQL.
			// the statements in the order to port them: updates of rows that inserts reference first
			const { moved } = updatesFirst(steps);
			const portOrder = [...flat];
			for (const { update, before } of moved) {
				portOrder.splice(portOrder.indexOf(update.node), 1);
				portOrder.splice(portOrder.indexOf(before.node), 0, update.node);
			}
			const procedure: Action[] = [
				{
					rule: 'roundtrip.transaction-procedure',
					code: `// in the schema, next to the tables (import { procedure, PgError } from 'drizzle-orm/pg-core')\n`
						+ `export const <name> = procedure('<name>', { <arg>: 'int' | 'bigint' | 'numeric' | 'text' | 'boolean' }, ({ args, sql }) => {\n`
						+ portOrder.map((s) =>
							`\t// port ${lineOfStmt(s)}  ${short(m(mod, s), 90)}`
							+ (moved.some((x) => x.update.node === s) ? '  (moved first: see the note)' : '')
						).join('\n')
						+ '\n});',
					note: 'the body is never run in JS: drizzle-kit generate / push compiles it to PL/pgSQL and puts it in a '
						+ 'migration, from the schema like the tables. Each query becomes a sql`…` statement (columns and tables '
						+ 'interpolate; a row it reads: .one(), or .maybeOne() and .found for a check), a throw becomes throw new '
						+ 'PgError(code, message), and the result a flat record. Values the JS computes outside those types '
						+ '(dates, uuids) come from SQL instead: now(), gen_random_uuid(). Where a check reads a row a later write '
						+ 'depends on, read it with for update'
						+ (moved.length ? `. Order: ${movedNote(mod, moved)}` : ''),
				},
				{
					rule: 'roundtrip.transaction-procedure',
					code: 'const result = await db.call(<name>, { … });',
					note: 'in place of the transaction: one round trip. The call runs as one statement, so it is atomic',
				},
			];
			const logicQuestion: Question = {
				id: `${at(steps[0]!)}.procedure`,
				ask: `Can this logic run in the database? ${
					logic.map((s) => `${lineOfStmt(s)}: ${short(m(mod, s), 70)}`).join('; ')
				}`,
				answers: [
					{ answer: 'yes', because: 'a procedure runs the whole transaction in one round trip', do: procedure },
					{
						answer: 'no (it needs JS: a library, another service, app state)',
						because: 'then the transaction stays: the checks need the results back in JS'
							+ (steps.some((s, i) => s.kinds.has('update') && i < steps.length - 1)
								? '. Keep its updates as late as it allows, right before the commit: from an update to the commit its '
									+ 'rows stay locked, a round trip per query in between, and every other call writing them waits that long '
									+ '(measured, 16 sessions on one row at a 2 ms round trip: 406 calls/s with the lock held for one round trip)'
								: ''),
						do: [],
					},
				],
			};

			// One statement: a statement is atomic on its own, and data-modifying CTEs pass values from part to part through
			// returning. It takes plain queries only, each run once, none of them inside a branch.
			const CTE_KINDS = new Set<Kind>(['select', 'insert', 'update', 'delete', 'count']);
			const oneStatement = steps.every((s) =>
				!s.conditional && !s.loop && !s.tx && s.trips.n === 1 && s.queries.length === 1
				&& [...s.kinds].every((k) => CTE_KINDS.has(k))
			);
			if (outside.length) {
				f.why += `. It also awaits work outside the database (${outside.map(lineOfStmt).join(', ')}), `
					+ 'which neither one statement nor a procedure can do, and which holds the locks for as long as it takes';
				f.do = [{
					rule: 'roundtrip.transaction-procedure',
					code: 'take that work out of the transaction: read what it needs first, call it, then open the transaction '
						+ 'for the writes (or after the commit, if it may run on committed data)',
					note: "what is left is a transaction of queries alone: one db.batch if they don't wait on each other, else "
						+ 'one statement or one procedure',
				}];
			} else if (oneStatement) {
				// what one statement can't do as the transaction does: every part sees the database from before the statement,
				// so a part reading or writing a table an earlier part wrote misses those rows; and a check can only filter
				const conflicts: string[] = [];
				const conflicting = new Map<number, number>(); // step → the earlier step whose writes it would miss
				steps.forEach((s, i) => {
					for (const [j, e] of steps.slice(0, i).entries()) {
						const tables = [...e.writes].filter((t) => s.reads.has(t) || s.writes.has(t));
						if (!tables.length) continue;
						conflicting.set(i, j);
						conflicts.push(
							`${at(s)} ${s.writes.has(tables[0]!) ? 'writes' : 'reads'} ${tables.join(', ')}, which ${at(steps[j]!)} `
								+ 'writes: in one statement it would not see those rows. Fold it into that write (set the values '
								+ 'there), or use what that part returns',
						);
						break;
					}
				});
				// a statement gives back the last query's rows alone: what the code uses from an earlier part (returns it, passes
				// it on) must be selected by the last query
				const used = new Set<string>();
				for (const o of others) {
					if (logic.includes(o)) continue; // a check becomes a filter: its values stay in the statement
					walkAll(o, (n) => void (n.type === 'Identifier' && used.add(n.name)));
				}
				const lost = steps.slice(0, -1).flatMap((s, i) => {
					const names = [...s.defs].filter((d) => used.has(d));
					return names.length
						? [
							`${at(s)} gives ${names.join(', ')}, which the code uses after the queries: only the last query's rows `
							+ `come back from one statement, so have it select ${names.length > 1 ? 'them' : 'it'} from q${i + 1}`,
						]
						: [];
				});
				const checks = logic.map((l) =>
					`${lineOfStmt(l)} ${
						short(m(mod, l), 60).replace(/;$/, '')
					}: make it a filter on the query it checks (… where <the condition>), `
					+ 'and throw in the app when no row comes back: nothing was written then'
				);
				const statement = cteStatement(mod, steps, conflicting, logic, used);
				const issues = [...checks, ...conflicts, ...lost];
				if (!issues.length) {
					f.do = [statement];
				} else {
					f.question = {
						id: `${at(steps[0]!)}.one-statement`,
						ask: `Can these change, so the transaction fits one statement? ${
							issues.map((x, i) => `(${i + 1}) ${x}`).join(' ')
						}`,
						answers: [
							{
								answer: 'yes',
								because: 'one statement with CTEs: one round trip, atomic, nothing to migrate',
								do: [statement],
							},
							logic.length
								? { answer: 'no', do: [], then: [logicQuestion] }
								: {
									answer: 'no',
									because: 'a procedure runs its statements in turn, each seeing the ones before: one round trip',
									do: procedure,
								},
						],
					};
				}
			} else if (logic.length) {
				f.question = logicQuestion;
			} else {
				f.do = procedure;
			}
			out.push(f);
			return out; // the pairwise findings below are parts of this one
		}

		// a write, then a read of the table it wrote: `returning` gives the written rows back in the same statement
		const [w, r] = steps;
		if (
			steps.length === 2 && w!.trips.n === 1 && r!.trips.n === 1 && !w!.conditional && !r!.conditional
			&& (w!.kinds.has('update') || w!.kinds.has('insert')) && r!.kinds.has('select') && r!.kinds.size === 1
			&& [...w!.writes].some((t) => r!.reads.has(t)) && !/returning/.test(m(mod, w!.node))
		) {
			out.push({
				rule: 'roundtrip.write-then-read',
				at: at(w!),
				steps: steps.map(label),
				trips: { now: '2', possible: '1' },
				why: `the read is of the table the write just changed: when it reads the rows written, ${'`'}returning${'`'} `
					+ 'gives them back in the same statement, and nothing can change them in between',
				do: [{
					rule: 'roundtrip.write-then-read',
					code: `${m(mod, w!.queries[0]).replaceAll(/\s*\n\s*\./g, '.').replaceAll(/\s+/g, ' ')}.returning()`,
					note: 'when the read filters the same rows as the write; else, the pipeline below',
				}],
			});
		}

		// steps waiting for others they don't need
		// the steps that can go out together: those of one level, a step's level being one more than the highest of the
		// steps it needs (none: level 1). Steps of a level never need each other, and what they need has run before the
		// first of them. The first level with two or more; none, and nothing here can go out at once
		const level: number[] = [];
		steps.forEach((s, i) => (level[i] = 1 + Math.max(0, ...[...s.deps].map((d) => level[d]!))));
		const together = [...new Set(level)].sort((a, b) => a - b).find((l) => level.filter((x) => x === l).length >= 2);
		// a write before a read or write of the same table: they must stay in order. A write whose SQL can't be read
		// (db.execute) may touch any table, before or after
		const written = (s: Step) =>
			s.queries.some((q) => /\.execute\(/.test(m(mod, q))) ? new Set([...s.writes, ANY_TABLE]) : s.writes;
		const touches = (tables: Set<string>, t: string) => t === ANY_TABLE || tables.has(t) || tables.has(ANY_TABLE);
		const conflict = (a: Step, b: Step) =>
			[...written(a)].some((t) => touches(b.reads, t) || touches(written(b), t))
			|| [...written(b)].some((t) => touches(a.reads, t));
		// they go out where the first of them is: a step that must follow another on a table (a write to what it reads,
		// say) goes only when that one goes too, or ran before
		const independent: Step[] = [];
		for (const s of together === undefined ? [] : steps.filter((_, i) => level[i] === together)) {
			const i = steps.indexOf(s);
			const start = independent.length ? steps.indexOf(independent[0]!) : i;
			const blocked = steps.slice(start, i).some((o) => !independent.includes(o) && conflict(o, s));
			if (!blocked) independent.push(s);
		}
		if (now.n > possible && steps.every((s) => !s.loop) && independent.length >= 2) {
			// db.batch/pipeline/parallel take queries, not promises: a helper qualifies when it returns one query, once it
			// returns the query itself instead of awaiting it
			const helpers = [...new Set(independent.flatMap((s) => s.helpers))];
			const blocking = helpers.filter((h) => !returnsQuery(h));
			const builders = !blocking.length && steps.every((s) => !s.kinds.has('multi') && !s.conditional && !s.tx);
			const ordered = independent.some((s, i) =>
				[...written(s)].some((t) => independent.slice(i + 1).some((o) => touches(o.reads, t) || touches(written(o), t)))
			);
			// the queries as written, on one line each: code to paste, not to read
			const list = independent.map((s) =>
				s.queries.map((q) =>
					m(mod, q.type === 'AwaitExpression' ? q.argument : q).replaceAll(/\s*\n\s*\./g, '.').replaceAll(/\s+/g, ' ')
				).join(', ')
			).join(',\n\t');
			const n = independent.length;
			const names = (prefix: string) => `[${independent.map((_, i) => `${prefix}${i + 1}`).join(', ')}]`;
			// the helpers, rewritten to return their query: whichever method is picked
			const prep: Action[] = helpers.map((h) => ({
				rule: 'roundtrip.helper-returns-query',
				code: m(h.mod, h.node).replace(/^async\s+/, '').replaceAll(/return\s+await\s+/g, 'return ').replaceAll(
					/\n\s*/g,
					' ',
				),
				note: `${h.mod.file}:${lineOfNode(h.mod, h.node)}: return the query, not its result, so the call `
					+ 'can go into db.batch / db.pipeline / db.parallel (callers that await it get the same rows)',
				at: `${h.mod.file}:${lineOfNode(h.mod, h.node)}`,
				name: h.name,
			}));
			// db.pipeline is right wherever the code runs: one connection, one round trip. db.parallel pays only with
			// connections already open and to spare, and queries heavy enough for the server to gain by running them at once
			const parallelNote = ordered
				? ' Keep db.pipeline here: it runs them in this order, which db.parallel would not.'
				: ` On a long-running server with a pool of open connections to spare, db.parallel (the same call) can be faster `
					+ `when the queries are heavy (scans, aggregates: a millisecond or more each), as the server runs them at once `
					+ `(measured, 3 queries of 6.6 ms: 11.6 ms against 21.7). It trades database load for that: one request keeps ${n} `
					+ `backends busy instead of one, on the cores every other request needs, so under load the gain shrinks (66 `
					+ `against 77 ms at 16 requests at once) while the pressure stays. For lookups it gains nothing: the same time `
					+ `with ${n} connections instead of one. In a serverless function, or with a small pool, it can only wait for `
					+ `connections.`;
			const f: Finding = {
				rule: inTx ? 'roundtrip.sequential-in-transaction' : 'roundtrip.sequential',
				at: at(steps[0]!),
				steps: steps.map(label),
				trips: { now: fmt(now), possible: String(possible) },
				why: `${independent.length} of these don't use each other's results but wait for each other: `
					+ `${fmt(now)} round trips where ${possible} would do`
					+ (inTx ? ', with the transaction (and its locks) held across all of them' : '')
					// the counts are for when every if runs its queries: say which ifs
					+ when(
						independent.filter((s) => s.conditional && s.node.type === 'IfStatement').map((s) => ({
							at: at(s),
							conds: [short(m(mod, s.node.test), 60)],
						})),
					),
			};
			if (inTx) {
				if (builders && independent.length === steps.length && !outside.length) {
					// nothing but independent queries: db.batch is this transaction, pipelined
					f.rule = 'roundtrip.transaction-as-batch';
					f.trips.now = fmt(add(now, { n: 2, perItem: 0 })); // with the begin and the commit, which the batch's one round trip includes
					// the batch is one transaction in the database: updates of rows that inserts reference go first
					const { order, moved } = updatesFirst(steps);
					const batchList = order.map((s) =>
						s.queries.map((q) =>
							m(mod, q.type === 'AwaitExpression' ? q.argument : q).replaceAll(/\s*\n\s*\./g, '.').replaceAll(
								/\s+/g,
								' ',
							)
						).join(
							', ',
						)
					).join(',\n\t');
					f.do = [...prep, {
						rule: 'roundtrip.transaction-as-batch',
						code: `const ${
							moved.length ? `[${order.map((s) => `r${steps.indexOf(s) + 1}`).join(', ')}]` : names('r')
						} = await db.batch([\n\t${
							batchList.replaceAll(
								/\b\w+\.(?=(select|selectDistinct|insert|update|delete|\$count|execute|query)\b)/g,
								'db.',
							)
						},\n]);`,
						note:
							`in place of the transaction: db.batch runs them in one transaction, pipelined: one round trip, where `
							+ `the begin, these ${steps.length} statements and the commit take ${
								steps.length + 2
							}. It pipelines behind a transaction pooler too`
							+ (moved.length
								? `. Order: ${movedNote(mod, moved)}; they don't use each other's results, so the order is free`
								: ''),
					}];
				} else {
					f.do = [{
						rule: 'roundtrip.sequential-in-transaction',
						code: outside.length
							? `move the work outside the database (${outside.map(lineOfStmt).join(', ')}) before the transaction, `
								+ 'then the queries can go into one db.batch in its place'
							: `inline the queries of ${
								blocking.map((h) => h.name).join(', ') || 'the helpers'
							}, so they can go into one `
								+ 'db.batch in place of the transaction'
								// a helper of several queries may need its own earlier results: those stay after the batch
								+ (() => {
									const chained = steps.filter((s) => s.trips.n > 1 && s.helpers.some((h) => blocking.includes(h)));
									return chained.length
										? `. ${
											chained.map((s) => `${s.helpers.map((h) => h.name).join(', ')} runs ${s.trips.n} queries`).join(
												'; ',
											)
										}: one that needs an `
											+ "earlier one's result (an update of what a select read) stays after the batch, in order "
											+ `(${possible} round trips in all)`
										: '';
								})(),
					}];
				}
			} else {
				// db.pipeline takes queries: one as written, or the call of a helper that returns its query. It sends them on
				// one connection in one round trip and settles each; a check of each status after it throws as awaiting
				// them in turn would. Each statement stays where it is and reads its query's result: only the queries move
				const strip = (x: N): N => {
					while (
						['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(
							x?.type,
						)
					) {
						x = x.expression;
					}
					return x;
				};
				const exprOf = (s: Step): N | undefined => {
					const q = s.queries.length === 1 ? s.queries[0] : undefined;
					return q && strip(q.type === 'AwaitExpression' ? q.argument : q);
				};
				const oneLine = (x: N) => m(mod, x).replaceAll(/\s*\n\s*\./g, '.').replaceAll(/\s+/g, ' ');
				// the builder that goes in the list, and the callback of a `.then(fn)` on it, which then runs on its result
				// (a .then makes a promise, which the list doesn't take). A .catch or .finally stays out
				const split = (s: Step): { builder: N; map?: N } | undefined => {
					const q = exprOf(s);
					if (q?.type !== 'CallExpression' || q.callee.type !== 'MemberExpression') return q && { builder: q };
					const name = q.callee.property.name;
					if (name === 'catch' || name === 'finally') return undefined;
					if (name !== 'then') return { builder: q };
					if (q.arguments.length !== 1 || !isFn(q.arguments[0])) return undefined;
					const inner = strip(q.callee.object);
					return inner.type === 'CallExpression' && inner.callee.type === 'MemberExpression'
							&& ['then', 'catch', 'finally'].includes(inner.callee.property.name)
						? undefined
						: { builder: inner, map: q.arguments[0] };
				};
				const item = (s: Step): string | undefined => {
					const q = split(s);
					if (!q || s.conditional || s.tx || s.kinds.has('multi') || s.kinds.has('bulk')) return undefined;
					if (!s.kinds.has('call') && s.trips.n !== 1) return undefined;
					if (s.helpers.some((h) => !returnsQuery(h))) return undefined;
					return oneLine(q.builder);
				};
				const items = independent.map(item);
				// the one await of the statement, of its query
				const awaitOf = (s: Step): N | undefined => {
					const found: N[] = [];
					walk(s.node, (x) => void (x.type === 'AwaitExpression' && found.push(x)));
					const q = exprOf(s);
					const a = found.length === 1 ? found[0] : undefined;
					return a && q && strip(a.argument).start === q.start && strip(a.argument).end === q.end ? a : undefined;
				};
				// the db the queries go through: a query's root (`db`, `ctx.db`), a helper call's db argument
				const dbOf = (s: Step): string | undefined => {
					const q = exprOf(s);
					if (!q) return undefined;
					if (!s.kinds.has('call')) {
						return /^([\w$]+(?:\s*\.\s*[\w$]+)*?)\s*\.\s*(?:select|selectDistinct|selectDistinctOn|insert|update|delete|\$count|execute|query)\b/
							.exec(m(mod, q))?.[1]?.replaceAll(/\s+/g, '');
					}
					const arg = q.type === 'CallExpression'
						? q.arguments.find((a: N) => /^(?:db|tx|database|[\w$]+\.db|c\.get\(['"]db['"]\))$/i.test(m(mod, a)))
						: undefined;
					return arg && m(mod, arg);
				};
				// the names a statement gives a value to: what a query moved above it must not read
				const assigned = (st: N): Set<string> => {
					const out = new Set<string>();
					if (st.type === 'VariableDeclaration') {
						st.declarations.forEach((d: N) => patternNames(d.id).forEach((x) => out.add(x)));
					}
					walk(st, (x) => {
						if (x.type === 'AssignmentExpression') patternNames(x.left).forEach((y) => out.add(y));
						if (x.type === 'UpdateExpression' && x.argument.type === 'Identifier') out.add(x.argument.name);
					});
					return out;
				};
				const reads = (x: N): Set<string> => {
					const out = new Set<string>();
					walkAll(x, (y) => void (y.type === 'Identifier' && out.add(y.name)));
					return out;
				};
				// the list's code, and its edits when the change is mechanical; `manual`: why it is not
				const piped = (): { code: string; edits?: Edit[]; manual?: string } | undefined => {
					if (items.some((x) => x === undefined)) return undefined;
					const awaits = independent.map(awaitOf);
					const dbs = new Set(independent.map(dbOf));
					const [db] = dbs;
					// names no other code of the file has, nor another pipeline suggested in it
					const taken = pipeNames.get(mod) ?? new Set<string>();
					const prefix = ['p', 'q', 'r', 's', 'res', 'piped', 'sent'].find((b) =>
						!taken.has(b) && independent.every((_, i) =>
							!new RegExp(`\\b${b}${i + 1}\\b`).test(mod.text)
						)
					) ?? 'p';
					taken.add(prefix);
					pipeNames.set(mod, taken);
					const vars = independent.map((_, i) => `${prefix}${i + 1}`);
					const first = independent[0]!;
					const manual = (why: string) => ({
						code: [
							`const [${vars.join(', ')}] = await ${db ?? 'db'}.pipeline([`,
							...items.map((x) => `\t${x},`),
							']);',
							...vars.map((v) => `if (${v}.status === 'rejected') throw ${v}.reason;`),
							`// then ${vars.map((v) => `${v}.value`).join(', ')} where the code used each result`,
						].join('\n'),
						manual: why,
					});
					const unawaited = independent.filter((_, i) => !awaits[i]);
					if (unawaited.length) {
						return manual(`${unawaited.map(at).join(', ')}: the query isn't awaited on its own in its statement`);
					}
					if (!db) return manual('the db each query goes through is not plain to see');
					if (dbs.size !== 1) return manual(`the queries go through different dbs (${[...dbs].join(', ')})`);
					for (const s of independent.slice(1)) {
						const between = flat.filter((st) => st.start >= first.node.end && st.end <= s.node.start);
						const uses = reads(exprOf(s)!);
						const set = between.find((st) => [...assigned(st)].some((x) => uses.has(x)));
						if (set) return manual(`${at(s)} reads what ${lineOfStmt(set)} sets, above which it would move`);
						// a write that moves above a statement that may leave (a return, a throw) or waits on other work
						// would run where today it doesn't
						const writes = s.writes.size > 0 || s.helpers.some((h) => writesOf(h));
						const leaves = writes && between.find((st) => {
							if (independent.some((o) => o.node === st)) return false; // the list's own: they go with it
							let out = false;
							walk(st, (x) =>
								void (/^(?:Return|Throw|Break|Continue)Statement$|^AwaitExpression$/.test(x.type) && (out = true)));
							return out;
						});
						if (leaves) {
							return manual(`${at(s)} writes, and ${lineOfStmt(leaves)} before it may leave or wait on other work`);
						}
					}
					const lineStart = mod.text.lastIndexOf('\n', first.node.start - 1) + 1;
					const ind = /^[ \t]*$/.test(mod.text.slice(lineStart, first.node.start))
						? mod.text.slice(lineStart, first.node.start)
						: '';
					// the file's indent: a tab, or its narrowest run of spaces
					// (a comment's ` * ` is no indent)
					const unit = /^\t/m.test(mod.text)
						? '\t'
						: ' '.repeat(
							Math.min(
								...[...mod.text.matchAll(/^( +)[^\s*]/gm)].map((x) =>
									x[1]!.length
								),
								8,
							) || 2,
						);
					// a query as written, over its lines: a comment or a template in it stays as it is. Its lines move
					// from under its statement to under the list
					const written = (s: Step): string => {
						const q = split(s)!.builder;
						const from = mod.text.lastIndexOf('\n', s.node.start - 1) + 1;
						const own = /^[ \t]*/.exec(mod.text.slice(from, s.node.start))![0];
						return m(mod, q).split('\n').map((
							l,
							i,
						) => (i === 0 ? l : `${ind}${unit}${l.startsWith(own) ? l.slice(own.length) : l.trimStart()}`)).join('\n');
					};
					const head = (ind: string, list: string[], u: string) =>
						[
							`const [${vars.join(', ')}] = await ${db}.pipeline([`,
							...list.map((x) => `${u}${x},`),
							']);',
							...vars.map((v) => `if (${v}.status === 'rejected') throw ${v}.reason;`),
						].join(`\n${ind}`);
					// each statement with its result in place of its await; `await q;` alone goes
					const rewritten = independent.map((s, i) => {
						const a = awaits[i]!;
						const map = split(s)!.map;
						if (s.node.type === 'ExpressionStatement' && strip(s.node.expression) === a && !map) return '';
						// an async callback's result is awaited, as the .then did
						const value = map ? `${map.async ? 'await ' : ''}(${m(mod, map)})(${vars[i]}.value)` : `${vars[i]}.value`;
						return mod.text.slice(s.node.start, a.start) + value + mod.text.slice(a.end, s.node.end);
					});
					const edits: Edit[] = independent.map((s, i) => {
						if (i === 0) {
							const text = head(ind, independent.map(written), unit) + (rewritten[0] ? `\n${ind}${rewritten[0]}` : '');
							return { path: mod.path, start: s.node.start, end: s.node.end, text };
						}
						if (rewritten[i]) return { path: mod.path, start: s.node.start, end: s.node.end, text: rewritten[i]! };
						// a statement that goes takes its line with it
						const from = mod.text.lastIndexOf('\n', s.node.start - 1);
						const alone = /^[ \t]*$/.test(mod.text.slice(from + 1, s.node.start));
						return { path: mod.path, start: alone ? from : s.node.start, end: s.node.end, text: '' };
					});
					const prepEdits = helpers.map(returnQueryEdits);
					const fired = helpers.filter((_, i) => !prepEdits[i]);
					if (fired.length) {
						return manual(
							`${
								fired.map((h) => h.name).join(', ')
							}: a call of it doesn't await it, and a query it returned would not run`,
						);
					}
					return {
						code: [head('', items as string[], '\t'), ...rewritten.filter(Boolean)].join('\n'),
						edits: [...prepEdits.flat() as Edit[], ...edits],
					};
				};
				const p = piped();
				// the helper rewrites, to read: those that change (the edits are the pipeline's, all or none)
				const shownPrep = prep.filter((_, i) => returnQueryEdits(helpers[i]!)?.length !== 0);
				const pipeNote =
					'one round trip on one connection. db.pipeline settles each query and never throws: the checks '
					+ 'after it throw the first failure, in list order, as awaiting them in turn does. What changes: a later '
					+ 'query runs even when an earlier one fails. Behind a transaction pooler (PgBouncer, Supavisor, a Neon '
					+ '-pooler host) each query is its own transaction, so it goes out in a round trip of its own; db.batch still '
					+ 'sends them in one.' + parallelNote;
				const pipe: Action | undefined = p && {
					rule: 'roundtrip.sequential',
					code: p.code,
					note: (ordered ? 'in this order, which a write before a read of the same table needs: ' : '') + pipeNote,
					...(p.edits ? { edits: p.edits } : {}),
				};
				if (p?.manual) f.manual = p.manual;
				const writes = independent.some((s) =>
					s.writes.size > 0 || s.tx || s.kinds.has('bulk') || s.queries.some((q) => /\.for\(/.test(m(mod, q)))
					|| s.helpers.some((h) => writesOf(h))
				);
				if (!pipe) {
					const odd = independent.filter((_, i) => items[i] === undefined);
					const waits = blocking.map((h) => h.name);
					f.manual = odd.map((s) =>
						`${at(s)}: ${
							s.conditional
								? 'an if'
								: s.tx
								? 'a transaction'
								: s.helpers.some((h) => !returnsQuery(h))
								? `${
									s.helpers.filter((h) => !returnsQuery(h)).map((h) => h.name).join(', ')
								} awaits more than its one query`
								: 'more than one query'
						}`
					).join('; ');
					f.why += odd.length
						? `. ${
							odd.map((s) => at(s)).join(', ')
						} can't go into db.pipeline as written: it takes queries, not an if, `
							+ `a transaction or a function that awaits${waits.length ? ` (${waits.join(', ')})` : ''}`
						: '';
					f.do = [...prep, {
						rule: 'roundtrip.sequential',
						code: `const ${names('p')} = await db.pipeline([\n\t${
							independent.map((s, i) => items[i] ?? `<the query of ${at(s)}>`).join(',\n\t')
						},\n]);\n${
							independent.map((_, i) => `if (p${i + 1}.status === 'rejected') throw p${i + 1}.reason;`).join('\n')
						}`,
						note: (waits.length
							? `${waits.join(', ')} await more than one query: each can return its queries for the list, or take `
								+ 'the results of the ones before it. '
							: '')
							+ "An if's query that is a cheap read can go in the list unconditionally, its result used only when the "
							+ 'test holds. Then use each pN.value where the code used its result. ' + pipeNote,
					}];
					// with writes, the pipeline is one answer of the failure question, not the advice
					if (writes) {
						const piped = f.do;
						delete f.do;
						f.question = failure(piped);
					}
				} else if (!writes) {
					f.do = [...shownPrep, pipe];
				} else {
					f.question = failure([...shownPrep, pipe]);
				}
				function failure(piped: Action[]): NonNullable<Finding['question']> {
					// what happens on a failure is what the code means: today the queries after it don't run, and what ran
					// before it stays written. Each way of sending them at once changes that in its own way
					const batch: Action[] = builders
						? [...prep, {
							rule: 'roundtrip.sequential',
							code: `const ${names('r')} = await db.batch([\n\t${list},\n]);`,
							note: 'one transaction, pipelined: one round trip',
						}]
						: [{
							rule: 'roundtrip.sequential',
							code: `inline the queries of ${
								blocking.map((h) => h.name).join(', ') || 'the ifs'
							} (db.batch takes queries, not calls), then await db.batch([…])`,
						}];
					return {
						id: `${at(steps[0]!)}.failure`,
						ask: 'Some of these write. Today a failure stops the queries after it, and what ran before it stays '
							+ 'written. What should happen when one fails?',
						answers: [
							{
								answer: 'the others still run',
								because: ordered
									? 'db.pipeline sends them at once, in this order, which a write before a read of the same table needs'
									: 'db.pipeline sends them at once',
								do: piped,
							},
							{
								answer: 'all or none',
								because: 'db.batch runs them in one transaction: a failure undoes the ones before it, which today stay',
								do: batch,
							},
							{
								answer: 'stop at the first failure, as now',
								because: 'then each waits for the one before it: the round trips stay',
								do: [],
							},
						],
					};
				}
			}
			out.push(f);
		}

		// a read, then writes that add to and take from the same table what it read: a set made to match a list. The
		// list decides it alone: a delete of the rest and an insert of the missing, with no read
		const reader = (r: Step) => r.kinds.has('select') && !(r.conditional && r.mayExit);
		const synced = new Set<Step>();
		for (const r of steps) {
			if (!reader(r)) continue;
			const i = steps.indexOf(r);
			const after = steps.filter((s) => s.deps.has(i));
			const table = [...r.reads].find((t) =>
				after.some((s) => s.kinds.has('insert') && s.writes.has(t))
				&& after.some((s) => s.kinds.has('delete') && s.writes.has(t))
			);
			if (!table) continue;
			const writes = after.filter((s) => s.writes.has(table));
			writes.forEach((s) => synced.add(s));
			out.push({
				rule: 'roundtrip.check-then-act',
				at: at(r),
				steps: [label(r), ...writes.map(label)],
				trips: { now: fmt([r, ...writes].reduce((t, s) => add(t, s.trips), { n: 0, perItem: 0 })), possible: '1' },
				why: `a read of ${table}, then an insert of what it lacks and a delete of what it has too many: the rows are `
					+ 'made to match a list, which decides them alone. Between the read and the writes another writer can add '
					+ 'or take rows, and the insert then fails on a unique key or the set ends up off (a race)',
				do: [{
					rule: 'roundtrip.check-then-act',
					code: [
						'await db.batch([',
						`\tdb.delete(${table}).where(and(eq(${table}.<owner>, <id>), sql\`\${${table}.<item>} <> all(\${sql.param(ids)})\`)),`,
						`\tdb.insert(${table}).values(ids.map((item) => ({ <owner>: <id>, <item>: item }))).onConflictDoNothing(),`,
						']);',
					].join('\n'),
					note: "no read: one round trip, atomic, whatever another writer did in between. The insert's on conflict "
						+ 'needs a unique index on (<owner>, <item>); with an empty list, the delete takes every row, as '
						+ 'deleting all the current ones does',
				}],
			});
		}
		// the names the code computes from a read's rows between it and a step (`const next = nextDate(row)`), which the
		// step uses: then its values come from JS, and the read stays
		const computed = (r: Step, s: Step): string[] => {
			const between = flat.filter((st) => st.start >= r.node.end && st.end <= s.node.start);
			// what comes from the rows, one name from another: `params = { f: row.f }`, then `next = nextDate(params)`
			const derived = new Set<string>(r.defs);
			const out = new Set<string>();
			for (const st of between) {
				if (st.type !== 'VariableDeclaration') continue;
				let fromRead = false;
				walkAll(st, (n) => void (n.type === 'Identifier' && derived.has(n.name) && (fromRead = true)));
				if (!fromRead) continue;
				st.declarations.forEach((d: N) =>
					patternNames(d.id).forEach((x) => {
						derived.add(x);
						if (s.uses.has(x)) out.add(x);
					})
				);
			}
			return [...out];
		};

		// a step that needs an earlier one's result
		for (const s of steps) {
			for (const i of s.deps) {
				const r = steps[i]!;
				const same = [...r.reads].filter((t) => s.writes.has(t));
				if (synced.has(s)) continue;
				if (reader(r) && same.length && (s.conditional || s.kinds.has('update') || s.kinds.has('insert'))) {
					const js = computed(r, s);
					const race = inTx && /\.for\(/.test(m(mod, r.node))
						? 'the select locks the row, and holds the lock across both round trips'
						: inTx
						? "the transaction doesn't make this safe: a plain select takes no lock, so at read committed another "
							+ "writer can change or delete the row between them (unless the select has .for('update'))"
						: 'another writer can change or delete the row between them (a race)';
					out.push({
						rule: 'roundtrip.check-then-act',
						at: at(r),
						steps: [label(r), label(s)],
						trips: { now: String(r.trips.n + s.trips.n), possible: js.length ? String(r.trips.n + s.trips.n) : '1' },
						why: `the result of a read of ${same.join(', ')} decides a write to it: ${race}`
							+ (js.length
								? `. The write's values come from JS over the rows read (${js.join(', ')}), so the read stays`
								: ''),
						do: js.length
							? [{
								rule: 'roundtrip.check-then-act',
								code: 'update … set <the values from JS> where <key> = … and <what the code checked> returning …   '
									+ '(no row returned: it changed in between)',
								note: "the check in the update's where: still two round trips, but no race, as the row must still be "
									+ 'as it was read. One round trip needs the computation in SQL, or a procedure (db.call)',
							}]
							: [
								{
									rule: 'roundtrip.check-then-act',
									code: "update … where <the condition> returning …   (no row returned: it didn't match)",
									note: 'update-if-exists: one statement, atomic. returning gives the new values: when the code needs '
										+ 'the ones from before (to clean up what the update unlinks), use RETURNING OLD.* on Postgres 18, '
										+ "or keep the read with .for('update') in a transaction",
								},
								{
									rule: 'roundtrip.check-then-act',
									code:
										'insert … on conflict (<key>) do update set …   (drizzle: .onConflictDoUpdate({ target, set }))',
									note: 'update or insert: one statement, atomic',
								},
							],
					});
				} else if (
					(r.kinds.has('insert') || r.kinds.has('update')) && s.trips.n === 1 && !s.conditional && !s.kinds.has('call')
					&& /returning/.test(m(mod, r.node))
				) {
					// a CTE's parts all run on the snapshot from before the statement: the second can't see the rows the first
					// wrote, only what it returned. When it reads or writes that table, one statement would miss them.
					const touched = [...s.reads, ...s.writes].filter((t) => r.writes.has(t));
					const callProcedure: Action = {
						rule: 'roundtrip.dependent',
						code:
							"// in the schema: export const <name> = procedure('<name>', { … }, ({ args, sql }) => { <both statements> });\n"
							+ 'const result = await db.call(<name>, { … });',
						note:
							'drizzle-kit compiles the procedure to PL/pgSQL and migrates it with the schema; one round trip, atomic',
					};
					out.push({
						rule: 'roundtrip.dependent',
						at: at(r),
						steps: [label(r), label(s)],
						trips: { now: String(r.trips.n + s.trips.n), possible: '1' },
						why: 'the second statement only needs what the first one returned',
						...touched.length && {
							why: `the second statement needs what the first returned, and ${
								touched.length > 1
									? 'reads or writes tables'
									: `${s.writes.has(touched[0]!) ? 'writes' : 'reads'} ${touched[0]}`
							} `
								+ 'the first wrote: one statement of CTEs would not see those rows (its parts share the snapshot from before it), '
								+ 'so only a procedure joins them',
							do: [callProcedure],
						},
					} as Finding);
					if (touched.length) continue;
					out[out.length - 1]!.question = {
						id: `${at(r)}.dependent`,
						ask: 'Does anything run between them besides passing the returned values on (a check, another service)?',
						answers: [
							{
								answer: 'no',
								because: 'a data-modifying CTE runs both in one statement, atomically: one round trip',
								do: [{
									...cteStatement(mod, [r, s], new Map(), []),
									rule: 'roundtrip.dependent',
									note: 'SQL: with q1 as (insert … returning id) <second statement> … (select id from q1). One row '
										+ 'from q1: a subquery in .values(), which fails loudly on any other count; none or many: '
										+ 'insert … select … from q1, a row per row',
								}],
							},
							{
								answer: 'yes',
								because: 'logic between the statements needs the result in JS, unless it moves into a procedure',
								do: [callProcedure],
							},
						],
					};
				}
			}
		}
		return out;
	};

	/** The insert a loop step makes: the step's one query, or the one statement of a transaction the step opens
	 *  (`await db.transaction(async (tx) => { await tx.insert(…)… })`: one commit per chunk, as `atomic: false`
	 *  does). `db`: what the bulkInsert is called on, the transaction's db for the latter. `kept`: whether the
	 *  insert's result reaches the code (in the transaction, only as its return value) */
	const chunkInsert = (st: Step): { q: N; db: N; inTxCall: boolean; kept: boolean } | undefined => {
		const q0 = st.queries.length === 1 ? st.queries[0] : undefined;
		if (!q0) return undefined;
		const q = q0.type === 'AwaitExpression' ? q0.argument : q0;
		const isInsert = (n: N) => n?.type === 'CallExpression' && chain(n).calls[0]?.name === 'insert';
		if (st.kinds.size === 1 && st.kinds.has('insert')) {
			return isInsert(q) ? { q, db: chain(q).root, inTxCall: false, kept: true } : undefined;
		}
		if (!st.tx || st.kinds.size !== 1) return undefined;
		const cb = chain(q).calls.find((c) => c.name === 'transaction')?.node.arguments[0];
		if (!cb || !isFn(cb)) return undefined;
		const only = cb.body.type === 'BlockStatement'
			? (cb.body.body.length === 1 ? cb.body.body[0] : undefined)
			: cb.body;
		const expr = only?.type === 'ExpressionStatement'
			? only.expression
			: only?.type === 'ReturnStatement'
			? only.argument
			: only;
		const inner = expr?.type === 'AwaitExpression' ? expr.argument : expr;
		if (!isInsert(inner)) return undefined;
		return { q: inner, db: chain(q).root, inTxCall: true, kept: only?.type !== 'ExpressionStatement' };
	};

	/** A loop that inserts in chunks, one multi-row insert each: db.bulkInsert takes all the rows, makes the chunks and
	 *  pipelines them. An upsert keeps its onConflictDoUpdate / onConflictDoNothing as the option of that name; not
	 *  where the rows `returning` gives are used for more than their count (bulkInsert returns none). Today each chunk
	 *  commits on its own; bulkInsert runs them in one transaction unless `atomic: false`, which sends them one after
	 *  another as now: what a failure should do is the question, except inside a transaction, where the loop is all
	 *  or none already */
	const chunkFinding = (mod: ParsedModule, loop: N, inner: Step[], inTx: boolean): Finding | undefined => {
		const ins = inner.length === 1 ? chunkInsert(inner[0]!) : undefined;
		if (!ins) return undefined;
		const { calls } = chain(ins.q);
		if (calls.some((c) => c.name === 'onDuplicateKeyUpdate')) return undefined;
		const conflict = calls.find((c) => c.name === 'onConflictDoUpdate' || c.name === 'onConflictDoNothing');
		const conflictArg = conflict?.node.arguments[0];
		const conflictOpt = conflict
			&& `${conflict.name}: ${
				conflictArg ? m(mod, conflictArg).replaceAll(/\s+/g, ' ').replaceAll(/,\s*([}\]])/g, ' $1') : 'true'
			}`;
		const target = conflict?.name === 'onConflictDoUpdate' && conflictArg?.type === 'ObjectExpression'
			? conflictArg.properties.find((p: N) => p.type === 'Property' && (p.key.name ?? p.key.value) === 'target')?.value
			: undefined;
		const body: N[] = loop.body.type === 'BlockStatement' ? loop.body.body : [loop.body];
		// `returning` for the count alone (`result.length`): the result's rowCount says that
		let counted: string | undefined;
		// in a transaction, returning counts only as the transaction's return value, which is not followed here
		if (calls.some((c) => c.name === 'returning') && ins.inTxCall && ins.kept) return undefined;
		if (calls.some((c) => c.name === 'returning') && !ins.inTxCall) {
			const d = inner[0]!.node.type === 'VariableDeclaration' ? inner[0]!.node.declarations[0] : undefined;
			if (d?.id.type !== 'Identifier') return undefined;
			const name = d.id.name;
			let other = false;
			walkAncestors({ type: 'Program', body }, (n: N, up: N[]) => {
				if (n.type !== 'Identifier' || n.name !== name || n === d.id) return;
				const p = up[up.length - 2]; // the last is n itself
				if (!(p?.type === 'MemberExpression' && p.object === n && !p.computed && p.property.name === 'length')) {
					other = true;
				}
			});
			if (other) return undefined;
			counted = name;
		}
		// all the rows, from the chunk's: `data.slice(i, i + n).map(f)` and `batch.map(f)` with `const batch =
		// data.slice(…)` are `data.map(f)`; a for-of over chunks is their `.flat()`
		const locals = new Map<string, N>();
		for (const st of body) {
			if (st.type === 'VariableDeclaration') {
				for (const d of st.declarations) if (d.id.type === 'Identifier' && d.init) locals.set(d.id.name, d.init);
			}
		}
		const loopVar = loop.type === 'ForOfStatement' && loop.left.type === 'VariableDeclaration'
			? loop.left.declarations[0]?.id
			: undefined;
		const whole = (n: N, depth = 0): string | undefined => {
			if (depth > 4 || !n) return undefined;
			if (n.type === 'Identifier') {
				if (loopVar?.type === 'Identifier' && n.name === loopVar.name) return `${m(mod, loop.right)}.flat()`;
				const init = locals.get(n.name);
				return init ? whole(init, depth + 1) : undefined;
			}
			if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed) {
				const method = n.callee.property.name;
				if (method === 'slice') return m(mod, n.callee.object);
				if (['map', 'flatMap', 'filter'].includes(method)) {
					const base = whole(n.callee.object, depth + 1);
					return base && `${base}.${method}(${n.arguments.map((a: N) => m(mod, a)).join(', ')})`;
				}
			}
			return undefined;
		};
		const values = calls.find((c) => c.name === 'values')?.node.arguments[0];
		const insert = calls.find((c) => c.name === 'insert')?.node.arguments[0];
		if (!values || !insert) return undefined;
		const rows = (whole(values) ?? '<all the rows>').replaceAll(/\s*\n\s*\./g, '.').replaceAll(/\s+/g, ' ')
			.replaceAll(/,\s*([}\]])/g, ' $1');
		// what else the loop does (counters, logs): the change has to carry it over. Not the chunk's locals, nor the
		// count of `returning` rows, which the rowCount note covers
		const mentions = (n: N, name: string) => {
			let seen = false;
			walkAll(n, (x: N) => void (x.type === 'Identifier' && x.name === name && (seen = true)));
			return seen;
		};
		const rest = body.filter((st) =>
			st !== inner[0]!.node && st.type !== 'VariableDeclaration' && !(counted && mentions(st, counted))
		);
		const call = (extra: string[]) => {
			const opts = [...(conflictOpt ? [conflictOpt] : []), ...extra];
			return `await ${m(mod, ins.db)}.bulkInsert(${m(mod, insert)}, ${rows}${
				opts.length ? `, { ${opts.join(', ')} }` : ''
			});`;
		};
		const size = loop.type === 'ForStatement' && loop.update?.type === 'AssignmentExpression'
				&& loop.update.operator === '+='
			? m(mod, loop.update.right)
			: undefined;
		const at = `${mod.file}:${lineOfNode(mod, loop)}`;
		const what = conflict ? 'an upsert' : 'an insert';
		const notes = [
			`it makes the chunks itself, sized to the rows (up to 64 a statement, fewer for wide rows), under the `
			+ `parameter limit${size ? `; pass chunk: ${size} to keep ${size} rows a statement` : ''}`,
			// with no more rows than a chunk the loop makes one statement already
			`the round trips go only when a call has more rows than ${size ? `one chunk (${size})` : 'one chunk'}: with `
			+ 'fewer, the loop already sends one statement, and the change is less code',
			...(target
				? [
					`rows with the same ${m(mod, target)} are sent once, the last of them: today a repeat in one chunk fails `
					+ '("ON CONFLICT DO UPDATE command cannot affect row a second time"), and across chunks the later one wins',
				]
				: []),
			...(counted ? [`it returns no rows: ${counted}.length becomes the result's rowCount`] : []),
			...(rest.length
				? [
					`the loop also runs ${
						rest.map((st) => short(m(mod, st).replaceAll(/\s+/g, ' ').replace(/;$/, ''))).join('; ')
					}: carry that over`,
				]
				: []),
			...bulkDriverNote(),
		].join('. ');
		const finding: Finding = {
			rule: 'roundtrip.loop-chunked-insert',
			at,
			steps: [`${at}  ${short(m(mod, loop))}`, ...inner.map((s) => `${mod.file}:${s.line}  ${short(m(mod, s.node))}`)],
			trips: { now: ins.inTxCall ? '3 per chunk' : '1 per chunk', possible: '1' },
			why:
				`${what} per chunk${ins.inTxCall ? ', each in a transaction of its own (begin, the statement, commit)' : ''}, `
				+ 'each waiting for the one before it: db.bulkInsert takes all the rows and pipelines the chunks, one '
				+ 'round trip',
		};
		if (inTx) {
			finding.do = [{
				rule: 'roundtrip.loop-chunked-insert',
				code: call([]),
				note: `the chunks pipeline in this transaction, so a failure does what it does now. ${notes}`,
			}];
			return finding;
		}
		finding.question = {
			id: `${at}.failure`,
			ask: 'Today each chunk commits on its own: when one fails, the chunks before it stay written. What should '
				+ 'happen when one fails?',
			answers: [
				{
					answer: 'none are written',
					because: 'db.bulkInsert runs the chunks in one transaction, pipelined: one round trip',
					do: [{ rule: 'roundtrip.loop-chunked-insert', code: call([]), note: notes }],
				},
				{
					answer: 'the chunks before it stay, as now',
					because: 'with atomic: false each chunk commits on its own and they go out one after another, as now: '
						+ 'the round trips stay, the loop goes, and the error carries insertedRows. Inside an open '
						+ 'transaction it throws: there leave atomic out',
					do: [{ rule: 'roundtrip.loop-chunked-insert', code: call(['atomic: false']), note: notes }],
				},
			],
		};
		return finding;
	};

	/** the findings of reads a loop runs the same for every item, and what they are about */
	const invariantOf = new Map<Finding, { mod: ParsedModule; loop: N; same: Invariant[] }>();
	/** the tests of the ifs `node` is in, inside the function it is in (or after `from`): what has to hold for it to run */
	const conditionsOf = (xm: ParsedModule, node: N, from?: number): string[] => {
		let start = from ?? 0;
		if (from === undefined) {
			walkAll(xm.ast, (n) => {
				if (n.end < node.start || n.start > node.end) return false;
				if (isFn(n) && n.start <= node.start && node.end <= n.end) start = Math.max(start, n.start);
			});
		}
		const out: string[] = [];
		walkAll(xm.ast, (n) => {
			if (n.end < node.start || n.start > node.end) return false;
			if (n.type !== 'IfStatement' || n.start < start) return;
			const inside = (b: N) => !!b && b.start <= node.start && node.end <= b.end;
			if (inside(n.consequent)) out.push(short(m(xm, n.test), 60));
			else if (inside(n.alternate)) out.push(`!(${short(m(xm, n.test), 60)})`);
		});
		return out;
	};
	/** `. Only when …` for the steps that run under ifs */
	const when = (xs: Array<{ at: string; conds: string[] }>): string => {
		const some = xs.filter((x) => x.conds.length);
		return some.length
			? `. Not every item runs ${some.length === xs.length && xs.length === 1 ? 'it' : 'all of them'}: `
				+ some.map((x) => `${x.at} only when ${x.conds.join(' and ')}`).join('; ')
			: '';
	};
	const invariantFinding = (mod: ParsedModule, loop: N, same: Invariant[]): Finding => {
		const at = `${mod.file}:${lineOfNode(mod, loop)}`;
		const per = same.reduce((t, x) => add(t, x.fn ? summary(x.fn) : { n: 1, perItem: 0 }), { n: 0, perItem: 0 });
		const name = (x: Invariant, i: number) => {
			const base = x.fn?.name.replace(/^(?:get|fetch|find|load|list|select|read|query)(?=[A-Z])/, '') ?? '';
			if (!base) return `same${i + 1}`;
			const v = base[0]!.toLowerCase() + base.slice(1);
			return v === x.fn!.name ? `${v}Rows` : v; // never the function's own name
		};
		const where = (x: Invariant) => `${x.mod.file}:${lineOfNode(x.mod, x.node)}`;
		// the ifs around it in the loop, and in each function on the way to it
		const condsOf = (x: Invariant) => [
			...(x.sites ?? []).flatMap((s, i) => conditionsOf(s.mod, s.node, i === 0 ? loop.start : undefined)),
			...conditionsOf(x.mod, x.node, x.sites?.length ? undefined : loop.start),
		];
		const hoist = (xs: Invariant[]): Action => {
			const inside = xs.filter((x) => x.via.length);
			return {
				rule: 'roundtrip.loop-invariant',
				code: [
					`// before the loop at ${at}: the same for every item`,
					...xs.map((x) => `const ${name(x, same.indexOf(x))} = await ${short(m(x.mod, x.node), 110)};`),
				].join('\n'),
				note: inside.length
					? `then hand ${inside.length === 1 ? 'it' : 'them'} in, in place of the call${
						inside.length === 1 ? '' : 's'
					} at `
						+ `${inside.map((x) => `${where(x)} (in ${x.via.join(' › ')})`).join(', ')}: say as an option `
						+ `the function${new Set(inside.map((x) => x.via[0])).size === 1 ? ` ${inside[0]!.via[0]}` : 's'} takes, `
						+ `used when given (\`params.${
							name(inside[0]!, same.indexOf(inside[0]!))
						} ?? await …\`), so its other callers `
						+ "don't change"
					: `and use ${xs.length === 1 ? 'it' : 'them'} in the loop`,
			};
		};
		const clean = same.filter((x) => !x.written?.length);
		const touched = same.filter((x) => x.written?.length);
		const tables = [...new Set(touched.flatMap((x) => x.written!))];
		const writes = touched.some((x) => x.maybe) ? "writes, or may through SQL the scan can't read," : 'writes';
		const f: Finding = {
			rule: 'roundtrip.loop-invariant',
			at,
			steps: same.map((x) =>
				`${where(x)}  ${short(m(x.mod, x.node))}${x.via.length ? `  (in ${x.via.join(' › ')})` : ''}${
					x.written?.length
						? `  [reads ${x.written.join(', ')}, which the loop ${x.maybe ? 'may write' : 'writes'}]`
						: ''
				}`
			),
			trips: { now: `${fmt({ n: 0, perItem: per.n + per.perItem })}`, possible: fmt(per) },
			why:
				`${
					same.length === 1 ? 'a read runs' : `${same.length} reads run`
				} for every item with the same inputs: nothing `
				+ `${same.length === 1 ? 'it reads' : 'they read'} comes from the item or from what the loop changes`
				+ (touched.length
					? `. ${
						clean.length
							? `${clean.length} of them read${
								clean.length === 1 ? 's' : ''
							} no table the loop writes, so once, before the loop, gives the same rows; `
							: ''
					}`
						+ `${touched.length === 1 ? 'one reads' : `${touched.length} read`} ${
							tables.join(', ')
						}, which the loop ${writes}: `
						+ 'once up front, each item sees the rows from before the loop'
					: ', and the loop writes none of their tables. Once, before the loop, gives the same rows')
				+ when(same.map((x) => ({ at: where(x), conds: condsOf(x) })))
				+ (same.some((x) => condsOf(x).length)
					? '. Hoisted, it runs once for every call, even when no item gets there: hoist it when most do, or fetch it '
						+ 'the first time an item needs it and keep it for the rest'
					: ''),
			...(clean.length ? { do: [hoist(clean)] } : {}),
			...(touched.length
				? {
					question: {
						id: `${at}.sees-writes`,
						ask:
							`The loop ${writes} ${tables.join(', ')}. Should an item's ${
								touched.map((x) => x.fn?.name ?? 'read').join(', ')
							} see `
							+ 'what the items before it wrote there?',
						answers: [
							{
								answer: 'no: the rows from before the loop will do',
								because: 'a setting, a calibration or a history that one run barely moves',
								do: [hoist(touched)],
							},
							{ answer: "yes: each item has to see the earlier ones'", do: [] },
						],
					},
				}
				: {}),
		};
		invariantOf.set(f, { mod, loop, same });
		return f;
	};

	/** A loop's advice, inside a transaction: on its `tx`. db.pipeline and db.batch would run on another connection, outside
	 *  the transaction, and commit even when it rolls back; the transaction has no pipeline of its own, so the items
	 *  become one statement */
	const inTransaction = (f: Finding, inTx: boolean, step: Step): Finding => {
		if (!inTx || f.rule === 'roundtrip.loop-sequential') return f;
		const onTx = (a: Action): Action => ({
			...a,
			code: a.code.replaceAll(/\bdb\.(?=bulkInsert|bulkUpdate|insert|update|delete|select)/g, 'tx.'),
		});
		const txNote = "on the transaction's tx, so it commits or rolls back with the rest";
		if (f.rule === 'roundtrip.loop') {
			const k = step.kinds;
			const code = k.has('insert') && !k.has('update')
				? 'await tx.bulkInsert(<table>, items.map((item) => ({ … })));'
				: [
					'// every item gets the same values: one update for all of them',
					'await tx.update(<table>).set({ … }).where(sql`${<table>.<key>} = any(${sql.param(keys)})`);',
					'// values of its own for each item:',
					'await tx.bulkUpdate(<table>, items.map((item) => ({ <key>: item.<key>, … })), { by: <table>.<key> });',
				].join('\n');
			return {
				...f,
				why: `${f.why}, inside a transaction`,
				do: [{
					rule: 'roundtrip.loop',
					code,
					note: `one statement for all items, ${txNote}. Not db.pipeline: it runs on another connection, outside the `
						+ 'transaction, and commits each query even when the transaction rolls back. Inline what the helper '
						+ 'does per item when the loop calls one',
				}],
			};
		}
		const fix = (as?: Action[]) => as?.map(onTx);
		return {
			...f,
			...(f.do ? { do: fix(f.do) } : {}),
			...(f.question
				? { question: { ...f.question, answers: f.question.answers.map((a) => ({ ...a, do: fix(a.do) ?? [] })) } }
				: {}),
		};
	};

	const loopFinding = (mod: ParsedModule, loop: N, step: Step, inner: Step[], carried: string[] = []): Finding => {
		const at = `${mod.file}:${lineOfNode(mod, loop)}`;
		const kinds = step.kinds;
		const only = (k: Kind) => kinds.size === 1 && kinds.has(k);
		const steps = inner.map((s) => `${mod.file}:${s.line}  ${short(m(mod, s.node))}`);
		const base = {
			at,
			steps,
			trips: { now: `${fmt(step.trips)}`, possible: inner.length > 1 ? String(inner.length) : '1' },
		};
		// one item's work decides the next's: they can't go at once, whatever the queries are
		if (carried.length) {
			const names = carried.map((c) => `\`${c}\``).join(', ');
			const claims = [...step.writes].some((w) => w !== '*' && w !== '?');
			return {
				...base,
				rule: 'roundtrip.loop-sequential',
				// with a claim: the items, their options, the claim and its rerun; else one query per read the loop makes
				trips: { now: base.trips.now, possible: claims ? '4' : String(inner.length) },
				why: `each item waits for the one before it: the loop changes ${names}, and the next item's queries read `
					+ `${
						carried.length === 1 ? 'it' : 'them'
					}. That order is the code's logic (a greedy claim, a running total), `
					+ "so the items can't go at once as written. The order can stay in JS: read up front what every item could "
					+ 'use, then decide in memory',
				do: [
					{
						rule: 'roundtrip.loop-sequential',
						code: [
							'// 1. the items, in one query',
							'const rows = await db.select().from(<items>).where(sql`${<items>.id} = any(${sql.param(ids)})`);',
							'// 2. what each item would look at, for all of them in one query: the first <n> of each',
							"const options = db.select().from(<candidates>).where(<the item's filter>).orderBy(<order>).limit(<n>).as('o');",
							'const all = await db.select().from(<items>).innerJoinLateral(options, sql`true`)',
							'  .where(sql`${<items>.id} = any(${sql.param(ids)})`);',
							`// 3. the loop in JS, in the same order and with the same code: it updates ${carried.join(', ')} `
							+ 'with no query',
							'const picked = decide(rows, all);',
							...(claims
								? [
									'// 4. the claim, for all items in one statement: only the rows that are still free',
									'const got = await db.update(<candidates>).set({ <status>: <claimed> })',
									'  .where(and(sql`${<candidates>.id} = any(${sql.param(picked.map((p) => p.id))})`, <still free>))',
									'  .returning({ id: <candidates>.id });',
									'// an id it did not return was taken in the meantime: run 2–4 again for those items alone',
									'// (almost always none); the other writes go after it, in one statement each (db.bulkInsert)',
								]
								: [
									'// 4. the writes it decides, after the loop: one statement each kind (db.bulkInsert, db.bulkUpdate)',
								]),
						].join('\n'),
						note:
							`${
								claims ? 'about 4 round trips' : `${inner.length} round trip${inner.length > 1 ? 's' : ''}`
							} whatever the item count, with the logic `
							+ 'still in JS and no work moved to the database. '
							+ (claims
								? 'Step 2 reads the first <n> for each item before any is claimed, so an item whose <n> all go to '
									+ "earlier ones is left with none: step 4's rerun covers it too. "
								: '')
							+ 'A read that depends on what earlier items wrote in other ways has to stay in the loop',
					},
					...(claims
						? [{
							rule: 'roundtrip.loop-sequential',
							code: [
								'// the claim as a drizzle procedure (drizzle-orm/pg-core procedure(), compiled by drizzle-kit):',
								'// it locks the rows, keeps the ones still free and claims them, in one call',
								"const { claimed } = await db.call(claimRows, { ids: picked.map((p) => p.id).join(',') });",
							].join('\n'),
							note: 'in place of step 4, when its check is plain SQL: no race with a concurrent claimer, and no rerun. '
								+ 'Keep the choosing in JS. It needs a drizzle-kit that creates procedures. A procedure takes and '
								+ 'returns scalars only, so the ids go in as one text (string_to_array in its SQL) and it returns a '
								+ 'count: read back which rows it claimed, or use step 4 when the code needs them',
						}]
						: []),
				],
			};
		}
		if (only('insert')) {
			return {
				...base,
				rule: 'roundtrip.loop-insert',
				why: 'an insert per item: one round trip and one statement each',
				question: {
					id: `${at}.rows`,
					ask: 'How many items does a call usually have?',
					answers: [
						{
							answer: 'up to a few thousand',
							do: [{
								rule: 'roundtrip.loop-insert',
								code: 'await db.insert(<table>).values(items.map((item) => ({ … })));',
								note: 'one statement',
							}],
						},
						{
							answer: 'more',
							do: [{
								rule: 'roundtrip.loop-insert',
								code: 'await db.bulkInsert(<table>, items.map((item) => ({ … })));',
								note: [
									'the bulk path, for large sets: it makes the chunks under the parameter limit and pipelines '
									+ 'them in one transaction (atomic: false commits each on its own)',
									...bulkDriverNote(),
								].join('. '),
							}],
						},
					],
				},
			};
		}
		if (only('update')) {
			return {
				...base,
				rule: 'roundtrip.loop-update',
				why: 'an update per item',
				do: [{
					rule: 'roundtrip.loop-update',
					code: 'await db.bulkUpdate(<table>, rows, { by: <table>.<key> });',
					note: ['one call for all rows', ...bulkDriverNote().map((n) => n.replace('bulkInsert', 'bulkUpdate'))].join(
						'. ',
					),
				}],
			};
		}
		if (only('delete')) {
			return {
				...base,
				rule: 'roundtrip.loop-delete',
				why: 'a delete per item',
				do: [{
					rule: 'roundtrip.loop-delete',
					code: 'await db.delete(<table>).where(sql`${<table>.<key>} = any(${sql.param(keys)})`);',
				}],
			};
		}
		if ([...kinds].every((k) => k === 'select' || k === 'relational' || k === 'count')) {
			// the first n rows of each item: `= any(keys)` would give n rows in all, not n for each
			const perKey = inner.some((s) => s.queries.some((q) => /\.limit\(/.test(m(mod, q))));
			if (perKey) {
				return {
					...base,
					rule: 'roundtrip.n-plus-one',
					why: 'a query per item (N+1), each with a limit of its own: the first rows of each item',
					do: [{
						rule: 'roundtrip.n-plus-one',
						code: [
							"const each = db.select().from(<table>).where(eq(<table>.<key>, sql`k.key`)).orderBy(<order>).limit(<n>).as('each');",
							'const rows = await db.select().from(sql`unnest(${sql.param(keys)}) as k(key)`)',
							'  .innerJoinLateral(each, sql`true`);',
						].join('\n'),
						note: 'one query: a lateral join runs the limited query once per key, in the database. = any(keys) '
							+ "would not do: its limit is for all the keys together. When the item's rows are for one key "
							+ "alone, the loop can also move the query out of an inner loop it doesn't use",
					}],
				};
			}
			return {
				...base,
				rule: 'roundtrip.n-plus-one',
				why: `a query per item (N+1)${inner.length > 1 ? `, ${inner.length} of them in a row` : ''}`,
				do: [
					{
						rule: 'roundtrip.n-plus-one',
						code:
							'const rows = await db.select().from(<table>).where(sql`${<table>.<key>} = any(${sql.param(keys)})`);',
						note: inner.length > 1
							? 'one such query per level: the first for every item, the next keyed by what the first returned '
								+ `(here ${inner.length} queries in all, whatever the item count), then match the rows in JS. `
								+ 'A join would not do: it returns a flat row per pair, not each item with its own list'
							: 'all items in one query, then match the rows to the items in JS',
					},
				],
			};
		}
		return {
			...base,
			rule: 'roundtrip.loop',
			why: 'queries per item, one round trip each',
			do: [{
				rule: 'roundtrip.loop',
				code: 'await db.pipeline(items.map((item) => <the query>));',
				note: 'one round trip; each commits on its own',
			}],
		};
	};

	for (const mod of byPath.values()) {
		// modules without a query read only for the helpers they export, when a query module calls them; a module
		// from outside the folder, for what the folder's code calls
		if (hidden(mod) || TEST_FILE.test(mod.file)) continue;
		if (!CANDIDATE.test(mod.text) && !reachesQueries(mod)) continue;
		const fns: N[] = [];
		const txCallbacks = new Set<N>(); // analyzed from their transaction() call, as one
		walkAll(mod.ast, (n) => {
			if (isFn(n) && n.body) fns.push(n);
			else if (
				n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed
				&& n.callee.property.name === 'transaction' && isFn(n.arguments[0])
			) txCallbacks.add(n.arguments[0]);
		});
		for (const f of fns) if (!txCallbacks.has(f)) analyzeFunction(f, mod, false);
	}
	// the advice is written for drizzle's own Postgres driver (db.pipeline, db.batch, db.bulkInsert, its transactions): a
	// project on another driver is told to switch, where it makes its db
	if (findings.length) {
		for (const mod of byPath.values()) {
			if (hidden(mod) || TEST_FILE.test(mod.file)) continue;
			for (const st of mod.ast.body) {
				const from = st.type === 'ImportDeclaration' && st.importKind !== 'type' ? st.source.value : undefined;
				const to = typeof from === 'string' ? OTHER_DRIVERS[from] : undefined;
				if (!to) continue;
				findings.push({
					rule: 'roundtrip.driver',
					at: `${mod.file}:${lineOfNode(mod, st)}`,
					steps: [`${mod.file}:${lineOfNode(mod, st)}  ${short(m(mod, st))}`],
					trips: { now: '—', possible: '—' },
					why: `this db is made with ${from}; the round-trip advice is written for drizzle's own Postgres driver, `
						+ `${to}, whose db has db.pipeline, db.batch and db.bulkInsert: switch, then apply it`,
					do: [{
						rule: 'roundtrip.driver',
						code: `import { drizzle } from '${to}';`,
						note: 'the same drizzle() and the same queries; it adds db.pipeline, db.batch, db.parallel, db.bulkInsert '
							+ 'and db.bulkUpdate, on the v1 release candidate (npm i drizzle-orm@rc)',
					}],
				});
			}
		}
	}
	findings.sort((a, b) => a.at.localeCompare(b.at, undefined, { numeric: true }));

	// ---- the flow of a function, for the visualiser: its queries and the calls that make some, in the order they
	// run, with the ifs, loops, Promise.alls and transactions around them
	const flowFns = new Map<N, FlowFn>();
	const byId = new Map<string, FlowFn>();
	const atOf = (mod: Module, n: N) => `${mod.file}:${lineOfNode(mod, n)}`;
	const codeOf = (mod: Module, n: N, max = 160) =>
		short(m(mod, n).replaceAll(/\s*\n\s*\./g, '.').replaceAll(/,(\s*[}\]])/g, '$1'), max);
	const EACH = new Set(['map', 'forEach', 'flatMap', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex']);
	// calls that keep a function to run later (a route, a listener, a tool, a job): its body is not this flow's
	const REGISTERS =
		/^(?:register\w*|on|on[A-Z]\w*|once|addEventListener|addListener|subscribe|tool|prompt|resource|use|route|openapi|get|post|put|patch|delete|all|options|head|listen|command|action|task|schemaTask|query|mutation|subscription|procedure|middleware|setInterval|onError|notFound)$/;
	const worse = longer;

	/** `hit`: as if every cache checked has the value, so only its other way runs */
	const tripsOfFlow = (nodes: FlowNode[], hit = false): Trips =>
		nodes.reduce((t, x) => add(t, tripsOfNode(x, hit)), { n: 0, perItem: 0 });
	const tripsOfNode = (x: FlowNode, hit = false): Trips => {
		switch (x.t) {
			case 'query':
				return { n: 1, perItem: 0 };
			case 'call': {
				const f = byId.get(x.fn);
				return (hit ? f?.hit : undefined) ?? f?.trips ?? { n: 0, perItem: 0 };
			}
			case 'if':
				if (hit && x.cache) return tripsOfFlow(x.cache.miss === 'then' ? x.else : x.then, hit);
				return worse(tripsOfFlow(x.then, hit), tripsOfFlow(x.else, hit));
			case 'loop': {
				const b = tripsOfFlow(x.body, hit);
				return { n: 0, perItem: b.n + b.perItem };
			}
			case 'parallel': {
				// at once: as long as the longest of them; one per item, all at once, as long as one item's
				const each = x.items.map((it) => tripsOfFlow(it, hit)).reduce(worse, { n: 0, perItem: 0 });
				return x.perItem ? { n: each.n + each.perItem, perItem: 0 } : each;
			}
			case 'tx':
				return add(tripsOfFlow(x.body, hit), { n: 2, perItem: 0 }); // + begin, + commit
			case 'callback':
				return tripsOfFlow(x.body, hit);
			case 'background':
				return { n: 0, perItem: 0 }; // nothing waits for it
		}
	};
	// a flow holds only what reaches the database: queries, and calls and blocks with some in them
	const hasTrips = (nodes: FlowNode[]) => nodes.length > 0;

	/** a statement after which the statements that follow it don't run */
	const ends = (n: N): boolean => {
		switch (n?.type) {
			case 'ReturnStatement':
			case 'ThrowStatement':
			case 'BreakStatement':
			case 'ContinueStatement':
				return true;
			case 'BlockStatement':
				return n.body.some(ends);
			case 'IfStatement':
				return !!n.alternate && ends(n.consequent) && ends(n.alternate);
			case 'TryStatement':
				return (ends(n.block) && (!n.handler || ends(n.handler.body))) || (!!n.finalizer && ends(n.finalizer));
		}
		return false;
	};
	/** an if on what a cache gave: `const hit = await userCache.get(id); if (!hit) …` or `if (cached) return cached` */
	const CACHE = /cache/i;
	const cacheOf = (mod: ParsedModule, n: N, before: N[]): FlowCache | undefined => {
		const tested = namesIn(n.test);
		for (let j = before.length - 1; j >= 0; j--) {
			const st = before[j];
			if (st?.type !== 'VariableDeclaration') continue;
			for (const d of st.declarations) {
				if (d.id.type !== 'Identifier' || !tested.has(d.id.name)) continue;
				const call = d.init?.type === 'AwaitExpression' ? d.init.argument : d.init;
				if (
					call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed
					|| !/^(?:get|getItem|hget|fetch|read)$/.test(call.callee.property.name)
					|| !CACHE.test(m(mod, call.callee.object))
				) continue;
				const v = d.id.name;
				const t = n.test;
				// `!v`, `v == null`, `v === undefined`: the if's own way is the miss
				const missThen = (t.type === 'UnaryExpression' && t.operator === '!' && t.argument.type === 'Identifier'
					&& t.argument.name === v)
					|| (t.type === 'BinaryExpression' && /^[!=]==?$/.test(t.operator) && t.operator.startsWith('=')
						&& [t.left, t.right].some((s: N) => s.type === 'Identifier' && s.name === v)
						&& [t.left, t.right].some((s: N) =>
							(s.type === 'Literal' && s.value === null) || (s.type === 'Identifier' && s.name === 'undefined')
						));
				return {
					name: codeOf(mod, call.callee.object, 40),
					key: codeOf(mod, call.arguments[0] ?? call, 60),
					miss: missThen ? 'then' : 'else',
				};
			}
		}
		return undefined;
	};
	const flowOf = (nodes: N[], mod: ParsedModule): FlowNode[] => {
		const out: FlowNode[] = [];
		for (let i = 0; i < nodes.length; i++) {
			const n = nodes[i];
			const cache = n?.type === 'IfStatement' ? cacheOf(mod, n, nodes.slice(0, i)) : undefined;
			// `if (a) { …; return } rest`: the branch and the rest never run in one call. The rest is the if's other way
			if (n?.type === 'IfStatement') {
				const te = ends(n.consequent);
				const ee = !!n.alternate && ends(n.alternate);
				if (te || ee) {
					visit(n.test, out, mod);
					const then = flowOf([n.consequent], mod);
					const other = n.alternate ? flowOf([n.alternate], mod) : [];
					const at = atOf(mod, n);
					const test = codeOf(mod, n.test, 90);
					// a guard (`if (!user) throw …`) runs nothing on its way out: the rest stays in line. A cache's hit
					// (`if (cached) return cached`) is no guard: the rest is its miss
					if (!cache && ((te && !ee && !then.length) || (ee && !te && !other.length))) {
						if (then.length || other.length) out.push({ t: 'if', at, test, then, else: other });
						continue;
					}
					const rest = te && ee ? [] : flowOf(nodes.slice(i + 1), mod);
					const yes = te ? then : [...then, ...rest];
					const no = ee ? other : [...other, ...rest];
					if (yes.length || no.length) {
						out.push({ t: 'if', at, test, then: yes, else: no, ...(cache ? { cache } : {}) });
					}
					return out;
				}
			}
			const had = out.length;
			visit(n, out, mod);
			const last = out[out.length - 1];
			if (cache && out.length > had && last?.t === 'if' && last.at === atOf(mod, n)) last.cache = cache;
		}
		return out;
	};
	// the functions a function declares inside it, by name: `const run = async () => …; await run()` calls one
	const locals: Array<Map<string, N>> = [];
	const localsOf = (fn: N): Map<string, N> => {
		const out = new Map<string, N>();
		walkAll(fn.body, (n) => {
			if (n === fn) return;
			if (n.type === 'FunctionDeclaration' && n.id) out.set(n.id.name, n);
			else if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFn(n.init)) {
				out.set(n.id.name, n.init);
			}
		});
		return out;
	};
	const localFn = (callee: N): N | undefined => {
		if (callee?.type !== 'Identifier') return undefined;
		for (let i = locals.length - 1; i >= 0; i--) {
			const fn = locals[i]!.get(callee.name);
			if (fn) return fn;
		}
		return undefined;
	};
	/** functions whose bodies a flow took in as its own: a transaction's callback, one run per item, one a wrapper
	 *  runs. They are no entry points of their own */
	const inlined = new Set<N>();
	const bodyOf = (fn: N, mod: ParsedModule): FlowNode[] => {
		locals.push(localsOf(fn));
		try {
			return flowOf(fn.body?.type === 'BlockStatement' ? fn.body.body : [fn.body], mod);
		} finally {
			locals.pop();
		}
	};
	const inline = (fn: N, mod: ParsedModule): FlowNode[] => {
		inlined.add(fn);
		return bodyOf(fn, mod);
	};
	const childrenOf = (n: N): N[] => {
		const out: N[] = [];
		for (const [k, v] of Object.entries(n)) {
			if (k === 'type' || k === 'start' || k === 'end' || !v || typeof v !== 'object') continue;
			if (Array.isArray(v)) out.push(...v.filter((x) => x && typeof x.type === 'string'));
			else if (typeof (v as N).type === 'string') out.push(v);
		}
		return out.sort((a, b) => a.start - b.start);
	};

	const visit = (n: N, out: FlowNode[], mod: ParsedModule): void => {
		if (!n || typeof n !== 'object' || isFn(n)) return; // a function is defined here, not run
		switch (n.type) {
			case 'BlockStatement':
				out.push(...flowOf(n.body, mod));
				return;
			case 'ExpressionStatement': {
				// `notify(db, id);` with no await in it: it runs, and nothing waits for it
				const e = n.expression.type === 'UnaryExpression' && n.expression.operator === 'void'
					? n.expression.argument
					: n.expression;
				let waits = false;
				walk(e, (x) => void (x.type === 'AwaitExpression' && (waits = true)));
				if (e.type === 'CallExpression' && !waits) {
					const body: FlowNode[] = [];
					visitCall(e, body, mod);
					if (body.length) out.push({ t: 'background', at: atOf(mod, n), code: codeOf(mod, e, 90), body });
					return;
				}
				break;
			}
			case 'IfStatement':
			case 'ConditionalExpression': {
				visit(n.test, out, mod);
				const then = flowOf([n.consequent], mod);
				const other = n.alternate ? flowOf([n.alternate], mod) : [];
				if (then.length || other.length) {
					out.push({ t: 'if', at: atOf(mod, n), test: codeOf(mod, n.test, 90), then, else: other });
				}
				return;
			}
			case 'LogicalExpression': {
				visit(n.left, out, mod);
				const right = flowOf([n.right], mod);
				if (right.length) {
					const left = codeOf(mod, n.left, 90);
					const test = n.operator === '&&' ? left : n.operator === '??' ? `${left} == null` : `!(${left})`;
					out.push({ t: 'if', at: atOf(mod, n), test, then: right, else: [] });
				}
				return;
			}
			case 'SwitchStatement': {
				visit(n.discriminant, out, mod);
				const d = codeOf(mod, n.discriminant, 60);
				let rest: FlowNode[] = [];
				for (const c of [...n.cases].reverse()) {
					const body = flowOf(c.consequent, mod);
					if (!body.length && !rest.length) continue;
					rest = [{
						t: 'if',
						at: atOf(mod, c),
						test: c.test ? `${d} === ${codeOf(mod, c.test, 60)}` : 'default',
						then: body,
						else: rest,
					}];
				}
				out.push(...rest);
				return;
			}
			case 'TryStatement': {
				visit(n.block, out, mod);
				const onError = n.handler ? flowOf([n.handler.body], mod) : [];
				if (onError.length) out.push({ t: 'if', at: atOf(mod, n.handler), test: 'on error', then: onError, else: [] });
				if (n.finalizer) visit(n.finalizer, out, mod);
				return;
			}
			case 'ForStatement':
			case 'ForOfStatement':
			case 'ForInStatement':
			case 'WhileStatement':
			case 'DoWhileStatement': {
				visit(n.init, out, mod);
				visit(n.right, out, mod);
				const body = flowOf([n.body, n.update, n.test].filter(Boolean), mod);
				if (body.length) {
					const head = n.type === 'DoWhileStatement'
						? `do … while (${codeOf(mod, n.test, 60)})`
						: short(mod.text.slice(n.start, n.body.start).trim(), 90);
					out.push({ t: 'loop', at: atOf(mod, n), head, body });
				}
				return;
			}
			case 'CallExpression':
				visitCall(n, out, mod);
				return;
		}
		for (const c of childrenOf(n)) visit(c, out, mod);
	};

	const visitCall = (n: N, out: FlowNode[], mod: ParsedModule): void => {
		const callee = n.callee;
		const member = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : undefined;
		// Promise.all([…]) / Promise.all(items.map(async (x) => …)): at once
		if (
			callee.type === 'MemberExpression' && callee.object.name === 'Promise'
			&& /^(all|allSettled|race|any)$/.test(member)
		) {
			const arg = n.arguments[0];
			if (arg?.type === 'ArrayExpression') {
				const items = arg.elements.map((e: N) => flowOf([e], mod)).filter((x: FlowNode[]) => x.length);
				if (items.length) out.push({ t: 'parallel', at: atOf(mod, n), code: `Promise.${member}`, items });
				return;
			}
			const fnArg = arg?.type === 'CallExpression' && arg.callee.type === 'MemberExpression'
					&& EACH.has(arg.callee.property.name)
				? arg.arguments.find(isFn)
				: undefined;
			if (fnArg) {
				visit(arg.callee.object, out, mod);
				const body = inline(fnArg, mod);
				if (body.length) {
					out.push({
						t: 'parallel',
						at: atOf(mod, n),
						code: `Promise.${member}(${codeOf(mod, arg.callee, 60)}(…))`,
						items: [body],
						perItem: true,
					});
				}
				return;
			}
		}
		const q = queryOf(mod, n);
		if (q?.kind === 'transaction') {
			const call = chain(n).calls.find((c) => c.name === 'transaction');
			const cb = call?.node.arguments[0];
			out.push({
				t: 'tx',
				at: atOf(mod, n),
				code: `${codeOf(mod, call?.node.callee ?? n, 60)}(…)`,
				body: cb && isFn(cb) ? inline(cb, mod) : [],
			});
			return;
		}
		if (q) {
			out.push({ t: 'query', at: atOf(mod, n), code: codeOf(mod, n), kind: q.kind, reads: q.reads, writes: q.writes });
			return;
		}
		// the callee's object and the arguments run first
		if (callee.type === 'MemberExpression') visit(callee.object, out, mod);
		// a call that keeps functions to run later (a route, a listener, a tool, wrapped or not): its arguments are no
		// part of this flow, and its functions are entry points of their own
		const name = member ?? (callee.type === 'Identifier' ? callee.name : '');
		const keeps = REGISTERS.test(name) && n.arguments.some((a: N) => isFn(a) || a.type === 'CallExpression');
		for (const a of keeps ? [] : n.arguments) {
			if (!isFn(a)) {
				visit(a, out, mod);
				continue;
			}
			const body = inline(a, mod);
			if (!body.length) continue;
			if (member && EACH.has(member)) {
				out.push({ t: 'loop', at: atOf(mod, n), head: `${codeOf(mod, callee, 60)}(…)`, body, each: true });
			} else out.push({ t: 'callback', at: atOf(mod, a), code: `${codeOf(mod, callee, 60)}(…)`, body });
		}
		// (async () => { … })(): runs here
		if (isFn(callee)) {
			out.push(...inline(callee, mod));
			return;
		}
		const fn = fnOf(mod, callee);
		const local = fn ? undefined : localFn(callee);
		const target = fn?.node.body
			? flowFn(fn.node, fn.mod, fn.name)
			: local
			? flowFn(local, mod, callee.name)
			: undefined;
		if (target?.body.length) {
			out.push({ t: 'call', at: atOf(mod, n), code: codeOf(mod, n, 120), fn: target.id });
		}
	};

	const flowFn = (fn: N, mod: ParsedModule, name: string): FlowFn => {
		const known = flowFns.get(fn);
		if (known) return known;
		const f: FlowFn = {
			id: `${mod.file}:${lineOfNode(mod, fn)}:${fn.start}`,
			name,
			file: mod.file,
			line: lineOfNode(mod, fn),
			end: mod.lineAt(fn.end),
			body: [],
			trips: { n: 0, perItem: 0 },
		};
		flowFns.set(fn, f); // a recursive call: no trips of its own
		byId.set(f.id, f);
		f.body = bodyOf(fn, mod);
		f.trips = tripsOfFlow(f.body);
		const hit = tripsOfFlow(f.body, true);
		if (hit.n !== f.trips.n || hit.perItem !== f.trips.perItem) f.hit = hit;
		return f;
	};

	return {
		findings,
		/** the flow of a function node of a module, and of the app's functions it calls, by id */
		flow(fn: N, path: string, name: string): FlowFn | undefined {
			const mod = byPath.get(path);
			return mod && isFn(fn) && fn.body ? flowFn(fn, mod, name) : undefined;
		},
		/** every function whose flow has been followed so far, by id */
		fns: (): Map<string, FlowFn> => byId,
		/** the function nodes a flow took in as its own (transaction callbacks, per-item callbacks, wrapped ones) */
		inlined: (): Set<N> => inlined,
		/** the flow of a function node already followed */
		flowAt: (fn: N): FlowFn | undefined => flowFns.get(fn),
		/** the function an expression names in a module: a local one, an import's, a namespace member */
		fnAt(path: string, n: N): { node: N; path: string; name: string } | undefined {
			const mod = byPath.get(path);
			const fn = mod && fnOf(mod, n);
			return fn && { node: fn.node, path: fn.mod.path, name: fn.name };
		},
		hasTrips,
	};
}

export function toText(fs: Finding[]): string {
	const out: string[] = [];
	for (const f of fs) {
		out.push(`${f.at}  [${f.rule}]  ${f.trips.now} round trip(s), ${f.trips.possible} needed`);
		out.push(`  ${f.why}`);
		for (const s of f.steps) out.push(`    ${s}`);
		for (const a of f.do ?? []) out.push(...action(a, '  '));
		if (f.question) out.push(...question(f.question, '  '));
		out.push('');
	}
	return out.join('\n');
}

function question(q: Question, pad: string): string[] {
	const out = [`${pad}? ${q.ask}`];
	q.answers.forEach((ans, i) => {
		const last = i === q.answers.length - 1;
		const inner = `${pad}  ${last ? ' ' : '│'}  `;
		out.push(`${pad}  ${last ? '└' : '├'}─ ${ans.answer}${ans.because ? ` — ${ans.because}` : ''}`);
		for (const a of ans.do) out.push(...action(a, inner));
		for (const t of ans.then ?? []) out.push(...question(t, inner));
	});
	return out;
}

function action(a: Action, pad: string): string[] {
	const lines = a.code.split('\n').map((l, i) => `${pad}${i ? '  ' : '+ '}${l}`);
	if (a.note) lines.push(`${pad}  (${a.note})`);
	return lines;
}
