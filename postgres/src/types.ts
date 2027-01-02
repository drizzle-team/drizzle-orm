import type * as tls from 'node:tls';
/** The STRUCTURAL surface Drizzle Postgres needs from a custom `socket` — node's Duplex satisfies it, so a
 *  node stream passes unchanged; other runtimes implement it directly (no `as unknown as` casts).
 *  Required: the event trio + write + end (all a replication connection touches). Optional methods
 *  unlock specific features and degrade loudly, not silently, when absent: `once`/`off` — COPY FROM
 *  drain backpressure; `pause`/`resume` — cursor/stream/copyTo memory bounds (without them the
 *  socket keeps pushing and buffers grow unboundedly); `destroy` — hard teardown on cancel;
 *  `setKeepAlive` — TCP liveness probes for replication; a transport without it silently skips. */
export interface PostgresSocket {
	on(event: 'data', listener: (chunk: Buffer | Uint8Array) => void): unknown;
	on(event: 'error', listener: (err: Error) => void): unknown;
	on(event: 'close', listener: () => void): unknown;
	write(data: Uint8Array): boolean | void;
	end(cb?: () => void): unknown;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural boundary: node's typed-overload once/off must remain assignable
	once?(event: string, listener: (...args: any[]) => void): unknown;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	off?(event: string, listener: (...args: any[]) => void): unknown;
	pause?(): unknown;
	resume?(): unknown;
	destroy?(err?: Error): unknown;
	setKeepAlive?(enable: boolean, initialDelayMs?: number): unknown;
	/** The IP address of the peer. If a transport opened the socket, a cancel request dials it; see
	 *  `TransportTarget.address`. */
	readonly remoteAddress?: string;
	/** The server runs in this process (PGlite). The driver then sets no server-side session timeout: one that
	 *  fires ends the only backend there is, and the guard it gives against a frozen client process is moot when
	 *  the server is frozen with it. */
	readonly inProcess?: boolean;
}

/** How a connection dials the server and cancels a running query. `connect` resolves to a connected,
 *  TLS-negotiated socket. `cancel` opens a new connection to the server, sends an out-of-band
 *  CancelRequest on it, and resolves once the server has closed that connection. Without `cancel`, a
 *  canceled query falls back to closing its socket.
 *
 *  `cancel` must call `isQueryRunning()` on the open cancel connection, just before it writes the
 *  CancelRequest. If it returns false, the canceled query has ended, and `cancel` must close the
 *  connection without writing, because the request would stop a later query. A `cancel` that ignores
 *  `isQueryRunning` sends the request even after the query has ended. */
export interface Transport {
	connect(config: TransportTarget, signal: AbortSignal): Promise<PostgresSocket>;
	cancel?(
		config: TransportTarget,
		key: { pid: number; secret: number },
		isQueryRunning: () => boolean,
	): Promise<void>;
}
/** The connection settings that a transport reads, after the URL and the defaults apply. */
export type TransportTarget = Pick<NormalizedConfig, 'host' | 'port' | 'path' | 'ssl' | 'connectTimeout'> & {
	/** For `cancel` only: the IP address of the server that runs the query, taken from the
	 *  `remoteAddress` of the socket that `connect` returned. Dial it instead of `host`, so that DNS cannot
	 *  send the cancel to another server. TLS still checks the certificate against `host`. It is missing
	 *  when that socket reports no `remoteAddress`, and when the config has a `socket` factory, because
	 *  such a socket can lead to a proxy. Then dial `host`. */
	address?: string;
};
import type { NormalizedConfig } from './connection.ts';
import type { JsonBigints } from './decode.ts';
import type { Plugin, QueryMetrics } from './plugin.ts';
import type { ShapeMapper } from './shape.ts';
import type { ParamType, ShapeSpec } from './spec.ts';

