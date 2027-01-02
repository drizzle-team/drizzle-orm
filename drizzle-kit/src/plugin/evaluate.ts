// Build time: runs a query chain against drizzle.mock() and records what drizzle would hand the session (the SQL
// text, the parameter list, the mode and the row shape) as source text the rewritten module can carry. When the
// rows are mapped by functions (a custom type's fromDriver, a relational or $count mapper), the record says so
// (`late`) and the run time takes them from drizzle. A query whose SQL can't be fixed (a value only known at run
// time in the SQL, a column default computed in JS) is reported as skipped, and its call site stays as it was.
//
// The transform's generated module imports this one, next to the app's own modules, in one loader: drizzle's
// classes here are the ones the app's schema is made of.
import { Column, entityKind, getColumns, is, Param, Placeholder, Table } from 'drizzle-orm';
import { PgCustomColumn } from 'drizzle-orm/pg-core';
import { drizzle, PostgresSession } from 'drizzle-orm/postgres';
// the checks the rewritten call sites run: a drizzle-orm without them can't run them, and the build says so
import 'drizzle-orm/prebuilt';
import { shapeMapperSource } from 'drizzle-orm/postgres/client/precompile';

export const mock = drizzle.mock();
export const ph = (name: string) => new Placeholder(name);

type Relations = Record<string, { table: Table; relations: Record<string, { targetTableName: string }> }>;
const relationsOf = (db: unknown): Relations | undefined => (db as { _?: { relations?: Relations } })?._?.relations;
const columnsOf = (t: Table) => getColumns(t) as unknown as Record<string, Column>;

/** A mock with the relations of the app's db, for its relational queries (`db.query.<table>`) */
const mocks = new WeakMap<object, unknown>();
export function mockOf(db: object): unknown {
	let m = mocks.get(db);
	if (!m) mocks.set(db, m = drizzle.mock({ relations: relationsOf(db) as never }));
	return m;
}

/** The column a relational filter compares a value with: `path` is the relations from `table`, then its key */
export function relCol(db: unknown, table: string, path: string[]): Column {
	const rels = relationsOf(db) ?? {};
	let t = table;
	for (const r of path.slice(0, -1)) {
		const next = rels[t]?.relations[r]?.targetTableName;
		if (!next) throw new Error(`no relation ${t}.${r}`);
		t = next;
	}
	const rel = rels[t];
	const col = rel && columnsOf(rel.table)[path[path.length - 1]!];
	if (!is(col, Column)) throw new Error(`no column ${t}.${path[path.length - 1]}`);
	return col;
}

// A value position whose expression only uses imports: a drizzle object there (a column, sql``) is part of the query
// and stays; anything else is a value the app may change (config, env) and is read per call, as a placeholder.
let runtimeValues: number[] = [];
const isDrizzleObject = (v: unknown): boolean =>
	typeof v === 'object' && v !== null && entityKind in ((v as object).constructor ?? {});
export function val(index: number, name: string, get: () => unknown, column?: () => unknown, rel = false): unknown {
	const v = get();
	if (isDrizzleObject(v)) return v;
	// in a relational filter an object is a filter of its own (`{ gt: 1 }`): part of the query
	if (rel && typeof v === 'object' && v !== null) return v;
	runtimeValues.push(index);
	return bind(column, name, rel);
}

/** The placeholder for a per-call value. An operator's value is encoded by the column it is compared with, as
 *  eq(col, value) does; drizzle leaves a placeholder there unencoded, so it is wrapped here. In a relational
 *  filter (`rel`) drizzle reads a Param as a filter object, so the placeholder stays bare and its column is noted
 *  for the record instead. */
export function bind(column: (() => unknown) | undefined, name: string, rel = false): unknown {
	const col = column?.();
	if (!is(col, Column)) {
		// an operator whose left side isn't a column (sql``): drizzle writes the value as a sql`` substitution
		if (column) bare.push(Number(name.slice(PB.length)));
		return ph(name);
	}
	if (!rel) return new Param(ph(name), col);
	relEncoders.set(name, col);
	return ph(name);
}
let relEncoders = new Map<string, Column>();
let bare: number[] = [];
/** the placeholder of value `i` is `__pb<i>` */
const PB = '__pb';

