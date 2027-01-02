// Type checks for result shapes: which values a shape takes, and the row type a query with one returns, on every
// entry. `bun run typecheck` fails when an expectation breaks. Nothing here runs. What the shapes decode to at
// runtime: 'query/query-shape' and its neighbours in test/common/index.ts.
import type { Effect } from 'effect';
import type { AuroraClient } from '../../src/aurora.ts';
import {
	type BatchMetrics,
	Collect,
	CollectNullable,
	type Connection,
	defineType,
	Json,
	JsonArray,
	Jsonb,
	JsonbArray,
	type LazyQuery,
	Nullable,
	type Pool,
	type QueryResult,
	type ResultMode,
	Shape,
	type ShapeEntries,
	type ShapeSpec,
	type TransactionConnection,
	Transform,
} from '../../src/core.ts';
import type { DrizzleAuroraClient } from '../../src/effect/DrizzleAuroraClient.ts';
import type { DrizzlePostgresClient } from '../../src/effect/DrizzlePostgresClient.ts';
import type { DrizzlePostgresHttpClient } from '../../src/effect/DrizzlePostgresHttpClient.ts';
import { box2d, geometry } from '../../src/geometry.ts';
import type { HttpClient, HttpQueryOptions } from '../../src/http.ts';
import type { NeonHttpClient } from '../../src/neon-http.ts';

/** Fails to compile unless `A` and `B` are the same type */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const is = <A, B>(_: Equal<A, B>) => {};
type Rows<P> = Awaited<P> extends QueryResult<infer R> ? R : never;
type EffectRows<E> = E extends Effect.Effect<QueryResult<infer R>, unknown, unknown> ? R : never;

type Obj = Record<string, unknown>;
type Arr = unknown[];

const complex = defineType('complex', { targets: { obj: (s) => s } });

// ---- the values a shape takes ----

export const everyTarget: ShapeSpec = {
	unknown: 'unknown',
	int4: 'int4',
	text: 'text',
	textString: 'text:string',
	latin1: 'varchar:latin1',
	// temporal: Date (default), epoch ms, the exact text
	date: 'date:date',
	ms: 'timestamptz:ms',
	tsText: 'timestamp:string',
	// int8: BigInt (default), lossy number, text
	int8Number: 'int8:number',
	bigintBigint: 'bigint:bigint',
	int8String: 'int8:string',
	// numeric: exact text (default), lossy number, integer-only BigInt
	numericNumber: 'numeric:number',
	decimalBigint: 'decimal:bigint',
	numericArrayBigint: 'numeric[]:bigint',
	float4Precise: 'float4:precise',
	realPretty: 'real:pretty',
	// arrays: the element target follows the []
	textArray: 'text[]',
	int8ArrayNumber: 'int8[]:number',
	tsArrayString: 'timestamptz[]:string',
	tsArrayMs: 'timestamptz[]:ms',
	numericArrayNumber: 'numeric[]:number',
	nameArrayLatin1: 'name[]:latin1',
	// built-in geometric and pgvector types
	point: 'point',
	pointXy: 'point:xy',
	pointArrayTuple: 'point[]:tuple',
	line: 'line:abc',
	vector: 'vector:f32',
	halfvecArray: 'halfvec[]:array',
	sparsevec: 'sparsevec:sparse',
	// markers
	json: Json({ id: 'int4', at: 'timestamptz:ms', tags: 'text[]', inner: Jsonb({ n: 'int8:number' }) }),
	jsonArray: JsonArray({ id: 'int4' }),
	jsonArrayOfScalars: JsonArray('int8:string'),
	jsonbArray: JsonbArray(Json({ a: 'text' })),
	jsonTransformField: Json({ n: Transform('int4', (v: number) => v * 2) }),
	group: Collect({ id: 'int4', name: Nullable('text'), deep: CollectNullable({ at: 'date' }) }),
	transform: Transform('bigint:number', (v: number) => String(v)),
	nullableTransform: Nullable(Transform('text', (s: string) => s.length)),
	nullableJson: Nullable(Json({ a: 'int4' })),
	nullableCustom: Nullable(complex('obj')),
	custom: complex(),
	customTarget: complex('obj'),
	customArray: complex.array('obj'),
	geometry: geometry('geojson'),
	geometryArray: geometry.array('geojson'),
	box: box2d('xy'),
};