/** Row-shape of a query result. */
/** 'wire' returns the statement's raw backend messages (Uint8Array[]) — the answer to "what did this
 *  statement return": {T,D,C,E,I} with framing intact, protocol acks (1/2/3/t), the nondeterministic
 *  'n', and connection-level events (Z/S/N/A/K) excluded. Entries are CONTIGUOUS RUNS of messages
 *  (concatenate for the stream) — entry count scales with socket chunks, never with rows. Resolves
 *  even when the statement FAILED (the E frame is in the array); only connection-level failures reject. */
export type ResultMode = 'array' | 'object' | 'buffer' | 'raw' | 'wire';

/** Decodes the raw text-format bytes of a single field into a JS value. */
export type Decoder = (buf: Buffer) => unknown;

export interface Field {
	name: string;
	tableOid: number;
	columnId: number;
	dataTypeOid: number;
	dataTypeSize: number;
	typeModifier: number;
	format: number;
}

export interface QueryResult<Row = unknown> {
	/** The result rows, in the form `mode` asks for. */
	rows: Row[];
	/** The result's column names, in order. Empty for a statement that returns no columns. */
	columns: string[];
	/** The row count from the command tag (`INSERT 0 3` -> 3); without one in the tag, the number of rows returned,
	 *  else `null`. */
	rowCount: number | null;
	/** The command tag's first word (`'SELECT'`, `'INSERT'`, `'CREATE'` for `CREATE TABLE`…), or `null` when the
	 *  server sent none (an empty query). */
	command: string | null;
	/** Per-query timings + sizes, present only when the query opted in with `{ metrics: true }`. */
	metrics?: QueryMetrics;
	/** The resolved decode plan, present only when the query opted in with `{ debug: true }`. */
	debug?: QueryDebug;
}

/** How a query's result was decoded — surfaced by `{ debug: true }` for inspection/tuning. */
export interface QueryDebug {
	sql: string;
	mode: ResultMode;
	/** Server-side prepared-statement name (undefined = unnamed / simple execution). */
	statementName?: string;
	/** True if this reused a cached prepared statement (Parse skipped — 2nd+ execution). */
	reusedPreparedStatement: boolean;
	/** True if this statement name was cached bound to DIFFERENT SQL, so the old prepared statement was
	 *  deallocated and re-Parsed. Reusing one name for alternating SQL re-Parses on every switch (a footgun —
	 *  prefer one name per distinct SQL). */
	repreparedSqlChanged?: boolean;
	/** Which row mapper ran: 'jit' (compiled per-shape function), 'interpreted' (per-column loop, no eval),
	 *  or 'none' (buffer/raw modes return undecoded cells). */
	decode: 'jit' | 'interpreted' | 'none';
	/** The generated JIT mapper source (only when `decode === 'jit'`). */
	mapperSource?: string;
	/** The resolved column plan: wire OID + the format we requested + any JS-target/JSON override. */
	columns: Array<{ name: string; oid: number; format: 'text' | 'binary'; js?: string; json?: boolean }>;
	/** Transparent auto-retries performed on this query (absent if the first attempt succeeded). A prepared
	 *  statement invalidated by DDL (SQLSTATE 0A000 "cached plan must not change result type" / 26000
	 *  "prepared statement does not exist") is Close+re-Parsed and re-run once — safe because both are raised
	 *  before execution, so no rows were affected. */
	retries?: number;
	/** SQLSTATE codes of the swallowed attempts that triggered a retry, e.g. `['0A000']`. */
	retriedErrors?: string[];
}

// Re-declared to avoid emitting type as direct import from `tls` instead of `node:tls`
export interface TlsOptions extends tls.ConnectionOptions {}

