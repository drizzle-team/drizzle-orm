// Connection pool over Connection with single-flight reconnect (circuit breaker).
// When establishing a connection fails (server down/restarting), the pool trips
// "down": ONE background probe retries with backoff+jitter while all acquirers wait,
// and only once the probe reconnects is the herd released — no reconnect storm into a
// recovering database. Dead idle connections are evicted on checkout; open transactions
// are rolled back before reuse. In-flight queries are never silently replayed.
//
// Pipelining: standalone queries (pool.query / pool.execute) do not check a connection out. They
// go to the least-loaded checked-in connection and pipeline with other callers' queries; below max
// a busy pool opens another connection first. Session-bound work still checks one out: transactions,
// connect(), batch/pipeline, cursors, COPY and bulk helpers, and queries with timeout, signal or
// snapshot (a cancel or a transaction must not touch other callers' queries). Off when the
// connections do not pipeline (`pipeline: false`, or behind a transaction-mode pooler).
import { AsyncLocalStorage } from 'node:async_hooks';
import { addBrand } from './brand.ts';
import { replicate, type ReplicateHandle, type ReplicateOptions } from './cdc.ts';
import { installVercelCompat, type VercelPoolSurface } from './compat/vercel.ts';
import {
	behindPoolerOf,
	type Connection,
	createDecodeState,
	createPooledConnection,
	type DecodeState,
	isUntrustedCertificate,
	pipelineDepthOf,
	prepareOf,
} from './connection.ts';
import type { TxFn } from './connection.ts';
import { Cursor, type CursorOptions } from './cursor.ts';
import { markConnectFailed } from './errors.ts';
import { LazyQuery, runElement } from './lazy-query.ts';
import { abortReason, cancelTimeoutOf, splitArgs, untilAborted, withTimeout } from './query-args.ts';
import type {
	AnyQueryOptions,
	AnyQueryResult,
	ArrayQueryOptions,
	BufferQueryOptions,
	ConnectionStreamOptions,
	ConnectionTypeConfig,
	DecodedQueryOptions,
	ObjectQueryOptions,
	PoolConfig,
	QueryArgs,
	QueryArgsWith,
	QueryOptions,
	QueryParams,
	QueryResult,
	RawQueryOptions,
	ShapeQueryOptions,
	TxOptions,
	WireQueryOptions,
} from './types.ts';
import type {
	BatchMetrics,
	BatchQuery,
	BatchResults,
	BatchRunOptions,
	BatchSettings,
	CallCancel,
	OnServer,
	SettledResults,
	TxSettings,
} from './types.ts';
import { resolveUrl, targetOf } from './url.ts';

/** The kind of connection a pool hands out. */
type Pooled = { pooled: true };

/** What a pool's connections connect to: `{ inProcess: true }` on an in-process PGlite, whose types leave out what
 *  one in-process session can't do (see `ConnectionTypeConfig`). */
// oxlint-disable-next-line typescript/no-empty-object-type -- `{}`: a server
export type PoolKind = Pick<ConnectionTypeConfig, 'inProcess'>;

interface Waiter {
	resolve: (c: Connection) => void;
	reject: (e: Error) => void;
	/** Set when its acquire timed out or was aborted: it takes no connection */
	timedOut?: boolean;
}

// A shared query that found no connection to run on: every one is checked out, or none is open yet.
interface SharedWaiter {
	run: (c: Connection) => void;
	reject: (e: Error) => void;
	retry: () => void; // start over, e.g. to wait for recovery once the breaker trips
}

// The txGuard marker. `active` is flipped off when the transaction settles, so work that was merely
// STARTED inside the callback but runs after it (a detached task) is not falsely rejected — the ban is
// scoped to the transaction's LIFETIME, not just to the async context that inherits it.
interface TxMark {
	active: boolean;
}

// The Vercel attachDatabasePool() surface (options.idleTimeoutMillis + on('release')) is grafted onto
// every instance by compat/vercel.ts; this declaration merge puts it on Pool's TYPE.
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging, no-unused-vars -- compat/vercel.ts adds these members at runtime; `Kind` matches the class's
export interface Pool<Kind extends PoolKind = {}> extends VercelPoolSurface {}

// Errors that mean "this database will never come back on its own" — don't probe. Everything here needs
// an OPERATOR (or the provider's console) to change something, so retrying only replaces a precise
// message with a generic timeout. Deliberately NOT here: 53300 too_many_connections, 57P03
// cannot_connect_now and the ECONNREFUSED family — those DO clear on their own, and `broken` is
// permanent for the life of the pool, so misclassifying one poisons every later acquire.
const FATAL_CODES = new Set([
	'28P01', // invalid_password
	'28000', // invalid_authorization_specification
	'3D000', // invalid_catalog_name (no such database)
	'08004', // server rejected the connection (pg_hba, or a provider refusing this endpoint)
]);
// Neon/provider control-plane refusals ride in on a generic code with the reason in the message.
const DISABLED_ENDPOINT =
	/endpoint (?:is|has been) disabled|disabled endpoint|quota (?:exceeded|exhausted)|exceeded .*quota/i;
function classify(err: unknown): 'fatal' | 'unavailable' {
	const e = err as { code?: string; message?: string } | null;
	const code = e?.code;
	if (code !== undefined && FATAL_CODES.has(code)) return 'fatal';
	// `fatal` is Drizzle Postgres's own marker for "retrying this cannot help": misconfiguration and unusable
	// transports, which carry no SQLSTATE to key off. Connection already honours it in its reconnect
	// loop (isFatalAuth); without it here a config error looks like an outage, so the breaker trips,
	// every acquire waits out the full acquireTimeout, and the probe just re-runs the same failure.
	if ((err as { fatal?: boolean } | null)?.fatal === true) return 'fatal';
	if (isUntrustedCertificate(err)) return 'fatal';
	if (typeof e?.message === 'string' && DISABLED_ENDPOINT.test(e.message)) return 'fatal';
	return 'unavailable'; // ECONNREFUSED/RESET/timeout, 57P0x shutdown, connection terminated, ...
}

const TX_GUARD_MSG =
	'@drizzle/postgres: this pool was used INSIDE its own transaction() callback. That checks out a second connection, so the '
	+ 'query would run outside the transaction — blind to its uncommitted rows, and untouched by its rollback — and '
	+ 'deadlocks the pool once every connection is held. Use the handle the callback is given: '
	+ 'pool.transaction(async (tx) => { await tx.query(...) }). Naming that parameter `pool` shadows the outer one and '
	+ 'makes the mistake unwriteable. If you really do want a separate connection here, wrap it in '
	+ 'pool.outsideTransaction(() => ...). Disable this check with { txGuard: false }.';