export const entriesForm: ShapeEntries = [['2024', 'int4'], ['b', Json([['1', 'text']])]];

// @ts-expect-error - 'bignt' is not a PG type alias
export const badAlias: ShapeSpec = { a: 'bignt' };
// @ts-expect-error - ':temporal' is no type's target
export const badTarget: ShapeSpec = { a: 'date:temporal' };
// @ts-expect-error - timestamptz has no :number target (epoch ms is :ms)
export const temporalNumber: ShapeSpec = { a: 'timestamptz:number' };
// @ts-expect-error - :latin1 is for text types only
export const temporalLatin1: ShapeSpec = { a: 'timestamptz:latin1' };
// @ts-expect-error - :precise is float4's, not float8's
export const float8Precise: ShapeSpec = { a: 'float8:precise' };
// @ts-expect-error - int4 has no :number target: it is a number already
export const int4Number: ShapeSpec = { a: 'int4:number' };
// @ts-expect-error - money's text is locale-formatted, so it has no :number target
export const moneyNumber: ShapeSpec = { a: 'money:number' };
// @ts-expect-error - money has no :bigint target either
export const moneyBigint: ShapeSpec = { a: 'money:bigint' };
// @ts-expect-error - :bigint is numeric's integer-only target, not int4's
export const int4Bigint: ShapeSpec = { a: 'int4:bigint' };
// @ts-expect-error - the element target goes after the [], not before it
export const targetBeforeArray: ShapeSpec = { a: 'int8:number[]' };
// @ts-expect-error - an array of a temporal type takes the temporal targets only
export const temporalArrayNumber: ShapeSpec = { a: 'timestamptz[]:number' };
// @ts-expect-error - point has no :abc target (line's)
export const pointAbc: ShapeSpec = { a: 'point:abc' };
// @ts-expect-error - a shape value is a type name or a marker, not a number
export const numberValue: ShapeSpec = { a: 20 };
// @ts-expect-error - a defineType() type is called to make its marker: complex() or complex('obj')
export const bareCustom: ShapeSpec = { a: complex };
// @ts-expect-error - the entries form checks its values too
export const badEntries: ShapeEntries = [['a', 'bignt']];

// markers check what they wrap
// @ts-expect-error - a Json() field is a type name, Json(), JsonArray() or Transform()
Json({ a: 'bignt' });
// @ts-expect-error - Collect() works on result columns, so it can't sit inside a Json() cell
Json({ a: Collect({ b: 'int4' }) });
// @ts-expect-error - so can't Nullable()
Json({ a: Nullable('int4') });
// @ts-expect-error - nor can a defineType() marker (decode the field as text and Transform() it)
Json({ a: complex('obj') });
// @ts-expect-error - the same holds for Jsonb() and JsonArray() of objects
Jsonb({ a: Collect({ b: 'int4' }) });
// @ts-expect-error - and for the entries form
Json([['a', Nullable('int4')]]);
// @ts-expect-error - a JsonArray element is checked too
JsonArray('int8:numbr');
// @ts-expect-error - Collect() checks its fields
Collect({ a: 'bignt' });
// @ts-expect-error - Nullable() of a group: CollectNullable() is the nullable group
Nullable(Collect({ a: 'int4' }));
// @ts-expect-error - Transform() takes a type name, not a marker
Transform(Json({ a: 'int4' }), (v) => v);
// @ts-expect-error - Shape() checks its values like query() does
Shape({ a: 'bignt' });
// @ts-expect-error - a custom type's target is one of the targets it defines
complex('nope');

// ---- the row type a query with a shape returns ----

declare const conn: Connection;
declare const single: Connection<{ pooled: false }>;
declare const pool: Pool;
const SHAPE = { id: 'int4', at: 'timestamptz:ms' } as const;
const mapper = Shape(SHAPE);
const arrayMapper = Shape(SHAPE, 'array');

