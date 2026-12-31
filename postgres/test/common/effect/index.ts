// The shared Effect driver tests: each former module's tests run under a describe of its name (a skip list entry can
// name one). Driver files call runEffectTests (test/integration/effect*.test.ts, test/cf, test/deno).
import {
	Cause,
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Redacted,
	Ref,
	Result,
	Schema,
	Stream,
	String as Str,
	Tracer,
} from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Migrator from 'effect/sql/Migrator';
import { BeginTransaction, SqlClient } from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import * as SqlSchema from 'effect/sql/SqlSchema';
import * as Statement from 'effect/sql/Statement';
import { PgError } from '../../../src/core.ts';
import { DrizzlePostgresClient } from '../../../src/effect/core.ts';
import { makeCompiler } from '../../../src/effect/shared.ts';
import type { Pool } from '../../../src/pool.ts';
import type { BatchMetrics, QueryResult } from '../../../src/types.ts';
import { SETTINGS, SETTINGS_SQL } from '../decode-settings.ts';
import {
	type ClientConfig,
	type EffectDriver,
	type EffectSuite,
	effectSuiteFor,
	type EffectSuiteOptions,
	expectTypeOf,
} from './context.ts';

function tests(suite: EffectSuite): void {
	suite.describe('batch', () => {
		// DrizzlePostgresClient.batch and DrizzlePostgresClient.pipeline with ordinary sql statements inside.
		const { afterAll, beforeEach, describe, expect, runTest, test, testPool } = suite;

		const T = `effect_batch_${process.pid}`;
		const ids = async (): Promise<number[]> => {
			const pool = testPool();
			try {
				return (await pool.query(`select id from ${T} order by id`)).rows.map((r) => (r as unknown as number[])[0]!);
			} finally {
				await pool.end();
			}
		};
		beforeEach(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.query(`create table ${T} (id int primary key)`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.end();
		});

		const insertStatement = (client: DrizzlePostgresClient.DrizzlePostgresClient, id: number) =>
			client`insert into ${client(T)} values (${id})`;
		const insert = (id: number) =>
			Effect.gen(function*() {
				const sql = yield* SqlClient;
				yield* sql`insert into ${sql(T)} values (${id})`;
			});

		describe('batch', () => {
			test('a failing statement leaves no rows from the others', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([
						insertStatement(client, 1),
						insertStatement(client, 2),
						insertStatement(client, 1),
						insertStatement(client, 3),
					]);
				})));
				expect(Exit.isFailure(exit)).toBe(true);
				expect(await ids()).toEqual([]);
			});

			// A batch has a connection of its own, so an interrupt cancels it on the server, as @effect/sql-pg cancels
			// its batch: nothing commits, and the connection goes back to the pool.
			test('an interrupted batch is canceled on the server, and nothing commits', async () => {
				const applicationName = `effect_batch_interrupt_${process.pid}`;
				const { exit, interruptMs, canceled, next } = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const fiber = yield* Effect.forkChild(
							client.batch([insertStatement(client, 1), client`select pg_sleep(10)`]),
						);
						yield* Effect.sleep('200 millis');
						const t0 = Date.now();
						const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
						const interruptMs = Date.now() - t0;
						const pool = testPool();
						const canceled = yield* Effect.promise(() =>
							untilCanceled(pool, applicationName).finally(() => pool.end())
						);
						return { exit, interruptMs, canceled, next: (yield* client.query('select 1')).rows };
					}).pipe(Effect.timeout('5 seconds')),
					{ maxConnections: 1, applicationName },
				);
				expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true);
				expect(interruptMs).toBeLessThan(500);
				expect(canceled).toBe(true);
				expect(next).toEqual([[1]]);
				expect(await ids()).toEqual([]);
			}, 10000);

			test('all statements commit together', async () => {
				await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([insertStatement(client, 1), insertStatement(client, 2)]);
				}));
				expect(await ids()).toEqual([1, 2]);
			});

			// SqlClient.batch's shape (effect >= 4.2): a tuple of Statements gives a tuple of their rows
			test("a tuple of Statements gives each statement's rows", async () => {
				const [a, b] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([
						client<{ a: number }>`select 1::int as a`,
						client<{ b: string }>`select 'x' as b union all select 'y'`,
					]);
				}));
				expectTypeOf(a).toEqualTypeOf<ReadonlyArray<{ a: number }>>();
				expectTypeOf(b).toEqualTypeOf<ReadonlyArray<{ b: string }>>();
				expect(a).toEqual([{ a: 1 }]);
				expect(b).toEqual([{ b: 'x' }, { b: 'y' }]);
			});

			test('batch, pipeline and parallel take Statements, `query` Effects and statements in object form', async () => {
				await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					// @ts-expect-error - an Effect that is neither a Statement nor a `query`
					const _ = () => client.batch([insert(1)]);
					const ____ = () => client.batch([client`select 1`, client.query('select 1'), { sql: 'select 1' }]);
					// @ts-expect-error - a lazy query of the async pool is no Effect
					const _____ = () => client.batch([client.pool.query('select 1')]);
					// @ts-expect-error - nor for parallel
					const ______ = () => client.parallel([client.pool.query('select 1')]);
					// @ts-expect-error - pipeline takes the same items
					const __ = () => client.pipeline([insert(1)]);
					// still a SqlClient.batch
					const sql = yield* SqlClient;
					const ___: typeof sql.batch = client.batch;
				}));
			});

			test('a lazy query of the async pool, given anyway, runs with its own options', async () => {
				const [batched, piped] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const lazy = () => client.pool.query('select 1 as n', [], { mode: 'object' }) as never;
					return [yield* client.batch([lazy()]), yield* client.pipeline([lazy()])] as const;
				}));
				expect((batched[0] as QueryResult<unknown>).rows).toEqual([{ n: 1 }]);
				expect(Result.isSuccess(piped[0]!) && (piped[0].success as QueryResult<unknown>).rows).toEqual([{ n: 1 }]);
			});

			test("`query` Effects give their QueryResult next to Statements' rows", async () => {
				const [rows, result, piped] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const [rows, result] = yield* client.batch([
						insertStatement(client, 1),
						client.query(`insert into ${T} values (2) returning id`, [], { mode: 'object' }),
					]);
					const [piped] = yield* client.pipeline([client.query('select 1 as one')]);
					return [rows, result, piped] as const;
				}));
				expectTypeOf(result).toEqualTypeOf<QueryResult<Record<string, unknown>>>();
				expectTypeOf(piped).toEqualTypeOf<Result.Result<QueryResult<unknown[]>, SqlError>>();
				expect(rows).toEqual([]);
				expect(result).toMatchObject({ rows: [{ id: 2 }], rowCount: 1, command: 'INSERT' });
				expect(Result.getOrThrow(piped).rows).toEqual([[1]]);
				expect(await ids()).toEqual([1, 2]);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6828
			test('batch and pipeline send their Statements and `query` Effects in one round trip, even with `pipeline: false`', async () => {
				const trips = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						// the pool's only connection
						const conn = yield* Effect.promise(() => client.pool.acquire());
						client.pool.release(conn);
						const items = () =>
							[
								insertStatement(client, 1),
								client.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' }),
								client`select ${2}::int as n`,
							] as const;
						const roundTripsOf = <A, E>(effect: Effect.Effect<A, E>) =>
							Effect.gen(function*() {
								const before = conn._wireCounters.roundTrips;
								const value = yield* effect;
								return [value, conn._wireCounters.roundTrips - before] as const;
							});
						const [batched, batchTrips] = yield* roundTripsOf(client.batch(items()));
						yield* Effect.promise(() => client.pool.query(`delete from ${T}`));
						const [piped, pipelineTrips] = yield* roundTripsOf(client.pipeline(items()));
						expect(batched[1].rows).toEqual([{ n: 1 }]);
						expect(Result.getOrThrow(piped[2])).toEqual([{ n: 2 }]);
						return [batchTrips, pipelineTrips];
					}),
					{ pipeline: false, maxConnections: 1 },
				);
				expect(trips).toEqual([1, 1]);
				expect(await ids()).toEqual([1]);
			});

			test("a 'wire' `query` Effect goes in the batch too, giving its frames", async () => {
				const [frames, rows] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([client.query('select 1', [], { mode: 'wire' }), insertStatement(client, 1)]);
				}));
				expectTypeOf(frames).toEqualTypeOf<Uint8Array[]>();
				expect(frames.length).toBeGreaterThan(0);
				expect(rows).toEqual([]);
				expect(await ids()).toEqual([1]);
			});

			test('an empty batch returns [] without a transaction', async () => {
				const res = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([]);
				}));
				expect(res).toEqual([]);
			});

			test('a Statement goes through the CurrentTransformer, the batch still in one round trip', async () => {
				const [result, trips] = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const conn = yield* Effect.promise(() => client.pool.acquire());
						client.pool.release(conn);
						const before = conn._wireCounters.roundTrips;
						const result = yield* client.batch([client`select 1 as n`, client.query('select 2')]).pipe(
							Effect.provideService(
								Statement.CurrentTransformer,
								(_self, sql) => Effect.succeed(sql`select 42 as n` as Statement.Statement<unknown>),
							),
						);
						return [result, conn._wireCounters.roundTrips - before] as const;
					}),
					{ pipeline: false, maxConnections: 1 },
				);
				expect(result[0]).toEqual([{ n: 42 }]);
				expect(result[1].rows).toEqual([[2]]);
				expect(trips).toBe(1);
			});

			test("with `metrics`, the results carry the batch's telemetry, Statements' values still their rows", async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([client`select 1 as n`, { sql: 'select 2' }], { metrics: true });
				}));
				expectTypeOf(results.metrics).toEqualTypeOf<BatchMetrics>();
				expect(results[0]).toEqual([{ n: 1 }]);
				expect(results[1].rows).toEqual([[2]]);
				expect(results.metrics.roundTrips).toBe(1);
			});
		});

		describe('pipeline', () => {
			const pidStatement = (client: DrizzlePostgresClient.DrizzlePostgresClient) =>
				client<{ pid: number }>`select pg_backend_pid() as pid`;

			test('an interrupted pipeline is canceled on the server', async () => {
				const applicationName = `effect_pipeline_interrupt_${process.pid}`;
				const { exit, interruptMs, canceled, next } = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const fiber = yield* Effect.forkChild(client.pipeline([client`select pg_sleep(10)`]));
						yield* Effect.sleep('200 millis');
						const t0 = Date.now();
						const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
						const interruptMs = Date.now() - t0;
						const pool = testPool();
						const canceled = yield* Effect.promise(() =>
							untilCanceled(pool, applicationName).finally(() => pool.end())
						);
						return { exit, interruptMs, canceled, next: (yield* client.query('select 1')).rows };
					}).pipe(Effect.timeout('5 seconds')),
					{ maxConnections: 1, applicationName },
				);
				expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true);
				expect(interruptMs).toBeLessThan(500);
				expect(canceled).toBe(true);
				expect(next).toEqual([[1]]);
			}, 10000);

			test('all statements run on one backend', async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.pipeline(Array.from({ length: 8 }, () => pidStatement(client)));
				}));
				expect(new Set(results.map((r) => Result.getOrThrow(r)[0]!.pid)).size).toBe(1);
			});

			test('a failed statement fails only its Result and undoes nothing', async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.pipeline([
						insertStatement(client, 1),
						insertStatement(client, 2),
						insertStatement(client, 1),
						// still running when the statement before it fails
						client`insert into ${client(T)} select ${3} from pg_sleep(0.3)`,
					]);
				}));
				expect(results.map((r) => Result.isSuccess(r))).toEqual([true, true, false, true]);
				expect(await ids()).toEqual([1, 2, 3]);
			});

			test("a tuple of Statements gives each statement's rows", async () => {
				const [a, b] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.pipeline([
						client<{ a: number }>`select 1::int as a`,
						client<{ b: string }>`select 'x' as b`,
					]);
				}));
				expectTypeOf(a).toEqualTypeOf<Result.Result<ReadonlyArray<{ a: number }>, SqlError>>();
				expectTypeOf(b).toEqualTypeOf<Result.Result<ReadonlyArray<{ b: string }>, SqlError>>();
				expect([Result.getOrThrow(a), Result.getOrThrow(b)]).toEqual([[{ a: 1 }], [{ b: 'x' }]]);
			});

			test('an empty pipeline returns []', async () => {
				const res = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.pipeline([]);
				}));
				expect(res).toEqual([]);
			});
		});

		describe('`query` Effects and statements in object form', () => {
			const reasonOf = (r: Result.Result<QueryResult<unknown>, SqlError>) =>
				Result.isFailure(r) ? (r.failure.reason as { cause?: unknown }).cause : undefined;

			test('batch runs them in one transaction: a failing one names its index, and no rows are left', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([
						{ sql: `insert into ${T} values (1)` },
						client.query(`insert into ${T} values (2)`),
						{ sql: 'select 1/0' },
					]);
				})));
				const error = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined;
				expect(((error?.reason as { cause?: unknown } | undefined)?.cause as PgError | undefined)?.failedQueryIndex)
					.toBe(2);
				expect(await ids()).toEqual([]);
			});

			test('batch gives each its result, decoded by its own mode', async () => {
				const [a, b] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.batch([
						{ sql: 'select 1::int4 as n', mode: 'object' },
						client.query('select 2::int4 as n'),
					]);
				}));
				expectTypeOf(a).toEqualTypeOf<QueryResult<Record<string, unknown>>>();
				expectTypeOf(b).toEqualTypeOf<QueryResult<unknown[]>>();
				expect([a.rows, b.rows]).toEqual([[{ n: 1 }], [[2]]]);
			});

			test('pipeline settles each on its own: a failure undoes nothing and fails only its Result', async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.pipeline([
						{ sql: `insert into ${T} values (1)` },
						{ sql: 'select 1/0' },
						client.query(`insert into ${T} values (2) returning id`, [], { mode: 'object' }),
					]);
				}));
				expect(results.map((r: Result.Result<unknown, SqlError>) => Result.isSuccess(r))).toEqual([true, false, true]);
				expect((reasonOf(results[1]!) as PgError).code).toBe('22012');
				expectTypeOf(results[2]).toEqualTypeOf<Result.Result<QueryResult<Record<string, unknown>>, SqlError>>();
				expect(Result.isSuccess(results[2]) && results[2].success.rows).toEqual([{ id: 2 }]);
				expect(await ids()).toEqual([1, 2]);
			});

			test('parallel settles each on its own, as pipeline does', async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.parallel([
						{ sql: `insert into ${T} values (1)` },
						client.query('select 1/0'),
						{ sql: 'select 3::int4 as n', mode: 'object' },
					]);
				}));
				expect(results.map((r: Result.Result<unknown, SqlError>) => Result.isSuccess(r))).toEqual([true, false, true]);
				expect((reasonOf(results[1]!) as PgError).code).toBe('22012');
				expectTypeOf(results[2]).toEqualTypeOf<Result.Result<QueryResult<Record<string, unknown>>, SqlError>>();
				expect(Result.isSuccess(results[2]) && results[2].success.rows).toEqual([{ n: 3 }]);
				expect(await ids()).toEqual([1]);
			});

			test('pipeline with no connection to run on fails with a ConnectionError', async () => {
				const pool = testPool();
				const exit = await Effect.runPromise(
					Effect.scoped(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.fromPool({ acquire: Effect.succeed(pool) });
						yield* Effect.promise(() => pool.end());
						return yield* Effect.exit(client.pipeline([{ sql: 'select 1' }]));
					})).pipe(Effect.provide(Reactivity.layer)),
				);
				const error = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined;
				expect(error?.reason._tag).toBe('ConnectionError');
			});

			test("another client's `query` Effect runs on this client's connection, inside its transaction too", async () => {
				const pool = testPool();
				try {
					const [batched, outer, inner, settled] = await runTest(Effect.scoped(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const other = yield* DrizzlePostgresClient.fromPool({ acquire: Effect.succeed(pool) }).pipe(
							Effect.provide(Reactivity.layer),
						);
						const txid = () => other.query('select txid_current()::text as t', [], { mode: 'object' });
						const batched = yield* client.batch([other.query('select 1 as n', [], { mode: 'object' })]);
						const [outer, [inner]] = yield* client.withTransaction(
							Effect.all([
								client.query('select txid_current()::text as t', [], { mode: 'object' }),
								client.batch([txid()]),
							]),
						);
						const settled = yield* client.parallel([txid()]);
						return [batched, outer, inner, settled] as const;
					})));
					expect(batched[0].rows).toEqual([{ n: 1 }]);
					expect(inner.rows).toEqual(outer.rows);
					expect(Result.isSuccess(settled[0]!)).toBe(true);
				} finally {
					await pool.end();
				}
			});

			test("another SqlClient's Statement runs on this client's connection, inside its transaction too", async () => {
				// a constructor with no connection: its Statements run only where a set sends them
				const foreign = Statement.make(Effect.die('no connection'), makeCompiler(), [], undefined);
				const [batched, outer, inner] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const batched = yield* client.batch([foreign`select ${1}::int as n`]);
					const [outer, [inner]] = yield* client.withTransaction(
						Effect.all([
							client`select txid_current()::text as t`,
							client.batch([foreign`select txid_current()::text as t`]),
						]),
					);
					return [batched, outer, inner] as const;
				}));
				expect(batched[0]).toEqual([{ n: 1 }]);
				expect(inner).toEqual(outer);
			});

			test('pipeline and parallel die inside withTransaction, sending nothing', async () => {
				for (const method of ['pipeline', 'parallel'] as const) {
					const exit = await runTest(Effect.exit(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const items = [{ sql: `insert into ${T} values (1)` }];
						return yield* client.withTransaction(
							method === 'pipeline' ? client.pipeline(items) : client.parallel(items),
						);
					})));
					const defect = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isDieReason)?.defect : undefined;
					expect((defect as Error).message).toMatch(/is not available in transactions/);
				}
				expect(await ids()).toEqual([]);
			});
		});
	});

	suite.describe('bulk', () => {
		// Bulk writes as Effects: bulkInsert, bulkUpdate and copyMany.
		const { afterAll, beforeEach, describe, expect, runTest, test, testPool } = suite;

		const T = `effect_bulk_${process.pid}`;
		const COLUMNS = { id: 'int4', name: 'text' } as const;
		const rows = async (): Promise<unknown[]> => {
			const pool = testPool();
			try {
				return (await pool.query(`select id, name from ${T} order by id`)).rows;
			} finally {
				await pool.end();
			}
		};
		beforeEach(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.query(`create table ${T} (id int primary key, name text)`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.end();
		});

		describe('bulk writes', () => {
			test('bulkInsert, bulkUpdate and copyMany write the expected rows', async () => {
				const results = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const inserted = yield* client.bulkInsert(T, COLUMNS, [[1, 'a'], [2, 'b']]);
					const copied = yield* client.copyMany(T, COLUMNS, [[3, 'c'], [4, 'd']]);
					const updated = yield* client.bulkUpdate(T, COLUMNS, [{ id: 1, name: 'A' }, { id: 3, name: 'C' }], {
						by: 'id',
					});
					return [inserted.rowCount, copied.rowCount, updated.rowCount];
				}));
				expect(results).toEqual([2, 2, 2]);
				expect(await rows()).toEqual([[1, 'A'], [2, 'b'], [3, 'C'], [4, 'd']]);
			});

			test('inside a transaction that rolls back, none of their rows remain', async () => {
				await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					yield* client.withTransaction(Effect.gen(function*() {
						yield* client.bulkInsert(T, COLUMNS, Array.from({ length: 200 }, (_, i) => [i, `n${i}`]));
						yield* client.copyMany(T, COLUMNS, [[1000, 'x']]);
						yield* Effect.fail('rollback');
					})).pipe(Effect.ignore);
				}));
				expect(await rows()).toEqual([]);
			});

			test('errors are SqlErrors', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.bulkInsert(T, COLUMNS, [[1, 'a'], [1, 'b']]);
				})));
				const reason = Exit.isFailure(exit)
					? (exit.cause.reasons.find(Cause.isFailReason)?.error as { reason: { _tag: string } } | undefined)?.reason
						._tag
					: undefined;
				expect(reason).toBe('UniqueViolation');
			});

			// A bulk write has a connection of its own, so an interrupt cancels it on the server, as @effect/sql-pg cancels a
			// statement on a connection it holds: nothing is written, and the connection goes back to the pool.
			test('an interrupted bulk write is canceled, and the pool serves the next statement', async () => {
				const holder = testPool();
				const { client: lock, release } = await holder.connect();
				try {
					await lock.query('begin');
					await lock.query(`lock table ${T}`);
					const applicationName = `effect_bulk_interrupt_${process.pid}`;
					const { exit, canceled, next } = await runTest(
						Effect.gen(function*() {
							const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
							const blocked = yield* Effect.forkChild(client.bulkInsert(T, COLUMNS, [[1, 'a']]));
							yield* Effect.sleep('200 millis');
							const exit = yield* Fiber.interrupt(blocked).pipe(Effect.andThen(Fiber.await(blocked)));
							// the insert no longer waits for the lock: released now, it would write the row
							const canceled = yield* Effect.promise(() => untilCanceled(holder, applicationName));
							yield* Effect.promise(() => lock.query('rollback'));
							return { exit, canceled, next: (yield* client.query('select 1')).rows };
						}).pipe(Effect.timeout('5 seconds')),
						{ maxConnections: 1, applicationName },
					);
					expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true);
					expect(canceled).toBe(true);
					expect(next).toEqual([[1]]);
				} finally {
					await lock.query('rollback');
					release();
					await holder.end();
				}
				expect(await rows()).toEqual([]);
			}, 10000);
		});

		const numbered = (n: number, from = 0) => Array.from({ length: n }, (_, i) => [from + i, `n${from + i}`]);
		const failure = <E>(exit: Exit.Exit<unknown, E>) =>
			Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined;

		describe('bulk progress', () => {
			test('onProgress is an Effect that runs for every chunk, in order, before the result', async () => {
				const seen = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const progress = yield* Ref.make<number[]>([]);
					yield* client.bulkInsert(T, COLUMNS, numbered(50), {
						chunk: 10,
						onProgress: (p) => Effect.andThen(Effect.sleep('5 millis'), Ref.update(progress, (a) => [...a, p.rows])),
					});
					return yield* Ref.get(progress);
				}));
				expect(seen).toEqual([10, 20, 30, 40, 50]);
			});
		});

		describe('bulk errors', () => {
			test('input the driver rejects is a BulkInputError', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.bulkUpdate(T, COLUMNS, [{ id: 1, name: 'a' }], { by: 'missing' });
				})));
				expect(failure(exit)).toMatchObject({ _tag: 'BulkInputError', operation: 'bulkUpdate' });
			});

			test('atomic: false inside a transaction is a BulkInputError, before anything runs', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(
						client.bulkInsert(T, COLUMNS, numbered(30), { chunk: 10, atomic: false }),
					);
				})));
				expect(failure(exit)).toMatchObject({ _tag: 'BulkInputError', operation: 'bulkInsert' });
				expect(await rows()).toEqual([]);
			});

			test('a failure with atomic: false is a BulkPartialError with the committed row count', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.bulkInsert(T, COLUMNS, [...numbered(25), [3, 'duplicate'], ...numbered(10, 100)], {
						chunk: 10,
						atomic: false,
					});
				})));
				const error = failure(exit) as { _tag: string; committedRows: number; error: { reason: { _tag: string } } };
				expect(error._tag).toBe('BulkPartialError');
				expect(error.committedRows).toBe(20);
				expect(error.error.reason._tag).toBe('UniqueViolation');
				expect(await rows()).toHaveLength(20);
			});
		});
	});

	suite.describe('client', () => {
		// The Effect entry point against the local cluster: statements through SqlClient, spans, and the layer's pool.
		const { TARGET, caught, describe, expect, runTest, test, testConnect, testLayer, testPool } = suite;

		const SELECT = 'select id, name, n8, amount, ok, data from t order by id';

		describe('DrizzlePostgresClient layer', () => {
			// sql.updateValues renders `(values …) AS alias(columns)`, with RETURNING after it when asked
			test('sql.updateValues updates from a values list, with and without returning', async () => {
				const t = `effect_upd_${process.pid}`;
				// each statement on a pool of its own, closed before the client runs: a PGlite backend lends one
				// instance per open pool, and the client must see the table
				const onPool = async (text: string) => {
					const pool = testPool();
					try {
						return (await pool.query(text)).rows;
					} finally {
						await pool.end();
					}
				};
				try {
					await onPool(`create table ${t}(id int4 primary key, name text)`);
					await onPool(`insert into ${t} values (1, 'a'), (2, 'b'), (3, 'c')`);
					const returned = await runTest(Effect.gen(function*() {
						const sql = yield* SqlClient;
						const rows = [{ id: 1, name: 'x' }, { id: 3, name: 'z' }] as const;
						yield* sql`update ${sql(t)} set name = data.name from ${sql.updateValues(rows, 'data')} where ${
							sql(t)
						}.id = data.id::int4`;
						// RETURNING closes the statement, so the values list is the last thing in it
						return yield* sql<{ id: number }>`update ${sql(t)} set name = upper(${sql(t)}.name) from ${
							sql.updateValues([{ k: 1 }], 'data').returning(sql`${sql(t)}.id`)
						}`;
					}));
					expect(returned.map((r) => r.id).sort()).toEqual([1, 2, 3]);
					expect(await onPool(`select id, name from ${t} order by id`)).toEqual(
						[[1, 'X'], [2, 'B'], [3, 'Z']] as never,
					);
				} finally {
					await onPool(`drop table if exists ${t}`);
				}
			});

			test('select, .values, .unprepared and .raw return what the async entry point returns', async () => {
				const pool = testPool();
				try {
					const objects = (await pool.query(SELECT, [], { mode: 'object' })).rows;
					const arrays = (await pool.query(SELECT)).rows;
					const got = await runTest(Effect.gen(function*() {
						const sql = yield* SqlClient;
						const q = () => sql.unsafe(SELECT);
						return {
							rows: yield* q(),
							values: yield* q().values,
							unprepared: yield* q().unprepared,
							raw: (yield* q().raw) as { rows: unknown[]; command: string; rowCount: number; columns: string[] },
						};
					}));
					expect(got.rows).toEqual(objects);
					expect(got.values).toEqual(arrays);
					expect(got.unprepared).toEqual(objects);
					expect(got.raw.rows).toEqual(objects);
					expect(got.raw.command).toBe('SELECT');
					expect(got.raw.rowCount).toBe(3);
					expect(got.raw.columns).toEqual(['id', 'name', 'n8', 'amount', 'ok', 'data']);
				} finally {
					await pool.end();
				}
			});

			test('template parameters bind as $n placeholders', async () => {
				const rows = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql<{ name: string }>`select name from ${sql('t')} where id = ${2}`;
				}));
				expect(rows).toEqual([{ name: 'bob' }]);
			});

			test('SQL with several statements fails with a clear error', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql`select 1; select 2`;
				})));
				expect(Exit.isFailure(exit)).toBe(true);
				const err = (exit as Exit.Failure<unknown, SqlError>).cause.reasons[0] as unknown as { error: SqlError };
				expect(err.error.reason._tag).toBe('SqlSyntaxError');
				expect(err.error.message).toMatch(/several statements is not supported/);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6859
			test('a statement span is named by the SpanNameGenerator the caller provides', async () => {
				const spans: Tracer.NativeSpan[] = [];
				const tracer = Tracer.make({
					span(options) {
						const s = new Tracer.NativeSpan(options);
						spans.push(s);
						return s;
					},
				});
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.query('select 1');
						yield* client`select 2`;
					}).pipe(
						Effect.provideService(Statement.SpanNameGenerator, () => 'app.query'),
						Effect.withTracer(tracer),
					),
				);
				const named = (text: string) => spans.find((s) => s.attributes.get('db.query.text') === text)?.name;
				expect([named('select 1'), named('select 2')]).toEqual(['app.query', 'app.query']);
			});

			test('each statement gets one span with the database attributes', async () => {
				const spans: Tracer.NativeSpan[] = [];
				const tracer = Tracer.make({
					span(options) {
						const s = new Tracer.NativeSpan(options);
						spans.push(s);
						return s;
					},
				});
				await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						yield* sql`select 1`;
						yield* sql`select 2`;
					}).pipe(Effect.withTracer(tracer)),
				);
				const statements = spans.filter((s) => s.attributes.get('db.query.text') !== undefined);
				expect(statements.length).toBe(2);
				for (const s of statements) {
					expect(s.kind).toBe('client');
					expect(s.attributes.get('db.system.name')).toBe('postgresql');
					expect(s.attributes.get('db.namespace')).toBe(TARGET.database);
					expect(s.attributes.get('server.address')).toBe(TARGET.host);
					expect(s.attributes.get('server.port')).toBe(TARGET.port);
					expect(s.attributes.get('driver')).toBe('drizzle-postgres');
				}
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6828
			test("batch, pipeline and parallel each get one span, made as SqlClient makes a batch's, with every statement", async () => {
				const spans: Tracer.NativeSpan[] = [];
				const tracer = Tracer.make({
					span(options) {
						const s = new Tracer.NativeSpan(options);
						spans.push(s);
						return s;
					},
				});
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const both = () => [client`select 1`, client.query('select 2')] as const;
						const objects = [{ sql: 'select 1' }, client.query('select 2')];
						yield* client.batch(both());
						yield* client.pipeline(both());
						yield* client.batch(objects);
						yield* client.pipeline(objects);
						yield* client.parallel(objects);
					}).pipe(Effect.withTracer(tracer)),
				);
				const operations = spans
					.filter((s) => s.attributes.get('db.query.text') !== undefined)
					.map((s) => [
						s.name === `BATCH ${s.attributes.get('db.namespace')}`,
						s.kind,
						s.attributes.get('effect.sql.method'),
						s.attributes.get('db.operation.name'),
						s.attributes.get('db.operation.batch.size'),
						s.attributes.get('db.query.text'),
					]);
				expect(operations).toEqual(
					['executeBatch', 'executePipeline', 'executeBatch', 'executePipeline', 'executeParallel'].map((method) => [
						true,
						'client',
						method,
						'BATCH',
						2,
						'select 1; select 2',
					]),
				);
			});

			test('withTransaction runs its Effect in the calling fiber', async () => {
				const [outside, inside, nested] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const fiberId = Effect.withFiber((fiber) => Effect.succeed(fiber.id));
					const outside = yield* fiberId;
					return yield* client.withTransaction(Effect.gen(function*() {
						const inside = yield* fiberId;
						const nested = yield* client.withTransaction(fiberId);
						return [outside, inside, nested] as const;
					}));
				}));
				expect([inside, nested]).toEqual([outside, outside]);
			});

			test("withTransaction's spans are SqlClient's: sql.transaction, with one per control statement and the statements' under it", async () => {
				const spans: Tracer.NativeSpan[] = [];
				const tracer = Tracer.make({
					span(options) {
						const s = new Tracer.NativeSpan(options);
						spans.push(s);
						return s;
					},
				});
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.withTransaction(Effect.andThen(
							client.query('select 1'),
							Effect.exit(client.withTransaction(Effect.andThen(client.query('select 2'), Effect.fail('boom')))),
						));
					}).pipe(Effect.withTracer(tracer)),
				);
				const [outer, inner] = spans.filter((s) => s.name === 'sql.transaction');
				const target = outer!.attributes.get('db.namespace');
				const children = (parent: Tracer.NativeSpan) =>
					spans.filter((s) => s.parent?._tag === 'Some' && s.parent.value === parent).map((s) =>
						s.name === 'sql.transaction'
							? s.name
							: s.attributes.get('db.operation.name') ?? s.attributes.get('db.query.text')
					);
				expect(outer!.kind).toBe('internal');
				expect(children(outer!)).toEqual(['BEGIN', 'select 1', 'sql.transaction', 'COMMIT']);
				expect(children(inner!)).toEqual(['SAVEPOINT', 'select 2', 'ROLLBACK TO SAVEPOINT', 'RELEASE SAVEPOINT']);
				expect(spans.find((s) => s.attributes.get('db.operation.name') === 'BEGIN')!.name).toBe(`BEGIN ${target}`);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6708
			// https://github.com/drizzle-team/drizzle-orm/issues/6709
			test('building the layer opens no connection, the first statement does, and closing its scope ends the pool', async () => {
				const pool = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
					const context = yield* Layer.build(testLayer());
					const client = Context.get(context, DrizzlePostgresClient.DrizzlePostgresClient);
					expect(client.pool.size).toBe(0);
					yield* client`select 1`;
					expect(client.pool.size).toBe(1);
					return client.pool;
				})));
				expect(pool.size).toBe(0);
				expect(await pool.query('select 1').then(() => 'ran', (e: unknown) => (e as Error).message)).toBe(
					'pool is closed',
				);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6709
			test('with a wrong password the layer builds, and the first statement fails with an AuthenticationError of operation connect', async () => {
				const exit = await Effect.runPromiseExit(
					Effect.scoped(Effect.gen(function*() {
						const context = yield* Layer.build(testLayer({ password: Redacted.make('wrong') }));
						yield* Context.get(context, DrizzlePostgresClient.DrizzlePostgresClient)`select 1`;
					})),
				);
				expect(Exit.isFailure(exit)).toBe(true);
				const err = (exit as Exit.Failure<unknown, SqlError>).cause.reasons[0] as unknown as { error: SqlError };
				expect(err.error.reason._tag).toBe('AuthenticationError');
				expect(err.error.reason.operation).toBe('connect');
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6760
			test('on an exhausted pool, every call fails after acquireTimeout with a retryable ConnectionError of operation connect', async () => {
				const got = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const holding = yield* Deferred.make<void>();
						const release = yield* Deferred.make<void>();
						const holder = yield* Effect.forkChild(
							sql.withTransaction(Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release))),
						);
						yield* Deferred.await(holding);
						const reason = (call: Effect.Effect<unknown, unknown>) =>
							Effect.map(Effect.flip(call), (e) => {
								const r = (e as Partial<SqlError>).reason;
								return r
									? { _tag: r._tag, operation: r.operation, isRetryable: r.isRetryable }
									: { _tag: (e as SqlError)._tag };
							});
						const reasons = {
							statement: yield* reason(sql`select 1`),
							query: yield* reason(client.query('select 1')),
							transaction: yield* reason(sql.withTransaction(sql`select 1`)),
							batch: yield* reason(client.batch([client.query('select 1')])),
							pipeline: yield* reason(client.pipeline([client.query('select 1')])),
							stream: yield* reason(Stream.runCollect(client.stream('select 1'))),
							bulkInsert: yield* reason(client.bulkInsert('t', { id: 'int4' }, [[1]])),
						};
						yield* Deferred.succeed(release, undefined);
						yield* Fiber.join(holder);
						return reasons;
					}),
					{ maxConnections: 1, acquireTimeout: '200 millis' },
				);
				const connect = { _tag: 'ConnectionError', operation: 'connect', isRetryable: true };
				expect(got).toEqual({
					statement: connect,
					query: connect,
					transaction: connect,
					batch: connect,
					pipeline: connect,
					stream: connect,
					bulkInsert: connect,
				});
			});

			// What an `ssl` value means is the driver's logic, the same for both entry points: `true` encrypts without
			// verifying (libpq's sslmode=require), 'verify-full' verifies. This server's certificate is self-signed.
			const connects = (ssl: true | 'verify-full') =>
				runTest(
					Effect.gen(function*() {
						yield* (yield* SqlClient)`select 1`;
					}),
					{ host: 'localhost', ssl },
				).then(() => 'connected', () => 'rejected');

			test('ssl: true connects to a server with a self-signed certificate, as in the async entry point', async () => {
				const c = await testConnect({ host: 'localhost', ssl: true });
				await c.end();

				const res1 = await connects(true);

				expect(res1).toBe('connected');
			});

			test("ssl: 'verify-full' rejects a self-signed certificate, as in the async entry point", async () => {
				const res1 = await caught(() => testConnect({ host: 'localhost', ssl: 'verify-full' }));
				const res2 = await connects('verify-full');

				expect(res1).toBeInstanceOf(Error);
				expect(res2).toBe('rejected');
			});
		});
	});

	suite.describe('config', () => {
		// Building the Effect client from Effect Config, from an existing pool, and with name transforms and json.
		const { afterAll, beforeAll, describe, expect, runTest, test, testPool } = suite;

		const T = `effect_config_${process.pid}`;
		beforeAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.query(`create table ${T} (id serial primary key, first_name text, profile_data jsonb)`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.end();
		});

		describe('DrizzlePostgresClient.layerFromPool', () => {
			test('shares the pool and leaves it open when the layer scope closes', async () => {
				const pool = testPool();
				try {
					const rows = await Effect.runPromise(
						Effect.gen(function*() {
							const sql = yield* SqlClient;
							return yield* sql<{ n: number }>`select 2 as n`;
						}).pipe(Effect.provide(DrizzlePostgresClient.layerFromPool(pool))),
					);
					expect(rows).toEqual([{ n: 2 }]);
					const after = await pool.query('select 3');
					expect((after.rows[0] as unknown as number[])[0]).toBe(3);
				} finally {
					await pool.end();
				}
			});
		});

		describe('DrizzlePostgresClient.fromPool', () => {
			test('a pool acquired with acquireRelease ends when the client scope closes', async () => {
				const pool = testPool();
				const acquire = Effect.acquireRelease(Effect.succeed(pool), (p) => Effect.promise(() => p.end()));
				const n = await Effect.runPromise(
					Effect.scoped(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.fromPool({ acquire });
						const [row] = yield* client<{ n: number }>`select 4 as n`;
						return row!.n;
					})).pipe(Effect.provide(Reactivity.layer)),
				);
				expect(n).toBe(4);
				expect(await pool.query('select 1').then(() => 'ran', (e: unknown) => (e as Error).message)).toBe(
					'pool is closed',
				);
			});
		});

		describe('transforms and json', () => {
			const transforms = { transformQueryNames: Str.camelToSnake, transformResultNames: Str.snakeToCamel };

			test('camelCase result names and snake_case query names work in a round trip', async () => {
				const rows = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						yield* sql`insert into ${sql(T)} ${sql.insert({ firstName: 'ada' })}`;
						return yield* sql`select ${sql('firstName')} from ${sql(T)} where ${sql('firstName')} = ${'ada'}`;
					}),
					transforms,
				);
				expect(rows).toEqual([{ firstName: 'ada' }]);
			});

			test('a json fragment inserts and reads back a nested object', async () => {
				const value = { name: 'ada', tags: ['a', 'b'], nested: { depth: { n: 1 } } };
				const rows = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client`insert into ${client(T)} (profile_data) values (${
						client.json(value)
					}) returning profile_data`;
				}));
				expect(rows).toEqual([{ profile_data: value }]);
			});

			test('with transforms, json keys are written as snake_case and read back as camelCase', async () => {
				const value = { homeCity: 'Kyiv', pastCities: [{ cityName: 'Lviv' }] };
				const rows = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const [inserted] = yield* client<{ id: number }>`insert into ${client(T)} ${
							client.insert({ profileData: client.json(value) })
						} returning id`;
						const raw = yield* client.withoutTransforms()`select profile_data from ${client(T)} where id = ${
							inserted!.id
						}`;
						const read = yield* client`select profile_data from ${client(T)} where id = ${inserted!.id}`;
						return { raw, read };
					}),
					transforms,
				);
				expect(rows.raw).toEqual([{ profile_data: { home_city: 'Kyiv', past_cities: [{ city_name: 'Lviv' }] } }]);
				expect(rows.read).toEqual([{ profileData: value }]);
			});
		});
	});

	suite.describe('copy-cursor', () => {
		// copyFrom, copyTo and cursor as Effect Streams, including early close and interrupt.
		const { afterAll, beforeEach, describe, expect, runTest, test, testPool } = suite;

		const SRC = `effect_copy_src_${process.pid}`;
		const DST = `effect_copy_dst_${process.pid}`;
		const query = async (sql: string): Promise<unknown[]> => {
			const pool = testPool();
			try {
				return (await pool.query(sql)).rows;
			} finally {
				await pool.end();
			}
		};
		beforeEach(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${SRC}, ${DST}`);
			await pool.query(`create table ${SRC} (id int, name text)`);
			await pool.query(`create table ${DST} (id int, name text)`);
			await pool.query(`insert into ${SRC} select g, 'n' || g from generate_series(1, 1000) g`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${SRC}, ${DST}`);
			await pool.end();
		});

		const activeOrInTransaction = (applicationName: string) =>
			Effect.promise(() =>
				query(
					`select count(*)::int from pg_stat_activity where application_name = '${applicationName}' and state in ('active', 'idle in transaction')`,
				)
			)
				.pipe(Effect.map((rows) => (rows[0] as number[])[0]!));

		describe('copyFrom and copyTo', () => {
			test('copyTo into copyFrom copies a table', async () => {
				const result = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.copyFrom(
						`copy ${DST} from stdin (format binary)`,
						client.copyTo(`copy ${SRC} to stdout (format binary)`),
					);
				}));
				expect(result.rowCount).toBe(1000);
				expect(await query(`select * from ${DST} except select * from ${SRC}`)).toEqual([]);
				expect(await query(`select count(*)::int from ${DST}`)).toEqual([[1000]]);
			});

			test('interrupting a copyFrom leaves no partial rows, and the pool serves the next statement', async () => {
				const next = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const source = Stream.concat(Stream.make('1\ta\n', '2\tb\n'), Stream.never);
						const fiber = yield* Effect.forkChild(client.copyFrom(`copy ${DST} from stdin`, source));
						yield* Effect.sleep('200 millis');
						yield* Fiber.interrupt(fiber);
						return (yield* client.query('select 1')).rows;
					}).pipe(Effect.timeout('5 seconds')),
					{ maxConnections: 1 },
				);
				expect(next).toEqual([[1]]);
				expect(await query(`select count(*)::int from ${DST}`)).toEqual([[0]]);
			}, 10000);

			test('a failing source fails copyFrom with the source error and leaves no rows', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.copyFrom(
						`copy ${DST} from stdin`,
						Stream.concat(Stream.make('1\ta\n'), Stream.fail('source broke')),
					);
				})));
				expect(Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined).toBe(
					'source broke',
				);
				expect(await query(`select count(*)::int from ${DST}`)).toEqual([[0]]);
			});

			test('closing copyTo early ends the COPY on the server', async () => {
				const applicationName = `effect_copyto_${process.pid}`;
				const result = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const chunks = yield* Stream.runCollect(
							Stream.take(
								// PostgreSQL returns rows one by one when generate_series is in the select list.
								// In FROM, it stores every row before it returns the first one.
								client.copyTo(
									"copy (select generate_series(1, 10000000) as g, repeat('x', 100)) to stdout",
								),
								1,
							),
						);
						let busy = 1;
						for (let i = 0; i < 40 && busy > 0; i++) {
							yield* Effect.sleep('50 millis');
							busy = yield* activeOrInTransaction(applicationName);
						}
						return { chunks: chunks.length, busy, next: (yield* client.query('select 1')).rows };
					}),
					{ applicationName, maxConnections: 1 },
				);
				expect(result).toEqual({ chunks: 1, busy: 0, next: [[1]] });
			}, 10000);
		});

		describe('cursor', () => {
			test('streams every row in batches of fetchSize', async () => {
				const batches = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* Stream.runCollect(
						client.cursor<{ id: number }>({ sql: `select id from ${SRC} order by id`, fetchSize: 300 }),
					);
				}));
				expect(batches.map((b) => b.length)).toEqual([300, 300, 300, 100]);
				expect(batches.flat().map((r) => r.id)).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
			});

			test('taking a few batches and closing frees the connection and ends the cursor transaction', async () => {
				const applicationName = `effect_cursor_${process.pid}`;
				const result = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const taken = yield* Stream.runCollect(
							Stream.take(client.cursor({ sql: `select id from ${SRC}`, fetchSize: 10 }), 2),
						);
						const busy = yield* activeOrInTransaction(applicationName);
						return { taken: taken.length, busy, next: (yield* client.query('select 1')).rows };
					}).pipe(Effect.timeout('5 seconds')),
					{ applicationName, maxConnections: 1 },
				);
				expect(result).toEqual({ taken: 2, busy: 0, next: [[1]] });
			});
		});

		describe('stream', () => {
			test("streams one row at a time, with the async stream's options", async () => {
				const rows = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* Stream.runCollect(
						client.stream<{ id: number; name: string }>(`select id, name from ${SRC} where id <= $1 order by id`, [3], {
							shape: { id: 'int4', name: 'text' },
							highWaterMark: 1,
						}),
					);
				}));
				expect(rows).toEqual([{ id: 1, name: 'n1' }, { id: 2, name: 'n2' }, { id: 3, name: 'n3' }]);
			});

			test('takes its options in place of the params, the params in them as `params`', async () => {
				const rows = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return [
						yield* Stream.runCollect(
							client.stream(`select id from ${SRC} where id <= $1 order by id`, { params: [2], mode: 'object' }),
						),
						yield* Stream.runCollect(client.stream('select 1::int4 as n', { mode: 'object' })),
					];
				}));
				expect(rows).toEqual([[{ id: 1 }, { id: 2 }], [{ n: 1 }]]);
			});

			test('taking a few rows and closing frees the connection', async () => {
				const applicationName = `effect_stream_${process.pid}`;
				const result = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const taken = yield* Stream.runCollect(Stream.take(client.stream(`select id from ${SRC}`), 5));
						const busy = yield* activeOrInTransaction(applicationName);
						return { taken: taken.length, busy, next: (yield* client.query('select 1')).rows };
					}).pipe(Effect.timeout('5 seconds')),
					{ applicationName, maxConnections: 1 },
				);
				expect(result).toEqual({ taken: 5, busy: 0, next: [[1]] });
			});

			test("inside withTransaction, stream and cursor run on the transaction's connection and see its writes", async () => {
				const counts = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(Effect.gen(function*() {
						yield* client.query(`insert into ${SRC} values (1001, 'uncommitted')`);
						const streamed = yield* Stream.runCollect(
							client.stream<{ n: number }>(`select count(*)::int as n from ${SRC}`, [], { mode: 'object' }),
						);
						const batches = yield* Stream.runCollect(
							client.cursor<{ n: number }>({ sql: `select count(*)::int as n from ${SRC}` }),
						);
						return [streamed[0]!.n, batches[0]![0]!.n];
					}));
				}));
				expect(counts).toEqual([1001, 1001]);
			});
		});
	});

	suite.describe('decode', () => {
		// Each decode setting on the layer gives, through SqlClient and through DrizzlePostgresClient, the rows
		// @drizzle-team/postgres/node gives with it (the driver's `reference`).
		const { describe, driver, expect, runTest, test } = suite;

		describe('each decode setting gives the rows node gives', () => {
			for (const [label, o] of Object.entries(SETTINGS)) {
				test(label, async () => {
					if (!driver.reference) throw new Error('the driver has no reference: list these tests in its skipTests');
					const r = await driver.reference(o);
					let expected: unknown[];
					try {
						expected = (await r.query(SETTINGS_SQL, [], { mode: 'object' })).rows;
					} finally {
						await r.end();
					}
					const [viaSql, viaClient] = await runTest(
						Effect.gen(function*() {
							const sql = yield* SqlClient;
							const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
							yield* sql.unsafe("set timezone to 'UTC'").pipe(Effect.ignore);
							return [
								yield* sql.unsafe(SETTINGS_SQL),
								(yield* client.query(SETTINGS_SQL, [], { mode: 'object' })).rows,
							] as const;
						}),
						o as Partial<ClientConfig>,
					);
					expect(viaSql).toEqual(expected);
					expect(viaClient).toEqual(expected);
				});
			}
		});
	});

	suite.describe('ecosystem', () => {
		// The wider Effect SQL ecosystem on Drizzle Postgres: Migrator, SqlSchema and reactive queries.
		const { afterAll, describe, expect, runTest, test, testLayer, testPool } = suite;

		const K = `effect_eco_${process.pid}`;
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${K}_migrations, ${K}_users, ${K}_events`);
			await pool.end();
		});

		describe('Migrator', () => {
			test('applies two migrations and records them, and a second run applies nothing', async () => {
				const run = Migrator.make({})({
					table: `${K}_migrations`,
					loader: Migrator.fromRecord({
						'1_create_users': Effect.gen(function*() {
							const sql = yield* SqlClient;
							yield* sql.unsafe(`create table ${K}_users (id int primary key)`);
						}),
						'2_add_name': Effect.gen(function*() {
							const sql = yield* SqlClient;
							yield* sql.unsafe(`alter table ${K}_users add column name text`);
						}),
					}),
				});
				const first = await runTest(run);
				const second = await runTest(run);
				expect(first).toEqual([[1, 'create_users'], [2, 'add_name']]);
				expect(second).toEqual([]);
				const pool = testPool();
				try {
					const recorded = await pool.query(`select migration_id, name from ${K}_migrations order by migration_id`);
					expect(recorded.rows).toEqual([[1, 'create_users'], [2, 'add_name']] as never);
					const columns = await pool.query(
						`select column_name from information_schema.columns where table_name = '${K}_users' order by ordinal_position`,
					);
					expect(columns.rows).toEqual([['id'], ['name']] as never);
				} finally {
					await pool.end();
				}
			});
		});

		describe('SqlSchema', () => {
			test('a findAll query decodes rows with a Schema', async () => {
				const User = Schema.Struct({ id: Schema.Number, name: Schema.String });
				const rows = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const find = SqlSchema.findAll({
						Request: Schema.Number,
						Result: User,
						execute: (maxId) => sql`select id, name from t where id <= ${maxId} and name is not null order by id`,
					});
					return yield* find(2);
				}));
				expect(rows).toEqual([{ id: 1, name: 'alice' }, { id: 2, name: 'bob' }]);
			});
		});

		describe('reactive', () => {
			test('a reactive query emits again after a write to its key', async () => {
				const pool = testPool();
				await pool.query(`create table ${K}_events (id int)`);
				await pool.end();
				const layer = Layer.merge(testLayer(), Reactivity.layer);
				const counts = await Effect.runPromise(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const count = Effect.map(
							sql<{ n: number }>`select count(*)::int as n from ${sql(`${K}_events`)}`,
							(rows) => rows[0]!.n,
						);
						const fiber = yield* Effect.forkChild(
							Stream.runCollect(Stream.take(sql.reactive([`${K}_events`], count), 2)),
						);
						yield* Effect.sleep('200 millis');
						yield* Reactivity.mutation(sql`insert into ${sql(`${K}_events`)} values (1)`, [`${K}_events`]);
						return yield* Fiber.join(fiber);
					}).pipe(Effect.timeout('5 seconds'), Effect.provide(layer)),
				);
				expect(counts).toEqual([0, 1]);
			});
		});
	});

	suite.describe('errors', () => {
		// SqlError reasons from the Effect entry point, triggered against the local cluster.
		const { afterAll, beforeAll, describe, expect, lacks, runTest, test, testPool } = suite;

		const T = `effect_errors_${process.pid}`;

		const sqlError = async <A>(effect: Effect.Effect<A, SqlError, SqlClient>, o = {}): Promise<SqlError> => {
			const exit = await runTest(Effect.exit(effect), o);
			if (Exit.isSuccess(exit)) throw new Error('expected the Effect to fail');
			const failure = exit.cause.reasons.find(Cause.isFailReason);
			if (!failure) throw new Error(`expected a failure, got ${Cause.pretty(exit.cause)}`);
			return failure.error;
		};
		const run = (text: string) =>
			Effect.gen(function*() {
				return yield* (yield* SqlClient).unsafe(text);
			});

		beforeAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}, ${T}_child`);
			await pool.query(
				`create table ${T} (id int primary key, email text constraint ${T}_email_key unique, qty int not null check (qty >= 0))`,
			);
			await pool.query(`create table ${T}_child (parent int references ${T}(id))`);
			await pool.query(`insert into ${T} values (1, 'a@x', 1), (2, 'b@x', 2)`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}_child, ${T}`);
			await pool.end();
		});

		describe('SqlError reasons', () => {
			test('a unique violation carries the constraint name, and the cause is the full PgError', async () => {
				const err = await sqlError(run(`insert into ${T} values (3, 'a@x', 1)`));
				expect(err.reason._tag).toBe('UniqueViolation');
				expect((err.reason as { constraint: string }).constraint).toBe(`${T}_email_key`);
				const cause = err.reason.cause as PgError;
				expect(cause).toBeInstanceOf(PgError);
				expect(cause.code).toBe('23505');
				expect(cause.detail).toMatch(/already exists/);
				expect(cause.constraint).toBe(`${T}_email_key`);
			});

			test('not-null, check and foreign key violations are ConstraintErrors', async () => {
				expect((await sqlError(run(`insert into ${T} values (4, 'c@x', null)`))).reason._tag).toBe('ConstraintError');
				expect((await sqlError(run(`insert into ${T} values (4, 'c@x', -1)`))).reason._tag).toBe('ConstraintError');
				expect((await sqlError(run(`insert into ${T}_child values (99)`))).reason._tag).toBe('ConstraintError');
			});

			test('a syntax error is a SqlSyntaxError', async () => {
				expect((await sqlError(run('selec 1'))).reason._tag).toBe('SqlSyntaxError');
			});

			test('a missing privilege is an AuthorizationError', async () => {
				// another role reading the table; without one, a catalog's DDL, which no role may run (42501 for a superuser
				// too: "is a system catalog")
				const err = lacks('fixture-roles')
					? await sqlError(run('alter table pg_catalog.pg_am add column drizzle_x int'))
					: await sqlError(run(`select * from ${T}`), { username: 'md5user', password: Redacted.make('md5pw') });
				expect(err.reason._tag).toBe('AuthorizationError');
			});

			test('statement_timeout is a retryable StatementTimeoutError', async () => {
				const err = await sqlError(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(Effect.gen(function*() {
						yield* sql`set local statement_timeout = '50ms'`;
						yield* sql`select pg_sleep(1)`;
					}));
				}));
				expect(err.reason._tag).toBe('StatementTimeoutError');
				expect(err.isRetryable).toBe(true);
			});

			test('a lock that cannot be taken is a LockTimeoutError', async () => {
				const holder = testPool();
				const { client, release } = await holder.connect();
				try {
					await client.query('begin');
					await client.query(`select * from ${T} where id = 1 for update`);
					const err = await sqlError(Effect.gen(function*() {
						const sql = yield* SqlClient;
						yield* sql.withTransaction(Effect.gen(function*() {
							yield* sql`set local lock_timeout = '50ms'`;
							yield* sql.unsafe(`select * from ${T} where id = 1 for update`);
						}));
					}));
					expect(err.reason._tag).toBe('LockTimeoutError');
				} finally {
					await client.query('rollback');
					release();
					await holder.end();
				}
			});

			test('a deadlock is a retryable DeadlockError', async () => {
				const err = await sqlError(Effect.gen(function*() {
					const sql = yield* SqlClient;
					// each holds its first row before it asks for the other's, however long a connection takes to open
					const held = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
					const lockBoth = (first: number, second: number, mine: 0 | 1) =>
						sql.withTransaction(Effect.gen(function*() {
							yield* sql.unsafe(`update ${T} set qty = qty where id = ${first}`);
							yield* Deferred.succeed(held[mine], undefined);
							yield* Deferred.await(held[1 - mine]!);
							yield* sql.unsafe(`update ${T} set qty = qty where id = ${second}`);
						}));
					yield* Effect.all([lockBoth(1, 2, 0), lockBoth(2, 1, 1)], { concurrency: 'unbounded' });
				}));
				expect(err.reason._tag).toBe('DeadlockError');
				expect(err.isRetryable).toBe(true);
			}, 10000);

			test('a concurrent update under repeatable read is a SerializationError', async () => {
				const other = testPool();
				try {
					const err = await sqlError(Effect.gen(function*() {
						const sql = yield* SqlClient;
						yield* sql.withTransaction(Effect.gen(function*() {
							yield* sql`set transaction isolation level repeatable read`;
							yield* sql.unsafe(`select qty from ${T} where id = 2`);
							yield* Effect.promise(() => other.query(`update ${T} set qty = qty + 1 where id = 2`).then(() => {}));
							yield* sql.unsafe(`update ${T} set qty = qty + 1 where id = 2`);
						}));
					}));
					expect(err.reason._tag).toBe('SerializationError');
				} finally {
					await other.end();
				}
			});

			test('a lost connection is a retryable ConnectionError', async () => {
				const killer = testPool();
				try {
					const err = await sqlError(Effect.scoped(Effect.gen(function*() {
						const sql = yield* SqlClient;
						const conn = yield* sql.reserve;
						const [row] = yield* conn.executeValues('select pg_backend_pid()', []);
						yield* Effect.promise(() => killer.query('select pg_terminate_backend($1)', [row![0]]).then(() => {}));
						yield* conn.executeValues('select 1', []);
					})));
					expect(err.reason._tag).toBe('ConnectionError');
					expect(err.isRetryable).toBe(true);
				} finally {
					await killer.end();
				}
			});

			// A statement outside a transaction runs as a pool query, so the client never sees its connection: the driver
			// marks the error instead.
			test('a pool statement whose connection is lost is a retryable ConnectionError', async () => {
				const killer = testPool();
				const marker = `effect_lost_${process.pid}`;
				try {
					const err = await sqlError(Effect.gen(function*() {
						const sql = yield* SqlClient;
						const fiber = yield* Effect.forkChild(sql.unsafe(`select pg_sleep(2) as ${marker}`));
						yield* Effect.sleep('200 millis');
						yield* Effect.promise(() =>
							killer.query(
								'select pg_terminate_backend(pid) from pg_stat_activity where query like $1 and pid <> pg_backend_pid()',
								[`%${marker}%`],
							).then(() => {})
						);
						return yield* Fiber.join(fiber);
					}));
					expect(err.reason._tag).toBe('ConnectionError');
					expect(err.isRetryable).toBe(true);
				} finally {
					await killer.end();
				}
			});

			test('other database errors are UnknownErrors', async () => {
				const err = await sqlError(run('select 1 / 0'));
				expect(err.reason._tag).toBe('UnknownError');
				expect((err.reason.cause as PgError).code).toBe('22012');
			});
		});
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6716
	suite.describe('interrupt', () => {
		// Interrupting a statement in the Effect entry point: the Effect ends at once, as interrupted. As in @effect/sql-pg,
		// a statement that shares a pipelined pool connection runs to the end on the server, as a cancel could stop other
		// fibers' statements, and one on a connection of its own is canceled. The pool stays healthy.
		const { describe, expect, runTest, test, testPool } = suite;

		const activeQueries = async (applicationName: string): Promise<number> => {
			const pool = testPool();
			try {
				const r = await pool.query(
					"select count(*)::int from pg_stat_activity where application_name = $1 and state = 'active'",
					[applicationName],
				);
				return (r.rows[0] as unknown as number[])[0]!;
			} finally {
				await pool.end();
			}
		};

		describe('interrupting a statement', () => {
			test(
				'an interrupted pg_sleep ends as interrupted at once, runs to the end on the server, and the pool serves the next statement',
				async () => {
					const applicationName = `effect_interrupt_${process.pid}`;
					const result = await runTest(
						Effect.gen(function*() {
							const sql = yield* SqlClient;
							const fiber = yield* Effect.forkChild(sql`select pg_sleep(1)`);
							yield* Effect.sleep('200 millis');
							const t0 = Date.now();
							const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
							const interruptMs = Date.now() - t0;
							const activeAfter = yield* Effect.promise(() => activeQueries(applicationName));
							const [next] = yield* sql<{ n: number }>`select 7 as n`;
							return { exit, interruptMs, activeAfter, next };
						}),
						{ applicationName },
					);
					expect(Exit.isFailure(result.exit) && Exit.hasInterrupts(result.exit)).toBe(true);
					expect(Exit.isFailure(result.exit) && Exit.hasFails(result.exit)).toBe(false);
					expect(result.interruptMs).toBeLessThan(500);
					expect(result.activeAfter).toBe(1);
					expect(result.next).toEqual({ n: 7 });
				},
				10000,
			);

			test('an interrupted statement in a transaction is canceled on the server', async () => {
				const applicationName = `effect_interrupt_tx_${process.pid}`;
				const result = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const fiber = yield* Effect.forkChild(sql.withTransaction(sql`select pg_sleep(5)`));
						yield* Effect.sleep('200 millis');
						const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
						const pool = testPool();
						const canceled = yield* Effect.promise(() =>
							untilCanceled(pool, applicationName).finally(() => pool.end())
						);
						const [next] = yield* sql<{ n: number }>`select 7 as n`;
						return { exit, canceled, next };
					}),
					{ applicationName },
				);
				expect(Exit.isFailure(result.exit) && Exit.hasInterrupts(result.exit)).toBe(true);
				// well before the 5 seconds the statement would take
				expect(result.canceled).toBe(true);
				expect(result.next).toEqual({ n: 7 });
			}, 10000);

			test('Effect.timeout around a long statement returns quickly', async () => {
				const t0 = Date.now();
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql`select pg_sleep(5)`.pipe(Effect.timeout('100 millis'));
				})));
				expect(Exit.isFailure(exit)).toBe(true);
				expect(Date.now() - t0).toBeLessThan(2000);
			}, 10000);

			test('a fiber interrupted while it waits for a connection does not leak that connection', async () => {
				const rows = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const holder = yield* Effect.forkChild(sql`select pg_sleep(0.3)`);
						yield* Effect.sleep('50 millis');
						const waiter = yield* Effect.forkChild(sql`select 1`);
						yield* Effect.sleep('50 millis');
						yield* Fiber.interrupt(waiter);
						yield* Fiber.join(holder);
						return yield* sql<{ n: number }>`select 2 as n`.pipe(Effect.timeout('2 seconds'));
					}),
					{ maxConnections: 1 },
				);
				expect(rows).toEqual([{ n: 2 }]);
			}, 10000);
		});
	});

	suite.describe('metrics', () => {
		// The opt-in `metrics` layer option: Drizzle Postgres timings on the statement spans that Effect creates.
		const { describe, expect, runTest, test } = suite;

		const TIMINGS = [
			'postgres.queue_wait_ms',
			'postgres.ttfb_ms',
			'postgres.download_ms',
			'postgres.decode_ms',
			'postgres.total_ms',
			'postgres.bytes_sent',
			'db.client.response.body.size',
			'db.response.returned_rows',
		];

		const recordSpans = async (statement: string, metrics: boolean) => {
			const spans: Tracer.NativeSpan[] = [];
			const tracer = Tracer.make({
				span(options) {
					const s = new Tracer.NativeSpan(options);
					spans.push(s);
					return s;
				},
			});
			await runTest(
				Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* Effect.exit(sql.unsafe(statement));
				}).pipe(Effect.withTracer(tracer)),
				{ metrics },
			);
			return spans.filter((s) => s.attributes.get('db.query.text') === statement);
		};

		describe('statement span metrics', () => {
			test('with the option on, the statement span carries the timing attributes', async () => {
				const [span] = await recordSpans('select generate_series(1, 3)', true);
				for (const key of TIMINGS) expect(typeof span!.attributes.get(key)).toBe('number');
				expect(span!.attributes.get('db.response.returned_rows')).toBe(3);
				expect(typeof span!.attributes.get('postgres.prepared')).toBe('boolean');
			});

			test('with the option off, the span has only the base attributes', async () => {
				const [span] = await recordSpans('select 1', false);
				for (const key of TIMINGS) expect(span!.attributes.has(key)).toBe(false);
				expect(span!.attributes.get('driver')).toBe('drizzle-postgres');
			});

			test('a failed statement still ends its span with the error status', async () => {
				const [span] = await recordSpans('select 1 / 0', true);
				expect(span!.status._tag).toBe('Ended');
				const exit = (span!.status as { exit: Exit.Exit<unknown, unknown> }).exit;
				expect(Exit.isFailure(exit)).toBe(true);
			});
		});

		describe('Drizzle Postgres operation span metrics', () => {
			test('with the option on, the client.query span carries the timing attributes', async () => {
				const spans: Tracer.NativeSpan[] = [];
				const tracer = Tracer.make({
					span(options) {
						const s = new Tracer.NativeSpan(options);
						spans.push(s);
						return s;
					},
				});
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.query('select generate_series(1, 2)');
					}).pipe(Effect.withTracer(tracer)),
					{ metrics: true },
				);
				const span = spans.find((s) => s.attributes.get('effect.sql.method') === 'execute');
				for (const key of TIMINGS) expect(typeof span!.attributes.get(key)).toBe('number');
				expect(span!.attributes.get('db.response.returned_rows')).toBe(2);
			});
		});
	});

	suite.describe('query', () => {
		// DrizzlePostgresClient.query: Drizzle Postgres query options from the Effect entry point.
		const { describe, expect, runTest, test, testPool } = suite;

		const SQL = 'select id, name, n8, data from t where id <= $1 order by id';

		describe('DrizzlePostgresClient.query', () => {
			test('each mode returns the same value as the async entry point', async () => {
				const pool = testPool();
				try {
					const modes = ['array', 'object', 'buffer', 'raw', 'wire'] as const;
					const expected = await Promise.all(modes.map((mode) => pool.query(SQL, [2], { mode })));
					const got = await runTest(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						return yield* Effect.all(modes.map((mode) => client.query(SQL, [2], { mode: mode as 'array' })));
					}));
					for (let i = 0; i < modes.length; i++) {
						const e = expected[i] as unknown as { rows?: unknown };
						if (modes[i] === 'wire') {
							expect(Buffer.concat(got[i] as unknown as Uint8Array[])).toEqual(
								Buffer.concat(e as unknown as Uint8Array[]),
							);
						} else expect(got[i]).toEqual(e as never);
					}
				} finally {
					await pool.end();
				}
			});

			test('a shape decodes typed values, and a reused name skips the parse step on its second run', async () => {
				const [first, second] = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const run = client.query('select id, n8 from t where id = $1', [1], {
							shape: { id: 'int4', n8: 'int8' },
							name: 'effect_query_shape',
							debug: true,
						});
						return [yield* run, yield* run];
					}),
					{ maxConnections: 1 },
				);
				expect(first.rows).toEqual([{ id: 1, n8: 9007199254740993n }]);
				expect(first.debug?.reusedPreparedStatement).toBe(false);
				expect(second.debug?.reusedPreparedStatement).toBe(true);
			});

			test("inside withTransaction the query sees the transaction's uncommitted rows", async () => {
				const rows = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(Effect.gen(function*() {
						yield* client`create temp table effect_query_tx (id int) on commit drop`;
						yield* client`insert into effect_query_tx values (1)`;
						return (yield* client.query('select id from effect_query_tx', [], { mode: 'object' })).rows;
					}));
				}));
				expect(rows).toEqual([{ id: 1 }]);
			});

			// The timed-out pg_sleep isn't canceled: it runs to the end, and `select 9` waits behind it on the one connection
			test('errors are SqlErrors, and Effect.timeout returns at once', async () => {
				const result = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const failed = yield* Effect.exit(client.query('select 1 / 0'));
						const t0 = Date.now();
						const timedOut = yield* Effect.exit(client.query('select pg_sleep(5)').pipe(Effect.timeout('100 millis')));
						const elapsed = Date.now() - t0;
						const next = (yield* client.query('select 9')).rows;
						return { failed, timedOut, elapsed, next };
					}),
					{ maxConnections: 1 },
				);
				const reason = Exit.isFailure(result.failed)
					? (result.failed.cause.reasons.find(Cause.isFailReason)?.error as { reason: { _tag: string } } | undefined)
						?.reason._tag
					: undefined;
				expect(reason).toBe('UnknownError');
				expect(Exit.isFailure(result.timedOut)).toBe(true);
				expect(result.elapsed).toBeLessThan(2000);
				expect(result.next).toEqual([[9]]);
			}, 10000);

			// As in query/query-shape-compat.test.ts: a shape that disagrees with the column (drizzle's schema in code vs the
			// database) reads the real type, and fails when the declared JS type can't hold the value.
			test('a shape that disagrees with the column reads the real type', async () => {
				const [res1, res2] = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const res1 = yield* client.query('select 5000000000::int8 as v', [], { shape: { v: 'int4' } });
					const res2 = yield* Effect.exit(
						client.query('select 9007199254740993::int8 as v', [], { shape: { v: 'int4' } }),
					);
					return [res1, res2] as const;
				}));

				expect(res1.rows).toEqual([{ v: 5000000000 }]);
				expect(Exit.isFailure(res2)).toBe(true);
			});

			// One connection, so the named statement is the one cached before the DDL
			test('a named statement with a shape still works after DDL changes its result type', async () => {
				const T = `effect_shape_ddl_${process.pid}`;
				const got = await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.query(`drop table if exists ${T}`);
						yield* client.query(`create table ${T} (v varchar(10))`);
						yield* client.query(`insert into ${T} values ('a')`);
						const run = Effect.exit(
							client.query(`select v from ${T}`, [], { name: `${T}_q`, mode: 'object', shape: { v: 'varchar' } }),
						);
						const before = yield* run;
						yield* client.query(`alter table ${T} alter column v type varchar(20)`);
						const after = yield* run;
						yield* client.query(`drop table ${T}`);
						const value = (exit: typeof before) => Exit.isSuccess(exit) ? exit.value.rows[0]!['v'] : 'error';
						return { before: value(before), after: value(after) };
					}),
					{ maxConnections: 1 },
				);
				expect(got).toEqual({ before: 'a', after: 'a' });
			});

			// A declared type wraps its placeholder alone, as on the async entry point (see `declared params` there)
			test('a declared array param can be subscripted and sliced', async () => {
				const got = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.query('select $1[2] as a, $1[2:3] as b', [[10, 20, 30]], {
						paramTypes: ['int4[]'],
						mode: 'object',
					});
				}));
				expect(got.rows).toEqual([{ a: 20, b: [20, 30] }]);
			});

			// The byte type of Deno, Workers and browsers: a Uint8Array that is not a Buffer must reach a bytea as those bytes.
			// @effect/sql-pg sends it as bytea; it must not be the JSON text of an object.
			test('a Uint8Array param is bytea, through client.query and an effect/sql statement', async () => {
				const bytes = new Uint8Array([0xab, 0xcd, 0x00, 0x01]);
				const got = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const viaQuery = yield* client.query('select $1::bytea as a', [bytes], { mode: 'object' });
					const [viaStatement] = yield* client<{ a: Uint8Array }>`select ${bytes}::bytea as a`;
					return { viaQuery: [...(viaQuery.rows[0]!.a as Uint8Array)], viaStatement: [...viaStatement!.a] };
				}));
				expect(got).toEqual({ viaQuery: [0xab, 0xcd, 0x00, 0x01], viaStatement: [0xab, 0xcd, 0x00, 0x01] });
			});
		});
	});

	suite.describe('spans', () => {
		// The client's own spans (client.query, bulk calls, COPY): what they cost per query. Requires `bun run test:setup`.
		//
		// Effect.withSpan captures a stack trace for the span unless told not to: it sets Error.stackTraceLimit and builds
		// an Error on every call, about 6 µs per query, and the frame it records is inside this client, not the caller's
		// code. Effect's own SqlClient statements don't capture one either. Without a tracer installed nothing reads the
		// span, so the client doesn't create one at all.
		// How many times `run` captured a stack for a span: each capture sets Error.stackTraceLimit
		const { describe, expect, runTest, test } = suite;
		const stackCaptures = async (run: () => Promise<unknown>): Promise<number> => {
			const descriptor = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')!;
			let value = Error.stackTraceLimit;
			let sets = 0;
			Object.defineProperty(Error, 'stackTraceLimit', {
				configurable: true,
				get: () => value,
				set: (v: number) => {
					sets++;
					value = v;
				},
			});
			try {
				await run();
			} finally {
				Object.defineProperty(Error, 'stackTraceLimit', descriptor);
				Error.stackTraceLimit = value;
			}
			return sets;
		};

		const recordingTracer = () => {
			const spans: Tracer.NativeSpan[] = [];
			const tracer = Tracer.make({
				span(options) {
					const span = new Tracer.NativeSpan(options);
					spans.push(span);
					return span;
				},
			});
			return { spans, tracer };
		};

		const queries = (n: number) =>
			Effect.gen(function*() {
				const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
				yield* client.query('select 1'); // connect before counting
				return Effect.gen(function*() {
					for (let i = 0; i < n; i++) yield* client.query('select $1::int4', [i]);
				});
			});

		describe('DrizzlePostgresClient spans', () => {
			test('client.query captures no stack trace, with or without a tracer', async () => {
				const { tracer } = recordingTracer();
				for (const withTracer of [false, true]) {
					const sets = await runTest(
						Effect.gen(function*() {
							const run = yield* queries(20);
							const services = yield* Effect.context<never>();
							return yield* Effect.promise(() =>
								stackCaptures(() =>
									Effect.runPromiseWith(services)(withTracer ? run.pipe(Effect.withTracer(tracer)) : run)
								)
							);
						}),
					);
					expect({ withTracer, sets }).toEqual({ withTracer, sets: 0 });
				}
			});

			test('with a tracer installed, client.query still gets its span and attributes', async () => {
				const { spans, tracer } = recordingTracer();
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.query('select $1::int4 as n', [7]);
					}).pipe(Effect.withTracer(tracer)),
				);
				const query = spans.filter((s) => s.attributes.get('effect.sql.method') === 'execute');
				expect(query).toHaveLength(1);
				expect(query[0]!.kind).toBe('client');
				expect(query[0]!.name).toBe(query[0]!.attributes.get('db.namespace'));
				expect(query[0]!.attributes.get('db.query.text')).toBe('select $1::int4 as n');
				expect(query[0]!.attributes.get('db.system.name')).toBe('postgresql');
			});

			test('with metrics, the span carries the query timings', async () => {
				const { spans, tracer } = recordingTracer();
				await runTest(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						yield* client.query('select 1');
					}).pipe(Effect.withTracer(tracer)),
					{ metrics: true },
				);
				const query = spans.find((s) => s.attributes.get('effect.sql.method') === 'execute')!;
				expect([...query.attributes.keys()].some((key) => key.startsWith('postgres.'))).toBe(true);
			});
		});
	});

	suite.describe('stream', () => {
		// sql.stream in the Effect entry point: one held connection, socket backpressure, and cancel on early close.
		// PostgreSQL returns rows one by one when generate_series is in the select list.
		// In FROM, it stores every row before it returns the first one.
		const { describe, expect, runTest, test, testPool } = suite;
		const BIG = "select generate_series(1, 10000000) as g, repeat('x', 100) as pad";

		const activity = async (applicationName: string): Promise<{ state: string; wait: string | null }[]> => {
			const pool = testPool();
			try {
				const r = await pool.query('select state, wait_event from pg_stat_activity where application_name = $1', [
					applicationName,
				], { mode: 'object' });
				return (r.rows as unknown as Record<string, unknown>[]).map((row) => ({
					state: row.state as string,
					wait: row.wait_event as string | null,
				}));
			} finally {
				await pool.end();
			}
		};

		describe('sql.stream', () => {
			test('a consumer that stops pulling makes the server wait to write, so rows are not buffered', async () => {
				const applicationName = `effect_stream_bp_${process.pid}`;
				let seen: { state: string; wait: string | null }[] = [];
				await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						let n = 0;
						yield* sql.unsafe(BIG).stream.pipe(
							Stream.tap(() => (++n === 1
								? Effect.sleep('500 millis').pipe(Effect.andThen(Effect.promise(async () => {
									seen = await activity(applicationName);
								})))
								: Effect.void)
							),
							Stream.take(2),
							Stream.runDrain,
						);
					}),
					{ applicationName },
				);
				expect(seen).toContainEqual({ state: 'active', wait: 'ClientWrite' });
			}, 10000);

			test(
				'taking the first 10 rows of a large result ends the query on the server quickly, and the pool serves the next statement',
				async () => {
					const applicationName = `effect_stream_take_${process.pid}`;
					const result = await runTest(
						Effect.gen(function*() {
							const sql = yield* SqlClient;
							const rows = yield* Stream.runCollect(Stream.take(sql.unsafe(BIG).stream, 10));
							let active = 1;
							for (let i = 0; i < 40 && active > 0; i++) {
								yield* Effect.sleep('50 millis');
								const now = yield* Effect.promise(() => activity(applicationName));
								active = now.filter((a) => a.state === 'active').length;
							}
							const [next] = yield* sql<{ n: number }>`select 5 as n`;
							return { count: rows.length, active, next };
						}),
						{ applicationName, maxConnections: 1 },
					);
					expect(result).toEqual({ count: 10, active: 0, next: { n: 5 } });
				},
				10000,
			);

			test('transformResultNames applies to streamed rows', async () => {
				const rows = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						return yield* Stream.runCollect(sql`select g as row_number from generate_series(1, 3) g`.stream);
					}),
					{ transformResultNames: Str.snakeToCamel },
				);
				expect(rows).toEqual([{ rowNumber: 1 }, { rowNumber: 2 }, { rowNumber: 3 }]);
			});

			test('inside a transaction the stream runs on the transaction connection', async () => {
				const rows = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						return yield* sql.withTransaction(Effect.gen(function*() {
							yield* sql`create temp table effect_stream_tx (id int) on commit drop`;
							yield* sql`insert into effect_stream_tx values (1), (2)`;
							return yield* Stream.runCollect(sql`select id from effect_stream_tx order by id`.stream);
						}));
					}),
					{ maxConnections: 1 },
				);
				expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
			});
		});
	});

	suite.describe('transactions', () => {
		// Transactions in the Effect entry point, checked through the rows that end up in the database.
		const { afterAll, beforeEach, caught, describe, expect, runTest, test, testPool } = suite;

		const T = `effect_tx_${process.pid}`;
		const ids = async (): Promise<number[]> => {
			const pool = testPool();
			try {
				return (await pool.query(`select id from ${T} order by id`)).rows.map((r) => (r as unknown as number[])[0]!);
			} finally {
				await pool.end();
			}
		};
		const insert = (id: number) =>
			Effect.gen(function*() {
				yield* (yield* SqlClient).unsafe(`insert into ${T} values (${id})`);
			});

		beforeEach(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.query(`create table ${T} (id int primary key)`);
			await pool.end();
		});
		afterAll(async () => {
			const pool = testPool();
			await pool.query(`drop table if exists ${T}`);
			await pool.end();
		});

		describe('withTransaction', () => {
			test('commits on success', async () => {
				await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(Effect.andThen(insert(1), insert(2)));
				}));
				expect(await ids()).toEqual([1, 2]);
			});

			test('rolls back on failure', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(Effect.andThen(insert(1), Effect.fail('boom')));
				})));
				expect(Exit.isFailure(exit)).toBe(true);
				expect(await ids()).toEqual([]);
			});

			test('a failing nested transaction rolls back only its savepoint', async () => {
				await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(Effect.gen(function*() {
						yield* insert(1);
						yield* sql.withTransaction(Effect.andThen(insert(2), Effect.fail('inner'))).pipe(Effect.ignore);
						yield* insert(3);
					}));
				}));
				expect(await ids()).toEqual([1, 3]);
			});

			test('an interrupt rolls the transaction back', async () => {
				await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const fiber = yield* Effect.forkChild(sql.withTransaction(Effect.andThen(insert(1), Effect.never)));
					yield* Effect.sleep('200 millis');
					yield* Fiber.interrupt(fiber);
				}));
				expect(await ids()).toEqual([]);
			});

			// Nested transactions started at the same time are savepoints, which Postgres nests in the order they are created:
			// releasing or rolling back to the first one also ends every savepoint made after it. Effect's own SqlClient runs
			// them one at a time.
			test('concurrent nested transactions both commit their work', async () => {
				await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(
						Effect.all([sql.withTransaction(insert(1)), sql.withTransaction(insert(2))], { concurrency: 'unbounded' }),
					);
				}));
				expect(await ids()).toEqual([1, 2]);
			});

			test("a failing concurrent nested transaction rolls back only its own work, not a sibling's that already committed", async () => {
				const outcome = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql.withTransaction(Effect.all([
						sql.withTransaction(
							insert(1).pipe(Effect.andThen(Effect.sleep('50 millis')), Effect.andThen(Effect.fail('a fails'))),
						).pipe(Effect.result),
						sql.withTransaction(Effect.sleep('10 millis').pipe(Effect.andThen(insert(2)))).pipe(Effect.result),
					], { concurrency: 'unbounded' }));
				}));
				expect(outcome.map(Result.isSuccess)).toEqual([false, true]);
				expect(await ids()).toEqual([2]);
			});

			// Fiber.interrupt returns when the fiber has ended, finalizers included. A transaction ends with its rollback, so
			// by then the rows it locked are free. The finalizer delays the end, so a rollback that runs after the fiber is gone
			// still holds the lock.
			test('an interrupt returns once the transaction has rolled back', async () => {
				const other = testPool();
				const { client, release } = await other.connect();
				try {
					await client.query(`set lock_timeout = '50ms'`);
					const result = await runTest(Effect.gen(function*() {
						const sql = yield* SqlClient;
						let finalized = false;
						const fiber = yield* Effect.forkChild(sql.withTransaction(
							insert(1).pipe(
								Effect.andThen(Effect.never),
								Effect.ensuring(Effect.andThen(Effect.sleep('200 millis'), Effect.sync(() => (finalized = true)))),
							),
						));
						yield* Effect.sleep('100 millis');
						yield* Fiber.interrupt(fiber);
						// the same id from another connection: waits for the transaction's lock if it still holds it
						const sameRow = yield* Effect.exit(Effect.tryPromise({
							try: () => client.query(`insert into ${T} values (1)`),
							catch: (e) => `failed with ${(e as { code?: string }).code ?? String(e)}`, // 55P03: the row is still locked
						}));
						return { finalized, sameRow: Exit.isSuccess(sameRow) ? 'inserted' : Cause.squash(sameRow.cause) };
					}));
					expect(result).toEqual({ finalized: true, sameRow: 'inserted' });
				} finally {
					release();
					await other.end();
				}
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6731
			test('afterCommit callbacks run once the transaction commits, and not when it rolls back', async () => {
				const ran = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const ran: string[] = [];
					yield* sql.withTransaction(Effect.gen(function*() {
						yield* insert(1);
						yield* sql.afterCommit(Effect.sync(() => ran.push('committed')));
						yield* Effect.exit(sql.withTransaction(Effect.andThen(
							sql.afterCommit(Effect.sync(() => ran.push('rolled back savepoint'))),
							Effect.fail('boom'),
						)));
						ran.push('body');
					}));
					yield* Effect.exit(sql.withTransaction(Effect.andThen(
						sql.afterCommit(Effect.sync(() => ran.push('rolled back'))),
						Effect.fail('boom'),
					)));
					return ran;
				}));
				expect(ran).toEqual(['body', 'committed']);
				expect(await ids()).toEqual([1]);
			});

			test('Reactivity invalidations in a transaction wait for its COMMIT', async () => {
				const seen = await runTest(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const reactivity = yield* Reactivity.Reactivity;
						const seen: string[] = [];
						const registration = reactivity.registerUnsafe(['k'], () => seen.push('invalidated'));
						yield* sql.withTransaction(Effect.gen(function*() {
							yield* Reactivity.mutation(insert(1), ['k']);
							seen.push('body');
						}));
						registration();
						return seen;
					}).pipe(Effect.provide(Reactivity.layer)),
				);
				expect(seen).toEqual(['body', 'invalidated']);
			});

			test('a fiber forked in a transaction fails its statements once the transaction has ended', async () => {
				const exit = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const later = yield* Deferred.make<void>();
					const fiber = yield* sql.withTransaction(
						Effect.forkDetach(Effect.andThen(Deferred.await(later), sql`select 1`)),
					);
					yield* Deferred.succeed(later, undefined);
					return yield* Fiber.await(fiber);
				}));
				expect(Exit.isFailure(exit)).toBe(true);
				const failure = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason) : undefined;
				expect(String((failure?.error as Error | undefined)?.message)).toMatch(/transaction has already ended/);
			});

			test('concurrent nested transactions run one at a time, each in its own savepoint', async () => {
				const exits = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql.withTransaction(Effect.all([
						Effect.exit(sql.withTransaction(Effect.andThen(insert(1), Effect.sleep('20 millis')))),
						Effect.exit(sql.withTransaction(Effect.andThen(insert(2), Effect.fail('boom')))),
						Effect.exit(sql.withTransaction(insert(3))),
					], { concurrency: 'unbounded' }));
				}));
				expect(exits.map(Exit.isSuccess)).toEqual([true, false, true]);
				expect(await ids()).toEqual([1, 3]);
			});

			test('a transaction that is already aborted fails at COMMIT', async () => {
				const exit = await runTest(Effect.exit(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(Effect.gen(function*() {
						yield* insert(1);
						yield* sql`select 1 / 0`.pipe(Effect.ignore);
					}));
				})));
				expect(Exit.isFailure(exit)).toBe(true);
				const failure = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason) : undefined;
				expect(String((failure?.error as Error | undefined)?.message)).toMatch(/COMMIT rolled back/);
				expect(await ids()).toEqual([]);
			});

			test("concurrent statements in one transaction run on one backend and see each other's writes", async () => {
				const result = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql.withTransaction(Effect.gen(function*() {
						yield* insert(1);
						return yield* Effect.all(
							Array.from(
								{ length: 5 },
								() =>
									sql<{ pid: number; n: number }>`select pg_backend_pid() as pid, count(*)::int as n from ${sql(T)}`,
							),
							{ concurrency: 'unbounded' },
						);
					}));
				}));
				const rows = result.map((r) => r[0]!);
				expect(new Set(rows.map((r) => r.pid)).size).toBe(1);
				expect(rows.every((r) => r.n === 1)).toBe(true);
			});
		});

		describe('DrizzlePostgresClient.withTransaction options', () => {
			const settings = Effect.gen(function*() {
				const sql = yield* SqlClient;
				const [row] = yield* sql<{ isolation: string; readOnly: string; deferrable: string }>`select
	      current_setting('transaction_isolation') as isolation,
	      current_setting('transaction_read_only') as "readOnly",
	      current_setting('transaction_deferrable') as deferrable`;
				return row!;
			});

			test('isolation, readOnly and deferrable change the server settings of the outermost transaction', async () => {
				const got = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(settings, {
						isolation: 'serializable',
						readOnly: true,
						deferrable: true,
					});
				}));
				expect(got).toEqual({ isolation: 'serializable', readOnly: 'on', deferrable: 'on' });
			});

			test('the string form sets the modes it names, as the async transaction(options, fn) takes them', async () => {
				const got = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(settings, 'isolation level repeatable read read only');
				}));
				expect(got).toEqual({ isolation: 'repeatable read', readOnly: 'on', deferrable: 'off' });
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6731
			test("a BeginTransaction the caller provides opens the transaction, as in SqlClient's own withTransaction", async () => {
				const got = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql.withTransaction(settings).pipe(
						Effect.provideService(BeginTransaction, 'begin isolation level serializable read only'),
					);
				}));
				expect(got).toEqual({ isolation: 'serializable', readOnly: 'on', deferrable: 'off' });
			});

			test('snapshot runs the transaction on an exported snapshot', async () => {
				const T = `effect_snapshot_${process.pid}`;
				const pool = testPool();
				const exporter = await pool.acquire();
				try {
					await pool.query(`create table ${T} (id int)`);
					await exporter.execute('begin isolation level repeatable read');
					const { rows } = await exporter.execute('select pg_export_snapshot() as s', [], { mode: 'object' });
					const snapshot = (rows[0] as { s: string }).s;
					await pool.query(`insert into ${T} values (1)`);
					const counts = await runTest(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const sql = yield* SqlClient;
						const count = Effect.map(
							sql<{ n: number }>`select count(*)::int as n from ${sql(T)}`,
							(r) => r[0]!.n,
						);
						return [
							yield* client.withTransaction(count, { isolation: 'repeatable read', snapshot }),
							yield* count,
						];
					}));
					// the row was inserted after the snapshot was taken
					expect(counts).toEqual([0, 1]);
				} finally {
					await exporter.execute('commit').catch(() => {});
					pool.release(exporter);
					await pool.query(`drop table if exists ${T}`);
					await pool.end();
				}
			});

			test('an unknown isolation level fails, naming it, and opens no transaction', async () => {
				const e = await caught(() =>
					runTest(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						return yield* client.withTransaction(settings, { isolation: 'chaos' as never });
					}))
				);
				expect(String(e)).toMatch(/the isolation level "chaos" is unknown/);
				// the client works on: nothing was left open
				const after = await runTest(Effect.gen(function*() {
					const sql = yield* SqlClient;
					return yield* sql<{ n: number }>`select 1 as n`;
				}));
				expect(after).toEqual([{ n: 1 }]);
			});

			test('a nested call takes no settings: given any, it dies; without, it runs in the outer settings', async () => {
				const e = await caught(() =>
					runTest(Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						return yield* client.withTransaction(
							client.withTransaction(settings, { isolation: 'serializable', readOnly: true }),
							{ isolation: 'repeatable read' },
						);
					}))
				);
				expect(String(e)).toMatch(/nested transaction runs in a savepoint, which takes no transaction settings/);
				const got = await runTest(Effect.gen(function*() {
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					return yield* client.withTransaction(
						client.withTransaction(settings, { isolation: undefined }),
						{ isolation: 'repeatable read' },
					);
				}));
				expect(got).toEqual({ isolation: 'repeatable read', readOnly: 'off', deferrable: 'off' });
			});
		});
	});
}

/** Waits until no statement of `applicationName` is active on the server: a CancelRequest reaches it after the
 *  interrupt has returned, later through a proxy. */
const untilCanceled = async (pool: Pool, applicationName: string) => {
	for (let i = 0; i < 100; i++) {
		const { rows } = await pool.query(
			"select count(*)::int from pg_stat_activity where application_name = $1 and state = 'active'",
			[applicationName],
		);
		if ((rows[0] as number[])[0] === 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	return false;
};

/** Runs the shared Effect tests on `driver`, then its own tests */
export function runEffectTests(driver: EffectDriver, { runner, skipTests, addTests }: EffectSuiteOptions): void {
	const suite = effectSuiteFor(driver, runner, skipTests);
	if (driver.setup) runner.beforeAll(() => driver.setup!(), 120_000);
	if (driver.teardown) runner.afterAll(() => driver.teardown!(), 120_000);
	tests(suite);
	// the driver's own tests are never skipped
	addTests?.(effectSuiteFor(driver, runner));
	suite.checkSkips();
}
