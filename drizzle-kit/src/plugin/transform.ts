// Build time: finds drizzle query chains in a module and rewrites those whose SQL is fixed into calls of a prebuilt
// query (./runtime.ts). The bundler plugins (./vite.ts, ./esbuild.ts, ./webpack.ts) call `transform` on each module
// before they strip its types: the rewrite is spliced into the module's own text, TypeScript included.
//
// A chain qualifies when it starts at `<db>.select|selectDistinct|insert|update|delete|execute|$count(...)` or
// `<db>.query.<table>.findFirst|findMany(...)`, uses only the builder methods below, and is awaited, returned from an
// async function, run by .then()/.catch()/.finally()/.execute(), an element of the list given to Promise.all()
// (allSettled, any, race), or ends in `.prepare()`. Each argument is either
// part of the query (it may only use imports, module-level constants built from them, literals and drizzle-orm
// functions) or a value position (the second argument of eq(), limit(), a set()/values() field, a sql`` substitution,
// an element of a list written out in inArray(), a relational filter's value …). A value position may hold any
// expression: it becomes a placeholder, and the expression is evaluated per call as before. Any other use of a local
// variable leaves the chain alone, since the SQL could change from call to call: inArray() with a list of any length
// is one (eslint-plugin-drizzle's no-variable-length-in-array points to `= any(${sql.param(list)})`, which is a value).
//
// A conditional in a query part (`name ? eq(users.name, name) : undefined`, `dir === 'asc' ? asc(c) : desc(c)`) is a
// switch: its test may be any expression, and each branch is classified like any other query part. The build prebuilds
// every reachable combination of the switches as a query of its own (up to MAX_VERSIONS), and the call site picks one
// with the original tests in a tree of conditionals.
//
// The build evaluates each version once, against drizzle.mock(), in a module it generates next to the app's module
// and loads with jiti: the app's imports (tables, its db for the relations) load as they are, `cloudflare:*` modules
// as stubs. A module the build can't load leaves its queries as they were: the plugin never fails a build.
//
// The call site keeps the chain as it was written, and runs it whenever the build's SQL doesn't fit the call:
//
//   await ((__drizzle_ok(db, __drizzle_assert('set', name) && __drizzle_assert('eq', id))
//     && __drizzle_run(db, __drizzle_s0 || (__drizzle_s0 = { sql: …, params: … }), [name, id]))
//     || db.update(users).set({ name }).where(eq(users.id, id)));
//
// drizzle-orm/prebuilt's $assert checks each value where it goes (an undefined field, a column held in a variable,
// an array in a sql`` template: drizzle would write other SQL, or throw). A call that fails it runs the chain in the
// function it was written in, so it builds, or rejects, the query as it always did, with the same stack. A value that
// reading twice could change (a call, an await) is read once, into a const before the statement. The prebuilt call
// sits on the chain's first line, so every line of the module stays where it was; what spans lines (row builders,
// a late query's builder) goes at the end of the module. Its source map (./sourcemap.ts) maps every piece it copied
// back to where it was written.
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { isFn, loadParser, type N, parseSource, patternNames, walkAll, walkAncestors } from '../scan/ast';
import type { Evaluated } from './evaluate';
import { assemble, type Piece, piece, type SourceMap } from './sourcemap';

export const PARSER_MISSING = "The drizzle plugin needs the 'oxc-parser' package: npm i -D oxc-parser";

// `execute` only as `db.execute(sql…)`; findFirst/findMany as `db.query.<table>.findFirst(…)`
const ENTRY = new Set([
	'select',
	'selectDistinct',
	'insert',
	'update',
	'delete',
	'execute',
	'$count',
	'findFirst',
	'findMany',
]);
const RELATIONAL = new Set(['findFirst', 'findMany']);
const EXPR_METHODS = new Set([
	'select',
	'selectDistinct',
	'insert',
	'update',
	'delete',
	'from',
	'where',
	'having',
	'orderBy',
	'groupBy',
	'leftJoin',
	'rightJoin',
	'innerJoin',
	'fullJoin',
	'returning',
	'onConflictDoNothing',
	'for',
	'execute',
	'$count',
]);
const VALUE_METHODS = new Set(['limit', 'offset']);
// relational filter operators whose value is one parameter (`in`/`notIn` take a list, handled apart)
const RELATIONAL_OPS = new Set([
	'eq',
	'ne',
	'gt',
	'gte',
	'lt',
	'lte',
	'like',
	'notLike',
	'ilike',
	'notIlike',
	'arrayOverlaps',
	'arrayContained',
	'arrayContains',
]);
/** what a module needs to contain for the transform to look at it */
export const CANDIDATE = /\.(select|selectDistinct|insert|update|delete|execute|\$count|findFirst|findMany)\(/;
// like() writes its value as a sql`` substitution does, not encoded by the column (drizzle-orm/prebuilt's rules)
const RAW_OPS = new Set(['like', 'ilike', 'notLike', 'notIlike']);
// the slots of operators on a column: with a left side that isn't one, their value is a sql`` substitution
const COLUMN_SLOTS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'notBetween', 'inArray', 'notInArray']);
// drizzle-orm operators and the argument indexes that are values
const OPS: Record<string, number[]> = {
	eq: [1],
	ne: [1],
	gt: [1],
	gte: [1],
	lt: [1],
	lte: [1],
	like: [1],
	ilike: [1],
	notLike: [1],
	notIlike: [1],
	between: [1, 2],
	notBetween: [1, 2],
};

/** the most versions one query is prebuilt in: 6 independent conditions */
const MAX_VERSIONS = 64;

// package specifiers, resolved from the app: the rewritten module and the generated one use the app's drizzle-kit,
// which uses the app's drizzle-orm
const RUNTIME = 'drizzle-kit/plugin/runtime';
const EVALUATE = 'drizzle-kit/plugin/evaluate';

/** What the build did with one query */
export interface Report {
	line: number;
	status: 'prebuilt' | 'skipped';
	reason?: string;
	/** each version's SQL */
	sqls?: string[];
	/** the mapper comes from the query built once per session (custom types, relational queries, $count) */
	late?: boolean;
	/** the values the call site checks per call: the slot $assert checks each in, where it is in the module, and
	 *  whether a custom type's toDriver encodes it */
	values?: Array<{ slot: string; start: number; end: number; encoded: boolean }>;
}

export interface TransformResult {
	/** the rewritten module, when a query in it was prebuilt */
	code?: string;
	/** the map from `code` to the module's own text */
	map?: SourceMap;
	reports: Report[];
	/** the app's files the build loaded to evaluate the module's queries: a change in one changes the rewrite */
	dependencies: string[];
}

/** What loads the generated module: `load(source, file)` returns its exports and the app files it read */
export interface Loader {
	load(source: string, file: string): Promise<{ exports: Record<string, unknown>; files: string[] }>;
}

