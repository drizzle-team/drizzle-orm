// Finds drizzle query chains in a module and rewrites those whose SQL is fixed into calls of a prebuilt query.
//
// A chain qualifies when it starts at `<db>.select|selectDistinct|insert|update|delete|execute|$count(...)` or
// `<db>.query.<table>.findFirst|findMany(...)`, uses only the builder methods below, and is awaited, returned from an
// async function, run by .then()/.catch()/.finally()/.execute(), or ends in `.prepare()`. Each argument is either
// part of the query (it may only use imports, module-level constants built from them, literals and drizzle-orm
// functions) or a value position (the second argument of eq(), limit(), a set()/values() field, a sql`` substitution,
// an element of a list written out in inArray(), a relational filter's value …). A value position may hold any
// expression: it becomes a placeholder, and the expression is evaluated per call as before. Any other use of a local
// variable leaves the chain alone, since the SQL could change from call to call: inArray() with a list of any length
// is one (eslint-plugin-drizzle's no-variable-length-in-array points to `= any(${sql.param(list)})`, which is a value).
//
// Rows mapped by functions drizzle makes as it builds the query (a custom type's fromDriver, a relational or $count
// mapper) are taken from drizzle once per session at run time ("late"): the build keeps the SQL and params.
//
// A conditional in a query part (`name ? eq(users.name, name) : undefined`, `dir === 'asc' ? asc(c) : desc(c)`) is a
// switch: its test may be any expression, and each branch is classified like any other query part. The build prebuilds
// every reachable combination of the switches as a query of its own (up to MAX_VERSIONS), and the call site picks one
// with the original tests, each evaluated once, in a tree of conditionals.
//
// The rewrite keeps the original chain as a fallback, taking the per-call values, so a value the build couldn't
// foresee (undefined, a column held in a variable) runs exactly the code that was written.
import { parse } from 'acorn';
import { ancestor, simple } from 'acorn-walk';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Evaluated } from './evaluate.ts';
import type { Usage } from './usage.ts';

// deno-lint-ignore no-explicit-any
type N = any;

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

/** the operators usage.ts tracks, by their drizzle-orm export names */
const TRACKED = new Set([
	'eq',
	'gt',
	'gte',
	'lt',
	'lte',
	'between',
	'like',
	'ilike',
	'isNull',
	'inArray',
	'exists',
	'and',
	'asc',
	'desc',
]);

/** the most versions one query is prebuilt in: 6 independent conditions */
const MAX_VERSIONS = 64;

const EVALUATE = resolve(import.meta.dir, 'evaluate.ts');
const RUNTIME = resolve(import.meta.dir, 'runtime.ts');
const TMP = join(tmpdir(), 'drizzle-prebuild');
let evalSeq = 0;

