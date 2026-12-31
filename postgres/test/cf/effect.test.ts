// @drizzle-team/postgres/effect/cf in real workerd: the shared Effect tests (test/common/effect) on its layer over
// cloudflare:sockets to the local cluster, and the entry's own: a layer from a ./cf pool, the ./effect/core layer with the
// cf transport layer, and the namespace it re-exports. Run with `bun run test:cf`.
import { Effect, Layer, Redacted } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import { describe, expect, test } from 'vitest';
import { connect, createPool } from '../../src/cf.ts';
import { DrizzlePostgresClient, DrizzlePostgresTransport } from '../../src/effect/cf.ts';
import { DrizzlePostgresClient as CoreClient } from '../../src/effect/core.ts';
import type { ClientConfig } from '../common/effect/context.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { vitestRunner } from '../helpers/vitest-runner.ts';

const CFG = { host: '127.0.0.1', port: 54329, user: 'postgres', password: 'postgres', database: 'testdb' };
const clientConfig = (o: Partial<ClientConfig> = {}): ClientConfig => ({
	host: CFG.host,
	port: CFG.port,
	database: CFG.database,
	username: CFG.user,
	password: Redacted.make(CFG.password),
	...o,
});

runEffectTests({
	layer: (o) => DrizzlePostgresClient.layer(clientConfig(o) as never),
	clientConfig,
	connect: (o = {}) => connect({ ...CFG, ...o } as never),
	pool: (o = {}) => createPool({ ...CFG, ...o } as never),
	config: CFG,
	decode: 'jit',
	timeout: 10000,
}, {
	runner: vitestRunner,
	skipTests: [
		// no node TCP connection in workerd to compare against: test/cf/common.test.ts runs the decode settings as the
		// cases node gives
		'decode',
		// cloudflare:sockets takes no TLS options and trusts no self-signed certificate
		'client > DrizzlePostgresClient layer > ssl: true connects to a server with a self-signed certificate, as in the async entry point',
		"client > DrizzlePostgresClient layer > ssl: 'verify-full' rejects a self-signed certificate, as in the async entry point",
	],
	addTests: () => {
		describe('cf: the Effect entry', () => {
			const select = Effect.gen(function*() {
				const sql = yield* SqlClient;
				return yield* sql<{ n: number; t: string }>`select 1 as n, ${'hi'}::text as t`;
			});

			test('builds the layer from a ./cf pool and runs a sql select', async () => {
				const pool = createPool(CFG);
				try {
					const rows = await Effect.runPromise(select.pipe(Effect.provide(CoreClient.layerFromPool(pool))));
					expect(rows).toEqual([{ n: 1, t: 'hi' }]);
				} finally {
					await pool.end();
				}
			});

			// Only cloudflare:sockets can open a socket in workerd: the ./effect/cf layer includes the cf transport (every
			// shared test above runs on it), and the ./effect/core layer takes it as a layer of its own
			test('the ./effect/core layer runs a sql select with the cf transport layer', async () => {
				const layer = CoreClient.layer(clientConfig() as never).pipe(Layer.provide(DrizzlePostgresTransport.layer));
				const rows = await Effect.runPromise(select.pipe(Effect.provide(layer)));
				expect(rows).toEqual([{ n: 1, t: 'hi' }]);
			});

			test('./effect/cf exposes the whole ./effect/core client namespace', () => {
				const missing = Object.keys(CoreClient).filter((k) => !(k in DrizzlePostgresClient));
				expect(missing).toEqual([]);
				expect(DrizzlePostgresClient.layer).not.toBe(CoreClient.layer);
				expect(DrizzlePostgresClient.makeCompiler).toBe(CoreClient.makeCompiler);
			});
		});
	},
});