/** The decode settings every entry takes, wire and stateless alike */
export interface DecodeConfig {
	/** Row-decode strategy for 'array'/'object' modes: 'jit' compiles a per-shape mapper with new Function
	 *  (fastest, needs eval — Node/Bun/Deno); 'interpreted' resolves per-column decoders and loops (no eval —
	 *  CSP / Cloudflare Workers); 'auto' (default) uses jit where eval is available, else interpreted. In a Bun
	 *  AOT executable (`bun build --compile --aot`) 'auto' is interpreted: code from new Function runs without a
	 *  JIT there, ~4x slower than the precompiled interpreted mappers. */
	decode?: 'auto' | 'jit' | 'interpreted';
	/** How date/timestamp/timestamptz columns decode by default: 'date' (default) = a JS Date (like
	 *  pg/postgres.js); 'string' = the exact PG text, lossless (keeps µs, BC eras, 5-digit years, and
	 *  infinity, none of which a JS Date can hold). Per-column `:string`/`:date`/`:ms` targets in a
	 *  shape/queryTyped always override this. Note: Date is millisecond-precision. */
	temporal?: 'date' | 'string';
	/** How int8 (bigint) columns and int8[] elements decode by default: 'bigint' (default) = a JS BigInt,
	 *  exact; 'string' = the exact digits, JSON-serialisable (what pg and postgres.js return); 'number' =
	 *  a JS number, lossy above 2^53. Per-column targets in a shape/queryTyped always override this. */
	int8?: 'bigint' | 'string' | 'number';
	/** Decode every column to the exact text Postgres sent (a string, or null for NULL): no number,
	 *  Date, JSON or array parsing, and on the wire entries no binary formats on prepared re-executions. For
	 *  layers that run their own decoding on server text, such as `@drizzle-team/postgres/compat-prisma8`. A
	 *  column with a target from a shape keeps it. */
	textValues?: boolean;
	/** Per-OID decoder overrides for the parsed ('array'/'object') modes. */
	types?: Record<number, Decoder>;
	/** How to decode integers inside ANY json/jsonb value that exceed 2^53 (which plain
	 *  JSON.parse silently truncates). 'number' (default) = plain JSON.parse; 'string' /
	 *  'bigint' = auto-preserve oversized integers as their exact string / BigInt, via the
	 *  native JSON source-text reviver. Order-independent (works for jsonb). For a known
	 *  shape, Json()/JsonArray() is faster — this is the zero-declaration safety net. */
	jsonBigints?: JsonBigints;
}