type Import = { source: string; kind: 'default' | 'namespace' | 'named'; imported?: string };
/** the branches a part of the chain sits in: it exists only in the versions that take all of them */
type Guard = ReadonlyArray<{ sw: Switch; branch: boolean }>;
/** a conditional in a query part: `node.test` picks `node.consequent` or `node.alternate` */
type Switch = { node: N; guard: Guard };
/** The column that encodes a value, as eq(col, value) would: `column`, an expression for it, or for a relational
 *  filter `path`, the relations from the queried table and then the column's key */
type Value = {
	node: N;
	index: number;
	how: 'dynamic' | 'probe';
	/** where the value goes, as drizzle-orm/prebuilt's $assert names it: the call site checks it there */
	slot: string;
	column?: N;
	path?: string[];
	rel?: boolean; // in a relational filter, where a Param would read as a filter of its own
	guard: Guard;
};
type Chain = {
	node: N; // what the rewrite replaces
	build?: N; // what builds the query, when it isn't `node`: `node` minus a trailing .execute()
	root: N;
	prepare?: N; // the .prepare(...) call, when the chain ends in one
	relational?: string; // the table of `<db>.query.<table>.findFirst|findMany(…)`
	values: Value[];
	switches: Switch[];
	uses: Set<string>; // import bindings the chain reads
	consts: Set<string>; // module-level constants the chain reads
	line: number;
	ancestors: N[]; // from the program down to the chain's node
	listed: boolean; // an element of the list given to Promise.all(…): run when the call takes it, not where it is
};
/** a choice of branch for each switch a version reaches */
type Decisions = ReadonlyMap<Switch, boolean>;

const reachable = (guard: Guard, d: Decisions): boolean => guard.every((g) => d.get(g.sw) === g.branch);

/** every version of the chain: one per reachable combination of its switches, parents decided before children */
function versionsOf(c: Chain, limit: number): Decisions[] | undefined {
	const out: Decisions[] = [];
	const go = (d: Map<Switch, boolean>): boolean => {
		const next = c.switches.find((s) => !d.has(s) && reachable(s.guard, d));
		if (!next) return out.push(d) <= limit;
		return go(new Map(d).set(next, true)) && go(new Map(d).set(next, false));
	};
	return go(new Map()) ? out : undefined;
}

/** why a chain is left as written: thrown while reading it, caught per chain */
const SKIP = Symbol('prebuild skip');
const Skip = function(reason: string): Error {
	return Object.assign(new Error(reason), { [SKIP]: true });
} as unknown as new(reason: string) => Error;
const isSkip = (e: unknown): e is Error => typeof e === 'object' && e !== null && SKIP in e;

const linesIn = (s: string): number => {
	let n = 0;
	for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
	return n;
};

/** Rewrites the prebuildable queries of a module. `code` is the module's source, TypeScript or JavaScript, `file` its
 *  path. Returns no `code` when nothing in it was prebuilt. */
