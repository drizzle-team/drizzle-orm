// @drizzle-team/postgres/effect/aurora offline: the Data API calls that DrizzleAuroraClient's transactions make, with
// an injected fetch. test/integration/effect-aurora.test.ts runs the same client against a Data API.
import { describe, expect, expectTypeOf, test } from 'bun:test';
import { Cause, Deferred, Effect, Exit, Fiber, Redacted, Result } from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { SqlClient } from 'effect/sql/SqlClient';
import * as Statement from 'effect/sql/Statement';
import { DrizzleAuroraClient } from '../../src/effect/aurora.ts';
import { makeCompiler } from '../../src/effect/shared.ts';
import type { QueryResult } from '../../src/types.ts';

const dataApi = () => {
	const calls: Array<{ op: string; sql?: string; transactionId?: string }> = [];
	let next = 0;
	const fetch = (async (url: string, init: RequestInit) => {
		const op = url.split('/').pop()!;
		const body = JSON.parse(init.body as string);
		calls.push({ op, sql: body.sql, transactionId: body.transactionId });
		const json = op === 'BeginTransaction'
			? { transactionId: `TX-${++next}` }
			: op === 'Execute'
			? { columnMetadata: [{ name: 'v', typeName: 'int4' }], records: [[{ longValue: 1 }]] }
			: op === 'BatchExecute'
			? { updateResults: [{ generatedFields: [] }, { generatedFields: [] }] }
			: { transactionStatus: 'done' };
		return new Response(JSON.stringify(json), { status: 200 });
	}) as unknown as typeof globalThis.fetch;
	const layer = DrizzleAuroraClient.layer({
		resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c',
		secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:s',
		credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
		fetch,
	});
	const run = <A, E>(effect: Effect.Effect<A, E, DrizzleAuroraClient.DrizzleAuroraClient | SqlClient>) =>
		Effect.runPromise(Effect.provide(effect, layer));
	return { calls, run };
};