export interface ConnectConfig extends DecodeConfig {
	/** A `postgres://user:pass@host:port/db?sslmode=…` connection string. Its values are used as defaults;
	 *  any explicit field below overrides the matching part of the URL. Also accepted as `connect(url)` /
	 *  `createPool(url)`. Supports the `sslmode`/`application_name`/`connect_timeout`/`options`/`channel_binding`/
	 *  `pooler`/`pgbouncer`/`prepare` params, plus a unix-socket `?host=/path`. */
	url?: string;
	/** Alias for `url`. Setting both throws. */
	connectionString?: string;
	/** Default: `PGHOST`, else `'localhost'`. */
	host?: string;
	/** Default: `PGPORT`, else 5432. */
	port?: number;
	/** Default: `PGUSER`, else the OS user (`USER`/`USERNAME`/`LOGNAME`), else `'postgres'`. */
	user?: string;
	/** Default: `PGPASSWORD`, else none. */
	password?: string;
	/** Default: `PGDATABASE`, else the user name. */
	database?: string;
	/** TLS: `true`/`'require'` encrypt without verifying the server certificate; `'verify-ca'` verifies the chain but
	 *  not the host name; `'verify-full'` verifies both; an object goes to `tls.connect` (verifying by default);
	 *  `false`/`'disable'`/omitted connect in plaintext. The cf and deno entries can't skip verification: their
	 *  runtimes verify whenever TLS is on. */
	ssl?: boolean | 'require' | 'verify-ca' | 'verify-full' | 'disable' | TlsOptions;
	/** Reported as `application_name` (default `'drizzle-postgres'`). */
	applicationName?: string;
	/** Fail a connection attempt that hasn't finished startup and auth in this many ms (default 30000). */
	connectTimeout?: number;
	/** Command-line options sent IN THE STARTUP PACKET (e.g. '-c search_path=app -c lock_timeout=2s'),
	 *  like node-postgres' `options`. Server-applied at connection time, so `RESET ALL` RESTORES these
	 *  values instead of wiping them — the fail-safe property session-level set_config lacks. */
	options?: string;
	/** Per-session statement_timeout in ms, sent at startup (survives RESET ALL): as a startup parameter, or in
	 *  `options` through Neon's proxy. A pooler that refuses startup settings (Neon's `-pooler` endpoints refuse
	 *  them with 08P01) rejects the connection instead of dropping the timeout. */
	statementTimeout?: number;
	/** Per-session idle_in_transaction_session_timeout in ms, sent at startup like `statementTimeout`. */
	idleInTransactionSessionTimeout?: number;
	/** SCRAM channel-binding stance (URL `?channel_binding=`), libpq semantics. On the node TLS
	 *  transport Drizzle Postgres speaks SCRAM-SHA-256-PLUS with RFC 5929 tls-server-end-point — under
	 *  'prefer' (default) binding engages automatically whenever the server offers -PLUS over TLS,
	 *  and when it can't bind it sends the honest gs2 'y' flag (downgrade tripwire). 'require'
	 *  fails LOUDLY when binding can't happen: no TLS, a custom/cf socket (the server certificate
	 *  isn't reachable there), an unsupported cert signature algorithm, or a server without -PLUS.
	 *  Never silently unbound.
	 *
	 *  A custom `socket` CAN satisfy 'require' — it just has to expose the certificate; see `socket`.
	 *
	 *  Entries that own their TLS cannot reach the certificate, and split two ways on what to do with
	 *  'require':
	 *   - @drizzle-team/postgres/neon-ws and @drizzle-team/postgres/neon-http RELAX it to 'prefer'. They point at one provider whose URLs
	 *     always carry `?channel_binding=require`, and whose own drivers ignore it —
	 *     `@neondatabase/serverless` always picks plain SCRAM-SHA-256 with the gs2 header `n,,`. Refusing
	 *     would reject Neon's own default connection string; relaxed, Drizzle Postgres sends the identical bytes.
	 *   - @drizzle-team/postgres/cf and @drizzle-team/postgres/deno REFUSE it, naming the runtime limit (workerd's Socket and Deno's
	 *     TlsConn expose no certificate API). Those dial any Postgres, so a caller who asked for binding
	 *     is told it cannot happen instead of being quietly downgraded. */
	channelBinding?: 'disable' | 'prefer' | 'require';
	/** Connect via a unix-domain socket at this path (e.g. /tmp/.s.PGSQL.5432) instead of
	 *  host/port TCP — lower latency / higher throughput on the same machine; SSL is skipped. */
	path?: string;
	/** Param-encode strategy when a binary plan applies (declared `paramTypes` or prepared reuse): 'jit'
	 *  compiles a per-statement Bind+Execute+Sync encoder with new Function (fastest, needs eval); 'interpreted'
	 *  uses the generic write-through plan (no eval — CSP / Cloudflare Workers); 'auto' (default) uses jit where
	 *  eval is available (and not in a Bun AOT executable, which interprets code from new Function), else
	 *  interpreted. Byte-identical output either way; this only trades compile for speed. */
	encode?: 'auto' | 'jit' | 'interpreted';
	/** Use server-side NAMED prepared statements for `{ name }` queries and the reused-chunks builder.
	 *  Set `false` behind a transaction-mode pooler (PgBouncer/Supavisor) where a named statement prepared
	 *  on one backend may not exist on the next — every query then goes unnamed (Parse+Bind+Execute).
	 *  Default: auto — off when a pooler is detected (Neon `-pooler` host, port 6543 for Supabase Supavisor
	 *  in transaction mode, port 6432 for PgBouncer as PlanetScale Postgres, Azure and AlloyDB serve it,
	 *  Prisma Postgres' `pooled.db.prisma.io`, or the Vercel serverless runtime) or declared (`pooler`), on
	 *  otherwise. Neon's pooled endpoints and PlanetScale's port 6432 are the exception: their PgBouncer
	 *  keeps named statements across backends, so it stays on there. Cloudflare Hyperdrive and Neki keep
	 *  them too and need no detection: the defaults work through both. Explicit value always wins; a
	 *  connection string can carry it as `?prepare=false`. */
	prepare?: boolean;
	/** Declares whether the connection goes through a transaction-mode pooler, such as PgBouncer. It
	 *  replaces the detection from the host and port that `prepare` describes. Behind a pooler, `prepare`
	 *  and `pipeline` default to off, and a connection whose query was canceled is closed. A connection
	 *  string can carry it as `?pooler=true`, or as `?pgbouncer=true`, the flag Prisma and Supabase use. */
	pooler?: boolean;
	/** Encode params in BINARY wire format for the fast types (bool, int2/int4/int8, float8, timestamp/timestamptz,
	 *  json/jsonb, and arrays of bool, int2/int4/int8, float8, text/varchar, timestamp/timestamptz) once their
	 *  types are known: from the query's declared `paramTypes` (first execution too, named or not), or, on a named
	 *  statement's reuse, from the server's ParameterDescription. A value whose JS type/range doesn't match its
	 *  column falls back to text for that one value, so server semantics (including out-of-range errors) are
	 *  unchanged. Other params go out as text. Default: on. */
	binaryParams?: boolean;
	/** Pipeline independent queries on one connection: keep several in flight instead of waiting a round
	 *  trip between each (N concurrently issued queries, e.g. `Promise.all`, take ~1 round trip). Results
	 *  return in request order; the server runs them one at a time (pipelining hides network latency, not
	 *  server CPU).
	 *  - omitted / `true`: on with `depth: 'auto'`; omitted is off behind a transaction pooler (`pooler`),
	 *    except PlanetScale Postgres' PgBouncer (port 6432), which takes pipelined queries.
	 *  - `false`: one query at a time (depth 1). Explicit pipelines still pipeline: `pool.batch()` always,
	 *    `pool.pipeline()` unless behind a transaction pooler.
	 *  - `{ depth: 'auto' }`: the in-flight limit follows the connection's lowest measured round trip,
	 *    100 per ms, between 100 and 4096 (about 100 on a local network, 1000 at 10 ms).
	 *    `stats.pipelineDepth` shows the value in effect, `rtt.min` the round trip.
	 *  - `{ depth: n }`: a fixed limit of n.
	 *  - `flush`: `'microtask'` (default) sends queries issued in the same tick in one socket write;
	 *    `'sync'` writes each query at once.
	 *  An explicit value wins over pooler detection. In a pool, pipelining also lets standalone queries
	 *  (`pool.query`, `pool.execute`) share connections instead of checking one out each; `false` turns
	 *  that off too. */
	pipeline?: boolean | { depth?: number | 'auto'; flush?: 'sync' | 'microtask' };
	/** Auto-reconnect this connection after an unexpected drop (default off). The query in flight rejects (it is
	 *  never replayed). The object tunes the backoff (`baseMs` 100, `maxMs` 5000 by default) and `maxRetries`
	 *  (null/omitted = retry forever). A pool has its own `reconnect` (see PoolConfig). */
	reconnect?: boolean | { baseMs?: number; maxMs?: number; maxRetries?: number };
	/** Custom transport: return an already-connected duplex stream (bypasses net.connect
	 *  and SSL). Enables unix sockets, alternative runtimes, and in-process testing.
	 *  Structurally typed (see PostgresSocket) — node's Duplex satisfies it, and non-node
	 *  runtimes implement the small surface directly instead of casting.
	 *
	 *  SCRAM channel binding: a transport that terminates its own TLS can support
	 *  `channelBinding: 'require'` by resolving to a stream that also carries
	 *  `getPeerX509Certificate()` or `getPeerCertificate(true)` returning a `raw` DER —
	 *  node's own TLSSocket already does, so `tls.connect({ socket })` works as-is.
	 *  Without one of those, binding is impossible and `'require'` is refused at auth. */
	socket?: () => PostgresSocket | Promise<PostgresSocket>;
	/** Dials and cancels with this transport instead of the one that the Node entry registers for the
	 *  whole process. A `socket` still takes precedence for dialing. */
	transport?: Transport;
	/** Telemetry/observability plugins (e.g. otel()/sentry() from '@drizzle-team/postgres/telemetry'). They subscribe
	 *  to query + connection lifecycle hooks; enabling any plugin turns on per-query timing capture. */
	plugins?: Plugin[];
}

