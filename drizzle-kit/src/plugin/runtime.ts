// What a query rewritten at build time runs: the bundler plugin (drizzle-kit/vite, /esbuild, /webpack) evaluated the
// query once and wrote down its SQL text, its parameter list and its row shape; here those become a prepared query,
// made once per session, with no query building at all. The call site keeps the query as it was written, and runs it
// instead whenever the build's SQL doesn't fit the call:
//
//   (prebuiltOk(db, $assert('set', name) && $assert('eq', id)) && prebuiltRun(db, spec, [name, id]))
//     || db.update(users).set({ name }).where(eq(users.id, id))
//
// $assert (drizzle-orm/prebuilt) says, per value, whether drizzle would bind it as the parameter the build left
// there; prebuiltOk() adds that the db is a drizzle-orm/postgres one. A call that fails either runs the chain as written, in
// the function it was written in: it builds, or rejects, the query exactly as it always did.
//
// A `late` query's rows are mapped by functions drizzle makes when it builds the query (a custom type's fromDriver,
// a relational or $count mapper). Those aren't reimplemented: the first call in a session builds the query once with
// `make`, takes its mapper and shape from drizzle's own _prepare(), and prepares the build's SQL with them.
//
// This module runs in the app, bundled with it: no Node API, nothing from the build, only drizzle-orm.
import { type Column, getColumns, Param, sql } from 'drizzle-orm';
import { PostgresSession, type PrecompiledRow, registerPrecompiledMappers } from 'drizzle-orm/postgres';

export { $assert } from 'drizzle-orm/prebuilt';

/** A parameter: a placeholder filled per call (`p`), encoded as drizzle would by a column, `enc` or the relations'
 *  `rel` ([table, key]); or a value fixed at build time (`v`, already encoded). */
export type ParamSpec = { p: string; enc?: () => Column; rel?: [string, string] } | { v: unknown };

type Prepared = { execute(values?: Record<string, unknown>): Promise<unknown> };
type Db = { session?: unknown; dialect?: { codecs?: unknown }; _?: { relations?: Record<string, { table: never }> } };
type Codecs = { codecsOf(c: Column): { normalizeParam?: (v: unknown, dims?: number) => unknown } | undefined };
/** what drizzle's _prepare() leaves on the prepared query, for a late spec */
type DrizzlePrepared = { mapper?: (rows: unknown[]) => unknown; shape?: object };

export interface PrebuiltSpec {
	sql: string;
	params: ParamSpec[];
	mode: 'objects' | 'arrays' | 'raw';
	shape?: object;
	/** the mapper and shape come from the query drizzle builds: `make` builds it, from the root and the values */
	late?: true;
	make?: (db: never, values: unknown[]) => { _prepare(): DrizzlePrepared };
	/** registers the module's precompiled row builders (the driver looks them up by their source when it prepares) */
	rows?: () => void;
	/** the placeholder each runtime value fills, in the order run() receives them */
	names: string[];
	/** the server-side statement name run() prepares under (the driver drops it behind a pooler: `prepare: false`) */
	statement?: string;
	/** where the query was written: `path:line:column`, the path from the build's directory */
	site?: string;
	/** the prepared query per session, kept on the spec, which the call site makes once */
	cache?: { sessions: WeakMap<object, Prepared>; last?: unknown; lastPrepared?: Prepared };
}

/** What an error that went through a prebuilt query carries, as `error.drizzlePrebuilt` and a line at the end of its
 *  stack: the query's SQL was made at build time, so no frame shows it being built. */
export interface PrebuiltNote {
	/** where the query was written: `path:line:column` */
	site: string;
	/** 'prebuilt': it ran as the build recorded it; 'prepare': preparing the prebuilt query failed */
	ran: 'prebuilt' | 'prepare';
	/** the prepared statement's name on the server */
	statement?: string;
}

const NOTED = Symbol.for('drizzle.prebuilt.noted');

// (the names here are uncommon on purpose: a bundler that hoists modules into one scope renames one of two functions
// of the same name, and the source map then names the app's frame after it)
function notePrebuiltError(e: unknown, spec: PrebuiltSpec, ran: PrebuiltNote['ran']): unknown {
	if (typeof e !== 'object' || e === null || NOTED in e) return e;
	try {
		const site = spec.site ?? 'a query';
		const info: PrebuiltNote = { site, ran, statement: spec.statement };
		Object.defineProperty(e, NOTED, { value: true });
		(e as { drizzlePrebuilt?: PrebuiltNote }).drizzlePrebuilt = info;
		const line = ran === 'prebuilt'
			? `the query at ${site} ran prebuilt by the drizzle bundler plugin: its SQL, params and row mapping were made at build time (statement ${spec.statement})`
			: `the query at ${site} was prebuilt by the drizzle bundler plugin, and preparing it failed`;
		const stack = (e as Error).stack;
		if (typeof stack === 'string') (e as Error).stack = `${stack}\n    [drizzle] ${line}`;
	} catch {} // a frozen error, a getter-only stack: it goes as it came
	return e;
}