export async function connectionRows() {
	// a shape without a mode decodes to objects, like the runtime default
	is<Rows<ReturnType<typeof conn.query<'id'>>>, Obj>(true);
	is<Rows<typeof r1>, Obj>(true);
	const r1 = await conn.query('select 1 as id', [], { shape: { id: 'int4' } });
	const r2 = await conn.query('select 1 as id', [], { shape: SHAPE, mode: 'object' });
	is<Rows<typeof r2>, Obj>(true);
	const r3 = await conn.query('select 1 as id', [], { shape: mapper });
	is<Rows<typeof r3>, Obj>(true);
	const r4 = await conn.query('select 1 as id', [], { shape: [['id', 'int4']] });
	is<Rows<typeof r4>, Obj>(true);
	// an explicit array mode keeps arrays, with a shape or a mapper
	const r5 = await conn.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	is<Rows<typeof r5>, Arr>(true);
	const r6 = await conn.query('select 1 as id', [], { shape: arrayMapper, mode: 'array' });
	is<Rows<typeof r6>, Arr>(true);
	// no shape: arrays, unless the mode says objects
	const r7 = await conn.query('select 1 as id');
	is<Rows<typeof r7>, Arr>(true);
	const r8 = await conn.query('select 1 as id', [], { mode: 'object' });
	is<Rows<typeof r8>, Obj>(true);
	// a single connection takes shapes too, but no cancel options with them
	const r9 = await single.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof r9>, Obj>(true);
	// @ts-expect-error - canceling needs a pooled connection
	await single.query('select 1 as id', [], { shape: SHAPE, timeout: 1 });
	// an inline shape's values are checked
	// @ts-expect-error - 'bignt' is not a PG type alias
	await conn.query('select 1 as id', [], { shape: { id: 'bignt' } });
	// @ts-expect-error - 'buffer' rows are raw cells: a shape can't decode them
	await conn.query('select 1 as id', [], { shape: SHAPE, mode: 'buffer' });
	// a transaction's connection is typed the same
	await conn.transaction(async (tx) => {
		const r = await tx.query('select 1 as id', [], { shape: SHAPE });
		is<Rows<typeof r>, Obj>(true);
	});
}

export async function poolRows() {
	// pool.query() and pool.execute() type rows per shape and mode, with a pooled connection's overloads
	const r = await pool.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof r>, Obj>(true);
	const re = await pool.execute('select 1 as id', [], { mode: 'array' });
	is<Rows<typeof re>, Arr>(true);
	const rw = await pool.execute('select 1', [], { mode: 'wire' });
	is<typeof rw, Uint8Array[]>(true);
	// a pool's queries can cancel
	await pool.query('select 1', [], { timeout: 1, cancel: false });
	// @ts-expect-error - 'bignt' is not a PG type alias
	pool.query('select 1 as id', [], { shape: { id: 'bignt' } });
	// a mode known only as a union gives `unknown` rows
	const mode = 'object' as 'array' | 'object';
	const ru = await pool.query('select 1 as id', [], { mode, shape: SHAPE });
	is<typeof ru, QueryResult<unknown>>(true);
	const anyMode = 'array' as ResultMode;
	const ra = await pool.execute('select 1', [], { mode: anyMode });
	is<typeof ra, QueryResult<unknown> | Uint8Array[]>(true);
	// a union of the two is typed the same, pooled connection or not
	const either = pool as Pool | Connection;
	const ru1 = await either.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof ru1>, Obj>(true);
	const ru2 = await (pool as Pool | Connection<{ pooled: false }>).execute('select 1', [], { mode: 'object' });
	is<Rows<typeof ru2>, Obj>(true);
	const ru3 = await either.query('select 1', [], { mode });
	is<typeof ru3, QueryResult<unknown>>(true);
	// the pool's and a pooled connection's overloads are the same
	is<Pool['query'], Connection<{ pooled: true }>['query']>(true);
	is<Pool['execute'], Connection<{ pooled: true }>['execute']>(true);
	// a checked-out connection and a pool transaction's connection are pooled: they take cancel options
	const c = await pool.acquire();
	const r1 = await c.query('select 1 as id', [], { shape: SHAPE, timeout: 1 });
	is<Rows<typeof r1>, Obj>(true);
	// a pool transaction's connection is typed as `Connection`'s, so `Pool | Connection` can call `transaction`: its
	// generic overloads must match
	await pool.transaction(async (tx) => {
		await tx.query('select 1', [], { timeout: 1 });
	});
	await either.transaction(async (tx) => tx.query('select 1'));
	const ru4 = await (pool as Pool | Connection<{ pooled: false }>).query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof ru4>, Obj>(true);
	// batch, pipeline and parallel type each result as its query's
	const [rb1, rb2] = await pool.batch([
		pool.query('select 1 as id', [], { shape: SHAPE }),
		pool.query('select 1', [], { mode: 'array' }),
	]);
	is<Rows<typeof rb1>, Obj>(true);
	is<Rows<typeof rb2>, Arr>(true);
	const withMetrics = await c.batch([c.query('select 1')], { metrics: true });
	is<typeof withMetrics.metrics, BatchMetrics>(true);
	const [rp] = await pool.pipeline([pool.query('select 1', [], { mode: 'object' })]);
	is<typeof rp, PromiseSettledResult<QueryResult<Record<string, unknown>>>>(true);
	const [rq] = await pool.parallel([c.query('select 1')]);
	is<typeof rq, PromiseSettledResult<QueryResult<unknown[]>>>(true);
	// a set built as an array gives an array
	const set = [pool.query('select 1')];
	const rs = await either.batch(set);
	is<typeof rs, QueryResult<unknown[]>[] & { metrics?: BatchMetrics }>(true);
	const [re1] = await either.pipeline([either.query('select 1', [], { mode: 'object' })]);
	is<typeof re1, PromiseSettledResult<QueryResult<Record<string, unknown>>>>(true);
	// @ts-expect-error - a 'wire' query's frames aren't a query result
	await pool.batch([pool.query('select 1', [], { mode: 'wire' })]);
}