/** Options for begin()/transaction(). A raw string is appended to `BEGIN` as-is (sanitized to letters/
 *  spaces, postgres.js-style); the object form builds the ISOLATION LEVEL / READ ONLY·WRITE / DEFERRABLE
 *  clauses for you. Applies only to the top-level BEGIN — a nested begin becomes a SAVEPOINT and ignores it. */
export type TxOptions =
	| string
	| BatchOptions;

/** Transaction settings for `pool.batch(queries, options)` — the object form of `TxOptions`. */
export type BatchOptions =
	| {
		/** `snapshot` cannot be used with `isolation: 'read uncommitted' | 'read committed'` */
		isolation?: 'serializable' | 'repeatable read' | 'read committed' | 'read uncommitted';
		readOnly?: boolean;
		deferrable?: boolean;
		snapshot?: undefined;
	}
	| {
		/** `snapshot` needs `isolation: 'repeatable read' | 'serializable'` */
		isolation: 'serializable' | 'repeatable read';
		readOnly?: boolean;
		deferrable?: boolean;
		/** Run the transaction on an exported snapshot (`pg_export_snapshot()`, replication `createSlot`):
		 *  sends `set transaction snapshot …` before anything else. The exporting transaction must still be open. */
		snapshot: string;
	};

/** Options for `pool.batch(queries, options)`: the transaction settings plus `metrics`. */
export type BatchRunOptions = BatchOptions & {
	/** Return telemetry for the batch as `results.metrics` (see BatchMetrics), and each query's own metrics
	 *  as its result's `metrics`. Units as for a query's `metrics`: `true` is milliseconds as floats, `'ms'`
	 *  whole milliseconds, `'us'` whole microseconds. A query that set its own unit keeps it. A batch that
	 *  rejects has no results, so it reports no telemetry. Off by default, because collecting it allocates. */
	metrics?: boolean | 'ms' | 'us';
};

