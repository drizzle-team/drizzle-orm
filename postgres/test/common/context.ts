// What the shared driver tests get: the runner's functions (skip-aware, with the `c` and `pool` fixtures) and the
// driver under test.
import type { ConnectConfig, Connection, Pool, PoolConfig } from '../../src/core.ts';
import { PgError } from '../../src/core.ts';
import { type Fixture, type Registrar, registrar, type Runner } from './suite.ts';

/** What a driver's clients can't do, for the shared tests that check it among other things: the test runs, the
 *  assertions on it are off.
 *  - 'coarse-clock': the clock moves only on I/O, so a sub-millisecond duration can measure 0
 *  - 'error-fields': a server error carries only its code, severity and message (no detail, constraint, table, …)
 *  - 'startup-params': the session's startup settings are applied by SET, with no startup packet (pg_settings
 *    reports their source as 'session', not 'client')
 *  - 'fifo': queries sent together are separate requests, so they settle in any order, not the order they were sent
 *  - 'fixture-roles': the server has none of the test cluster's login roles (scramuser over SCRAM, md5user over MD5):
 *    the tests log in as the driver's own user, and nothing logs in over MD5
 *  - 'copy': no COPY sub-protocol, so a COPY statement fails with the service's own error, not the client's
 *  - 'float-text': floats arrive as numbers, so a float as text is the number's JS text, not Postgres' (`1000000000000000`
 *    where Postgres writes `1e+15`) */
export type Lack =
	| 'coarse-clock'
	| 'copy'
	| 'error-fields'
	| 'fifo'
	| 'fixture-roles'
	| 'float-text'
	| 'startup-params';

/** A driver under test. Stateless (HTTP) drivers hand out their client for both a connection and a pool: the shared
 *  tests that need what it lacks are in its skip list. */
export interface Driver {
	/** A fresh connection with the driver's settings, `o` over them */
	connect(o?: Partial<ConnectConfig>): Promise<Connection<{ pooled: false }>>;
	/** A fresh pool with the driver's settings, `o` over them */
	pool(o?: Partial<PoolConfig>): Pool;
	/** What the driver connects to: host/port/user/password/database, or a url. Empty for an in-process database or an
	 *  HTTP endpoint. */
	config: ConnectConfig;
	/** A connection string for the same target, for the drivers whose entry connects by one alone */
	url?: string;
	/** The driver's entry module */
	entry: Record<string, unknown>;
	/** The decode strategy the driver's connections use */
	decode: 'jit' | 'interpreted';
	/** The per-test timeout budget, in milliseconds */
	timeout: number;
	/** A @drizzle-team/postgres/node connection over TCP to the database the driver queries, with `o` and the session
	 *  in UTC: the oracle of the parity tests */
	reference?(o?: Partial<ConnectConfig>): Promise<Connection>;
	/** What the driver's clients can't do (see Lack) */
	lacks?: readonly Lack[];
	/** Settings that point the driver at an endpoint nothing listens on. Default: port 59999 on its host. */
	unreachable?: Partial<PoolConfig>;
	/** The login and database the server sees, where `config` doesn't name them (a gateway's or an embedded server's) */
	target?: Target;
	/** Runs before the shared tests: a real service's database gets the fixtures a test database starts with */
	setup?(): Promise<void>;
	/** Runs after every test of the file */
	teardown?(): Promise<void>;
}

export interface DbContext {
	/** A fresh connection */
	c: Connection<{ pooled: false }>;
	/** A fresh pool */
	pool: Pool;
}