export async function transactionSettings() {
	// a pool, a connection and their union take transaction settings; a transaction's connection takes none: its nested
	// transactions and batches run in a savepoint
	await pool.transaction({ isolation: 'serializable' }, async () => {});
	await single.transaction({ readOnly: true }, async () => {});
	const either = pool as Pool | Connection;
	await either.transaction({ isolation: 'serializable' }, async (tx) => {
		// @ts-expect-error - a nested transaction takes no settings
		await tx.transaction({ readOnly: true }, async () => {});
		// @ts-expect-error - nor its string form
		await tx.begin('read only', async () => {});
		// @ts-expect-error - a batch in a transaction takes no settings or metrics
		await tx.batch([tx.query('select 1')], { metrics: true });
		await tx.batch([tx.query('select 1')]);
		await tx.transaction(async (inner) => {
			// @ts-expect-error - at any depth
			await inner.transaction({ readOnly: true }, async () => {});
		});
		// still a Connection, which takes the place of one
		const asConnection: Connection = tx;
		void asConnection;
	});
}

export async function callCancel() {
	const { signal } = new AbortController();
	// `timeout`, `signal` and `cancel` as a query takes them, in a transaction too
	await pool.batch([pool.query('select 1')], { signal, timeout: 100, isolation: 'serializable' });
	await pool.pipeline([pool.query('select 1')], { signal, cancel: false });
	await pool.parallel([pool.query('select 1')], { timeout: 100 });
	await conn.batch([conn.query('select 1')], { signal });
	await conn.pipeline([conn.query('select 1')], { timeout: 100 });
	// a connection from connect() can't send a CancelRequest: only with `cancel: false`
	await single.batch([single.query('select 1')], { signal, cancel: false });
	await single.pipeline([single.query('select 1')], { timeout: 100, cancel: false });
	// @ts-expect-error - it needs `cancel: false`
	await single.batch([single.query('select 1')], { signal });
	// @ts-expect-error - in a pipeline too
	await single.pipeline([single.query('select 1')], { timeout: 100 });
	await pool.transaction(async (tx) => {
		await tx.batch([tx.query('select 1')], { signal, timeout: 100 });
		// @ts-expect-error - still no settings in a transaction
		await tx.batch([tx.query('select 1')], { signal, readOnly: true });
	});
}