/** The results of `pool.batch`, in input order. With `metrics` on, `metrics` holds the batch's telemetry. */
export type BatchResult = QueryResult<unknown>[] & { metrics?: BatchMetrics };

/** Telemetry of one `pool.batch` call. It covers that call alone: the batch holds its connection the
 *  whole time, so nothing else's traffic is counted. */
export interface BatchMetrics {
	/** The unit of every duration below. */
	unit: 'ms' | 'us';
	/** Waiting for a pool connection. */
	acquire: number;
	/** From the call until the batch settled, `acquire` included. */
	total: number;
	/** Statements sent: the queries plus BEGIN, COMMIT and a snapshot import when there is one. */
	statements: number;
	/** Socket writes. Statements issued together share one. */
	writes: number;
	/** Network round trips: writes sent while nothing earlier was still waiting for its response. */
	roundTrips: number;
	/** Queries with a statement name that the server parsed in this batch. */
	parsed: number;
	/** Queries with a statement name that ran without a Parse, because the connection already held the
	 *  statement or the same Parse was already queued ahead of it. */
	reused: number;
	/** Queries without a statement name, which the server parses on every run. */
	unnamed: number;
	/** The server process that ran the batch. */
	backendPid: number | undefined;
	/** Each query's own metrics, in input order: the same objects as each result's `metrics`. */
	queries: QueryMetrics[];
}