export async function transform(code: string, file: string, loader: Loader): Promise<TransformResult> {
	const none = (reports: Report[] = []): TransformResult => ({ reports, dependencies: [] });
	if (!CANDIDATE.test(code)) return none();
	const parse = await loadParser();
	if (!parse) throw new Error(PARSER_MISSING);
	const parsed = parseSource(parse, file, dirname(file), code);
	if (!parsed) return none();
	const { ast, lineAt } = parsed;
	const js = code;

	const imports = new Map<string, Import>();
	const moduleLocals = new Set<string>();
	// `const x = …` at module level: usable like an import when its value only uses imports and other such constants
	const moduleConsts = new Map<string, N>();
	let esm = false;
	for (const st of ast.body) {
		if (st.type === 'ImportDeclaration') {
			esm = true;
			for (const s of st.specifiers) {
				imports.set(s.local.name, {
					source: st.source.value,
					kind: s.type === 'ImportDefaultSpecifier'
						? 'default'
						: s.type === 'ImportNamespaceSpecifier'
						? 'namespace'
						: 'named',
					imported: s.imported?.name ?? s.imported?.value,
				});
			}
		} else {
			if (st.type.startsWith('Export')) esm = true;
			const decl = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration' ? st.declaration : st;
			if (decl) { for (const n of declaredBy(decl)) moduleLocals.add(n); }
			if (decl?.type === 'VariableDeclaration' && decl.kind === 'const') {
				for (const d of decl.declarations) if (d.id.type === 'Identifier' && d.init) moduleConsts.set(d.id.name, d);
			}
		}
	}
	// the rewrite adds an import: a CommonJS module is left alone
	if (!esm) return none();

	const fnLocals = new WeakMap<N, Set<string>>();
	const localsOf = (fn: N): Set<string> => {
		let s = fnLocals.get(fn);
		if (!s) {
			const names = new Set<string>();
			for (const p of fn.params) for (const n of patternNames(p)) names.add(n);
			walkAll(fn.body, (d: N) => {
				if (d.type === 'VariableDeclarator') patternNames(d.id).forEach((n) => names.add(n));
				else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) names.add(d.id.name);
				else if (d.type === 'CatchClause' && d.param) patternNames(d.param).forEach((n) => names.add(n));
				else if (isFn(d)) d.params.forEach((p: N) => patternNames(p).forEach((n) => names.add(n)));
			});
			fnLocals.set(fn, s = names);
		}
		return s;
	};

	const chains: Chain[] = [];
	const reports: Report[] = [];
	// module constants are static or not whatever the chain: decided once
	const constStatic = new Map<string, boolean>();

	walkAncestors(ast, (node: N, ancestors: N[]) => {
		if (node.type !== 'CallExpression') return;
		const parent = ancestors[ancestors.length - 2];
		const isPrepare = node.callee.type === 'MemberExpression' && node.callee.property.name === 'prepare';
		const fns = ancestors.filter(isFn);
		const fn = fns[fns.length - 1];
		const awaited = parent?.type === 'AwaitExpression';
		const returned = fn?.async
			&& (parent?.type === 'ReturnStatement' || (parent === fn && fn.expression && fn.body === node));
		// `.then(…)`, `.catch(…)` or `.finally(…)` on the builder runs it, as await does
		const chained = parent?.type === 'MemberExpression' && parent.object === node && !parent.computed
			&& ['then', 'catch', 'finally'].includes(parent.property.name)
			&& ancestors[ancestors.length - 3]?.type === 'CallExpression'
			&& ancestors[ancestors.length - 3].callee === parent;
		// an element of the list given to Promise.all(…) (allSettled, any, race): it runs each one, as await does
		const listed = parent?.type === 'ArrayExpression' && runsList(ancestors[ancestors.length - 3], parent);
		if (!isPrepare && !awaited && !returned && !chained && !listed) return;

		const calls: Array<{ name: string; node: N }> = [];
		let cur = node;
		while (
			cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression' && !cur.callee.computed
			&& cur.callee.property.type === 'Identifier'
		) {
			calls.unshift({ name: cur.callee.property.name, node: cur });
			cur = cur.callee.object;
		}
		if (!calls.length || !ENTRY.has(calls[0]!.name)) return;
		// `<chain>.then(…)`: the chain before .then() is the query, and is found on its own
		if (['then', 'catch', 'finally'].includes(calls[calls.length - 1]!.name)) return;
		// `<db>.query.<table>.findFirst(…)`: the root is the db
		let relational: string | undefined;
		if (RELATIONAL.has(calls[0]!.name)) {
			if (
				cur.type !== 'MemberExpression' || cur.computed || cur.object.type !== 'MemberExpression'
				|| cur.object.computed || cur.object.property.name !== 'query'
			) return;
			relational = cur.property.name;
			cur = cur.object.object;
		}
		if (!isRoot(cur)) return;
		// `db.execute(…)` alone is an entry; a trailing `.execute()` on a builder runs it, as await does
		let build: N | undefined;
		// (`prepared.execute()`, with no query, runs a prepared query: not one of these)
		if (calls[0]!.name === 'execute' && (calls.length > 1 || calls[0]!.node.arguments.length !== 1)) return;
		if (calls.length > 1 && calls[calls.length - 1]!.name === 'execute') {
			if (calls[calls.length - 1]!.node.arguments.length) return; // execute(values): a prepared-style call
			build = calls.pop()!.node.callee.object;
		}
		const line = lineAt(node.start);

		const visible = new Set<string>();
		for (const f of fns) for (const n of localsOf(f)) visible.add(n);
		const importOf = (name: string) => visible.has(name) || moduleLocals.has(name) ? undefined : imports.get(name);
		const fromDrizzle = (n: N): boolean => {
			while (n.type === 'MemberExpression' && !n.computed) n = n.object;
			const imp = n.type === 'Identifier' ? importOf(n.name) : undefined;
			return !!imp && /^drizzle-orm(\/|$)/.test(imp.source);
		};

		const chain: Chain = {
			node,
			build,
			root: cur,
			relational,
			values: [],
			switches: [],
			uses: new Set(),
			consts: new Set(),
			line,
			ancestors: ancestors.slice(),
			listed,
		};
		let guard: Guard = [];
		const use = (n: N): void =>
			walkAll(n, (i: N) => {
				if (i.type !== 'Identifier') return;
				if (importOf(i.name)) chain.uses.add(i.name);
				else if (constOf(i.name) && !chain.consts.has(i.name)) {
					chain.consts.add(i.name);
					use(moduleConsts.get(i.name)!.init); // and what it reads
				}
			});
		// a module-level constant whose value the build can compute (memoized; false while being decided: no cycles)
		const constOf = (name: string): boolean => {
			if (visible.has(name) || !moduleConsts.has(name)) return false;
			let ok = constStatic.get(name);
			if (ok === undefined) {
				constStatic.set(name, false);
				ok = isStatic(moduleConsts.get(name)!.init);
				constStatic.set(name, ok);
			}
			return ok;
		};

		const isLiteral = (n: N): boolean =>
			(n.type === 'Literal' && !n.regex)
			|| (n.type === 'UnaryExpression' && n.operator === '-' && n.argument.type === 'Literal')
			|| (n.type === 'TemplateLiteral' && n.expressions.length === 0);
		const isStatic = (n: N): boolean => {
			if (isLiteral(n)) return true;
			switch (n.type) {
				case 'Identifier':
					return !!importOf(n.name) || constOf(n.name)
						|| (n.name === 'undefined' && !visible.has('undefined') && !moduleLocals.has('undefined'));
				case 'UnaryExpression':
					return n.operator === 'void' && isLiteral(n.argument); // `void 0`: undefined
				case 'MemberExpression':
					return isStatic(n.object) && (!n.computed || isLiteral(n.property));
				case 'CallExpression':
					return fromDrizzle(n.callee)
						&& n.arguments.every((a: N) => isStatic(a.type === 'SpreadElement' ? a.argument : a));
				case 'TaggedTemplateExpression':
					return fromDrizzle(n.tag) && n.quasi.expressions.every(isStatic);
				case 'ObjectExpression':
					return n.properties.every((p: N) =>
						p.type === 'SpreadElement' ? isStatic(p.argument) : (!p.computed || isLiteral(p.key)) && isStatic(p.value)
					);
				case 'ArrayExpression':
					return n.elements.every((e: N) => e === null || isStatic(e.type === 'SpreadElement' ? e.argument : e));
				case 'ArrowFunctionExpression':
				case 'FunctionExpression': {
					// a callback (a relational orderBy, extras) that reads only its own names, imports and constants
					const own = localsOf(n);
					let ok = true;
					walkAll(n.body, (i: N) => {
						if (i.type === 'ThisExpression') ok = false;
						else if (i.type === 'Identifier' && !own.has(i.name) && !importOf(i.name) && !constOf(i.name)) ok = false;
					});
					return ok;
				}
				default:
					return false;
			}
		};
		// an expression drizzle makes: sql``, a drizzle function's call but sql.param(), a switch between them
		const madeByDrizzle = (n: N): boolean => {
			if (n.type === 'TaggedTemplateExpression') return fromDrizzle(n.tag);
			if (n.type === 'CallExpression') {
				const param = n.callee.type === 'MemberExpression' && !n.callee.computed && n.callee.property.name === 'param';
				return fromDrizzle(n.callee) && !param;
			}
			if (n.type === 'ConditionalExpression') return madeByDrizzle(n.consequent) || madeByDrizzle(n.alternate);
			return false;
		};
		// the declaration of a name, in the functions around the chain (innermost first), then in the module
		const declarationOf = (name: string): { node: N; kind?: string } | undefined => {
			let found: { node: N; kind?: string } | undefined;
			const look = (body: N) =>
				walkAll(body, (d: N, parent: N | undefined) => {
					if (found || (d !== body && isFn(d) && d.type !== 'FunctionDeclaration')) return false;
					if (d.type === 'VariableDeclarator' && d.id.type === 'Identifier' && d.id.name === name) {
						found = { node: d.init, kind: parent?.kind };
					} else if (d.type === 'FunctionDeclaration' && d.id?.name === name) found = { node: d };
					if (d !== body && d.type === 'FunctionDeclaration') return false;
				});
			for (const f of [...fns].reverse()) if (!found && f.body) look(f.body);
			if (!found) look(ast);
			return found;
		};
		// a SQL expression kept in a const, or returned by a function of the module: `const amount = sql`…``,
		// `amountOf(currency)`
		const heldSql = (n: N, seen = new Set<string>()): boolean => {
			if (n.type === 'ConditionalExpression') return heldSql(n.consequent, seen) || heldSql(n.alternate, seen);
			if (madeByDrizzle(n)) return true;
			const name = n.type === 'Identifier'
				? n.name
				: n.type === 'CallExpression' && n.callee.type === 'Identifier'
				? n.callee.name
				: undefined;
			if (!name || seen.has(name) || importOf(name)) return false;
			seen.add(name);
			const d = declarationOf(name);
			if (!d?.node) return false;
			if (n.type === 'Identifier') return d.kind === 'const' && !isFn(d.node) && heldSql(d.node, seen);
			// a function: what it returns
			if (!isFn(d.node)) return false;
			if (d.node.expression) return heldSql(d.node.body, seen);
			let returns = false;
			walkAll(d.node.body, (r: N) => {
				if (isFn(r)) return false;
				if (r.type === 'ReturnStatement' && r.argument && heldSql(r.argument, seen)) returns = true;
			});
			return returns;
		};
		// `column`: what encodes the value, as eq(col, value) does; `path`: in a relational filter, the relations to the
		// column that does
		const value = (n: N, slot: string, column?: N, path?: string[], rel = !!path): void => {
			// sql.param(x): a value bound as one parameter, whatever it is (an array stays one array), unencoded
			if (
				n.type === 'CallExpression' && n.arguments.length === 1 && n.callee.type === 'MemberExpression'
				&& !n.callee.computed && n.callee.property.name === 'param' && fromDrizzle(n.callee.object)
			) {
				use(n.callee);
				return value(n.arguments[0], 'param', undefined, undefined, rel);
			}
			if (isLiteral(n)) return;
			// drizzle writes a SQL expression into the query wherever it goes (eq()'s right side, a set() field, a
			// substitution): one made in place is part of the query, with values of its own
			if (!rel && madeByDrizzle(n)) return expr(n);
			const how = isStatic(n) ? 'probe' : 'dynamic';
			if (how === 'probe') use(n);
			// and one kept in a local: the build would bind a parameter there, and every call would fail the check and
			// run the query as written
			else if (!rel && heldSql(n)) {
				throw new Skip(
					`a sql expression kept in a local or made by a helper: ${js.slice(n.start, n.end)}`,
				);
			}
			chain.values.push({ node: n, index: chain.values.length, how, slot, column, path, rel, guard });
		};
		const expr = (n: N): void => {
			if (n.type === 'ConditionalExpression') {
				const sw: Switch = { node: n, guard };
				chain.switches.push(sw);
				const outer = guard;
				guard = [...outer, { sw, branch: true }];
				expr(n.consequent);
				guard = [...outer, { sw, branch: false }];
				expr(n.alternate);
				guard = outer;
				return;
			}
			if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && fromDrizzle(n.callee)) {
				const name = imports.get(n.callee.name)!.imported ?? n.callee.name;
				const at = OPS[name] ?? [];
				use(n.callee);
				const left = n.arguments[0];
				if (name === 'inArray' || name === 'notInArray') {
					// a list written out has a fixed length: each element is a value. Any other list is a subquery
					// (part of the query) or has a length known only at run time (the lint rule's case)
					const [col, list] = n.arguments;
					expr(col);
					if (list?.type === 'ArrayExpression' && list.elements.every((e: N) => e && e.type !== 'SpreadElement')) {
						for (const e of list.elements) value(e, name, isStatic(col) ? col : undefined);
					} else if (list && isStatic(list)) use(list);
					else if (list) expr(list);
					return;
				}
				n.arguments.forEach((a: N, i: number) => {
					if (a.type === 'SpreadElement') throw new Skip('a spread argument');
					if (at.includes(i)) value(a, name, !RAW_OPS.has(name) && left && isStatic(left) ? left : undefined);
					else expr(a);
				});
				return;
			}
			if (n.type === 'TaggedTemplateExpression' && fromDrizzle(n.tag)) {
				use(n.tag);
				for (const e of n.quasi.expressions) value(e, 'sql');
				return;
			}
			// sql`…`.as('alias') in a select: the alias is part of the query, the substitutions are values as above
			if (
				n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed
				&& n.callee.property.name === 'as' && n.callee.object.type === 'TaggedTemplateExpression'
				&& fromDrizzle(n.callee.object.tag)
			) {
				for (const a of n.arguments) {
					if (!isStatic(a)) throw new Skip(`a local value outside a value position: ${js.slice(a.start, a.end)}`);
					use(a);
				}
				return expr(n.callee.object);
			}
			if (n.type === 'ObjectExpression') {
				for (const p of n.properties) {
					if (p.type === 'SpreadElement' || (p.computed && !isLiteral(p.key))) {
						if (!isStatic(p.type === 'SpreadElement' ? p.argument : p.key) || (p.value && !isStatic(p.value))) {
							throw new Skip('a computed field');
						}
						use(p);
					} else expr(p.value);
				}
				return;
			}
			if (!isStatic(n)) throw new Skip(`a local value outside a value position: ${js.slice(n.start, n.end)}`);
			use(n);
		};
		const keyOfProp = (p: N): string => {
			if (p.type === 'SpreadElement' || p.computed) throw new Skip('a spread or computed key in a relational query');
			return p.key.name ?? String(p.key.value);
		};
		const staticOnly = (n: N, what: string): void => {
			if (!isStatic(n)) throw new Skip(`a local value in ${what}`);
			use(n);
		};
		// a relational filter: `{ id }`, `{ age: { gt: n } }`, `{ posts: { views: { gt: n } } }`, AND/OR/NOT.
		// `path`: the relations from the queried table, then the column a value is compared with
		const relationalFilter = (n: N, path: string[]): void => {
			if (n.type !== 'ObjectExpression') return staticOnly(n, 'a relational filter');
			for (const p of n.properties) {
				const key = keyOfProp(p);
				const v = p.value;
				if (key === 'AND' || key === 'OR') {
					if (v.type !== 'ArrayExpression') throw new Skip(`${key} that isn't a list`);
					for (const e of v.elements) relationalFilter(e, path);
				} else if (key === 'NOT') relationalFilter(v, path);
				else if (key === 'RAW') staticOnly(v, 'a RAW filter');
				else if (key === 'isNull' || key === 'isNotNull') staticOnly(v, `${key}`);
				else if (key === 'in' || key === 'notIn') {
					if (v.type !== 'ArrayExpression' || v.elements.some((e: N) => !e || e.type === 'SpreadElement')) {
						throw new Skip(`\`${key}\` with a list of variable length`);
					}
					for (const e of v.elements) value(e, `rel.${key}`, undefined, path);
				} else if (RELATIONAL_OPS.has(key)) {
					// like() and the like, there as anywhere, write the value without encoding it by the column
					value(v, `rel.${key}`, undefined, RAW_OPS.has(key) ? undefined : path, true);
				} else if (v.type === 'ObjectExpression') relationalFilter(v, [...path, key]); // a column's operators, or a relation
				else {
					// `{ column: value }`: drizzle compares a value that isn't an object; an object is a filter of its
					// own, another query, so such a value at run time runs the query as written
					value(v, 'rel.column', undefined, [...path, key]);
				}
			}
		};
		// findFirst/findMany's config, or a `with` entry's: `path` leads from the queried table to its table
		const relationalConfig = (n: N, path: string[]): void => {
			if (n.type !== 'ObjectExpression') return staticOnly(n, 'a relational query');
			for (const p of n.properties) {
				const key = keyOfProp(p);
				if (key === 'where') relationalFilter(p.value, path);
				else if (key === 'limit' || key === 'offset') value(p.value, `rel.${key}`);
				else if (key === 'with' && p.value.type === 'ObjectExpression') {
					for (const r of p.value.properties) {
						const relation = keyOfProp(r);
						if (isStatic(r.value)) use(r.value);
						else relationalConfig(r.value, [...path, relation]);
					}
				} else staticOnly(p.value, `the relational query's ${key}`);
			}
		};
		const fields = (n: N, slot: 'set' | 'values'): void => {
			if (n.type !== 'ObjectExpression') return expr(n);
			for (const p of n.properties) {
				if (p.type === 'SpreadElement' || p.computed) throw new Skip('a spread or computed field in set()/values()');
				value(p.value, slot);
			}
		};

		try {
			if (relational) {
				// the build evaluates it against a mock with the db's relations: the db must be an import it can load
				if (cur.type !== 'Identifier' || !importOf(cur.name)) {
					throw new Skip("a relational query on a db the build can't import");
				}
				chain.uses.add(cur.name);
			}
			for (const [i, c] of calls.entries()) {
				const args = c.node.arguments as N[];
				if (c.name === 'prepare') {
					if (i !== calls.length - 1) throw new Skip('.prepare() mid-chain');
					if (args.length > 1 || (args[0] && !isLiteral(args[0]))) throw new Skip('a computed statement name');
					chain.prepare = c.node;
					chain.build = c.node.callee.object; // evaluated up to the builder, as awaiting it would be
				} else if (RELATIONAL.has(c.name)) {
					if (args.length > 1) throw new Skip(`${c.name}() with more than one argument`);
					if (args[0]) relationalConfig(args[0], []);
				} else if (c.name === 'onConflictDoUpdate') {
					const [config] = args;
					if (args.length !== 1 || config.type !== 'ObjectExpression') throw new Skip('onConflictDoUpdate() config');
					for (const p of config.properties) {
						const key = keyOfProp(p);
						if (key === 'set') fields(p.value, 'set');
						else expr(p.value); // target, where, targetWhere, setWhere
					}
				} else if (EXPR_METHODS.has(c.name)) args.forEach(expr);
				else if (VALUE_METHODS.has(c.name)) { for (const a of args) value(a, c.name); }
				else if (c.name === 'set') { for (const a of args) fields(a, 'set'); }
				else if (c.name === 'values') {
					for (const a of args) {
						if (a.type === 'ArrayExpression') { for (const e of a.elements) fields(e, 'values'); }
						else fields(a, 'values');
					}
				} else throw new Skip(`.${c.name}()`);
			}
			if (chain.prepare && chain.values.some((v) => v.how === 'dynamic')) {
				throw new Skip('a prepared query with per-call values (use sql.placeholder)');
			}
			if (chain.prepare && chain.switches.length) throw new Skip('a prepared query with per-call conditions');
			if (!versionsOf(chain, MAX_VERSIONS)) throw new Skip(`more than ${MAX_VERSIONS} versions`);
		} catch (e) {
			if (!isSkip(e)) throw e;
			reports.push({ line, status: 'skipped', reason: e.message });
			return;
		}
		chains.push(chain);
	});

	// a chain inside another one's arguments is left to the outer one
	chains.sort((a, b) => a.node.start - b.node.start);
	const outer = chains.filter((c, i) =>
		!chains.slice(0, i).some((o) => o.node.start <= c.node.start && c.node.end <= o.node.end)
	);
	if (!outer.length) return none(reports);

	// every version of every chain, evaluated in one generated module against drizzle.mock()
	const versions = outer.map((c) => versionsOf(c, MAX_VERSIONS)!);
	const units = outer.flatMap((c, i) => versions[i]!.map((d) => ({ chain: c, d })));
	let results: Evaluated[];
	let dependencies: string[];
	const loading = (e: unknown) => `loading the module's imports: ${(e as Error).message.split('\n')[0]}`;
	try {
		({ results, files: dependencies } = await evaluateVersions(units, imports, moduleConsts, file, js, loader));
	} catch (e) {
		// a module the build can't load (an import only the bundler resolves, code that needs the runtime): its
		// queries stay as they were. The generated module imports only what the chains read, so the chains that read
		// the same modules are tried again on their own: one import that fails leaves only the queries that read it
		const groups = new Map<string, Chain[]>();
		for (const c of outer) {
			const key = [...new Set([...c.uses].map((n) => imports.get(n)!.source))].sort().join('\n');
			groups.set(key, [...(groups.get(key) ?? []), c]);
		}
		if (groups.size === 1) {
			for (const c of outer) reports.push({ line: c.line, status: 'skipped', reason: loading(e) });
			return none(reports.sort((a, b) => a.line - b.line));
		}
		results = [];
		const files = new Set<string>();
		for (const chains of groups.values()) {
			const at = units.flatMap((u, k) => chains.includes(u.chain) ? [k] : []);
			try {
				const r = await evaluateVersions(at.map((k) => units[k]!), imports, moduleConsts, file, js, loader);
				at.forEach((k, j) => results[k] = r.results[j]!);
				for (const f of r.files) files.add(f);
			} catch (e) {
				for (const k of at) results[k] = { ok: false, reason: loading(e) };
			}
		}
		dependencies = [...files];
	}

	const edits: Array<{ start: number; end: number; pieces: Piece[] }> = [];
	// the variable each version's spec is kept in, made on its first call
	const specVars: string[] = [];
	// a late version's builder, for its mapper: a function at the end of the module
	const makers: Piece[][] = [];
	// each mapper's source, and the chain it maps the rows of
	const mappers = new Map<string, number>();
	// where the chain was written, for an error to say: the module's path from the build's directory
	const where = relative(process.cwd(), file).replaceAll('\\', '/');
	const { gen, copy } = piece;
	const slice = (n: N): Piece => copy(js.slice(n.start, n.end), n.start);
	const join = (parts: Piece[][], by: string, at: number): Piece[] =>
		parts.flatMap((p, j) => (j ? [gen(by, at), ...p] : p));
	let at = 0;
	for (const [i, c] of outer.entries()) {
		const vs = versions[i]!;
		const rs = results.slice(at, at += vs.length);
		const failed = rs.find((r) => !r.ok);
		if (failed && !failed.ok) {
			reports.push({ line: c.line, status: 'skipped', reason: failed.reason });
			continue;
		}
		const ok = rs as Array<Extract<Evaluated, { ok: true }>>;
		const skip = (reason: string) => reports.push({ line: c.line, status: 'skipped', reason });
		const s = c.node.start;
		const origin = JSON.stringify(`${where}:${c.line}:${lineAndColumn(js, s)[1] + 1}`);
		// the values each version reads per call
		const runtimes = vs.map((d, j) =>
			c.values.filter((v) => reachable(v.guard, d) && (v.how === 'dynamic' || ok[j]!.runtime.includes(v.index)))
		);
		if (c.prepare && runtimes.some((r) => r.length)) {
			skip('a prepared query with a value read per call');
			continue;
		}

		// The call site reads a value or a test more than once: in $assert, in the prebuilt call, in the query as
		// written. One that reading again could change (a call, an await) is read once, into a const before the
		// statement, in the order it was written, and only where it would have been (a test's branch)
		const temps = new Map<N, string>();
		const once: Array<{ node: N; guard: Guard }> = [
			...c.switches.map((sw) => ({ node: sw.node.test, guard: sw.guard })),
			...new Set(runtimes.flat()),
		].filter((x) => !repeatable(js, x.node)).sort((a, b) => a.node.start - b.node.start);
		for (const [n, x] of once.entries()) temps.set(x.node, `__drizzle_${i}_${n}`);
		const ref = (n: N): Piece => temps.has(n) ? gen(temps.get(n)!, n.start) : slice(n);
		let lead: Lead | undefined;
		if (once.length) {
			// whether a value read once suspends the function it is in, for a lead that wraps them in a function
			let suspends = false;
			for (const x of once) {
				walkAll(x.node, (n) => {
					if (isFn(n)) return false;
					if (n.type === 'AwaitExpression' || n.type === 'YieldExpression') suspends = true;
				});
			}
			lead = leadOf(c, suspends);
			if (!lead) {
				skip(
					`a value that can't be read twice, inside an expression: ${js.slice(once[0]!.node.start, once[0]!.node.end)}`,
				);
				continue;
			}
		}

		const leaves = new Map<string, Piece[]>();
		for (const [j, d] of vs.entries()) {
			const r = ok[j]!;
			const runtime = runtimes[j]!;
			const names = JSON.stringify(runtime.map((v) => `__pb${v.index}`));
			// a server-side statement name: the build knows every prebuilt query, so there is a bounded number of them
			// per connection, and the statement is parsed once per connection instead of on every call
			const statement = JSON.stringify(`pb_${createHash('sha1').update(r.sql).digest('hex').slice(0, 16)}`);
			let make = '';
			if (r.late) {
				// drizzle makes a late query's mapper when it builds it: the chain up to the builder, built once a session
				const name = `__drizzle_make${makers.length}`;
				const over = (p: Point): Piece[] | string => {
					if (p.kind === 'root') return '__r';
					const k = runtime.indexOf(p.v);
					return k < 0 ? [slice(p.v.node)] : `__v[${k}]`;
				};
				makers.push([
					gen(`function ${name}(__r, __v) {\n\treturn `, s),
					...render(js, c, d, over, c.build ?? c.node),
					gen(';\n}\n', s),
				]);
				make = `, make: ${name}`;
			}
			if (r.mapper && !mappers.has(r.mapper)) mappers.set(r.mapper, s);
			const rows = r.mapper ? ', rows: __drizzle_rows' : '';
			const v = `__drizzle_s${specVars.length}`;
			specVars.push(v);
			const spec = gen(
				`${v} || (${v} = { ${r.fields}, names: ${names}, statement: ${statement}, site: ${origin}${make}${rows} })`,
				s,
			);
			// each value checked where it goes; a custom type's column with it, whose toDriver may write SQL
			const checks = runtime.map((x) => {
				const slot = r.bare.includes(x.index) && COLUMN_SLOTS.has(x.slot) ? 'sql' : x.slot;
				const encoder = r.encoders[x.index];
				return [
					gen(`__drizzle_assert(${JSON.stringify(slot)}, `, x.node.start),
					ref(x.node),
					gen(`${encoder ? `, ${encoder}` : ''})`, x.node.start),
				];
			});
			const pass = checks.length ? join(checks, ' && ', s) : [gen('true', s)];
			const a = c.prepare?.arguments[0];
			leaves.set(keyOf(c, d), [
				gen('(__drizzle_ok(', s),
				slice(c.root),
				gen(', ', s),
				...pass,
				gen(c.prepare ? ') && __drizzle_prepare(' : c.listed ? ') && __drizzle_later(' : ') && __drizzle_run(', s),
				slice(c.root),
				gen(', ', s),
				spec,
				...(c.prepare
					? [gen(', ', s), a ? slice(a) : gen('undefined', s)]
					: [gen(', [', s), ...join(runtime.map((x) => [ref(x.node)]), ', ', s), gen(']', s)]),
				gen('))', s),
			]);
		}
		// the original tests pick the version: each leaf is the prebuilt call, or false when its values don't fit
		const tree = (d: Map<Switch, boolean>): Piece[] => {
			const next = c.switches.find((s) => !d.has(s) && reachable(s.guard, d));
			if (!next) return leaves.get(keyOf(c, d))!;
			const test = next.node.test;
			return [
				gen('(', test.start),
				ref(test),
				gen(') ? ', test.start),
				...tree(new Map(d).set(next, true)),
				gen(' : ', test.start),
				...tree(new Map(d).set(next, false)),
			];
		};
		// and when it isn't taken, the query as it was written, read values and all, in the function it was written in
		edits.push({
			start: c.node.start,
			end: c.node.end,
			pieces: [gen('((', s), ...tree(new Map()), gen(') || ', s), ...substitute(js, c.node, temps), gen(')', s)],
		});
		if (lead) {
			// the values read once, before the statement: `const __drizzle_0_0 = parseId(raw);`
			const consts = once.map((x) => {
				const conds = x.guard.map((
					g,
				) => [gen(g.branch ? '(' : '!(', x.node.start), ref(g.sw.node.test), gen(')', x.node.start)]);
				return [
					gen(`${temps.get(x.node)} = `, x.node.start),
					...(conds.length
						? [
							...join(conds, ' && ', x.node.start),
							gen(' ? (', x.node.start),
							slice(x.node),
							gen(') : undefined', x.node.start),
						]
						: [slice(x.node)]),
				];
			});
			edits.push({
				start: lead.start,
				end: lead.start,
				pieces: [
					gen(`${lead.open}const `, lead.start),
					...join(consts, ', ', lead.start),
					gen(`; ${lead.then}`, lead.start),
				],
			});
			if (lead.close) edits.push({ start: lead.end, end: lead.end, pieces: [gen(lead.close, lead.end)] });
		}
		const checked = new Map<number, { slot: string; start: number; end: number; encoded: boolean }>();
		for (const [j, runtime] of runtimes.entries()) {
			const r = ok[j]!;
			for (const x of runtime) {
				const slot = r.bare.includes(x.index) && COLUMN_SLOTS.has(x.slot) ? 'sql' : x.slot;
				checked.set(x.index, { slot, start: x.node.start, end: x.node.end, encoded: !!r.encoders[x.index] });
			}
		}
		reports.push({
			line: c.line,
			status: 'prebuilt',
			late: rs.some((r) => r.ok && r.late),
			sqls: rs.map((r) => (r.ok ? r.sql : '')),
			values: [...checked.values()],
		});
	}
	reports.sort((a, b) => a.line - b.line);
	if (!specVars.length) return { reports, dependencies };

	// At the end of the module, so that every line above stays where it was: the import (hoisted), the `var`s each
	// spec is kept in (undefined until its first call), and what can't sit on a call site's line because it spans
	// lines: the row builders the driver looks up when it prepares, and the late versions' builders. Both are function
	// declarations, hoisted, so a call site reaches them whenever it runs. (Generated code, mapped to the first query;
	// a row builder or a late builder to its own.)
	edits.sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));
	const first = edits[0]!.start;
	const footer: Piece[] = [
		gen(
			`\n\nimport { $assert as __drizzle_assert, prebuiltOk as __drizzle_ok, prebuiltPrepare as __drizzle_prepare, registerMappers as __drizzle_register, prebuiltRun as __drizzle_run, prebuiltLater as __drizzle_later } from ${
				JSON.stringify(RUNTIME)
			};\nvar ${specVars.join(', ')};\n`,
			first,
		),
		...(mappers.size
			? [
				gen('function __drizzle_rows() {\n\t__drizzle_register({\n', first),
				...[...mappers].map(([m, s]) => gen(`\t\t${JSON.stringify(m)}: (d, P, X) => ${m},\n`, s)),
				gen('\t});\n}\n', first),
			]
			: []),
		...makers.flat(),
	];

	const pieces: Piece[] = [];
	let from = 0;
	for (const e of edits) {
		if (e.start > from) pieces.push(copy(js.slice(from, e.start), from));
		pieces.push(...e.pieces);
		from = e.end;
	}
	if (js.length > from) pieces.push(copy(js.slice(from), from));
	const { code: out, map } = assemble([...pieces, ...footer], js, file);
	return { code: out, map, reports, dependencies };
}