export interface Report {
	line: number;
	status: 'prebuilt' | 'skipped';
	reason?: string;
	sql?: string;
	versions?: number;
	/** the mapper comes from the query built once per session (custom types, relational queries, $count) */
	late?: boolean;
	/** each version's SQL */
	sqls?: string[];
	/** what each version searches its tables by, for the index advisor */
	usages?: Usage[];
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
	column?: N;
	path?: string[];
	scalar?: boolean; // a relational `{ column: value }`: an object there would change the query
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

class Skip extends Error {}

export async function transform(js: string, file: string): Promise<{ code?: string; reports: Report[] }> {
	if (!CANDIDATE.test(js)) return { reports: [] };
	const ast = parse(js, { ecmaVersion: 'latest', sourceType: 'module', locations: true }) as N;

	const imports = new Map<string, Import>();
	const moduleLocals = new Set<string>();
	// `const x = …` at module level: usable like an import when its value only uses imports and other such constants
	const moduleConsts = new Map<string, N>();
	let importsEnd = 0;
	for (const st of ast.body) {
		if (st.type === 'ImportDeclaration') {
			importsEnd = Math.max(importsEnd, st.end);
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
			const decl = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration' ? st.declaration : st;
			if (decl) { for (const n of declaredBy(decl)) moduleLocals.add(n); }
			if (decl?.type === 'VariableDeclaration' && decl.kind === 'const') {
				for (const d of decl.declarations) if (d.id.type === 'Identifier' && d.init) moduleConsts.set(d.id.name, d);
			}
		}
	}

	const fnLocals = new WeakMap<N, Set<string>>();
	const localsOf = (fn: N): Set<string> => {
		let s = fnLocals.get(fn);
		if (!s) {
			s = new Set<string>();
			for (const p of fn.params) for (const n of patternNames(p)) s.add(n);
			simple(fn.body, {
				VariableDeclarator: (d: N) => patternNames(d.id).forEach((n) => s!.add(n)),
				FunctionDeclaration: (d: N) => d.id && s!.add(d.id.name),
				ClassDeclaration: (d: N) => d.id && s!.add(d.id.name),
				CatchClause: (c: N) => c.param && patternNames(c.param).forEach((n) => s!.add(n)),
				Function: (f: N) => f.params.forEach((p: N) => patternNames(p).forEach((n) => s!.add(n))),
			});
			fnLocals.set(fn, s);
		}
		return s;
	};

	const chains: Chain[] = [];
	const reports: Report[] = [];
	// module constants are static or not whatever the chain: decided once
	const constStatic = new Map<string, boolean>();

	ancestor(ast, {
		CallExpression(node: N, _: unknown, ancestors: N[]) {
			const parent = ancestors[ancestors.length - 2];
			const isPrepare = node.callee.type === 'MemberExpression' && node.callee.property.name === 'prepare';
			const fns = ancestors.filter((a) => /Function/.test(a.type));
			const fn = fns[fns.length - 1];
			const awaited = parent?.type === 'AwaitExpression';
			const returned = fn?.async
				&& (parent?.type === 'ReturnStatement' || (parent === fn && fn.expression && fn.body === node));
			// `.then(…)`, `.catch(…)` or `.finally(…)` on the builder runs it, as await does
			const chained = parent?.type === 'MemberExpression' && parent.object === node && !parent.computed
				&& ['then', 'catch', 'finally'].includes(parent.property.name)
				&& ancestors[ancestors.length - 3]?.type === 'CallExpression'
				&& ancestors[ancestors.length - 3].callee === parent;
			if (!isPrepare && !awaited && !returned && !chained) return;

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
			if (calls[0]!.name === 'execute' && calls.length > 1) return;
			if (calls.length > 1 && calls[calls.length - 1]!.name === 'execute') {
				if (calls[calls.length - 1]!.node.arguments.length) return; // execute(values): a prepared-style call
				build = calls.pop()!.node.callee.object;
			}
			const line = node.loc.start.line;

			const fnLocals = new Set<string>();
			for (const f of fns) for (const n of localsOf(f)) fnLocals.add(n);
			const importOf = (name: string) => fnLocals.has(name) || moduleLocals.has(name) ? undefined : imports.get(name);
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
			};
			let guard: Guard = [];
			const use = (n: N) =>
				simple(n, {
					Identifier: (i: N) => {
						if (importOf(i.name)) chain.uses.add(i.name);
						else if (constOf(i.name) && !chain.consts.has(i.name)) {
							chain.consts.add(i.name);
							use(moduleConsts.get(i.name)!.init); // and what it reads
						}
					},
				});
			// a module-level constant whose value the build can compute (memoized; false while being decided: no cycles)
			const constOf = (name: string): boolean => {
				if (fnLocals.has(name) || !moduleConsts.has(name)) return false;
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
							|| (n.name === 'undefined' && !fnLocals.has('undefined') && !moduleLocals.has('undefined'));
					case 'UnaryExpression':
						return n.operator === 'void' && isLiteral(n.argument); // `void 0`: undefined, as esbuild writes it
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
						simple(n.body, {
							Identifier: (i: N) => {
								if (!own.has(i.name) && !importOf(i.name) && !constOf(i.name)) ok = false;
							},
							ThisExpression: () => (ok = false),
						});
						return ok;
					}
					default:
						return false;
				}
			};
			const value = (n: N, column?: N, path?: string[]) => {
				// sql.param(x): a value bound as one parameter, whatever it is (an array stays one array): x is the value
				if (
					n.type === 'CallExpression' && n.arguments.length === 1 && n.callee.type === 'MemberExpression'
					&& !n.callee.computed && n.callee.property.name === 'param' && fromDrizzle(n.callee.object)
				) {
					use(n.callee);
					return value(n.arguments[0], column, path);
				}
				if (isLiteral(n)) return;
				const how = isStatic(n) ? 'probe' : 'dynamic';
				if (how === 'probe') use(n);
				chain.values.push({ node: n, index: chain.values.length, how, column, path, guard });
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
							for (const e of list.elements) value(e, isStatic(col) ? col : undefined);
						} else if (list && isStatic(list)) use(list);
						else if (list) expr(list);
						return;
					}
					n.arguments.forEach((a: N, i: number) => {
						if (a.type === 'SpreadElement') throw new Skip('a spread argument');
						if (at.includes(i)) value(a, left && isStatic(left) ? left : undefined);
						else expr(a);
					});
					return;
				}
				if (n.type === 'TaggedTemplateExpression' && fromDrizzle(n.tag)) {
					use(n.tag);
					for (const e of n.quasi.expressions) value(e);
					return;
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
			const staticOnly = (n: N, what: string) => {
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
						for (const e of v.elements) value(e, undefined, path);
					} else if (RELATIONAL_OPS.has(key)) value(v, undefined, path);
					else if (v.type === 'ObjectExpression') relationalFilter(v, [...path, key]); // a column's operators, or a relation
					else {
						// `{ column: value }`: drizzle compares a value that isn't an object; an object is a filter of its
						// own, another query, so such a value at run time takes the fallback
						const before = chain.values.length;
						value(v, undefined, [...path, key]);
						for (const x of chain.values.slice(before)) x.scalar = true;
					}
				}
			};
			// findFirst/findMany's config, or a `with` entry's: `path` leads from the queried table to its table
			const relationalConfig = (n: N, path: string[]): void => {
				if (n.type !== 'ObjectExpression') return staticOnly(n, 'a relational query');
				for (const p of n.properties) {
					const key = keyOfProp(p);
					if (key === 'where') relationalFilter(p.value, path);
					else if (key === 'limit' || key === 'offset') value(p.value);
					else if (key === 'with' && p.value.type === 'ObjectExpression') {
						for (const r of p.value.properties) {
							const relation = keyOfProp(r);
							if (isStatic(r.value)) use(r.value);
							else relationalConfig(r.value, [...path, relation]);
						}
					} else staticOnly(p.value, `the relational query's ${key}`);
				}
			};
			const fields = (n: N) => {
				if (n.type !== 'ObjectExpression') return expr(n);
				for (const p of n.properties) {
					if (p.type === 'SpreadElement' || p.computed) throw new Skip('a spread or computed field in set()/values()');
					value(p.value);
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
							if (key === 'set') fields(p.value);
							else expr(p.value); // target, where, targetWhere, setWhere
						}
					} else if (EXPR_METHODS.has(c.name)) args.forEach(expr);
					else if (VALUE_METHODS.has(c.name)) { for (const a of args) value(a); }
					else if (c.name === 'set') args.forEach(fields);
					else if (c.name === 'values') {
						for (const a of args) {
							if (a.type === 'ArrayExpression') a.elements.forEach(fields);
							else fields(a);
						}
					} else throw new Skip(`.${c.name}()`);
				}
				if (chain.prepare && chain.values.some((v) => v.how === 'dynamic')) {
					throw new Skip('a prepared query with per-call values (use sql.placeholder)');
				}
				if (chain.prepare && chain.switches.length) throw new Skip('a prepared query with per-call conditions');
				if (!versionsOf(chain, MAX_VERSIONS)) throw new Skip(`more than ${MAX_VERSIONS} versions`);
			} catch (e) {
				if (!(e instanceof Skip)) throw e;
				reports.push({ line, status: 'skipped', reason: e.message });
				return;
			}
			chains.push(chain);
		},
	});

	// a chain inside another one's arguments is left to the outer one
	chains.sort((a, b) => a.node.start - b.node.start);
	const outer = chains.filter((c, i) =>
		!chains.slice(0, i).some((o) => o.node.start <= c.node.start && c.node.end <= o.node.end)
	);
	if (!outer.length) return { reports };

	// every version of every chain, evaluated in one generated module against drizzle.mock()
	const versions = outer.map((c) => versionsOf(c, MAX_VERSIONS)!);
	const units = outer.flatMap((c, i) => versions[i]!.map((d) => ({ chain: c, d })));
	const results = await evaluateVersions(units, imports, moduleConsts, file, js);

	const edits: Array<{ start: number; end: number; text: string }> = [];
	const specs: string[] = [];
	const mappers = new Set<string>();
	let at = 0;
	chains: for (const [i, c] of outer.entries()) {
		const vs = versions[i]!;
		const rs = results.slice(at, at += vs.length);
		const failed = rs.find((r) => !r.ok);
		if (failed && !failed.ok) {
			reports.push({ line: c.line, status: 'skipped', reason: failed.reason });
			continue;
		}
		const root = js.slice(c.root.start, c.root.end);
		const mine: string[] = [];
		const calls = new Map<string, string>();
		for (const [j, d] of vs.entries()) {
			const r = rs[j]!;
			if (!r.ok) continue chains;
			const runtime = c.values.filter((v) =>
				reachable(v.guard, d) && (v.how === 'dynamic' || r.runtime.includes(v.index))
			);
			if (c.prepare && runtime.length) {
				reports.push({ line: c.line, status: 'skipped', reason: 'a prepared query with a value read per call' });
				continue chains;
			}
			const k = specs.length + mine.length;
			// the version's chain over the root and the per-call values: everything else in it is an import, a module
			// constant or a literal, so it can live at module scope and isn't allocated per call
			const over = (p: Point) => {
				if (p.kind === 'root') return '__r';
				const j = runtime.indexOf(p.v);
				return j < 0 ? js.slice(p.v.node.start, p.v.node.end) : `__v[${j}]`;
			};
			const fallback = render(js, c, d, over);
			// a late query's mapper comes from the builder: the chain up to it, without running it (the fallback is
			// that chain, unless it ends in .execute())
			const make = r.late && c.build ? `, (__r, __v) => ${render(js, c, d, over, c.build)}` : '';
			const names = JSON.stringify(runtime.map((v) => `__pb${v.index}`));
			const scalars = runtime.flatMap((v, j) => (v.scalar ? [j] : []));
			const scalar = scalars.length ? `, scalar: ${JSON.stringify(scalars)}` : '';
			// a server-side statement name: the build knows every prebuilt query, so there is a bounded number of them
			// per connection, and the statement is parsed once per connection instead of on every call
			const statement = JSON.stringify(`pb_${createHash('sha1').update(r.sql).digest('hex').slice(0, 16)}`);
			mine.push(
				`__prebuilt({ ${r.fields}, names: ${names}${scalar}, statement: ${statement} }, (__r, __v) => ${fallback}${make})`,
			);
			if (r.mapper) mappers.add(r.mapper);
			if (c.prepare) {
				const a = c.prepare.arguments[0];
				calls.set(keyOf(c, d), `__pb[${k}].prepare(${root}, ${a ? js.slice(a.start, a.end) : 'undefined'})`);
			} else {
				const args = runtime.map((v) => js.slice(v.node.start, v.node.end)).join(', ');
				calls.set(keyOf(c, d), `__pb[${k}].run(${root}, [${args}])`);
			}
		}
		// the call site: the original tests, each evaluated once, pick the version
		const tree = (d: Map<Switch, boolean>): string => {
			const next = c.switches.find((s) => !d.has(s) && reachable(s.guard, d));
			if (!next) return calls.get(keyOf(c, d))!;
			const test = js.slice(next.node.test.start, next.node.test.end);
			return `(${test}) ? ${tree(new Map(d).set(next, true))} : ${tree(new Map(d).set(next, false))}`;
		};
		specs.push(...mine);
		edits.push({ start: c.node.start, end: c.node.end, text: `(${tree(new Map())})` });
		const sqls = rs.map((r) => (r.ok ? r.sql : ''));
		reports.push({
			line: c.line,
			status: 'prebuilt',
			sql: sqls.join('\n    '),
			versions: vs.length,
			late: rs.some((r) => r.ok && r.late),
			sqls,
			usages: rs.flatMap((r) => (r.ok ? [r.usage] : [])),
		});
	}
	if (!specs.length) return { reports };

	const header = [
		'',
		`import { prebuilt as __prebuilt } from ${JSON.stringify(RUNTIME)};`,
		`import { registerPrecompiledMappers as __register } from "drizzle-orm/postgres";`,
		`const __pb = [\n\t${specs.join(',\n\t')}\n];`,
		mappers.size
			? `__register({\n${[...mappers].map((s) => `\t${JSON.stringify(s)}: (d, P, X) => ${s}`).join(',\n')}\n});`
			: '',
		'',
	].join('\n');
	edits.push({ start: importsEnd, end: importsEnd, text: header });

	let code = js;
	for (const e of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);
	return { code, reports: reports.sort((a, b) => a.line - b.line) };
}