/** What kind of connection a `Connection` is. `pooled: true` comes from a pool and can cancel its
 *  queries; `pooled: false` comes from `connect()` and cannot. A field added later must be optional,
 *  and the code that reads it must apply a default. */
export interface ConnectionTypeConfig {
	pooled: boolean;
}

/** `timeout` and `signal` as a connection of this kind accepts them. */
export type CancelOptions<Config extends ConnectionTypeConfig = ConnectionTypeConfig> = Config['pooled'] extends false
	? {
		/** Canceling a query needs a pooled connection. Create the connection with `createPool`. */
		timeout?: never;
		/** Canceling a query needs a pooled connection. Create the connection with `createPool`. */
		signal?: never;
	}
	: Pick<QueryOptions, 'timeout' | 'signal'>;

export interface QueryOptions {
	/** Reuse a server-side prepared statement under this name (parse once, bind many). */
	name?: string;
	/** Run this ONE query pinned to an exported snapshot (from replication createSlot or
	 *  pg_export_snapshot()): wraps it in `begin repeatable read read only; set transaction
	 *  snapshot …; <query>; commit` — all pipelined into a single round trip. Rejects if the
	 *  connection is already inside a transaction. The exporting transaction must still be open. */
	snapshot?: string;
	/** Row form: 'array' (default without a shape), 'object' (default with one), 'buffer' (raw cells), 'raw' (DataRow
	 *  bodies) or 'wire' (the backend messages as bytes). */
	mode?: ResultMode;
	/** Declare the param types upfront — the input-side mirror of `shape`. Aliases ('int8',
	 *  'timestamptz'), array forms ('int8[]', 'text[]'), or raw OIDs. Sent in Parse — pinning the
	 *  types server-side instead of inference — and fast types (plus whole ARRAYS of them, the
	 *  unnest batch path) encode BINARY from the FIRST execution, no ParameterDescription round
	 *  trip needed. Works for unnamed statements too (transaction-pooler safe). Pass a stable
	 *  array (module-scope constant) — resolution + plans are cached by array identity. */
	paramTypes?: readonly ParamType[];
	/** Decode this query's result with a declared column shape (a `ShapeSpec` object, or a `Shape()` mapper —
	 *  its `$cols` are reused). Positional: entry i describes result column i, and its key names the row's field;
	 *  `'unknown'` takes a column's type from the result. A declared type that differs from the column's converts
	 *  where the value fits and throws where it doesn't. Implies `mode: 'object'` unless `mode` says otherwise.
	 *  Types the driver reads faster in binary request the binary wire format. */
	shape?: ShapeSpec | ShapeMapper;
	/** Force the BINARY result wire format for EVERY column (manual/testing lever — the shape path picks
	 *  binary per-column automatically). Decodes via each column's binary decoder from the RowDescription
	 *  OIDs. Columns whose type has no binary decoder (numeric, money, json, jsonb, …) will error — select
	 *  only binary-supported types. Ignored when `shape` is given (the shape controls per-column formats). */
	binary?: boolean;
	/** Attach per-query timings/sizes to the result as `.metrics` (works with or without plugins). `true`
	 *  reports durations as sub-ms floating-point milliseconds; `'ms'` rounds to whole-integer milliseconds;
	 *  `'us'` reports integer microseconds (best for sub-ms queries). The unit is echoed in `metrics.unit`. */
	metrics?: boolean | 'ms' | 'us';
	/** Attach the resolved decode plan to the result as `.debug` — statement name, jit/interpreted, the
	 *  generated JIT mapper source, and the per-column text/binary format we picked. For inspection/tuning. */
	debug?: boolean;
	/** Cancel the query (out-of-band CancelRequest) after this many milliseconds. Needs a pooled
	 *  connection: one from `connect()` rejects it with code `CANCEL_NEEDS_POOL`. If the query ends
	 *  before the request arrives, the request can stop the next pipelined query. That query fails with
	 *  57014 and `isLateCancel: true`. */
	timeout?: number;
	/** Cancel the query when this AbortSignal fires. Needs a pooled connection, and a late cancel can
	 *  stop the next pipelined query, as described for `timeout`. */
	signal?: AbortSignal;
	/** `false`: when `signal` or `timeout` fires, don't send a CancelRequest. A query not yet sent is removed and
	 *  never runs; one already sent runs to the end on the server, and its result is dropped. The query then
	 *  rejects with the abort reason at once. A CancelRequest stops whatever its backend runs, so `pool.query`
	 *  gives a query that may send one a connection to itself; with `false` it can share a connection with other
	 *  queries. Where the pool doesn't share connections, the query gets one to itself anyway, and is then
	 *  canceled on the server as without this option. */
	cancel?: boolean;
	/** Repropagate error to preserve link to original call stack */
	trace?: boolean;
}

