// The wire client against servers that only a test can script: the MockPgServer (canned results, injected errors,
// dropped sockets, a restart window, counted CancelRequests) and raw servers that answer the startup packet with what a
// real Postgres never sends. Every test goes through the public API of the entry under test, so it runs on each wire
// variant (node, neon-ws, cf, deno) over that variant's own transport: what reaches 127.0.0.1:<port> is up to it.
//
// This module runs under bun and Deno, not workerd (no net.createServer there): the servers live in the test process,
// and the tests drive them in-process. Tests of one transport's own seams (a `socket` factory, a custom Transport,
// nodeCancel) stay in that variant's file.
import net from 'node:net';
import type { Connection, Pool, PoolConfig } from '../../../src/core.ts';
import { PgError } from '../../../src/core.ts';
import { closeServer, type MockOptions, MockPgServer } from '../../mock/server.ts';
import { acquireFromOwnPool, caught, type SuiteOptions } from '../context.ts';
import { type Registrar, registrar, type Runner } from '../suite.ts';

/** The handle of a replication connection, as far as these tests read it */
export interface ReplicationLike {
	end(): void;
	readonly lastReceivedLsn: string;
	readonly flushedLsn: string;
}

export interface WireVariant {
	/** The settings that reach a server on 127.0.0.1:`port` through the variant's transport, `o` over them */
	config(port: number, o?: Partial<PoolConfig>): PoolConfig;
	connect(config: PoolConfig): Promise<Connection<{ pooled: false }>>;
	createPool(config: PoolConfig): Pool;
	/** The entry's replication(), when it has one */
	replication?(config: PoolConfig): Promise<ReplicationLike>;
	setup?(): Promise<void>;
	teardown?(): Promise<void>;
}

export interface WireSuite extends Registrar<Record<never, never>> {
	variant: WireVariant;
	PgError: typeof PgError;
	/** Runs `fn` with a fresh MockPgServer, closed afterwards */
	withMock<T>(fn: (m: MockPgServer) => Promise<T>, opts?: MockOptions): Promise<T>;
	/** The variant's settings for `m`, with the mock's login, `o` over them */
	at(m: MockPgServer, o?: Partial<PoolConfig>): PoolConfig;
	/** A connection checked out of a one-connection pool of its own over `m`, so it can cancel. `end()` ends the pool. */
	pooledConnection(m: MockPgServer): Promise<Connection<{ pooled: true }>>;
	/** A raw server: `onSocket` gets each accepted socket. Closed after the test. */
	rawServer(onSocket: (socket: net.Socket) => void): Promise<number>;
	caught(fn: () => unknown): Promise<unknown>;
	tick(ms?: number): Promise<void>;
}

export type WireSuiteOptions = SuiteOptions<WireSuite>;

const OK = () => ({ fields: [{ name: 'n', oid: 23 }], rows: [['1']] as string[][], command: 'SELECT' });
const LOGIN = { user: 'mock', database: 'mock', password: '' };

const i32 = (n: number) => {
	const b = Buffer.alloc(4);
	b.writeInt32BE(n);
	return b;
};
/** An authentication request: 'R', its length, the code, then the payload */
const authRequest = (code: number, payload: Buffer = Buffer.alloc(0)) =>
	Buffer.concat([Buffer.from('R'), i32(8 + payload.length), i32(code), payload]);
const saslMechanisms = (...names: string[]) =>
	authRequest(10, Buffer.concat([...names.map((n) => Buffer.from(n + '\0')), Buffer.from([0])]));

function wireSuiteFor(variant: WireVariant, runner: Runner, skipTests?: readonly string[]) {
	const servers: net.Server[] = [];
	const sockets: net.Socket[] = [];
	const at = (m: MockPgServer, o: Partial<PoolConfig> = {}) => variant.config(m.port, { ...LOGIN, ...o });
	const reg = registrar<Record<never, never>>(runner, {}, skipTests, 10_000);
	// close() waits for the server's open sockets, and a stalled server holds its sockets open
	reg.afterEach(async () => {
		for (const s of sockets.splice(0)) s.destroy();
		for (const s of servers.splice(0)) await closeServer(s);
	});
	const suite: WireSuite & { checkSkips(): void } = {
		...reg,
		variant,
		PgError,
		async withMock(fn, opts = { onQuery: OK }) {
			const m = await MockPgServer.start(opts);
			try {
				return await fn(m);
			} finally {
				await m.close();
			}
		},
		at,
		pooledConnection: (m) => acquireFromOwnPool(variant.createPool(at(m, { max: 1 }))),
		async rawServer(onSocket) {
			const server = net.createServer((socket) => {
				sockets.push(socket);
				socket.on('error', () => {});
				onSocket(socket);
			});
			servers.push(server);
			await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
			return (server.address() as net.AddressInfo).port;
		},
		caught,
		tick: (ms = 20) => new Promise((r) => setTimeout(r, ms)),
	};
	return suite;
}

function tests(suite: WireSuite): void {
	queries(suite);
	cancellation(suite);
	reconnect(suite);
	handshake(suite);
}

