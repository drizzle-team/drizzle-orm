// What the app's queries search their tables by, read from the code against the schema's tables, for the index
// advice; and hints on single queries (inArray over an array column, sql.raw with a value from a variable, count()
// and sum() with no stated mode).
//
// A query is read from its builder chain as written: db.select().from(t).where(…).orderBy(…).limit(…), update, delete,
// $count, and the top-level `where` of db.query.<table>.findMany/findFirst. A table is a schema export, reached by an
// import (or, in a schema file, its own declaration), or an alias() of one; a column is <table>.<key>. Conditions are
// drizzle's operators (eq, gt, like, inArray, and, exists …) and sql`${col} = ${v}`; or() and not() don't narrow the
// whole query, so nothing under them counts. A condition held in a constant is read from the constant. A condition
// that depends on a value (`name ? eq(users.name, name) : undefined`) makes one variant of the query per branch, as
// each runs as its own SQL. A table the code reaches some other way (a helper's parameter) is not seen.
import { type Column, getColumns, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { resolve } from 'node:path';
import { loadModule } from '../utils/utils-node';
import { chainOf, type Imports, importsOf, keyName, type N, short, type Source, walkAll, walkAncestors } from './ast';
import { createResolver, type Resolve } from './resolve';

export type Site = { file: string; line: number };

/** what one reference to a table (a FROM, a join) is searched by */
export type Occ = {
	table: PgTable;
	via: string; // 'from', 'join', 'subquery'
	/** column name -> compared for equality with a value, or with another table's column (a join);
	 *  `values`: the literal values it is compared with, when the code fixes them */
	eq: Map<string, { join: boolean; values: unknown[] }>;
	range: string[];
	order: string[]; // a limited query's order, when it is on this table's columns
	patterns: string[]; // like / ilike
	perParent: boolean;
};
export type Usage = { occs: Occ[]; notes: string[] };

export type QueryHint = {
	rule: string;
	file: string;
	line: number;
	column: number;
	found: string;
	instruction: string;
};

export type SchemaTables = {
	/** absolute file → export name → table */
	byFile: Map<string, Map<string, PgTable>>;
	/** export name → tables of that name, over all schema files */
	byName: Map<string, PgTable[]>;
	all: PgTable[];
};

/** The tables the schema files export, by file and name */
export async function loadSchemaTables(files: string[]): Promise<SchemaTables> {
	const out: SchemaTables = { byFile: new Map(), byName: new Map(), all: [] };
	for (const file of files) {
		const exports = await loadModule<Record<string, unknown>>(file);
		const named = new Map<string, PgTable>();
		for (const [name, v] of Object.entries(exports ?? {})) {
			if (!is(v, PgTable)) continue;
			named.set(name, v);
			out.byName.set(name, [...(out.byName.get(name) ?? []), v]);
			if (!out.all.includes(v)) out.all.push(v);
		}
		out.byFile.set(resolve(file), named);
	}
	return out;
}

const ORM_OPERATORS = new Set([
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
	'notInArray',
	'exists',
	'and',
	'or',
	'not',
	'ne',
	'asc',
	'desc',
	'alias',
]);

/** aggregates that return a number or a bigint as the code says: `count.num()`, `sum.big()` … */
const AGGREGATES = new Set(['count', 'countDistinct', 'sum', 'sumDistinct']);

/** a table as the query names it: the table, and the name it goes by (an alias is a reference of its own) */
type Ref = { table: PgTable; name: string };
type Col = { col: Column; ref: Ref };
type Fact =
	| { kind: 'eq'; c: Col; value: unknown; known: boolean }
	| { kind: 'range'; c: Col }
	| { kind: 'pattern'; c: Col }
	| { kind: 'join'; a: Col; b: Col }
	| { kind: 'sub'; node: N };
/** the ways a condition can run: one list of facts per variant */
type Variants = Fact[][];
/** variants per query, at most: past this a query's branches are read as one */
const MAX_VARIANTS = 16;

const fromOrm = (source: string) => source === 'drizzle-orm' || source.startsWith('drizzle-orm/');

/** `const x = …` declared once in the module, by name: what a condition, table or limit held in a constant is */
function constantsOf(src: Source): Map<string, N> {
	const out = new Map<string, N>();
	const twice = new Set<string>();
	walkAll(src.ast, (n) => {
		if (n.type !== 'VariableDeclaration') return;
		for (const d of n.declarations) {
			if (d.id.type !== 'Identifier') continue;
			if (out.has(d.id.name) || n.kind !== 'const' || !d.init) twice.add(d.id.name);
			else out.set(d.id.name, d.init);
		}
	});
	for (const t of twice) out.delete(t);
	return out;
}

/** How the code names tables, columns and operators, in one module */
function resolverOf(src: Source, imports: Imports, schema: SchemaTables, resolveFile: Resolve) {
	const constants = constantsOf(src);
	const fromImport = (spec: { source: string }, name: string): PgTable | undefined => {
		const path = resolveFile(src.path, spec.source);
		const exact = path ? schema.byFile.get(path)?.get(name) : undefined;
		if (exact) return exact;
		// a path alias ('@/db/schema') or a barrel that re-exports: the schema's one table of that name
		const named = schema.byName.get(name);
		return named?.length === 1 ? named[0] : undefined;
	};
	/** a call of a drizzle-orm operator, by its exported name */
	const operator = (n: N): string | undefined => {
		if (n?.type !== 'CallExpression' || n.callee.type !== 'Identifier') return undefined;
		const imp = imports.get(n.callee.name);
		if (!imp || !fromOrm(imp.source)) return undefined;
		return ORM_OPERATORS.has(imp.imported) ? imp.imported : undefined;
	};
	const table = (n: N, depth = 0): Ref | undefined => {
		if (n?.type === 'Identifier') {
			const imp = imports.get(n.name);
			if (imp) {
				if (imp.imported === '*' || imp.imported === 'default') return undefined;
				const t = fromImport(imp, imp.imported);
				return t && { table: t, name: n.name };
			}
			const own = schema.byFile.get(src.path)?.get(n.name);
			if (own) return { table: own, name: n.name };
			// const author = alias(users, 'author')
			const init = constants.get(n.name);
			if (init && depth < 4 && operator(init) === 'alias') {
				const t = table(init.arguments[0], depth + 1);
				return t && { table: t.table, name: n.name };
			}
			return undefined;
		}
		if (n?.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier') {
			const imp = imports.get(n.object.name);
			if (imp?.imported === '*') {
				const t = fromImport(imp, n.property.name);
				return t && { table: t, name: `${n.object.name}.${n.property.name}` };
			}
		}
		return undefined;
	};
	const column = (n: N): Col | undefined => {
		if (n?.type !== 'MemberExpression' || n.computed) return undefined;
		const ref = table(n.object);
		const col = ref ? (getColumns(ref.table) as Record<string, Column>)[n.property.name] : undefined;
		return col && ref && { col, ref };
	};
	/** what a name stands for, when it is a module constant */
	const deref = (n: N): N => (n?.type === 'Identifier' && !imports.has(n.name) ? constants.get(n.name) ?? n : n);
	return { table, column, operator, deref };
}

const literalValue = (n: N): { known: boolean; value: unknown } =>
	n?.type === 'Literal' ? { known: true, value: n.value } : { known: false, value: undefined };

const isNothing = (n: N) =>
	!n || (n.type === 'Identifier' && n.name === 'undefined')
	|| (n.type === 'Literal' && (n.value === null || n.value === false));

const TS_FILE = /\.[cm]?tsx?$/;

/** Text that is a number's digits: a number made into a string (`String(n)`, `n.toFixed(2)`, `${n}` with fixed text
 *  around it), or a number itself. `up`: the ancestors, for the functions whose parameters it may name */
function digits(src: Source, n: N, up: N[]): boolean {
	if (!n) return false;
	if (n.type === 'TemplateLiteral') return n.expressions.every((e: N) => digits(src, e, up));
	if (n.type === 'CallExpression') {
		const c = n.callee;
		if (c.type === 'Identifier' && c.name === 'String' && n.arguments.length === 1) {
			return numeric(src, n.arguments[0], up);
		}
		if (
			c.type === 'MemberExpression' && !c.computed && ['toString', 'toFixed', 'toPrecision'].includes(c.property.name)
		) return numeric(src, c.object, up);
	}
	return numeric(src, n, up);
}

/** An expression that can only give a number (or a bigint, or NaN): no text it could carry */
function numeric(src: Source, n: N, up: N[], seen = new Set<string>()): boolean {
	switch (n?.type) {
		case 'Literal':
			return typeof n.value === 'number' || typeof n.value === 'bigint';
		case 'ParenthesizedExpression':
			return numeric(src, n.expression, up, seen);
		case 'UnaryExpression':
			return ['-', '+', '~'].includes(n.operator);
		case 'BinaryExpression':
			// + concatenates when either side is a string; the others always make a number
			return n.operator === '+'
				? numeric(src, n.left, up, seen) && numeric(src, n.right, up, seen)
				: ['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>'].includes(n.operator);
		case 'CallExpression': {
			const c = n.callee;
			if (c.type === 'Identifier') return ['Number', 'parseInt', 'parseFloat', 'BigInt'].includes(c.name);
			return c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier'
				&& (c.object.name === 'Math'
					|| (c.object.name === 'Number' && ['parseInt', 'parseFloat'].includes(c.property.name)));
		}
		case 'MemberExpression':
			return !n.computed && n.property.name === 'length';
		case 'Identifier': {
			if (seen.has(n.name)) return false;
			seen.add(n.name);
			const typed = (id: N) => id?.numberTyped === true; // ast.ts keeps that of the annotation it drops
			// a parameter of a function around it: typed a number, or (in TypeScript) with a number as its default
			for (const fn of [...up].reverse()) {
				if (!fn.params) continue;
				for (const p of fn.params) {
					const id = p.type === 'AssignmentPattern' ? p.left : p.type === 'TSParameterProperty' ? p.parameter : p;
					if (id?.type !== 'Identifier' || id.name !== n.name) continue;
					if (typed(id)) return true;
					return p.type === 'AssignmentPattern' && TS_FILE.test(src.file)
						&& numeric(src, p.right, up, seen);
				}
			}
			// a const in a function around it, or in the module
			let found: boolean | undefined;
			for (const scope of [...up].reverse()) {
				walkAll(scope, (d: N) => {
					if (found !== undefined) return false;
					if (
						d !== scope
						&& (d.type === 'FunctionDeclaration' || d.type === 'FunctionExpression'
							|| d.type === 'ArrowFunctionExpression')
					) return false;
					if (d.type === 'VariableDeclaration' && d.kind === 'const') {
						for (const v of d.declarations) {
							if (v.id.type === 'Identifier' && v.id.name === n.name) {
								found = typed(v.id) || (!!v.init && numeric(src, v.init, up, seen));
							}
						}
					}
				});
				if (found !== undefined) return found;
			}
			return false;
		}
		default:
			return false;
	}
}

export function readQueries(
	sources: Source[],
	schema: SchemaTables | undefined,
	resolveFile: Resolve = createResolver(),
): { usages: Array<{ site: Site; usage: Usage }>; hints: QueryHint[] } {
	const usages: Array<{ site: Site; usage: Usage }> = [];
	const hints: QueryHint[] = [];

	for (const src of sources) {
		const imports = importsOf(src);
		const hint = (n: N, rule: string, instruction: string) =>
			hints.push({
				rule,
				file: src.file,
				line: src.lineAt(n.start),
				column: src.columnAt(n.start),
				found: short(src.text.slice(n.start, n.end), 120),
				instruction,
			});

		// sql.raw() with anything but a constant: its text goes into the SQL as is. Text that can only be a number
		// (`String(hours + 1)`, `${limit}` of a number) can't carry SQL: not reported
		walkAncestors(src.ast, (n, up) => {
			if (
				n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed
				|| n.callee.property.name !== 'raw' || n.callee.object.type !== 'Identifier'
			) return;
			const imp = imports.get(n.callee.object.name);
			if (imp?.imported !== 'sql' || !fromOrm(imp.source)) return;
			const a = n.arguments[0];
			const constant = (a?.type === 'Literal' && typeof a.value === 'string')
				|| (a?.type === 'TemplateLiteral' && a.expressions.length === 0);
			if (!constant && !digits(src, a, up)) {
				hint(
					n,
					'security.raw-with-variable',
					'sql.raw() puts its text into the SQL as is: a value from a variable can inject SQL. Pass values as '
						+ 'parameters (sql`… ${value} …`), identifiers with sql.identifier(), and keep sql.raw for text the code '
						+ 'fixes (or check the value against a list of allowed ones first)',
				);
			}
		});

		const r = schema ? resolverOf(src, imports, schema, resolveFile) : undefined;

		// count() and sum() returned with no stated mode: whether the value fits a number is for the code to say
		walkAncestors(src.ast, (n, up) => {
			if (n.type !== 'CallExpression' || n.callee.type !== 'Identifier') return;
			const imp = imports.get(n.callee.name);
			if (!imp || !fromOrm(imp.source) || !AGGREGATES.has(imp.imported)) return;
			// a field of a select (or extras): the call itself, or the call `.as('name')`
			let value = n;
			let at = up.length - 2;
			const member = up[at];
			if (member?.type === 'MemberExpression' && member.object === n && member.property?.name === 'as') {
				value = up[at - 1];
				at -= 2;
			}
			if (up[at]?.type !== 'Property' || up[at].value !== value) return;
			const name = imp.imported;
			if (name === 'count' || name === 'countDistinct') {
				hint(
					n,
					'query.aggregate-mode',
					`${name}() returns a number, and throws past 2^53 - 1 (Number.MAX_SAFE_INTEGER). Say which you expect: `
						+ `${name}.num() for a number, ${name}.big() for a bigint when the count can grow past it`,
				);
				return;
			}
			// sum over an integer column; over decimals the exact digits sum() returns are the answer
			const c = r?.column(n.arguments[0]);
			const type = (c?.col as unknown as { getSQLType?(): string } | undefined)?.getSQLType?.();
			if (!type || !/^(smallint|integer|bigint|smallserial|serial|bigserial)$/.test(type)) return;
			hint(
				n,
				'query.aggregate-mode',
				`${name}() of an integer column returns its digits as a string. Say what you want back: ${name}.num() for a `
					+ `number (a sum past 2^53 - 1 throws), ${name}.big() for a bigint when it can grow past it, as sums of money `
					+ 'in cents, bytes or counters do',
			);
		});

		if (!schema || !r) continue;
		const seen = new WeakSet<object>();

		/** inArray / notInArray over an array column: a match of the whole array, which is rarely what was meant */
		walkAll(src.ast, (n) => {
			const op = r.operator(n);
			if (op !== 'inArray' && op !== 'notInArray') return;
			const c = r.column(n.arguments[0]);
			if (!c || !((c.col as unknown as { dimensions?: number }).dimensions! > 0)) return;
			hint(
				n,
				'query.in-array-on-array-column',
				`${op} on an array column matches rows whose whole array equals one of the listed arrays, in the same item `
					+ 'order. For "has any of these" use arrayOverlaps (&&), for "has all of these" arrayContains (@>), for '
					+ '"only these" arrayContained (<@). Keep it if the array is a key (a sorted member list, a path), and '
					+ 'write it sorted the same way everywhere',
			);
		});

		const isQuery = (n: N) => {
			const { calls } = chainOf(n);
			return calls.length > 0 && calls[0]!.name.startsWith('select');
		};

		/** sql`${col} = ${v}`, `${col} > ${v}`, `${col} = any(${v})`: one comparison, and nothing else */
		const comparisonIn = (t: N): Fact[] | undefined => {
			if (t.tag.type !== 'Identifier' || imports.get(t.tag.name)?.imported !== 'sql') return undefined;
			const q = t.quasi.quasis.map((x: N) => x.value.cooked ?? x.value.raw) as string[];
			const e = t.quasi.expressions;
			if (e.length !== 2 || q[0]!.trim() !== '') return undefined;
			const c = r.column(e[0]);
			const m = /^\s*(=|<|>|<=|>=)\s*(any\s*\(\s*)?$/i.exec(q[1]!);
			if (!c || !m || r.column(e[1]) || q[2]!.trim() !== (m[2] ? ')' : '')) return undefined;
			return m[1] === '=' ? [{ kind: 'eq', c, value: undefined, known: false }] : [{ kind: 'range', c }];
		};

		/** The variants of a condition, or undefined when it can't be read */
		const variantsOf = (node: N, depth = 0): Variants | undefined => {
			if (depth > 8) return undefined;
			if (isNothing(node)) return [[]];
			const cond = r.deref(node);
			if (cond !== node) return variantsOf(cond, depth + 1);
			if (cond.type === 'ConditionalExpression') {
				const a = variantsOf(cond.consequent, depth + 1);
				const b = variantsOf(cond.alternate, depth + 1);
				return a && b ? [...a, ...b] : undefined;
			}
			// `name && eq(users.name, name)`: the condition, or nothing
			if (cond.type === 'LogicalExpression' && cond.operator === '&&') {
				const b = variantsOf(cond.right, depth + 1);
				return b && [[], ...b];
			}
			if (cond.type === 'TaggedTemplateExpression') {
				const f = comparisonIn(cond);
				return f && [f];
			}
			const op = r.operator(cond);
			if (!op) return undefined;
			const [a, b] = cond.arguments;
			const ca = r.column(a);
			const cb = r.column(b);
			const one = (fs: Fact[]): Variants => [fs];
			switch (op) {
				case 'eq':
					if (ca && cb) return one([{ kind: 'join', a: ca, b: cb }]);
					if (ca || cb) {
						const { known, value } = literalValue(r.deref(ca ? b : a));
						return one([{ kind: 'eq', c: (ca ?? cb)!, value, known }]);
					}
					return one([]);
				case 'gt':
				case 'gte':
				case 'lt':
				case 'lte':
					return one(ca && !cb ? [{ kind: 'range', c: ca }] : cb && !ca ? [{ kind: 'range', c: cb }] : []);
				case 'between':
					return one(ca ? [{ kind: 'range', c: ca }] : []);
				case 'like':
				case 'ilike':
					return one(ca ? [{ kind: 'pattern', c: ca }] : []);
				case 'isNull':
					return one(ca ? [{ kind: 'eq', c: ca, value: null, known: true }] : []);
				case 'inArray':
					if (!ca) return one([]);
					if (b?.type === 'ArrayExpression' && b.elements.length === 0) return one([]); // `1 = 0`: no rows
					return one(
						isQuery(b)
							? [{ kind: 'eq', c: ca, value: undefined, known: false }, { kind: 'sub', node: b }]
							: [{ kind: 'eq', c: ca, value: undefined, known: false }],
					);
				case 'exists':
					return one(isQuery(a) ? [{ kind: 'sub', node: a }] : []);
				case 'and': {
					// every combination of its parts' variants
					let out: Variants = [[]];
					for (const part of cond.arguments) {
						const vs = variantsOf(part, depth + 1) ?? [[]];
						out = out.flatMap((x) => vs.map((y) => [...x, ...y]));
						if (out.length > MAX_VARIANTS) return [out.flat()];
					}
					return out;
				}
				case 'notInArray':
					return one([]);
				default:
					return undefined; // or, not, ne: they don't narrow the whole query
			}
		};

		/** The usages of one query chain: one per variant of its conditions */
		const usagesOf = (top: N): Usage[] => {
			const { calls, root } = chainOf(top);
			if (!calls.length) return [];
			const name = calls[0]!.name;
			const relational = (name === 'findMany' || name === 'findFirst') && root?.type === 'MemberExpression'
				&& !root.computed && root.object.type === 'MemberExpression' && root.object.property?.name === 'query';
			if (!name.startsWith('select') && name !== 'update' && name !== 'delete' && name !== '$count' && !relational) {
				return [];
			}
			const where = name === '$count'
				? calls[0]!.node.arguments[1]
				: calls.find((c) => c.name === 'where')?.node.arguments[0];
			const variants = relational ? [[]] : variantsOf(where);
			return (variants ?? [undefined]).slice(0, MAX_VARIANTS).flatMap((v) => {
				const u = build(top, v, where);
				return u?.occs.length ? [u] : [];
			});
		};

		/** One usage: the query with its where read as `variant` (undefined: the where couldn't be read) */
		const build = (top: N, variant: Fact[] | undefined, whereNode: N): Usage | undefined => {
			const { calls, root } = chainOf(top);
			const u: Usage = { occs: [], notes: [] };
			const byRef = new Map<string, Occ>();
			const occFor = (ref: Ref, via: string): Occ => {
				let o = byRef.get(ref.name);
				if (!o) {
					o = { table: ref.table, via, eq: new Map(), range: [], order: [], patterns: [], perParent: false };
					byRef.set(ref.name, o);
					u.occs.push(o);
				}
				return o;
			};
			const addEq = (o: Occ, col: string, join: boolean, value?: unknown, isKnown = false) => {
				const e = o.eq.get(col) ?? { join: false, values: [] };
				e.join ||= join;
				if (isKnown && !e.values.includes(value)) e.values.push(value);
				o.eq.set(col, e);
			};
			const apply = (fs: Fact[], via: string) => {
				for (const f of fs) {
					if (f.kind === 'eq') addEq(occFor(f.c.ref, via), f.c.col.name, false, f.value, f.known);
					else if (f.kind === 'range') occFor(f.c.ref, via).range.push(f.c.col.name);
					else if (f.kind === 'pattern') occFor(f.c.ref, via).patterns.push(f.c.col.name);
					else if (f.kind === 'join') {
						addEq(occFor(f.a.ref, via), f.a.col.name, true);
						addEq(occFor(f.b.ref, via), f.b.col.name, true);
					} else visit(f.node, 'subquery', 'own');
				}
			};
			const unreadable = (n: N) =>
				u.notes.push(`a condition the analysis can't read: ${short(src.text.slice(n.start, n.end), 60)}`);
			const orderOf = (terms: N[], limited: boolean) => {
				if (!limited || !terms.length) return;
				const cols = terms.map((t) =>
					r.column(t) ?? (['asc', 'desc'].includes(r.operator(t) ?? '') ? r.column(t.arguments[0]) : undefined)
				);
				if (cols.some((c) => !c)) return;
				const refs = new Set(cols.map((c) => c!.ref.name));
				if (refs.size === 1) occFor(cols[0]!.ref, 'from').order.push(...cols.map((c) => c!.col.name));
			};
			/** a select / update / delete chain; `fs`: its where's facts, else read from the chain itself */
			const visit = (n: N, via: string, fs: Fact[] | undefined | 'own'): void => {
				const { calls } = chainOf(n);
				for (const c of calls) seen.add(c.node);
				const arg = (name: string) => calls.find((c) => c.name === name)?.node.arguments;
				const first = calls[0]?.name ?? '';
				let ref: Ref | undefined;
				if (first.startsWith('select')) ref = r.table(arg('from')?.[0]);
				else if (first === 'update' && arg('set')) ref = r.table(calls[0]!.node.arguments[0]);
				else if (first === 'delete') ref = r.table(calls[0]!.node.arguments[0]);
				if (!ref) return;
				occFor(ref, via);
				for (const c of calls) {
					if (!/^(inner|left|right|full|cross)Join(Lateral)?$/.test(c.name)) continue;
					const t = r.table(c.node.arguments[0]);
					if (t) occFor(t, 'join');
					else u.notes.push('a join on a subquery or view: its inside is not analyzed');
					const on = c.node.arguments[1];
					const vs = on ? variantsOf(on) : [[]];
					if (vs) apply(vs[0]!, 'join');
					else unreadable(on);
				}
				const where = arg('where')?.[0];
				if (fs === 'own') {
					const vs = variantsOf(where);
					if (vs) apply(vs[0]!, via);
					else unreadable(where);
				} else if (fs) apply(fs, via);
				else if (where) unreadable(where);
				const limit = arg('limit')?.[0];
				orderOf(arg('orderBy') ?? [], !!limit && !isNothing(r.deref(limit)));
			};

			const name = calls[0]!.name;
			if (name.startsWith('select') || name === 'update' || name === 'delete') {
				visit(top, 'from', variant);
			} else if (name === '$count') {
				for (const c of calls) seen.add(c.node);
				const ref = r.table(calls[0]!.node.arguments[0]);
				if (!ref) return undefined;
				occFor(ref, 'from');
				if (variant) apply(variant, 'from');
				else if (whereNode) unreadable(whereNode);
			} else {
				seen.add(calls[0]!.node);
				const named = schema.byName.get(root.property.name);
				if (named?.length !== 1) return undefined;
				const o = occFor({ table: named[0]!, name: root.property.name }, 'from');
				const cfg = calls[0]!.node.arguments[0];
				if (cfg?.type === 'ObjectExpression') relationalFilter(cfg, named[0]!, o, name === 'findFirst', u, addEq);
			}
			return u;
		};

		walkAll(src.ast, (n) => {
			if (n.type !== 'CallExpression' || seen.has(n)) return;
			const site = { file: src.file, line: src.lineAt(n.start) };
			for (const usage of usagesOf(n)) usages.push({ site, usage });
		});
	}
	return { usages, hints };
}

/** A relational query's top-level where, orderBy and limit; its `with` needs the relations, which aren't read */
function relationalFilter(
	cfg: N,
	table: PgTable,
	o: Occ,
	first: boolean,
	u: Usage,
	addEq: (o: Occ, col: string, join: boolean, value?: unknown, isKnown?: boolean) => void,
) {
	const columns = getColumns(table) as Record<string, Column>;
	const prop = (name: string) => cfg.properties.find((p: N) => keyName(p) === name)?.value;
	const field = (col: Column, v: N): void => {
		if (v?.type !== 'ObjectExpression') {
			return addEq(o, col.name, false, v?.type === 'Literal' ? v.value : undefined, v?.type === 'Literal');
		}
		for (const p of v.properties) {
			const op = keyName(p);
			if (op === 'eq') {
				addEq(o, col.name, false, p.value.type === 'Literal' ? p.value.value : undefined, p.value.type === 'Literal');
			} else if (op === 'in') addEq(o, col.name, false);
			else if (op === 'isNull' && p.value.type === 'Literal' && p.value.value === true) {
				addEq(o, col.name, false, null, true);
			} else if (op && ['gt', 'gte', 'lt', 'lte'].includes(op)) o.range.push(col.name);
			else if (op === 'like' || op === 'ilike') o.patterns.push(col.name);
			else if (op === 'AND' && p.value.type === 'ArrayExpression') { for (const y of p.value.elements) field(col, y); }
		}
	};
	const filter = (f: N): void => {
		if (f?.type !== 'ObjectExpression') return;
		for (const p of f.properties) {
			const k = keyName(p);
			if (!k) continue;
			if (k === 'AND' && p.value.type === 'ArrayExpression') { for (const x of p.value.elements) filter(x); }
			else if (k === 'OR' || k === 'NOT') continue; // doesn't narrow the whole
			else if (k === 'RAW') u.notes.push('a RAW relational filter: not analyzed');
			else if (columns[k]) field(columns[k]!, p.value);
			else u.notes.push(`a filter on the relation ${k}: not analyzed`);
		}
	};
	filter(prop('where'));
	const limited = first || prop('limit') !== undefined;
	const orderBy = prop('orderBy');
	if (limited && orderBy?.type === 'ObjectExpression') {
		const cols = orderBy.properties.map((p: N) => columns[keyName(p) ?? '']);
		if (cols.every(Boolean)) o.order.push(...cols.map((c: Column) => c.name));
	}
	if (prop('with')) u.notes.push('relational `with`: the related tables are not analyzed');
}
