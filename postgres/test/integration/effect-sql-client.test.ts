// Effect's SqlClient, as every @drizzle-team/postgres Effect client is one: the same tests on DrizzlePostgresClient
// over node's TCP transport, DrizzleAuroraClient over the Data API's fake, and the HTTP services over the gateway
// protocol's fake, a live gateway (PG_HTTP_GATEWAY_URL and PG_CONNECTION_STRING, from `bash compose/dockers.sh up
// postgres postgres-http-gateway`) and Neon HTTP (NEON_HTTP_URL). Each client says what it can do: the HTTP ones hold
// no session, so they run no transactions written as code.
import { afterAll, describe, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Fiber, type Layer, Redacted, Schema, Stream, String as Str, Tracer } from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Migrator from 'effect/sql/Migrator';
import { SqlClient } from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { DrizzleAuroraClient } from '../../src/effect/aurora.ts';
import { DrizzlePostgresHttpClient } from '../../src/effect/http.ts';
import { DrizzlePostgresClient } from '../../src/effect/index.ts';
import { DrizzlePostgresNeonHttpClient } from '../../src/effect/neon-http.ts';
import type { ClientSettings } from '../../src/effect/shared.ts';
import type { QueryResult } from '../../src/types.ts';
import { LOCAL_CONFIG } from '../helpers/db.ts';
import { testClientConfig } from '../helpers/effect.ts';
import { fakeDataApi, fakeGateway } from '../helpers/fakes.ts';
import { neonHttpConfig } from '../helpers/neon.ts';

interface Backend {
	readonly name: string;
	readonly layer: (settings?: ClientSettings) => Layer.Layer<SqlClient, unknown>;
	/** The `driver` of its spans */
	readonly driver: string;
	/** Whether it runs transactions written as code: `withTransaction`, `reserve` and `afterCommit` */
	readonly transactions: boolean;
	/** Its service's `query`, given options in place of the params, and the placeholder of its first param there: the
	 *  Data API names them */
	readonly firstParam: '$1' | ':p1';
	readonly query: (
		sql: string,
		options: { params?: readonly unknown[]; mode: 'object' },
	) => Effect.Effect<QueryResult<unknown>, SqlError, SqlClient>;
}

/** `query` of the service `tag` provides */
const queryOf = (tag: unknown): Backend['query'] => (sql, options) =>
	Effect.flatMap(
		Effect.service(tag as typeof DrizzlePostgresClient.DrizzlePostgresClient),
		(client) => client.query(sql, options),
	) as never;

const dataApi = fakeDataApi(LOCAL_CONFIG);
afterAll(() => dataApi.end());

/** fetch to the live gateway, which picks its upstream database from this header */
const gatewayUpstream = (): typeof fetch =>
	((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		headers.set('Neon-Connection-String', process.env.PG_CONNECTION_STRING!);
		return fetch(input, { ...init, headers });
	}) as typeof fetch;

const backends: Backend[] = [
	{
		name: 'DrizzlePostgresClient',
		layer: (settings) => DrizzlePostgresClient.layer(testClientConfig(settings)),
		driver: 'drizzle-postgres',
		query: queryOf(DrizzlePostgresClient.DrizzlePostgresClient),
		firstParam: '$1',
		transactions: true,
	},
	{
		name: 'DrizzleAuroraClient over the Data API fake',
		layer: (settings) =>
			DrizzleAuroraClient.layer({
				resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:fake',
				secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fake',
				credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
				endpoint: 'https://rds-data.test',
				fetch: dataApi,
				...settings,
			}),
		driver: 'drizzle-postgres-aurora',
		query: queryOf(DrizzleAuroraClient.DrizzleAuroraClient),
		firstParam: ':p1',
		transactions: true,
	},
	{
		name: 'DrizzlePostgresHttpClient over the gateway protocol',
		layer: (settings) =>
			DrizzlePostgresHttpClient.layer({
				url: 'https://gateway.test/query',
				fetch: fakeGateway(LOCAL_CONFIG),
				...settings,
			}),
		driver: 'drizzle-postgres-http',
		query: queryOf(DrizzlePostgresHttpClient.DrizzlePostgresHttpClient),
		firstParam: '$1',
		transactions: false,
	},
];
if (process.env.PG_HTTP_GATEWAY_URL && process.env.PG_CONNECTION_STRING) {
	backends.push({
		name: 'DrizzlePostgresHttpClient over a live gateway',
		layer: (settings) =>
			DrizzlePostgresHttpClient.layer({ url: process.env.PG_HTTP_GATEWAY_URL!, fetch: gatewayUpstream(), ...settings }),
		driver: 'drizzle-postgres-http',
		query: queryOf(DrizzlePostgresHttpClient.DrizzlePostgresHttpClient),
		firstParam: '$1',
		transactions: false,
	});
}
if (process.env.NEON_HTTP_URL) {
	backends.push({
		name: 'DrizzlePostgresNeonHttpClient',
		layer: (settings) => {
			const { url, ...rest } = neonHttpConfig(process.env.NEON_HTTP_URL!);
			return DrizzlePostgresNeonHttpClient.layer({ url: Redacted.make(url), ...rest, ...settings });
		},
		driver: 'drizzle-postgres-neon-http',
		query: queryOf(DrizzlePostgresNeonHttpClient.DrizzlePostgresNeonHttpClient),
		firstParam: '$1',
		transactions: false,
	});
}