describe('DrizzleAuroraClient transactions', () => {
	test('withTransaction: BeginTransaction, statements with its transactionId, CommitTransaction', async () => {
		const { calls, run } = dataApi();
		await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			yield* sql.withTransaction(Effect.andThen(sql`select 1 as v`, sql`select 2 as v`));
		}));
		expect(calls).toEqual([
			{ op: 'BeginTransaction', sql: undefined, transactionId: undefined },
			{ op: 'Execute', sql: 'select 1 as v', transactionId: 'TX-1' },
			{ op: 'Execute', sql: 'select 2 as v', transactionId: 'TX-1' },
			{ op: 'CommitTransaction', sql: undefined, transactionId: 'TX-1' },
		]);
	});

	test('a failure rolls back, and a nested transaction is a savepoint', async () => {
		const { calls, run } = dataApi();
		await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			yield* sql.withTransaction(Effect.gen(function*() {
				yield* sql.withTransaction(sql`select 1 as v`);
				yield* Effect.fail('stop');
			})).pipe(Effect.ignore);
		}));
		expect(calls.map((c) => [c.op, c.sql ?? null, c.transactionId ?? null])).toEqual([
			['BeginTransaction', null, null],
			['Execute', 'savepoint effect_sql_1', 'TX-1'],
			['Execute', 'select 1 as v', 'TX-1'],
			['Execute', 'release savepoint effect_sql_1', 'TX-1'],
			['RollbackTransaction', null, 'TX-1'],
		]);
	});

	test('transaction settings, query, batchExecute and batch run inside the Data API transaction', async () => {
		const { calls, run } = dataApi();
		const result = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const inTx = yield* client.withTransaction(
				Effect.andThen(
					client.batchExecute('insert into t values (:p1)', [[1], [2]]),
					client.query('select 1 as v', [], { mode: 'object' }),
				),
				{ isolation: 'serializable' },
			);
			const batched = yield* client.batch([client.query('select 1 as v'), client.unsafe('select 1 as v')]);
			return [inTx.rows, batched[0].rows, batched[1]];
		}));
		expect(result).toEqual([[{ v: 1 }], [[1]], [{ v: 1 }]]);
		expect(calls.map((c) => [c.op, c.sql ?? null, c.transactionId ?? null])).toEqual([
			['BeginTransaction', null, null],
			['Execute', 'set transaction isolation level serializable', 'TX-1'],
			['BatchExecute', 'insert into t values (:p1)', 'TX-1'],
			['Execute', 'select 1 as v', 'TX-1'],
			['CommitTransaction', null, 'TX-1'],
			['BeginTransaction', null, null],
			['Execute', 'select 1 as v', 'TX-2'],
			['Execute', 'select 1 as v', 'TX-2'],
			['CommitTransaction', null, 'TX-2'],
		]);
	});

	test('batch takes the transaction settings, as withTransaction does; inside one it dies before its savepoint', async () => {
		const { calls, run } = dataApi();
		const [batched, nested] = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const batched = yield* client.batch([client.query('select 1 as v')], { isolation: 'serializable' });
			const nested = yield* Effect.exit(
				client.withTransaction(client.batch([client.query('select 1 as v')], { readOnly: true })),
			);
			return [batched, nested] as const;
		}));
		expect(batched[0].rows).toEqual([[1]]);
		expect(Exit.isFailure(nested) && String(Cause.squash(nested.cause))).toMatch(/takes no transaction settings/);
		expect(calls.map((c) => [c.op, c.sql ?? null])).toEqual([
			['BeginTransaction', null],
			['Execute', 'set transaction isolation level serializable'],
			['Execute', 'select 1 as v'],
			['CommitTransaction', null],
			['BeginTransaction', null],
			['RollbackTransaction', null],
		]);
	});

	test("a snapshot and the string form set the transaction up as the async client's transaction does", async () => {
		const { calls, run } = dataApi();
		await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			yield* client.withTransaction(client.query('select 1 as v'), {
				isolation: 'repeatable read',
				snapshot: '00000003-0000001B-1',
			});
			yield* client.withTransaction(client.query('select 1 as v'), 'isolation level serializable read only');
		}));
		expect(calls.map((c) => [c.op, c.sql ?? null, c.transactionId ?? null])).toEqual([
			['BeginTransaction', null, null],
			['Execute', 'set transaction isolation level repeatable read', 'TX-1'],
			['Execute', "set transaction snapshot '00000003-0000001B-1'", 'TX-1'],
			['Execute', 'select 1 as v', 'TX-1'],
			['CommitTransaction', null, 'TX-1'],
			['BeginTransaction', null, null],
			['Execute', 'set transaction isolation level serializable read only', 'TX-2'],
			['Execute', 'select 1 as v', 'TX-2'],
			['CommitTransaction', null, 'TX-2'],
		]);
	});

	test('a nested withTransaction takes no settings: given any, it dies before its savepoint', async () => {
		const { calls, run } = dataApi();
		const e = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			return yield* client.withTransaction(client.withTransaction(client.query('select 1 as v'), { readOnly: true }));
		})).catch((err: unknown) => err);
		expect(String(e)).toMatch(/nested transaction runs in a savepoint, which takes no transaction settings/);
		expect(calls.some((c) => c.sql?.startsWith('savepoint'))).toBe(false);
	});

	test('a fiber forked in a transaction fails its statements once the transaction has ended, sending nothing', async () => {
		const { calls, run } = dataApi();
		const exit = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const later = yield* Deferred.make<void>();
			const fiber = yield* client.withTransaction(
				Effect.forkDetach(Effect.andThen(Deferred.await(later), client.query('select 1 as v'))),
			);
			yield* Deferred.succeed(later, undefined);
			return yield* Fiber.await(fiber);
		}));
		expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toMatch(/transaction has already ended/);
		expect(calls.map((c) => c.op)).toEqual(['BeginTransaction', 'CommitTransaction']);
	});

	test('statements outside a transaction carry no transactionId', async () => {
		const { calls, run } = dataApi();
		await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			yield* client.parallel([client.query('select 1 as v'), client.unsafe('select 1 as v')]);
		}));
		expect(calls.map((c) => [c.op, c.transactionId ?? null])).toEqual([['Execute', null], ['Execute', null]]);
	});

	test('batch and parallel take statements in object form; parallel settles each item on its own', async () => {
		const { calls, run } = dataApi();
		const [batched, settled] = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const batched = yield* client.batch([{ sql: 'select 1 as v', mode: 'object' }, client.query('select 1 as v')]);
			const settled = yield* client.parallel([{ sql: 'select 1 as v' }, client.unsafe('select 1 as v')]);
			return [batched, settled] as const;
		}));
		expectTypeOf(batched[0]).toEqualTypeOf<QueryResult<Record<string, unknown>>>();
		expect([batched[0].rows, batched[1].rows]).toEqual([[{ v: 1 }], [[1]]]);
		expect([Result.isSuccess(settled[0]), Result.isSuccess(settled[1])]).toEqual([true, true]);
		expect(calls.filter((c) => c.op === 'Execute').map((c) => c.transactionId ?? null)).toEqual([
			'TX-1',
			'TX-1',
			null,
			null,
		]);
	});

	test('a lazy query of the async client, given anyway, dies before its Execute', async () => {
		const { calls, run } = dataApi();
		const e = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			return yield* client.batch([client.client.query('select 1 as v', [], { mode: 'object' }) as never]);
		})).catch((err: unknown) => err);
		expect(String(e)).toMatch(/batch takes Statements, `query` Effects and statements in object form/);
		expect(calls.some((c) => c.op === 'Execute')).toBe(false);
	});

	test("another client's `query` Effect runs on this client, in its batch's transaction", async () => {
		const { calls, run } = dataApi();
		const otherCalls: string[] = [];
		const other = DrizzleAuroraClient.make({
			resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:other',
			secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:other',
			credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
			fetch: (async (url: string) => {
				otherCalls.push(url);
				return new Response('{}', { status: 500 });
			}) as unknown as typeof globalThis.fetch,
		});
		const [batched, settled] = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const foreign = yield* other.pipe(Effect.provide(Reactivity.layer));
			const query = () => foreign.query('select 1 as v', [], { mode: 'object' });
			return [yield* client.batch([query()]), yield* client.parallel([query()])] as const;
		}));
		expect(batched[0].rows).toEqual([{ v: 1 }]);
		expect(Result.isSuccess(settled[0]!)).toBe(true);
		expect(calls.filter((c) => c.op === 'Execute').map((c) => c.transactionId ?? null)).toEqual(['TX-1', null]);
		expect(otherCalls).toEqual([]);
	});

	test("another SqlClient's Statement runs on this client, its rows transformed as its own client transforms them", async () => {
		const { calls, run } = dataApi();
		const upper = <A extends object>(rows: ReadonlyArray<A>) =>
			rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]))) as never;
		// a constructor with no connection: its Statements run only where a set sends them
		const foreign = Statement.make(Effect.die('no connection'), makeCompiler(), [], upper);
		const [batched, settled] = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			return [
				yield* client.batch([foreign`select ${1} as v`]),
				yield* client.parallel([foreign`select 1 as v`]),
			] as const;
		}));
		expect(batched[0]).toEqual([{ V: 1 }]);
		expect(Result.isSuccess(settled[0]!) && settled[0].success).toEqual([{ V: 1 }]);
		expect(calls.filter((c) => c.op === 'Execute').map((c) => [c.sql, c.transactionId ?? null])).toEqual([
			['select :p1 as v', 'TX-1'],
			['select 1 as v', null],
		]);
	});

	test('parallel dies inside withTransaction, sending nothing', async () => {
		const { calls, run } = dataApi();
		const e = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			return yield* client.withTransaction(client.parallel([{ sql: 'select 1 as v' }]));
		})).catch((err: unknown) => err);
		expect(String(e)).toMatch(/`parallel` is not available in transactions/);
		expect(calls.some((c) => c.op === 'Execute')).toBe(false);
	});
});
