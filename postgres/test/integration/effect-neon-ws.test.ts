// @drizzle-team/postgres/effect/neon-ws: the shared Effect tests (test/common/effect) on DrizzlePostgresClient over
// Neon's WebSocket proxy when NEON_WS_URL is set (Neon's cloud, or the local proxy from `bash compose/dockers.sh up
// neon`), else over a WebSocket bridged to the local cluster over TCP (test/helpers/fakes.ts).
import { describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import { DrizzlePostgresClient } from '../../src/effect/neon-ws.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { neonWsEffectDriver } from '../helpers/effect.ts';

const driver = neonWsEffectDriver();

runEffectTests(driver, {
	runner: bunRunner,
	skipTests: [
		// the WebSocket carries the TLS (`secure`): the layer has no ssl setting, and the host is the proxy's
		'client > DrizzlePostgresClient layer > ssl: true connects to a server with a self-signed certificate, as in the async entry point',
		"client > DrizzlePostgresClient layer > ssl: 'verify-full' rejects a self-signed certificate, as in the async entry point",
		// the local proxy is an older build than Neon's: a wrong password fails with XX000 there (28P01 on Neon), which
		// isn't an authentication failure, so the layer retries until the test times out
		...(driver.local
			? [
				'client > DrizzlePostgresClient layer > with a wrong password the layer builds, and the first statement fails with an AuthenticationError of operation connect',
			]
			: []),
		// a WebSocket has no read backpressure: its messages arrive whether or not the consumer pulls
		'stream > sql.stream > a consumer that stops pulling makes the server wait to write, so rows are not buffered',
	],
	addTests: () => {
		describe('DrizzlePostgresClient over Neon WebSocket', () => {
			test('queries, a transaction and a pipeline', async () => {
				const result = await Effect.runPromise(Effect.provide(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
						const [one] = yield* sql<{ one: number }>`select 1 as one`;
						const inTx = yield* sql.withTransaction(
							sql<{ tx: boolean }>`select txid_current_if_assigned() is null as tx`,
						);
						const piped = yield* client.pipeline([client.query('select 2'), client.query('select 3')]);
						return [one!.one, inTx[0]!.tx, piped.map((r) => Result.getOrThrow(r).rows[0]![0])];
					}),
					driver.layer(),
				));
				expect(result).toEqual([1, true, [2, 3]]);
			});
		});
	},
});