const TIMEOUT = 20000;

describe.each(backends.map((b) => [b.name, b] as const))('SqlClient: %s', (_name, backend) => {
	const T = `effect_sqlc_${backend.driver.replaceAll('-', '_')}_${process.pid}`;
	const run = <A, E>(effect: Effect.Effect<A, E, SqlClient>, settings?: ClientSettings) =>
		Effect.runPromise(Effect.provide(effect, backend.layer(settings)));
	const exec = (text: string) => run(Effect.flatMap(Effect.service(SqlClient), (sql) => sql.unsafe(text)));
	const reset = async () => {
		await exec(`drop table if exists ${T}`);
		await exec(`create table ${T} (id int primary key, first_name text)`);
	};
	const ids = () =>
		run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			return (yield* sql<{ id: number }>`select id from ${sql(T)} order by id`).map((r) => r.id);
		}));
	const insert = (id: number) =>
		Effect.gen(function*() {
			const sql = yield* SqlClient;
			yield* sql`insert into ${sql(T)} (id) values (${id})`;
		});
	afterAll(() => exec(`drop table if exists ${T}`));

	test('Statements run in every form', async () => {
		const out = await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			return {
				rows: yield* sql`select ${1}::int as n, ${'a'}::text as t`,
				values: yield* sql`select 1::int as n, 'b'::text as t`.values,
				raw: ((yield* sql`select 1::int as n`.raw) as { rows: unknown[] }).rows,
				unprepared: yield* sql`select 2::int as n`.unprepared,
				streamed: Array.from(yield* Stream.runCollect(sql`select n::int from generate_series(1, 3) n`.stream)),
				helpers: yield* sql`select n::int from generate_series(1, 4) n where n in ${sql.in([2, 3])} and ${
					sql.and([sql`n > 1`, sql`n < 4`])
				} order by n`,
				batched: yield* sql.batch([sql`select 1::int as n`, sql`select 2::int as m`]),
				driver: sql.driver,
			};
		}));
		expect(out.rows).toEqual([{ n: 1, t: 'a' }]);
		expect(out.values).toEqual([[1, 'b']]);
		expect(out.raw).toEqual([{ n: 1 }]);
		expect(out.unprepared).toEqual([{ n: 2 }]);
		expect(out.streamed).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
		expect(out.helpers).toEqual([{ n: 2 }, { n: 3 }]);
		expect(out.batched).toEqual([[{ n: 1 }], [{ m: 2 }]]);
		expect(out.driver).toBe(backend.driver);
	}, TIMEOUT);

	test('`query` takes its options in place of the params, the params in them as `params`', async () => {
		const rows = await run(Effect.gen(function*() {
			const given = yield* backend.query(`select ${backend.firstParam}::int4 as n`, { params: [5], mode: 'object' });
			const none = yield* backend.query('select 1::int4 as n', { mode: 'object' });
			return [given.rows, none.rows];
		}));
		expect(rows).toEqual([[{ n: 5 }], [{ n: 1 }]]);
	}, TIMEOUT);

	test('$n binds params, and is text in literals, identifiers, comments and dollar quotes', async () => {
		const rows = await run(Effect.flatMap(
			Effect.service(SqlClient),
			(sql) =>
				sql.unsafe(
					`select $1::text as a, '$1' as b, E'\\'$2' as c, $$ $1 $$ as d, 1 as "$1" /* $2 */ -- $2\n, $2::int as e`,
					['x', 2],
				),
		));
		expect(rows).toEqual([{ a: 'x', b: '$1', c: "'$2", d: ' $1 ', $1: 1, e: 2 }]);
	}, TIMEOUT);

	test('the insert and update helpers write rows', async () => {
		await reset();
		const rows = await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			yield* sql`insert into ${sql(T)} ${sql.insert([{ id: 1, first_name: 'a' }, { id: 2, first_name: 'b' }])}`;
			yield* sql`update ${sql(T)} set ${sql.update({ first_name: 'c' })} where id = 2`;
			return yield* sql`select id, first_name from ${sql(T)} order by id`;
		}));
		expect(rows).toEqual([{ id: 1, first_name: 'a' }, { id: 2, first_name: 'c' }]);
	}, TIMEOUT);

	test('the name transforms rename identifiers and result columns, and withoutTransforms drops them', async () => {
		await reset();
		const out = await run(
			Effect.gen(function*() {
				const sql = yield* SqlClient;
				yield* sql`insert into ${sql(T)} ${sql.insert({ id: 1, firstName: 'ada' })}`;
				return {
					read: yield* sql`select ${sql('firstName')} from ${sql(T)} where ${sql('firstName')} = ${'ada'}`,
					raw: yield* sql.withoutTransforms()`select first_name from ${sql(T)}`,
				};
			}),
			{ transformQueryNames: Str.camelToSnake, transformResultNames: Str.snakeToCamel },
		);
		expect(out).toEqual({ read: [{ firstName: 'ada' }], raw: [{ first_name: 'ada' }] });
	}, TIMEOUT);

	test('each statement gets a client span with the database attributes', async () => {
		const spans: Tracer.NativeSpan[] = [];
		const tracer = Tracer.make({
			span(options) {
				const s = new Tracer.NativeSpan(options);
				spans.push(s);
				return s;
			},
		});
		await run(
			Effect.gen(function*() {
				const sql = yield* SqlClient;
				yield* sql`select 1`;
			}).pipe(Effect.withTracer(tracer)),
			{ spanAttributes: { 'app.name': 'test' } },
		);
		const [span] = spans.filter((s) => s.attributes.get('db.query.text') === 'select 1');
		expect(span?.kind).toBe('client');
		expect(span?.attributes.get('db.system.name')).toBe('postgresql');
		expect(span?.attributes.get('driver')).toBe(backend.driver);
		expect(span?.attributes.get('app.name')).toBe('test');
		// the server the client's config names, whether it holds a pool or sends requests
		expect([span?.attributes.get('server.address'), span?.attributes.get('server.port')]).toEqual([
			expect.any(String),
			expect.any(Number),
		]);
	}, TIMEOUT);

	test('database errors are SqlErrors with their reasons', async () => {
		await reset();
		const reason = async (text: string) => {
			const exit = await run(Effect.exit(Effect.flatMap(Effect.service(SqlClient), (sql) => sql.unsafe(text))));
			const failure = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason) : undefined;
			return (failure?.error as SqlError | undefined)?.reason._tag;
		};
		await exec(`insert into ${T} (id) values (1)`);
		expect(await reason(`insert into ${T} (id) values (1)`)).toBe('UniqueViolation');
		expect(await reason('selec 1')).toBe('SqlSyntaxError');
		expect(await reason('select 1 / 0')).toBe('UnknownError');
	}, TIMEOUT);

	test('SqlSchema decodes rows with a Schema', async () => {
		await reset();
		await exec(`insert into ${T} values (1, 'alice'), (2, 'bob'), (3, 'carol')`);
		const rows = await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			const find = SqlSchema.findAll({
				Request: Schema.Number,
				Result: Schema.Struct({ id: Schema.Number, first_name: Schema.String }),
				execute: (maxId) => sql`select id, first_name from ${sql(T)} where id <= ${maxId} order by id`,
			});
			return yield* find(2);
		}));
		expect(rows).toEqual([{ id: 1, first_name: 'alice' }, { id: 2, first_name: 'bob' }]);
	}, TIMEOUT);

	test('a reactive query emits again after a mutation of its key', async () => {
		await reset();
		const counts = await run(
			Effect.gen(function*() {
				const sql = yield* SqlClient;
				const count = Effect.map(sql<{ n: number }>`select count(*)::int as n from ${sql(T)}`, (rows) => rows[0]!.n);
				const collected = yield* Effect.forkChild(Stream.runCollect(Stream.take(sql.reactive([T], count), 2)));
				yield* Effect.sleep('200 millis');
				yield* Reactivity.mutation(insert(1), [T]);
				return Array.from(yield* Fiber.join(collected));
			}).pipe(Effect.timeout('10 seconds'), Effect.provide(Reactivity.layer)),
		);
		expect(counts).toEqual([0, 1]);
	}, TIMEOUT);

	if (backend.transactions) {
		test('withTransaction commits, rolls back, and rolls a failing nested one back to its savepoint', async () => {
			await reset();
			await run(Effect.gen(function*() {
				const sql = yield* SqlClient;
				yield* sql.withTransaction(insert(1));
				yield* sql.withTransaction(Effect.andThen(insert(2), Effect.fail('boom'))).pipe(Effect.ignore);
				yield* sql.withTransaction(Effect.gen(function*() {
					yield* insert(3);
					yield* sql.withTransaction(Effect.andThen(insert(4), Effect.fail('inner'))).pipe(Effect.ignore);
					yield* insert(5);
				}));
			}));
			expect(await ids()).toEqual([1, 3, 5]);
		}, TIMEOUT);

		test('afterCommit runs once the transaction commits, and not when it rolls back', async () => {
			await reset();
			const ran = await run(Effect.gen(function*() {
				const sql = yield* SqlClient;
				const ran: string[] = [];
				yield* sql.withTransaction(Effect.andThen(
					sql.afterCommit(Effect.sync(() => ran.push('committed'))),
					Effect.sync(() => ran.push('body')),
				));
				yield* Effect.exit(sql.withTransaction(Effect.andThen(
					sql.afterCommit(Effect.sync(() => ran.push('rolled back'))),
					Effect.fail('boom'),
				)));
				return ran;
			}));
			expect(ran).toEqual(['body', 'committed']);
		}, TIMEOUT);

		test('Migrator applies migrations once', async () => {
			const table = `${T}_migrations`;
			await exec(`drop table if exists ${table}, ${T}_m`);
			try {
				const migrate = Migrator.make({})({
					table,
					loader: Migrator.fromRecord({
						'1_create': Effect.flatMap(Effect.service(SqlClient), (sql) => sql.unsafe(`create table ${T}_m (id int)`)),
					}),
				});
				expect(await run(migrate)).toEqual([[1, 'create']]);
				expect(await run(migrate)).toEqual([]);
			} finally {
				await exec(`drop table if exists ${table}, ${T}_m`);
			}
		}, TIMEOUT);
	} else {
		test('withTransaction and reserve fail without running anything; afterCommit dies', async () => {
			let ran = false;
			const [transaction, reserve, afterCommit] = await run(Effect.gen(function*() {
				const sql = yield* SqlClient;
				return [
					yield* Effect.exit(sql.withTransaction(Effect.sync(() => (ran = true)))),
					yield* Effect.exit(Effect.scoped(sql.reserve)),
					yield* Effect.exit(sql.afterCommit(Effect.sync(() => (ran = true)))),
				] as const;
			}));
			const failure = (exit: Exit.Exit<unknown, unknown>) =>
				Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
			expect((failure(transaction) as SqlError)._tag).toBe('SqlError');
			expect(String(failure(transaction))).toMatch(/withTransaction is not available over HTTP/);
			expect((failure(reserve) as SqlError)._tag).toBe('SqlError');
			expect(String(failure(reserve))).toMatch(/reserve is not available over HTTP/);
			expect(Exit.isFailure(afterCommit) && Cause.hasDies(afterCommit.cause)).toBe(true);
			expect(String(failure(afterCommit))).toMatch(/afterCommit is not available over HTTP/);
			expect(ran).toBe(false);
		}, TIMEOUT);
	}
});