export interface Suite extends Registrar<DbContext> {
	driver: Driver;
	PgError: typeof PgError;
	VARIANT: 'jit' | 'interpreted';
	TEST_TIMEOUT: number;
	/** driver.config */
	TEST_CONFIG: ConnectConfig;
	/** The user, password and database the driver logs in with: driver.config's, read out of its url when it has one */
	TARGET: Target;
	/** driver.unreachable */
	UNREACHABLE: Partial<PoolConfig>;
	testConnect: Driver['connect'];
	testPool: Driver['pool'];
	/** A connection checked out of its own pool, so it can cancel queries. `end()` also ends the pool. */
	testPooledConnect(o?: Partial<PoolConfig>): Promise<Connection<{ pooled: true }>>;
	/** Checks a connection out of `pool`, which nothing else uses. `end()` also ends the pool. */
	acquireFromOwnPool(pool: Pool): Promise<Connection<{ pooled: true }>>;
	/** Runs `fn` with a fresh connection that is always ended afterwards */
	withConn<T>(fn: (c: Connection<{ pooled: false }>) => Promise<T>, o?: Partial<ConnectConfig>): Promise<T>;
	/** Runs `fn` with a fresh pooled connection that is always ended afterwards, with its pool */
	withPooledConn<T>(fn: (c: Connection<{ pooled: true }>) => Promise<T>, o?: Partial<PoolConfig>): Promise<T>;
	/** Captures a rejection; throws if the operation resolves. Takes any thenable (a lazy PoolQuery too). */
	caught(fn: () => unknown): Promise<unknown>;
	/** Whether the driver's clients can't do `what` */
	lacks(what: Lack): boolean;
	/** The pid of the server process behind `c`, as pg_stat_activity and pg_terminate_backend know it. Not
	 *  `c.backendKey.pid`: behind a proxy (Neon) that is the proxy's key, which names no server process. */
	serverPid(c: { query: Connection['query'] }): Promise<number>;
}

export interface SuiteOptions<S> {
	runner: Runner;
	/** Shared tests (names or ' > '-joined paths) that don't apply to this driver */
	skipTests?: readonly string[];
	/** The driver's own tests */
	addTests?: (suite: S) => void;
}

export async function acquireFromOwnPool(pool: Pool): Promise<Connection<{ pooled: true }>> {
	const conn = await pool.acquire();
	const endConnection = conn.end.bind(conn);
	return Object.assign(conn, {
		end: async () => {
			await endConnection();
			await pool.end();
		},
	});
}

export async function caught(fn: () => unknown): Promise<unknown> {
	try {
		await fn();
	} catch (e) {
		return e;
	}
	throw new Error('expected the operation to reject, but it resolved');
}

/** Where a config logs in: its url's user, password, database, host and port when it has one */
export interface Target {
	user: string;
	password: string;
	database: string;
	host: string;
	port: number;
}

/** The target of a config, read out of its url when it has one */
export function targetOf(config: ConnectConfig): Target {
	const url = config.url ?? (config as { connectionString?: string }).connectionString;
	if (url) {
		const u = new URL(url);
		const user = decodeURIComponent(u.username);
		return {
			user,
			password: decodeURIComponent(u.password),
			database: decodeURIComponent(u.pathname.slice(1)) || user,
			host: u.hostname,
			port: Number(u.port || 5432),
		};
	}
	const user = String(config.user ?? '');
	return {
		user,
		password: String(config.password ?? ''),
		database: String(config.database ?? user),
		host: String(config.host ?? ''),
		port: Number(config.port ?? 5432),
	};
}

/** The suite context for `driver`, its skip list applied */
export function suiteFor(
	driver: Driver,
	runner: Runner,
	skipTests?: readonly string[],
): Suite & { checkSkips(): void } {
	const fixtures: { [K in keyof DbContext]: Fixture<DbContext[K]> } = {
		c: { open: () => driver.connect(), close: (c) => c.end() },
		pool: { open: () => driver.pool(), close: (p) => p.end() },
	};
	const testPooledConnect = (o: Partial<PoolConfig> = {}) => acquireFromOwnPool(driver.pool({ max: 1, ...o }));
	return {
		...registrar(runner, fixtures, skipTests, driver.timeout),
		driver,
		PgError,
		VARIANT: driver.decode,
		TEST_TIMEOUT: driver.timeout,
		TEST_CONFIG: driver.config,
		TARGET: driver.target ?? targetOf(driver.config),
		UNREACHABLE: driver.unreachable ?? { port: 59999 },
		testConnect: (o) => driver.connect(o),
		testPool: (o) => driver.pool(o),
		testPooledConnect,
		acquireFromOwnPool,
		async withConn(fn, o) {
			const c = await driver.connect(o);
			try {
				return await fn(c);
			} finally {
				await c.end();
			}
		},
		async withPooledConn(fn, o) {
			const c = await testPooledConnect(o);
			try {
				return await fn(c);
			} finally {
				await c.end();
			}
		},
		caught,
		lacks: (what) => driver.lacks?.includes(what) ?? false,
		serverPid: async (c) => {
			const r = await c.query('select pg_backend_pid() as pid', [], { mode: 'array' });
			return (r.rows[0] as unknown as [number])[0];
		},
	};
}