function queries(suite: WireSuite): void {
	suite.describe('mock server', () => {
		// The canned results, injected errors and faults of the mock, through the entry's connection
		const { at, describe, expect, test, tick, variant, withMock } = suite;

		describe('happy path', () => {
			test('canned result decodes per RowDescription oid', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					const r = await c.query('select 42, $1', ['hi']);
					expect((r.rows[0] as unknown[])[0]).toBe(42); // oid 23 int4 -> number
					expect((r.rows[0] as unknown[])[1]).toBe('hi'); // oid 25 text -> string
					expect(r.columns).toEqual(['n', 's']);
					expect(r.command).toBe('SELECT');
					expect(r.rowCount).toBe(1);
					await c.end();
				}, {
					onQuery: () => ({
						fields: [{ name: 'n', oid: 23 }, { name: 's', oid: 25 }],
						rows: [['42', 'hi']],
						command: 'SELECT',
					}),
				});
			});

			test('BackendKeyData is captured (needed for CancelRequest)', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					expect(typeof c.backendKey?.pid).toBe('number');
					expect(typeof c.backendKey?.secret).toBe('number');
					await c.end();
				});
			});
		});

		describe('error injection', () => {
			test('an injected SQLSTATE rejects as PgError and the connection recovers', async () => {
				let fail = true;
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					const err = await c.query('select * from x').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42P01');
					fail = false;
					const ok = await c.query('select 7'); // same connection recovers after Sync
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
					await c.end();
				}, {
					onQuery: () => (fail
						? { error: { code: '42P01', message: 'relation "x" does not exist' } }
						: { fields: [{ name: 'n', oid: 23 }], rows: [['7']], command: 'SELECT' }),
				});
			});
		});

		describe('fault injection', () => {
			test('drop-mid-query rejects the in-flight query and closes the connection', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.setMode('drop-mid-query');
					const err = await c.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(Error);
					expect(c.state).toBe('closed');
				});
			});

			test('FATAL-then-close surfaces the 57P01 (admin shutdown), not a generic close error', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.setMode('fatal-then-close');
					const err = await c.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('57P01');
				});
			});

			test('killing the socket while idle closes the connection; next query rejects', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.killActive();
					await tick();
					expect(c.state).toBe('closed');
					const err = await c.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(Error);
				});
			});

			test('hang (no response) is reject-able via end() — no leaked promise', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.setMode('hang');
					const inflight = c.query('select 1').catch((e) => e);
					await c.end(); // settles the hung query
					expect(await inflight).toBeInstanceOf(Error);
				});
			});
		});

		describe('prepared-statement / restart trap', () => {
			// After the server loses state, reusing a cached name Binds a statement it no longer has -> 26000. The driver
			// drops its cache and re-runs once (Close + re-Parse), so the caller sees a normal result.
			test('a forgotten prepared statement (post-restart) reuse: transparently re-parses (26000 swallowed)', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					await c.query('select $1::int', [1], { name: 'p1' }); // Parse + cache
					m.forgetStatements(); // simulate restart losing server-side state
					const r = await c.query('select $1::int', [2], { name: 'p1', mode: 'object', debug: true }); // reuse -> 26000 -> auto re-parse
					expect((r.rows[0] as { n: unknown }).n).toBe(1);
					expect(r.debug!.retries).toBe(1);
					expect(r.debug!.retriedErrors).toEqual(['26000']);
					await c.end();
				}, { onQuery: () => ({ fields: [{ name: 'n', oid: 23 }], rows: [['1']], command: 'SELECT' }) });
			});
		});
	});
}