type Captured = {
	query: { sql: string; params: unknown[] } & Record<string, unknown>;
	mode: string;
	mapper: unknown;
	shape: unknown;
};
let captured: Captured | undefined;
const proto = PostgresSession.prototype as unknown as { prepareQuery: (...a: unknown[]) => unknown };
const original = proto.prepareQuery;
proto.prepareQuery = function(this: unknown, ...a: unknown[]) {
	const [query, mode, , mapper, shape] = a as [Captured['query'], string, unknown, unknown, unknown];
	captured = { query, mode, mapper, shape };
	return original.apply(this, a);
};

export type Evaluated =
	/** `fields`: the spec object's fields as source; `runtime`: the probed values that turned out to be per call;
	 *  `late`: the rows are mapped by functions (a custom type's fromDriver, a relational or $count mapper), which
	 *  drizzle makes when the query is built: the run time takes them from the query built once per session;
	 *  `bare`: the values of an operator whose left side isn't a column; `encoders`: the values a custom type
	 *  encodes, by the source of that column (its toDriver may write SQL, which a call site checks) */
	| {
		ok: true;
		fields: string;
		mapper?: string;
		sql: string;
		runtime: number[];
		late: boolean;
		bare: number[];
		encoders: Record<number, string>;
	}
	| { ok: false; reason: string };

/** `build`: the chain up to its builder (without .prepare()); `bindings`: the module's imports and constants the
 *  chain uses, by local name, to name the columns that encode parameters; `db`: the mock the chain ran on, whose
 *  relations name the columns of a relational query */