/** Options for `stream()`: the query options that apply to rows as they arrive. `metrics` and `debug` ride on a
 *  query's result, which a stream doesn't have, and 'wire' mode returns frames, not rows: a stream takes none of them. */
export interface StreamOptions extends Omit<QueryOptions, 'metrics' | 'debug' | 'mode'> {
	/** Row form: 'array' (default without a shape), 'object' (default with one), 'buffer' (each cell's raw bytes) or
	 *  'raw' (each row as a DataRow body). */
	mode?: Exclude<ResultMode, 'wire'>;
	/** Rows buffered before the socket is paused for backpressure (default 200). */
	highWaterMark?: number;
}

export interface PoolConfig extends ConnectConfig {
	/** The most connections the pool opens (default 10). */
	max?: number;
	/** Close a connection that has sat idle in the pool for this many ms (0/omitted = never evict).
	 *  Also surfaced as `pool.options.idleTimeoutMillis` + a `'release'` event so Vercel's
	 *  attachDatabasePool() can keep the function instance alive long enough to drain idle connections. */
	idleTimeoutMillis?: number;
	/** Single-flight reconnect on connection failure (default on). `false` disables it (fail fast).
	 *  The object tunes the backoff (`baseMs` 50, `maxMs` 2000 by default) and how long an acquire waits for
	 *  recovery (`acquireTimeoutMs`, default 30000).
	 *  `probeConnectTimeoutMs` bounds ONE probe attempt (default min(5s, acquireTimeoutMs/2), capped
	 *  by connectTimeout): it must stay well under `acquireTimeoutMs`, or a single stalled attempt
	 *  outlives every waiter and the breaker never re-evaluates. */
	reconnect?: boolean | { baseMs?: number; maxMs?: number; acquireTimeoutMs?: number; probeConnectTimeoutMs?: number };
	/** Reject an acquire that has waited this long for a free connection (default 30000; 0 = wait forever).
	 *  Without it an exhausted pool hangs with no diagnostic — the failure mode every pool has shipped at
	 *  some point (pg's connectionTimeoutMillis defaults to off; knex's defaults to 60s). */
	acquireTimeoutMillis?: number;
	/** Throw when this pool is used INSIDE its own transaction() callback (default true). Such a query
	 *  checks out a SECOND connection, so it silently runs OUTSIDE the tx — blind to its uncommitted rows,
	 *  and unaffected by its rollback — and deadlocks outright once the pool is saturated. Requires
	 *  AsyncLocalStorage; where that is absent the guard is skipped and acquireTimeoutMillis is the
	 *  backstop. Purely additive: it only ever rejects a call that was already a bug. */
	txGuard?: boolean;
}