/** the 0-based line and column of an offset */
function lineAndColumn(js: string, offset: number): [number, number] {
	const before = js.lastIndexOf('\n', offset - 1);
	return [linesIn(js.slice(0, offset)), offset - before - 1];
}

const keyOf = (c: Chain, d: Decisions): string => c.switches.map((s) => (d.has(s) ? (d.get(s) ? 1 : 0) : '-')).join('');

type Point = { kind: 'root' } | { kind: 'value'; v: Value };

/** One version of the chain's source: each switch replaced by the branch `d` takes, the root and every value it
 *  reaches by `text` (a string is generated text standing for the point). A shorthand property keeps its key.
 *  `upTo`: the part of the chain to render, from its start. */
function render(
	js: string,
	c: Chain,
	d: Decisions,
	text: (p: Point) => Piece[] | string,
	upTo: N = c.node,
): Piece[] {
	const shorthands = shorthandsIn(c.node);
	const points = [
		{ start: c.root.start, end: c.root.end, p: { kind: 'root' } as Point, sw: undefined },
		...c.switches.map((sw) => ({ start: sw.node.start, end: sw.node.end, p: undefined, sw })),
		...c.values.map((v) => ({ start: v.node.start, end: v.node.end, p: { kind: 'value', v } as Point, sw: undefined })),
	].sort((a, b) => a.start - b.start || b.end - a.end);
	const go = (start: number, end: number): Piece[] => {
		const out: Piece[] = [];
		let at = start;
		for (const x of points) {
			if (x.start < at || x.end > end) continue; // before the range, or inside something already written
			if (x.start > at) out.push(piece.copy(js.slice(at, x.start), at));
			if (x.sw) {
				const branch = d.get(x.sw) ? x.sw.node.consequent : x.sw.node.alternate;
				out.push(piece.gen('(', branch.start), ...go(branch.start, branch.end), piece.gen(')', branch.end));
			} else {
				const t = text(x.p!);
				if (x.p!.kind === 'value' && shorthands.has(x.p!.v.node)) {
					out.push(piece.gen(`${x.p!.v.node.name}: `, x.start));
				}
				out.push(...(typeof t === 'string' ? [piece.gen(t, x.start)] : t));
			}
			at = x.end;
		}
		if (end > at) out.push(piece.copy(js.slice(at, end), at));
		return out;
	};
	return go(c.node.start, upTo.end);
}

