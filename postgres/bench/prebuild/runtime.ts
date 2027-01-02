// What a query rewritten at build time runs. The build step evaluated the query once and wrote down its SQL text,
// its parameter list and its row shape; here those become a prepared query, made once per session, with no query
// building at all. Anything the build could not prove (a db that isn't a drizzle-orm/postgres one, a value that is
// undefined or a drizzle object) goes back to the original code, which the rewrite keeps as `fallback`.
//
// A `late` query's rows are mapped by functions drizzle makes when it builds the query (a custom type's fromDriver,
// a relational or $count mapper). Those aren't reimplemented: the first call in a session builds the query once with
// `make`, takes its mapper and shape from drizzle's own _prepare(), and prepares the build's SQL with them.
import { type Column, entityKind, getTableColumns, Param, sql } from 'drizzle-orm';
import { PostgresSession } from 'drizzle-orm/postgres';

/** A parameter: a placeholder filled per call (`p`), encoded as drizzle would by a column, `enc` or the relations'
 *  `rel` ([table, key]); or a value fixed at build time (`v`, already encoded). */
export type ParamSpec = { p: string; enc?: () => Column; rel?: [string, string] } | { v: unknown };

export interface PrebuiltSpec {
	sql: string;
	params: ParamSpec[];
	mode: 'objects' | 'arrays' | 'raw';
	shape?: object;
	/** the mapper and shape come from the query drizzle builds: `make` builds it, from the root and the values */
	late?: true;
	/** the values (indexes into run()'s) that are a relational `{ column: value }`: an object there is a filter */
	scalar?: number[];
	/** the placeholder each runtime value fills, in the order run() receives them */
	names: string[];
	/** the server-side statement name run() prepares under (the driver drops it behind a pooler: `prepare: false`) */
	statement?: string;
}

type Prepared = { execute(values?: Record<string, unknown>): Promise<unknown> };
type Db = { session?: unknown; dialect?: { codecs?: unknown }; _?: { relations?: Record<string, { table: never }> } };
type Codecs = { codecsOf(c: Column): { normalizeParam?: (v: unknown, dims?: number) => unknown } | undefined };
/** what drizzle's _prepare() leaves on the prepared query, for a late spec */
type DrizzlePrepared = { mapper?: (rows: unknown[]) => unknown; shape?: object };
type Make = (db: never, values: unknown[]) => { _prepare(): DrizzlePrepared };

export const stats = { prebuilt: 0, fallback: 0 };

const isDrizzleObject = (v: object): boolean => entityKind in (v.constructor ?? {});

/** `fallback`: the original chain over the root and the per-call values; it only reads imports and module
 *  constants, so it is made once. `make`, for a late spec whose chain ends in .execute(): the chain up to the
 *  builder, not run (otherwise the fallback is that). */
export function prebuilt(spec: PrebuiltSpec, fallback: (db: never, values: unknown[]) => unknown, make?: Make) {
	const bySession = new WeakMap<object, Prepared>();
	let lastSession: unknown;
	let lastPrepared: Prepared | undefined;
	const scalar = spec.names.map((_, i) => spec.scalar?.includes(i) ?? false);

	const columnOf = (db: Db, s: { enc?: () => Column; rel?: [string, string] }): Column | undefined => {
		if (s.enc) return s.enc();
		if (!s.rel) return undefined;
		const table = db._?.relations?.[s.rel[0]]?.table;
		return table && getTableColumns(table)[s.rel[1]];
	};

	// the params as drizzle's own build would leave them: placeholders in Params that carry the column's encoder and
	// the dialect's normalizer (codecs belong to the dialect, so this runs per session, once)
	const query = (db: Db) => ({
		sql: spec.sql,
		params: spec.params.map((s) => {
			if ('v' in s) return s.v;
			const ph = sql.placeholder(s.p);
			const col = columnOf(db, s);
			if (!col) {
				if (s.rel) throw new Error(`prebuilt: no column ${s.rel.join('.')} in the db's relations`);
				return ph;
			}
			const normalize = (db.dialect?.codecs as Codecs | undefined)?.codecsOf(col)?.normalizeParam;
			const dims = (col as { dimensions?: number }).dimensions;
			return new Param(ph, col, normalize ? (v) => normalize(v, dims) : undefined);
		}),
	});

	const prepare = (db: Db, name: string | boolean, values: unknown[]): Prepared => {
		let mapper: DrizzlePrepared['mapper'];
		let shape = spec.shape;
		if (spec.late) {
			// drizzle's own mapper and shape, from the query built once with this call's values
			const built = (make ?? fallback as Make)(db as never, values)._prepare();
			mapper = built.mapper;
			shape = built.shape;
		}
		return (db.session as PostgresSession).prepareQuery(query(db), spec.mode, name, mapper as never, shape as never);
	};

	return {
		run(db: Db, values: unknown[]): unknown {
			for (let i = 0; i < values.length; i++) {
				const v = values[i];
				if (v === undefined || (typeof v === 'object' && v !== null && (scalar[i] || isDrizzleObject(v)))) {
					return (stats.fallback++, fallback(db as never, values));
				}
			}
			const session = db?.session;
			let pq = session === lastSession ? lastPrepared : undefined;
			if (pq === undefined) {
				if (!(session instanceof PostgresSession)) return (stats.fallback++, fallback(db as never, values));
				pq = bySession.get(session);
				if (pq === undefined) bySession.set(session, pq = prepare(db, spec.statement ?? false, values));
				lastSession = session;
				lastPrepared = pq;
			}
			const record: Record<string, unknown> = {};
			for (let i = 0; i < values.length; i++) record[spec.names[i]!] = values[i];
			stats.prebuilt++;
			return pq.execute(record);
		},
		/** `.prepare(name)` on a query the build evaluated: the same prepared query, without building it */
		prepare(db: Db, name: string | undefined): unknown {
			if (!(db?.session instanceof PostgresSession)) return fallback(db as never, []);
			return prepare(db, name ?? false, []);
		},
	};
}
