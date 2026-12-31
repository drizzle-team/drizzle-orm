// @drizzle-team/postgres/effect: the shared Effect tests (test/common/effect) on DrizzlePostgresClient over node's TCP
// transport, the node entry's own layer constructors, and every example in src/effect/README.md.
import { describe, expect, test } from 'bun:test';
import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Redacted } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { DrizzlePostgresClient } from '../../src/effect/index.ts';
import { ConnectTimeoutError } from '../../src/index.ts';
import type { ClientConfig, EffectSuite } from '../common/effect/context.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { dropProxy } from '../helpers/drop-proxy.ts';
import { nodeEffectDriver } from '../helpers/effect.ts';

runEffectTests(nodeEffectDriver(), { runner: bunRunner, addTests: nodeEffectLayerTests });

/** The node Effect entry's own layer constructors */
function nodeEffectLayerTests(suite: EffectSuite): void {
	suite.describe('node: layer constructors', () => {
		// The node Effect entry's own layer constructors: from Effect Config, with TLS verification, from an invalid url.
		const { TEST_CONFIG, describe, expect, test, testClientConfig } = suite;
		const run = (text: string) =>
			Effect.gen(function*() {
				return yield* (yield* SqlClient).unsafe(text);
			});

		describe('DrizzlePostgresClient.layerConfig', () => {
			test('reads a Redacted password and Duration timeouts from a ConfigProvider', async () => {
				const provider = ConfigProvider.fromUnknown({
					PGHOST: TEST_CONFIG.host,
					PGPORT: String(TEST_CONFIG.port),
					PGUSER: TEST_CONFIG.user,
					PGPASSWORD: TEST_CONFIG.password,
					PGDATABASE: TEST_CONFIG.database,
					CONNECT_TIMEOUT: '2 seconds',
					IDLE_TIMEOUT: '100 millis',
				});
				const layer = DrizzlePostgresClient.layerConfig({
					host: Config.String('PGHOST'),
					port: Config.Int('PGPORT'),
					username: Config.String('PGUSER'),
					password: Config.Redacted('PGPASSWORD'),
					database: Config.String('PGDATABASE'),
					connectTimeout: Config.Duration('CONNECT_TIMEOUT'),
					idleTimeout: Config.Duration('IDLE_TIMEOUT'),
				}).pipe(Layer.provide(ConfigProvider.layer(provider)));
				const result = await Effect.runPromise(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const [row] = yield* client<{ n: number }>`select 1 as n`;
						const busy = client.pool.size;
						yield* Effect.sleep('400 millis');
						return { row, busy, afterIdle: client.pool.size };
					}).pipe(Effect.provide(layer)),
				);
				expect(result).toEqual({ row: { n: 1 }, busy: 1, afterIdle: 0 });
			});
		});

		describe('ssl', () => {
			// The driver's meanings, as in the async entry point: `true` encrypts without verifying, 'verify-full' verifies
			test("ssl: 'verify-full' verifies the certificate, so the layer refuses the self-signed test server", async () => {
				const exit = await Effect.runPromise(Effect.exit(Effect.provide(
					Effect.flatMap(Effect.service(SqlClient), (sql) => sql`select 1`),
					DrizzlePostgresClient.layer(testClientConfig({ ssl: 'verify-full' })),
				)));
				expect(Exit.isFailure(exit)).toBe(true);
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6709
		describe('codec options on the layer config', () => {
			test('int8, temporal and per-OID types reach the pool the layer creates', async () => {
				const date = 1082;
				const layer = DrizzlePostgresClient.layer(testClientConfig({
					int8: 'string',
					temporal: 'string',
					types: { [date]: (buf) => `date ${buf.toString()}` },
				}));
				const rows = await Effect.runPromise(Effect.provide(
					Effect.gen(function*() {
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						return (yield* client.query(
							"select 5000000000::int8 as n, '2024-01-02 03:04:05'::timestamp as ts, '2024-01-02'::date as d",
							[],
							{ mode: 'object' },
						)).rows;
					}),
					layer,
				));
				expect(rows).toEqual([{ n: '5000000000', ts: '2024-01-02 03:04:05', d: 'date 2024-01-02' }]);
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6709
		describe('connect failures and reconnect', () => {
			// The layer opens no connection: the first statement dials. A failure to connect is a ConnectionError of
			// operation `connect`, whatever the statement was: it never ran, so it is safe to retry.
			const firstStatement = (o: Partial<ClientConfig>, inTransaction = false) =>
				Effect.runPromise(Effect.exit(Effect.provide(
					Effect.flatMap(
						Effect.service(SqlClient),
						(sql) => inTransaction ? sql.withTransaction(sql`select 1`) : sql`select 1`,
					),
					DrizzlePostgresClient.layer(testClientConfig(o)),
				)));
			const sqlErrorOf = (exit: Exit.Exit<unknown, SqlError>): SqlError => {
				if (Exit.isSuccess(exit)) throw new Error('expected the Effect to fail');
				const failure = exit.cause.reasons.find(Cause.isFailReason);
				if (!failure) throw new Error(`expected a failure, got ${Cause.pretty(exit.cause)}`);
				return failure.error;
			};

			test('the layer builds while nothing listens, and the first statement fails with a ConnectionError of operation connect', async () => {
				const built = await Effect.runPromise(Effect.scoped(Effect.as(
					Layer.build(DrizzlePostgresClient.layer(testClientConfig({ host: '127.0.0.1', port: 59999 }))),
					'built',
				)));
				expect(built).toBe('built');
				const err = sqlErrorOf(await firstStatement({ host: '127.0.0.1', port: 59999, reconnect: false }));
				expect(err.reason._tag).toBe('ConnectionError');
				expect(err.reason.operation).toBe('connect');
				expect(err.isRetryable).toBe(true);
				expect((err.reason.cause as { code?: string }).code).toBe('ECONNREFUSED');
			});

			test('inside withTransaction a failed connect is a ConnectionError of operation connect too', async () => {
				const err = sqlErrorOf(await firstStatement({ host: '127.0.0.1', port: 59999, reconnect: false }, true));
				expect(err.reason._tag).toBe('ConnectionError');
				expect(err.reason.operation).toBe('connect');
			});

			test('reconnect: false fails at once, and with reconnect on a statement waits acquireTimeoutMs for the database', async () => {
				let t0 = performance.now(); // monotonic: a wall-clock step mid-test can't skew it
				const off = sqlErrorOf(await firstStatement({ host: '127.0.0.1', port: 59999, reconnect: false }));
				const offMs = performance.now() - t0;
				t0 = performance.now();
				const waited = sqlErrorOf(
					await firstStatement({ host: '127.0.0.1', port: 59999, reconnect: { acquireTimeoutMs: 400 } }),
				);
				const waitedMs = performance.now() - t0;
				expect(offMs).toBeLessThan(300);
				expect(waitedMs).toBeGreaterThanOrEqual(350);
				expect(waited.reason._tag).toBe('ConnectionError');
				expect(waited.reason.operation).toBe('connect');
				expect(off.reason.operation).toBe('connect');
			});

			test('a connect timeout is a ConnectionError of operation connect, its cause a ConnectTimeoutError', async () => {
				const sockets = new Set<net.Socket>();
				const silent = net.createServer((s) => sockets.add(s.on('error', () => {})));
				await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
				try {
					const port = (silent.address() as net.AddressInfo).port;
					const err = sqlErrorOf(
						await firstStatement({ host: '127.0.0.1', port, connectTimeout: '300 millis', reconnect: false }),
					);
					expect(err.reason._tag).toBe('ConnectionError');
					expect(err.reason.operation).toBe('connect');
					expect(err.reason.cause).toBeInstanceOf(ConnectTimeoutError);
					expect((err.reason.cause as ConnectTimeoutError).code).toBe('ETIMEDOUT');
				} finally {
					for (const s of sockets) s.destroy();
					await new Promise<void>((r) => silent.close(() => r()));
				}
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6709
		// https://github.com/drizzle-team/drizzle-orm/issues/6727
		describe('failed rollbacks', () => {
			// As in @effect/sql-pg: the failure that rolled the transaction back becomes a defect too, next to the ROLLBACK's
			test("a ROLLBACK that fails is a defect, and the transaction's failure stays in the cause", async () => {
				const proxy = await dropProxy(/rollback/i);
				try {
					const layer = DrizzlePostgresClient.layer(
						testClientConfig({ host: '127.0.0.1', port: proxy.port, reconnect: false }),
					);
					const failing = Effect.flatMap(
						Effect.service(SqlClient),
						(sql) => sql.withTransaction(Effect.andThen(sql`select 1`, Effect.fail('boom' as const))),
					);
					const exit = await Effect.runPromise(Effect.exit(Effect.provide(failing, layer)));
					if (Exit.isSuccess(exit)) throw new Error('expected the transaction to fail');
					const [failure, rollback] = exit.cause.reasons.filter(Cause.isDieReason).map((r) => r.defect);
					expect(failure).toBe('boom');
					expect((rollback as SqlError | undefined)?.reason._tag).toBe('ConnectionError');
					expect((rollback as SqlError | undefined)?.reason.operation).toBe('rollback');
					expect(proxy.dropped).toBe(1);

					const recovered = await Effect.runPromise(Effect.exit(
						Effect.provide(failing.pipe(Effect.catch(() => Effect.succeed('recovered'))), layer),
					));
					expect(Exit.isFailure(recovered)).toBe(true);
				} finally {
					await proxy.close();
				}
			});
		});

		describe('SqlError reasons', () => {
			test('an invalid connection URL fails the layer with a SqlError', async () => {
				const layer = DrizzlePostgresClient.layer({ url: Redacted.make('mysql://localhost/db') });
				const exit = await Effect.runPromise(Effect.exit(Effect.provide(run('select 1'), layer)));
				if (Exit.isSuccess(exit)) throw new Error('expected the layer to fail');
				const failure = exit.cause.reasons.find(Cause.isFailReason);
				expect((failure?.error as SqlError | undefined)?.reason._tag).toBe('ConnectionError');
			});
		});
	});
}

describe('the Effect README examples', () => {
	// Runs every TypeScript example in src/effect/README.md against the local cluster. Examples fenced as `ts no-run`
	// need a server that the local cluster can't stand in for (Neon, Aurora, an HTTP gateway), so they don't run.
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const readme = readFileSync(`${root}src/effect/README.md`, 'utf8');
	const examples = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!);
	const tmp = `${root}test/.readme-examples`;
	test('the Effect README has examples', () => {
		expect(examples.length).toBeGreaterThanOrEqual(4);
	});
	for (const [i, code] of examples.entries()) {
		test(`Effect README example ${i + 1} runs`, async () => {
			mkdirSync(tmp, { recursive: true });
			const file = `${tmp}/example-${i}.ts`;
			writeFileSync(
				file,
				code
					.replace(/'@drizzle-team\/postgres\/effect\/([\w-]+)'/g, `'${root}src/effect/$1.ts'`)
					.replaceAll("'@drizzle-team/postgres/effect'", `'${root}src/effect/index.ts'`)
					.replaceAll("'@drizzle-team/postgres'", `'${root}src/index.ts'`),
			);
			try {
				const proc = Bun.spawn(['bun', file], { stdout: 'pipe', stderr: 'pipe' });
				const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
				expect(stderr).toBe('');
				expect(code).toBe(0);
			} finally {
				rmSync(file, { force: true });
			}
		}, 15000);
	}
});
