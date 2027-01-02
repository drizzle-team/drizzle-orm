// What a query searches its tables by, read from drizzle's own objects while the build evaluates it.
//
// The conditions: the eval module gets the drizzle-orm operators wrapped (`tracked`), and each wrapped call tags the
// SQL it returns with what it guarantees about a row: eq(col, value) an equality, gt(col, value) a range,
// eq(a.x, b.y) a join, and() all of its parts. or() and not() aren't wrapped, so nothing under them counts, which is
// right: a branch of an OR doesn't narrow the whole. The rest comes from the builder's config (its table, joins,
// where, order and limit) and, for a relational query, from its config object and the relations' columns.
import {
	and,
	asc,
	between,
	Column,
	desc,
	entityKind,
	eq,
	exists,
	getTableColumns,
	gt,
	gte,
	ilike,
	inArray,
	is,
	isNull,
	like,
	lt,
	lte,
	Param,
	Placeholder,
	SQL,
	Table,
} from 'drizzle-orm';

/** what one reference to a table (a FROM, a join, a relational `with` or relation filter) is searched by */
export type Occ = {
	table: Table;
	via: string; // how the query reaches it: 'from', 'join', 'with posts', 'filter on posts' …
	/** column name -> compared for equality with a value, or with another table's column (a join);
	 *  `values`: the literal values it is compared with, when the code fixes them */
	eq: Map<string, { join: boolean; values: unknown[] }>;
	range: string[];
	order: string[]; // a limited query's order, when it is on this table's columns
	patterns: string[]; // like / ilike
	/** read once per row of another table (a relational `with` or relation filter: a lateral subquery or EXISTS),
	 *  so its join columns are its equality search. In a plain join the planner picks which side drives */
	perParent: boolean;
};
export type Usage = { occs: Occ[]; notes: string[] };

type Fact =
	| { kind: 'eq'; col: Column; value: unknown; known: boolean }
	| { kind: 'range' | 'pattern'; col: Column }
	| { kind: 'join'; a: Column; b: Column }
	| { kind: 'sub'; builder: object };

const facts = new WeakMap<object, Fact[]>();
const orders = new WeakMap<object, Column>();
const tag = <T>(result: T, fs: Fact[]): T => {
	if (result && typeof result === 'object') facts.set(result, [...(facts.get(result) ?? []), ...fs]);
	return result;
};

/** a value the code wrote down (true, 'x', 5), not a per-call placeholder or an expression */
const known = (v: unknown): boolean =>
	!is(v, Placeholder) && !(is(v, Param) && is(v.value, Placeholder)) && !is(v, SQL) && !is(v, Column);
const valueOf = (v: unknown): unknown => (is(v, Param) ? v.value : v);
const isBuilder = (v: unknown): v is object => typeof v === 'object' && v !== null && 'config' in v && !is(v, Column);

const compare = (kind: 'eq' | 'range') => (a: unknown, b: unknown): Fact[] => {
	if (is(a, Column) && is(b, Column)) return kind === 'eq' ? [{ kind: 'join', a, b }] : [];
	const [col, v] = is(a, Column) ? [a, b] : is(b, Column) ? [b, a] : [undefined, undefined];
	if (!col) return [];
	return kind === 'eq' ? [{ kind, col, value: valueOf(v), known: known(v) }] : [{ kind, col }];
};

// deno-lint-ignore no-explicit-any
type Fn = (...a: any[]) => any;
const wrap = <F extends Fn>(f: F, describe: (...a: Parameters<F>) => Fact[]): F =>
	((...a: Parameters<F>) => tag(f(...a), describe(...a))) as F;

