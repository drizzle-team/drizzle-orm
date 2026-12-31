// @drizzle-team/postgres/effect/pglite: the shared Effect tests (test/common/effect) on DrizzlePostgresClient over an
// in-process PGlite, and its own: application name, closing the layer leaves PGlite open, an interrupted statement.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import { DrizzlePostgresClient } from '../../src/effect/pglite.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { pgliteEffectDriver } from '../helpers/effect.ts';

runEffectTests(await pgliteEffectDriver(), {
	runner: bunRunner,
	skipTests: [
		// one PGlite instance, so no other session's snapshot to import
		'transactions > DrizzlePostgresClient.withTransaction options > snapshot runs the transaction on an exported snapshot',
		// PGlite runs its engine on this thread: a pg_sleep blocks the interrupt until the statement has ended
		'interrupt > interrupting a statement > an interrupted statement in a transaction is canceled on the server',
		'batch > batch > an interrupted batch is canceled on the server, and nothing commits',
		'batch > pipeline > an interrupted pipeline is canceled on the server',
		// PGlite's wire protocol has no COPY sub-protocol: a COPY loses protocol sync and ends that PGlite
		'bulk > bulk writes > bulkInsert, bulkUpdate and copyMany write the expected rows',
		'bulk > bulk writes > inside a transaction that rolls back, none of their rows remain',
		'bulk > bulk writes > an interrupted bulk write is canceled, and the pool serves the next statement',
		'copy-cursor > copyFrom and copyTo > copyTo into copyFrom copies a table',
		'copy-cursor > copyFrom and copyTo > interrupting a copyFrom leaves no partial rows, and the pool serves the next statement',
		'copy-cursor > copyFrom and copyTo > a failing source fails copyFrom with the source error and leaves no rows',
		// no server: no authentication, roles, users, TLS or address
		'client > DrizzlePostgresClient layer > each statement gets one span with the database attributes',
		'client > DrizzlePostgresClient layer > with a wrong password the layer builds, and the first statement fails with an AuthenticationError of operation connect',
		"client > DrizzlePostgresClient layer > ssl: 'verify-full' rejects a self-signed certificate, as in the async entry point",
		'errors > SqlError reasons > a missing privilege is an AuthorizationError',
		// no timers or out-of-band cancel: server-side timeouts never fire, and a statement runs to its end before anything
		// else on its PGlite (an interrupt or Effect.timeout waits for it)
		'errors > SqlError reasons > statement_timeout is a retryable StatementTimeoutError',
		'interrupt > interrupting a statement > an interrupted pg_sleep ends as interrupted at once, runs to the end on the server, and the pool serves the next statement',
		'interrupt > interrupting a statement > Effect.timeout around a long statement returns quickly',
		'query > DrizzlePostgresClient.query > errors are SqlErrors, and Effect.timeout returns at once',
		// one session per PGlite: no second backend to lock, deadlock, race or kill
		'errors > SqlError reasons > a lock that cannot be taken is a LockTimeoutError',
		'errors > SqlError reasons > a deadlock is a retryable DeadlockError',
		'errors > SqlError reasons > a concurrent update under repeatable read is a SerializationError',
		'errors > SqlError reasons > a lost connection is a retryable ConnectionError',
		'errors > SqlError reasons > a pool statement whose connection is lost is a retryable ConnectionError',
		// in process: rows arrive whether or not the consumer pulls
		'stream > sql.stream > a consumer that stops pulling makes the server wait to write, so rows are not buffered',
	],
	addTests: () => {
		let pg: PGlite;
		beforeAll(async () => {
			pg = await PGlite.create();
			await pg.exec('create table effect_pglite (id int primary key, name text)');
		});
		afterAll(async () => {
			await pg?.close();
		});

		const run = <A, E>(effect: Effect.Effect<A, E, DrizzlePostgresClient.DrizzlePostgresClient | SqlClient>) =>
			Effect.runPromise(Effect.provide(effect, DrizzlePostgresClient.layer(pg, { applicationName: 'effect-pglite' })));

		describe('DrizzlePostgresClient over PGlite', () => {
			test('queries run through the SqlClient and through query', async () => {
				const result = await run(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const client = yield* DrizzlePostgresClient.DrizzlePostgresClient;
					const [row] = yield* sql<{ app: string }>`select current_setting('application_name') as app`;
					const typed = yield* client.query('select $1::int8 as n', [5n], { mode: 'object' });
					return { app: row!.app, rows: typed.rows };
				}));
				expect(result).toEqual({ app: 'effect-pglite', rows: [{ n: 5n }] });
			});

			test('withTransaction commits and rolls back', async () => {
				const rows = await run(Effect.gen(function*() {
					const sql = yield* SqlClient;
					yield* sql.withTransaction(sql`insert into effect_pglite values (1, 'kept')`);
					yield* sql.withTransaction(
						Effect.andThen(sql`insert into effect_pglite values (2, 'dropped')`, Effect.fail('no')),
					)
						.pipe(Effect.ignore);
					return yield* sql`select id, name from effect_pglite order by id`;
				}));
				expect(rows).toEqual([{ id: 1, name: 'kept' }]);
			});

			test('an interrupted statement runs to the end, and the next statement runs after it', async () => {
				const result = await run(Effect.gen(function*() {
					const sql = yield* SqlClient;
					const slow = yield* Effect.forkChild(sql`select pg_sleep(0.2)`);
					yield* Effect.sleep('20 millis');
					yield* Fiber.interrupt(slow);
					return yield* sql`select 1 as one`;
				}));
				expect(result).toEqual([{ one: 1 }]);
			});

			test('closing the layer leaves PGlite open', async () => {
				await run(Effect.void);
				expect((await pg.query('select 2 as two')).rows).toEqual([{ two: 2 }]);
			});
		});
	},
});
