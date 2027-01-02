// @drizzle-team/postgres/pglite: the shared driver tests over an in-process PGlite, and what differs from a server: one
// session per instance (settings applied at startup, the session ended on close, one connection at a time), PGlite's
// own locks shared with pg.query()/pg.transaction(), and cancel without an out-of-band request.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, createPool, PgError } from '../../src/pglite.ts';
import { runCommonTests } from '../common/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { pgliteTestDriver } from '../helpers/pglite.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const signal = () => {
	let fire!: () => void;
	const fired = new Promise<void>((r) => (fire = r));
	return { fire, fired };
};

runCommonTests(await pgliteTestDriver(), {
	runner: bunRunner,
	skipTests: [
		// a PGlite has no connection string
		'url',
		// PGlite's wire protocol has no COPY sub-protocol: a COPY loses protocol sync and ends that PGlite
		'bulk-insert > a chunked atomic bulk write next to other statements on its connection > the same holds for a chunked copyMany',
		'bulk-update > onProgress > copyMany: chunked progress with real COPY payload bytes',
		'copy > copyFrom (raw source)',
		'query/regression > out-of-scope COPY does not hang',
		'copy > copyFrom abort with a stalled source > aborting ends the COPY at once, and the same connection serves the next query',
		'copy > copyMany',
		'copy > copyFrom past the socket write buffer',
		'copy > copyFrom chunk types',
		'bulk-update > onProgress > copyMany unchunked: one event for the whole copy, after it',
		'bulk-update > onProgress > a callback that throws breaks nothing: the copy completes',
		'copy > copyTo — COPY … TO STDOUT raw byte relay > direct pipe: source.copyTo (FORMAT binary) feeds target.copyFrom — zero decode, content-equal',
		'out-of-scope > COPY is unsupported — clean settle, never hangs the connection > COPY FROM STDIN does NOT hang: driver aborts with CopyFail and the query rejects',
		// no server: no startup packet, authentication, roles, users or other databases
		'auth > integration — each auth method logs in (read-only) > SCRAM: scramuser authenticates; select 1 and current_user round-trip',
		'auth > integration — each auth method logs in (read-only) > MD5: md5user authenticates; select 1 and current_user round-trip',
		'auth > integration — wrong / missing password rejects cleanly (28P01)',
		'auth > chaos — own backend killed mid-session rejects in-flight, never hangs > pg_terminate_backend on a victim settles its next query as an error',
		'connection-config > startup packet & startup parameters > user and database are sent as separate startup params (right role on the right db)',
		'connection-config > connect lifecycle: settles, never hangs > a non-existent database rejects with PgError SQLSTATE 3D000',
		'connection-config > connect lifecycle: settles, never hangs > a bad password rejects with PgError SQLSTATE 28P01/28000 during auth (no hang)',
		'connection-config > startup parameters: options + per-session timeouts (R4) > options / statementTimeout / idleInTransactionSessionTimeout reach the startup packet; RESET ALL restores them',
		'errors-notices > catchable propagation — promise-only > connection-level system error: bad port → plain Error with no SQLSTATE',
		'errors-notices > protocol / startup robustness > ErrorResponse during startup (nonexistent database → 3D000) rejects connect()',
		// no timers or out-of-band cancel: server-side timeouts never fire and a CancelRequest has no target
		'abort-shared > pool.query({ signal, cancel: false }) > shares the connection: it stays checked in while the query runs',
		'abort-shared > pool.query({ signal, cancel: false }) > aborted after it was sent: rejects at once, runs to the end on the server, and other queries are untouched',
		'abort-shared > pool.query({ signal, cancel: false }) > aborted before it was sent: never runs on the server',
		'abort-shared > pool.query({ signal, cancel: false }) > a timeout behaves like an abort',
		'cancellation-timeouts > server-side session timeouts (implemented surfacing) > statement_timeout cancels with SQLSTATE 57014 and the connection recovers',
		'cancellation-timeouts > server-side session timeouts (implemented surfacing) > a real SET statement_timeout persists across the recovered connection (SHOW reflects it)',
		'cancellation-timeouts > server-side session timeouts (implemented surfacing) > SET LOCAL statement_timeout is scoped to the txn and does not mutate the session default',
		'cancellation-timeouts > server-side session timeouts (implemented surfacing) > lock_timeout aborts a blocked SELECT ... FOR UPDATE with SQLSTATE 55P03',
		'cancellation-timeouts > idle_in_transaction termination (footgun: SQLSTATE 25P03 is lost) > an idle-in-tx kill surfaces as a catchable error (never an uncaught crash), but the original 25P03 is dropped',
		'cancellation-timeouts > driver does not kill long work; cancelled work settles & leaves the connection usable > after a server-cancelled query, a queued query is dispatched and returns correct results',
		'cancellation > cancellation (real PostgreSQL)',
		// PGlite runs a statement on the JS thread: no timer or abort fires until it returns, so nothing can interrupt one
		'cancellation > per-query timeout and signal (pool.query) > a timeout rejects with QUERY_TIMEOUT, at once',
		'cancellation > per-query timeout and signal (pool.query) > a timeout next to a signal of the caller’s rejects with QUERY_TIMEOUT, at once',
		'cancellation > per-query timeout and signal (pool.query) > the caller’s abort rejects with the caller’s reason, a timeout set or not',
		"wire > mode:'wire' > connection-level failures still REJECT: timeout; shape and binary don't apply, the frames stay text",
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > one Sync per batch > `signal` aborts a running batch: it rejects at once, the server cancels it, and nothing commits',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > one Sync per batch > `signal` aborts a batch in a transaction: it rolls back to its savepoint, and the transaction goes on',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > `timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them > a batch `timeout` rejects with QUERY_TIMEOUT at once, the server cancels it, and nothing commits',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > `timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them > a batch `signal` with `cancel: false` rejects at once and sends no CancelRequest: what was sent commits',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > `timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them > a pipeline `signal` cancels each query sent, and the pipeline gives what each one did',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > `timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them > parallel gives `timeout` and `signal` to each query that sets none, which settles on its own',
		"query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > `timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them > a connection running other callers' queries runs an abortable call after them: aborted before, it never runs",
		// one session per PGlite: a pool has one connection, and a second connection is a separate database (no second
		// backend to see, lock, kill or race)
		'concurrency-chaos > pool parallelism, contention & fairness > max>=4: four pg_sleep(0.3) overlap on separate backends (~0.3s, not ~1.2s)',
		'concurrency-chaos > pool parallelism, contention & fairness > FOOTGUN: idle reuse is LIFO (last released is reused first), not round-robin',
		'concurrency-chaos > CHAOS: backend killed mid-flight (settlement invariant, real cluster) > THE INVARIANT: in-flight + queued all reject when our backend is killed; state=closed',
		'concurrency-chaos > CHAOS: backend killed mid-flight (settlement invariant, real cluster) > pool self-heals: a killed pooled backend is dropped and replaced',
		'errors-notices > catchable propagation — promise-only > connection killed mid-query rejects in-flight; process stays alive',
		'errors-notices > catchable propagation — promise-only > socket fatal rejects in-flight AND every queued task',
		'pool-tx-guard > txGuard: the pool is banned inside its own transaction() > outsideTransaction() lifts the ban (survives the lazy query)',
		'pool-tx-guard > txGuard: the pool is banned inside its own transaction() > txGuard:false restores the unguarded behaviour',
		'pool > lazy open & idle reuse > fresh pool has zeroed stats; first acquire opens exactly one backend',
		'pool > lazy open & idle reuse > idle reuse order is LIFO (idle.pop())',
		'pool > lazy open & idle reuse > pool.query on empty pool opens one conn and releases it; second reuses it',
		'pool > max bound & FIFO waiter queue > max:1, N+M concurrent connect(): N resolve, M park then resolve on release',
		'pool > max bound & FIFO waiter queue > max:3, N+M concurrent connect(): N resolve, M park then resolve on release',
		'pool > max bound & FIFO waiter queue > leak simulation: holding max clients parks the next acquire; releasing unblocks it',
		'pool > dead-connection eviction & refill > backend killed mid-checkout is evicted on release; pool serves new queries',
		'pool > dead-connection eviction & refill > max:1 reborn: kill the single backend, release, a parked waiter gets a fresh conn',
		'pool > graceful shutdown (pool.end) > end() always resolves with more queued queries than max (mid-flight cut off)',
		'pool > connect-error propagation > unreachable backend: acquire() rejects and the failed conn is not retained',
		'pool > connect-error propagation > failed acquire surfaces the error once as a catchable rejection (no crash)',
		'pool > connect-error propagation > after a connect failure the pool still works against the reachable server',
		'pool > size / max configuration > max undefined falls back to default 10',
		'pool > observability (stats) > size/idleCount/waiting are numbers that track state',
		'pool > multiple pools & config isolation > two pools to different databases serve their own DB independently',
		"pool > row mapper cache scope > a pool's connections share one cache; another pool and a standalone connection do not",
		'pool > pipelined pool > concurrent queries pipeline over the connections once the pool is full',
		'pool > pipelined pool > at max, a checkout takes the least-loaded connection',
		'snapshot-query > query with { snapshot } > sees the exported snapshot, not current data; limit/params work',
		'snapshot-query > query with { snapshot } > works through pool.query / pool.execute',
		'snapshot-query > stream with { snapshot } > streams the exported snapshot, not current data, then commits',
		'query/transaction-api > begin with { snapshot } > the transaction sees the exported snapshot, not later commits',
		'streaming > streaming :: early break / cancel / drain semantics > a pooled early break stops the query on the server, and the same backend serves the next query',
		'streaming > streaming :: error propagation > chaos: backend killed mid-stream rejects the in-flight iterator and does not hang',
		'transactions > connection isolation under concurrency (cross-connection)',
		'transactions > isolation levels, serialization & deadlocks > SERIALIZABLE write-skew: the loser COMMIT rejects with 40001',
		'transactions > isolation levels, serialization & deadlocks > deadlock: two cross-locking transactions -> one statement rejects 40P01, the other proceeds',
		'transactions > isolation levels, serialization & deadlocks > LOCK TABLE blocks a conflicting reader until the holder commits (no early return)',
		'transactions > autocommit & implicit-transaction semantics > pool.query inserts without an explicit BEGIN each autocommit independently',
		'transactions > commit visibility & failure surfacing > after COMMIT resolves, same client and a different connection both see the rows',
		'transactions > session / SET state across pool checkouts (GUC behavior) > SET TRANSACTION READ ONLY makes a subsequent write reject 25006',
		'transactions > session / SET state across pool checkouts (GUC behavior) > SET ROLE applies to subsequent statements on the checked-out connection',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > batch runs on an exported snapshot',
		'query/pool-batch > pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out) > parallel fans the set out across connections',
		'query/prepared-statements > pool: per-connection statement isolation > each connection owns its own cache; a name prepared on A is unknown on B',
		'query/query-protocol > extended-path error recovery & lifecycle > socket close mid-query (self-terminate) rejects in-flight; later query rejects "connection is closed"',
		'query/registry > defineType registry > a declared type wins over a config.types override of its real OID',
		// no startup parameters: the session keeps PGlite's own DateStyle and IntervalStyle
		'datestyle > DateStyle > a database whose default DateStyle is German > behind a transaction pooler only DateStyle is sent',
		// PGlite answers a named statement that DDL invalidated with another error than 0A000
		"wire > mode:'wire' > DDL-invalidated named statement: E resolves in-band (no transparent retry), next run self-heals with a fresh T",
	],
	addTests: () => {
		// an instance of these tests' own, apart from the shared tests' ones
		let pg: PGlite;
		beforeAll(async () => {
			pg = await PGlite.create();
		});
		afterAll(async () => {
			await pg?.close();
		});

		test('an instance that is still starting (new PGlite()) is waited for', async () => {
			const fresh = new PGlite();
			const pool = createPool(fresh);
			try {
				expect((await pool.query('select 1')).rows as unknown).toEqual([[1]]);
			} finally {
				await pool.end();
				await fresh.close();
			}
		});

		describe('one session per instance', () => {
			test('startup settings are applied, and reported to the driver', async () => {
				const c = await connect(pg, {
					applicationName: 'pglite-test',
					options: '-c search_path=app,public -c work_mem=8MB',
				});
				try {
					const { rows } = await c.query(
						"select current_setting('application_name') a, current_setting('search_path') p, current_setting('work_mem') w",
						[],
						{ mode: 'object' },
					);
					expect(rows).toEqual([{ a: 'pglite-test', p: 'app,public', w: '8MB' }]);
					expect(c.serverParams.application_name).toBe('pglite-test');
				} finally {
					await c.end();
				}
			});

			test('a session timeout PGlite cannot honour throws; one that is off does not', async () => {
				const message = /statement_timeout never fires on PGlite/;
				// @ts-expect-error -- not in the PGlite config
				expect(() => createPool(pg, { statementTimeout: 1500 })).toThrow(message);
				expect(() => createPool(pg, { options: '-c statement_timeout=5s' })).toThrow(message);
				expect(() => createPool(pg, { options: '--idle-in-transaction-session-timeout=100' })).toThrow(
					/idle_in_transaction_session_timeout ends PGlite's only backend/,
				);
				expect(() => createPool(pg, { options: '-c transaction_timeout=1min' })).toThrow(
					/transaction_timeout ends PGlite's only backend/,
				);
				// @ts-expect-error -- not in the PGlite config
				const err = await connect(pg, { idleInTransactionSessionTimeout: 100 }).catch((e: unknown) => e);
				expect(err).toBeInstanceOf(TypeError);
				const c = await connect(pg, { options: '-c statement_timeout=0' });
				expect((await c.query("select current_setting('statement_timeout')")).rows as unknown).toEqual([['0']]);
				await c.end();
			});

			test('a setting PGlite rejects fails the connection, and the next one opens', async () => {
				const err = await connect(pg, { options: '-c work_mem=banana' }).catch((e: unknown) => e);
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('22023');
				const c = await connect(pg);
				expect((await c.query('select 1')).rows as unknown).toEqual([[1]]);
				await c.end();
			});

			test('closing a connection ends its session: transaction, statements, temp tables, settings', async () => {
				const { rows: [defaults] } = await pg.query<{ p: string; w: string }>(
					"select current_setting('search_path') p, current_setting('work_mem') w",
				);
				const c1 = await connect(pg, { options: '-c search_path=elsewhere' });
				await c1.query('select $1::int4', [1], { name: 'kept' });
				await c1.query('begin');
				await c1.query('create temp table t1 (x int)');
				await c1.query("set work_mem = '16MB'");
				await c1.end();

				const c2 = await connect(pg);
				try {
					const { rows } = await c2.query(
						`select (select count(*)::int from pg_prepared_statements) ps, to_regclass('pg_temp.t1') is null no_temp,
					current_setting('search_path') p, current_setting('work_mem') w`,
						[],
						{ mode: 'object' },
					);
					expect(rows).toEqual([{ ps: 0, no_temp: true, ...defaults }]);
					await c2.query('select $1::int4', [2], { name: 'kept' }); // the name is free again
				} finally {
					await c2.end();
				}
				expect((await pg.query('select 1 v')).rows).toEqual([{ v: 1 }]); // PGlite is out of the transaction
			});

			test('a second pool on the instance fails while the first is open', async () => {
				const a = createPool(pg);
				await a.query('select 1');
				const b = createPool(pg, { reconnect: false });
				try {
					expect(await b.query('select 1').catch((e: unknown) => (e as Error).message)).toContain(
						'already has a driver connection open',
					);
				} finally {
					await b.end();
					await a.end();
				}
				const c = createPool(pg);
				expect((await c.query('select 1')).rows as unknown).toEqual([[1]]);
				await c.end();
			});

			test('max is not an option: the pool has one connection', () => {
				// type-only: never called
				const _ = () =>
					// @ts-expect-error - PGlite runs one session
					createPool(pg, { max: 1 });
			});
		});

		describe("PGlite's own API on the same instance", () => {
			test("pg.query() waits for the driver's transaction to end", async () => {
				const pool = createPool(pg);
				await pool.query('create table lock_a (x int)');
				try {
					const order: string[] = [];
					const inserted = signal();
					const tx = pool.transaction(async (t) => {
						await t.query('insert into lock_a values (1)');
						inserted.fire();
						await sleep(20);
						await t.query('insert into lock_a values (2)');
						order.push('driver commits');
					});
					await inserted.fired;
					const direct = pg.query<{ n: number }>('select count(*)::int n from lock_a').then((r) => {
						order.push(`pg.query sees ${r.rows[0]!.n}`);
					});
					await Promise.all([tx, direct]);
					expect(order).toEqual(['driver commits', 'pg.query sees 2']);
				} finally {
					await pool.query('drop table lock_a');
					await pool.end();
				}
			});

			test('driver queries wait for a pg.transaction() to end', async () => {
				await pg.exec('create table lock_b (x int)');
				const pool = createPool(pg);
				try {
					const order: string[] = [];
					const inserted = signal();
					const tx = pg.transaction(async (t) => {
						await t.query('insert into lock_b values (1)');
						inserted.fire();
						await sleep(20);
						await t.rollback();
						order.push('pg.transaction rolls back');
					});
					await inserted.fired;
					const q = pool.query('select count(*)::int n from lock_b').then((r) => {
						order.push(`driver sees ${(r.rows[0] as unknown[])[0]}`);
					});
					await Promise.all([tx, q]);
					expect(order).toEqual(['pg.transaction rolls back', 'driver sees 0']);
				} finally {
					await pool.end();
					await pg.exec('drop table lock_b');
				}
			});

			test('PGlite is usable directly after the pool ends', async () => {
				const pool = createPool(pg);
				await pool.query('select 1');
				await pool.end();
				expect((await pg.query('select 2 v')).rows).toEqual([{ v: 2 }]);
			});
		});

		describe('COPY FROM STDIN', () => {
			test('copyFrom, copyMany and a COPY FROM STDIN query reject with 0A000; the connection serves the next query', async () => {
				const pool = createPool(pg);
				try {
					await pool.query('create temp table copy_in (a int)');
					const failures = [
						// @ts-expect-error -- not on a PGlite pool
						await pool.copyFrom('copy copy_in from stdin', ['1\n']).catch((e: unknown) => e),
						// @ts-expect-error -- not on a PGlite pool
						await pool.copyMany('copy_in', { a: 'int4' }, [[1]]).catch((e: unknown) => e),
						await pool.query('/* load */ COPY copy_in (a) FROM STDIN WITH (format csv)').then(
							() => null,
							(e: unknown) => e,
						),
						await pool.query('select 1; copy copy_in from stdin').then(() => null, (e: unknown) => e),
					];
					for (const e of failures) {
						expect(e).toBeInstanceOf(PgError);
						expect((e as PgError).code).toBe('0A000');
						expect((e as PgError).message).toMatch(/COPY FROM STDIN is not supported/);
					}
					expect((await pool.query('select count(*)::int from copy_in')).rows as unknown).toEqual([[0]]);
				} finally {
					await pool.end();
				}
			});

			test('in a transaction, it aborts the transaction, as a failed statement does', async () => {
				const pool = createPool(pg);
				try {
					const err = await pool.transaction(async (tx) => {
						await tx.query('create temp table copy_tx (a int)');
						await tx.query('copy copy_tx from stdin').then(() => null, () => null);
						await tx.query('select 1');
					}).catch((e: unknown) => e);
					expect((err as PgError).code).toBe('25P02');
				} finally {
					await pool.end();
				}
			});

			test('copy … from stdin in a literal, an identifier, a comment or a subquery runs', async () => {
				const pool = createPool(pg);
				try {
					const { rows } = await pool.query(
						`select 'copy t from stdin' as "copy x from stdin", $$copy t from stdin$$ /* copy t from stdin */ -- copy t from stdin
						 , e'it\\'s copy t from stdin'`,
					);
					expect(rows as unknown).toEqual([['copy t from stdin', 'copy t from stdin', "it's copy t from stdin"]]);
					const chunks: Uint8Array[] = [];
					for await (const c of pool.copyTo('copy (select 1 as stdin) to stdout')) chunks.push(c);
					expect(Buffer.concat(chunks).toString()).toBe('1\n');
				} finally {
					await pool.end();
				}
			});

			test('a PGlite pool takes no snapshot', async () => {
				const pool = createPool(pg);
				try {
					// @ts-expect-error -- not on a PGlite pool
					const err = await pool.query('select 1', [], { snapshot: '00000003-00000002-1' }).then(
						() => null,
						(e: unknown) => e,
					);
					expect((err as PgError).code).toBe('42704');
					// @ts-expect-error -- not on a PGlite pool
					await pool.transaction({ isolation: 'repeatable read', snapshot: 'x' }, async () => {}).catch(() => {});
					// @ts-expect-error -- not on a PGlite pool
					await pool.batch([{ sql: 'select 1' }], { isolation: 'repeatable read', snapshot: 'x' }).catch(() => {});
				} finally {
					await pool.end();
				}
			});
		});

		describe('cancel', () => {
			test('a canceled query closes the connection; the pool opens a clean one', async () => {
				const pool = createPool(pg);
				try {
					const held = signal();
					const release = signal();
					const tx = pool.transaction(async (t) => {
						await t.query('select 1');
						held.fire();
						await release.fired;
					});
					await held.fired;
					const ac = new AbortController();
					const canceled = pool.query('select 2', [], { signal: ac.signal }).catch((e: unknown) => e);
					ac.abort();
					release.fire();
					expect(await canceled).toBeInstanceOf(Error);
					await tx.catch(() => {});
					expect((await pool.query('select 3')).rows as unknown).toEqual([[3]]);
				} finally {
					await pool.end();
				}
			});
		});
	},
});