// oxlint-disable-next-line typescript/no-empty-object-type -- `{}`: a server
export class Pool<Kind extends PoolKind = {}> {
	private cfg: PoolConfig;
	private decode?: DecodeState; // decoders + row mapper cache, shared by this pool's connections only
	private max: number;
	private idle: Connection[] = [];
	private all = new Set<Connection>();
	private out = new Set<Connection>(); // checked-out (double-release guard)
	private waiters: Waiter[] = []; // waiting because the pool is at max
	// Pipelined pool: independent queries share the checked-in connections instead of checking one out.
	private shareQueries: boolean;
	private opening = 0; // connections grow() is still opening
	private sharedWaiters: SharedWaiter[] = [];
	private closed = false;

	// Idle-connection eviction (a connection sitting in `idle` past idleMs is closed and dropped).
	private idleMs: number;
	private idleTimers = new Map<Connection, ReturnType<typeof setTimeout>>();
	// compat/vercel.ts grafts the attachDatabasePool() surface (options + on) onto the instance;
	// release() fires this notifier so Vercel can extend the instance's lifetime.
	private notifyRelease: () => void;

	// reconnect / circuit breaker
	private rcEnabled: boolean;
	private base: number;
	private maxBackoff: number;
	private acquireTimeout: number;
	private down = false;
	private broken: Error | null = null; // fatal, unrecoverable (e.g. auth)
	private recovered: (() => void)[] = []; // wake-ups for acquirers waiting on recovery
	// Why the breaker tripped, and why the latest probe attempt failed. Kept so a recovery timeout can
	// name a CAUSE — without these the pool reports "timed out waiting for the database to recover" and
	// the actual ECONNREFUSED / 429 / SCRAM failure is lost.
	private probeTimer?: ReturnType<typeof setTimeout>; // the probe loop's backoff sleep, cleared by end()
	private probeWake?: () => void;
	private lastDownError: Error | null = null;
	private lastProbeError: Error | null = null;
	private probeConnectMs: number; // per-attempt connect timeout for the probe (see startProbe)

	// How long an acquire may sit at max before failing (0 = forever, the old behaviour).
	private acquireMs: number;
	// txGuard: PER-POOL AsyncLocalStorage, created lazily on the first transaction() — a pool that never
	// opens one pays literally nothing, and per-pool (not global) means poolA's tx never bans poolB.
	private guardTx: boolean;
	private als?: AsyncLocalStorage<TxMark>;

	/** @internal The server the pool's connections dial, read from its config without connecting: the host (or the
	 *  unix socket path), port and database. */
	serverTarget(): { host: string; port: number; database: string } {
		const { host, port, database } = targetOf(this.cfg);
		return { host: this.cfg.path ?? host, port, database };
	}

	constructor(config: string | PoolConfig = {}) {
		const cfg = resolveUrl(typeof config === 'string' ? { url: config } : config); // string / url -> config
		this.cfg = cfg;
		cancelTimeoutOf(cfg.cancelTimeout); // its connections open later: throw here, not at the first query
		this.max = cfg.max ?? 10;
		const rc = cfg.reconnect;
		this.rcEnabled = rc !== false;
		const o = rc && typeof rc === 'object' ? rc : {};
		this.base = o.baseMs ?? 50;
		this.maxBackoff = o.maxMs ?? 2000;
		this.acquireTimeout = o.acquireTimeoutMs ?? 30000;
		// The probe loop must ITERATE inside a waiter's window. With connectTimeout === acquireTimeout
		// (both 30s by default) a single STALLED attempt — a proxy that accepts the socket then never
		// finishes startup — outlives every waiter, so the breaker never re-evaluates and the pool never
		// self-heals. Bound each attempt well under the acquire window instead.
		const halfWindow = this.acquireTimeout > 0 ? Math.floor(this.acquireTimeout / 2) : 5000;
		this.probeConnectMs = Math.max(
			1,
			Math.min(cfg.connectTimeout ?? 30000, o.probeConnectTimeoutMs ?? Math.min(5000, halfWindow)),
		);
		this.acquireMs = cfg.acquireTimeoutMillis ?? 30000;
		this.guardTx = cfg.txGuard !== false;
		this.idleMs = cfg.idleTimeoutMillis ?? 0;
		this.notifyRelease = installVercelCompat(this, this.idleMs);
		this.shareQueries = pipelineDepthOf(cfg) > 1;
		this.behindPooler = behindPoolerOf(cfg);
		this.prepare = prepareOf(cfg);
	}

	/** Whether this pool's connections go through a transaction-mode pooler (PgBouncer, Supavisor, a Neon
	 *  `-pooler` host): detected from the host and port, or stated by the `pooler` option or a `?pooler=` /
	 *  `?pgbouncer=` URL flag (ADR 0019). Not to be confused with a pooled connection, which is any
	 *  connection this pool opened. */
	readonly behindPooler: boolean;

	/** Whether queries may use server-side named statements: the `prepare` option, else off behind a pooler.
	 *  A `{ name }` on a query is dropped when this is false. */
	readonly prepare: boolean;

	/** Connections open, idle and checked out. */
	get size(): number {
		return this.all.size;
	}
	/** Connections open and idle. */
	get idleCount(): number {
		return this.idle.length;
	}
	/** Calls waiting for a connection. */
	get waiting(): number {
		return this.waiters.length + this.sharedWaiters.length;
	}
	/** True while the pool can't reach the server: new connections fail, and with `reconnect` on, acquires wait
	 *  for a probe to succeed (see `lastError`). */
	get isDown(): boolean {
		return this.down;
	}
	/** Why the pool is currently `down` (or last was): the newest probe failure, else the error that
	 *  tripped the breaker. `null` when healthy. The same error rides as `cause` on a recovery timeout. */
	get lastError(): Error | null {
		return this.broken ?? this.lastProbeError ?? this.lastDownError;
	}

	// idle eviction: a connection sitting in `idle` past idleMs is closed and dropped
	private armIdleTimer(conn: Connection): void {
		if (this.idleMs <= 0) return;
		this.clearIdleTimer(conn);
		this.idleTimers.set(
			conn,
			setTimeout(() => {
				this.idleTimers.delete(conn);
				const i = this.idle.indexOf(conn);
				if (i < 0) return; // checked out again meanwhile
				this.idle.splice(i, 1);
				this.all.delete(conn);
				void conn.end();
			}, this.idleMs),
		);
	}
	private clearIdleTimer(conn: Connection): void {
		const t = this.idleTimers.get(conn);
		if (t) {
			clearTimeout(t);
			this.idleTimers.delete(conn);
		}
	}