/** The operators the eval module hands the chain in place of drizzle-orm's, by their exported names */
export const tracked: Record<string, Fn> = {
	eq: wrap(eq, compare('eq')),
	gt: wrap(gt, compare('range')),
	gte: wrap(gte, compare('range')),
	lt: wrap(lt, compare('range')),
	lte: wrap(lte, compare('range')),
	between: wrap(between, (c) => (is(c, Column) ? [{ kind: 'range', col: c }] : [])),
	like: wrap(like, (c) => (is(c, Column) ? [{ kind: 'pattern', col: c }] : [])),
	ilike: wrap(ilike, (c) => (is(c, Column) ? [{ kind: 'pattern', col: c }] : [])),
	isNull: wrap(isNull, (c) => (is(c, Column) ? [{ kind: 'eq', col: c, value: null, known: true }] : [])),
	inArray: wrap(inArray, (c: unknown, vs: unknown) => {
		if (!is(c, Column)) return [];
		if (isBuilder(vs)) return [{ kind: 'eq', col: c, value: undefined, known: false }, { kind: 'sub', builder: vs }];
		if (Array.isArray(vs) && vs.length === 0) return []; // `1 = 0`: no rows, nothing to index
		return [{ kind: 'eq', col: c, value: undefined, known: false }];
	}),
	exists: wrap(exists, (q: unknown) => (isBuilder(q) ? [{ kind: 'sub', builder: q }] : [])),
	and: wrap(and, (...cs: unknown[]) => cs.flatMap((c) => (c && typeof c === 'object' ? facts.get(c) ?? [] : []))),
	asc: wrap(asc, () => []),
	desc: wrap(desc, () => []),
};
// the column an order term sorts by: asc(col) / desc(col) remember it
for (const name of ['asc', 'desc'] as const) {
	const f = tracked[name]!;
	tracked[name] = (c: unknown) => {
		const r = f(c);
		if (is(c, Column)) orders.set(r, c);
		return r;
	};
}

/** sql`${col} = ${v}`, `${col} > ${v}`, `${col} = any(${v})` and alike, written as one comparison: what it searches
 *  by. Anything longer (and, or, functions) isn't read. */
