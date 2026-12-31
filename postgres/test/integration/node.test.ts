// The shared driver tests on @drizzle-team/postgres (node:net/tls) against the local cluster, or DRIZZLE_POSTGRES_TEST_URL,
// and the tests only this entry can run: its own config resolution, TLS through node:tls, raw-socket peers.
// Also: the driver over an injected Web-stream transport (what the deno and cf entries provide).
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import fs, { readdirSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os, { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import util from 'node:util';
import { md5Password, scram } from '../../src/auth.ts';
import type { CodegenCol } from '../../src/decode.ts';
import { encodeParam, quoteIdent, quoteLiteral } from '../../src/encode.ts';
import { geometry } from '../../src/geometry.ts';
import * as entry from '../../src/index.ts';
import {
	connect,
	Connection,
	ConnectTimeoutError,
	createPool,
	defineType,
	isConnectFailed,
	isConnectionLost,
	PgError,
	type PoolConfig,
	replication,
	rollbackError,
} from '../../src/index.ts';
import { W } from '../../src/protocol.ts';
import type { Suite } from '../common/context.ts';
import { runCommonTests } from '../common/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { LOCAL_CONFIG, REMOTE, SERVER_CA_PATH, TEST_CONFIG, TEST_TIMEOUT, VARIANT } from '../helpers/db.ts';
import { DECODE_CASES, DECODE_SQL } from '../helpers/decode-options-cases.ts';
import { dropProxy } from '../helpers/drop-proxy.ts';

const url = REMOTE
	? TEST_CONFIG.url
	: `postgres://${LOCAL_CONFIG.user}:${LOCAL_CONFIG.password}@${LOCAL_CONFIG.host}:${LOCAL_CONFIG.port}/${LOCAL_CONFIG.database}`;

runCommonTests({
	connect: (o) => entry.connect({ ...TEST_CONFIG, decode: VARIANT, ...o }),
	pool: (o) => entry.createPool({ ...TEST_CONFIG, decode: VARIANT, ...o }),
	config: TEST_CONFIG,
	url,
	reference: (o) => entry.connect({ ...TEST_CONFIG, decode: VARIANT, ...o, options: '-c TimeZone=UTC' }),
	entry,
	decode: VARIANT,
	timeout: TEST_TIMEOUT,
}, {
	runner: bunRunner,
	skipTests: (REMOTE
		? [
			// the local fixture password
			'password is not enumerable on the connection config',
			// a managed provider (Neon) virtualizes the reported backend pid, so terminating it by that pid does nothing
			'socket close mid-query (self-terminate) rejects in-flight; later query rejects "connection is closed"',
			// needs CREATE DATABASE
			'a database whose default DateStyle is German',
		]
		: []),
	addTests: nodeTests,
});

/** The tests only the node entry can run */
function nodeTests(suite: Suite): void {
	suite.describe('node: connection config', () => {
		// Domain: "connection-config" — how Connection normalizes ConnectConfig, resolves
		// PG* env vars / OS defaults, builds the startup packet, and settles connect
		// success/failure. Grounded in src/connection.ts (object-only config; no URL parser).
		// --- env sandboxing: save/clear/restore the PG* keys Drizzle Postgres might read ---
		const { TEST_CONFIG, afterAll, caught, describe, expect, test } = suite;
		const PG_KEYS = [
			'PGHOST',
			'PGPORT',
			'PGUSER',
			'PGPASSWORD',
			'PGDATABASE',
			'PGUSERNAME',
			'PGAPPNAME',
			'PGCONNECT_TIMEOUT',
			'PGOPTIONS',
			'PGSSLMODE',
		] as const;
		type EnvSnap = Record<string, string | undefined>;
		function snapshotEnv(): EnvSnap {
			const s: EnvSnap = {};
			for (const k of PG_KEYS) s[k] = process.env[k];
			return s;
		}
		function restoreEnv(s: EnvSnap): void {
			for (const k of PG_KEYS) {
				if (s[k] === undefined) delete process.env[k];
				else process.env[k] = s[k]!;
			}
		}
		function clearEnv(): void {
			for (const k of PG_KEYS) delete process.env[k];
		}
		/** Run `body` with a fully clean PG* env, then restore. */
		function withCleanEnv<T>(body: () => T): T {
			const s = snapshotEnv();
			try {
				clearEnv();
				return body();
			} finally {
				restoreEnv(s);
			}
		}
		/** Run `body` with the given PG* overrides applied on top of a clean env. */
		function withEnv<T>(over: EnvSnap, body: () => T): T {
			const s = snapshotEnv();
			try {
				clearEnv();
				for (const k of Object.keys(over)) {
					const v = over[k];
					if (v !== undefined) process.env[k] = v;
				}
				return body();
			} finally {
				restoreEnv(s);
			}
		}

		describe('config defaults & precedence (object config)', () => {
			test('new Connection({}) with a clean env yields the documented defaults', () => {
				withCleanEnv(() => {
					const c = new Connection({});
					expect(c.cfg.host).toBe('localhost');
					expect(c.cfg.port).toBe(5432);
					expect(c.cfg.applicationName).toBe('drizzle-postgres');
					expect(c.cfg.connectTimeout).toBe(30000);
				});
			});

			test('password is non-enumerable on cfg and defaults to empty string when unset', () => {
				withCleanEnv(() => {
					const c = new Connection({});
					expect(Object.keys(c.cfg)).not.toContain('password'); // hidden from console.log/JSON
					expect(JSON.stringify(c.cfg)).not.toContain('password');
					expect(c.cfg.password).toBe(''); // still directly readable; '' not undefined
				});
			});

			test('explicit host wins over PGHOST', () => {
				withEnv({ PGHOST: 'env-host.example' }, () => {
					expect(new Connection({ host: 'explicit-host' }).cfg.host).toBe('explicit-host');
				});
			});

			test('explicit port/user/database/password each override their PG* env counterpart', () => {
				withEnv({ PGPORT: '6000', PGUSER: 'envuser', PGDATABASE: 'envdb', PGPASSWORD: 'envpw' }, () => {
					const c = new Connection({ port: 7000, user: 'cfguser', database: 'cfgdb', password: 'cfgpw' });
					expect(c.cfg.port).toBe(7000);
					expect(c.cfg.user).toBe('cfguser');
					expect(c.cfg.database).toBe('cfgdb');
					expect(c.cfg.password).toBe('cfgpw');
				});
			});

			test('database defaults to the resolved user when neither config.database nor PGDATABASE is set', () => {
				withEnv({ PGUSER: 'rolex' }, () => {
					const c = new Connection({});
					expect(c.cfg.user).toBe('rolex');
					expect(c.cfg.database).toBe('rolex'); // matches libpq/psql: db defaults to user
				});
			});

			test('a wrong option key (username instead of user) is silently ignored — falls through to PGUSER, never a silent wrong-role', () => {
				withEnv({ PGUSER: 'realuser' }, () => {
					// `username` is not part of ConnectConfig; cast through unknown to feed the footgun.
					const c = new Connection({ username: 'bogus' } as unknown as Record<string, never>);
					expect(c.cfg.user).toBe('realuser'); // NOT 'bogus'
				});
			});

			test('connect() does not mutate the user-supplied config object', async () => {
				const input: Record<string, unknown> = { ...TEST_CONFIG };
				const before = structuredClone(input);
				const c = new Connection(input as typeof TEST_CONFIG);
				try {
					await c.connect();
				} finally {
					await c.end();
				}
				expect(input).toEqual(before);
			});

			test('connect() is idempotent — two calls return the same promise / one socket', async () => {
				const c = new Connection(TEST_CONFIG);
				try {
					const p1 = c.connect();
					const p2 = c.connect();
					expect(p1).toBe(p2);
					await p1;
					expect(c.state).toBe('ready');
				} finally {
					await c.end();
				}
			});
		});

		describe('port / host coercion footguns', () => {
			test("port:'5433' (string) is passed through as-is (|| returns the truthy string; NOT coerced to a number)", () => {
				// note: config.port is only Number()-coerced when it comes from PGPORT; an explicit
				// string config.port short-circuits `config.port || Number(PGPORT) || 5432` unchanged.
				withCleanEnv(() => {
					expect(new Connection({ port: '5433' as unknown as number }).cfg.port).toBe('5433' as unknown as number);
				});
			});

			test('port:0 is falsy and falls through to the default 5432 (0 is not honored)', () => {
				withCleanEnv(() => {
					expect(new Connection({ port: 0 }).cfg.port).toBe(5432);
				});
			});

			test('non-numeric PGPORT → NaN (falsy) → 5432, never NaN passed to net.connect', () => {
				withEnv({ PGPORT: 'not-a-number' }, () => {
					const c = new Connection({});
					expect(Number.isNaN(c.cfg.port)).toBe(false);
					expect(c.cfg.port).toBe(5432);
				});
			});

			test("empty-string PGPORT='' → falsy → 5432 (no NaN)", () => {
				withEnv({ PGPORT: '' }, () => {
					expect(new Connection({}).cfg.port).toBe(5432);
				});
			});

			test('undefined host with no PGHOST defaults to localhost (no misleading SSL error)', () => {
				withCleanEnv(() => {
					expect(new Connection({ host: undefined }).cfg.host).toBe('localhost');
				});
			});
		});

		describe('environment-variable resolution (PG*)', () => {
			test('PGUSER is used when config.user is unset', () => {
				withEnv({ PGUSER: 'pgenvuser' }, () => {
					expect(new Connection({}).cfg.user).toBe('pgenvuser');
				});
			});

			test('PGDATABASE is used when config.database is unset', () => {
				withEnv({ PGUSER: 'u1', PGDATABASE: 'pgenvdb' }, () => {
					expect(new Connection({}).cfg.database).toBe('pgenvdb');
				});
			});

			test('PGPASSWORD is used when config.password is unset; explicit empty string wins over PGPASSWORD (?? only falls back on null/undefined)', () => {
				withEnv({ PGPASSWORD: 'frompgenv' }, () => {
					expect(new Connection({}).cfg.password).toBe('frompgenv');
					expect(new Connection({ password: '' }).cfg.password).toBe(''); // empty string honored
				});
			});

			test('PG* env set AFTER import but BEFORE construct is honored (read in constructor, not snapshotted)', () => {
				withEnv({ PGHOST: 'late-host.example', PGPORT: '5599' }, () => {
					const c = new Connection({});
					expect(c.cfg.host).toBe('late-host.example');
					expect(c.cfg.port).toBe(5599);
				});
			});

			test('GUARD: Drizzle Postgres reads PGUSER only, not PGUSERNAME', () => {
				withEnv({ PGUSERNAME: 'libpq-does-not-define-this' }, () => {
					const c = new Connection({});
					expect(c.cfg.user).not.toBe('libpq-does-not-define-this');
				});
			});

			test('PGHOST/PGPORT/PGUSER/etc. from env drive a real connect — SELECT 1 returns rows', async () => {
				const c = await withEnv(
					{
						PGHOST: String(TEST_CONFIG.host),
						PGPORT: String(TEST_CONFIG.port),
						PGUSER: String(TEST_CONFIG.user),
						PGPASSWORD: String(TEST_CONFIG.password),
						PGDATABASE: String(TEST_CONFIG.database),
					},
					() => connect({}), // no fields in config — everything resolved from env at construct time
				);
				try {
					const r = await c.query('select 1 as one');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		describe('default-user fallback', () => {
			test('with config.user and PGUSER both unset, cfg.user is the OS username (non-empty) and drives the db default', () => {
				withCleanEnv(() => {
					const c = new Connection({});
					const osUser = (() => {
						try {
							return os.userInfo().username;
						} catch {
							return process.env.USER || process.env.USERNAME || 'postgres';
						}
					})();
					expect(typeof c.cfg.user).toBe('string');
					expect(c.cfg.user.length).toBeGreaterThan(0);
					expect(c.cfg.user).toBe(osUser);
					expect(c.cfg.database).toBe(c.cfg.user); // resolved user also drives the database default
				});
			});

			// os.userInfo() throwing is hard to stub reliably without leaking module mocks; the
			// USER → USERNAME → 'postgres' fallback chain (src/connection.ts:40-42) is covered by reading.
			test.todo('when os.userInfo() throws, fallback chain is USER → USERNAME → postgres, never undefined', () => {});
		});

		describe('connect chaos: non-Postgres peer & mid-handshake close', () => {
			const servers: net.Server[] = [];
			afterAll(() => {
				for (const s of servers) {
					try {
						s.close();
					} catch { /* */ }
				}
			});

			function listen(onConn: (sock: net.Socket) => void): Promise<number> {
				return new Promise((resolve) => {
					const srv = net.createServer(onConn);
					servers.push(srv);
					srv.listen(0, '127.0.0.1', () => {
						resolve((srv.address() as net.AddressInfo).port);
					});
				});
			}

			test('a socket closed by the peer mid-handshake rejects connect (no silent hang)', async () => {
				const port = await listen((sock) => {
					sock.destroy();
				}); // drop immediately, before any auth/ReadyForQuery
				const c = new Connection({ ...TEST_CONFIG, host: '127.0.0.1', port, connectTimeout: 3000 });
				const err = await caught(() => c.connect());
				expect(err).toBeInstanceOf(Error);
				expect(c.state).toBe('closed');
			}, 6000);

			test('a non-Postgres peer (garbage/HTTP bytes) fails fast, not an infinite loop', async () => {
				const port = await listen((sock) => {
					sock.on('data', () => {
						try {
							sock.write(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n'));
							sock.end();
						} catch { /* */ }
					});
				});
				const c = new Connection({ ...TEST_CONFIG, host: '127.0.0.1', port, connectTimeout: 3000 });
				const err = await caught(() => c.connect());
				expect(err).toBeInstanceOf(Error);
				expect(c.state).toBe('closed');
			}, 6000);
		});

		describe('roadmap: not implemented in Drizzle Postgres (object-only config)', () => {
			test('GUARD: a connection-string is not silently char-indexed into a config object', () => {
				withCleanEnv(() => {
					// No URL parser exists. A string is not a valid ConnectConfig; the host must
					// still default to localhost rather than being picked apart character-by-character.
					const c = new Connection('postgres://u:p@h:5433/db' as unknown as Record<string, never>);
					expect(c.cfg.host).toBe('localhost');
					expect(c.cfg.port).toBe(5432);
				});
			});

			test.todo('percent-decode special chars in a URL password (p%40ss%23 → p@ss#, %2F → /)', () => {});
			test.todo('URL with no pathname defaults database to the username', () => {});
			test.todo('honor PGCONNECT_TIMEOUT / PGAPPNAME / PGOPTIONS / PGSSLMODE env vars', () => {});
			test.todo('forward an options/search_path/TimeZone/DateStyle connect-time startup param', () => {});
			test.todo('reject a non-string/object startup value with a clear validation error', () => {});
			test.todo('connect over a unix domain socket when host is a socket directory path', () => {});
			test.todo('no .s.PGSQL.<port> double-append on a unix socket path', () => {});
			test.todo('resolve service= / pg_service.conf (out of scope)', () => {});
			test.todo('multi-host / target_session_attrs / DNS round-robin failover (roadmap)', () => {});
			test.todo('inject a custom Duplex stream / pre-connected socket (roadmap)', () => {});
		});

		describe('channel_binding (SCRAM without channel binding)', () => {
			const base = () => {
				const { host, port, user, password, database } = TEST_CONFIG as {
					host: string;
					port: number;
					user: string;
					password: string;
					database: string;
				};
				return `postgres://${user}:${password}@${host}:${port}/${database}`;
			};
			test('require over PLAIN TCP throws loudly (binding needs TLS); prefer/disable connect as today', async () => {
				const err = await caught(() => connect(`${base()}?channel_binding=require`));
				expect((err as Error).message).toMatch(/channel_binding=require needs TLS/);
				expect((err as Error).message).toContain('Enable `ssl`'); // names the field to set…
				expect((err as Error).message).toContain('`channel_binding=prefer`'); // …and the stance to fall back to
				const c = await connect(`${base()}?channel_binding=prefer`);
				try {
					expect((await c.query('select 1 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 1 });
				} finally {
					await c.end();
				}
			});
			test('an unknown channel_binding value fails URL parsing like libpq', async () => {
				const err = await caught(() => connect(`${base()}?channel_binding=maybe`));
				expect((err as Error).message).toMatch(/invalid channel_binding value "maybe"/);
				expect((err as Error).message).toContain('`disable` | `prefer` | `require`'); // lists what IS accepted
			});
		});

		describe('connect lifecycle: a server that is not there', () => {
			test('a refused endpoint (127.0.0.1:1) rejects with ECONNREFUSED and leaves state "closed"', async () => {
				const c = new Connection({ ...TEST_CONFIG, host: '127.0.0.1', port: 1 });
				const err = await caught(() => c.connect());
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/ECONNREFUSED/);
				expect(c.state).toBe('closed');
			});

			test('after a connect rejection, a subsequent query() rejects with "connection is closed"', async () => {
				const c = new Connection({ ...TEST_CONFIG, host: '127.0.0.1', port: 1 });
				await caught(() => c.connect());
				const qerr = await caught(() => c.query('select 1'));
				expect((qerr as Error).message).toMatch(/connection is closed/);
			});

			test('connectTimeout to an unroutable host rejects with a timeout error, not a hang', async () => {
				const c = new Connection({ ...TEST_CONFIG, host: '10.255.255.1', port: 54329, connectTimeout: 300 });
				const err = await caught(() => c.connect());
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/timeout/i);
				expect(c.state).toBe('closed');
			}, 5000);

			test('an unresolvable host rejects with a catchable ENOTFOUND-bearing error', async () => {
				const c = new Connection({
					...TEST_CONFIG,
					host: 'cc.nonexistent.invalid.',
					port: 54329,
					connectTimeout: 4000,
				});
				const err = await caught(() => c.connect());
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/ENOTFOUND|EAI_AGAIN|getaddrinfo/);
				expect(c.state).toBe('closed');
			}, 8000);
		});
	});

	suite.describe('node: cancellation', () => {
		// Cancellation against REAL PostgreSQL — proves the out-of-band CancelRequest path
		// actually stops a running query and that the connection recovers afterward.
		const { TEST_CONFIG, caught, describe, expect, test, testPool, testPooledConnect } = suite;

		const CANCEL_REQUEST_CODE = 80877102;

		// A TCP proxy in front of the test server that holds every CancelRequest for `delayMs`, or forever when
		// `delayMs` is null. A cancel then reaches the server after a short query has already finished, which is
		// the race that a slow network causes.
		function delayCancelProxy(delayMs: number | null): Promise<{ port: number; close: () => Promise<void> }> {
			const sockets = new Set<net.Socket>();
			return new Promise((resolve) => {
				const srv = net.createServer({ allowHalfOpen: true }, (client) => {
					sockets.add(client);
					client.on('error', () => {});
					client.once('data', (first: Buffer) => {
						client.pause();
						const isCancel = first.length === 16 && first.readInt32BE(4) === CANCEL_REQUEST_CODE;
						if (isCancel && delayMs === null) return;
						setTimeout(() => {
							const server = net.connect({ host: TEST_CONFIG.host!, port: TEST_CONFIG.port! }, () => {
								server.write(first);
								client.pipe(server);
								server.pipe(client);
								client.resume();
							});
							sockets.add(server);
							server.on('error', () => client.destroy());
							client.on('close', () => server.destroy());
						}, isCancel ? delayMs! : 0);
					});
				});
				srv.listen(0, '127.0.0.1', () =>
					resolve({
						port: (srv.address() as net.AddressInfo).port,
						close: () => {
							for (const s of sockets) s.destroy();
							return new Promise<void>((r) => srv.close(() => r()));
						},
					}));
			});
		}

		const cell = (r: { rows: unknown[] }, i: number): unknown => (r.rows[0] as unknown[])[i];

		// The socket of the native cluster (test/setup-pg.sh); a server in Docker (compose/postgres.yml) has none.
		const UNIX_SOCKET = `/tmp/postgres_sock/.s.PGSQL.${TEST_CONFIG.port}`;

		// The first query outlives its timeout and ends normally before the delayed cancel arrives, so it resolves.
		// Without protection, the cancel lands on whatever runs next on that backend and fails it with 57014.
		describe('a cancel request that arrives after its query finished', () => {
			test('the next query on the same connection succeeds', async () => {
				const proxy = await delayCancelProxy(400);
				const c = await testPooledConnect({ host: '127.0.0.1', port: proxy.port });
				try {
					expect(cell(await c.query('select pg_sleep(0.2), 1', [], { timeout: 50 }), 1)).toBe(1);
					const r = await c.query('select pg_sleep(0.5), 1');
					expect(cell(r, 1)).toBe(1);
				} finally {
					await c.end();
					await proxy.close();
				}
			}, 10000);

			test('a batch that committed before its cancel arrived resolves, and its writes stay', async () => {
				const proxy = await delayCancelProxy(400);
				const c = await testPooledConnect({ host: '127.0.0.1', port: proxy.port });
				try {
					await c.query('create temp table late_batch (n int)');
					const [, slept] = await c.batch([
						c.query('insert into late_batch values (1)'),
						c.query('select pg_sleep(0.2), 1'),
					], { timeout: 50 });
					expect(cell(slept, 1)).toBe(1);
					expect((await c.query('select n from late_batch')).rows).toEqual([[1]]);
				} finally {
					await c.end();
					await proxy.close();
				}
			}, 10000);

			test('the next pool query on the same connection succeeds', async () => {
				const proxy = await delayCancelProxy(400);
				const pool = testPool({ host: '127.0.0.1', port: proxy.port, max: 1 });
				try {
					await pool.query('select pg_sleep(0.2)', [], { timeout: 50 });
					const r = await pool.query('select pg_sleep(0.5), 1');
					expect(cell(r, 1)).toBe(1);
				} finally {
					await pool.end();
					await proxy.close();
				}
			}, 10000);

			test(
				'a cancel that the server never confirms closes the connection instead of failing the next query',
				async () => {
					const proxy = await delayCancelProxy(null);
					const c = await testPooledConnect({ host: '127.0.0.1', port: proxy.port, connectTimeout: 500 });
					try {
						await c.query('select pg_sleep(0.2)', [], { timeout: 50 });
						const err = await caught(() => c.query('select 1'));
						expect((err as PgError).code).not.toBe('57014');
						expect(c.state).toBe('closed');
					} finally {
						await c.end();
						await proxy.close();
					}
				},
				10000,
			);

			test('a pool replaces a connection whose cancel the server never confirms', async () => {
				const proxy = await delayCancelProxy(null);
				const pool = testPool({ host: '127.0.0.1', port: proxy.port, max: 1, connectTimeout: 500 });
				try {
					const first = await pool.query('select pg_backend_pid()');
					await pool.query('select pg_sleep(0.2)', [], { timeout: 50 });
					const r = await pool.query('select pg_backend_pid()');
					expect(cell(r, 0)).not.toBe(cell(first, 0));
				} finally {
					await pool.end();
					await proxy.close();
				}
			}, 10000);

			test('`cancelTimeout` bounds the wait for the answer to a cancel, and a call takes its own', async () => {
				const proxy = await delayCancelProxy(null);
				const pool = testPool({ host: '127.0.0.1', port: proxy.port, max: 1, cancelTimeout: 300 });
				try {
					const waited = async (call: () => PromiseLike<unknown>) => {
						const t0 = performance.now();
						expect(isConnectionLost(await caught(call))).toBe(true);
						return performance.now() - t0;
					};
					const ofPool = await waited(() => pool.query('select pg_sleep(3)', [], { timeout: 50 }));
					expect(ofPool).toBeGreaterThanOrEqual(300);
					expect(ofPool).toBeLessThan(1000);
					const ofQuery = await waited(() =>
						pool.query('select pg_sleep(3)', [], { timeout: 50, cancelTimeout: 1200 })
					);
					expect(ofQuery).toBeGreaterThanOrEqual(1200);
					expect(ofQuery).toBeLessThan(2500);
					const ofBatch = await waited(() =>
						pool.batch([pool.query('select 1'), pool.query('select pg_sleep(3)')], {
							timeout: 50,
							cancelTimeout: 1200,
						})
					);
					expect(ofBatch).toBeGreaterThanOrEqual(1200);
					expect(ofBatch).toBeLessThan(2500);
				} finally {
					await pool.end();
					await proxy.close();
				}
			}, 15000);

			test('a `cancelTimeout` that is not a timer length throws', async () => {
				expect(() => testPool({ cancelTimeout: 0 })).toThrow(/cancelTimeout/);
				const pool = testPool({});
				try {
					for (const cancelTimeout of [-1, 2 ** 31, Number.NaN]) {
						const err = await caught(() => pool.query('select 1', [], { timeout: 1000, cancelTimeout }));
						expect((err as Error).message).toMatch(/cancelTimeout/);
					}
				} finally {
					await pool.end();
				}
			});

			test('a late cancel that stops a pipelined query marks its error and keeps the connection', async () => {
				const proxy = await delayCancelProxy(400);
				const c = await testPooledConnect({ host: '127.0.0.1', port: proxy.port });
				try {
					const pid = c.backendKey!.pid;
					const first = c.execute('select pg_sleep(0.2), 1', [], { timeout: 50 });
					const second = caught(() => c.query('select pg_sleep(0.5), 1'));
					expect(cell(await first, 1)).toBe(1);
					const err = (await second) as PgError;
					expect(err.code).toBe('57014');
					expect(err.isLateCancel).toBe(true);
					const r = await c.query('select pg_backend_pid()');
					expect(cell(r, 0)).toBe(pid);
				} finally {
					await c.end();
					await proxy.close();
				}
			}, 10000);

			test('a cancel that stops its query keeps the connection', async () => {
				const proxy = await delayCancelProxy(0);
				const c = await testPooledConnect({ host: '127.0.0.1', port: proxy.port });
				try {
					const pid = c.backendKey!.pid;
					await caught(() => c.query('select pg_sleep(5)', [], { timeout: 50 }));
					const r = await c.query('select pg_backend_pid()');
					expect(cell(r, 0)).toBe(pid);
				} finally {
					await c.end();
					await proxy.close();
				}
			}, 10000);
		});

		describe.skipIf(!fs.existsSync(UNIX_SOCKET))('cancel over a unix socket', () => {
			test(
				'a timeout cancels the query through the socket path, and the same backend serves the next query',
				async () => {
					// Port 59999 has no server, so the cancel works only if it uses the socket path.
					const c = await testPooledConnect({ path: UNIX_SOCKET, port: 59999 });
					try {
						const pid = c.backendKey!.pid;
						const t0 = Date.now();
						await caught(() => c.query('select pg_sleep(5)', [], { timeout: 100 }));
						const r = await c.query('select pg_backend_pid()');
						expect(Date.now() - t0).toBeLessThan(3000);
						expect(cell(r, 0)).toBe(pid);
					} finally {
						await c.end();
					}
				},
				10000,
			);
		});

		describe('cancel over verified TLS', () => {
			test(
				'the cancel checks the certificate against the host name, and the same backend serves the next query',
				async () => {
					const ca = fs.readFileSync(SERVER_CA_PATH, 'utf8');
					const c = await testPooledConnect({ host: 'localhost', ssl: { ca, rejectUnauthorized: true } });
					try {
						const pid = c.backendKey!.pid;
						const t0 = Date.now();
						const err = await caught(() => c.query('select pg_sleep(5)', [], { timeout: 100 }));
						expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
						const r = await c.query('select pg_backend_pid()');
						expect(Date.now() - t0).toBeLessThan(3000);
						expect(cell(r, 0)).toBe(pid);
					} finally {
						await c.end();
					}
				},
				10000,
			);
		});
	});

	suite.describe('node: cancellation and timeouts', () => {
		// Domain: cancellation & timeouts.
		// IMPLEMENTED in the driver: the connect-phase deadline (`connectTimeout`, a single
		// timer spanning TCP + optional SSL + startup + auth) and correct surfacing of
		// server-side timeout cancellations (statement_timeout / lock_timeout / idle-in-tx).
		// NOT implemented (roadmap, marked test.todo): per-query timeout, AbortSignal,
		// out-of-band CancelRequest using backendKey, auto-applied GUCs, pool acquire timeout.
		//
		// Requires a running cluster: `bun run test:setup`.
		// A raw-TCP stub: accepts connections and (optionally) runs `onConn` per socket.
		const { TEST_CONFIG, caught, describe, expect, test, testConnect } = suite;
		function stubServer(onConn?: (sock: net.Socket) => void): Promise<{ port: number; close: () => Promise<void> }> {
			// A stub socket that never reads its buffered input does not notice that the client closed, so
			// srv.close() alone would wait for it forever.
			const sockets = new Set<net.Socket>();
			return new Promise((resolve) => {
				const srv = net.createServer((sock) => {
					sockets.add(sock);
					sock.on('error', () => {/* ignore client teardown */});
					onConn?.(sock);
				});
				srv.on('error', () => {/* ignore */});
				srv.listen(0, '127.0.0.1', () => {
					const addr = srv.address() as net.AddressInfo;
					resolve({
						port: addr.port,
						close: () => {
							for (const s of sockets) s.destroy();
							return new Promise<void>((r) => srv.close(() => r()));
						},
					});
				});
			});
		}

		describe('connect timeout — handshake deadline (implemented)', () => {
			test('unroutable host rejects within the bound, not the 30s default', async () => {
				const t0 = Date.now();
				const err = await caught(() => testConnect({ host: '10.255.255.1', port: 54329, connectTimeout: 800 }));
				const dt = Date.now() - t0;
				expect(err).toBeInstanceOf(Error);
				expect(dt).toBeLessThan(3000); // the key invariant: it does NOT hang for ~30s
			}, 8000);

			test('refused port rejects promptly', async () => {
				const t0 = Date.now();
				const err = await caught(() => testConnect({ host: '127.0.0.1', port: 59999, connectTimeout: 3000 }));
				const dt = Date.now() - t0;
				expect(err).toBeInstanceOf(Error);
				expect(dt).toBeLessThan(2500);
			}, 8000);

			test('stub that accepts TCP but never speaks still times out (timer spans the startup phase)', async () => {
				const stub = await stubServer(); // accept and stay silent
				try {
					const t0 = Date.now();
					const err = await caught(() => testConnect({ host: '127.0.0.1', port: stub.port, connectTimeout: 350 }));
					const dt = Date.now() - t0;
					expect((err as Error).message).toMatch(/connect timeout after 350ms/);
					expect(dt).toBeGreaterThanOrEqual(250);
					expect(dt).toBeLessThan(2000);
				} finally {
					await stub.close();
				}
			}, 8000);

			test(
				'stub that ACKs SSLRequest ("S") then stalls the TLS upgrade still times out (timer covers SSL)',
				async () => {
					const stub = await stubServer((sock) => {
						sock.once('data', () => {
							try {
								sock.write(Buffer.from('S'));
							} catch { /* */ }
						}); // accept SSL, never do TLS
					});
					try {
						const t0 = Date.now();
						const err = await caught(() =>
							testConnect({ host: '127.0.0.1', port: stub.port, ssl: true, connectTimeout: 350 })
						);
						const dt = Date.now() - t0;
						expect((err as Error).message).toMatch(/connect timeout after 350ms/);
						expect(dt).toBeLessThan(2000);
					} finally {
						await stub.close();
					}
				},
				8000,
			);

			test('happy path: a generous deadline succeeds and the timer is cleared (no late rejection)', async () => {
				const c = await testConnect({ connectTimeout: 400 });
				expect(c.state).toBe('ready');
				await new Promise((r) => setTimeout(r, 700)); // outlive connectTimeout: if the timer leaked it would close us here
				expect(c.state).toBe('ready');
				const ok = await c.query('select 1 as x');
				expect((ok.rows[0] as unknown[])[0]).toBe(1);
				await c.end();
			}, 8000);

			test('backendKey {pid, secret} is captured after connect (numeric)', async () => {
				const c = await testConnect();
				expect(c.backendKey).not.toBeNull();
				expect(typeof c.backendKey!.pid).toBe('number');
				expect(typeof c.backendKey!.secret).toBe('number');
				expect(Number.isInteger(c.backendKey!.pid)).toBe(true);
				await c.end();
			});

			test('connect() is re-entrant: a second call returns the same cached promise, one timer', async () => {
				const c = new Connection(TEST_CONFIG);
				const p1 = c.connect();
				const p2 = c.connect();
				expect(p1).toBe(p2); // same connectPromise, no second timer armed
				await p1;
				expect(c.state).toBe('ready');
				await c.end();
			});
		});
	});

	suite.describe('node: concurrency chaos', () => {
		// Domain: "concurrency-chaos".
		// Exercises Drizzle Postgres's one-query-in-flight serialization, strict FIFO ordering,
		// interleaved query+stream, pool contention/parallelism, and the settlement
		// invariant ("every terminal event settles a promise, no hang") under chaos:
		// a backend killed mid-flight, a socket destroyed by a mock server, end() races.
		//
		// ISOLATION: all writes go to CONNECTION-SCOPED `create temp table` objects or to
		// a private mock server. `public.t` is never mutated. Chaos only ever kills *our
		// own* backend (via pg_terminate_backend on our captured backendKey.pid).
		// ---------- small helpers ----------
		const { caught, describe, expect, test } = suite;
		const cell0 = (r: { rows: unknown[] }) => (r.rows[0] as unknown[])[0];

		// ============================================================================
		// CHAOS with a private mock PG server: deterministic mid-query socket drops,
		// chunk-boundary reassembly, malformed frames, accept-then-close. None of these
		// touch the shared cluster.
		describe('CHAOS: mock-server partial / malformed / dropped writes', () => {
			const i32 = (n: number) => {
				const b = Buffer.allocUnsafe(4);
				b.writeInt32BE(n);
				return b;
			};
			const u16 = (n: number) => {
				const b = Buffer.allocUnsafe(2);
				b.writeUInt16BE(n);
				return b;
			};
			const cstr = (s: string) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
			const srvMsg = (type: string, payload: Buffer = Buffer.alloc(0)) =>
				Buffer.concat([Buffer.from(type, 'latin1'), i32(payload.length + 4), payload]);

			const HANDSHAKE = Buffer.concat([
				srvMsg('R', i32(0)), // AuthenticationOk
				srvMsg('K', Buffer.concat([i32(4242), i32(8888)])), // BackendKeyData
				srvMsg('Z', Buffer.from('I')), // ReadyForQuery (idle)
			]);
			// Canned response for `select 1` -> single int4 column 'x' = 1.
			const QUERY_RESPONSE = Buffer.concat([
				srvMsg('T', Buffer.concat([u16(1), cstr('x'), i32(0), u16(0), i32(23), u16(4), i32(-1), u16(0)])),
				srvMsg('D', Buffer.concat([u16(1), i32(1), Buffer.from('1')])),
				srvMsg('C', cstr('SELECT 1')),
				srvMsg('Z', Buffer.from('I')),
			]);

			// Start a mock server. `onQuery(sock)` runs the first time the client sends a
			// query batch (any data after the startup packet). Returns {port, close}.
			function mockServer(onQuery: (sock: net.Socket) => void): Promise<{ port: number; close: () => Promise<void> }> {
				const server = net.createServer((sock) => {
					let sawStartup = false;
					sock.on('data', () => {
						if (!sawStartup) {
							sawStartup = true;
							sock.write(HANDSHAKE);
							return;
						} // first chunk = startup
						onQuery(sock);
					});
					sock.on('error', () => {/* ignore client-side resets */});
				});
				return new Promise((resolve) => {
					server.listen(0, '127.0.0.1', () => {
						const addr = server.address() as net.AddressInfo;
						resolve({
							port: addr.port,
							close: () => new Promise<void>((r) => server.close(() => r())),
						});
					});
				});
			}

			test('valid response written one byte at a time reassembles into a correct result', async () => {
				let fired = false;
				const srv = await mockServer((sock) => {
					if (fired) return;
					fired = true;
					let i = 0;
					const tick = () => {
						if (i < QUERY_RESPONSE.length) {
							sock.write(QUERY_RESPONSE.subarray(i, i + 1));
							i++;
							setTimeout(tick, 0);
						}
					};
					tick();
				});
				const c = await connect({ host: '127.0.0.1', port: srv.port, user: 'x', password: '', database: 'x' });
				try {
					const r = await c.query('select 1');
					expect(cell0(r)).toBe(1); // framing across many 1-byte chunks stayed aligned
				} finally {
					await c.end();
					await srv.close();
				}
			});

			test('socket destroyed mid-query rejects the in-flight promise (no hang), state=closed', async () => {
				const srv = await mockServer((sock) => {
					sock.destroy();
				}); // drop instead of answering
				const c = await connect({ host: '127.0.0.1', port: srv.port, user: 'x', password: '', database: 'x' });
				try {
					const err = await caught(() => c.query('select 1'));
					expect(err).toBeInstanceOf(Error);
					expect(c.state).toBe('closed');
				} finally {
					await c.end();
					await srv.close();
				}
			});

			test('malformed frame (bad length) then close routes through fatal(): in-flight rejects, no uncaught throw', async () => {
				const srv = await mockServer((sock) => {
					sock.write(Buffer.from([0x44, 0, 0, 0, 3])); // 'D' with length=3 (< 4): Parser throws -> fatal()
					sock.end();
				});
				const c = await connect({ host: '127.0.0.1', port: srv.port, user: 'x', password: '', database: 'x' });
				try {
					const err = await caught(() => c.query('select 1'));
					expect((err as Error).message).toMatch(/invalid backend message length/);
					expect(c.state).toBe('closed');
				} finally {
					await c.end();
					await srv.close();
				}
			});

			test('server accepts TCP then closes before ReadyForQuery -> connect() rejects (not pending)', async () => {
				const server = net.createServer((sock) => {
					sock.destroy();
				}); // close immediately, no handshake
				await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
				const port = (server.address() as net.AddressInfo).port;
				try {
					const err = await caught(() =>
						connect({ host: '127.0.0.1', port, user: 'x', password: '', database: 'x', connectTimeout: 3000 })
					);
					expect(err).toBeInstanceOf(Error);
				} finally {
					await new Promise<void>((r) => server.close(() => r()));
				}
			}, 10000);
		});
	});

	suite.describe('node: datestyle', () => {
		// DateStyle of a node replication connection ('datestyle' in test/common/index.ts has the rest)
		const { TEST_CONFIG, afterAll, beforeAll, describe, expect, test, withConn } = suite;

		describe('a database whose default DateStyle is German', () => {
			const DB = `datestyle_${Math.random().toString(36).slice(2, 8)}`;
			beforeAll(async () => {
				await withConn(async (c) => {
					await c.query(`drop database if exists ${DB}`);
					await c.query(`create database ${DB}`);
					await c.query(`alter database ${DB} set datestyle = 'German'`);
				});
			});
			afterAll(async () => {
				await withConn((c) => c.query(`drop database if exists ${DB} with (force)`));
			});

			test('a replication connection starts with DateStyle ISO too', async () => {
				const repl = await replication({ ...TEST_CONFIG, database: DB });
				try {
					expect((await repl.command('show datestyle')).rows[0]![0]).toMatch(/^ISO, /);
				} finally {
					repl.end();
				}
			});
		});
	});

	suite.describe('node: the decode settings parity compares against', () => {
		// node's own decode settings: what the parity tests compare every driver against ('parity' in test/common/index.ts). Each setting
		// changes what it should, so a setting dropped on the way to a driver shows there; and the rows test/cf and test/deno
		// expect (test/helpers/decode-options-cases.ts) are what node gives.
		const { TEST_CONFIG, describe, expect, test } = suite;
		const UTC = { options: '-c TimeZone=UTC' };

		// [name, expression]: the types the settings act on, NULLs and array elements included ('parity' in test/common/index.ts)
		const COLUMNS: [string, string][] = [
			['i2', `7::int2`],
			['i4', `42::int4`],
			['big', `9007199254740993::int8`],
			['bigs', `'{1,-9007199254740993,NULL}'::int8[]`],
			['num', `12345678901234567890.123::numeric`],
			['f4', `1.1::float4`],
			['f4big', `16777217::float4`],
			['f8', `0.1::float8`],
			['f8e', `1e15::float8`],
			['f8s', `0.00001::float8`],
			['ok', `true`],
			['txt', `'café 😀'::text`],
			['by', `'\\xdeadbeef'::bytea`],
			['j', `'{"n": 12345678901234567890, "a": [1, 2.5]}'::json`],
			['jb', `'{"n": 12345678901234567890}'::jsonb`],
			['d', `'2024-02-29'::date`],
			['ts', `'2024-01-15 10:30:45.123456'::timestamp`],
			['tz', `'2024-01-15 10:30:45.123+02'::timestamptz`],
			['tm', `'12:00:00.5'::time`],
			['u', `'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid`],
			['tarr', `'{"a b",NULL,c}'::text[]`],
			['tzs', `'{2024-01-15 10:30:45+00,NULL}'::timestamptz[]`],
			['iv', `'1 day 02:00:00'::interval`],
			['nul', `null::text`],
			['nulbig', `null::int8`],
		];
		const SQL = `select ${COLUMNS.map(([n, e]) => `${e} as ${n}`).join(', ')}`;
		const OPTIONS = {
			'temporal: string': { temporal: 'string' },
			'int8: string': { int8: 'string' },
			'int8: number': { int8: 'number' },
			textValues: { textValues: true },
			'jsonBigints: bigint': { jsonBigints: 'bigint' },
			'jsonBigints: string': { jsonBigints: 'string' },
			types: { types: { 1700: (b: Buffer) => `numeric ${b.toString()}`, 16: (b: Buffer) => `bool ${b.toString()}` } },
		} satisfies Record<string, Pick<PoolConfig, 'temporal' | 'int8' | 'textValues' | 'jsonBigints' | 'types'>>;

		const reference = async (o: Pick<PoolConfig, 'temporal' | 'int8' | 'textValues' | 'jsonBigints' | 'types'>) => {
			const c = await connect({ ...TEST_CONFIG, ...o, ...UTC } as PoolConfig);
			try {
				return (await c.query(SQL, [], { mode: 'object' })).rows[0] as Record<string, unknown>;
			} finally {
				await c.end();
			}
		};

		describe('the settings change the rows (the reference is not vacuous)', () => {
			test('each setting, against the defaults', async () => {
				const d = await reference({});
				expect(d).toMatchObject({ big: 9007199254740993n, f4: 1.1, ok: true, num: '12345678901234567890.123' });
				expect((d.d as Date).toISOString()).toBe('2024-02-29T00:00:00.000Z');
				expect((d.j as { n: number }).n).toBe(12345678901234567000);

				expect(await reference(OPTIONS['temporal: string'])).toMatchObject({
					d: '2024-02-29',
					ts: '2024-01-15 10:30:45.123456',
					tz: '2024-01-15 08:30:45.123+00',
					tzs: ['2024-01-15 10:30:45+00', null],
				});
				expect(await reference(OPTIONS['int8: string'])).toMatchObject({
					big: '9007199254740993',
					bigs: ['1', '-9007199254740993', null],
				});
				expect(await reference(OPTIONS['int8: number'])).toMatchObject({
					big: 9007199254740992,
					bigs: [1, -9007199254740992, null],
				});
				const text = await reference(OPTIONS.textValues);
				expect(Object.values(text).every((v) => v === null || typeof v === 'string')).toBe(true);
				expect(text).toMatchObject({
					big: '9007199254740993',
					f4: '1.1',
					f8e: '1e+15',
					f8s: '1e-05',
					ok: 't',
					by: '\\xdeadbeef',
				});
				expect(((await reference(OPTIONS['jsonBigints: bigint'])).jb as { n: unknown }).n).toBe(12345678901234567890n);
				expect(((await reference(OPTIONS['jsonBigints: string'])).jb as { n: unknown }).n).toBe('12345678901234567890');
				expect(await reference(OPTIONS.types)).toMatchObject({ num: 'numeric 12345678901234567890.123', ok: 'bool t' });
			});
		});

		describe('the cases test/cf and test/deno run are what node gives', () => {
			for (const [label, settings, row] of DECODE_CASES) {
				test(label, async () => {
					const c = await connect({ ...TEST_CONFIG, ...settings, ...UTC } as PoolConfig);
					try {
						expect((await c.query(DECODE_SQL, [], { mode: 'object' })).rows[0]).toEqual(row);
					} finally {
						await c.end();
					}
				});
			}
		});
	});

	suite.describe('node: out of scope', () => {
		// Out-of-scope guards & runtime parity for Drizzle Postgres.
		//
		// Drizzle Postgres deliberately omits the `sql``` template tag, LISTEN/NOTIFY, COPY, and
		// logical replication. These tests GUARD those omissions: prove the unsupported
		// surfaces are genuinely absent and that the protocol-level swallow/abort paths
		// (handle() cases 'N'/'A' ignore, 'G'/'W' -> CopyFail+Sync, default swallow) do
		// not corrupt or wedge a live connection. Runtime footprint is asserted by a
		// static-import audit of src/ (only node:net/tls/crypto/os).
		const { describe, expect, test, testConnect } = suite;

		const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

		describe('pure net/tls/crypto surface (static-import audit of src/)', () => {
			// The opt-in per-runtime adapters (@drizzle-team/postgres/node|deno|cf) are the SANCTIONED boundary for
			// runtime-specific transports (the Deno global, cloudflare:sockets), so they're excluded from the
			// core-purity audit; .d.ts files hold only erased type declarations.
			const RUNTIME_ENTRIES = new Set(['node.ts', 'deno.ts', 'cf.ts']);
			const srcFiles = readdirSync(SRC_DIR).filter((f) =>
				f.endsWith('.ts') && !f.endsWith('.d.ts') && !RUNTIME_ENTRIES.has(f)
			);

			test('src/ core imports only node:net/tls/crypto/os — no pg-native/libpq/cloudflare/native addon', () => {
				// match actual imports/native artifacts, not prose (comments may mention cloudflare:sockets etc.)
				const forbidden =
					/(from ['"]pg-native|from ['"]libpq|from ['"]cloudflare:sockets|require\(['"]net['"]\)|node-gyp|\.node['"])/;
				const nodeImport = /from\s+['"]node:([a-z_]+)['"]/g;
				// async_hooks: the pool's txGuard (AsyncLocalStorage). Safe to import statically for the same reason
				// node:crypto is — core already needs crypto for auth, so every runtime that can run the pool at all
				// (node/bun/deno/workers-with-nodejs_compat) supplies both. A runtime lacking async_hooks would have
				// already failed on crypto.
				const allowed = new Set([
					'net',
					'tls',
					'crypto',
					'os',
					'stream',
					'module',
					'path',
					'url',
					'fs',
					'assert',
					'async_hooks',
				]);
				const builtinsSeen = new Set<string>();
				for (const f of srcFiles) {
					const text = readFileSync(join(SRC_DIR, f), 'utf8');
					expect(text).not.toMatch(forbidden);
					// type-only imports (`import type …`) are erased at runtime — audit runtime imports only
					const runtime = text.replace(/import\s+type\b[^\n]*\n/g, '');
					let m: RegExpExecArray | null;
					while ((m = nodeImport.exec(runtime)) !== null) builtinsSeen.add(m[1]!);
				}
				// every node builtin the driver imports must be in the allowed I/O/auth set
				for (const b of builtinsSeen) expect(allowed.has(b)).toBe(true);
				// the I/O + auth builtins are actually present
				expect(builtinsSeen.has('net')).toBe(true);
				expect(builtinsSeen.has('tls')).toBe(true);
				expect(builtinsSeen.has('crypto')).toBe(true);
			});

			test('SCRAM-SHA-256 / md5 auth use node:crypto and work against live PG', async () => {
				const authText = readFileSync(join(SRC_DIR, 'auth.ts'), 'utf8');
				expect(authText).toMatch(/from\s+['"]node:crypto['"]/);
				expect(authText).toMatch(/timingSafeEqual/);
				expect(authText).toMatch(/pbkdf2/);
				// SCRAM path exercised by a normal connect (server uses scram-sha-256 by default)
				const c = await testConnect();
				try {
					const r = await c.query('select 1::int4 as x');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('md5 role authenticates (node:crypto md5 path)', async () => {
				const c = await testConnect({ user: 'md5user', password: 'md5pw' });
				try {
					const r = await c.query('select 1::int4 as x');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('no top-level process.env read: env reads are confined to the Connection constructor', () => {
				const connText = readFileSync(join(SRC_DIR, 'connection.ts'), 'utf8');
				// index.ts (the module entry) must not read process.env at module scope
				const indexText = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
				expect(indexText).not.toMatch(/process\.env/);
				// in connection.ts, process.env appears only inside functions (constructor/defaultUser),
				// never as a top-level statement (no line beginning at column 0 with process.env).
				expect(connText).not.toMatch(/^process\.env/m);
			});
		});
	});

	suite.describe('node: pool', () => {
		// node's createPool with a config object of the caller's own (a driver's pool() builds a fresh one each call).
		const { expect, test } = suite;
		let uid = 0;
		const appName = () => `pooltest_${process.pid}_${Date.now()}_${uid++}`;

		test('using a pool does not mutate the passed config object', async () => {
			const cfg = {
				host: '127.0.0.1',
				port: 54329,
				user: 'postgres',
				password: 'postgres',
				database: 'testdb',
				max: 2,
				applicationName: appName(),
			};
			const snapshot = JSON.stringify(cfg);
			const { createPool } = await import('../../src/index.ts');
			const pool = createPool(cfg);
			try {
				const c = await pool.acquire();
				pool.release(c);
				expect(JSON.stringify(cfg)).toBe(snapshot);
			} finally {
				await pool.end();
			}
		});
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6709
	suite.describe('node: connect failures and failed rollbacks', () => {
		// What a failed connect and a failed ROLLBACK look like to the caller: a connect failure is marked, so it can be
		// told from a query that failed on its connection, and a failed ROLLBACK goes with the error that caused it.
		const { caught, describe, expect, test, testConnect, testPool } = suite;

		describe('connect failures', () => {
			test('a refused connect is marked as a connect failure', async () => {
				const err = await caught(() => testConnect({ host: '127.0.0.1', port: 59999, connectTimeout: 3000 }));
				expect((err as { code?: string }).code).toBe('ECONNREFUSED');
				expect(isConnectFailed(err)).toBe(true);
				expect(isConnectionLost(err)).toBe(false);
			});

			test("a connect timeout is a ConnectTimeoutError with the code 'ETIMEDOUT', marked as a connect failure", async () => {
				const sockets = new Set<net.Socket>();
				const silent = net.createServer((s) => sockets.add(s.on('error', () => {})));
				await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
				try {
					const port = (silent.address() as net.AddressInfo).port;
					const err = await caught(() => testConnect({ host: '127.0.0.1', port, connectTimeout: 300 }));
					expect(err).toBeInstanceOf(ConnectTimeoutError);
					expect(err).toMatchObject({ code: 'ETIMEDOUT', timeout: 300, message: 'connect timeout after 300ms' });
					expect(isConnectFailed(err)).toBe(true);
				} finally {
					for (const s of sockets) s.destroy();
					await new Promise<void>((r) => silent.close(() => r()));
				}
			});

			test('a login the server rejects is a PgError marked as a connect failure', async () => {
				const err = await caught(() => testConnect({ password: 'wrong' }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('28P01');
				expect(isConnectFailed(err)).toBe(true);
			});

			test('a pool query is a connect failure with reconnect off, and when the pool gives up waiting', async () => {
				const off = createPool({ host: '127.0.0.1', port: 59999, reconnect: false });
				const waiting = createPool({ host: '127.0.0.1', port: 59999, reconnect: { acquireTimeoutMs: 300 } });
				try {
					const refused = await caught(() => off.query('select 1'));
					expect((refused as { code?: string }).code).toBe('ECONNREFUSED');
					expect(isConnectFailed(refused)).toBe(true);
					const gaveUp = await caught(() => waiting.query('select 1'));
					expect((gaveUp as Error).message).toMatch(/waiting for the database to recover/);
					expect(isConnectFailed(gaveUp)).toBe(true);
				} finally {
					await off.end();
					await waiting.end();
				}
			});

			test('a query that fails on its connection is no connect failure', async () => {
				const pool = testPool();
				try {
					expect(isConnectFailed(await caught(() => pool.query('select 1 / 0')))).toBe(false);
				} finally {
					await pool.end();
				}
			});
		});

		describe('failed rollbacks', () => {
			test("a ROLLBACK that fails leaves the callback's error thrown, with the ROLLBACK's error attached", async () => {
				const proxy = await dropProxy(/rollback/i);
				const pool = testPool({ host: '127.0.0.1', port: proxy.port, reconnect: false });
				try {
					const boom = new Error('boom');
					const err = await caught(() =>
						pool.transaction(async (tx) => {
							await tx.query('select 1');
							throw boom;
						})
					);
					expect(err).toBe(boom);
					expect(proxy.dropped).toBe(1);
					expect(isConnectionLost(rollbackError(boom))).toBe(true);
					// the connection is dropped, and the pool serves the next query on a new one
					expect((await pool.query('select 7')).rows).toEqual([[7]]);
				} finally {
					await pool.end();
					await proxy.close();
				}
			});

			test("a ROLLBACK TO SAVEPOINT that fails goes with the nested callback's error", async () => {
				const proxy = await dropProxy(/rollback to savepoint/i);
				const pool = testPool({ host: '127.0.0.1', port: proxy.port, reconnect: false });
				try {
					const inner = new Error('inner');
					await caught(() =>
						pool.transaction(async (tx) => {
							expect(await caught(() => tx.transaction(async () => Promise.reject(inner)))).toBe(inner);
						})
					);
					expect(proxy.dropped).toBe(1);
					expect(isConnectionLost(rollbackError(inner))).toBe(true);
				} finally {
					await pool.end();
					await proxy.close();
				}
			});

			test('a ROLLBACK that succeeds attaches nothing', async () => {
				const pool = testPool();
				try {
					const boom = new Error('boom');
					expect(await caught(() => pool.transaction(async () => Promise.reject(boom)))).toBe(boom);
					expect(rollbackError(boom)).toBeUndefined();
				} finally {
					await pool.end();
				}
			});

			test('a ROLLBACK on a connection that was already lost attaches nothing: it can only fail', async () => {
				const pool = testPool({ reconnect: false });
				const killer = testPool();
				try {
					const err = await caught(() =>
						pool.transaction(async (tx) => {
							const pid = ((await tx.query('select pg_backend_pid()')).rows[0] as unknown as number[])[0];
							await killer.query('select pg_terminate_backend($1)', [pid]);
							await tx.query('select pg_sleep(1)');
						})
					);
					expect(isConnectionLost(err)).toBe(true);
					expect(rollbackError(err)).toBeUndefined();
				} finally {
					await pool.end();
					await killer.end();
				}
			});
		});
	});

	suite.describe('node: security', () => {
		// Security domain, node's TCP entry: secrets are redacted, SCRAM is hardened and TLS fails closed. That untrusted values
		// never become SQL and server metadata never mutates the JS runtime runs on every driver: 'security' in test/common/index.ts.
		// Grounded in src/encode.ts, src/auth.ts, src/connection.ts, src/protocol.ts, src/errors.ts.
		const { afterAll, beforeAll, caught, describe, expect, test, testConnect, testPool, withConn } = suite;
		// That values never become SQL, the NUL guards over a connection and prototype-safe rows run on every driver:
		// 'security' in test/common/index.ts. The encoder's own guard:
		describe('NUL byte & control-character handling', () => {
			test("encodeParam('a\\0b') throws a NUL error client-side, before any bytes hit the wire", () => {
				expect(() => encodeParam('a\0b')).toThrow(/NUL/);
			});
		});

		// The quoting helpers the driver builds its own SQL with (bulk writes, COPY, snapshots, replication, PGlite settings)
		describe('SQL quoting (quoteLiteral, quoteIdent)', () => {
			const tricky = ["\\' or true --", 'a\\b', "it's", '\\', "'", 'x\\', "\\\\''", 'ünï "q"'];

			test('a quoted literal is exactly the string, never SQL', async () => {
				await withConn(async (c) => {
					for (const s of tricky) {
						const r = await c.query(`select ${quoteLiteral(s)} as v`);
						expect((r.rows[0] as unknown[])[0]).toBe(s);
					}
				});
			});

			test('a quoted identifier is exactly the name, quotes and backslashes included', async () => {
				await withConn(async (c) => {
					const names = ['a"b', 'a\\b', '"; drop table t; --', "it's"];
					const r = await c.query(`select ${names.map((n, i) => `${i} as ${quoteIdent(n)}`).join(', ')}`);
					expect(r.columns).toEqual(names);
				});
			});

			test('a NUL byte throws instead of cutting the statement short', () => {
				expect(() => quoteLiteral('a\0b')).toThrow(/NUL/);
				expect(() => quoteIdent('a\0b')).toThrow(/NUL/);
			});
		});

		describe('secret redaction (password never leaks)', () => {
			test('password is absent from cfg enumeration, JSON, and util.inspect of a Connection', async () => {
				await withConn(async (c) => {
					expect(Object.keys(c.cfg)).not.toContain('password');
					expect(JSON.stringify(c.cfg)).not.toContain('"password"');
					expect(JSON.stringify(c)).not.toContain('"password"');
					expect(util.inspect(c)).not.toContain('password'); // non-enumerable -> hidden by default
					expect(Object.getOwnPropertyDescriptor(c.cfg, 'password')?.enumerable).toBe(false);
					expect(c.cfg.password).toBe('postgres'); // still readable directly
				});
			});

			test('a server auth-failure (28P01) PgError never embeds the configured password', async () => {
				const secret = 'p@ss_SECRET_LEAK_CHECK_42';
				const err = await caught(() => testConnect({ password: secret }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('28P01'); // invalid_password
				expect((err as Error).message).not.toContain(secret); // server fields never carry the password
				expect(String((err as Error).stack ?? '')).not.toContain(secret);
				expect(JSON.stringify(err)).not.toContain(secret);
			});

			test('a client-thrown connect-timeout error contains no credentials', async () => {
				const secret = 'TIMEOUT_SECRET_PW_99';
				// 10.255.255.1 is non-routable -> connect stalls -> our timeout fires
				const err = await caught(() =>
					testConnect({ host: '10.255.255.1', port: 65000, password: secret, connectTimeout: 300 })
				);
				expect((err as Error).message).toMatch(/timeout|connect/i);
				expect((err as Error).message).not.toContain(secret);
				expect(JSON.stringify(err)).not.toContain(secret);
			});

			test('FINDING: Pool stores the raw config, so JSON.stringify(pool) DOES expose the password', async () => {
				const secret = 'SECRET_POOL_PW_xyz';
				const p = testPool({ password: secret });
				try {
					// Documents a real gap: unlike Connection, Pool.cfg keeps the password enumerable.
					// (A future fix should redact pool config too.) Asserting ACTUAL behavior, not aspirational.
					expect(JSON.stringify(p)).toContain(secret);
				} finally {
					await p.end();
				}
			});

			test.todo('Pool should redact its stored password from JSON / util.inspect (roadmap)', () => {});
		});

		// ---------------------------------------------------------------------------
		// SASLprep correctness & SCRAM hardening — unit tests on auth.ts scram()/md5Password().
		// ---------------------------------------------------------------------------
		describe('SCRAM-SHA-256 hardening (unit on scram())', () => {
			const nonceOf = (clientFirst: string) => {
				// clientFirst = 'n,,n=*,r=<nonce>'
				const m = clientFirst.match(/r=([^,]+)$/);
				return m![1]!;
			};
			// Reference proof/serverSignature, replicating auth.ts with explicit NFKC normalization.
			const xor = (a: Buffer, b: Buffer) => {
				const o = Buffer.alloc(a.length);
				for (let i = 0; i < a.length; i++) o[i] = a[i]! ^ b[i]!;
				return o;
			};
			const hmac = (key: Buffer | string, s: string) => createHmac('sha256', key).update(s).digest();
			const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
			function reference(password: string, clientNonce: string, serverFirst: string) {
				const attrs: Record<string, string> = {};
				for (const p of serverFirst.split(',')) attrs[p[0]!] = p.slice(2);
				const nonce = attrs.r!, salt = Buffer.from(attrs.s!, 'base64'), iter = parseInt(attrs.i!, 10);
				const clientFirstBare = `n=*,r=${clientNonce}`;
				const saltedPassword = pbkdf2Sync(password.normalize('NFKC'), salt, iter, 32, 'sha256');
				const clientKey = hmac(saltedPassword, 'Client Key');
				const storedKey = sha256(clientKey);
				const clientFinalNoProof = `c=biws,r=${nonce}`;
				const authMessage = `${clientFirstBare},${serverFirst},${clientFinalNoProof}`;
				const clientProof = xor(clientKey, hmac(storedKey, authMessage));
				const serverSignature = hmac(hmac(saltedPassword, 'Server Key'), authMessage);
				return { clientFinal: `${clientFinalNoProof},p=${clientProof.toString('base64')}`, serverSignature };
			}
			const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
			const serverFirstFor = (nonce: string, iter: number) =>
				`r=${nonce}srvnonce,s=${salt.toString('base64')},i=${iter}`;

			test('iteration-count DoS cap: i=1000000 throws bad iteration count', () => {
				const s = scram('pw');
				const sf = serverFirstFor(nonceOf(s.clientFirst), 1000000);
				expect(() => s.continue(sf)).toThrow(/bad iteration count/);
			});

			test('non-positive iteration counts (0 and -1) throw', () => {
				for (const i of [0, -1]) {
					const s = scram('pw');
					expect(() => s.continue(serverFirstFor(nonceOf(s.clientFirst), i))).toThrow(/bad iteration count/);
				}
			});

			test('server-nonce binding: a server nonce not prefixed by the client nonce throws', () => {
				const s = scram('pw');
				const sf = `r=NOTtheClientNonce,s=${salt.toString('base64')},i=4096`;
				expect(() => s.continue(sf)).toThrow(/nonce mismatch/);
			});

			test('clientFirst format is exactly "n,,n=*,r=<nonce>" and continue emits c=biws,r=,p=', () => {
				const s = scram('pw');
				expect(s.clientFirst).toMatch(/^n,,n=\*,r=[^,]+$/);
				const nonce = nonceOf(s.clientFirst);
				const sf = serverFirstFor(nonce, 4096);
				const cf = s.continue(sf);
				expect(cf).toMatch(/^c=biws,r=.+,p=.+$/);
				expect(cf).toBe(reference('pw', nonce, sf).clientFinal); // locks the proof computation
			});

			test('final() verifies a correct server signature and the full happy-path vector', () => {
				const s = scram('pw');
				const nonce = nonceOf(s.clientFirst);
				const sf = serverFirstFor(nonce, 4096);
				s.continue(sf);
				const { serverSignature } = reference('pw', nonce, sf);
				expect(() => s.final(`v=${serverSignature.toString('base64')}`)).not.toThrow();
			});

			test('final() with a tampered v= throws server signature verification failed', () => {
				const s = scram('pw');
				const nonce = nonceOf(s.clientFirst);
				s.continue(serverFirstFor(nonce, 4096));
				const bogus = Buffer.alloc(32).toString('base64'); // valid length, wrong bytes
				expect(() => s.final(`v=${bogus}`)).toThrow(/server signature verification failed/);
			});

			test('final() with no v= attribute throws missing server signature', () => {
				const s = scram('pw');
				const nonce = nonceOf(s.clientFirst);
				s.continue(serverFirstFor(nonce, 4096));
				expect(() => s.final('x=nope')).toThrow(/missing server signature/);
			});

			test('SASLprep/NFKC: a Roman-numeral-nine password yields the same proof as its normalized "IX"', () => {
				const s = scram('Ⅸ'); // ROMAN NUMERAL NINE -> NFKC 'IX'
				const nonce = nonceOf(s.clientFirst);
				const sf = serverFirstFor(nonce, 4096);
				const out = s.continue(sf);
				// 'IX' is ASCII (normalize is a no-op there); equality proves scram() normalized the input.
				expect(out).toBe(reference('IX', nonce, sf).clientFinal);
			});

			test('md5Password matches the documented vector md5+md5(md5(pw+user)+salt)', () => {
				const salt4 = Buffer.from([1, 2, 3, 4]);
				const inner = createHash('md5').update(Buffer.concat([Buffer.from('pw'), Buffer.from('user')])).digest('hex');
				const expected = 'md5' + createHash('md5').update(Buffer.concat([Buffer.from(inner), salt4])).digest('hex');
				expect(md5Password('user', 'pw', salt4)).toBe(expected);
			});

			test.todo('SASL: AuthenticationSASL offering only SCRAM-SHA-256-PLUS must fail cleanly (channel binding is roadmap)', () => {});
		});

		// ---------------------------------------------------------------------------
		// TLS must fail closed; misconfig guards (connection.ts:122-136).
		// ---------------------------------------------------------------------------
		describe('TLS fail-closed & misconfig guards', () => {
			let stubN: net.Server, stubJ: net.Server, portN = 0, portJ = 0;
			const ca = fs.readFileSync(SERVER_CA_PATH, 'utf8');

			beforeAll(async () => {
				stubN = net.createServer((s) =>
					s.once('data', () => {
						try {
							s.write(Buffer.from('N'));
						} catch { /* */ }
					})
				);
				stubJ = net.createServer((s) =>
					s.once('data', () => {
						try {
							s.write(Buffer.from('Z'));
						} catch { /* */ }
					})
				);
				await new Promise<void>((r) => stubN.listen(0, '127.0.0.1', () => r()));
				await new Promise<void>((r) => stubJ.listen(0, '127.0.0.1', () => r()));
				portN = (stubN.address() as net.AddressInfo).port;
				portJ = (stubJ.address() as net.AddressInfo).port;
			});
			afterAll(() => {
				stubN.close();
				stubJ.close();
			});

			test("ssl:'require' against a server replying N rejects with no plaintext fallback", async () => {
				const err = await caught(() => testConnect({ port: portN, ssl: 'require', connectTimeout: 3000 }));
				expect((err as Error).message).toMatch(/server does not support TLS/);
			});

			test('ssl:true against a server replying N also refuses (no downgrade)', async () => {
				const err = await caught(() => testConnect({ port: portN, ssl: true, connectTimeout: 3000 }));
				expect((err as Error).message).toMatch(/server does not support TLS/);
			});

			test('an unexpected SSLRequest reply byte rejects with "unexpected SSL response byte"', async () => {
				const err = await caught(() => testConnect({ port: portJ, ssl: 'require', connectTimeout: 3000 }));
				expect((err as Error).message).toMatch(/unexpected SSL response byte/);
			});

			test('ssl:false against an SSL-capable server uses plaintext startup and works', async () => {
				await withConn(async (c) => {
					expect((await c.query('select 1 as v')).rows[0] as unknown[]).toEqual([1]);
				}, { ssl: false });
			});

			test('ssl:{rejectUnauthorized:true} against a self-signed server fails closed', async () => {
				const err = await caught(() => testConnect({ ssl: { rejectUnauthorized: true } }));
				expect((err as Error).message).toMatch(/self.?signed|certificate/i);
			});

			test('ssl with the correct CA + servername verifies and connects', async () => {
				await withConn(async (c) => {
					expect((await c.query('select 1 as v')).rows[0] as unknown[]).toEqual([1]);
				}, { ssl: { ca, rejectUnauthorized: true, servername: 'localhost' } });
			});

			test('FOOTGUN: ssl:true connects to a self-signed server (maps to rejectUnauthorized:false — encryption only)', async () => {
				await withConn(async (c) => {
					// Documents that ssl:true is encrypt-without-verify; verify-full requires an ssl object + CA.
					expect((await c.query('select 1 as v')).rows[0] as unknown[]).toEqual([1]);
				}, { ssl: true });
			});

			test.todo('verify-full: a correct CA but mismatched cert CN/SAN must reject (TLS verify-full mode is roadmap)', () => {});
			test.todo('verify-ca: an sslmode-style option is not yet supported and must not silently connect insecurely (roadmap)', () => {});
			test.todo('SNI: host=IP -> servername undefined; host=name -> servername===host (internal, not yet observable)', () => {});
		});

		// ---------------------------------------------------------------------------
		// Identifier / literal escaping helpers — current API surface + roadmap.
		// ---------------------------------------------------------------------------
		describe('identifier / literal escaping helpers', () => {
			test('GUARD: the public API exports no escapeIdentifier/escapeLiteral today', () => {
				expect((entry as Record<string, unknown>).escapeIdentifier).toBeUndefined();
				expect((entry as Record<string, unknown>).escapeLiteral).toBeUndefined();
				// identifiers cannot be parameterized; dynamic-identifier SQL is the caller's responsibility.
				expect(typeof entry.connect).toBe('function');
				expect(typeof entry.createPool).toBe('function');
			});
			test.todo('escapeIdentifier(\'foo\') -> "foo"; escapeIdentifier(\'fo"o\') -> "fo""o" (roadmap)', () => {});
			test.todo('escapeIdentifier(injection) yields one quoted identifier and runs no DDL (roadmap)', () => {});
			test.todo("escapeLiteral doubles quotes/backslashes and emits the E'' prefix like quote_literal (roadmap)", () => {});
		});

		// ---------------------------------------------------------------------------
		// Out-of-scope security guards (assert absent / fails cleanly).
		// ---------------------------------------------------------------------------
		describe('out-of-scope security guards', () => {
			test('GUARD: a DSN passed as host is rejected without parsing it, and the error leaks no password', async () => {
				const dsn = 'postgresql://u:DSN_SECRET_PW@db.invalid:5432/x';
				const err = await caught(() => testConnect({ host: dsn, connectTimeout: 2000 }));
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).not.toContain('DSN_SECRET_PW');
			});

			test('GUARD: constructing a Connection with ssl config triggers zero fs reads (caller supplies bytes)', () => {
				const calls: unknown[] = [];
				const realSync = fs.readFileSync;
				// @ts-expect-error overriding for the duration of the assertion
				fs.readFileSync = (...a: unknown[]) => {
					calls.push(a);
					return realSync.apply(fs, a as Parameters<typeof realSync>);
				};
				try {
					void new Connection({ host: '127.0.0.1', port: 54329, ssl: { ca: 'inline-pem-bytes', cert: 'x', key: 'y' } });
				} finally {
					fs.readFileSync = realSync;
				}
				expect(calls.length).toBe(0); // Drizzle Postgres never auto-reads sslcert/sslkey/sslrootcert paths
			});

			test('GUARD: a column aliased with a JS payload is an inert string name; process keeps running', async () => {
				await withConn(async (c) => {
					const evil = '); process.exit(1);//'; // a JS payload (no embedded quote) used as a quoted identifier
					const r = await c.query(`select 1 as "${evil}"`, [], { mode: 'object' });
					expect(r.columns[0]).toBe(evil); // inert metadata, no eval/Function
					expect((r.rows[0] as Record<string, unknown>)[evil]).toBe(1);
				});
			});

			test.todo('SET LOCAL session state must not leak across pooled checkouts (transaction/reset helper is roadmap)', () => {});
		});
	});

	suite.describe('node: tls and ssl', () => {
		// TLS / SSL behavior for Drizzle Postgres — grounded in src/connection.ts startSSL().
		// The cluster has SSL ENABLED (self-signed cert, CN=localhost) and also accepts
		// plaintext. We exercise: config coercion, the SSLRequest framing, the live TLS
		// handshake (+ pg_stat_ssl), tls.connect option merging (via a spy that calls
		// through), self-signed / custom-CA verification, malformed cert material, and
		// the N / unexpected-byte / timeout negotiation paths via a stub TCP server.
		// The server's own self-signed cert acts as its own CA (Issuer === Subject === CN=localhost).
		const { TEST_CONFIG, caught, describe, expect, test, testConnect } = suite;
		function readServerCa(): string {
			const raw = fs.readFileSync(SERVER_CA_PATH, 'utf8');
			const m = raw.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
			return m ? m[0] : raw;
		}
		const SERVER_CA = readServerCa();

		// An UNRELATED self-signed CA generated at runtime, used to prove a cert that is
		// NOT signed by the supplied CA is rejected. Generated lazily; if openssl is
		// unavailable the dependent test is skipped.
		const altCa: string = (() => {
			try {
				const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'postgres-tls-'));
				const key = `${scratch}/alt-ca.key`;
				const crt = `${scratch}/alt-ca.crt`;
				execFileSync('openssl', [
					'req',
					'-x509',
					'-newkey',
					'rsa:2048',
					'-nodes',
					'-keyout',
					key,
					'-out',
					crt,
					'-days',
					'2',
					'-subj',
					'/CN=not-the-server',
				], { stdio: 'ignore' });
				return fs.readFileSync(crt, 'utf8');
			} catch {
				return '';
			}
		})();

		// Stub TCP server that reads the 8-byte SSLRequest then runs `onRequest(sock)`.
		function makeStub(onRequest: (sock: net.Socket) => void): Promise<{ port: number; close: () => void }> {
			return new Promise((resolve) => {
				const srv = net.createServer((sock) => {
					sock.once('data', () => onRequest(sock));
				});
				srv.listen(0, '127.0.0.1', () => {
					const addr = srv.address() as net.AddressInfo;
					resolve({
						port: addr.port,
						close: () => {
							try {
								srv.close();
							} catch { /* */ }
						},
					});
				});
			});
		}

		// ── SSL config coercion (no socket) ────────────────────────────────────────
		describe('ssl config coercion', () => {
			test('ssl: true is stored verbatim on cfg', () => {
				expect(new Connection({ ssl: true }).cfg.ssl).toBe(true);
			});
			test('ssl: false is honored', () => {
				expect(new Connection({ ssl: false }).cfg.ssl).toBe(false);
			});
			test('omitted ssl defaults to false (config.ssl ?? false)', () => {
				expect(new Connection({}).cfg.ssl).toBe(false);
			});
			test('ssl: undefined coerces to false', () => {
				expect(new Connection({ ssl: undefined }).cfg.ssl).toBe(false);
			});
			test("ssl: 'require' is preserved as a non-boolean string (not falsey)", () => {
				expect(new Connection({ ssl: 'require' }).cfg.ssl).toBe('require');
			});
			test('ssl object is preserved by identity (fields reach tls.connect later)', () => {
				const o = { rejectUnauthorized: false, servername: 'x' };
				expect(new Connection({ ssl: o }).cfg.ssl).toBe(o);
			});
		});

		// ── SSLRequest framing (writer) ────────────────────────────────────────────
		describe('SSLRequest packet framing', () => {
			test('W.sslRequest() is exactly 8 bytes: length 8 + magic code 80877103', () => {
				const buf = W.sslRequest();
				expect(buf.length).toBe(8);
				expect(buf.readInt32BE(0)).toBe(8);
				expect(buf.readInt32BE(4)).toBe(80877103); // 0x04d2162f
			});
		});

		// ── Live TLS handshake against the SSL-enabled cluster ──────────────────────
		describe('live TLS handshake + pg_stat_ssl', () => {
			test('a pool fails fast when verification rejects the self-signed certificate', async () => {
				const pool = createPool({ ...TEST_CONFIG, ssl: 'verify-full' });
				const t0 = Date.now();
				try {
					expect(await caught(() => pool.acquire())).toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
				} finally {
					await pool.end();
				}
				expect(Date.now() - t0).toBeLessThan(3000);
			});

			test('ssl: true completes the handshake and runs SELECT 1 (no `in` TypeError)', async () => {
				const c = await testConnect({ ssl: true });
				try {
					const r = await c.query('select 1 as x');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('ssl: true -> pg_stat_ssl reports ssl = true for our backend', async () => {
				const c = await testConnect({ ssl: true });
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(true);
				} finally {
					await c.end();
				}
			});

			test("ssl: 'require' (string) enables TLS — pg_stat_ssl true", async () => {
				const c = await testConnect({ ssl: 'require' });
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('ssl: false -> plaintext, pg_stat_ssl ssl = false', async () => {
				const c = await testConnect({ ssl: false });
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('omitted ssl -> plaintext, pg_stat_ssl ssl = false', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('writes flow through the upgraded TLSSocket: several queries succeed in a row', async () => {
				const c = await testConnect({ ssl: true });
				try {
					for (let i = 0; i < 3; i++) {
						const r = await c.query('select $1::int as n', [i]);
						expect((r.rows[0] as unknown[])[0]).toBe(i);
					}
				} finally {
					await c.end();
				}
			});
		});

		// ── tls.connect option merging (spy that calls through to a real handshake) ──
		describe('tls.connect merged options', () => {
			test('ssl: true forces { rejectUnauthorized:false }, servername undefined for an IP host, exactly ONE tls.connect (in-place upgrade)', async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					c = await testConnect({ ssl: true }); // host is 127.0.0.1 (an IP)
					expect(spy.mock.calls.length).toBe(1); // single in-place upgrade, not a 2nd connection
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.rejectUnauthorized).toBe(false);
					expect(opts.servername).toBeUndefined(); // net.isIP('127.0.0.1') -> no SNI / no altname check
					expect(opts.socket).toBeDefined(); // upgrades the existing socket
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test("ssl: 'require' forces rejectUnauthorized:false", async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					c = await testConnect({ ssl: 'require' });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.rejectUnauthorized).toBe(false);
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('connecting by hostname passes servername === host (SNI)', async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					c = await testConnect({ host: 'localhost', ssl: { rejectUnauthorized: false } });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.servername).toBe('localhost');
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('explicit ssl.servername overrides the host-derived value (spread wins)', async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					// rejectUnauthorized:false so the bogus servername does not fail the handshake.
					c = await testConnect({ ssl: { rejectUnauthorized: false, servername: 'override.example' } });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.servername).toBe('override.example');
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('an ssl object with only `ca` keeps verification ON (rejectUnauthorized:true, not silently disabled)', async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					// ca + servername:'localhost' so verification actually succeeds against CN=localhost.
					c = await testConnect({ ssl: { ca: SERVER_CA, servername: 'localhost' } });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.ca).toBe(SERVER_CA);
					expect(opts.rejectUnauthorized).toBe(true); // verification explicitly ON (never silently false)
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('user checkServerIdentity is forwarded and invoked during a verified handshake', async () => {
				const spy = spyOn(tls, 'connect');
				let called = false;
				const csi = (_host: string, _cert: tls.PeerCertificate): Error | undefined => {
					called = true;
					return undefined;
				};
				let c: Connection | null = null;
				try {
					c = await testConnect({
						ssl: { ca: SERVER_CA, rejectUnauthorized: true, servername: 'localhost', checkServerIdentity: csi },
					});
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.checkServerIdentity).toBe(csi);
					expect(called).toBe(true); // actually ran for hostname verification
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('ssl.minVersion (TLSv1.3 restriction) passes through and still completes', async () => {
				const spy = spyOn(tls, 'connect');
				let c: Connection | null = null;
				try {
					c = await testConnect({ ssl: { rejectUnauthorized: false, minVersion: 'TLSv1.3' } });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					expect(opts.minVersion).toBe('TLSv1.3');
					const r = await c.query('select 1 as x');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});

			test('FOOTGUN: a non-enumerable `key` on the ssl object is dropped by the object spread (does NOT reach tls.connect)', async () => {
				const spy = spyOn(tls, 'connect');
				const sslObj: Record<string, unknown> = { rejectUnauthorized: false };
				Object.defineProperty(sslObj, 'key', { value: 'SECRET-KEY-PEM', enumerable: false });
				let c: Connection | null = null;
				try {
					c = await testConnect({ ssl: sslObj as unknown as tls.ConnectionOptions });
					const opts = spy.mock.calls[0]![0] as Record<string, unknown>;
					// `{ ...base, ...this.cfg.ssl }` copies only ENUMERABLE own props -> key is lost.
					expect(opts.key).toBeUndefined();
				} finally {
					spy.mockRestore();
					if (c) await c.end();
				}
			});
		});

		// ── Self-signed / verification semantics ───────────────────────────────────
		describe('self-signed cert + rejectUnauthorized', () => {
			test('ssl: { rejectUnauthorized: false } connects to the self-signed server', async () => {
				const c = await testConnect({ ssl: { rejectUnauthorized: false } });
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('ssl: { ca, rejectUnauthorized: true, servername: "localhost" } verifies and connects (cert acts as its own CA)', async () => {
				const c = await testConnect({ ssl: { ca: SERVER_CA, rejectUnauthorized: true, servername: 'localhost' } });
				try {
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
					expect((r.rows[0] as unknown[])[0]).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('ssl: { rejectUnauthorized: true } WITHOUT ca rejects the self-signed cert', async () => {
				const err = await caught(() => testConnect({ ssl: { rejectUnauthorized: true } }));
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/self[- ]signed|unable to verify|certificate/i);
			});

			test('a bare ssl: {} object defaults to Node verification (rejectUnauthorized true) and rejects the self-signed cert', async () => {
				const err = await caught(() => testConnect({ ssl: {} }));
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/self[- ]signed|unable to verify|certificate|Hostname/i);
			});

			test.skipIf(!altCa)('a cert NOT signed by the supplied CA is rejected (wrong/unrelated CA)', async () => {
				const err = await caught(() =>
					testConnect({ ssl: { ca: altCa, rejectUnauthorized: true, servername: 'localhost' } })
				);
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/self[- ]signed|unable to verify|certificate/i);
			});
		});

		// ── Malformed cert material -> catchable rejection, never an uncaughtException ─
		describe('sslmode named strings (live cluster, self-signed cert)', () => {
			// The cluster cert is self-signed, so the string modes (which verify against the SYSTEM CA
			// store, not a supplied CA) must REJECT it — proving they actually verify (unlike 'require').
			test("'verify-full' (string) rejects the self-signed server", async () => {
				const err = await caught(() => testConnect({ ssl: 'verify-full' }));
				expect((err as Error).message).toMatch(/self.?signed|unable to (get|verify)|certificate/i);
			});
			test("'verify-ca' (string) rejects the self-signed server", async () => {
				const err = await caught(() => testConnect({ ssl: 'verify-ca' }));
				expect((err as Error).message).toMatch(/self.?signed|unable to (get|verify)|certificate/i);
			});
			test('verify-ca semantics: chain verified, hostname skipped -> connects despite a wrong servername', async () => {
				let c: Connection | null = null;
				try {
					c = await testConnect({
						ssl: {
							ca: SERVER_CA,
							rejectUnauthorized: true,
							servername: 'wrong.example',
							checkServerIdentity: () => undefined,
						},
					});
					expect(((await c.query('select 1 as v')).rows[0] as unknown[])[0]).toBe(1);
				} finally {
					if (c) await c.end();
				}
			});
			test("'disable' connects in plaintext (pg_stat_ssl ssl = false)", async () => {
				let c: Connection | null = null;
				try {
					c = await testConnect({ ssl: 'disable' });
					const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()', [], { mode: 'object' });
					expect((r.rows[0] as { ssl: boolean }).ssl).toBe(false);
				} finally {
					if (c) await c.end();
				}
			});
		});

		describe('malformed cert material', () => {
			test('garbage `ca` PEM does not connect (rejects, no crash)', async () => {
				const err = await caught(() =>
					testConnect({ ssl: { ca: 'not a real pem at all', rejectUnauthorized: true, servername: 'localhost' } })
				);
				expect(err).toBeInstanceOf(Error);
			});

			test('garbage `cert`/`key` PEM surfaces as a connect rejection (tls.connect throw is caught)', async () => {
				const err = await caught(() =>
					testConnect({ ssl: { cert: 'garbage-cert', key: 'garbage-key', rejectUnauthorized: false } })
				);
				expect(err).toBeInstanceOf(Error);
			});
		});

		// ── SSLRequest negotiation: N / unexpected byte / timeout (stub TCP server) ──
		describe('SSL negotiation responses (stub server)', () => {
			test("ssl: 'require' against a server replying 'N' rejects with 'server does not support TLS'", async () => {
				const stub = await makeStub((sock) => sock.write(Buffer.from('N')));
				try {
					const err = await caught(() => testConnect({ port: stub.port, ssl: 'require', connectTimeout: 3000 }));
					expect((err as Error).message).toMatch(/server does not support TLS/);
				} finally {
					stub.close();
				}
			});

			test("ssl: true against a server replying 'N' rejects with 'server does not support TLS'", async () => {
				const stub = await makeStub((sock) => sock.write(Buffer.from('N')));
				try {
					const err = await caught(() => testConnect({ port: stub.port, ssl: true, connectTimeout: 3000 }));
					expect((err as Error).message).toMatch(/server does not support TLS/);
				} finally {
					stub.close();
				}
			});

			test("an ssl OBJECT against a server replying 'N' fails closed (no silent plaintext downgrade)", async () => {
				const stub = await makeStub((sock) => sock.write(Buffer.from('N'))); // declines TLS
				try {
					const err = await caught(() =>
						testConnect({ port: stub.port, ssl: { rejectUnauthorized: false }, connectTimeout: 500 })
					);
					// any requested TLS mode (incl. an object) now fails closed instead of downgrading.
					expect((err as Error).message).toMatch(/does not support TLS/);
				} finally {
					stub.close();
				}
			});

			test("an unexpected first byte ('E') rejects with 'unexpected SSL response byte'", async () => {
				const stub = await makeStub((sock) => sock.write(Buffer.from('E')));
				try {
					const err = await caught(() => testConnect({ port: stub.port, ssl: true, connectTimeout: 3000 }));
					expect((err as Error).message).toMatch(/unexpected SSL response byte: E/);
				} finally {
					stub.close();
				}
			});

			test("connect timeout fires when the server sends 'S' but stalls before the TLS handshake", async () => {
				const stub = await makeStub((sock) => {
					sock.write(Buffer.from('S')); /* never speaks TLS */
				});
				try {
					const err = await caught(() => testConnect({ port: stub.port, ssl: true, connectTimeout: 500 }));
					expect((err as Error).message).toMatch(/connect timeout after 500ms/);
				} finally {
					stub.close();
				}
			});
		});

		// ── API surface unchanged with SSL on ──────────────────────────────────────
		describe('API surface over TLS', () => {
			test('connect/query/stream/end all work over an encrypted socket', async () => {
				const c = await testConnect({ ssl: true });
				try {
					expect(typeof c.query).toBe('function');
					expect(typeof c.stream).toBe('function');
					const seen: number[] = [];
					for await (const row of c.stream('select g from generate_series(1,3) g')) {
						seen.push((row as unknown[])[0] as number);
					}
					expect(seen).toEqual([1, 2, 3]);
					expect(c.backendKey).not.toBeNull();
				} finally {
					await c.end();
				}
			});

			test('a backend error over TLS surfaces as a catchable PgError, connection recovers', async () => {
				const c = await testConnect({ ssl: true });
				try {
					const err = await caught(() => c.query('select * from no_such_table_postgres_tls'));
					expect(err).toBeInstanceOf(PgError);
					const ok = await c.query('select 7 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				} finally {
					await c.end();
				}
			});
		});

		// ── Roadmap / unimplemented (kept green as todos) ──────────────────────────
		describe('roadmap: SSL features not yet implemented', () => {
			test.todo('connection-string ?sslmode=disable/require/no-verify parsing', () => {});
			// sslmode=verify-ca / verify-full named modes -> IMPLEMENTED; see the "sslmode named strings" describe.
			test.todo('sslnegotiation=direct (PG17 direct-TLS) + ALPN "postgresql"', () => {});
			test.todo('PGSSLMODE / PGSSLCERT / PGSSLKEY / PGSSLROOTCERT env handling', () => {});
			test.todo('sslmode=prefer: attempt SSL then transparently fall back on N', () => {});
			test.todo('sslrootcert=system loads OS trust roots for verify-full', () => {});
			test.todo('fused S + ServerHello in one TCP segment (once-data only reads buf[0])', () => {});
			test.todo('SCRAM-SHA-256-PLUS channel binding over TLS', () => {});
		});

		describe('SCRAM channel binding (SCRAM-SHA-256-PLUS, tls-server-end-point)', () => {
			test('channel_binding=require over TLS connects — Postgres itself verifies the binding bytes', async () => {
				// The strongest possible check: the server recomputes tls-server-end-point from ITS cert and
				// validates our c= inside the signed SCRAM exchange. Wrong hash/encoding => auth failure.
				const c = await testConnect({ ssl: true, channelBinding: 'require' });
				try {
					expect((await c.query('select 1 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 1 });
				} finally {
					await c.end();
				}
			}, 10000);

			test("default 'prefer' binds automatically over TLS; 'disable' still connects plain", async () => {
				const bound = await testConnect({ ssl: true });
				try {
					expect((await bound.query('select 2 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 2 });
				} finally {
					await bound.end();
				}
				const plain = await testConnect({ ssl: true, channelBinding: 'disable' });
				try {
					expect((await plain.query('select 3 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 3 });
				} finally {
					await plain.end();
				}
			}, 10000);

			// A custom transport terminates its own TLS, so whether binding is possible depends on what the
			// factory resolves to — not something the constructor can know. Both directions are covered here.
			describe('require over a CUSTOM socket transport', () => {
				// plain TCP -> SSLRequest -> 'S' -> tls.connect on the same socket: what any self-TLS transport does
				const starttls = () =>
					new Promise<tls.TLSSocket>((resolve, reject) => {
						const { host, port } = TEST_CONFIG as { host: string; port: number };
						const raw = net.connect({ host, port }, () => {
							const req = Buffer.alloc(8);
							req.writeInt32BE(8, 0);
							req.writeInt32BE(80877103, 4);
							raw.write(req);
							raw.once('data', (b: Buffer) => {
								if (b[0] !== 0x53) return reject(new Error('server refused TLS'));
								const sec = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'localhost' });
								sec.once('secureConnect', () => resolve(sec));
								sec.once('error', reject);
							});
						});
						raw.once('error', reject);
					});

				test('CONNECTS when the transport exposes the certificate (node TLSSocket already does)', async () => {
					// The server recomputes tls-server-end-point from ITS cert inside the signed SCRAM exchange, so
					// reaching 'ready' at all proves the binding bytes matched — a custom socket really is bound here.
					const { user, password, database } = TEST_CONFIG as { user: string; password: string; database: string };
					const c = await connect({
						user,
						password,
						database,
						ssl: false,
						channelBinding: 'require',
						socket: starttls,
					});
					try {
						const r = await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()', [], { mode: 'object' });
						expect(r.rows[0]).toEqual({ ssl: true });
					} finally {
						await c.end();
					}
				}, 10000);

				test('REFUSED at auth when the transport hides it, naming what a transport must provide', async () => {
					const hidden = async () => {
						const sec = await starttls(); // same TLS session, stripped of the cert accessors
						const d = new Duplex({
							read() {},
							write(chunk, _e, cb) {
								sec.write(chunk, cb);
							},
							// The driver destroys the socket it was given when it refuses at auth: without this the TLS
							// session stays open, and the backend waits in authentication, blocking every DROP DATABASE
							// (it can't absorb the ProcSignalBarrier) until authentication_timeout
							destroy(err, cb) {
								sec.destroy();
								cb(err);
							},
						});
						sec.on('data', (b) => d.push(b));
						sec.on('close', () => d.push(null));
						sec.on('error', (e) => d.destroy(e));
						return d;
					};
					const { user, password, database } = TEST_CONFIG as { user: string; password: string; database: string };
					const err = await caught(() =>
						connect({ user, password, database, ssl: false, channelBinding: 'require', socket: hidden })
					);
					const msg = (err as Error).message;
					expect(msg).toMatch(/does not expose the server certificate/);
					expect(msg).not.toMatch(/node TLS only/); // it is NOT node-TLS-only any more
					// The remedy is the point of this message, so pin it exactly as styled: the two accessors a
					// transport may provide, and the stance to fall back to. A looser /getPeerCertificate/ passes
					// whether or not the identifiers are actually spelled out, which is what it has to prove.
					expect(msg).toContain('`getPeerX509Certificate()`');
					expect(msg).toContain('`getPeerCertificate(true)`');
					expect(msg).toContain('`raw` DER');
					expect(msg).toContain('`channel_binding=prefer`');
				}, 10000);

				test('plain TCP with no socket at all is still refused up front (nothing to wait for)', async () => {
					const err = await caught(() =>
						connect({ ...(TEST_CONFIG as object), ssl: false, channelBinding: 'require' })
					);
					expect((err as Error).message).toMatch(/channel_binding=require needs TLS/);
				});
			});

			test('replication() binds too: require over TLS on the walsender', async () => {
				const { replication } = await import('../../src/index.ts');
				const { TEST_CONFIG, TEST_DATABASE } = await import('../helpers/db.ts');
				const repl = await replication({ ...(TEST_CONFIG as object), ssl: true, channelBinding: 'require' });
				try {
					const sys = await repl.identify();
					expect(sys.dbname).toBe(TEST_DATABASE);
				} finally {
					repl.end();
				}
			}, 10000);

			// What `require` refuses, before any SCRAM message goes out. (The Neon entries relax `require` to `prefer` on
			// purpose, as Neon's own WebSocket driver does: they never reach these.)
			test('require refuses: no certificate, a certificate it cannot hash, and a server without -PLUS', async () => {
				const { scramForChannel, tlsServerEndPoint } = await import('../../src/auth.ts');
				const der = Buffer.from(SERVER_CA.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ''), 'base64');
				const both = ['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS'];
				expect(() => scramForChannel('pw', both, 'require', null)).toThrow(/does not expose the server certificate/);
				const garbage = Buffer.from('not a certificate');
				expect(tlsServerEndPoint(garbage)).toBeNull();
				expect(() => scramForChannel('pw', both, 'require', garbage)).toThrow(/cannot compute tls-server-end-point/);
				expect(() => scramForChannel('pw', ['SCRAM-SHA-256'], 'require', der)).toThrow(
					/did not offer SCRAM-SHA-256-PLUS/,
				);
				// prefer takes what it can get: unbound, flagged 'y' when it could have bound but the server offered no -PLUS
				expect(scramForChannel('pw', ['SCRAM-SHA-256'], 'prefer', der).clientFirst.startsWith('y,,')).toBe(true);
				expect(scramForChannel('pw', both, 'prefer', garbage).clientFirst.startsWith('n,,')).toBe(true);
				expect(scramForChannel('pw', both, 'prefer', der).mechanism).toBe('SCRAM-SHA-256-PLUS');
				expect(scramForChannel('pw', both, 'disable', der).clientFirst.startsWith('n,,')).toBe(true);
			});

			test('tls-server-end-point: the ASN.1 walk finds the cert signature hash; SCRAM encodes the binding', async () => {
				const { tlsServerEndPoint, parseSaslMechanisms, scram } = await import('../../src/auth.ts');
				// the cluster cert is sha256WithRSAEncryption (openssl req default) -> hash = sha256(DER)
				const der = Buffer.from(SERVER_CA.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ''), 'base64');
				const cb = tlsServerEndPoint(der);
				expect(cb).not.toBeNull();
				expect(cb!.length).toBe(32);
				const { createHash } = await import('node:crypto');
				expect(cb!.equals(createHash('sha256').update(der).digest())).toBe(true);

				expect(
					parseSaslMechanisms(
						Buffer.concat([Buffer.from([0, 0, 0, 10]), Buffer.from('SCRAM-SHA-256\0SCRAM-SHA-256-PLUS\0\0')]),
					),
				)
					.toEqual(['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS']);

				// -PLUS state machine: gs2 header + c= carry the binding; 'y' flag encodes capable-but-unoffered
				const plus = scram('pw', { cbData: Buffer.from('CBCB') });
				expect(plus.mechanism).toBe('SCRAM-SHA-256-PLUS');
				expect(plus.clientFirst.startsWith('p=tls-server-end-point,,n=*,r=')).toBe(true);
				const nonce = plus.clientFirst.split('r=')[1]!;
				const final = plus.continue(`r=${nonce}SRV,s=${Buffer.from('salt').toString('base64')},i=4096`);
				expect(final.split(',')[0]).toBe(
					'c=' + Buffer.concat([Buffer.from('p=tls-server-end-point,,'), Buffer.from('CBCB')]).toString('base64'),
				);
				const y = scram('pw', { gs2: 'y' });
				expect(y.clientFirst.startsWith('y,,')).toBe(true);
				const yNonce = y.clientFirst.split('r=')[1]!;
				expect(y.continue(`r=${yNonce}SRV,s=${Buffer.from('salt').toString('base64')},i=4096`).split(',')[0]).toBe(
					'c=eSws',
				); // base64('y,,')
			});
		});
	});

	suite.describe('node: two copies of the package', () => {
		// A project can load two copies of the driver, for example the copy bundled in drizzle-orm next to the
		// standalone package. A real second copy needs its own module graph, so the test copies the source
		// directory and imports the connection from there. The markers come from the copy under test.
		const { TEST_CONFIG, VARIANT, afterAll, beforeAll, expect, test } = suite;
		const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
		let copyDir: string;
		let conn: entry.Connection;

		beforeAll(async () => {
			copyDir = await mkdtemp(join(tmpdir(), 'postgres-second-copy-'));
			await cp(srcDir, copyDir, { recursive: true });
			const other = (await import(join(copyDir, 'index.ts'))) as typeof entry;
			expect(other.Connection).not.toBe(Connection);
			conn = await other.connect({ ...TEST_CONFIG, decode: VARIANT });
		});
		afterAll(async () => {
			await conn?.end();
			if (copyDir) await rm(copyDir, { recursive: true, force: true });
		});

		const POINT = '0101000020E6100000000000000000F03F0000000000000040'; // SRID=4326 POINT(1 2)

		test('geometry and defineType markers from one copy decode in the other copy', async () => {
			const complex = defineType('complex', {
				ascii: true,
				targets: { obj: (s) => ({ re: Number(s.slice(0, s.indexOf('+'))) }) },
			});
			const r = await conn.query(
				`select '${POINT}'::text g, '{"${POINT}"}'::text gs, '1.5+2i'::text c, '{"1+2i","3+4i"}'::text cs`,
				[],
				{ shape: { g: geometry('geojson'), gs: geometry.array('xy'), c: complex('obj'), cs: complex.array('obj') } },
			);
			expect(r.rows).toEqual([{
				g: { type: 'Point', coordinates: [1, 2], srid: 4326 },
				gs: [{ x: 1, y: 2 }],
				c: { re: 1.5 },
				cs: [{ re: 1 }, { re: 3 }],
			}]);
		});

		test('vector specs decode in either copy', async () => {
			const r = await conn.query(
				`select '[1,2.5]'::text v, '{"[1,2]","[3,4]"}'::text vs, '{1:1.5,3:2}/4'::text sv, '[0.5]'::text hv`,
				[],
				{ shape: { v: 'vector:array', vs: 'vector[]:array', sv: 'sparsevec:array', hv: 'halfvec:f32' } },
			);
			expect(r.rows).toEqual([{ v: [1, 2.5], vs: [[1, 2], [3, 4]], sv: [1.5, 0, 2, 0], hv: new Float32Array([0.5]) }]);
		});
	});
}

describe('driver over an injected Web-stream transport', () => {
	// Proves the multi-runtime transport seam: the driver runs over an injected WHATWG-Web-stream duplex
	// (what @drizzle-team/postgres/deno and @drizzle-team/postgres/cf provide) — not just a native net.Socket. We simulate it in Node/Bun
	// by taking a real TCP socket to the cluster, converting it to Web streams (Duplex.toWeb) and back
	// (Duplex.from) so chunks arrive as Uint8Array, exercising the onData Buffer-view coercion + binary
	// decode over a non-native transport. Requires the local cluster (`bun run test:setup`).
	const CFG = LOCAL_CONFIG;
	let open: Array<Awaited<ReturnType<typeof connect>>> = [];
	afterEach(async () => {
		for (const c of open) await c.end().catch(() => {});
		open = [];
	});
	// a socket factory that yields a Web-stream-backed Duplex (Deno.Conn / CF Socket look like this)
	const webTransport = () => async () => {
		const raw = net.connect({ host: CFG.host, port: CFG.port });
		await new Promise<void>((res, rej) => {
			raw.once('connect', () => res());
			raw.once('error', rej);
		});
		const { readable, writable } = Duplex.toWeb(raw); // Web streams; readable yields Uint8Array
		return Duplex.from({ readable, writable } as never) as Duplex;
	};
	test('connects, authenticates (SCRAM), and text-decodes', async () => {
		const c = await connect({ ...CFG, socket: webTransport() });
		open.push(c);
		const r = await c.query('select g::int4 as n, (g * 1.5)::float8 as f from generate_series(1, 5) g', [], {
			mode: 'object',
		});
		expect(r.rows).toEqual([
			{ n: 1, f: 1.5 },
			{ n: 2, f: 3 },
			{ n: 3, f: 4.5 },
			{ n: 4, f: 6 },
			{ n: 5, f: 7.5 },
		]);
	});

	test('binary decode works over the Web-stream transport (Uint8Array chunk path)', async () => {
		const c = await connect({ ...CFG, socket: webTransport() });
		open.push(c);
		const cols: CodegenCol[] = [
			{ name: 'f', oid: 701, format: 'binary' },
			{ name: 'big', oid: 20, format: 'binary' },
			{ name: 'ts', oid: 1184, format: 'binary', js: 'ms' },
		];
		const r = await c.queryTyped(
			`select 3.141592653589793::float8, 9223372036854775807::int8, '2021-06-02 12:34:56.789+00'::timestamptz`,
			[],
			cols,
			{ mode: 'object' },
		);
		expect(r.rows[0] as unknown).toEqual({
			f: 3.141592653589793,
			big: 9223372036854775807n,
			ts: Date.UTC(2021, 5, 2, 12, 34, 56, 789),
		});
	});

	test('metrics + a larger result stream correctly over the transport', async () => {
		const c = await connect({ ...CFG, socket: webTransport() });
		open.push(c);
		const r = await c.query('select g from generate_series(1, 500) g', [], { metrics: true });
		expect(r.rows.length).toBe(500);
		expect(r.metrics!.bytesReceived).toBeGreaterThan(0);
		expect(r.metrics!.rowCount).toBe(500);
	});
});
