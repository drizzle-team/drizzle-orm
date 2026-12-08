// DrizzlePostgresClient.batch and DrizzlePostgresClient.pipeline with ordinary sql statements inside.
import { afterAll, beforeEach, describe, expect, expectTypeOf, test } from 'bun:test';
import { Effect, Exit } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import { DrizzlePostgresClient } from '../../src/effect/index.ts';
import type { QueryResult } from '../../src/types.ts';
import { testPool } from '../helpers/db.ts';
import { runTest } from '../helpers/effect.ts';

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
const backendPid = Effect.gen(function*() {
	const sql = yield* SqlClient;
	const [row] = yield* sql<{ pid: number }>`select pg_backend_pid() as pid`;
	return row!.pid;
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

	test('batch and pipeline take Statements and `query` Effects', async () => {
		await runTest(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			// @ts-expect-error - an Effect that is neither a Statement nor a `query`
			const _ = () => client.batch([insert(1)]);
			// @ts-expect-error - pipeline takes the same items
			const __ = () => client.pipeline([insert(1)]);
			// still a SqlClient.batch
			const sql = yield* SqlClient;
			const ___: typeof sql.batch = client.batch;
		}));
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
		expectTypeOf(piped).toEqualTypeOf<QueryResult<unknown[]>>();
		expect(rows).toEqual([]);
		expect(result).toMatchObject({ rows: [{ id: 2 }], rowCount: 1, command: 'INSERT' });
		expect(piped.rows).toEqual([[1]]);
		expect(await ids()).toEqual([1, 2]);
	});

	test('an empty batch returns [] without a transaction', async () => {
		const res = await runTest(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			return yield* client.batch([]);
		}));
		expect(res).toEqual([]);
	});
});

describe('pipeline', () => {
	const pidStatement = (client: DrizzlePostgresClient.DrizzlePostgresClient) =>
		client<{ pid: number }>`select pg_backend_pid() as pid`;

	test('all statements run on one backend', async () => {
		const results = await runTest(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			return yield* client.pipeline(Array.from({ length: 8 }, () => pidStatement(client)));
		}));
		expect(new Set(results.map((rows) => rows[0]!.pid)).size).toBe(1);
	});

	test('a failed statement does not undo the others', async () => {
		const exit = await runTest(Effect.exit(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			return yield* client.pipeline([
				insertStatement(client, 1),
				insertStatement(client, 2),
				insertStatement(client, 1),
				// still running when the statement before it fails
				client`insert into ${client(T)} select ${3} from pg_sleep(0.3)`,
			]);
		})));
		expect(Exit.isFailure(exit)).toBe(true);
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
		expectTypeOf(a).toEqualTypeOf<ReadonlyArray<{ a: number }>>();
		expectTypeOf(b).toEqualTypeOf<ReadonlyArray<{ b: string }>>();
		expect([a, b]).toEqual([[{ a: 1 }], [{ b: 'x' }]]);
	});

	test('nested inside withTransaction it uses the transaction connection', async () => {
		const result = await runTest(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			return yield* client.withTransaction(Effect.gen(function*() {
				const txPid = yield* backendPid;
				const [pid] = yield* client.pipeline([pidStatement(client), insertStatement(client, 1)]);
				return { txPid, pid: pid[0]!.pid };
			}));
		}));
		expect(result.pid).toBe(result.txPid);
		expect(await ids()).toEqual([1]);
	});

	test('an empty pipeline returns []', async () => {
		const res = await runTest(Effect.gen(function*() {
			const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
			return yield* client.pipeline([]);
		}));
		expect(res).toEqual([]);
	});
});