function comparisonIn(s: SQL): Fact[] | undefined {
	const chunks = s.queryChunks as unknown[];
	const text = (c: unknown) =>
		typeof c === 'object' && c !== null && kindsOf(c).has('StringChunk')
			? ([] as string[]).concat((c as { value: string | string[] }).value).join('')
			: undefined;
	// sql`` leaves out empty text: the column may come first
	const lead = text(chunks[0]);
	if (lead !== undefined && lead.trim() !== '') return undefined;
	const [col, op, value, ...rest] = lead === undefined ? chunks : chunks.slice(1);
	if (!is(col, Column) || value === undefined) return undefined;
	const m = /^\s*(=|<|>|<=|>=)\s*(any\s*\(\s*)?$/i.exec(text(op) ?? '');
	if (!m || is(value, Column)) return undefined;
	const tail = rest.map(text).join('');
	if (rest.some((c) => text(c) === undefined) || tail.trim() !== (m[2] ? ')' : '')) return undefined;
	return m[1] === '=' ? [{ kind: 'eq', col, value: undefined, known: false }] : [{ kind: 'range', col }];
}

const kindsOf = (o: object): Set<string> => {
	const s = new Set<string>();
	for (let c = o.constructor as { [entityKind]?: string } | undefined; c; c = Object.getPrototypeOf(c)) {
		if (c[entityKind]) s.add(c[entityKind]);
	}
	return s;
};

type RelCfg = { table: Table; name: string; relations: Record<string, Rel> };
/** a relation's column: the builder's wrapper, holding the column in `_.column` */
type RelCol = { _: { column: Column } };
type Rel = {
	relationType: 'one' | 'many';
	sourceColumns: RelCol[];
	targetColumns: RelCol[];
	targetTableName: string;
	through?: { source: RelCol[]; target: RelCol[] };
	throughTable?: Table;
	where?: unknown;
};
const nameOf = (c: RelCol): string => (is(c, Column) ? c.name : c._.column.name);

/** The usage of a built query: `builder` as the chain left it (before _prepare) */
export function usageOf(builder: object): Usage {
	const u: Usage = { occs: [], notes: [] };
	// occurrences by the table object a column points at: an alias is a table object of its own
	const byTable = new Map<object, Occ>();
	const occFor = (table: Table, via: string): Occ => {
		let o = byTable.get(table);
		if (!o) {
			o = { table, via, eq: new Map(), range: [], order: [], patterns: [], perParent: false };
			byTable.set(table, o);
			u.occs.push(o);
		}
		return o;
	};
	const fresh = (table: Table, via: string, perParent = false): Occ => {
		const o: Occ = { table, via, eq: new Map(), range: [], order: [], patterns: [], perParent };
		u.occs.push(o);
		return o;
	};
	const addEq = (o: Occ, col: string, join: boolean, value?: unknown, isKnown = false) => {
		const e = o.eq.get(col) ?? { join: false, values: [] };
		e.join ||= join;
		if (isKnown && !e.values.includes(value)) e.values.push(value);
		o.eq.set(col, e);
	};
	const colOcc = (c: Column, via: string) => occFor(c.table as Table, via);

	const applyFacts = (cond: unknown, via: string) => {
		if (!cond || typeof cond !== 'object') return;
		const fs = facts.get(cond) ?? (is(cond, SQL) ? comparisonIn(cond) : undefined);
		if (!fs) {
			if (is(cond, SQL)) u.notes.push(`a condition the analysis can't read (sql text, or, not)`);
			return;
		}
		for (const f of fs) {
			if (f.kind === 'eq') addEq(colOcc(f.col, via), f.col.name, false, f.value, f.known);
			else if (f.kind === 'range') colOcc(f.col, via).range.push(f.col.name);
			else if (f.kind === 'pattern') colOcc(f.col, via).patterns.push(f.col.name);
			else if (f.kind === 'join') {
				addEq(colOcc(f.a, via), f.a.name, true);
				addEq(colOcc(f.b, via), f.b.name, true);
			} else visit(f.builder, 'subquery');
		}
	};
	const orderOf = (terms: unknown[] | undefined, limited: boolean) => {
		if (!limited || !terms?.length) return;
		const cols = terms.map((t) => (is(t, Column) ? t : typeof t === 'object' && t ? orders.get(t) : undefined));
		if (cols.some((c) => !c)) return;
		const tables = new Set(cols.map((c) => c!.table));
		if (tables.size === 1) colOcc(cols[0]!, 'from').order.push(...cols.map((c) => c!.name));
	};

	const visit = (b: object, via: string): void => {
		const kinds = kindsOf(b);
		// deno-lint-ignore no-explicit-any
		const cfg = (b as any).config;
		if (kinds.has('PgRelationalQueryV2')) {
			// deno-lint-ignore no-explicit-any
			const q = b as any;
			return relational(
				q.config === true ? {} : q.config,
				q.tableConfig,
				q.schema,
				fresh(q.table, via),
				q.mode === 'first',
			);
		}
		if (kinds.has('PgCountBuilder')) {
			// deno-lint-ignore no-explicit-any
			const c = (b as any).countConfig;
			if (is(c.source, Table)) occFor(c.source, via);
			return applyFacts(c.filters, via);
		}
		if (kinds.has('PgRaw')) return void u.notes.push('raw SQL (db.execute): not analyzed');
		if (kinds.has('PgInsert')) return; // an insert searches nothing (its conflict target must be a unique index anyway)
		if (!cfg) return void u.notes.push(`a ${[...kinds][0]} query: not analyzed`);
		if (is(cfg.table, Table)) occFor(cfg.table, via);
		for (const j of cfg.joins ?? []) {
			if (is(j.table, Table)) occFor(j.table, 'join');
			else u.notes.push('a join on a subquery or view: its inside is not analyzed');
			applyFacts(j.on, 'join');
		}
		applyFacts(cfg.where, via);
		orderOf(cfg.orderBy, cfg.limit !== undefined);
	};

	// deno-lint-ignore no-explicit-any
	const relational = (config: any, tc: RelCfg, schema: Record<string, RelCfg>, occ: Occ, first: boolean): void => {
		const filter = (f: unknown, t: RelCfg, o: Occ): void => {
			if (!f || typeof f !== 'object') return;
			for (const [k, v] of Object.entries(f)) {
				if (v === undefined) continue;
				if (k === 'AND') { for (const x of v as unknown[]) filter(x, t, o); }
				else if (k === 'OR' || k === 'NOT') continue; // doesn't narrow the whole
				else if (k === 'RAW') u.notes.push(`a RAW relational filter: not analyzed`);
				else if (t.relations[k]) {
					// a filter on a relation: an EXISTS over the related table, joined by the relation's columns
					const rel = t.relations[k]!;
					const target = schema[rel.targetTableName]!;
					filter(v, target, joinTo(rel, target, `filter on ${k}`));
				} else {
					const col = getTableColumns(t.table)[k];
					if (col) field(col, v, o);
				}
			}
		};
		const field = (col: Column, v: unknown, o: Occ): void => {
			if (typeof v !== 'object' || v === null || is(v, Placeholder)) {
				return addEq(o, col.name, false, v, known(v));
			}
			for (const [op, x] of Object.entries(v)) {
				if (op === 'eq') addEq(o, col.name, false, valueOf(x), known(x));
				else if (op === 'in') addEq(o, col.name, false);
				else if (op === 'isNull' && x === true) addEq(o, col.name, false, null, true);
				else if (['gt', 'gte', 'lt', 'lte'].includes(op)) o.range.push(col.name);
				else if (op === 'like' || op === 'ilike') o.patterns.push(col.name);
				else if (op === 'AND') { for (const y of x as unknown[]) field(col, y, o); }
			}
		};
		/** the related table's reference, joined to the current one by the relation's columns */
		const joinTo = (rel: Rel, target: RelCfg, via: string): Occ => {
			if (rel.through && rel.throughTable) {
				// many-to-many: the junction table is searched by the source side, the target by its own columns
				const junction = fresh(rel.throughTable, `${via} (junction)`, true);
				for (const c of rel.through.source) addEq(junction, nameOf(c), true);
				const o = fresh(target.table, via, true);
				for (const c of rel.targetColumns) addEq(o, nameOf(c), true);
				return o;
			}
			const o = fresh(target.table, via, true);
			for (const c of rel.targetColumns) addEq(o, nameOf(c), true);
			if (rel.where) filter(rel.where, target, o);
			return o;
		};
		const orderBy = (ob: unknown, t: RelCfg, o: Occ, limited: boolean) => {
			if (!limited || !ob) return;
			let cols: Array<Column | undefined>;
			if (typeof ob === 'function') {
				const r = ob(getTableColumns(t.table), { ...tracked, sql: () => undefined });
				cols = (Array.isArray(r) ? r : [r]).map((
					x: unknown,
				) => (is(x, Column) ? x : x ? orders.get(x as object) : undefined));
			} else cols = Object.keys(ob as object).map((k) => getTableColumns(t.table)[k]);
			if (cols.every(Boolean)) o.order.push(...cols.map((c) => c!.name));
		};

		filter(config.where, tc, occ);
		orderBy(config.orderBy, tc, occ, first || config.limit !== undefined);
		for (const [name, sub] of Object.entries(config.with ?? {})) {
			if (!sub) continue;
			const rel = tc.relations[name];
			if (!rel) continue;
			const target = schema[rel.targetTableName]!;
			const o = joinTo(rel, target, `with ${name}`);
			// deno-lint-ignore no-explicit-any
			const c = (sub === true ? {} : sub) as any;
			filter(c.where, target, o);
			// rows per parent, read in order up to the limit: (join columns, order) can stop early
			orderBy(c.orderBy, target, o, c.limit !== undefined);
			for (const [n2, s2] of Object.entries(c.with ?? {})) {
				if (s2) relational({ with: { [n2]: s2 } }, target, schema, o, false);
			}
		}
	};

	visit(builder, 'from');
	return u;
}