const keyOf = (c: Chain, d: Decisions): string => c.switches.map((s) => (d.has(s) ? (d.get(s) ? 1 : 0) : '-')).join('');

type Point = { kind: 'root' } | { kind: 'value'; v: Value };

/** One version of the chain's source: each switch replaced by the branch `d` takes, the root and every value it
 *  reaches by `text`. A shorthand property keeps its key. `upTo`: the part of the chain to render, from its start. */
function render(js: string, c: Chain, d: Decisions, text: (p: Point) => string, upTo: N = c.node): string {
	const shorthands = shorthandsIn(c.node);
	const points = [
		{ start: c.root.start, end: c.root.end, p: { kind: 'root' } as Point, sw: undefined },
		...c.switches.map((sw) => ({ start: sw.node.start, end: sw.node.end, p: undefined, sw })),
		...c.values.map((v) => ({ start: v.node.start, end: v.node.end, p: { kind: 'value', v } as Point, sw: undefined })),
	].sort((a, b) => a.start - b.start || b.end - a.end);
	const go = (start: number, end: number): string => {
		let out = '';
		let at = start;
		for (const x of points) {
			if (x.start < at || x.end > end) continue; // before the range, or inside something already written
			out += js.slice(at, x.start);
			if (x.sw) {
				const branch = d.get(x.sw) ? x.sw.node.consequent : x.sw.node.alternate;
				out += `(${go(branch.start, branch.end)})`;
			} else {
				const t = text(x.p!);
				out += x.p!.kind === 'value' && shorthands.has(x.p!.v.node) ? `${x.p!.v.node.name}: ${t}` : t;
			}
			at = x.end;
		}
		return out + js.slice(at, end);
	};
	return go(c.node.start, upTo.end);
}

