// Type checks for `params` and `mode`: every `query` / `execute` overload takes `undefined` params, whatever the mode,
// on every entry, so a caller holding `params | undefined` passes it as it is; and a `mode` known only as a union takes
// one call. `bun run typecheck` fails when an expectation breaks. Nothing here runs.
import type { Effect, Stream } from 'effect';
import type { SqlError } from 'effect/sql/SqlError';
import type { AuroraClient } from '../../src/aurora.ts';
import type { Connection, LazyQuery, Pool, QueryResult, TransactionConnection } from '../../src/core.ts';
import type { DrizzleAuroraClient } from '../../src/effect/DrizzleAuroraClient.ts';
import type { DrizzlePostgresClient } from '../../src/effect/DrizzlePostgresClient.ts';
import type { DrizzlePostgresHttpClient } from '../../src/effect/DrizzlePostgresHttpClient.ts';
import type { DrizzlePostgresNeonHttpClient } from '../../src/effect/DrizzlePostgresNeonHttpClient.ts';
import type { HttpClient } from '../../src/http.ts';
import type { NeonHttpClient } from '../../src/neon-http.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const is = <A, B>(_: Equal<A, B>) => {};

declare const params: unknown[] | undefined;
type Objects = QueryResult<Record<string, unknown>>;
type Arrays = QueryResult<unknown[]>;
type Unknowns = QueryResult<unknown>;

// the wire entries: pool, connection, transaction connection
declare const pool: Pool;
declare const conn: Connection;
declare const tx: TransactionConnection;
const wireRows = [
	await pool.execute('select 1', params, { mode: 'object' }),
	await conn.execute('select 1', params, { mode: 'array' }),
	await tx.execute('select 1', params, { mode: 'wire' }),
	await pool.execute('select 1', params, { mode: 'buffer' }),
	await conn.execute('select 1', params, { mode: 'raw' }),
	await pool.execute('select 1', params, { shape: { n: 'int4' } }),
] as const;
is<
	typeof wireRows,
	readonly [Objects, Arrays, Uint8Array[], QueryResult<(Buffer | null)[]>, QueryResult<Buffer>, Objects]
>(
	true,
);
const wireLazy = conn.query('select 1', params, { mode: 'object' });
is<typeof wireLazy, LazyQuery<Objects>>(true);

// the stateless entries
declare const http: HttpClient;
declare const neonHttp: NeonHttpClient;
declare const aurora: AuroraClient;
const statelessRows = [
	await http.execute('select 1', params, { mode: 'object' }),
	await neonHttp.execute('select 1', params, { mode: 'buffer' }),
	await aurora.execute('select 1', params, { mode: 'raw' }),
	await http.query('select 1', params, { shape: { n: 'int4' } }),
	await neonHttp.query('select 1', params, { mode: 'object' }),
	await aurora.query('select 1', params, { mode: 'object' }),
] as const;
is<
	typeof statelessRows,
	readonly [Objects, QueryResult<(Buffer | null)[]>, QueryResult<Buffer>, Objects, Objects, Objects]
>(
	true,
);

// the Effect clients
declare const effectPg: DrizzlePostgresClient;
declare const effectHttp: DrizzlePostgresHttpClient;
declare const effectNeonHttp: DrizzlePostgresNeonHttpClient;
declare const effectAurora: DrizzleAuroraClient;
const effects = [
	effectPg.query('select 1', params, { mode: 'object' }),
	effectPg.query('select 1', params, { mode: 'wire' }),
	effectHttp.query('select 1', params, { mode: 'buffer' }),
	effectNeonHttp.query('select 1', params, { shape: { n: 'int4' } }),
	effectAurora.query('select 1', params, { mode: 'object' }),
] as const;
type Success<I extends number> = Effect.Success<(typeof effects)[I]>;
is<Success<0>, Objects>(true);
is<Success<1>, Uint8Array[]>(true);
is<Success<2>, QueryResult<(Buffer | null)[]>>(true);
is<Success<3>, Objects>(true);
is<Success<4>, Objects>(true);