export async function transactionConnection() {
	await pool.transaction(async (tx) => {
		// named by the alias; a pool's transaction gives the default config
		const named: TransactionConnection = tx;
		// a helper that must run in a transaction takes it, and not a connection outside one
		const inTx = (c: TransactionConnection) => c.query('select 1');
		await inTx(named);
		// @ts-expect-error - not in a transaction
		await inTx(single);
		// a helper typed `Connection` takes both
		const any = (c: Connection) => c.query('select 1');
		await any(named);
		await any(single);

		// @ts-expect-error - pipeline runs each query in its own autocommit
		await tx.pipeline([tx.query('select 1')]);
		// @ts-expect-error - a snapshot pins a transaction of its own
		await tx.query('select 1', [], { snapshot: 'x' });
		// @ts-expect-error - in every result mode
		await tx.execute('select 1', [], { shape: { a: 'int4' }, snapshot: 'x' });
		// @ts-expect-error - stream too
		tx.stream('select 1', [], { snapshot: 'x' });
		// @ts-expect-error - and cursor
		tx.cursor({ sql: 'select 1', snapshot: 'x' });
		// @ts-expect-error - chunks can't commit on their own in a transaction
		await tx.bulkInsert('t', { a: 'int4' }, [[1]], { atomic: false });
		// @ts-expect-error - nor here
		await tx.copyMany('t', { a: 'int4' }, [[1]], { atomic: false });
		await tx.bulkUpdate('t', { a: 'int4' }, [[1]], { by: 'a', atomic: true });
		tx.cursor({ sql: 'select 1', fullScan: true });
	});
	// outside a transaction all of it type-checks
	await pool.pipeline([pool.query('select 1')]);
	await single.query('select 1', [], { snapshot: 'x' });
	single.cursor({ sql: 'select 1', snapshot: 'x' });
	await single.bulkInsert('t', { a: 'int4' }, [[1]], { atomic: false });
	const either = pool as Pool | Connection;
	await either.query('select 1', [], { snapshot: 'x' });
}

export function singleCancel() {
	// a single connection can't send a CancelRequest: `timeout` and `signal` need `cancel: false`
	void single.execute('select 1', [], { timeout: 1, cancel: false });
	void single.query('select 1 as id', [], { shape: SHAPE, signal: AbortSignal.timeout(1), cancel: false });
	// @ts-expect-error - canceling needs a pooled connection or `cancel: false`
	void single.execute('select 1', [], { timeout: 1 });
}

declare const http: HttpClient;
declare const neonHttp: NeonHttpClient;
declare const aurora: AuroraClient;

export async function statelessRows() {
	const h1 = await http.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof h1>, Obj>(true);
	const h2 = await http.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	is<Rows<typeof h2>, Arr>(true);
	const h3 = await http.query('select 1 as id');
	is<Rows<typeof h3>, Arr>(true);
	// options whose mode isn't known statically give `unknown` rows, as on the pool
	const h4 = await http.query('select 1 as id', [], {} as HttpQueryOptions);
	is<typeof h4, QueryResult<unknown>>(true);
	// a statement in object form is typed by its `mode` and `shape`, as `query()` types them
	const [hb] = await http.batch([{ sql: 'select 1' }]);
	is<typeof hb, QueryResult<unknown[]>>(true);
	// @ts-expect-error - 'bignt' is not a PG type alias
	await http.query('select 1 as id', [], { shape: { id: 'bignt' } });

	const n1 = await neonHttp.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof n1>, Obj>(true);
	const n2 = await neonHttp.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	is<Rows<typeof n2>, Arr>(true);
	const n3 = await neonHttp.query('select 1 as id', [], { shape: mapper });
	is<Rows<typeof n3>, Obj>(true);
	// @ts-expect-error - 'bignt' is not a PG type alias
	await neonHttp.query('select 1 as id', [], { shape: { id: 'bignt' } });

	const a1 = await aurora.query('select 1 as id', [], { shape: SHAPE });
	is<Rows<typeof a1>, Obj>(true);
	const a2 = await aurora.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	is<Rows<typeof a2>, Arr>(true);
	const a3 = await aurora.query('select 1 as id', [], { shape: mapper });
	is<Rows<typeof a3>, Obj>(true);
	// @ts-expect-error - 'bignt' is not a PG type alias
	await aurora.query('select 1 as id', [], { shape: { id: 'bignt' } });
}

