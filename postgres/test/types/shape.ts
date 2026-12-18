// Type checks for result shapes: which values a shape takes, and the row type a query with one returns, on every
// entry. `bun run typecheck` fails when an expectation breaks. Nothing here runs. What the shapes decode to at
// runtime: 'query/query-shape' and its neighbours in test/common/index.ts.
import type { Effect } from 'effect';
import type { AuroraClient } from '../../src/aurora.ts';
import {
	Collect,
	CollectNullable,
	type Connection,
	defineType,
	Json,
	JsonArray,
	Jsonb,
	JsonbArray,
	Nullable,
	type Pool,
	type QueryResult,
	Shape,
	type ShapeEntries,
	type ShapeSpec,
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
	// pool.query(), pool.execute() and the pool's set runs type rows as `unknown` whatever the shape and mode: typed
	// overloads, as on Connection, would leave a `Pool | Connection` union with no callable `query`
	const r = await pool.query('select 1 as id', [], { shape: SHAPE });
	is<typeof r, QueryResult<unknown>>(true);
	const re = await pool.execute('select 1 as id', [], { mode: 'array' });
	is<typeof re, QueryResult<unknown>>(true);
	const [rb] = await pool.batch([pool.query('select 1')]);
	is<typeof rb, QueryResult<unknown> | undefined>(true);
	const [rp] = await pool.pipeline([pool.query('select 1')]);
	is<typeof rp, PromiseSettledResult<QueryResult<unknown>> | undefined>(true);
	// a union of the two still takes a query
	const either = pool as Pool | Connection;
	await either.query('select 1 as id', [], { shape: SHAPE });
	// a checked-out connection is a Connection: typed per shape and mode
	const c = await pool.acquire();
	const r1 = await c.query('select 1 as id', [], { shape: SHAPE, timeout: 1 });
	is<Rows<typeof r1>, Obj>(true);
	// @ts-expect-error - 'bignt' is not a PG type alias
	pool.query('select 1 as id', [], { shape: { id: 'bignt' } });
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
	const [hb] = await http.batch([{ sql: 'select 1' }]);
	is<typeof hb, QueryResult<unknown> | undefined>(true);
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