// A `mode` known only as `'array' | 'object'`, with a `shape`: one call on every client, as the ORM's sessions make it,
// its rows typed `unknown`
declare const mode: 'array' | 'object';
const decoded = { mode, shape: { n: 'int4' } } as const;
const unionRows = [
	await pool.execute('select 1', params, decoded),
	await conn.query('select 1', params, decoded),
	await http.execute('select 1', params, decoded),
	await neonHttp.execute('select 1', params, decoded),
	await aurora.execute('select 1', params, decoded),
] as const;
is<typeof unionRows, readonly [Unknowns, Unknowns, Unknowns, Unknowns, Unknowns]>(true);
const unionEffects = [
	effectPg.query('select 1', params, decoded),
	effectHttp.query('select 1', params, decoded),
	effectNeonHttp.query('select 1', params, decoded),
	effectAurora.query('select 1', params, decoded),
] as const;
type UnionSuccess<I extends number> = Effect.Success<(typeof unionEffects)[I]>;
is<UnionSuccess<0>, Unknowns>(true);
is<UnionSuccess<1>, Unknowns>(true);
is<UnionSuccess<2>, Unknowns>(true);
is<UnionSuccess<3>, Unknowns>(true);

// Options in place of the params, holding them as `params`: every overload takes them, so a query with no params sets
// options without an `undefined` or `[]` before them
const either = pool as Pool | Connection;
const optionsRows = [
	await pool.execute('select 1', { params, mode: 'object' }),
	await conn.execute('select 1', { mode: 'wire' }),
	await tx.query('select 1', { params: [1], mode: 'buffer' }),
	await either.execute('select 1', { mode: 'raw' }),
	await either.query('select 1', { params }),
	await http.execute('select 1', { params, mode: 'object' }),
	await neonHttp.query('select 1', { mode: 'buffer' }),
	await aurora.execute('select 1', { params: [1] }),
	await pool.execute('select 1', { params, ...decoded }),
	await aurora.query('select 1', decoded),
] as const;
is<
	typeof optionsRows,
	readonly [
		Objects,
		Uint8Array[],
		QueryResult<(Buffer | null)[]>,
		QueryResult<Buffer>,
		Arrays,
		Objects,
		QueryResult<(Buffer | null)[]>,
		Arrays,
		Unknowns,
		Unknowns,
	]
>(true);
const optionsLazy = conn.query('select 1', { mode: 'object' });
is<typeof optionsLazy, LazyQuery<Objects>>(true);
// a shape still types the rows by its column names
const shaped = [
	await either.execute('select 1', { params, shape: { n: 'int4' } }),
	await neonHttp.execute('select 1', { shape: { n: 'int4' } }),
] as const;
is<typeof shaped, readonly [Objects, Objects]>(true);
const optionsEffects = [
	effectPg.query('select 1', { params, mode: 'object' }),
	effectPg.query('select 1', { mode: 'wire' }),
	effectHttp.query('select 1', { mode: 'buffer' }),
	effectNeonHttp.query('select 1', { params: [1], shape: { n: 'int4' } }),
	effectAurora.query('select 1', decoded),
] as const;
type OptionsSuccess<I extends number> = Effect.Success<(typeof optionsEffects)[I]>;
is<OptionsSuccess<0>, Objects>(true);
is<OptionsSuccess<1>, Uint8Array[]>(true);
is<OptionsSuccess<2>, QueryResult<(Buffer | null)[]>>(true);
is<OptionsSuccess<3>, Objects>(true);
is<OptionsSuccess<4>, Unknowns>(true);

// `stream` takes them as well
const streams = [
	pool.stream('select 1', { params, mode: 'object' }),
	conn.stream('select 1', { shape: { n: 'int4' } }),
	tx.stream('select 1', [1], { mode: 'array' }),
	effectPg.stream('select 1', { params: [1], highWaterMark: 10 }),
] as const;
is<
	typeof streams,
	readonly [
		AsyncIterableIterator<unknown[]>,
		AsyncIterableIterator<unknown[]>,
		AsyncIterableIterator<unknown[]>,
		Stream.Stream<unknown[], SqlError>,
	]
>(true);

// options in the params position take no options after them, and their `params` are params
// @ts-expect-error
pool.execute('select 1', { mode: 'object' }, { mode: 'object' });
// @ts-expect-error
http.query('select 1', { mode: 'object' }, {});
// @ts-expect-error
effectPg.query('select 1', { params: { id: 1 } });
// @ts-expect-error
aurora.execute('select 1', { prams: [1] });
// @ts-expect-error
pool.stream('select 1', { mode: 'object' }, {});
// @ts-expect-error
effectPg.stream('select 1', { params: { id: 1 } });