const textOf = (pieces: Piece[]): string => pieces.map((p) => p.text).join('');

function shorthandsIn(node: N): Set<N> {
	const s = new Set<N>();
	walkAll(node, (p: N) => {
		if (p.type === 'Property' && p.shorthand) s.add(p.value);
	});
	return s;
}

let evalSeq = 0;

async function evaluateVersions(
	units: Array<{ chain: Chain; d: Decisions }>,
	imports: Map<string, Import>,
	moduleConsts: Map<string, N>,
	file: string,
	js: string,
	loader: Loader,
): Promise<{ results: Evaluated[]; files: string[] }> {
	const uses = new Set<string>();
	const consts = new Set<string>();
	for (const { chain } of units) {
		for (const u of chain.uses) uses.add(u);
		for (const u of chain.consts) consts.add(u);
	}
	const lines = [
		`import { bind as __bind, evaluate as __ev, mock as __mock, mockOf as __mockOf, relCol as __relCol, val as __val } from ${
			JSON.stringify(EVALUATE)
		};`,
	];
	// the generated module sits next to the app's: its relative imports resolve as the app's do
	for (const name of uses) {
		const imp = imports.get(name)!;
		const from = JSON.stringify(imp.source);
		lines.push(
			imp.kind === 'default'
				? `import ${name} from ${from};`
				: imp.kind === 'namespace'
				? `import * as ${name} from ${from};`
				: `import { ${imp.imported} as ${name} } from ${from};`,
		);
	}
	// the module's constants the chains read, as written, in the module's order (each only reads imports and the
	// constants before it)
	for (const decl of [...consts].map((n) => moduleConsts.get(n)!).sort((a, b) => a.start - b.start)) {
		lines.push(`const ${js.slice(decl.start, decl.end)};`);
	}
	lines.push(`const __b = { ${[...uses, ...consts].join(', ')} };`, 'export const results = [];');
	for (const { chain: c, d } of units) {
		// a relational query runs on a mock with the app db's relations
		const db = c.relational ? `__mockOf(${c.root.name})` : '__mock';
		const source = textOf(render(js, c, d, (p) => {
			if (p.kind === 'root') return db;
			const { v } = p;
			const col = v.column
				? `() => (${js.slice(v.column.start, v.column.end)})`
				: v.path
				? `() => __relCol(${db}, ${JSON.stringify(c.relational)}, ${JSON.stringify(v.path)})`
				: 'undefined';
			const rel = v.rel ? ', true' : '';
			return v.how === 'dynamic'
				? `__bind(${col}, "__pb${v.index}"${rel})`
				: `__val(${v.index}, "__pb${v.index}", () => (${js.slice(v.node.start, v.node.end)}), ${col}${rel})`;
		}, c.build ?? c.node));
		lines.push(`results.push(__ev(() => ${source}, __b, ${db}));`);
	}
	// the module's own extension, so the loader reads the chains' TypeScript as such
	const ext = /\.[cm]?tsx?$/.test(file) ? '.ts' : '.mjs';
	const path = join(dirname(file), `__drizzle_eval_${process.pid}_${evalSeq++}${ext}`);
	const { exports, files } = await loader.load(lines.join('\n'), path);
	return { results: exports['results'] as Evaluated[], files };
}