function cancellation(suite: WireSuite): void {
	suite.describe('cancellation', () => {
		// Query cancellation: a timeout or an AbortSignal sends an out-of-band CancelRequest, which the mock counts
		const { at, describe, expect, pooledConnection, test, tick, variant, withMock } = suite;

		describe('per-query timeout', () => {
			test('a hung query times out, sends ONE CancelRequest, and the connection recovers', async () => {
				await withMock(async (m) => {
					const c = await pooledConnection(m);
					m.setMode('hang');
					const err = await c.query('select 1', [], { timeout: 80 }).catch((e) => e);
					expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
					await tick(50);
					expect(m.cancelRequests).toBe(1); // exactly one out-of-band cancel
					m.setMode('normal');
					expect((await c.query('select 1')).rows.length).toBe(1); // still usable
					await c.end();
				});
			});

			test('a fast query under the timeout is never cancelled', async () => {
				await withMock(async (m) => {
					const c = await pooledConnection(m);
					expect((await c.query('select 1', [], { timeout: 1000 })).rows.length).toBe(1);
					await tick(30);
					expect(m.cancelRequests).toBe(0);
					await c.end();
				});
			});
		});

		describe('AbortSignal', () => {
			test('aborting an in-flight query rejects it and sends a CancelRequest', async () => {
				await withMock(async (m) => {
					const c = await pooledConnection(m);
					m.setMode('hang');
					const ac = new AbortController();
					const p = c.query('select 1', [], { signal: ac.signal }).catch((e) => e);
					await tick(30);
					ac.abort();
					expect(await p).toBeInstanceOf(Error);
					await tick(50);
					expect(m.cancelRequests).toBe(1);
					m.setMode('normal');
					expect((await c.query('select 1')).rows.length).toBe(1);
					await c.end();
				});
			});

			test('an already-aborted signal rejects immediately and never hits the wire', async () => {
				await withMock(async (m) => {
					const c = await pooledConnection(m);
					const ac = new AbortController();
					ac.abort();
					expect(await c.query('select 1', [], { signal: ac.signal }).catch((e) => e)).toBeInstanceOf(Error);
					expect(m.cancelRequests).toBe(0);
					await c.end();
				});
			});

			test('aborting a QUEUED query drops it without a CancelRequest', async () => {
				await withMock(async (m) => {
					const c = await acquireFromOwnPool(variant.createPool(at(m, { max: 1, pipeline: false })));
					m.setMode('hang');
					const first = c.query('select 1').catch((e) => e); // occupies the connection
					await tick(20);
					const ac = new AbortController();
					const queued = c.query('select 2', [], { signal: ac.signal }).catch((e) => e); // parked behind `first`
					ac.abort();
					expect(await queued).toBeInstanceOf(Error);
					expect(m.cancelRequests).toBe(0); // a queued task never reached the wire
					await c.end(); // settles the hung first query
					await first;
				});
			});

			test('aborting a query pipelined behind another waits for its turn, as it may run', async () => {
				await withMock(async (m) => {
					const c = await pooledConnection(m);
					m.setMode('hang');
					const first = c.query('select 1').catch((e) => e); // occupies the connection
					await tick(20);
					const ac = new AbortController();
					let isSettled = false;
					const piped = c.query('select 2', [], { signal: ac.signal }).catch((e) => e).finally(() => {
						isSettled = true;
					}); // sent behind `first`
					await tick(20);
					ac.abort();
					await tick(20);
					expect(isSettled).toBe(false);
					expect(m.cancelRequests).toBe(0); // the cancel would stop `first`, which the server runs
					await c.end(); // settles both
					expect(await piped).toBeInstanceOf(Error);
					await first;
				});
			});
		});

		describe('a single connection', () => {
			test('rejects a query with timeout or signal before anything is sent', async () => {
				let queries = 0;
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					const signal = new AbortController().signal;
					const columns = { id: 'int4', n: 'int4' } as const;
					const rows = [[1, 1], [2, 2]];
					const results = await Promise.all([
						c.query('select 1', [], { timeout: 1000 } as never).catch((e) => e),
						c.query('select 1', [], { signal } as never).catch((e) => e),
						c.query('select 1', [], { snapshot: '00000003-1', timeout: 1000 } as never).catch((e) => e),
						c.queryTyped('select 1', [], [], { signal } as never).catch((e) => e),
						c.bulkInsert('t', columns, rows, { chunk: 1, timeout: 1000 } as never).catch((e) => e),
						c.bulkUpdate('t', columns, rows, { by: 'id', chunk: 1, signal } as never).catch((e) => e),
						c.copyFrom('copy t from stdin', [], { timeout: 1000 } as never).catch((e) => e),
						c.copyMany('t', columns, rows, { chunk: 1, signal } as never).catch((e) => e),
						c.stream('select 1', [], { timeout: 1000 } as never).next().catch((e) => e),
						c.copyTo('copy t to stdout', { signal } as never).next().catch((e) => e),
					]);
					for (const err of results as Error[]) {
						expect((err as { code?: string }).code).toBe('CANCEL_NEEDS_POOL');
						expect(err.message).toBe(
							'Canceling a query needs a pooled connection. Create the connection with createPool, or remove timeout and signal.',
						);
					}
					expect(queries).toBe(0);
					await c.end();
				}, {
					onQuery: () => {
						queries++;
						return OK();
					},
				});
			});

			test('an early close of stream() reads and drops the rest of the result', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.setMode('hang');
					const it = c.stream('select 1');
					await tick();
					await it.return!();
					await tick();
					expect(m.cancelRequests).toBe(0);
					m.setMode('normal');
					m.finishHung();
					expect((await c.query('select 1')).rows).toEqual([[1]] as never);
					await c.end();
				});
			});

			test('an early close of copyTo() reads and drops the rest of the result', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					m.setMode('hang');
					const it = c.copyTo('copy t to stdout');
					await tick();
					await it.return!();
					await tick();
					expect(m.cancelRequests).toBe(0);
					m.setMode('normal');
					m.finishHung();
					expect((await c.query('select 1')).rows).toEqual([[1]] as never);
					await c.end();
				});
			});

			// A real server ignores a cancel that reaches an idle backend, so only the mock can see a needless one
			test('a stream that is read to the end sends no CancelRequest', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m));
					const it = c.stream('select 1');
					const rows: unknown[] = [];
					for await (const row of it) rows.push(row);
					await it.return!();
					await tick(30);
					expect(rows.length).toBe(1);
					expect(m.cancelRequests).toBe(0);
					await c.end();
				});
			});
		});
	});
}

