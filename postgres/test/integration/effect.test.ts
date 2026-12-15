// @drizzle-team/postgres/effect: the shared Effect tests (test/common/effect) on DrizzlePostgresClient over node's TCP
// transport, the node entry's own layer constructors, and every example in src/effect/README.md.
import { describe, expect, test } from 'bun:test';
import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Redacted } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DrizzlePostgresClient } from '../../src/effect/index.ts';
import type { EffectSuite } from '../common/effect/context.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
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