/** An expression the call site may read more than once: reading it again does nothing and gives the same value (a
 *  name, a property of one, a comparison of such), and it fits on one line, so a copy keeps the module's lines */
function repeatable(js: string, n: N): boolean {
	const simple = (n: N): boolean => {
		switch (n.type) {
			case 'Identifier':
			case 'ThisExpression':
			case 'Literal':
				return true;
			case 'TemplateLiteral':
				return n.expressions.length === 0;
			case 'MemberExpression':
				return (!n.computed || n.property.type === 'Literal') && simple(n.object);
			case 'ChainExpression':
			case 'ParenthesizedExpression':
			case 'TSNonNullExpression':
			case 'TSAsExpression':
			case 'TSSatisfiesExpression':
				return simple(n.expression);
			case 'UnaryExpression':
				return ['!', 'typeof', 'void'].includes(n.operator) && simple(n.argument);
			case 'BinaryExpression':
				return (n.operator === '===' || n.operator === '!==') && simple(n.left) && simple(n.right);
			case 'LogicalExpression':
				return simple(n.left) && simple(n.right);
			default:
				return false;
		}
	};
	return simple(n) && !js.slice(n.start, n.end).includes('\n');
}

/** `node`'s source, each node of `names` in it written as its name */
function substitute(js: string, node: N, names: Map<N, string>): Piece[] {
	const out: Piece[] = [];
	let at = node.start;
	for (const [n, name] of [...names].sort((a, b) => a[0].start - b[0].start)) {
		if (n.start < at || n.end > node.end) continue;
		if (n.start > at) out.push(piece.copy(js.slice(at, n.start), at));
		out.push(piece.gen(name, n.start));
		at = n.end;
	}
	if (node.end > at) out.push(piece.copy(js.slice(at, node.end), at));
	return out;
}