/** How many calls took the prebuilt path and how many the code as written, since the app started */
export const stats = { prebuilt: 0, fallback: 0 };

/** The row builders the build compiled, keyed by the source text the driver would generate for them */
export function registerMappers(entries: Record<string, PrecompiledRow>): void {
	registerPrecompiledMappers(entries);
}

/** Whether the call takes the prebuilt query: its values passed $assert, and the db is a drizzle-orm/postgres one */
export function prebuiltOk(db: unknown, values: boolean): boolean {
	if (values && (db as Db | undefined)?.session instanceof PostgresSession) return true;
	stats.fallback++;
	return false;
}

const prebuiltColumnOf = (db: Db, s: { enc?: () => Column; rel?: [string, string] }): Column | undefined => {
	if (s.enc) return s.enc();
	if (!s.rel) return undefined;
	const table = db._?.relations?.[s.rel[0]]?.table;
	return table && (getColumns(table) as Record<string, Column>)[s.rel[1]];
};

// the params as drizzle's own build would leave them: placeholders in Params that carry the column's encoder and
// the dialect's normalizer (codecs belong to the dialect, so this runs per session, once)
const prebuiltQuery = (db: Db, spec: PrebuiltSpec) => ({
	sql: spec.sql,
	params: spec.params.map((s) => {
		if ('v' in s) return s.v;
		const ph = sql.placeholder(s.p);
		const col = prebuiltColumnOf(db, s);
		if (!col) {
			if (s.rel) throw new Error(`prebuilt: no column ${s.rel.join('.')} in the db's relations`);
			return ph;
		}
		const normalize = (db.dialect?.codecs as Codecs | undefined)?.codecsOf(col)?.normalizeParam;
		const dims = (col as { dimensions?: number }).dimensions;
		return new Param(ph, col, normalize ? (v) => normalize(v, dims) : undefined);
	}),
});

function prepareSpec(db: Db, spec: PrebuiltSpec, name: string | boolean, values: unknown[]): Prepared {
	spec.rows?.();
	let mapper: DrizzlePrepared['mapper'];
	let shape = spec.shape;
	if (spec.late) {
		// drizzle's own mapper and shape, from the query built once with this call's values
		const built = spec.make!(db as never, values)._prepare();
		mapper = built.mapper;
		shape = built.shape;
	}
	return (db.session as PostgresSession<any>).prepareQuery(
		prebuiltQuery(db, spec),
		spec.mode,
		name,
		mapper as never,
		shape as never,
	) as unknown as Prepared;
}

/** Runs the prebuilt query with this call's values, prepared once per session. prebuiltOk() said it may. */
export function prebuiltRun(db: unknown, spec: PrebuiltSpec, values: unknown[]): Promise<unknown> {
	const session = (db as Db).session as object;
	const cache = spec.cache ??= { sessions: new WeakMap() };
	let pq = session === cache.last ? cache.lastPrepared : undefined;
	if (pq === undefined) {
		pq = cache.sessions.get(session);
		if (pq === undefined) {
			try {
				pq = prepareSpec(db as Db, spec, spec.statement ?? false, values);
			} catch (e) {
				throw notePrebuiltError(e, spec, 'prepare');
			}
			cache.sessions.set(session, pq);
		}
		cache.last = session;
		cache.lastPrepared = pq;
	}
	const record: Record<string, unknown> = {};
	for (let i = 0; i < values.length; i++) record[spec.names[i]!] = values[i];
	stats.prebuilt++;
	return pq.execute(record).then(undefined, (e: unknown) => {
		throw notePrebuiltError(e, spec, 'prebuilt');
	});
}

/** prebuiltRun() for an element of the list given to Promise.all(…) (allSettled, any, race): the call site reads the
 *  values where the element is, and the query is sent when the list's call takes the element, as it takes a query
 *  builder: by its then(), after the whole list is made. An error preparing it rejects, as a builder's does. */
export function prebuiltLater(db: unknown, spec: PrebuiltSpec, values: unknown[]): PromiseLike<unknown> {
	return {
		then(onFulfilled, onRejected) {
			let run: Promise<unknown>;
			try {
				run = prebuiltRun(db, spec, values);
			} catch (e) {
				run = Promise.reject(e);
			}
			return run.then(onFulfilled, onRejected);
		},
	};
}

/** `.prepare(name)` on a query the build evaluated: the same prepared query, without building it. prebuiltOk() said it may. */
export function prebuiltPrepare(db: unknown, spec: PrebuiltSpec, name: string | undefined): Prepared {
	let pq: Prepared;
	try {
		pq = prepareSpec(db as Db, spec, name ?? false, []);
	} catch (e) {
		throw notePrebuiltError(e, spec, 'prepare');
	}
	// the app runs it as it would its own prepared query: its errors noted the same way
	const execute = pq.execute.bind(pq);
	pq.execute = (values?: Record<string, unknown>) =>
		execute(values).then(undefined, (e: unknown) => {
			throw notePrebuiltError(e, spec, 'prebuilt');
		});
	return pq;
}