function reconnect(suite: WireSuite): void {
	suite.describe('reconnect', () => {
		// Graceful reconnect: single-flight recovery (no herd), dead-idle eviction, fatal vs recoverable, acquire timeout,
		// in-flight reject (no replay), end() during an outage, and what the pool's breaker reports when it trips
		const { at, describe, expect, rawServer, test, tick, variant, withMock } = suite;

		describe('pool: single-flight reconnect', () => {
			test('after a restart, ONE probe reconnects and the whole herd is released', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 60, maxMs: 120, acquireTimeoutMs: 5000 } }));
					expect((await pool.query('select 1')).rows.length).toBe(1); // warm up one connection

					m.killActive();
					m.setAvailable(false); // database restarts
					await tick(30);

					const first = pool.execute('select 1'); // eager: this acquire trips the breaker (lazy query() wouldn't run yet)
					await tick(50);
					expect(pool.isDown).toBe(true);

					const before = m.connectAttempts;
					const burst = Promise.all(Array.from({ length: 8 }, () => pool.query('select 1'))); // all wait on the probe
					await tick(250); // several backoff rounds elapse while down
					const attemptsWhileDown = m.connectAttempts - before;
					expect(attemptsWhileDown).toBeLessThan(6); // single-flight: only the probe tried, NOT 9 waiters x rounds

					m.setAvailable(true); // database is back
					const [firstResult, burstResults] = await Promise.all([first, burst]);
					const results = [firstResult, ...burstResults];
					expect(results.every((r) => r.rows.length === 1)).toBe(true); // everyone recovered
					expect(pool.isDown).toBe(false);
					await pool.end();
				});
			}, 15000);

			test('a connection that died while idle is evicted on the next acquire', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m));
					await pool.query('select 1');
					expect(pool.idleCount).toBe(1);
					m.killActive(); // kill the idle connection (server still up)
					await tick(40);
					const r = await pool.query('select 1'); // must drop the dead one and open a fresh one
					expect(r.rows.length).toBe(1);
					await pool.end();
				});
			});
		});

		describe('pool: recoverable vs fatal', () => {
			test('a prolonged outage makes acquire time out (no hang)', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 40, acquireTimeoutMs: 150 } }));
					m.setAvailable(false);
					const err = await pool.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(Error);
					expect((err as Error).message).toMatch(/timed out/);
					await pool.end();
				});
			});

			test('an unrecoverable startup error (auth) breaks the pool — no endless probing', async () => {
				await withMock(async (m) => {
					m.failStartupWith('28P01');
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 30 } }));
					const err = await pool.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('28P01');
					const before = m.connectAttempts;
					await tick(150);
					expect(m.connectAttempts - before).toBe(0); // does not probe a fatal error
					const err2 = await pool.query('select 1').catch((e) => e);
					expect((err2 as PgError).code).toBe('28P01'); // fast-fails as broken
					await pool.end();
				});
			});
		});

		describe('pool: safety', () => {
			test('a mid-query connection loss rejects and is never silently replayed', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m));
					m.setMode('fatal-then-close');
					const err = await pool.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('57P01'); // surfaced to the caller, not hidden+retried
					m.setMode('normal');
					const ok = await pool.query('select 1'); // a NEW query works once the server is healthy
					expect(ok.rows.length).toBe(1);
					await pool.end();
				});
			});

			test('end() during an outage rejects waiting acquirers (no hang)', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 50, acquireTimeoutMs: 5000 } }));
					m.setAvailable(false);
					const waiting = pool.query('select 1').catch((e) => e); // trips down, then waits
					await tick(70);
					await pool.end();
					expect(await waiting).toBeInstanceOf(Error);
				});
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6862
		describe('pool: an acquire that times out while the pool opens its connection', () => {
			// One connection, checked out; a second acquire waits for it. The connection dies, and the pool opens a slow
			// one for the waiter, whose acquire times out first.
			const losesItsOpen = async (m: MockPgServer, then: 'answer' | 'drop') => {
				const pool = variant.createPool(
					at(m, { max: 1, acquireTimeoutMillis: 100, reconnect: { baseMs: 20, maxMs: 40 } }),
				);
				const held = await pool.connect();
				const queued = pool.connect().catch((e: Error) => e);
				await tick(20);
				m.delayStartup(300, then);
				m.killActive();
				await tick(30);
				held.release(); // the dead connection leaves, and the pool opens one for the waiter
				expect(((await queued) as Error).message).toMatch(/timed out/);
				await tick(350); // the open ends, for a caller that gave up
				m.delayStartup(0);
				return pool;
			};

			test('the connection opened for it goes idle, and the pool keeps working', async () => {
				await withMock(async (m) => {
					const pool = await losesItsOpen(m, 'answer');
					expect([pool.size, pool.idleCount]).toEqual([1, 1]);
					for (let i = 0; i < 3; i++) {
						const { client, release } = await pool.connect();
						expect((await client.query('select 1')).rows.length).toBe(1);
						release();
					}
					await pool.end();
				});
			});

			test('an open that fails leaves no waiter behind, and the pool recovers', async () => {
				await withMock(async (m) => {
					const pool = await losesItsOpen(m, 'drop');
					expect(pool.waiting).toBe(0);
					await tick(150); // the probe reconnects
					for (let i = 0; i < 3; i++) {
						const { client, release } = await pool.connect();
						expect((await client.query('select 1')).rows.length).toBe(1);
						release();
					}
					expect([pool.size, pool.idleCount]).toEqual([1, 1]);
					await pool.end();
				});
			});
		});

		describe('single connection: durable reconnect (opt-in)', () => {
			test('reconnects after a drop and runs queries enqueued while down', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 40, maxMs: 80 } }));
					expect((await c.query('select 1')).rows.length).toBe(1);
					m.killActive(); // drop; server still up -> auto-reconnect
					await tick(20);
					expect(c.state).toBe('reconnecting');
					const q = c.query('select 1'); // enqueued during reconnect -> runs after recovery
					expect((await q).rows.length).toBe(1);
					expect(c.state).toBe('ready');
					await c.end();
				});
			});

			test('in-flight query rejects on drop (never replayed); connection then recovers', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 40 } }));
					m.setMode('fatal-then-close');
					const err = await c.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('57P01');
					m.setMode('normal');
					await tick(90); // auto-reconnect
					expect((await c.query('select 1')).rows.length).toBe(1);
					expect(c.state).toBe('ready');
					await c.end();
				});
			});

			test('prepared-statement cache is cleared on reconnect (no 26000 on reuse)', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 40 } }));
					await c.query('select $1::int', [1], { name: 'p1' }); // Parse + cache server-side
					m.killActive(); // restart loses the server-side statement
					await tick(90); // reconnect clears the client cache
					const r = await c.query('select $1::int', [2], { name: 'p1' }); // re-Parses -> must NOT be 26000
					expect(r.rows.length).toBe(1);
					expect(c.state).toBe('ready');
					await c.end();
				});
			});

			test('end() during a failing reconnect settles pending and stops retrying', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 40 } }));
					m.killActive();
					m.setAvailable(false); // drop, server stays down
					await tick(20);
					const pending = c.query('select 1').catch((e) => e);
					await tick(30);
					await c.end();
					expect(await pending).toBeInstanceOf(Error);
					expect(c.state).toBe('closed');
				});
			});

			test('an auth failure during reconnect gives up (no endless retry)', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 30 } }));
					m.setMode('hang');
					const pending = c.query('select 1').catch((e) => e); // hangs -> reliably in-flight
					await tick(20);
					m.failStartupWith('28P01');
					m.killActive(); // drop; every reconnect now hits 28P01
					expect(await pending).toBeInstanceOf(Error); // in-flight rejected (no replay)
					await tick(90);
					expect(c.state).toBe('closed'); // gave up on the fatal auth error
					const a = m.connectAttempts;
					await tick(90);
					expect(m.connectAttempts).toBe(a); // and stopped retrying
					await c.end();
				});
			});
		});

		describe('single connection: reconnect limits and the onReconnect hook', () => {
			test('maxRetries: after that many failed attempts it gives up, rejecting what waited', async () => {
				await withMock(async (m) => {
					const c = await variant.connect(at(m, { reconnect: { baseMs: 10, maxMs: 20, maxRetries: 2 } as never }));
					m.killActive();
					m.setAvailable(false); // the server stays down
					await tick(5);
					const err = (await c.query('select 1').catch((e: unknown) => e)) as Error;
					expect(err.message).toMatch(/^reconnect failed after 2 attempts: /);
					expect(c.state).toBe('closed');
					const attempts = m.connectAttempts;
					await tick(100);
					expect(m.connectAttempts).toBe(attempts); // no attempt after giving up
					await expect(c.execute('select 1')).rejects.toThrow(/connection is closed/);
				});
			});

			test('onReconnect fires once per attempt with its number and the error that ended the session', async () => {
				await withMock(async (m) => {
					const seen: { attempt: number; error: string }[] = [];
					const c = await variant.connect(at(m, {
						reconnect: { baseMs: 20, maxMs: 40 },
						plugins: [
							{
								name: 'recorder',
								onReconnect: ({ attempt, error }) => void seen.push({ attempt, error: error.message }),
							},
							{
								name: 'thrower',
								onReconnect: () => {
									throw new Error('a plugin that throws breaks nothing');
								},
							},
						],
					}));
					m.killActive();
					m.setAvailable(false);
					await tick(70); // two or more attempts fail while down
					m.setAvailable(true);
					expect((await c.query('select 1')).rows.length).toBe(1);
					expect(c.state).toBe('ready');
					expect(seen.length).toBeGreaterThanOrEqual(2);
					expect(seen.map((s) => s.attempt)).toEqual(seen.map((_, i) => i));
					expect(seen.every((s) => s.error === seen[0]!.error)).toBe(true); // the drop that started the reconnect
					await c.end();
				});
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6759
		describe('the onConnect and onDisconnect hooks: once for each connection, a reconnect in between', () => {
			type Hook = { hook: string; host: string | undefined; pid: number | undefined; error?: string | undefined };
			const recorder = (seen: Hook[]) => [
				{
					name: 'recorder',
					onConnect: ({ host, backendPid }: { host?: string | undefined; backendPid?: number | undefined }) =>
						void seen.push({ hook: 'connect', host, pid: backendPid }),
					onReconnect: ({ host, backendPid }: { host?: string | undefined; backendPid?: number | undefined }) =>
						void seen.push({ hook: 'reconnect', host, pid: backendPid }),
					onDisconnect: (
						{ error, host, backendPid }: {
							error?: Error | undefined;
							host?: string | undefined;
							backendPid?: number | undefined;
						},
					) => void seen.push({ hook: 'disconnect', host, pid: backendPid, error: error?.message }),
				},
				{
					name: 'thrower',
					onDisconnect: () => {
						throw new Error('a plugin that throws breaks nothing');
					},
				},
			];
			const hooks = (seen: Hook[]) => seen.map((h) => h.hook);
			// every hook names the host onConnect named
			const sameHost = (seen: Hook[]) => {
				expect(typeof seen[0]!.host).toBe('string');
				expect(seen.every((h) => h.host === seen[0]!.host)).toBe(true);
			};

			test('a drop it reconnects after calls only onReconnect, and end() closes it with no error', async () => {
				await withMock(async (m) => {
					const seen: Hook[] = [];
					const c = await variant.connect(at(m, { reconnect: { baseMs: 20, maxMs: 40 }, plugins: recorder(seen) }));
					m.killActive();
					await tick(150);
					expect((await c.query('select 1')).rows.length).toBe(1);
					await c.end();
					await c.end();
					expect(hooks(seen)).toEqual(['connect', 'reconnect', 'disconnect']);
					const [connect, reconnect, disconnect] = seen;
					expect(typeof connect!.pid).toBe('number');
					expect(reconnect!.pid).toBe(connect!.pid); // the backend whose connection was lost
					expect(typeof disconnect!.pid).toBe('number');
					expect(disconnect!.pid).not.toBe(connect!.pid); // the backend it reconnected to
					expect(disconnect!.error).toBeUndefined();
					sameHost(seen);
				});
			});

			test('a drop without reconnect closes it with its error, and end() after it adds nothing', async () => {
				await withMock(async (m) => {
					const seen: Hook[] = [];
					const c = await variant.connect(at(m, { reconnect: false, plugins: recorder(seen) }));
					m.killActive();
					await tick(50);
					expect(c.state).toBe('closed');
					await c.end();
					expect(hooks(seen)).toEqual(['connect', 'disconnect']);
					expect(seen[1]!.error).toMatch(/./);
					expect(seen[1]!.pid).toBe(seen[0]!.pid);
					sameHost(seen);
				});
			});

			test('a reconnect that gives up closes it with its error', async () => {
				await withMock(async (m) => {
					const seen: Hook[] = [];
					const c = await variant.connect(at(m, {
						reconnect: { baseMs: 10, maxMs: 20, maxRetries: 2 } as never,
						plugins: recorder(seen),
					}));
					m.killActive();
					m.setAvailable(false);
					await tick(150);
					expect(c.state).toBe('closed');
					await c.end();
					expect(hooks(seen)).toEqual(['connect', 'reconnect', 'reconnect', 'disconnect']);
					expect(seen[3]!.error).toMatch(/^reconnect failed after 2 attempts: /);
					// no attempt connected: every hook names the backend that was lost
					expect(seen.every((h) => h.pid === seen[0]!.pid)).toBe(true);
					sameHost(seen);
				});
			});

			test('a connect that fails calls neither, and end() while it reconnects closes it with no error', async () => {
				await withMock(async (m) => {
					const seen: Hook[] = [];
					m.setAvailable(false);
					await expect(variant.connect(at(m, { reconnect: false, plugins: recorder(seen) }))).rejects.toThrow();
					expect(seen).toEqual([]);
					m.setAvailable(true);
					const c = await variant.connect(at(m, { reconnect: { baseMs: 20, maxMs: 40 }, plugins: recorder(seen) }));
					m.killActive();
					m.setAvailable(false);
					await tick(70); // reconnect attempts fail while the server is down
					await c.end();
					expect(hooks(seen).filter((h) => h !== 'reconnect')).toEqual(['connect', 'disconnect']);
					expect(hooks(seen)).toContain('reconnect');
					const disconnect = seen.at(-1)!;
					expect(disconnect.error).toBeUndefined();
					expect(disconnect.pid).toBe(seen[0]!.pid);
					sameHost(seen);
				});
			});

			test("a pool's connections each call them: closed on its idle timeout, and on pool.end()", async () => {
				await withMock(async (m) => {
					const seen: Hook[] = [];
					const pool = variant.createPool(at(m, { max: 2, idleTimeoutMillis: 50, plugins: recorder(seen) }));
					await pool.query('select 1');
					await tick(150); // the idle connection closes
					expect(hooks(seen)).toEqual(['connect', 'disconnect']);
					await Promise.all([pool.connect(), pool.connect()]);
					await pool.end();
					expect(hooks(seen)).toEqual(['connect', 'disconnect', 'connect', 'connect', 'disconnect', 'disconnect']);
					// each connection closes once, naming its own backend
					const pids = (hook: string) => seen.filter((h) => h.hook === hook).map((h) => h.pid).sort();
					expect(new Set(pids('connect')).size).toBe(3);
					expect(pids('disconnect')).toEqual(pids('connect'));
					sameHost(seen);
				});
			});
		});

		describe('pool breaker: the tripping error survives', () => {
			test('a recovery timeout carries the outage as `cause` and names it in the message', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(
						at(m, { connectTimeout: 200, reconnect: { baseMs: 30, acquireTimeoutMs: 250 } }),
					);
					m.setAvailable(false); // connections are refused from here on
					const err = await pool.query('select 1').catch((e) => e) as Error;
					expect(err.message).toMatch(/timed out/);
					expect(err.message).toMatch(/last error:/); // the cause is IN the message, not only attached
					expect(err.cause).toBeInstanceOf(Error); // …and attached, for programmatic handling
					expect(pool.lastError).toBeInstanceOf(Error); // and readable off the pool while it is down
					await pool.end();
				});
			});

			test("the timeout Error's stack names the query path, not Timeout._onTimeout", async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(
						at(m, { connectTimeout: 200, reconnect: { baseMs: 30, acquireTimeoutMs: 250 } }),
					);
					m.setAvailable(false);
					const err = await pool.query('select 1').catch((e) => e) as Error;
					// Built when waitForRecovery() is ENTERED. Constructed inside the setTimeout callback instead, the whole
					// stack is `at Timeout._onTimeout`. Frames only: whether the stack starts with the message differs between
					// runtimes. A shared query enters through _run, a checkout through acquire.
					const frames = err.stack!.split('\n').slice(1).join('\n');
					expect(frames).toContain('waitForRecovery');
					expect(frames).toMatch(/\bat (?:\S+\.)?(?:acquire|_run) /);
					expect(frames).not.toContain('Timeout._onTimeout');
					await pool.end();
				});
			});
		});

		describe('pool breaker: a STALLED probe attempt does not outlive the waiters', () => {
			// A server that refuses the first connection, then accepts and NEVER answers the startup message — how a proxy
			// behaves when it takes the socket and stalls the session. The first refusal trips the breaker; every probe
			// attempt afterwards hangs until something bounds it.
			test('the probe keeps iterating (bounded per attempt) instead of hanging for connectTimeout', async () => {
				let accepted = 0;
				const port = await rawServer((s) => {
					if (accepted++ === 0) s.destroy(); // first attempt fails fast -> trips the breaker
					// later attempts: hold the socket open, answer nothing
				});
				const pool = variant.createPool(variant.config(port, {
					user: 'u',
					database: 'd',
					password: '',
					connectTimeout: 30000, // the real-world default: MUST NOT bound the probe loop
					reconnect: { baseMs: 20, maxMs: 40, acquireTimeoutMs: 900 },
				}));
				const err = await pool.query('select 1').catch((e) => e) as Error;
				expect(err.message).toMatch(/timed out/);
				expect(accepted).toBeGreaterThanOrEqual(3); // 1 refusal + ≥2 evaluated probe attempts in a 900ms window
				await pool.end();
			}, 15000);

			test('probeConnectTimeoutMs is capped by connectTimeout (never longer than the caller allows)', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(at(m, {
						connectTimeout: 50,
						reconnect: { baseMs: 20, acquireTimeoutMs: 200, probeConnectTimeoutMs: 10000 },
					}));
					m.setAvailable(false);
					await pool.query('select 1').catch(() => {});
					m.setAvailable(true);
					await tick(120);
					expect((await pool.query('select 1')).rows.length).toBe(1); // recovers; the probe was never stuck on 10s
					await pool.end();
				});
			});
		});

		describe('pool breaker: classify()', () => {
			test('08004 (server rejected the connection) fails fast instead of probing silently', async () => {
				await withMock(async (m) => {
					m.failStartupWith('08004', 'no pg_hba.conf entry for host');
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 20 } }));
					const err = await pool.query('select 1').catch((e) => e);
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('08004');
					const before = m.connectAttempts;
					await tick(120);
					expect(m.connectAttempts - before).toBe(0); // no probe loop behind a generic timeout
					await pool.end();
				});
			});

			test("a provider's disabled-endpoint refusal surfaces its own message", async () => {
				await withMock(async (m) => {
					m.failStartupWith('XX000', 'The endpoint has been disabled. Enable it using Neon API and retry.');
					const pool = variant.createPool(at(m, { reconnect: { baseMs: 20, acquireTimeoutMs: 5000 } }));
					const err = await pool.query('select 1').catch((e) => e);
					expect((err as Error).message).toMatch(/endpoint has been disabled/); // not "timed out … waiting to recover"
					await pool.end();
				});
			});

			test('a plain outage is still TRANSIENT — the pool recovers on its own (53300/57P03 class)', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(
						at(m, { connectTimeout: 200, reconnect: { baseMs: 30, acquireTimeoutMs: 4000 } }),
					);
					m.setAvailable(false);
					const waiting = pool.execute('select 1'); // eager: this acquire trips the breaker (query() is lazy)
					await tick(80);
					expect(pool.isDown).toBe(true);
					m.setAvailable(true);
					expect((await waiting).rows.length).toBe(1); // never latched permanently broken
					expect(pool.isDown).toBe(false);
					await pool.end();
				});
			});

			// A misconfiguration is not an outage: the Connection constructor validates the config before any I/O, so what
			// it throws throws on every retry. It carries no SQLSTATE, so classify() used to call it 'unavailable': the
			// breaker tripped, every acquire waited the full acquireTimeout, and the probe re-ran the constructor forever.
			test('a config error (a NUL in `options`) fails fast instead of masquerading as an outage', async () => {
				let dialed = 0;
				const port = await rawServer((s) => {
					dialed++;
					s.destroy();
				});
				const pool = variant.createPool(variant.config(port, {
					user: 'u',
					database: 'd',
					options: '-c search_path=a\0b',
					reconnect: { baseMs: 20, acquireTimeoutMs: 5000 },
				}));
				const t0 = Date.now();
				const err = await pool.query('select 1').catch((e) => e) as Error;
				expect(err.message).toMatch(/startup parameter options contains NUL/);
				expect(Date.now() - t0).toBeLessThan(1000); // was the full acquireTimeout
				await tick(100);
				expect(pool.isDown).toBe(false); // never entered recovery
				expect(dialed).toBe(0);
				await pool.end();
			});
		});

		// The probe's backoff was a bare setTimeout, so a pool ended mid-round left it armed: Node/Bun delay process exit
		// until it fires (up to reconnect.maxMs), and Deno's leak sanitizer fails the test outright
		describe('pool breaker: the probe backoff timer does not outlive end()', () => {
			test('end() during a backoff round clears the pending timer', async () => {
				const BACKOFF = 400;
				const live = new Map<unknown, number>();
				const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
				// the timer's arguments go on to `fn`: runtimes schedule their own callbacks with them (Bun's `node:net`
				// emits `listening` via `setTimeout(emitListeningNextTick, 0, self)`)
				globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
					const id = realSet(() => {
						live.delete(id);
						fn(...rest);
					}, ms);
					live.set(id, ms ?? 0);
					return id;
				}) as typeof setTimeout;
				globalThis.clearTimeout = ((id?: unknown) => {
					live.delete(id);
					realClear(id as Parameters<typeof realClear>[0]);
				}) as typeof clearTimeout;
				// nothing listens there: the first acquire trips the breaker, then the probe naps for BACKOFF
				const port = await rawServer((s) => s.destroy());
				try {
					const pool = variant.createPool(variant.config(port, {
						user: 'u',
						database: 'db',
						connectTimeout: 200,
						reconnect: { baseMs: BACKOFF, maxMs: BACKOFF, acquireTimeoutMs: 100 },
					}));
					await pool.execute('select 1').catch(() => {}); // eager: query() is lazy and would never trip it
					await tick(60); // now inside the backoff nap
					const naps = () => [...live.values()].filter((ms) => ms >= BACKOFF / 2); // the jittered nap: [maxMs/2, maxMs]
					expect(naps().length).toBe(1); // the nap is armed…
					await pool.end();
					expect(naps()).toEqual([]); // …and end() disarmed it
				} finally {
					globalThis.setTimeout = realSet;
					globalThis.clearTimeout = realClear;
					for (const id of live.keys()) realClear(id as Parameters<typeof realClear>[0]);
				}
			});

			test('recovery clears it too, and the loop stops probing', async () => {
				await withMock(async (m) => {
					const pool = variant.createPool(
						at(m, { connectTimeout: 200, reconnect: { baseMs: 40, maxMs: 60, acquireTimeoutMs: 4000 } }),
					);
					m.setAvailable(false);
					const waiting = pool.execute('select 1');
					await tick(80);
					expect(pool.isDown).toBe(true);
					m.setAvailable(true);
					expect((await waiting).rows.length).toBe(1);
					const after = m.connectAttempts;
					await tick(200); // several backoff rounds' worth: a live nap would have kept probing
					expect(m.connectAttempts).toBe(after);
					await pool.end();
				});
			});
		});
	});
}