/** Where a call site's consts go: before `start` goes `${open}const …; ${then}`, and `close` at `end` */
type Lead = { start: number; end: number; open: string; then: string; close: string };

const RUNS_LIST = new Set(['all', 'allSettled', 'any', 'race']);

/** `Promise.all(list)` (allSettled, any, race): a call that runs each thenable of `list` */
function runsList(call: N | undefined, list: N): boolean {
	return call?.type === 'CallExpression' && call.arguments[0] === list && call.callee.type === 'MemberExpression'
		&& !call.callee.computed && call.callee.object.type === 'Identifier' && call.callee.object.name === 'Promise'
		&& RUNS_LIST.has(call.callee.property.name);
}

/** The statement the chain is the first thing of (`await <chain>;`, `return <chain>`, `const x = await <chain>`, an
 *  arrow's body), where consts read before it read what the chain would have read first. An element of the list
 *  Promise.all(…) gets is no first thing: the elements before it run first, so its consts go in an arrow called in
 *  its place. None when a const awaits or yields: an async arrow would return at the await, and the elements after it
 *  would send their queries before this one. */
function leadOf(c: Chain, suspends: boolean): Lead | undefined {
	const a = c.ancestors;
	let i = a.length - 1;
	// up through what runs the chain: await, parens, `.then(…)` on it
	for (;;) {
		const p = a[i - 1];
		if (p?.type === 'AwaitExpression' || p?.type === 'ParenthesizedExpression' || p?.type === 'TSNonNullExpression') {
			i--;
		} else if (
			p?.type === 'MemberExpression' && p.object === a[i] && a[i - 2]?.type === 'CallExpression'
			&& a[i - 2].callee === p
		) i -= 2;
		else break;
	}
	const cur = a[i]!;
	const p = a[i - 1];
	if (p?.type === 'ArrayExpression' && runsList(a[i - 2], p)) {
		if (suspends) return undefined;
		return { start: cur.start, end: cur.end, open: '(() => { ', then: 'return ', close: '; })()' };
	}
	if (p && isFn(p) && p.expression && p.body === cur) {
		return { start: cur.start, end: cur.end, open: '{ ', then: 'return ', close: '; }' };
	}
	let st: N | undefined;
	if (p?.type === 'ExpressionStatement' || (p?.type === 'ReturnStatement' && p.argument === cur)) st = p;
	else if (p?.type === 'VariableDeclarator' && p.init === cur && a[i - 2]?.declarations[0] === p) st = a[i - 2];
	if (!st) return undefined;
	let at = a.indexOf(st);
	if (a[at - 1]?.type === 'ExportNamedDeclaration') st = a[--at]!;
	const container = a[at - 1];
	const listed = container?.type === 'Program' || container?.type === 'BlockStatement'
		|| container?.type === 'StaticBlock' || (container?.type === 'SwitchCase' && container.consequent.includes(st));
	if (listed) return { start: st.start, end: st.end, open: '', then: '', close: '' };
	// the body of an if or a loop without braces: braces make it a block (a declaration there would leave its scope)
	if (st.type === 'VariableDeclaration') return undefined;
	return { start: st.start, end: st.end, open: '{ ', then: '', close: ' }' };
}

function isRoot(n: N): boolean {
	if (n.type === 'Identifier' || n.type === 'ThisExpression') return true;
	return n.type === 'MemberExpression' && !n.computed && isRoot(n.object);
}

function declaredBy(decl: N): string[] {
	if (decl.type === 'VariableDeclaration') return decl.declarations.flatMap((d: N) => patternNames(d.id));
	if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) return [decl.id.name];
	return [];
}