	/** Run `fn` with the txGuard lifted — for the rare deliberate "I want a SEPARATE connection here, one
	 *  that outlives this transaction's rollback" (an audit row that must survive). Uses run(), never
	 *  enterWith()/disable(), which Workers' AsyncLocalStorage omits. */
	outsideTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
		if (!this.als) return Promise.resolve(fn());
		// `await` INSIDE the scope: pool.query() is LAZY, so returning its lazy query unawaited would run the
		// acquire in the CALLER's context (guard still armed) and defeat the hatch.
		return this.als.run({ active: false }, async () => await fn());
	}

	/** Start a managed CDC session, the same as {@link replicate}. The replication connection uses the
	 *  connection settings of this pool, so `options` has no `url`: where it connects and how, and how values
	 *  decode (`types`, `jsonBigints`, `temporal`, `int8`, `textValues`), with its `plugins`. The session does not
	 *  use a pool connection, and `end()` does not stop it. */
	replicate(options: Omit<ReplicateOptions, 'url'>): ReplicateHandle {
		return replicate({ ...options, url: this.cfg });
	}

	/** @internal Whether its queries share pipelined connections: a cancel on one could stop another caller's query. */
	get sharesQueries(): boolean {
		return this.shareQueries;
	}

	/** Check out a connection for your own use: reuses an idle one, opens one while below `max`, else waits (up to
	 *  `acquireTimeoutMillis`). Give it back with `release()`. `connect()` returns it with a `release` bound. */
	acquire(): Promise<Connection<Pooled>> {
		return this.take();
	}

	// Every pool op funnels through acquire(), so ONE check covers query/execute/batch/pipeline/
	// cursor/connect/bulk*/copy* and nested transaction().
	private checkUsable(): void {
		if (this.closed) throw new Error('pool is closed');
		if (this.als?.getStore()?.active) throw new Error(TX_GUARD_MSG);
		if (this.broken) throw this.broken;
	}

	// Check out a live idle connection, evicting dead ones that died while idle
	private takeIdle(): Connection<Pooled> | null {
		while (this.idle.length) {
			const i = this.shareQueries ? this.checkoutIndex() : this.idle.length - 1;
			if (i < 0) break; // every checked-in connection is busy with shared queries: open another
			const c = this.idle[i]!;
			this.idle.splice(i, 1);
			this.clearIdleTimer(c); // no longer idle
			if (c.state === 'closed') {
				this.all.delete(c);
				continue;
			}
			this.out.add(c);
			return c;
		}
		return null;
	}

	// acquire(), leaving the wait for a connection to be released when `signal` aborts
	private async take(signal?: AbortSignal): Promise<Connection<Pooled>> {
		this.checkUsable();
		if (this.down && this.rcEnabled) await this.waitForRecovery();
		const idle = this.takeIdle();
		if (idle) return idle;
		if (this.all.size < this.max) {
			try {
				const c = await this.open();
				this.out.add(c);
				return c;
			} catch (e) {
				if (!this.rcEnabled) throw e;
				this.trip(e as Error);
				if (this.broken) throw this.broken;
				return this.take(signal); // breaker is now down -> wait for the single probe
			}
		}
		return this.waitForFree(signal);
	}

	// Run a call on a connection checked out for it. Its `timeout` runs from the call, the wait for a connection
	// included, and its `signal` leaves the wait at once: a connection the wait still brings goes back. With `cancel`
	// on, a connection that runs other callers' queries runs the call's only after them: its CancelRequest then stops
	// none of theirs, and an abort before then leaves the call unsent.
	private async callOn<T, O extends CallCancel>(
		opts: O,
		cancel: boolean,
		run: (conn: Connection<Pooled>, opts: O) => Promise<T>,
	): Promise<T> {
		if (opts.timeout == null && opts.signal === undefined) {
			const conn = await this.acquire(); // the txGuard check lives in acquire(), as for every pool op
			try {
				return await run(conn, opts);
			} finally {
				this.release(conn); // rolls back defensively if the connection somehow stayed in a transaction
			}
		}
		this.checkUsable();
		const idle = this.down && this.rcEnabled ? null : this.takeIdle();
		if (idle !== null && idle._load === 0) {
			try {
				return await run(idle, opts);
			} finally {
				this.release(idle);
			}
		}
		const { timeout, signal: callSignal, ...rest } = opts;
		return withTimeout({ timeout, signal: callSignal }, async (signal) => {
			const conn = idle ?? (await this.waitFor(signal!));
			if (cancel) conn._afterCurrent(true);
			try {
				return await run(conn, { ...rest, signal } as O);
			} finally {
				if (cancel) conn._afterCurrent(false);
				this.release(conn);
			}
		});
	}

	// acquire(), for a call that `signal` aborts: at max the wait leaves the queue, and an open or a wait for recovery
	// is raced, the connection it brings going back
	private async waitFor(signal: AbortSignal): Promise<Connection<Pooled>> {
		if (signal.aborted) throw abortReason(signal);
		if (!this.down && this.all.size >= this.max) return this.waitForFree(signal);
		const pending = this.take(signal);
		return untilAborted(signal, pending).catch((e: unknown) => {
			if (signal.aborted) pending.then((c) => this.release(c), () => {});
			throw e;
		});
	}

	// Which checked-in connection an exclusive checkout takes: the newest with no shared queries on it.
	// When all of them are busy, -1 while the pool can still open one (so the checkout does not wait
	// behind other callers' queries), else the least-loaded.
	private checkoutIndex(): number {
		let best = -1, load = Infinity;
		for (let i = this.idle.length - 1; i >= 0; i--) {
			const c = this.idle[i]!;
			if (c.state === 'closed') return i; // acquire evicts it
			const l = c._load;
			if (l === 0) return i;
			if (l < load) {
				best = i;
				load = l;
			}
		}
		return this.all.size < this.max ? -1 : best;
	}

	// At max: park until someone releases. Bounded by acquireTimeoutMillis so exhaustion surfaces as a
	// loud, self-describing error instead of an unbounded hang. An abort of `signal` leaves the queue at once.
	private waitForFree(signal?: AbortSignal): Promise<Connection<Pooled>> {
		return new Promise<Connection<Pooled>>((resolve, reject) => {
			if (signal?.aborted) return reject(abortReason(signal));
			if (this.acquireMs <= 0 && signal === undefined) {
				this.waiters.push({ resolve, reject });
				return;
			}
			let to: ReturnType<typeof setTimeout> | undefined;
			const done = () => {
				if (to !== undefined) clearTimeout(to);
				signal?.removeEventListener('abort', onAbort);
			};
			const w: Waiter = {
				resolve: (c) => {
					done();
					resolve(c);
				},
				reject: (e) => {
					done();
					reject(e);
				},
			};
			const leave = (e: Error) => {
				w.timedOut = true;
				const i = this.waiters.indexOf(w);
				if (i >= 0) this.waiters.splice(i, 1);
				done();
				reject(e);
			};
			const onAbort = () => leave(abortReason(signal!));
			if (this.acquireMs > 0) {
				to = setTimeout(() =>
					leave(
						markConnectFailed(
							new Error(
								`@drizzle/postgres: pool acquire timed out after ${this.acquireMs}ms — all ${this.max} connection(s) are checked out.${this.stuckHint()}`,
							),
						),
					), this.acquireMs); // never let a pending acquire keep the process alive (pg-pool does the same);
				// workerd's setTimeout returns a number with no unref
				(to as { unref?: () => void }).unref?.();
			}
			signal?.addEventListener('abort', onAbort, { once: true });
			this.waiters.push(w);
		});
	}

	// Diagnostic ONLY, evaluated after the timeout already fired — never a trigger. A snapshot cannot tell
	// a deadlock from a tx awaiting slow non-DB work, but once the wait has expired, "every holder is idle
	// inside a transaction" is a strong enough signal to name the usual culprit (as knex's message does).
	private stuckHint(): string {
		if (!this.out.size) return '';
		for (const c of this.out) {
			if (!c.inTransaction) return '';
			const s = c.stats;
			if (s.inflight || s.queued) return '';
		}
		return ' Every one of them is sitting IDLE inside an open transaction, so none will be released:'
			+ ' a common cause is using the pool inside a transaction() callback (which needs a second connection'
			+ ' while the first is still held) — use the `tx` handle passed to the callback instead.';
	}

	private async open(connectTimeout?: number): Promise<Connection<Pooled>> {
		// Pooled connections are fragile: the POOL owns reconnection (its breaker), so a
		// dead member is evicted, not self-reconnecting. Disable Connection-level reconnect.
		// The constructor validates config BEFORE any I/O (bad connection string, an impossible
		// channel_binding combo, a NUL in `options`), so whatever it throws will throw identically on
		// every retry — mark it fatal so the breaker fails fast with the real message instead of
		// reporting a database that is "not recovering".
		let conn: Connection<Pooled>;
		try {
			this.decode ??= createDecodeState(this.cfg);
			conn = createPooledConnection({
				...this.cfg,
				reconnect: false,
				...(connectTimeout === undefined ? {} : { connectTimeout }),
			}, this.decode);
		} catch (e) {
			throw Object.assign(e as Error, { fatal: true });
		}
		this.all.add(conn);
		try {
			await conn.connect();
		} catch (e) {
			this.all.delete(conn);
			throw e;
		}
		return conn;
	}

	// ---- circuit breaker ----
	private trip(err: Error): void {
		if (classify(err) === 'fatal') {
			this.broken = err;
			this.settleBreaker();
			return;
		}
		if (this.down || this.closed) return;
		this.lastDownError = err; // the cause a recovery timeout will report
		this.lastProbeError = null;
		this.down = true;
		this.startProbe();
		for (const w of this.sharedWaiters.splice(0)) w.retry(); // they now wait for recovery instead
	}

	// single-flight: exactly one connection probes the server while everyone waits.
	private startProbe(): void {
		void (async () => {
			for (let attempt = 0; this.down && !this.closed; attempt++) {
				const backoff = Math.min(this.maxBackoff, this.base * 2 ** attempt);
				await this.probeNap(backoff * (0.5 + Math.random() * 0.5)); // jitter; cancelled by end()/recovery
				if (!this.down || this.closed) return;
				try {
					const c = await this.open(this.probeConnectMs); // bounded so the loop iterates inside a waiter's window
					this.idle.push(c);
					this.armIdleTimer(c); // the probe connection becomes the first reusable one
					this.lastProbeError = null;
					this.settleBreaker(); // recovered -> release the herd
					return;
				} catch (e) {
					this.lastProbeError = e as Error; // keep the newest cause for waitForRecovery's rejection
					if (classify(e as Error) === 'fatal') {
						this.broken = e as Error;
						this.settleBreaker();
						return;
					}
					// otherwise keep probing with growing backoff
				}
			}
		})();
	}

	// The probe's backoff sleep, cancellable. A bare setTimeout here outlives the pool: end() during a
	// backoff round leaves the timer armed (up to maxBackoff of delayed process exit, and a hard failure
	// under a leak sanitizer). Cancelling RESOLVES it so the loop wakes and re-checks down/closed.
	private probeNap(ms: number): Promise<void> {
		return new Promise<void>((r) => {
			const wake = () => {
				this.probeTimer = undefined;
				this.probeWake = undefined;
				r();
			};
			this.probeWake = wake;
			this.probeTimer = setTimeout(wake, ms);
		});
	}

	private cancelProbeNap(): void {
		if (this.probeTimer !== undefined) clearTimeout(this.probeTimer);
		this.probeWake?.(); // resolves the pending nap; the loop's next `down/closed` check ends it
	}

	// Clear the down flag and wake everyone waiting on recovery (they re-check broken/closed).
	private settleBreaker(): void {
		this.down = false;
		this.cancelProbeNap();
		for (const w of this.recovered.splice(0)) w();
		if (this.sharedWaiters.length) this.flushShared();
	}

	private waitForRecovery(): Promise<void> {
		// Built HERE, not in the setTimeout callback: a timer-built Error's stack is just Timeout._onTimeout
		// with no application frame, which is useless for finding the query that was waiting.
		// No connection was opened for the waiting query, so it never ran: a connect failure.
		const timedOut = markConnectFailed(
			new Error(`pool acquire timed out after ${this.acquireTimeout}ms waiting for the database to recover`),
		);
		return new Promise<void>((resolve, reject) => {
			let done = false;
			const to = setTimeout(() => {
				if (done) return;
				done = true;
				const i = this.recovered.indexOf(onRecover);
				if (i >= 0) this.recovered.splice(i, 1);
				const cause = this.lastProbeError ?? this.lastDownError; // the outage's real error, else nothing to add
				if (cause) {
					(timedOut as { cause?: unknown }).cause = cause;
					timedOut.message += ` (last error: ${cause.message})`;
				}
				reject(timedOut);
			}, this.acquireTimeout);
			const onRecover = () => {
				if (done) return;
				done = true;
				clearTimeout(to);
				if (this.closed) reject(new Error('pool is closed'));
				else if (this.broken) reject(this.broken);
				else resolve();
			};
			this.recovered.push(onRecover);
		});
	}

	// ---- checkout/checkin ----
	/** Return a connection from `acquire()`. A transaction it left open is rolled back first. Releasing a connection
	 *  twice, or one from another pool, does nothing. */
	release(conn: Connection): void {
		if (!this.out.has(conn)) return; // double-release / foreign connection
		this.out.delete(conn);
		this.notifyRelease(); // attachDatabasePool() listens for 'release' (extends instance life)
		// A canceled query is still draining: reuse the connection only once it is known to survive the cancel.
		const settled = conn.cancelSettled;
		if (settled) {
			void settled.then(() => this.reclaim(conn));
			return;
		}
		this.reclaim(conn);
	}

	private reclaim(conn: Connection): void {
		if (conn.state === 'closed') {
			this.all.delete(conn);
			this.refill();
			return;
		}
		if (this.closed) {
			this.all.delete(conn);
			void conn.end();
			return;
		}
		if (conn.inTransaction) { // never leak tx state across checkouts
			conn.execute('ROLLBACK').then(() => this.checkin(conn)).catch(() => {
				this.all.delete(conn);
				void conn.end();
				this.refill();
			});
			return;
		}
		this.checkin(conn);
	}

	private checkin(conn: Connection): void {
		// A live connection returning during an outage proves the server is back.
		if (this.down) {
			this.idle.push(conn);
			this.armIdleTimer(conn);
			this.settleBreaker();
			return;
		}
		const w = this.waiters.shift();
		if (w) {
			this.out.add(conn);
			w.resolve(conn);
		} else {
			this.idle.push(conn);
			this.armIdleTimer(conn);
			if (this.sharedWaiters.length) this.flushShared();
		}
	}

	private refill(): void {
		if (this.down || this.closed) return; // the probe handles recovery; don't herd
		if (this.sharedWaiters.length) this.flushShared(); // opens a connection for them when one is free
		while (this.waiters.length && this.all.size < this.max) {
			const w = this.waiters.shift()!;
			// The waiter's acquire can time out or abort while the connection opens: the connection then goes to the
			// next waiter or idles, and a failed open doesn't queue the waiter again
			this.open().then((c) => {
				if (w.timedOut) return this.checkin(c);
				this.out.add(c);
				w.resolve(c);
			}).catch((e) => {
				if (!this.rcEnabled) return w.reject(e as Error);
				if (!w.timedOut) this.waiters.unshift(w);
				this.trip(e as Error);
				if (this.broken) this.failWaiters(this.broken);
			});
		}
	}

	private failWaiters(err: Error): void {
		for (const w of this.waiters.splice(0)) w.reject(err);
		for (const w of this.sharedWaiters.splice(0)) w.reject(err);
	}

	// ---- shared (pipelined) queries ----

	/** @internal Run one standalone query: shared with other queries when the pool pipelines, else on
	 *  a connection checked out for it alone. */
	_run(
		sql: string,
		params: QueryParams,
		opts: QueryOptions,
		onConnection?: (c: Connection) => void,
	): Promise<AnyQueryResult> {
		// A cancel stops whatever the backend runs at that moment, which on a shared connection can be
		// someone else's query, so only an abort that sends none (`cancel: false`) may share; a snapshot query is
		// a transaction of its own.
		//
		// The statement's text is not looked at: a caller opens a transaction with `transaction()`, which takes a
		// connection of its own. A `BEGIN` sent here as plain SQL runs on a shared connection, with other callers'
		// statements behind it; the check-in below ends such a transaction.
		if (
			!this.shareQueries || (opts.cancel !== false && (opts.timeout != null || opts.signal !== undefined))
			|| opts.snapshot !== undefined
		) {
			// on a connection of its own, a cancel can only stop this query: send it
			if (opts.cancel === false) {
				const { cancel: _, ...rest } = opts;
				opts = rest;
			}
			return this.callOn(opts, true, (conn, opts) => {
				onConnection?.(conn);
				return conn.execute(sql, params, opts);
			});
		}
		const signal = opts.signal;
		if (signal?.aborted) return Promise.reject(abortReason(signal));
		if (this.closed) return Promise.reject(new Error('pool is closed'));
		if (this.als?.getStore()?.active) return Promise.reject(new Error(TX_GUARD_MSG));
		if (this.broken) return Promise.reject(this.broken);
		if (this.down && this.rcEnabled) {
			return this.waitForRecovery().then(() => this._run(sql, params, opts, onConnection));
		}
		const c = this.pickShared();
		if (c) return this.runShared(c, sql, params, opts, onConnection);
		return new Promise<AnyQueryResult>((resolve, reject) => {
			this.waitShared(
				(conn) => this.runShared(conn, sql, params, opts, onConnection).then(resolve, reject),
				reject,
				() => this._run(sql, params, opts, onConnection).then(resolve, reject),
				signal,
			);
		});
	}

	// The least-loaded checked-in connection, evicting dead ones on the way. When every one is busy and
	// the pool is below max, opens another and returns null: the query waits for the new connection (its
	// own backend) instead of pipelining behind other queries. Pipelining starts once the pool is full.
	private pickShared(): Connection | null {
		let best: Connection | null = null, load = Infinity;
		for (let i = this.idle.length - 1; i >= 0; i--) {
			const c = this.idle[i]!;
			if (c.state === 'closed') {
				this.idle.splice(i, 1);
				this.clearIdleTimer(c);
				this.all.delete(c);
				continue;
			}
			const l = c._load;
			if (l < load) {
				best = c;
				load = l;
				if (l === 0) break;
			}
		}
		if (load > 0 && this.all.size < this.max && !this.down) this.grow();
		return load > 0 && this.opening > 0 ? null : best;
	}

	// Open one more connection for shared queries. It is checked in like a released one: it serves an
	// exclusive waiter first, then the shared waiters.
	private grow(): void {
		this.opening++;
		this.open().then((c) => {
			this.opening--;
			if (this.closed) {
				this.all.delete(c);
				void c.end();
				return;
			}
			this.checkin(c);
		}, (e: unknown) => {
			this.opening--;
			if (this.closed) return;
			if (this.rcEnabled) {
				this.trip(e as Error); // the breaker's probe reopens; recovery flushes the waiters
				if (this.broken) this.failWaiters(this.broken);
			} else if (this.idle.length === 0 && this.opening === 0) {
				for (const w of this.sharedWaiters.splice(0)) w.reject(e as Error);
			} else if (this.sharedWaiters.length) this.flushShared();
		});
	}

	private runShared(
		c: Connection,
		sql: string,
		params: QueryParams,
		opts: QueryOptions,
		onConnection?: (c: Connection) => void,
	): Promise<AnyQueryResult> {
		if (this.idleMs > 0) this.clearIdleTimer(c);
		onConnection?.(c);
		const p = c.execute(sql, params, opts);
		const after = () => this.afterShared(c);
		p.then(after, after);
		return p;
	}

	private afterShared(c: Connection): void {
		const i = this.idle.indexOf(c);
		if (i < 0) return; // checked out or evicted meanwhile; its owner handles it
		if (c.state === 'closed') {
			this.idle.splice(i, 1);
			this.clearIdleTimer(c);
			this.all.delete(c);
			this.refill();
			return;
		}
		if (c.inTransaction) {
			// A shared query opened a transaction with plain SQL. Stop dispatching here; the
			// release queues a ROLLBACK behind the queries already sent, then checks the connection back in.
			this.idle.splice(i, 1);
			this.clearIdleTimer(c);
			this.out.add(c);
			this.release(c);
			return;
		}
		if (this.sharedWaiters.length) this.flushShared();
		else if (c._load === 0) {
			this.notifyRelease();
			this.armIdleTimer(c);
		}
	}

	// No connection is checked in. Wait for one, bounded by acquireTimeoutMillis like an exclusive acquire. An
	// abort of `signal` leaves the queue at once, so the query is never sent.
	private waitShared(
		run: (c: Connection) => void,
		reject: (e: Error) => void,
		retry: () => void,
		signal?: AbortSignal,
	): void {
		if (this.acquireMs <= 0 && signal === undefined) {
			this.sharedWaiters.push({ run, reject, retry });
			return;
		}
		let to: ReturnType<typeof setTimeout> | undefined;
		const done = () => {
			if (to !== undefined) clearTimeout(to);
			signal?.removeEventListener('abort', onAbort);
		};
		const w: SharedWaiter = {
			run: (c) => {
				done();
				run(c);
			},
			reject: (e) => {
				done();
				reject(e);
			},
			retry: () => {
				done();
				retry();
			},
		};
		const leave = (e: Error) => {
			const i = this.sharedWaiters.indexOf(w);
			if (i >= 0) this.sharedWaiters.splice(i, 1);
			w.reject(e);
		};
		const onAbort = () => leave(abortReason(signal!));
		if (this.acquireMs > 0) {
			to = setTimeout(() =>
				leave(
					markConnectFailed(
						new Error(
							`@drizzle/postgres: pool acquire timed out after ${this.acquireMs}ms — all ${this.max} connection(s) are checked out.${this.stuckHint()}`,
						),
					),
				), this.acquireMs);
			(to as { unref?: () => void }).unref?.();
		}
		signal?.addEventListener('abort', onAbort, { once: true });
		this.sharedWaiters.push(w);
	}

	// Hand waiting shared queries to the checked-in connections, least-loaded first.
	private flushShared(): void {
		if (this.closed) return this.failWaiters(new Error('pool is closed'));
		if (this.broken) return this.failWaiters(this.broken);
		if (this.down) return;
		while (this.sharedWaiters.length) {
			const c = this.pickShared();
			if (!c) return;
			this.sharedWaiters.shift()!.run(c);
		}
	}

	/** Build a LAZY query. It does NOT run until awaited, `.execute()`d, or passed to `pool.batch(...)`.
	 *  Awaiting it (or `.execute()`) runs it as a one-shot autocommit query, pipelined with other callers'
	 *  queries on the least-loaded connection (see the pipelining note at the top of this file) — or on a
	 *  connection of its own with `pipeline: false`, or when its `timeout`/`signal` may send a CancelRequest
	 *  (see `cancel`). Its value is composition: hand un-run queries to `pool.batch`. The row type follows `mode`, with
	 *  the overloads of a pooled connection's `query`: declared alike, they keep `Pool | Connection` callable. */
	query<K extends string>(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<K, Pooled & Kind>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a `Pool | Connection` union keeps when the generic ones differ
	query(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<string, Pooled & Kind>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	query(sql: string, ...args: QueryArgs<ArrayQueryOptions<Pooled & Kind>>): LazyQuery<QueryResult<unknown[]>>;
	query(
		sql: string,
		...args: QueryArgsWith<ObjectQueryOptions<Pooled & Kind>>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	query(sql: string, ...args: QueryArgsWith<WireQueryOptions<Pooled & Kind>>): LazyQuery<Uint8Array[]>;
	query(
		sql: string,
		...args: QueryArgsWith<BufferQueryOptions<Pooled & Kind>>
	): LazyQuery<QueryResult<(Buffer | null)[]>>;
	query(sql: string, ...args: QueryArgsWith<RawQueryOptions<Pooled & Kind>>): LazyQuery<QueryResult<Buffer>>;
	query(sql: string, ...args: QueryArgs<DecodedQueryOptions<Pooled & Kind>>): LazyQuery<QueryResult<unknown>>;
	query(sql: string, ...args: QueryArgs<AnyQueryOptions<Pooled & Kind>>): LazyQuery<AnyQueryResult>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see Connection.query
	query(sql: string, params?: QueryParams | QueryOptions, opts?: QueryOptions): LazyQuery<any> {
		return new LazyQuery<any, QueryOptions>(this, sql, ...splitArgs(params, opts));
	}

	/** Run a query NOW and return a Promise. The eager sibling of `query()` —
	 *  use it for fire-and-forget or when you don't want lazy semantics. `pool.execute(x)` ≡ `pool.query(x).execute()`.
	 *  The row type follows `mode`, as for `query`. */
	execute<K extends string>(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<K, Pooled & Kind>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a `Pool | Connection` union keeps when the generic ones differ
	execute(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<string, Pooled & Kind>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(sql: string, ...args: QueryArgs<ArrayQueryOptions<Pooled & Kind>>): Promise<QueryResult<unknown[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<ObjectQueryOptions<Pooled & Kind>>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(sql: string, ...args: QueryArgsWith<WireQueryOptions<Pooled & Kind>>): Promise<Uint8Array[]>;
	execute(
		sql: string,
		...args: QueryArgsWith<BufferQueryOptions<Pooled & Kind>>
	): Promise<QueryResult<(Buffer | null)[]>>;
	execute(sql: string, ...args: QueryArgsWith<RawQueryOptions<Pooled & Kind>>): Promise<QueryResult<Buffer>>;
	execute(sql: string, ...args: QueryArgs<DecodedQueryOptions<Pooled & Kind>>): Promise<QueryResult<unknown>>;
	execute(sql: string, ...args: QueryArgs<AnyQueryOptions<Pooled & Kind>>): Promise<AnyQueryResult>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see Connection.execute
	execute(sql: string, params?: QueryParams | QueryOptions, opts?: QueryOptions): Promise<any> {
		return this._run(sql, ...splitArgs(params, opts));
	}

	/** Run a set of lazy queries of `query()` and statements in object form (`{ sql, params, ...options }`, which cost
	 *  no lazy query) as ONE ATOMIC transaction on a single connection, in ONE round trip:
	 *  BEGIN, the queries and COMMIT are pipelined back-to-back in a single socket write, ended by one Sync — or the
	 *  transaction rolls back and the call rejects if ANY fails (all-or-nothing). Results in input order. Reach for
	 *  pipeline() when the queries are independent (no atomicity), or parallel() to fan out.
	 *  Pipelines even with `pipeline: false` and behind a transaction pooler.
	 *  `options` configure the transaction, as for `begin(options, fn)` (isolation, readOnly, deferrable,
	 *  snapshot); `timeout` and `signal` abort it, as a query's do (see CallCancel).
	 *  A query's own error carries `failedQueryIndex` (its position in `queries`); an error from the snapshot
	 *  import or COMMIT (e.g. a deferred constraint) belongs to no query and has none.
	 *  With `metrics` on, the results carry the batch's telemetry as `results.metrics` (see BatchMetrics):
	 *  each query's metrics plus what the batch did as a whole, such as its round trips and how many
	 *  statements the server parsed or reused. */
	batch<const Q extends readonly BatchQuery[]>(
		queries: Q,
		options: BatchSettings<Kind> & { metrics: true | 'ms' | 'us' },
	): Promise<BatchResults<Q> & { metrics: BatchMetrics }>;
	batch<const Q extends readonly BatchQuery[]>(
		queries: Q,
		options?: BatchSettings<Kind>,
	): Promise<BatchResults<Q> & { metrics?: BatchMetrics }>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `any`: no array relates to the overloads' mapped results
	batch(queries: readonly BatchQuery[], options?: BatchRunOptions): Promise<any> {
		const t0 = options?.metrics ? performance.now() : 0;
		return this.callOn(options ?? {}, options?.cancel !== false, (conn, options) => conn._batch(queries, options, t0));
	}

	/** Pipeline a set of queries, as `batch()` takes them, on ONE connection with NO transaction: sent back-to-back (~1 round trip),
	 *  each its OWN autocommit — a failure does NOT roll back the others. Use batch() when you need
	 *  all-or-nothing atomicity. Never rejects for a query error: waits for every query and resolves with one
	 *  `Promise.allSettled`-style entry per query, in input order — the same shape as `parallel()`.
	 *  Pipelines even with `pipeline: false`, which only covers independent queries. Behind a transaction
	 *  pooler it sends one query per round trip, since each is its own transaction. */
	pipeline<const Q extends readonly BatchQuery[]>(queries: Q, options?: CallCancel): Promise<SettledResults<Q>>;
	pipeline(
		queries: readonly BatchQuery[],
		options?: CallCancel,
	): Promise<PromiseSettledResult<QueryResult<unknown>>[]> {
		return this.callOn(options ?? {}, options?.cancel !== false, (conn, options) => conn.pipeline(queries, options));
	}

	/** Run a set of queries, as `batch()` takes them, concurrently, FANNED OUT across connections (parallel backends): each takes a
	 *  free connection, or opens one while the pool is below max; once every connection is busy they
	 *  pipeline on the least-loaded ones. No atomicity, and it NEVER rejects: it waits for every query to settle and
	 *  resolves with one `Promise.allSettled`-style entry per query, in input order — `{ status: 'fulfilled',
	 *  value }` for a result or `{ status: 'rejected', reason }` for that query's error. `options` apply to each
	 *  query that sets none: its `timeout` and `signal` abort it as its own would. */
	parallel<const Q extends readonly BatchQuery[]>(queries: Q, options?: CallCancel): Promise<SettledResults<Q>>;
	parallel(
		queries: readonly BatchQuery[],
		options?: CallCancel,
	): Promise<PromiseSettledResult<QueryResult<unknown>>[]> {
		// each takes a connection of its own
		return Promise.allSettled(
			queries.map((q) => runElement(q, this, undefined, options) as Promise<QueryResult<unknown>>),
		);
	}

	/** Batch-insert via unnest on one checked-out connection — see Connection.bulkInsert. */
	async bulkInsert(...args: Parameters<Connection['bulkInsert']>): Promise<QueryResult<unknown>> {
		const { client, release } = await this.connect();
		try {
			return await (client as Connection).bulkInsert(...args);
		} finally {
			release();
		}
	}

	/** Bulk-UPDATE by key on one checked-out connection — see Connection.bulkUpdate. */
	async bulkUpdate(...args: Parameters<Connection['bulkUpdate']>): Promise<QueryResult<unknown>> {
		const { client, release } = await this.connect();
		try {
			return await (client as Connection).bulkUpdate(...args);
		} finally {
			release();
		}
	}

	/** COPY FROM STDIN on one checked-out connection — see Connection.copyFrom. */
	async copyFrom(
		...args: Parameters<Connection<ConnectionTypeConfig & Kind>['copyFrom']>
	): Promise<QueryResult<unknown>> {
		const { client, release } = await this.connect();
		try {
			return await client.copyFrom(...args);
		} finally {
			release();
		}
	}

	/** Bulk-load rows with COPY on one checked-out connection — see Connection.copyMany. */
	async copyMany(
		...args: Parameters<Connection<ConnectionTypeConfig & Kind>['copyMany']>
	): Promise<QueryResult<unknown>> {
		const { client, release } = await this.connect();
		try {
			return await client.copyMany(...args);
		} finally {
			release();
		}
	}

	/** Run a query whose result columns are declared upfront, as `Connection.queryTyped` does, on a connection checked
	 *  out for it. */
	async queryTyped(...args: Parameters<Connection<Pooled & Kind>['queryTyped']>): Promise<QueryResult<unknown>> {
		const conn = await this.acquire();
		try {
			return await conn.queryTyped(...args);
		} finally {
			this.release(conn);
		}
	}

	/** Iterate a query's rows as they arrive, as `Connection.stream` does, on a connection checked out for the stream:
	 *  at the first `next()`, and released when the loop ends, fails or breaks. Breaking cancels the query, as on any
	 *  pooled connection outside a transaction. */
	stream<Row = unknown[]>(
		sql: string,
		...args: QueryArgs<ConnectionStreamOptions<Pooled & Kind>, readonly unknown[]>
	): AsyncIterableIterator<Row> {
		return this.held((conn) => conn.stream<Row>(sql, ...args));
	}

	/** COPY … TO STDOUT as a raw byte relay, as `Connection.copyTo` does, on a connection checked out for it: at the
	 *  first `next()`, and released when the loop ends, fails or breaks. Breaking cancels the COPY. `result` settles
	 *  once the COPY has run, so only after the loop has started. */
	copyTo(
		...args: Parameters<Connection<Pooled & Kind>['copyTo']>
	): AsyncIterableIterator<Uint8Array> & { result: Promise<{ command: string | null; rowCount: number | null }> } {
		let settle!: (result: Promise<{ command: string | null; rowCount: number | null }>) => void;
		const result = new Promise<{ command: string | null; rowCount: number | null }>((resolve) => {
			settle = resolve;
		});
		result.catch(() => {}); // its error also surfaces through the iterator, as on a connection
		const relay = this.held((conn) => {
			const copy = conn.copyTo(...args);
			settle(copy.result);
			return copy;
		}, (e) => settle(Promise.reject(e)));
		return Object.assign(relay, { result });
	}

	// `open`'s iterator on a connection checked out for it at the first next(), released when the iterator ends, fails
	// or is closed early: closing runs the iterator's own return() first, which cancels a stream or a COPY.
	private held<T>(
		open: (conn: Connection<Pooled>) => AsyncIterableIterator<T>,
		onAcquireError?: (e: unknown) => void,
	): AsyncIterableIterator<T> {
		// oxlint-disable-next-line typescript/no-this-alias -- the generator rebinds `this`
		const pool = this;
		return (async function*() {
			let conn: Connection<Pooled>;
			try {
				conn = await pool.acquire();
			} catch (e) {
				onAcquireError?.(e);
				throw e;
			}
			try {
				yield* open(conn);
			} finally {
				pool.release(conn);
			}
		})();
	}

	/** Server-side cursor on a DEDICATED pooled connection — created synchronously; the
	 *  connection is checked out on the first next() and released when the cursor is drained,
	 *  closed, or aborted by its guards. */
	cursor<Row = Record<string, unknown>>(
		opts: OnServer<Kind, CursorOptions, Omit<CursorOptions, 'snapshot'>>,
	): Cursor<Row>;
	cursor<Row = Record<string, unknown>>(opts: CursorOptions): Cursor<Row> {
		return new Cursor<Row>(async () => {
			const { client, release } = await this.connect();
			return { conn: client, release };
		}, opts);
	}

	/** Check out a dedicated connection (e.g. for a transaction). `release()` is idempotent. */
	async connect(): Promise<{ client: Connection<Pooled & Kind>; release: () => void }> {
		const client = await this.acquire();
		return { client, release: () => this.release(client) };
	}

	/** Run `fn` inside a transaction on a reserved pool connection: checks out a connection, sends BEGIN
	 *  (with optional isolation/mode options), runs the callback, then COMMITs (returning its value) or
	 *  ROLLBACKs and rethrows — and always releases the connection. Calls on `tx` reject once the callback has settled.
	 *  A nested `tx.begin(...)` uses a SAVEPOINT.
	 *  `transaction()` is an alias. Queries issued concurrently inside pipeline on the one reserved connection. */
	begin<T>(fn: TxFn<T, ConnectionTypeConfig & Kind>): Promise<T>;
	begin<T>(options: TxSettings<Kind>, fn: TxFn<T, ConnectionTypeConfig & Kind>): Promise<T>;
	begin<T>(a: TxOptions | TxFn<T>, b?: TxFn<T>): Promise<T> {
		return this.withTx(a, b);
	}
	transaction<T>(fn: TxFn<T, ConnectionTypeConfig & Kind>): Promise<T>;
	transaction<T>(options: TxSettings<Kind>, fn: TxFn<T, ConnectionTypeConfig & Kind>): Promise<T>;
	transaction<T>(a: TxOptions | TxFn<T>, b?: TxFn<T>): Promise<T> {
		return this.withTx(a, b);
	}

	private async withTx<T>(a: TxOptions | TxFn<T>, b?: TxFn<T>): Promise<T> {
		const conn = await this.acquire(); // BEFORE the guard scope is entered — a tx's own checkout is legal
		const run = () => (typeof a === 'function' ? conn.begin(a) : conn.begin(a, b!));
		if (!this.guardTx) {
			try {
				return await run();
			} finally {
				this.release(conn);
			}
		}
		this.als ??= new AsyncLocalStorage<TxMark>(); // first transaction on this pool arms the guard
		const mark: TxMark = { active: true };
		try {
			return await this.als.run(mark, run);
		} finally {
			// mark BEFORE release: a waiter woken by release() must not still see this tx as active
			mark.active = false;
			this.release(conn);
		} // release() rolls back if fn left the conn in a tx (defensive) and checks it back in
	}

	/** Close the pool: rejects calls waiting for a connection, and closes every connection, checked out ones too.
	 *  Later calls reject with 'pool is closed'. */
	async end(): Promise<void> {
		this.closed = true;
		this.cancelProbeNap(); // a probe mid-backoff would otherwise keep its timer armed past end()
		const err = new Error('pool ended');
		this.failWaiters(err);
		for (const w of this.recovered.splice(0)) w(); // wake recovery-waiters -> they reject (closed)
		for (const t of this.idleTimers.values()) clearTimeout(t);
		this.idleTimers.clear();
		const conns = [...this.all];
		this.all.clear();
		this.idle = [];
		this.out.clear();
		await Promise.all(conns.map((c) => c.end()));
	}
}

addBrand(Pool, 'Pool');