export function evaluate(build: () => unknown, bindings: Record<string, unknown>, db: unknown = mock): Evaluated {
	captured = undefined;
	runtimeValues = [];
	relEncoders = new Map();
	bare = [];
	let builder: unknown;
	try {
		builder = build();
		const table = (builder as { config?: { table?: unknown } }).config?.table;
		if (is(table, Table)) {
			for (const c of Object.values(columnsOf(table))) {
				if (c.defaultFn || c.onUpdateFn) return { ok: false, reason: `column ${c.name} has a JS default` };
			}
		}
		// what awaiting the builder prepares: select, $count, a relational query, db.execute alike
		(builder as { _prepare(): unknown })._prepare();
	} catch (e) {
		return { ok: false, reason: `evaluating: ${(e as Error).message}` };
	}
	if (!captured) return { ok: false, reason: 'not a drizzle-orm/postgres query' };
	const { query, mode, mapper, shape } = captured as Captured;
	if (Object.keys(query).some((k) => k !== 'sql' && k !== 'params')) return { ok: false, reason: 'tagged query' };

	const columnRefs = new Map<Column, string>();
	// the column as the module names it, for a call site to pass
	const columnExprs = new Map<Column, string>();
	for (const [local, value] of Object.entries(bindings)) {
		if (!is(value, Table)) continue;
		for (const [key, col] of Object.entries(columnsOf(value))) {
			columnExprs.set(col, `${local}[${JSON.stringify(key)}]`);
			// a thunk: the spec is made on the first call, which may come before the module declared the table
			columnRefs.set(col, `enc: () => ${columnExprs.get(col)}`);
		}
	}
	// a custom type's encoder may write SQL for a value: the call site hands $assert the column to see
	const encoders: Record<number, string> = {};
	const custom = (name: string, col: Column): string | undefined => {
		if (!is(col, PgCustomColumn)) return undefined;
		const expr = columnExprs.get(col);
		if (expr) encoders[Number(name.slice(PB.length))] = expr;
		return expr ? undefined : 'a value a custom type encodes, on a column outside the imports';
	};
	// a column only the relations reach (a relational query needn't import its tables): named by the relations
	for (const [name, cfg] of Object.entries(relationsOf(db) ?? {})) {
		for (const [key, col] of Object.entries(columnsOf(cfg.table))) {
			if (!columnRefs.has(col)) columnRefs.set(col, `rel: ${JSON.stringify([name, key])}`);
		}
	}

	const params: string[] = [];
	for (const p of query.params) {
		if (is(p, Placeholder)) {
			// a relational filter's value: encoded by the column bind() noted, as drizzle encodes a value there
			const col = relEncoders.get(phName(p));
			const ref = col && columnRefs.get(col);
			if (col && !ref) return { ok: false, reason: 'a relational filter on a column outside the relations' };
			const unseen = col && custom(phName(p), col);
			if (unseen) return { ok: false, reason: unseen };
			params.push(`{ p: ${JSON.stringify(phName(p))}${ref ? `, ${ref}` : ''} }`);
		} else if (is(p, Param) && is(p.value, Placeholder)) {
			const name = JSON.stringify(phName(p.value));
			if (is(p.encoder, Column)) {
				// the column encodes the value at run time: name it by the import it came from
				const ref = columnRefs.get(p.encoder);
				if (!ref) return { ok: false, reason: 'a parameter encoded by a column outside the imports' };
				const unseen = custom(phName(p.value), p.encoder);
				if (unseen) return { ok: false, reason: unseen };
				params.push(`{ p: ${name}, ${ref} }`);
			} else if (isNoop(p.encoder)) {
				params.push(`{ p: ${name} }`);
			} else {
				return { ok: false, reason: 'a parameter with a custom encoder' };
			}
		} else {
			const lit = literal(p);
			if (lit === undefined) return { ok: false, reason: `a fixed parameter that isn't plain data: ${String(p)}` };
			params.push(`{ v: ${lit} }`);
		}
	}

	// a function in the shape (a custom type's fromDriver) or a mapper (a relational query's, $count's) can't be
	// written down: the run time takes them from drizzle, building the query once per session
	const shapeLit = shape === undefined ? 'undefined' : literal(shape);
	const late = mapper !== undefined || shapeLit === undefined;
	// the driver's row builder is the same text either way: the shape's functions are its xforms (X), not its code
	let mapperSource: string | undefined;
	if (shape !== undefined && (mode === 'objects' || mode === 'arrays')) {
		try {
			mapperSource = shapeMapperSource(shape as never, mode === 'objects' ? 'object' : 'array');
		} catch {
			// a shape the driver's codegen doesn't take: it maps those rows itself, as it would without the build
		}
	}

	return {
		ok: true,
		sql: query.sql,
		mapper: mapperSource,
		runtime: runtimeValues,
		late,
		bare,
		encoders,
		fields: `sql: ${JSON.stringify(query.sql)}, mode: ${JSON.stringify(mode)}, params: [${params.join(', ')}], `
			+ (late ? 'late: true' : `shape: ${shapeLit}`),
	};
}

// Placeholder keeps its name in a protected field
const phName = (p: unknown): string => (p as { name: string }).name;

const isNoop = (enc: unknown): boolean =>
	(enc as { mapToDriverValue?: { isNoop?: boolean } } | undefined)?.mapToDriverValue?.isNoop === true;

/** `x` as a JS literal if it is plain data (primitives, arrays, plain objects), else undefined */
function literal(x: unknown): string | undefined {
	const plain = (v: unknown): boolean => {
		if (v === null || v === undefined) return true;
		const t = typeof v;
		if (t === 'string' || t === 'boolean' || (t === 'number' && Number.isFinite(v))) return true;
		if (Array.isArray(v)) return v.every(plain);
		if (t !== 'object') return false;
		const proto = Object.getPrototypeOf(v);
		return (proto === Object.prototype || proto === null) && Object.values(v as object).every(plain);
	};
	return plain(x) ? (x === undefined ? 'undefined' : JSON.stringify(x)) : undefined;
}