export async function statelessLazy() {
	// query() is a lazy query, execute() a promise, typed alike
	const lazy = http.query('select 1 as id', [], { mode: 'object' });
	is<typeof lazy, LazyQuery<QueryResult<Record<string, unknown>>, HttpQueryOptions>>(true);
	const e1 = await http.execute('select 1 as id', [], { mode: 'object' });
	is<Rows<typeof e1>, Obj>(true);
	const e2 = await neonHttp.execute('select 1 as id', [], { mode: 'buffer' });
	is<typeof e2, QueryResult<(Buffer | null)[]>>(true);
	const e3 = await aurora.execute('select 1 as id');
	is<Rows<typeof e3>, Arr>(true);
	// a mode known only as a union: `unknown` rows
	const e4 = await aurora.execute('select 1', [], { mode: 'object' as 'array' | 'object' });
	is<typeof e4, QueryResult<unknown>>(true);
	// @ts-expect-error - an HTTP entry has no 'wire' mode
	await http.execute('select 1', [], { mode: 'wire' });
	// readonly params
	await http.execute('select $1', [1] as const);

	// batch, pipeline and parallel type each result as its element's: a lazy query's, or an object's by mode and shape
	const [b1, b2, b3] = await http.batch([
		http.query('select 1', [], { mode: 'object' }),
		{ sql: 'select 2', mode: 'array' },
		{ sql: 'select 3', shape: { n: 'int4' } },
	]);
	is<Rows<typeof b1>, Obj>(true);
	is<Rows<typeof b2>, Arr>(true);
	is<Rows<typeof b3>, Obj>(true);
	const [p1] = await http.pipeline([http.query('select 1')]);
	is<typeof p1, PromiseSettledResult<QueryResult<unknown[]>>>(true);
	// neon-http: batch, and transaction, its alias under @neondatabase/serverless's name
	const [n1] = await neonHttp.batch([neonHttp.query('select 1', [], { mode: 'object' })]);
	is<Rows<typeof n1>, Obj>(true);
	const [n2] = await neonHttp.transaction([{ sql: 'select 1', mode: 'object' }]);
	is<Rows<typeof n2>, Obj>(true);
	const [n3] = await neonHttp.parallel([{ sql: 'select 1' }]);
	is<typeof n3, PromiseSettledResult<QueryResult<unknown[]>>>(true);

	// the wire entries take statements in object form too
	const [w1, w2] = await pool.batch([{ sql: 'select 1', mode: 'object' }, pool.query('select 2')]);
	is<Rows<typeof w1>, Obj>(true);
	is<Rows<typeof w2>, Arr>(true);
	// @ts-expect-error - no 'wire' statement in a batch
	await pool.batch([{ sql: 'select 1', mode: 'wire' }]);
}

declare const effectPg: DrizzlePostgresClient;
declare const effectHttp: DrizzlePostgresHttpClient;
declare const effectAurora: DrizzleAuroraClient;

export function effectRows() {
	is<EffectRows<ReturnType<typeof q1>>, Obj>(true);
	const q1 = () => effectPg.query('select 1 as id', [], { shape: SHAPE });
	is<EffectRows<ReturnType<typeof q2>>, Arr>(true);
	const q2 = () => effectPg.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	is<EffectRows<ReturnType<typeof q3>>, Obj>(true);
	const q3 = () => effectPg.query('select 1 as id', [], { shape: mapper });
	is<EffectRows<ReturnType<typeof q4>>, Arr>(true);
	const q4 = () => effectPg.query('select 1 as id');
	// @ts-expect-error - 'bignt' is not a PG type alias
	effectPg.query('select 1 as id', [], { shape: { id: 'bignt' } });

	is<EffectRows<ReturnType<typeof h1>>, Obj>(true);
	const h1 = () => effectHttp.query('select 1 as id', [], { shape: SHAPE });
	is<EffectRows<ReturnType<typeof h2>>, Arr>(true);
	const h2 = () => effectHttp.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	// @ts-expect-error - 'bignt' is not a PG type alias
	effectHttp.query('select 1 as id', [], { shape: { id: 'bignt' } });

	is<EffectRows<ReturnType<typeof a1>>, Obj>(true);
	const a1 = () => effectAurora.query('select 1 as id', [], { shape: SHAPE });
	is<EffectRows<ReturnType<typeof a2>>, Arr>(true);
	const a2 = () => effectAurora.query('select 1 as id', [], { shape: SHAPE, mode: 'array' });
	// @ts-expect-error - 'bignt' is not a PG type alias
	effectAurora.query('select 1 as id', [], { shape: { id: 'bignt' } });
}