function handshake(suite: WireSuite): void {
	suite.describe('handshake', () => {
		// The startup handshake against scripted servers: authentication requests the client can't answer, and a
		// replication connection's login, failures and connect timeout
		const { describe, expect, rawServer, test, variant, withMock } = suite;

		/** A server that answers the startup packet with `reply`, or with nothing at all */
		const scripted = (reply?: Buffer) =>
			rawServer((s) =>
				s.once('data', () => {
					if (reply) s.write(reply);
				})
			);
		/** A server that answers the startup packet with `reply` and resolves `closed` when the client closes the socket */
		const watched = async (reply: Buffer) => {
			let onClose!: () => void;
			const closed = new Promise<void>((r) => (onClose = r));
			const port = await rawServer((s) => {
				s.on('close', () => onClose());
				s.once('data', () => s.write(reply));
			});
			return { port, closed };
		};
		const target = (port: number, o: Partial<PoolConfig> = {}) =>
			variant.config(port, { user: 'u', password: 'p', database: 'd', connectTimeout: 2000, ...o });

		describe('authentication requests the client cannot answer', () => {
			test('an unknown request code: the connection rejects, naming it', async () => {
				const port = await scripted(authRequest(7)); // GSSAPI
				await expect(variant.connect(target(port))).rejects.toThrow('unsupported authentication request: 7');
			});

			test('SASL without SCRAM-SHA-256: the connection rejects, naming the offered mechanisms', async () => {
				const port = await scripted(saslMechanisms('SCRAM-SHA-1', 'OAUTHBEARER'));
				await expect(variant.connect(target(port))).rejects.toThrow(
					'unsupported SASL mechanisms: SCRAM-SHA-1, OAUTHBEARER',
				);
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6729: an open socket keeps a Worker active
		describe('a TLS upgrade that fails closes the socket', () => {
			// fails, as Deno has no test timeout to end the wait
			const closes = async (closed: Promise<void>) => {
				let timer!: ReturnType<typeof setTimeout>;
				const open = new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('the socket stayed open')), 2000);
				});
				await Promise.race([closed, open]).finally(() => clearTimeout(timer));
			};

			test("the server refusing TLS ('N')", async () => {
				const { port, closed } = await watched(Buffer.from('N'));
				await expect(variant.connect(target(port, { ssl: true }))).rejects.toThrow(/TLS/);
				await closes(closed);
			});

			test('the server never answering the SSLRequest, past connectTimeout', async () => {
				let onClose!: () => void;
				const closed = new Promise<void>((r) => (onClose = r));
				// reading, it sees the client end
				const port = await rawServer((s) => s.on('close', () => onClose()).resume());
				const e = await variant.connect(target(port, { ssl: true, connectTimeout: 100 })).catch((e: Error) => e);
				expect((e as Error).name).toBe('ConnectTimeoutError');
				await closes(closed);
			});
		});

		describe('replication connection', () => {
			const replication = (c: PoolConfig) => variant.replication!(c);

			test('rejects an unknown request code the way a query connection does', async () => {
				const port = await scripted(authRequest(7));
				await expect(replication(target(port))).rejects.toThrow('unsupported authentication request: 7');
			});

			test('logs in with a cleartext password, and reports 0/0 before it has received anything', async () => {
				await withMock(async (m) => {
					const repl = await replication(suite.at(m, { password: 'secret' }));
					try {
						expect(repl.lastReceivedLsn).toBe('0/0');
						expect(repl.flushedLsn).toBe('0/0');
					} finally {
						repl.end();
					}
				}, { auth: 'cleartext' });
			});

			// The server sends its error and keeps the socket open, so only the client can close it
			test('a rejected login closes the socket: a failed connect leaves no connection open', async () => {
				const fields = Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed for user "u"\0\0');
				const { port, closed } = await watched(Buffer.concat([Buffer.from('E'), i32(4 + fields.length), fields]));
				await expect(replication(target(port))).rejects.toThrow(/password authentication failed/);
				await closed;
			});

			test('a failed auth step closes the socket too', async () => {
				const { port, closed } = await watched(authRequest(7));
				await expect(replication(target(port))).rejects.toThrow(/request: 7/);
				await closed;
			});

			test('a server that never answers: connect rejects after connectTimeout', async () => {
				const port = await scripted();
				const t0 = Date.now();
				await expect(replication(target(port, { connectTimeout: 150 }))).rejects.toThrow(
					'replication connect timed out after 150ms',
				);
				expect(Date.now() - t0).toBeLessThan(1500);
			});
		});
	});
}

/** Runs the shared wire tests on `variant`, then its own tests */
export function runWireUnitTests(variant: WireVariant, { runner, skipTests, addTests }: WireSuiteOptions): void {
	const suite = wireSuiteFor(variant, runner, skipTests);
	if (variant.setup) runner.beforeAll(() => variant.setup!(), 30_000);
	if (variant.teardown) runner.afterAll(() => variant.teardown!(), 30_000);
	tests(suite);
	// the variant's own tests are never skipped
	addTests?.(wireSuiteFor(variant, runner));
	suite.checkSkips();
}