function shorthandsIn(node: N): Set<N> {
	const s = new Set<N>();
	simple(node, { Property: (p: N) => p.shorthand && s.add(p.value) });
	return s;
}

async function evaluateVersions(
	units: Array<{ chain: Chain; d: Decisions }>,
	imports: Map<string, Import>,
	moduleConsts: Map<string, N>,
	file: string,
	js: string,
): Promise<Evaluated[]> {
	const uses = new Set<string>();
	const consts = new Set<string>();
	for (const { chain } of units) {
		for (const u of chain.uses) uses.add(u);
		for (const u of chain.consts) consts.add(u);
	}
	const lines = [
		`import { bind as __bind, evaluate as __ev, mock as __mock, mockOf as __mockOf, relCol as __relCol, tracked as __tracked, val as __val } from ${
			JSON.stringify(EVALUATE)
		};`,
	];
	for (const name of uses) {
		const imp = imports.get(name)!;
		const from = JSON.stringify(imp.source.startsWith('.') ? resolve(dirname(file), imp.source) : imp.source);
		// drizzle's operators, wrapped to record what each condition searches by (the SQL they make is the same)
		if (imp.kind === 'named' && /^drizzle-orm(\/sql)?$/.test(imp.source) && TRACKED.has(imp.imported!)) {
			lines.push(`const ${name} = __tracked.${imp.imported};`);
			continue;
		}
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
		const source = render(js, c, d, (p) => {
			if (p.kind === 'root') return db;
			const { v } = p;
			const col = v.column
				? `() => (${js.slice(v.column.start, v.column.end)})`
				: v.path
				? `() => __relCol(${db}, ${JSON.stringify(c.relational)}, ${JSON.stringify(v.path)})`
				: 'undefined';
			const rel = v.path ? ', true' : '';
			return v.how === 'dynamic'
				? `__bind(${col}, "__pb${v.index}"${rel})`
				: `__val(${v.index}, "__pb${v.index}", () => (${js.slice(v.node.start, v.node.end)}), ${col}${rel})`;
		}, c.build ?? c.node);
		lines.push(`results.push(__ev(() => ${source}, __b, ${db}));`);
	}
	mkdirSync(TMP, { recursive: true });
	const path = join(TMP, `eval-${process.pid}-${evalSeq++}.mjs`);
	writeFileSync(path, lines.join('\n'));
	return ((await import(path)) as { results: Evaluated[] }).results;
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

function patternNames(p: N): string[] {
	switch (p?.type) {
		case 'Identifier':
			return [p.name];
		case 'ObjectPattern':
			return p.properties.flatMap((q: N) => patternNames(q.type === 'RestElement' ? q.argument : q.value));
		case 'ArrayPattern':
			return p.elements.flatMap((e: N) => (e ? patternNames(e) : []));
		case 'RestElement':
			return patternNames(p.argument);
		case 'AssignmentPattern':
			return patternNames(p.left);
		default:
			return [];
	}
}
