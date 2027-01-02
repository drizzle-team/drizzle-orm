// A single PostgreSQL connection: transport (the entry's, or a custom socket), auth, and the extended
// query protocol. Queries pipeline up to the connection's depth (see `pipeline`); the rest queue. No LISTEN/NOTIFY.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Duplex } from 'node:stream';
import { md5Password, peerCertDer, type Scram, scramForChannel } from './auth.ts';
import { addBrand } from './brand.ts';
import { buildDecoders, decodeRow } from './decode.ts';
import { BINARY_FAST, type CodegenCol, withDecodeDefaults } from './decode.ts';
import {
	type BindEncoder,
	compileBindEncoder,
	compileParamPlan,
	copyBinarySupported,
	copyRowsBinary,
	copyRowsText,
	encodeValueInto,
	isRawParams,
	quoteIdent,
	quoteTable,
	type RawParams,
	setTransactionSnapshotSql,
} from './encode.ts';
import {
	ConnectTimeoutError,
	isConnectionLost,
	markConnectFailed,
	markConnectionLost,
	markRollbackFailed,
	parseErrorFields,
	PgError,
} from './errors.ts';
import { isEvalAvailable, jitByDefault, type RowMapper, RowMappers, type ShapePlan } from './mapper.ts';
import {
	type ParamsEncoder,
	parseCommandComplete,
	parseParameterDescription,
	Parser,
	W,
	writeBindRaw,
	writeBindWith,
	writeClose,
	writeDescribe,
	writeExecute,
	writeParse,
	writeQuery,
	Writer,
	writeSync,
} from './protocol.ts';
import { paramTypeOid, type PgType, shapeCols } from './spec.ts';
import type {
	AnyQueryOptions,
	AnyQueryResult,
	ArrayQueryOptions,
	BatchMetrics,
	BatchOptions,
	BatchQuery,
	BatchResult,
	BatchResults,
	BatchRunOptions,
	BatchSettings,
	BufferQueryOptions,
	CallCancel,
	CallCancelOptions,
	CancelOptions,
	ConnectConfig,
	ConnectionStreamOptions,
	ConnectionTypeConfig,
	DecodedQueryOptions,
	Decoder,
	Field,
	ObjectQueryOptions,
	OnServer,
	OutsideTransaction,
	PostgresSocket,
	QueryArgs,
	QueryArgsWith,
	QueryCancelOptions,
	QueryDebug,
	QueryOptions,
	QueryParams,
	QueryResult,
	RawQueryOptions,
	ResultMode,
	SettledResults,
	ShapeQueryOptions,
	SnapshotOption,
	StreamOptions,
	Transport,
	TxOptions,
	TxSettings,
	WireQueryOptions,
} from './types.ts';
import { envVar, hostPortOf, requireTlsForBinding, resolveUrl, targetOf } from './url.ts';

import { Cursor, type CursorOptions } from './cursor.ts';
import { LazyQuery, runElement, runIndexed } from './lazy-query.ts';
import type { Plugin, QueryInfo, QueryMetrics } from './plugin.ts';
import {
	abortReason,
	cancelTimeoutOf,
	declaredParamOids,
	hasSettings,
	paramsNotArrayError,
	resultMode,
	splitArgs,
	transactionModes,
	withTimeout,
} from './query-args.ts';
import { checkShapeWidth, ShapeWidthError } from './shape-compat.ts';

type ConnState = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'closed';

// The connection dials through config.socket or config.transport. The runtime entries (@drizzle-team/postgres, /node,
// /cf, /deno) put their own transport in the config of what they create, so the core never imports node:net/tls (which
// don't exist on workerd), and no entry's transport reaches what another entry, or the core, creates.
export interface NormalizedConfig {
	host: string;
	port: number;
	user: string;
	password: string;
	database: string;
	ssl: Exclude<NonNullable<ConnectConfig['ssl']>, 'disable'>; // 'disable' normalized to false
	applicationName: string;
	connectTimeout: number;
	cancelTimeout: number;
	decoders: Map<number, Decoder>;
	options?: string; // startup-packet command-line options ('-c key=val …'); RESET ALL restores these
	statementTimeout?: number;
	idleInTransactionSessionTimeout?: number; // ms, sent as startup parameters
	channelBinding?: 'disable' | 'prefer' | 'require'; // SCRAM channel-binding stance ('prefer' default)
	prepare: boolean; // false -> never use server-side named prepared statements (transaction-pooler safe)
	binaryParams: boolean; // upgrade fast-type params to binary on prepared reuse (OIDs from ParameterDescription)
	pipelineDepth: number; // max queries in flight on one connection at once (1 = gated / no pipelining)
	pipelineAuto: boolean; // depth follows the lowest measured round trip (see autoDepth)
	pipelineFlush: 'sync' | 'microtask'; // batch same-tick writes into one socket write ('microtask') or write per dispatch ('sync')
	temporal: 'date' | 'string'; // default decode for date/timestamp(tz) columns without an explicit target
	int8: 'bigint' | 'string' | 'number'; // default decode for int8 columns without an explicit target
	textValues: boolean; // every column without an explicit target decodes to its server text
	resultFields: boolean; // results carry the column descriptions under RESULT_FIELDS (compat-prisma7)
	reuseBinaryOids: Set<number>; // BINARY_FAST minus config.types overrides: cols to upgrade to binary on prepared-statement reuse
	reconnect: { enabled: boolean; base: number; max: number; maxRetries: number | null };
	transport?: Transport;
	socket?: () => PostgresSocket | Promise<PostgresSocket>; // structural (node Duplex satisfies it); internals treat it as Duplex, guarding optional methods
	path?: string;
	plugins: Plugin[];
	isBehindPooler?: boolean;
	viaNeonProxy?: boolean; // Neon's proxy drops startup parameters but forwards `options` (styleStartupParams)
}

const fieldName = (f: Field): string => f.name;

const RTT_WINDOW = 5; // keep this many most-recent round-trip samples (ms) for connection.rtt
const DEFAULT_PIPELINE_DEPTH = 100; // the 'auto' floor, and the depth before the first round-trip sample
// 'auto' depth: in flight = rate x round trip (Little's law). One connection peaks at about 70k cheap
// queries/s (client-bound), so ~100 per ms of round trip keeps it busy; bounded to [100, 4096].
const AUTO_DEPTH_PER_MS = 100;
const MAX_AUTO_DEPTH = 4096;
const autoDepth = (rttMs: number): number =>
	Math.min(MAX_AUTO_DEPTH, Math.max(DEFAULT_PIPELINE_DEPTH, Math.ceil(AUTO_DEPTH_PER_MS * rttMs)));
const FLUSH_THRESHOLD = 64 * 1024; // flush the batch immediately once it reaches this many bytes, even in microtask mode (bounds memory, starts the transfer)

// Per-name statement cache. paramOids come from ParameterDescription; the binary param plan is
// compiled from them LAZILY on first reuse (null = compiled, nothing binary-able -> plain text path).
/** A `bulkInsert({ defaults: true })` statement that has a server-side name */
interface ValuesStatement {
	name: string;
	cost: number; // estimated server memory, bytes
	uses: number; // executions queued or in flight: not evicted while above zero
}

// What the server-side statements of one connection named for `bulkInsert({ defaults: true })` may take in
// total, as estimated by valuesStatementCost
const VALUES_NAMES_BUDGET = 16 * 1024 * 1024;
// A prepared VALUES statement measured about 12 KB of backend memory at 8 rows (230 characters of SQL) and about
// 100 KB at 64 rows (1,900 characters), on PostgreSQL 17 after it had been executed a few times
const valuesStatementCost = (sql: string): number => 4096 + 50 * sql.length;
const VALUES_SEEN_CHARS = 1024 * 1024;

interface PreparedEntry {
	sql: string;
	fields: Field[];
	paramOids?: number[];
	plan?: ParamsEncoder | null;
	// Row mappers for re-executions, filled on first reuse (fixed slots, no key). The entry is replaced
	// whenever the statement is re-described, so these can never outlive its columns.
	reuse?: StatementMappers; // plain query: per-column binary upgrade (reuseBinaryOids)
	binary?: StatementMappers; // { binary: true }: every column binary
}

interface StatementMappers {
	cols: CodegenCol[]; // resolved
	resultFormat: number[];
	object?: RowMapper;
	array?: RowMapper;
}

// Identity of a Parse on the wire: same name may NOT be reused for different sql OR different declared
// param types (the parseInflight burst-dedup compares this key).
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Whether two result-format specs (one code for every column, or one per column) ask for the same formats
const sameFormats = (a: number | readonly number[], b: number | readonly number[]): boolean => {
	if (typeof a === 'number' || typeof b === 'number') return a === b;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};

const parseKey = (
	t: Task,
): string => (t.paramTypes && t.paramTypes.length ? t.sql + '\u0000' + t.paramTypes.join(',') : t.sql);

/** Per-chunk progress for bulkInsert/bulkUpdate/copyMany. Fired as each chunk is CONFIRMED
 *  by the server (FIFO, so cumulative fields are monotone). */
export interface BulkProgress {
	rows: number; // input rows whose chunks have been confirmed so far (cumulative)
	totalRows: number;
	affected: number; // cumulative server rowCount (== rows for inserts; matched rows for updates)
	bytes: number; // wire bytes written so far (exact, from per-query metrics)
	elapsedMs: number; // since the bulk call started
	chunk: number; // 1-based index of the chunk that just completed
	chunks: number;
}

/** A COPY FROM STDIN payload source: any (async) iterable of raw COPY-format bytes/strings —
 *  arrays of chunks, generators, Node Readable streams. Chunks need not align with row boundaries. */
export type CopySource = Iterable<string | Uint8Array> | AsyncIterable<string | Uint8Array>;

// Default bulkInsert chunk: 64 rows, pulled DOWN for FAT rows (bytes guard) so ONE unnest statement's array
// materialization stays ~<=32KB server-side. Re-derived on a REALISTIC WAL-on server across shapes
// (playground/inserts/shape-sweep.bench.ts): 64 is at/above the best chunk for EVERY shape — narrow/standard/
// wide are ~flat and fat-text peaks small (64 beats a larger default by +16% by clearing the 128-256 dip).
// The old 1024-cells cap + multi-row sampling earned nothing on a realistic server (wide was flat, large
// chunks never won) and were dropped; the earlier +32%/+115% were fsync-off/UNLOGGED artifacts. The bytes
// guard now only bites for >512B/row (safety against giant statements). Explicit opts.chunk still wins.
function defaultChunk(
	names: readonly string[],
	rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
): number {
	if (rows.length === 0) return 64;
	const row = rows[0]!; // one sampled row is enough for a size cap; typical batches are size-uniform
	let b = 24; // per-row byte estimate (tuple + element headers)
	for (let c = 0; c < names.length; c++) {
		const v = Array.isArray(row) ? row[c] : (row as Record<string, unknown>)[names[c]!];
		b += typeof v === 'string' ? v.length + 4 : v instanceof Uint8Array ? v.byteLength + 4 : 12;
	}
	return Math.max(16, Math.min(64, Math.floor(32768 / b)));
}

/** @internal Whether bulkInsert/bulkUpdate (`chunk` defaults to the adaptive size) or copyMany (`chunk` defaults to
 *  one COPY) sends the rows as more than one statement. Only then does `atomic` need a transaction. */
export function bulkIsChunked(
	operation: 'bulkInsert' | 'bulkUpdate' | 'copyMany',
	names: readonly string[],
	rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
	chunk: number | undefined,
): boolean {
	if (operation === 'copyMany') return chunk !== undefined && chunk > 0 && rows.length > chunk;
	return rows.length > Math.max(1, chunk ?? defaultChunk(names, rows));
}

// build the $n::type[] cast list + array OIDs for a bulk statement (aliases are validated by
// paramTypeOid, so splicing them into SQL is safe)
function bulkCasts(
	names: readonly string[],
	columns: Readonly<Record<string, string>>,
	offset = 0, // params in front of the arrays (an on conflict clause's): the arrays are numbered after them
): { casts: string[]; oids: number[] } {
	const casts: string[] = new Array(names.length);
	const oids: number[] = new Array(names.length);
	for (let i = 0; i < names.length; i++) {
		const alias = columns[names[i]!]!;
		oids[i] = paramTypeOid(alias + '[]');
		casts[i] = `$${offset + i + 1}::${alias.toLowerCase()}[]`;
	}
	return { casts, oids };
}

/** The `on conflict` of a bulkInsert: the text after `on conflict`, the params it refers to as `$1`…, and the
 *  conflict target's columns, which `do update` needs unique within a statement */
export interface BulkOnConflict {
	sql: string;
	params?: readonly unknown[];
	key?: readonly string[];
}

// one key cell as text: equal values give equal text
const keyPart = (v: unknown): string => {
	if (v instanceof Uint8Array) {
		let h = 'b';
		for (const b of v) h += (b < 16 ? '0' : '') + b.toString(16);
		return h;
	}
	if (typeof v === 'object') {
		try {
			return 'o' + JSON.stringify(v);
		} catch {
			return 'o' + String(v);
		}
	}
	return 'v' + String(v);
};

/** The rows without the earlier ones of a repeated key: of the rows that share a key (none of its cells null or
 *  undefined, which never conflict), the last, where it stood. `do update` can't change one row twice in a
 *  statement, and upserting the rows one by one leaves the last one's values. */
function lastPerKey(
	rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
	names: readonly string[],
	at: readonly number[],
): readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[] {
	const keys: (string | undefined)[] = new Array(rows.length);
	const last = new Map<string, number>();
	let keyed = 0;
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r]!;
		const isArr = Array.isArray(row);
		let k = '';
		let whole = true;
		for (const c of at) {
			const v = isArr ? (row as readonly unknown[])[c] : (row as Record<string, unknown>)[names[c]!];
			if (v === null || v === undefined) {
				whole = false;
				break;
			}
			k += keyPart(v) + '\u0000';
		}
		if (!whole) continue;
		keys[r] = k;
		last.set(k, r);
		keyed++;
	}
	if (last.size === keyed) return rows; // no key repeats
	return rows.filter((_, r) => keys[r] === undefined || last.get(keys[r]!) === r);
}

// pivot a [start,end) row range -> one array per column (unnest is column-major). Shared by the
// bulkInsert/bulkUpdate unnest paths.
function pivotRows(
	names: readonly string[],
	rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
	start: number,
	end: number,
): unknown[][] {
	const cols: unknown[][] = new Array(names.length);
	for (let c = 0; c < names.length; c++) cols[c] = new Array(end - start);
	for (let r = start; r < end; r++) {
		const row = rows[r]!;
		if (Array.isArray(row)) { for (let c = 0; c < names.length; c++) cols[c]![r - start] = row[c]; }
		else for (let c = 0; c < names.length; c++) cols[c]![r - start] = (row as Record<string, unknown>)[names[c]!];
	}
	return cols;
}

// merge per-chunk QueryResults (bulkInsert/copyMany chunked modes): rows concat in input order
function mergeResults<Row>(rs: QueryResult<Row>[]): QueryResult<Row> {
	return {
		rows: ([] as Row[]).concat(...rs.map((r) => r.rows)),
		columns: rs[0]?.columns ?? [],
		rowCount: rs.reduce((s, r) => s + (r.rowCount ?? 0), 0),
		command: rs[0]?.command ?? null,
	};
}

/** One open transaction or savepoint. Postgres nests savepoints in the order they are created, and releasing or
 *  rolling back to one also ends every savepoint made after it. So the nested transactions that are opened
 *  directly in one level run one at a time, in call order: each waits on `tail` for the one before it. A nested
 *  transaction opened inside another one's callback belongs to that one's level and doesn't wait for it. */
interface TransactionLevel {
	readonly conn: object;
	open: boolean;
	tail: Promise<unknown> | undefined;
}

// The level whose callback the running code is in: begin() reads it to tell a nested transaction's own nested
// transaction from its sibling, as both call begin() on the same connection. Created with the first transaction.
let transactionLevels: AsyncLocalStorage<TransactionLevel> | undefined;

const ignore = () => {};

/** The connection a `transaction()` / `begin()` callback is given: a `Connection` whose types leave out what needs a
 *  transaction of its own - `pipeline()`, transaction settings and batch options (a nested transaction or batch runs in
 *  a savepoint), `snapshot` and `atomic: false`. It runs on the same connection, and takes the place of a `Connection`;
 *  a connection outside a transaction doesn't take the place of a `TransactionConnection`. Once the callback has
 *  settled, its calls reject: a statement can't run after the transaction or savepoint has ended. */
export type TransactionConnection<Config extends ConnectionTypeConfig = ConnectionTypeConfig> = Connection<
	Config & { transaction: true }
>;

/** The callback run inside begin()/transaction(), given the transaction's connection. */
export type TxFn<T, Config extends ConnectionTypeConfig = ConnectionTypeConfig> = (
	tx: TransactionConnection<Config>,
) => T | Promise<T>;

// The `BEGIN …` statement for `o`
function beginClause(o: TxOptions | undefined): string {
	const modes = o == null ? '' : transactionModes(o, '@drizzle/postgres');
	return modes ? 'begin ' + modes : 'begin';
}

// Detect a transaction-mode pooler, which gives a client connection a backend per transaction (ADR 0019). It
// DEFAULTS `pipeline` (and the pool's sharing) off, and `prepare` too unless the pooler keeps named statements;
// explicit config wins.
function transactionPoolerDetected(host: string, port: number): boolean {
	if (host.includes('-pooler.')) return true; // Neon PgBouncer pooled endpoint
	// Supabase Supavisor in transaction mode. Its session mode, port 5432 on the same pooler host, keeps one
	// backend per client connection, so it is not a transaction pooler.
	if (port === 6543) return true;
	// PgBouncer's own default port. PlanetScale Postgres, Azure Flexible Server and AlloyDB serve their pooled
	// endpoint on it, on the same host as the direct one.
	if (port === 6432) return true;
	if (/^pooled\.db\.prisma\.io$/i.test(host)) return true; // Prisma Postgres: PgBouncer in transaction mode
	if (envVar('VERCEL') || envVar('VERCEL_ENV')) return true; // Vercel serverless: connections are ~always pooled
	return false;
}

// Neon's pooled endpoints (Neon, and Vercel Postgres, which runs on Neon) run PgBouncer with prepared-statement
// tracking (max_prepared_statements): a named statement keeps working whichever backend a transaction lands on,
// so `prepare` stays on there. Checked against a live -pooler endpoint (test/integration/neon-pooler.test.ts).
// PlanetScale Postgres' PgBouncer (port 6432) does the same: checked live, with five clients each moved over
// four or five backends and their named statements still working.
// Any other pooler may not track them, so named statements stay off behind it.
const keepsNamedStatements = (host: string, port: number): boolean =>
	(host.includes('-pooler.') && /\.(?:neon\.tech|vercel-storage\.com)$/i.test(host))
	|| planetscalePgBouncer(host, port);

const planetscalePgBouncer = (host: string, port: number): boolean => port === 6432 && /\.pg\.psdb\.cloud$/i.test(host);

// A transaction pooler that takes pipelined queries: `pipeline` (and the pool's sharing) stays on behind it.
// PlanetScale's PgBouncer ran 100 queries in flight on one connection, named and unnamed, in about 60 ms,
// against about 2.8 s one at a time.
const poolerPipelines = planetscalePgBouncer;

// The server's column descriptions (type OIDs, …) of a socket result, for compat layers whose callers need the
// types (compat-prisma7 reports column types). Only a connection whose config carries `[RESULT_FIELDS]: true`
// attaches them, under this symbol; every other result is exactly { rows, columns, rowCount, command }.
export const RESULT_FIELDS = Symbol.for('drizzle-postgres.resultFields');
/** The server's column descriptions of a socket query result, or undefined for results from other entries. */
export const resultFields = (result: object): Field[] | undefined =>
	(result as { [RESULT_FIELDS]?: Field[] })[RESULT_FIELDS];

// Neon's proxy (Neon, and Vercel Postgres, which runs on Neon) forwards `options` and application_name to
// Postgres but drops other startup parameters, DateStyle among them. neon-ws marks its socket factory,
// so a Neon connection is recognised whatever the host is called.
export const NEON_PROXY = Symbol.for('drizzle-postgres.neonProxy');
export function viaNeonProxy(host: string, socket: unknown): boolean {
	return /\.neon\.tech$|\.vercel-storage\.com$/i.test(host)
		|| !!(socket as { [NEON_PROXY]?: boolean } | undefined)?.[NEON_PROXY];
}

// Output styles the text decoders depend on, sent with every startup (connect, reconnect, replication).
// A startup value outranks ALTER DATABASE / ALTER ROLE ... SET, and RESET returns to it. DateStyle decides
// how date/timestamp(tz) print, and any style but ISO is unparseable (src/temporal.ts). IntervalStyle only
// changes interval strings, so it stays off behind a transaction pooler: PgBouncer before 1.20 rejects a
// startup parameter it doesn't track, and it has always tracked DateStyle. Through Neon's proxy, which drops
// both, they go into `options` as -c settings, also on Neon's pooled endpoints, where PgBouncer applies them
// (checked against a live -pooler endpoint). A style the caller sets in `options` is theirs. `settings` (the
// session timeouts) go the same way: startup parameters of their own, or -c settings through Neon's proxy.
export function styleStartupParams(
	options: string | undefined,
	behindPooler: boolean,
	neonProxy: boolean,
	settings: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
	const date = !options || !/datestyle/i.test(options);
	const interval = (neonProxy || !behindPooler) && (!options || !/intervalstyle/i.test(options));
	if (!neonProxy) {
		return {
			options,
			DateStyle: date ? 'ISO' : undefined,
			IntervalStyle: interval ? 'postgres' : undefined,
			...settings,
		};
	}
	const set = [
		options,
		date && '-c DateStyle=ISO',
		interval && '-c IntervalStyle=postgres',
		...Object.entries(settings).map(([k, v]) => v !== undefined && `-c ${k}=${v}`),
	].filter(Boolean);
	return { options: set.length ? set.join(' ') : undefined };
}
// Errors that won't fix themselves on retry (bad auth/config) — stop reconnecting.
function isFatalAuth(err: unknown): boolean {
	const code = (err as { code?: string } | null)?.code;
	if (code === '28P01' || code === '28000' || code === '3D000') return true;
	return !!(err as { fatal?: boolean } | null)?.fatal || isUntrustedCertificate(err);
}

// Node and Bun codes for a certificate that only a config or certificate change can fix. An expired
// or not-yet-valid certificate is left out, because a renewal or a clock fix clears it without a
// client change.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'CERT_UNTRUSTED',
	'CERT_REVOKED',
	'ERR_TLS_CERT_ALTNAME_INVALID',
]);
/** Whether TLS verification rejected the server certificate for a reason that a retry cannot fix. */
export function isUntrustedCertificate(err: unknown): boolean {
	const e = err as { code?: string; name?: string; message?: string } | null;
	if (e?.code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(e.code)) return true;
	// Deno reports rustls errors by message only, for example "invalid peer certificate: UnknownIssuer".
	const message = e?.message ?? '';
	return e?.name === 'InvalidData' && message.includes('invalid peer certificate')
		&& !/Expired|NotValidYet/.test(message);
}

// The starting depth, and whether it follows the round trip. An explicit value beats pooler detection.
const resolvePipeline = (p: ConnectConfig['pipeline'], offByPooler: boolean): { depth: number; auto: boolean } =>
	p === false || (p == null && offByPooler)
		? { depth: 1, auto: false }
		: typeof p === 'object' && typeof p.depth === 'number'
		? { depth: Math.max(1, p.depth), auto: false }
		: { depth: DEFAULT_PIPELINE_DEPTH, auto: true }; // omitted, true, {}, or { depth: 'auto' }

/** The starting pipeline depth of a connection built from `config` (1 = no pipelining). Resolves the
 *  host and port the way the Connection constructor does, so pooler detection matches. */
export function pipelineDepthOf(config: ConnectConfig): number {
	return resolvePipeline(config.pipeline, pipelineOffByPooler(config)).depth;
}

/** Whether the pooler in front of a config's connections turns the `pipeline` default off: any transaction
 *  pooler but one known to take pipelined queries. */
function pipelineOffByPooler(config: ConnectConfig): boolean {
	const { host, port } = hostPortOf(config);
	return behindPoolerOf(config) && !poolerPipelines(host, port);
}

/** Whether a (url-resolved) config's connections go through a transaction pooler: the `pooler` option (or
 *  `?pooler=` / `?pgbouncer=` in its URL), else detected from the host and port. The one place a Connection
 *  and a Pool both read it from. */
export function behindPoolerOf(config: ConnectConfig): boolean {
	const { host, port } = hostPortOf(config);
	return config.pooler ?? transactionPoolerDetected(host, port);
}

/** Whether a (url-resolved) config's connections use server-side named statements: `prepare`, else off
 *  behind a transaction pooler that doesn't keep them across backends (all but Neon's and PlanetScale's). */
export function prepareOf(config: ConnectConfig): boolean {
	if (config.prepare !== undefined) return config.prepare;
	if (!behindPoolerOf(config)) return true;
	const { host, port } = hostPortOf(config);
	return keepsNamedStatements(host, port);
}

// A CancelRequest needs a second connection to the server, so only a connection that a pool opened
// sends one.
const pooledConnections = new WeakSet<Connection>();
const cancelNeedsPoolError = () =>
	Object.assign(
		new Error(
			'Canceling a query needs a pooled connection. Create the connection with createPool, or remove timeout and signal.',
		),
		{ code: 'CANCEL_NEEDS_POOL' },
	);

// head: the canceled query until it ends. isSkipped: the head ended before the transport wrote the
// request, so nothing was sent. isConfirmed: the server closed the cancel connection, so the backend
// already has the signal. hasFailed: the cancel connection errored, so its delivery is unknown.
interface PendingCancel {
	head: Task | null;
	isSkipped: boolean;
	isConfirmed: boolean;
	hasFailed: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

// per-query timing accumulator, attached only when instrumented (plugins present) or metrics requested
interface TaskPerf {
	t0: number;
	tStart?: number;
	tWrite?: number;
	tFirst?: number;
	decodeMs: number;
	sent: number;
	recv: number;
	states?: unknown[];
	metrics?: QueryMetrics;
}

/** Shared marker of the statements of one pipelined batch (pipelinedTransaction(), or a batch's savepoint). A
 *  member that never reaches the wire (client-side encode failure, pre-aborted signal, …) can't abort anything
 *  server-side, so it flips `failed` and the group's trailing statement (COMMIT, or RELEASE SAVEPOINT) is
 *  serialized as `rollback` instead — the batch stays atomic.
 *  With `oneSync`, the members share the trailing statement's Sync: a member ends at its CommandComplete, and after
 *  an error the server skips the rest up to that Sync, so its ReadyForQuery ends the skipped ones too. */
interface BatchGroup {
	failed: boolean;
	rollback: string;
	oneSync: boolean;
	/** Sent after a skipped COMMIT, which leaves the transaction open and failed: `rollback` of a transaction. A
	 *  savepoint's caller rolls back to it itself. */
	recover?: string;
	/** The recovery's run, which the batch waits for before it rejects */
	recovery?: Promise<unknown>;
	tasks: Task[];
	tail?: Task;
	sent: boolean; // a member is on the wire
	stopped: boolean; // a member ended with 57014: a cancel stopped the batch
	canceled: boolean; // the batch was aborted
	cancelAtHead: boolean; // aborted while statements ahead of it ran: cancel it once it reaches the head
	cancelTimeout: number | undefined; // the batch's `cancelTimeout`
}

/** A `batch()` run of pipelinedGroup(): its `signal`, and the group and trailing statement it issued */
interface GroupRun {
	signal?: AbortSignal | undefined;
	cancel?: boolean | undefined; // false: no CancelRequest when `signal` fires
	cancelTimeout?: number | undefined;
	group?: BatchGroup;
	tail?: Promise<unknown>;
}

const NO_STATEMENTS: Promise<never>[] = []; // shared empty body for a batch whose issue() threw
const SYNC_BYTES = 5; // a Sync message: its type byte and its length

// A statement of a batch that the server skipped: one ahead of it failed, and the batch's statements share one Sync
const skippedError = (): PgError =>
	new PgError({
		severity: 'ERROR',
		code: '25P02',
		message: 'not run: an earlier statement of the batch failed',
	});

interface Task {
	sql: string;
	group?: BatchGroup | null; // the pipelinedTransaction() this statement belongs to (null: none)
	groupEnd?: boolean; // this is the group's trailing COMMIT
	sharesSync?: boolean; // written without a Sync: a member of a `oneSync` group ahead of its trailing statement
	explicit?: boolean; // issued by an explicit pipelining call (batch, pool.pipeline): not held to pipelineDepth
	params: readonly unknown[];
	name?: string | undefined;
	mode: ResultMode;
	rows: unknown[];
	perf?: TaskPerf;
	info?: QueryInfo;
	wantMetrics?: boolean;
	metricsUnit?: 'ms' | 'us';
	metricsRound?: boolean;
	debug?: boolean; // { debug: true }: attach the resolved decode plan to the result
	_debugCols?: CodegenCol[]; // captured column plan (name/oid/format/js) for debug
	_reused?: boolean; // this execution reused a cached prepared statement (Parse skipped)
	_retries?: number; // transparent auto-retries performed (DDL-invalidated prepared statement)
	_retryErrors?: string[]; // SQLSTATE codes of the swallowed attempts
	_repreparedSqlChanged?: boolean; // the name was cached with DIFFERENT SQL -> old statement deallocated + re-Parsed
	_paramOids?: number[]; // ParameterDescription ('t') OIDs from THIS response cycle (cached with the statement on 'T'/'n')
	_shapeCols?: CodegenCol[]; // shape with 'unknown' columns: mapper build DEFERRED until real OIDs arrive ('T' or cached fields)
	_plan?: ShapePlan; // { shape } query: its plan, reconciled with the real column types when they arrive (applyShape)
	paramTypes?: readonly number[]; // caller-declared param OIDs: sent in Parse + binary plan from the FIRST execution
	copySource?: CopySource; // COPY FROM STDIN payload source — marks the task as a copy (simple 'Q', runs solo)
	stopCopy?: () => void; // ends pumpCopy's wait on a source that stalls after the task settled
	_instrDone?: boolean; // guard so onQueryEnd/Error fires exactly once across the settle paths
	_wAt?: number; // write timestamp (performance.now) — for the always-on live round-trip sample
	_rttDone?: boolean; // guard so a query contributes at most one RTT sample (its first response byte)
	fields?: Field[];
	mapper?: RowMapper;
	wire?: Buffer[]; // mode:'wire' — CONTIGUOUS RUNS of {T,D,C,E,I} frames (concatenation = the statement's stream)
	_wireBuf?: ArrayBufferLike; // open span's underlying buffer; adjacent kept-frames extend [_wireStart,_wireEnd) allocation-free
	_wireStart?: number;
	_wireEnd?: number;
	raw?: RawParams; // rawParams() — pre-encoded Bind formats+values, written verbatim (no encode, no binary plan)
	command?: string | null;
	rowCount?: number | null;
	error?: Error;
	cancelled?: boolean;
	stream?: boolean;
	_cacheName?: string;
	resultFormat?: number | number[]; // result-format code(s) for Bind (ORM binary flow)
	_typed?: boolean; // builder came from a caller-supplied column plan — don't override from RowDescription
	binary?: boolean; // { binary: true }: force all columns binary; build the mapper binary from RowDescription OIDs
	timeout?: number;
	signal?: AbortSignal;
	// false: an abort never sends a CancelRequest (QueryOptions.cancel). Set only on a query with signal or timeout
	cancel?: false;
	timer?: ReturnType<typeof setTimeout>;
	graceTimer?: ReturnType<typeof setTimeout>;
	settled?: boolean; // caller already resolved/rejected (by timeout/abort) — don't settle again
	// Aborted after it was sent, with a cancel: it settles with the server's answer, rejecting with this reason if the
	// cancel stopped it
	abortReason?: Error;
	cancelAtHead?: boolean; // aborted while statements ahead of it ran: cancel it once it reaches the head
	cancelTimeout?: number; // QueryOptions.cancelTimeout
	signalCleanup?: () => void;
	onRow?: (row: unknown) => void;
	copyOut?: boolean; // copyTo(): COPY … TO STDOUT — simple 'Q', solo-gated via stream, payload via onCopyData
	onCopyData?: (chunk: Buffer) => void; // per-'d' CopyData payload (a parser view — relayed, never decoded)
	streamEnd?: (summary: { command?: string | null; rowCount?: number | null }) => void;
	streamError?: (e: Error) => void;
	resolve?: (r: QueryResult<never>) => void;
	reject?: (e: Error) => void;
}

function readCstrings(buf: Buffer): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < buf.length && buf[i] !== 0) {
		let e = i;
		while (e < buf.length && buf[e] !== 0) e++;
		out.push(buf.toString('utf8', i, e));
		i = e + 1;
	}
	return out;
}

export class Connection<Config extends ConnectionTypeConfig = ConnectionTypeConfig> {
	/** The resolved settings: the config with its url and defaults applied. */
	readonly cfg: NormalizedConfig;
	/** 'idle' before connect(), then 'connecting', 'ready', 'reconnecting' (with `reconnect` on) and 'closed'. */
	state: ConnState = 'idle';
	/** The server's ParameterStatus values (`server_version`, `TimeZone`, `DateStyle`…), kept up to date. */
	serverParams: Record<string, string> = {};
	/** The backend's process id and cancel secret from BackendKeyData, or `null` before startup. Through a proxy
	 *  (Neon) the pid is the proxy's: `select pg_backend_pid()` gives the server's. */
	backendKey: { pid: number; secret: number } | null = null;
	/** The transaction status of the last ReadyForQuery: 'I' idle, 'T' in a transaction, 'E' in a failed one. */
	txStatus = 'I';

	/** True if the connection is inside (or in a failed) transaction. */
	get inTransaction(): boolean {
		return this.txStatus === 'T' || this.txStatus === 'E';
	}

	/** True if the server runs in this process (PGlite): see `PostgresSocket.inProcess`. */
	get inProcess(): boolean {
		return (this.socket as { inProcess?: boolean } | null)?.inProcess === true;
	}

	// The task currently receiving results — the head of the in-flight FIFO. Every backend message
	// (RowDescription/DataRow/CommandComplete/Error) belongs to it until its ReadyForQuery arrives.
	private get current(): Task | null {
		return this.inflight[0] ?? null;
	}

	/** @internal Socket writes and round trips so far, which pool.batch compares to report a batch's own. */
	get _wireCounters(): { writes: number; roundTrips: number } {
		return { writes: this._flushes, roundTrips: this._roundTrips };
	}

	/** @internal Issue `fn`'s queries as one explicit pipeline: they are not held to `pipelineDepth`, so
	 *  `pipeline: false` does not turn them into one round trip each. Behind a transaction pooler they
	 *  stay at the depth: each is its own transaction, and the pooler may give the next one another
	 *  backend while it is already on the wire. `fn` must enqueue synchronously. */
	_pipelined<T>(fn: () => T): T {
		if (this.cfg.isBehindPooler && !poolerPipelines(this.cfg.host, this.cfg.port)) return fn();
		const was = this.explicitPipeline;
		this.explicitPipeline = true;
		try {
			return fn();
		} finally {
			this.explicitPipeline = was;
		}
	}

	/** @internal Queries queued or in flight. The pool reads it to pick the least-loaded connection. */
	get _load(): number {
		return this.queue.length + this.inflight.length;
	}

	/** @internal Send queries queued from now on only after the ones queued or in flight now: the pool checks out a
	 *  connection still running other callers' queries for a call that can be canceled, whose CancelRequest must stop
	 *  none of theirs, and whose abort before then must leave it unsent. `false` lifts it once the call is done. */
	_afterCurrent(hold: boolean): void {
		this.ahead = hold && this._load > 0 ? new Set([...this.queue, ...this.inflight]) : null;
	}

	/** Live scheduler snapshot: how many queries are queued, in flight now, the max ever in flight at once (above 1
	 *  confirms pipelining engaged), the pipeline depth in effect, and the socket writes so far. */
	get stats(): { queued: number; inflight: number; maxInflight: number; pipelineDepth: number; writes: number } {
		return {
			queued: this.queue.length,
			inflight: this.inflight.length,
			maxInflight: this._maxInflight,
			pipelineDepth: this.cfg.pipelineDepth,
			writes: this._flushes,
		};
	}

	/** Recent network round-trip samples in ms (oldest→newest, up to RTT_WINDOW). Seeded at connect
	 *  from the auth-handshake legs (the polluted startup→first-response leg is skipped), then kept
	 *  fresh by each query's time-to-first-byte. `min` ≈ the network floor; `avg` smooths jitter.
	 *  Handy for tuning things like pipelining. All fields are null/empty until the first sample. */
	get rtt(): { avg: number | null; min: number | null; last: number | null; count: number; samples: number[] } {
		const s = this.rttSamples;
		if (s.length === 0) return { avg: null, min: null, last: null, count: 0, samples: [] };
		let sum = 0, min = Infinity;
		for (const x of s) {
			sum += x;
			if (x < min) min = x;
		}
		return { avg: sum / s.length, min, last: s[s.length - 1]!, count: s.length, samples: s.slice() };
	}
	private recordRtt(ms: number): void {
		if (!Number.isFinite(ms) || ms < 0) return;
		this.rttSamples.push(ms);
		if (this.rttSamples.length > RTT_WINDOW) this.rttSamples.shift();
		// 'auto' depth follows the connection's LOWEST round trip: the network floor. A query's sample
		// includes its wait behind earlier pipelined queries and its server time, so a recent average
		// would grow with load. The floor only moves down, so the depth is set rarely.
		if (ms < this.rttFloor) {
			this.rttFloor = ms;
			if (this.cfg.pipelineAuto) this.cfg.pipelineDepth = autoDepth(ms);
		}
	}
	private markPing(): void {
		this.lastPingAt = performance.now();
	} // sent a client msg that expects a reply
	private pong(): void {
		if (this.lastPingAt > 0) {
			this.recordRtt(performance.now() - this.lastPingAt);
			this.lastPingAt = 0;
		}
	} // …its reply arrived: record + disarm

	private socket: Duplex | null = null;
	private parser = new Parser();
	private queue: Task[] = [];
	private batchGroup: BatchGroup | null = null; // set while a pipelined batch issues its statements: query() tags each task with it
	private batchTail = false; // set while a pipelined batch issues its trailing COMMIT (or RELEASE SAVEPOINT)
	// A `oneSync` transaction whose COMMIT is on the wire: nothing else goes out until its ReadyForQuery, as a statement
	// that failed in it leaves the transaction failed for whatever follows, until it is rolled back
	private syncHold: BatchGroup | null = null;
	// What was queued or in flight when the pool checked this connection out (see _afterCurrent): queries queued
	// later go out only once none of it is in flight
	private ahead: Set<Task> | null = null;
	private explicitPipeline = false; // set while a batch or pool.pipeline() issues its statements: query() tags them `explicit`
	private inflight: Task[] = []; // in-flight FIFO (oldest→newest); the backend replies in this order, so the
	// head (inflight[0]) is the task currently receiving results. length ≤ pipelineDepth
	private outbuf = new Writer(); // outbound batch: pipelined tasks serialize here, flushed once per dispatch pass
	private flushScheduled = false; // a microtask flush is pending (guards against scheduling more than one)
	private writeBackedUp = false; // socket write buffer is full — pause dispatching new pipelined tasks until 'drain'
	private _maxInflight = 0; // high-water mark of concurrent in-flight queries (diagnostics / tests)
	private _flushes = 0; // count of outbound socket writes for query batches (coalescing diagnostic)
	private _roundTrips = 0; // flushes sent while nothing earlier awaited a response (read by pool.batch metrics)
	private unflushed = 0; // tasks serialized into outbuf since the last flush (round-trip accounting)
	private spCounter = 0; // monotonic counter for auto-generated SAVEPOINT names (nested begin)
	private txRoot: TransactionLevel | undefined; // the open transaction's own level (see TransactionLevel)
	private rttSamples: number[] = []; // network round-trip samples (ms), oldest→newest, capped at RTT_WINDOW
	private rttFloor = Infinity; // lowest round trip seen (ms): the 'auto' pipeline depth follows it
	private lastPingAt = 0; // send time of the last handshake msg awaiting a reply (0 = none pending)
	private prepared = new Map<string, PreparedEntry>();
	private staleStatements = new Set<string>(); // names invalidated by DDL (0A000/26000) — Close before re-Parse
	// Behind a transaction pooler, the names re-Parsed after a 0A000, and how many times. PgBouncer keeps the server
	// statements itself, one per statement TEXT: it answers a Close on its own, and a Parse of a text it has prepared
	// on that server is not sent on, so the re-Parse gets the stale plan back and every run fails 0A000 again
	// (checked on Neon's -pooler endpoint). The count, as a leading comment, makes a text the pooler hasn't seen.
	private reparses = new Map<string, number>();
	// (name -> sql) of a NAMED Parse written to the wire but not yet confirmed by its Describe response.
	// A concurrent burst of first-uses of the same name would otherwise each write their own Parse and
	// the server rejects the duplicate with 42P05 — later tasks in the burst skip Parse and Bind against
	// the name directly (the server processes the pipeline in order, so the statement exists by then).
	private parseInflight = new Map<string, string>();
	// per-declared-params binary plans, keyed by array identity (ORMs pass a stable array). WeakMap => auto-GC.
	private paramPlanCache = new WeakMap<readonly number[], ParamsEncoder | null>();
	// JIT Bind+Execute+Sync encoders, keyed by binary-plan identity (stable per statement/paramTypes). Rebuilt
	// only when the statement name or result-format changes for that plan. Empty unless encode:'jit'/'auto'+eval.
	private jitEncodeCache = new Map<ParamsEncoder, { jit: BindEncoder | null; name: string; rf: number | number[] }>();
	private jitEncode = false; // eval available AND encode !== 'interpreted'
	// bulkInsert: (table+columns+returning) -> generated unnest SQL + array OIDs (stable identity) + auto statement name
	private insertMeta = new Map<string, { sql: string; oids: number[]; name: string }>();
	// bulkInsert({ defaults:true }): the VALUES-with-DEFAULT statements that have a server-side name, by their SQL,
	// least recently used first. See valuesStatement() for the rules.
	private valuesNames = new Map<string, ValuesStatement>();
	private valuesCost = 0; // estimated server memory of the statements in valuesNames
	private valuesSeq = 0; // names are never reused: `_iv` + this counter
	// texts sent once, unnamed, and not yet seen a second time; bounded by their total length
	private valuesSeen = new Set<string>();
	private valuesSeenChars = 0;
	// names evicted from valuesNames, to Close on the server with the next statement that goes out
	private pendingCloses: string[] = [];
	private rowMappers: RowMappers; // per-shape mapper cache: this connection's own, or its pool's
	// query-builder fast path: a chunks array (tagged template / builder) has stable identity, so cache
	private scramState?: Scram;

	// The CancelRequest in progress. Nothing new is dispatched while it is set: a cancel that reaches the
	// backend after its query ended would stop the next query. See finishTask for how it resolves.
	private pendingCancel: PendingCancel | null = null;
	private isRetiring = false; // the connection closes as soon as nothing is in flight
	// The queries that were pipelined behind a canceled query that ended on its own. Its cancel request
	// can still stop one of them. This outlives pendingCancel, because the cancel connection can close
	// before the stopped query's error is read.
	private lateCancel: { pending: PendingCancel; suspects: Set<Task> } | null = null;
	private cancelDone?: { promise: Promise<void>; resolve: () => void };

	private connecting = false;
	private connectAbort?: AbortController; // aborted on failAttempt so a pending transport tears down its socket
	private connTimer?: ReturnType<typeof setTimeout>;
	private connectPromise?: Promise<this>;
	private attemptResolve?: () => void;
	private attemptReject?: (e: Error) => void;
	private ended = false;
	private everConnected = false;
	private instrumented = false; // plugins present -> capture per-query timings + fire hooks
	private session = false; // connected, and not closed for good: its onDisconnect is still due
	private sessionPid: number | undefined; // the backend of the last attempt that connected, for the plugins' hooks

	/** @param decode - a pool's decode state, shared by all of its connections: for the pool's use, not the app's */
	constructor(config: ConnectConfig = {}, decode?: DecodeState) {
		config = resolveUrl(config); // fold a `url` connection string into defaults (explicit fields still win)
		requireTlsForBinding(config);
		const { host, port, user, password, database } = targetOf(config);
		// a transaction pooler (PgBouncer, Supavisor), not a Pool connection (that is pooledConnections)
		const behindPooler = behindPoolerOf(config); // gates the `prepare` + `pipeline` auto-defaults
		this.cfg = {
			host,
			port,
			user,
			password,
			database,
			ssl: config.ssl && config.ssl !== 'disable' ? config.ssl : false, // 'disable'/falsy -> no TLS
			applicationName: config.applicationName || 'drizzle-postgres',
			connectTimeout: config.connectTimeout ?? 30000,
			cancelTimeout: cancelTimeoutOf(config.cancelTimeout) ?? 5000,
			// NUL-checked HERE so a bad value throws synchronously at connect() — the startup packet is
			// written inside a socket callback, where a late guardNul throw can't reach the caller's promise.
			options: ((o) => {
				if (o?.includes('\0')) {
					throw new Error('@drizzle/postgres: startup parameter options contains NUL byte (0x00)');
				}
				return o;
			})(config.options),
			statementTimeout: config.statementTimeout,
			idleInTransactionSessionTimeout: config.idleInTransactionSessionTimeout,
			channelBinding: config.channelBinding,
			prepare: prepareOf(config), // explicit wins; else off behind a pooler that doesn't keep named statements
			binaryParams: config.binaryParams ?? true,
			// Pipelining: default on (auto-off behind a transaction pooler, where multiple in-flight implicit
			// transactions on one client conn confuse the pooler's per-tx server assignment, unless the pooler is
			// known to take them). Explicit wins.
			...((r) => ({ pipelineDepth: r.depth, pipelineAuto: r.auto }))(
				resolvePipeline(config.pipeline, pipelineOffByPooler(config)),
			),
			pipelineFlush: (typeof config.pipeline === 'object' && config.pipeline.flush) || 'microtask', // coalesce same-tick writes by default
			temporal: config.temporal ?? 'date',
			int8: config.int8 ?? 'bigint',
			textValues: config.textValues ?? false,
			resultFields: (config as { [RESULT_FIELDS]?: boolean })[RESULT_FIELDS] === true,
			decoders: decode?.decoders ?? buildDecoders(config.types, config.jsonBigints),
			// types to auto-upgrade to binary on prepared-statement reuse — the bench-fast set, minus any OID the
			// user overrode via config.types (binary decode bypasses the text override, so leave those as text).
			// textValues: binary results aren't the server's text, so nothing upgrades
			reuseBinaryOids: config.textValues
				? new Set()
				: new Set([...BINARY_FAST].filter((oid) => !(config.types && oid in config.types))),
			reconnect: ((rc) => {
				const o = rc && typeof rc === 'object' ? rc : {};
				return {
					enabled: rc === true || (rc != null && typeof rc === 'object'),
					base: o.baseMs ?? 100,
					max: o.maxMs ?? 5000,
					maxRetries: o.maxRetries ?? null,
				};
			})(config.reconnect),
			socket: config.socket,
			transport: config.transport,
			path: config.path,
			plugins: config.plugins ?? [],
			isBehindPooler: behindPooler,
			viaNeonProxy: viaNeonProxy(host, config.socket),
		};
		this.instrumented = this.cfg.plugins.length > 0;
		const hasEval = isEvalAvailable();
		// 'auto' (default): jit where eval is available and JIT-compiled (not in a Bun AOT executable), else interpreted
		this.rowMappers = decode?.rowMappers ?? new RowMappers(config.decode, this.cfg.decoders, hasEval);
		const encMode = config.encode ?? 'auto';
		if (encMode === 'jit' && !hasEval) {
			throw new Error(
				"@drizzle/postgres: encode:'jit' needs eval (new Function), which this runtime disallows — use encode:'interpreted' or 'auto'",
			);
		}
		this.jitEncode = encMode === 'interpreted' ? false : encMode === 'jit' ? true : jitByDefault(hasEval);
		// keep the password out of console.log / JSON / inspection of the connection
		Object.defineProperty(this.cfg, 'password', {
			value: this.cfg.password,
			enumerable: false,
			writable: true,
			configurable: true,
		});
	}

	/** Cached JIT Bind+Execute+Sync encoder for a binary plan. Keyed by plan identity (stable per
	 *  statement/paramTypes); recompiled only if the statement name or result-format changes for that plan. */
	private jitFor(
		plan: ParamsEncoder,
		name: string,
		oids: readonly number[],
		rf: number | number[],
	): BindEncoder | null {
		const je = this.jitEncodeCache.get(plan);
		// A repeat execution passes the same result-format array (cached on its statement or shape, never changed),
		// so it matches by identity; comparing contents would build a string on every query.
		if (je !== undefined && je.name === name && (je.rf === rf || sameFormats(je.rf, rf))) {
			je.rf = rf;
			return je.jit;
		}
		const jit = compileBindEncoder(name, oids, rf); // null when the row width exceeds the JIT cap -> caller falls back
		this.jitEncodeCache.set(plan, { jit, name, rf });
		return jit;
	}

	private rejectTask(t: Task, err: Error): void {
		t.stopCopy?.();
		if (t.stream) t.streamError?.(err);
		else t.reject?.(err);
	}

	// ---- telemetry helpers (no-ops unless instrumented / metrics requested) ----
	private beginPerf(t: Task, params: readonly unknown[], metrics: boolean | 'ms' | 'us' | undefined): void {
		if (!this.instrumented && !metrics) return;
		t.wantMetrics = !!metrics;
		t.metricsUnit = metrics === 'us' ? 'us' : 'ms';
		t.metricsRound = metrics === 'ms' || metrics === 'us'; // 'ms'/'us' -> integer; true -> keep sub-ms float
		t.perf = { t0: performance.now(), decodeMs: 0, sent: 0, recv: 0 };
		t.info = {
			sql: t.sql,
			statementName: t.name,
			paramCount: Array.isArray(params) ? params.length : 0,
			database: this.cfg.database,
			host: this.cfg.host,
			prepared: false,
		};
	}
	private fireStart(t: Task): void {
		const p = t.perf;
		if (!p) return;
		if (t.info) t.info.backendPid = this.backendKey?.pid;
		if (this.instrumented && p.states === undefined) {
			p.states = this.cfg.plugins.map((pl) => pl.onQueryStart?.(t.info!)); // once, even across a retry
		}
	}
	// Compute metrics + fire onQueryEnd/onQueryError exactly once. Returns the metrics (for result attach).
	private fireEnd(t: Task, err?: Error): QueryMetrics | undefined {
		const p = t.perf;
		if (!p || t._instrDone) return p?.metrics;
		t._instrDone = true;
		const end = performance.now();
		const start = p.tStart ?? p.t0, wrote = p.tWrite ?? start;
		// performance.now() is float ms, so 'us' MULTIPLIES by 1000 (no division anywhere); 'ms' rounds; true
		// keeps the float. 1000/1e6 aren't powers of two, so there's no bit-shift shortcut — but none is needed.
		const unit = t.metricsUnit ?? 'ms';
		const c = t.metricsRound
			? (unit === 'us' ? (x: number) => Math.round(x * 1000) : (x: number) => Math.round(x))
			: (x: number) => x;
		const m: QueryMetrics = {
			unit,
			queueWait: c(start - p.t0),
			write: c(wrote - start),
			ttfb: c(p.tFirst !== undefined ? p.tFirst - wrote : 0),
			download: c(p.tFirst !== undefined ? end - p.tFirst : 0),
			decode: c(p.decodeMs),
			total: c(end - p.t0),
			bytesSent: p.sent,
			bytesReceived: p.recv,
			rowCount: t.rowCount ?? (t.rows ? t.rows.length : null),
			columnCount: t.fields?.length ?? 0,
			command: t.command ?? null,
			statementName: t.name,
			prepared: t.info?.prepared ?? false,
			...(err ? { error: err } : {}),
		};
		p.metrics = m;
		const info = t.info!;
		for (let i = 0; i < this.cfg.plugins.length; i++) {
			const pl = this.cfg.plugins[i]!, st = p.states?.[i];
			try {
				if (err) pl.onQueryError?.(st, info, err, m);
				else pl.onQueryEnd?.(st, info, m);
			} catch { /* plugin errors never break the query */ }
		}
		return m;
	}

	/** Open the socket, negotiate TLS, authenticate, and resolve once the server is ready. Idempotent: every call
	 *  returns the same promise. `connect()` from the entry does this for you. */
	connect(): Promise<this> {
		if (this.connectPromise) return this.connectPromise;
		this.connectPromise = this.establish().then(
			() => this,
			(err: Error) => {
				if (!this.everConnected) {
					this.state = 'closed';
					this.rejectQueue(err);
				}
				throw err;
			},
		);
		return this.connectPromise;
	}

	// Open one socket, negotiate SSL/auth, and resolve on the first ReadyForQuery.
	// Used by connect() and the reconnect loop.
	private establish(): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			this.attemptResolve = resolve;
			this.attemptReject = reject;
			this.connecting = true;
			this.state = this.everConnected ? 'reconnecting' : 'connecting';
			this.parser = new Parser();
			this.scramState = undefined; // fresh per attempt
			this.connTimer = setTimeout(
				() => this.failAttempt(new ConnectTimeoutError(this.cfg.connectTimeout)),
				this.cfg.connectTimeout,
			);
			// One transport path for all runtimes: config.socket (WS/unix/custom), or config.transport (node:net/tls, CF,
			// Deno, Effect). Each returns a connected, TLS-negotiated duplex.
			const ac = new AbortController();
			this.connectAbort = ac; // failAttempt() aborts -> transport destroys its pending socket
			const transport = this.cfg.transport;
			const factory = this.cfg.socket ?? (transport ? () => transport.connect(this.cfg, ac.signal) : null);
			if (!factory) {
				return this.failAttempt(
					Object.assign(
						new Error(
							'no transport: connect with @drizzle-team/postgres (or its /node, /cf or /deno entry), or pass config.transport or config.socket',
						),
						{ fatal: true },
					),
				);
			}
			Promise.resolve(factory()).then((s) => {
				const sock = s as unknown as Duplex; // structural PostgresSocket -> internal Duplex view (optional methods guarded at use)
				if (!this.connecting) {
					try {
						sock.destroy();
					} catch { /* superseded/aborted while connecting */ }
					return;
				}
				this.socket = sock;
				this.writeBackedUp = false; // fresh socket: clear any stale write-backpressure gate from a prior connection
				this.attachSocket(sock);
				this.afterTransport();
			}, (e) => this.failAttempt(e as Error));
		});
	}

	// 'close' fires exactly once per socket; 'error' is captured (prevents an uncaught
	// throw) and surfaced via close. Guard on identity so a superseded socket is ignored.
	private attachSocket(sock: Duplex): void {
		let lastErr: Error | undefined;
		sock.on('error', (e: Error) => {
			lastErr = e;
		});
		sock.on('close', () => {
			if (sock === this.socket) this.onSocketDown(lastErr ?? new Error('connection terminated unexpectedly'));
		});
	}

	private afterTransport(): void {
		const sock = this.socket!;
		sock.on('data', (c: Buffer) => this.onData(c));
		sock.write(W.startup({
			user: this.cfg.user,
			database: this.cfg.database,
			application_name: this.cfg.applicationName,
			client_encoding: 'UTF8',
			// options: '-c key=val …' — server-applied, so RESET ALL restores rather than wipes
			...styleStartupParams(this.cfg.options, !!this.cfg.isBehindPooler, !!this.cfg.viaNeonProxy, {
				statement_timeout: this.cfg.statementTimeout != null
					? String(Math.floor(this.cfg.statementTimeout))
					: undefined,
				idle_in_transaction_session_timeout: this.cfg.idleInTransactionSessionTimeout != null
					? String(Math.floor(this.cfg.idleInTransactionSessionTimeout))
					: undefined,
			}),
		}));
	}

	private onData(chunk: Buffer | Uint8Array): void {
		// Web-stream transports (Deno/Cloudflare) deliver Uint8Array; wrap as a Buffer view (no copy).
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const cur = this.current;
		// always-on live RTT: this query's first response byte -> round-trip = time-to-first-byte (network + the
		// server's time to first byte). One sample per query (guarded), independent of the metrics/telemetry path.
		if (cur && cur._wAt !== undefined && cur._rttDone !== true) {
			cur._rttDone = true;
			this.recordRtt(performance.now() - cur._wAt);
		}
		const p = cur?.perf;
		if (p) {
			if (p.tFirst === undefined) p.tFirst = performance.now();
			p.recv += buf.length;
		}
		// A bad frame, or a throw in a handler (protocol desync), tears down the socket; recoverable
		// per-row decode errors are caught inside dataRow() and never reach here.
		try {
			this.parser.feed(buf, this.onMessage);
		} catch (e) {
			return this.onSocketDown(e as Error);
		}
	}

	// One message from the parser, in place. A row goes to its mapper as (chunk, offset): no view is made
	// for it. Every other message is rare enough to get one.
	private onMessage = (type: number, buf: Buffer, start: number, end: number): void => {
		if (type === 68 /* D */ && this.current?.wire === undefined) return this.dataRow(buf, start, end);
		this.handle(String.fromCharCode(type), buf.subarray(start, end));
	};

	private handle(type: string, body: Buffer): void {
		const wire = this.current?.wire;
		if (wire !== undefined && (type === 'T' || type === 'D' || type === 'C' || type === 'E' || type === 'I')) {
			// SPAN-COALESCED collection: the frame (tag + int32 len + payload) is contiguous with `body`
			// in the parser's buffer, so a kept-frame that starts exactly where the open span ends just
			// extends it — ZERO allocation per message. A view materializes only when the run breaks (an
			// excluded frame in between, a new socket chunk) or at settle: entries scale with chunks, not
			// rows ("nothing per message, nothing per row").
			const t = this.current!;
			const start = body.byteOffset - 5, end = body.byteOffset + body.length;
			if (t._wireBuf === body.buffer && t._wireStart !== undefined && start === t._wireEnd) t._wireEnd = end;
			else {
				if (t._wireBuf !== undefined) wire.push(Buffer.from(t._wireBuf, t._wireStart!, t._wireEnd! - t._wireStart!));
				t._wireBuf = body.buffer;
				t._wireStart = start;
				t._wireEnd = end;
			}
		}
		switch (type) {
			case 'R':
				return this.auth(body);
			case 'S': {
				const z = body.indexOf(0);
				this.serverParams[body.toString('utf8', 0, z)] = body.toString('utf8', z + 1, body.indexOf(0, z + 1));
				return;
			}
			case 'K':
				this.backendKey = { pid: body.readInt32BE(0), secret: body.readInt32BE(4) };
				return;
			case 'Z':
				return this.ready(body);
			// CopyIn/CopyBoth: abort instead of hanging. CopyFail ends copy mode (server
			// replies ErrorResponse); the trailing Sync guarantees a ReadyForQuery, since
			// the Sync we already sent was swallowed by copy-in mode.
			case 'G': { // CopyInResponse: pump a copyFrom() source; a plain query('COPY … FROM STDIN') is aborted (extended path -> CopyFail + Sync)
				const t = this.current;
				if (t && t.copySource) void this.pumpCopy(t);
				else {try {
						this.socket?.write(Buffer.concat([W.copyFail('use copyFrom() for COPY FROM STDIN'), W.sync()]));
					} catch { /* */ }}
				return;
			}
			case 'W': {
				try {
					this.socket?.write(Buffer.concat([W.copyFail('CopyBoth is not supported by postgres'), W.sync()]));
				} catch { /* */ }
				return;
			}
			case 'H': { // CopyOutResponse: copyTo() relays the payload; a plain query would silently DISCARD it
				const t = this.current;
				if (t && !t.copyOut && !t.error) {
					t.error = new Error(
						'@drizzle/postgres: this statement is COPY … TO STDOUT — use copyTo() (a plain query() cannot return the copy payload and would silently discard it)',
					);
				}
				return;
			}
			case 'd': {
				const t = this.current;
				if (t?.onCopyData && !t.cancelled && !t.error && !t.settled) t.onCopyData(body);
				return;
			} // CopyData: raw relay
			case 'c':
				return; // server CopyDone — CommandComplete ('COPY n') + ReadyForQuery follow
			case 't':
				if (this.current) this.current._paramOids = parseParameterDescription(body);
				return;
			case 'T':
				if (this.current) {
					this.current.fields = this.rowMappers.fieldsFor(body);
					if (this.current.wire) {
						if (this.current._cacheName) this.cacheStatement(this.current);
						return;
					}
					if (this.current._typed && this.current._plan) {
						try {
							// the statement's Describe answers ahead of its Bind, which the server rejects for a shape of
							// another width (its result-format count); this error is the one the caller gets ('E')
							checkShapeWidth(this.current._plan.cols.length, this.current.fields, fieldName);
							this.applyShape(this.current, this.current.fields);
						} catch (e) {
							this.current.error = e as Error;
						}
					} else if (!this.current._typed) {
						const t = this.current;
						const bin = !!t.binary;
						const fields = t.fields!;
						const cols = () =>
							fields.map((f) => (bin
								? { name: f.name, oid: f.dataTypeOid, format: 'binary' as const }
								: { name: f.name, oid: f.dataTypeOid })
							);
						try {
							// cached by the RowDescription bytes; columns are only built on a miss
							if ((t.mode === 'array' || t.mode === 'object') && !t.debug) {
								t.mapper = this.rowMappers.forDesc(body, bin, t.mode, () => this.resolveCols(cols()));
							} else this.assignMapper(t, cols());
						} catch (e) {
							t.error = e as Error;
						} /* e.g. { binary: true } on a type with no binary decoder */
					}
					if (this.current._cacheName) this.cacheStatement(this.current);
				}
				return;
			case 'n':
				if (this.current) {
					this.current.fields = [];
					// a statement without result columns fits no shape; this error wins over the Bind's ('E')
					if (this.current._plan && !this.current.error) {
						try {
							checkShapeWidth(this.current._plan.cols.length, this.current.fields, fieldName);
						} catch (e) {
							this.current.error = e as Error;
						}
					}
					if (this.current._cacheName) this.cacheStatement(this.current);
				}
				return;
			case 'D':
				return; // only reached in wire mode, where the frame IS the row — nothing to decode
			case 'C':
				if (this.current && wire === undefined) {
					parseCommandComplete(body, this.current);
				}
				if (this.current?.sharesSync) this.finishTask(); // its ReadyForQuery comes once, at the batch's end
				return;
			case 'I': // EmptyQueryResponse
				if (this.current?.sharesSync) this.finishTask();
				return;
			case 'E': {
				const err = new PgError(parseErrorFields(body));
				if (this.connecting) return this.failAttempt(err);
				// a shape found too wide or narrow at the Describe keeps its error over the Bind's that follows
				if (this.current && !(this.current.error instanceof ShapeWidthError)) this.current.error = err;
				if (err.code === '57014' && this.current?.group) this.current.group.stopped = true;
				return;
			}
			case 'N':
				return; // NoticeResponse — ignored
			case 'A':
				return; // NotificationResponse — ignored (no LISTEN/NOTIFY)
			default:
				return; // ParseComplete/BindComplete/CloseComplete/PortalSuspended
		}
	}

	// The Describe(S) response arrived ('T' or 'n'): the named statement now provably exists server-side.
	// Cache fields + param OIDs (fields may be [] for row-less statements) and clear the in-flight-Parse marker.
	private cacheStatement(t: Task): void {
		this.prepared.set(t._cacheName!, { sql: t.sql, fields: t.fields ?? [], paramOids: t._paramOids });
		this.parseInflight.delete(t._cacheName!);
	}

	private auth(body: Buffer): void {
		const code = body.readInt32BE(0);
		const sock = this.socket!;
		switch (code) {
			case 0:
				this.pong();
				return; // AuthenticationOk — records the md5/cleartext password leg (SCRAM already recorded at 12)
			case 3:
				this.markPing();
				sock.write(W.password(this.cfg.password));
				return; // cleartext
			case 5:
				this.markPing();
				sock.write(W.password(md5Password(this.cfg.user, this.cfg.password, body.subarray(4, 8))));
				return; // md5
			case 10: { // SASL: bind to the TLS channel when the transport exposes the cert AND the server offers -PLUS
				const mechs = readCstrings(body.subarray(4));
				if (!mechs.includes('SCRAM-SHA-256')) {
					return this.failAttempt(
						Object.assign(new Error('unsupported SASL mechanisms: ' + mechs.join(', ')), { fatal: true }),
					);
				}
				try {
					this.scramState = scramForChannel(
						this.cfg.password,
						mechs,
						this.cfg.channelBinding ?? 'prefer',
						peerCertDer(this.socket),
					);
				} catch (e) {
					return this.failAttempt(Object.assign(e as Error, { fatal: true }));
				}
				this.markPing();
				sock.write(W.saslInitial(this.scramState.mechanism, this.scramState.clientFirst));
				return;
			}
			case 11:
				this.pong();
				this.markPing();
				sock.write(W.saslResponse(this.scramState!.continue(body.subarray(4).toString('utf8'))));
				return; // SASLContinue: record client-first→server-first, send client-final
			case 12: {
				this.pong();
				try {
					this.scramState!.final(body.subarray(4).toString('utf8'));
				} catch (e) {
					this.failAttempt(Object.assign(e as Error, { fatal: true }));
				}
				return;
			} // SASLFinal: record client-final→server-final
			default:
				return this.failAttempt(
					Object.assign(new Error('unsupported authentication request: ' + code), { fatal: true }),
				);
		}
	}

	private ready(body: Buffer): void {
		this.txStatus = body.length ? String.fromCharCode(body[0]!) : 'I'; // 'I' idle | 'T' in tx | 'E' failed tx
		if (this.connecting) {
			this.connecting = false;
			const first = !this.everConnected;
			this.everConnected = true;
			this.state = 'ready';
			clearTimeout(this.connTimer);
			this.connectAbort = undefined; // connected: the socket is live, don't abort it
			if (first) this.session = true;
			this.sessionPid = this.backendKey?.pid;
			if (first && this.instrumented) {
				for (const pl of this.cfg.plugins) {
					try {
						pl.onConnect?.({ database: this.cfg.database, host: this.cfg.host, backendPid: this.sessionPid });
					} catch { /* */ }
				}
			}
			const r = this.attemptResolve;
			this.attemptResolve = this.attemptReject = undefined;
			r?.();
			this.processQueue(); // queued tasks (incl. ones enqueued while reconnecting) now run
		} else {
			// A batch's statements share its trailing Sync: after an error the server skipped the rest of them, so
			// this ReadyForQuery ends each one still waiting, the failed one first
			const group = this.inflight[0]?.sharesSync ? this.inflight[0].group! : undefined;
			while (this.inflight[0]?.sharesSync) {
				this.inflight[0].error ??= skippedError();
				this.finishTask();
			}
			if (group === undefined) return this.finishTask();
			const tail = this.inflight[0];
			if (tail !== undefined && tail === group.tail) tail.error ??= skippedError();
			// A skipped COMMIT leaves the transaction open and failed: roll it back ahead of everything queued
			if (group.recover !== undefined && this.txStatus === 'E') {
				const queued = this.queue.length;
				group.recovery = this.execute(group.recover).catch(() => {}); // a connection that fails it is lost
				if (this.queue.length > queued) this.queue.unshift(this.queue.pop()!);
			}
			this.finishTask();
		}
	}

	// Build (cached) the row mapper for a shape. array/object only; buffer/raw fall through to makeRow.
	// Serves BOTH the standard path (cols from RowDescription fields) and queryTyped (cols from caller).
	// Normalize a shape/typed column plan against connection config before building the mapper AND choosing
	// result formats (callers use this for both, so they agree); see withDecodeDefaults.
	private resolveCols(cols: CodegenCol[]): CodegenCol[] {
		return withDecodeDefaults(cols, this.cfg);
	}

	// Build + assign the row mapper for a task, capturing the resolved column plan when { debug: true }.
	// A shaped query's mapper for the column types the server really returns (shape-compat.ts): the shape's own when
	// they are the declared ones, which after the first time is one lookup. Throws when a column can't give the value
	// its shape declares.
	private applyShape(t: Task, fields: readonly Field[]): void {
		if (t.mode !== 'array' && t.mode !== 'object') return;
		const plan = this.rowMappers.reconciled(t._plan!, fields, (cols) => this.resolveCols(cols));
		t.mapper = this.rowMappers.reconciledMapper(plan, t.mode);
		if (t.debug) t._debugCols = plan.cols;
	}

	private assignMapper(t: Task, cols: CodegenCol[]): void {
		t.mapper = this.getMapper(cols, t.mode);
		if (t.debug) t._debugCols = cols;
	}

	private statementMappers(cols: CodegenCol[]): StatementMappers {
		const resolved = this.resolveCols(cols);
		return { cols: resolved, resultFormat: resolved.map((c) => (c.format === 'binary' ? 1 : 0)) };
	}

	// Assemble the { debug: true } decode plan from what the task resolved to.
	private buildDebug(t: Task): QueryDebug {
		const src = (t.mapper as (RowMapper & { source?: string }) | undefined)?.source; // compileRow attaches .source; interpreted has none
		const cols = t._debugCols ?? (t.fields ?? []).map((f) => ({ name: f.name, oid: f.dataTypeOid } as CodegenCol));
		return {
			sql: t.sql,
			mode: t.mode,
			statementName: t.name,
			reusedPreparedStatement: !!t._reused,
			...(t._repreparedSqlChanged ? { repreparedSqlChanged: true } : {}),
			decode: t.mapper ? (src ? 'jit' : 'interpreted') : 'none', // buffer/raw have no mapper
			...(src ? { mapperSource: src } : {}),
			columns: cols.map((c) => ({
				name: c.name,
				oid: c.oid,
				format: c.format === 'binary' ? 'binary' : 'text',
				...(c.js ? { js: c.js } : {}),
				...(c.json ? { json: true } : {}),
			})),
			...(t._retries ? { retries: t._retries, retriedErrors: t._retryErrors } : {}),
		};
	}

	private getMapper(cols: CodegenCol[], mode: ResultMode): RowMapper | undefined {
		if (mode !== 'array' && mode !== 'object') return undefined;
		return this.rowMappers.forCols(this.resolveCols(cols), mode);
	}

	private dataRow(buf: Buffer, start: number, end: number): void {
		const t = this.current;
		if (!t || t.cancelled || t.error || t.settled) return;
		let row: unknown;
		const p = t.perf;
		const s = p ? performance.now() : 0;
		// A decoder (built-in or user-supplied via config.types) can throw; capture it
		// as the task error so the query rejects on ReadyForQuery — never an uncaught crash.
		try {
			if (t.mapper) row = t.mapper(buf, start);
			else {
				row = decodeRow(buf.subarray(start, end), t.mode, t.fields ?? [], this.cfg.decoders);
			}
		} catch (e) {
			t.error = e as Error;
			return;
		}
		if (p) p.decodeMs += performance.now() - s;
		if (t.onRow) t.onRow(row);
		else t.rows.push(row);
	}

	// Dispatch as many queued tasks as the pipeline depth allows, then flush them in one socket write.
	// Depth 1 (pipelining off) makes this a strict one-at-a-time gate — identical to the pre-pipelining
	// behaviour. A serialize failure rejects that task and the loop moves on (no re-entrancy needed).
	private processQueue(): void {
		if (this.state !== 'ready') return;
		if (this.isRetiring) {
			if (this.inflight.length === 0) this.retire();
			return;
		}
		// An explicitly pipelined statement (batch, pool.pipeline) is not held to the depth: the caller asked
		// for one round trip, and `pipeline: false` only turns off pipelining of independent queries.
		while (
			this.queue.length && (this.inflight.length < this.cfg.pipelineDepth || this.queue[0]!.explicit)
			&& !this.writeBackedUp && this.canStartNext()
		) {
			this.startTask(this.queue.shift()!);
			// Flush mid-burst once the batch is large, so write() backpressure is OBSERVED before we bury the socket's
			// send buffer under a deep pipeline of big writes. Adaptive: on a fast/large-buffer link write() stays
			// writable and the loop keeps filling the pipe (deep pipelining hides RTT); on a slow/small-buffer one it
			// backs up here and the `!writeBackedUp` guard pauses dispatch until 'drain'. No fixed byte/RTT constant —
			// the socket's own flow-control encodes the transport + bandwidth-delay product.
			if (this.outbuf.mark() >= FLUSH_THRESHOLD) this.flushWrites();
		}
		// Coalesce writes: in 'microtask' mode, defer the flush so queries issued across SEPARATE query() calls
		// in the same tick (e.g. Promise.all) leave in ONE socket write. Flush synchronously when pipelining is
		// off (depth 1 — nothing to coalesce) or once the batch is already large (bound memory, start the wire
		// transfer). A microtask that fires after a sync flush just finds an empty batch and no-ops.
		if (
			this.cfg.pipelineFlush === 'microtask' && (this.cfg.pipelineDepth > 1 || this.explicitPipeline)
			&& this.outbuf.mark() < FLUSH_THRESHOLD
		) {
			this.scheduleFlush();
		} else this.flushWrites();
	}

	// Defer one flush to the microtask checkpoint (end of the current synchronous stack, before any I/O), so
	// queries issued back-to-back in this tick batch into a single write. Only one is ever outstanding.
	private scheduleFlush(): void {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		queueMicrotask(() => {
			this.flushScheduled = false;
			this.flushWrites();
		});
	}

	// Barrier for stream queries: a stream pauses the socket for backpressure, which would stall every
	// pipelined query behind it, so a stream runs SOLO — nothing else in flight while it runs, and it
	// waits for the pipeline to drain before starting. (FIFO: we never dispatch past a queued stream.)
	private canStartNext(): boolean {
		// the rest of a batch already on the wire goes out after it: the server waits for its Sync
		const group = this.queue[0]!.group;
		if (group?.oneSync && group.sent) return true;
		if (this.syncHold !== null || this.pendingCancel) return false;
		if (this.ahead !== null && !this.ahead.has(this.queue[0]!)) {
			if (this.inflight.some((t) => this.ahead!.has(t))) return false;
			this.ahead = null;
		}
		if (this.inflight.length === 0) return true;
		const head = this.inflight[0]!;
		if (head.stream || head.copySource) return false; // a stream/COPY owns the connection until it ends
		const next = this.queue[0]!;
		return !next.stream && !next.copySource; // don't start one while other queries are in flight
	}

	// COPY FROM STDIN pump: stream the task's source out as CopyData frames (small chunks coalesce
	// into ~256KB frames) with socket drain backpressure, then CopyDone. ALWAYS terminates the copy
	// with CopyDone or CopyFail — after a mid-copy error the backend discards messages until one of
	// them arrives, so bailing out silently would hang the connection.
	private async pumpCopy(t: Task): Promise<void> {
		const CHUNK = 1 << 18;
		const w = new Writer(CHUNK + 4096);
		let open = false; // an unclosed 'd' frame in w
		const flush = async (): Promise<void> => {
			if (open) {
				w.end();
				open = false;
			}
			if (w.mark() === 0) return;
			const bytes = Buffer.from(w.slice()); // copy: the transport may retain the ref under backpressure
			w.reset();
			if (t.perf) t.perf.sent += bytes.length; // CopyData bytes count toward metrics.bytesSent
			await this.writeRaw(bytes);
		};
		// While the server reads COPY data it holds back cancel requests, so only CopyFail ends the COPY.
		// A settled task must not wait for its source's next chunk, which may never come.
		const stopped = new Promise<'stopped'>((resolve) => {
			t.stopCopy = () => resolve('stopped');
		});
		const src = t.copySource!;
		const it: Iterator<string | Uint8Array> | AsyncIterator<string | Uint8Array> = Symbol.asyncIterator in src
			? src[Symbol.asyncIterator]()
			: src[Symbol.iterator]();
		try {
			for (;;) {
				const step = t.settled ? 'stopped' : await Promise.race([it.next(), stopped]);
				if (step === 'stopped' || t.settled || t.error || t.cancelled) {
					void Promise.resolve(it.return?.()).catch(() => {});
					break;
				}
				if (step.done) break;
				const chunk = step.value;
				const buf = typeof chunk === 'string'
					? Buffer.from(chunk, 'utf8')
					: Buffer.isBuffer(chunk)
					? chunk
					: Buffer.from(
						(chunk as Uint8Array).buffer,
						(chunk as Uint8Array).byteOffset,
						(chunk as Uint8Array).byteLength,
					);
				if (buf.length === 0) continue;
				if (!open) {
					w.start('d');
					open = true;
				}
				w.bytes(buf);
				if (w.mark() >= CHUNK) await flush();
			}
			if (t.settled || t.error || t.cancelled) {
				w.reset();
				open = false;
				w.start('f');
				w.cstr('COPY aborted by client');
				w.end();
			} else {
				if (open) {
					w.end();
					open = false;
				}
				w.start('c');
				w.end();
			} // CopyDone (after closing a pending frame)
			await flush();
		} catch (e) {
			// the source threw or the socket died mid-copy: end copy mode; the server answers with an
			// ErrorResponse quoting the reason, which settles the task through the normal error path
			void Promise.resolve(it.return?.()).catch(() => {});
			try {
				this.socket?.write(W.copyFail(`COPY aborted: ${e instanceof Error ? e.message : String(e)}`));
			} catch { /* socket gone; the task settles via the socket-down path */ }
		}
	}

	// Direct socket write with drain backpressure — COPY payloads bypass the outbuf batching.
	private writeRaw(bytes: Buffer): Promise<void> {
		const s = this.socket;
		if (!s) return Promise.reject(markConnectionLost(new Error('connection is closed')));
		if (s.write(bytes)) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const ok = (): void => {
				cleanup();
				resolve();
			};
			const bad = (e?: unknown): void => {
				cleanup();
				reject(e instanceof Error ? e : new Error('socket closed during COPY'));
			};
			const cleanup = (): void => {
				s.off('drain', ok);
				s.off('close', bad);
				s.off('error', bad);
			};
			s.once('drain', ok);
			s.once('close', bad);
			s.once('error', bad);
		});
	}

	// Flush the accumulated outbound batch as one socket write. The buffer is copied (Node may retain the
	// reference under backpressure) so the reusable Writer can be reset and refilled immediately.
	private flushWrites(): void {
		if (this.outbuf.mark() === 0) return;
		const bytes = Buffer.from(this.outbuf.slice());
		this.outbuf.reset();
		this._flushes++;
		// Nothing sent earlier is still awaiting its response, so this write waits a full round trip.
		if (this.inflight.length <= this.unflushed) this._roundTrips++;
		this.unflushed = 0;
		const s = this.socket;
		if (s && !s.write(bytes) && !this.writeBackedUp) {
			// Write buffer full: its size reflects the transport + bandwidth-delay product, so this is where we learn
			// the pipe is as deep as the link can absorb. Pause dispatching new tasks until 'drain'; the count cap
			// (pipelineDepth) still bounds pending-response memory as a ceiling. Mirrors writeRaw's drain handling.
			this.writeBackedUp = true;
			const resume = (): void => {
				off();
				if (this.writeBackedUp) {
					this.writeBackedUp = false;
					this.processQueue();
				}
			};
			const stop = (): void => {
				off();
				this.writeBackedUp = false;
			}; // socket died: socketDown() tears down; just clear the gate
			const off = (): void => {
				s.off('drain', resume);
				s.off('close', stop);
				s.off('error', stop);
			};
			s.once('drain', resume);
			s.once('close', stop);
			s.once('error', stop);
		}
	}

	private startTask(t: Task): void {
		// Serialize into the shared outbound batch. Param/SQL encoding can throw (e.g. NUL bytes); we snapshot
		// the batch offset first and rewind to it on a throw, so a bad task leaves earlier batched tasks intact
		// and can't wedge the queue. The task only joins `inflight` once it has valid bytes.
		if (t.perf) t.perf.tStart = performance.now(); // execution begins (queue wait ends here)
		const w = this.outbuf;
		const mark = w.mark();
		// Serialized after every sibling (FIFO), so by now each of them has either hit the wire or failed to.
		if (t.groupEnd && t.group!.failed) t.sql = t.group!.rollback; // a sibling never went out: don't commit the rest
		t.sharesSync = t.group?.oneSync === true && !t.groupEnd;
		let parsedName: string | undefined // this task wrote a NAMED Parse (recorded in parseInflight only once the whole task serialized)
		;
		let parseSkipped = false; // named, and an identical Parse is already queued ahead in this pipeline
		let closesWritten: string[] | undefined; // pendingCloses this task carries: put back if its bytes are discarded
		try {
			if (t.copySource || t.copyOut) writeQuery(w, t.sql);
			// COPY: simple 'Q' (cleanest copy state machine); 'G' pumps the source, 'd' feeds copyTo
			else { // ---- everything below is the extended-protocol serialization ----
				if (!Array.isArray(t.params)) {
					throw paramsNotArrayError();
				}
				// statements dropped by valuesStatement(): closed on the server in front of this one. Nothing queued
				// uses them, and their names are not given out again
				if (this.pendingCloses.length !== 0) {
					for (const closed of this.pendingCloses) {
						writeClose(w, 'S', closed);
						this.prepared.delete(closed);
					}
					closesWritten = this.pendingCloses;
					this.pendingCloses = [];
				}
				const name = t.name ?? '';
				let reuse = false;
				let entry: PreparedEntry | undefined;
				if (t.name) {
					const cached = this.prepared.get(t.name);
					if (cached && cached.sql === t.sql) {
						reuse = true;
						entry = cached;
						t.fields = cached.fields;
						if (t._typed) {
							// shape / queryTyped: the caller already chose per-column formats in query(). A shape's mapper
							// follows the statement's real column types, here from the cached fields. A shape of another
							// width rejects here, before its Bind is written (startTask's catch)
							if (t._plan) {
								checkShapeWidth(t._plan.cols.length, cached.fields, fieldName);
								this.applyShape(t, cached.fields);
							}
						} else if (t.binary && (t.mode === 'array' || t.mode === 'object')) {
							// { binary: true }: all binary (mapper slot on the statement entry)
							const m = cached.binary ??= this.statementMappers(
								cached.fields.map((f) => ({ name: f.name, oid: f.dataTypeOid, format: 'binary' as const })),
							);
							t.mapper = m[t.mode] ??= this.rowMappers.forCols(m.cols, t.mode);
							if (t.debug) t._debugCols = m.cols;
						} else if (t.mode === 'array' || t.mode === 'object') {
							// Plain query (no shape), 2nd+ execution: the result OIDs are now known from the first roundtrip's
							// RowDescription, so request BINARY for the bench-fast types (same decoded value as text, smaller +
							// faster). The first execution went out text. resolveCols honors temporal:'string'.
							// Mapper slot on the statement entry: built on the first reuse, a property read after that.
							const m = cached.reuse ??= this.statementMappers(
								cached.fields.map((f) => (this.cfg.reuseBinaryOids.has(f.dataTypeOid)
									? { name: f.name, oid: f.dataTypeOid, format: 'binary' as const }
									: { name: f.name, oid: f.dataTypeOid })
								),
							);
							t.mapper = m[t.mode] ??= this.rowMappers.forCols(m.cols, t.mode);
							t.resultFormat = m.resultFormat;
							if (t.debug) t._debugCols = m.cols;
						} else if (t.binary) {
							this.assignMapper(
								t,
								cached.fields.map((f) => ({ name: f.name, oid: f.dataTypeOid, format: 'binary' as const })),
							); // buffer/raw: no mapper, debug columns only
						} else {
							this.assignMapper(t, cached.fields.map((f) => ({ name: f.name, oid: f.dataTypeOid }))); // buffer/raw: text bytes
						}
					} else if (cached) {
						writeClose(w, 'S', t.name);
						this.prepared.delete(t.name);
						t._repreparedSqlChanged = true;
					} // same name, different SQL -> deallocate + re-Parse
				}
				if (!reuse) {
					// a name invalidated by DDL still exists server-side (0A000) — deallocate it before re-Parsing, or
					// the Parse errors 42P05 "already exists". Close of an absent statement (26000 case) is a harmless no-op.
					if (t.name && this.staleStatements.has(t.name)) {
						writeClose(w, 'S', t.name);
						this.staleStatements.delete(t.name);
					}
					// A Parse for this exact (name, sql, declared types) is already queued ahead in this pipeline
					// (concurrent burst of first uses): DON'T Parse again — the server would 42P05 the duplicate. Still
					// Describe: the server processes the pipeline in order, so the statement exists by then, and the
					// response fills the cache.
					const myKey = parseKey(t);
					const inflightKey = t.name ? this.parseInflight.get(t.name) : undefined;
					if (t.name && inflightKey === myKey) parseSkipped = true;
					if (!t.name || inflightKey !== myKey) {
						if (t.name && inflightKey !== undefined) {
							writeClose(w, 'S', t.name);
							this.parseInflight.delete(t.name);
						} // same name, DIFFERENT sql/types still in flight
						const reparse = t.name ? this.reparses.get(t.name) : undefined;
						writeParse(w, name, reparse ? `/* drizzle-reparse:${reparse} */ ${t.sql}` : t.sql, t.paramTypes);
						if (t.name) parsedName = t.name;
					}
					writeDescribe(w, 'S', name);
					if (t.name) t._cacheName = t.name;
				}
				t._reused = reuse || parseSkipped; // Parse skipped: cached, or the same Parse is queued ahead
				if (t.info) t.info.prepared = t._reused;
				// Write-through params: values encode DIRECTLY into the outbound batch (no per-value Buffers or
				// wrapper objects). Fast types upgrade to BINARY via a compiled per-statement plan — the encode-side
				// mirror of reuseBinaryOids — from caller-declared paramTypes (first execution, unnamed too) or from
				// cached ParameterDescription OIDs on reuse. On reuse the SERVER-echoed OIDs win: they are the
				// statement's actual types, so a paramTypes drift across calls can never binary-misencode.
				let enc: ParamsEncoder = encodeValueInto;
				let planOids: readonly number[] | undefined // set to the plan's OIDs when `enc` is a binary plan -> JIT-eligible
				;
				if (this.cfg.binaryParams && !t.raw) { // rawParams: the caller chose the formats — no plan, no upgrade
					if (reuse && entry!.paramOids) {
						if (entry!.plan === undefined) entry!.plan = compileParamPlan(entry!.paramOids);
						if (entry!.plan) {
							enc = entry!.plan;
							planOids = entry!.paramOids;
						}
					} else if (t.paramTypes) {
						let plan = this.paramPlanCache.get(t.paramTypes);
						if (plan === undefined) {
							plan = compileParamPlan(t.paramTypes);
							this.paramPlanCache.set(t.paramTypes, plan);
						}
						if (plan) {
							enc = plan;
							planOids = t.paramTypes;
						}
					}
				}
				const rf = t.resultFormat ?? 0;
				if (t.raw) {
					writeBindRaw(w, '', name, t.raw.formats, t.raw.values, rf);
					writeExecute(w, '', 0);
					if (!t.sharesSync) writeSync(w);
				} // pre-encoded: verbatim into Bind
				else {
					const jitEnc = (this.jitEncode && planOids !== undefined && t.params.length === planOids.length)
						? this.jitFor(enc, name, planOids, rf)
						: null;
					if (jitEnc) {
						jitEnc(w, t.params); // whole Bind+Execute+Sync from the compiled encoder (one row body, looped for VALUES chunks)
						if (t.sharesSync) w.rewind(w.mark() - SYNC_BYTES);
					} else {
						writeBindWith(w, '', name, t.params, enc, rf);
						writeExecute(w, '', 0);
						if (!t.sharesSync) writeSync(w);
					}
				}
				if (parsedName) this.parseInflight.set(parsedName, parseKey(t));
			} // ---- end extended-protocol serialization ----
			if (t.perf) t.perf.sent = w.mark() - mark; // bytes this query contributed to the batch
		} catch (e) {
			w.rewind(mark); // discard this task's partial bytes; earlier batched tasks stay intact
			if (closesWritten) this.pendingCloses = closesWritten.concat(this.pendingCloses);
			if (t.group) t.group.failed = true; // its batch must not commit without it
			this.rejectTask(t, e as Error);
			return;
		}
		this.inflight.push(t);
		if (t.group) {
			t.group.sent = true;
			if (t.groupEnd && t.group.oneSync && t.group.recover !== undefined) this.syncHold = t.group;
		}
		if (this.inflight.length > this._maxInflight) this._maxInflight = this.inflight.length;
		this.unflushed++;
		if (t.timeout != null) {
			t.timer = setTimeout(
				() =>
					this.cancelTask(
						t,
						Object.assign(new Error(`query timed out after ${t.timeout}ms`), { code: 'QUERY_TIMEOUT' }),
					),
				t.timeout,
			);
		}
		t._wAt = performance.now(); // stamp send time for the always-on live RTT sample (reused as tWrite when instrumented)
		if (t.perf) {
			t.perf.tWrite = t._wAt;
			this.fireStart(t);
		} // query now in flight (the batch is flushed by processQueue)
	}

	// Arm an AbortSignal on a task. Returns true if the task was settled now: its signal was already
	// aborted, or it asks for a cancel that this connection cannot send.
	private armSignal(task: Task): boolean {
		if (!this.canCancel(task)) {
			task.settled = true;
			this.rejectTask(task, cancelNeedsPoolError());
			return true;
		}
		const sig = task.signal;
		if (!sig) return false;
		const settle = (r: Error) => {
			task.settled = true;
			this.rejectTask(task, r);
		};
		if (sig.aborted) {
			settle(abortReason(sig));
			return true;
		}
		const onAbort = () => this.cancelTask(task, abortReason(sig));
		sig.addEventListener('abort', onAbort, { once: true });
		task.signalCleanup = () => sig.removeEventListener('abort', onAbort);
		return false;
	}

	private get isPooled(): boolean {
		return pooledConnections.has(this);
	}

	// A CancelRequest needs the pool's connection settings; an abort that sends none works on any connection
	private canCancel(opts: { timeout?: number; signal?: AbortSignal; cancel?: boolean }): boolean {
		return this.isPooled || (opts.timeout == null && opts.signal === undefined) || opts.cancel === false;
	}

	// Cancel a task. One not sent yet is rejected now. One on the wire may have run already: with a cancel, it
	// settles with the server's answer (see finishTask), else the caller is rejected now and its result dropped.
	private cancelTask(task: Task, reason: Error): void {
		if (task.settled || task.abortReason) return;
		if (task.timer) clearTimeout(task.timer);
		const idx = this.inflight.indexOf(task);
		if (idx >= 0) {
			// A CancelRequest stops whatever the backend is running, so a statement behind the head is canceled once
			// it reaches the head. A task with `cancel: false` is never canceled on the server, and a stream's
			// consumer has stopped reading.
			const isAnswered = task.cancel !== false && !task.stream;
			if (isAnswered) task.abortReason = reason;
			else {
				task.settled = true;
				this.fireEnd(task, reason);
				this.rejectTask(task, reason);
			}
			if (task.copySource && isAnswered) { // CopyFail ends a COPY FROM STDIN, unless its CopyDone went out
				task.cancelled = true;
				task.stopCopy?.();
			}
			if (task.group?.oneSync) this.cancelGroup(task.group, reason, task.cancel !== false);
			else if (task.cancel === false) return;
			else if (idx === 0) this.cancelHead(task);
			else if (isAnswered) task.cancelAtHead = true;
		} else {
			task.settled = true;
			const i = this.queue.indexOf(task);
			if (i >= 0) this.queue.splice(i, 1);
			task.signalCleanup?.();
			this.rejectTask(task, reason);
			if (task.group?.oneSync) this.cancelGroup(task.group, reason, task.cancel !== false);
			else if (task.group) task.group.failed = true; // its batch must not commit without it
		}
	}

	// Send a CancelRequest for the head. A batch sharing one Sync ends as a whole, so its trailing statement holds
	// the fallback timer.
	private cancelHead(head: Task): void {
		// CopyFail ends a COPY FROM STDIN, and the server holds back a CancelRequest while it reads COPY data.
		if (!head.copySource) this.sendCancelRequest(head);
		const last = head.group?.oneSync ? head.group.tail ?? head : head;
		last.graceTimer = setTimeout(() => {
			try {
				this.socket?.destroy();
			} catch { /* */ }
		}, head.group?.cancelTimeout ?? head.cancelTimeout ?? this.cfg.cancelTimeout); // no answer: a dead network
	}

	// Abort a batch sharing one Sync: it can't commit any more. None of it on the wire: drop it all. Else a
	// CancelRequest stops whichever of its statements runs, and the server skips the rest; ahead of it are other
	// statements, which the cancel would stop instead, so it waits for the batch to reach the head.
	private cancelGroup(group: BatchGroup, reason: Error, serverCancel: boolean): void {
		group.failed = true; // a trailing statement not yet written rolls back
		if (group.canceled) return;
		group.canceled = true;
		if (!group.sent) {
			for (const t of group.tasks) {
				const i = this.queue.indexOf(t);
				if (i < 0) continue;
				this.queue.splice(i, 1);
				t.signalCleanup?.();
				if (!t.settled) {
					t.settled = true;
					this.rejectTask(t, reason);
				}
			}
			return;
		}
		if (!serverCancel || !this.isPooled) return;
		if (this.inflight[0]?.group === group) this.cancelHead(this.inflight[0]);
		else group.cancelAtHead = true;
	}

	// Out-of-band CancelRequest through the transport's cancel. Without one, the grace timer's socket.destroy() is the
	// fallback.
	private sendCancelRequest(head: Task): void {
		const key = this.backendKey;
		const cancel = this.cfg.transport?.cancel?.bind(this.cfg.transport);
		if (!key || !cancel) return;
		// Two cancels in flight cannot be told apart, so the connection is not reused after the second one.
		if (this.pendingCancel) this.isRetiring = true;
		const pending: PendingCancel = { head, isSkipped: false, isConfirmed: false, hasFailed: false };
		this.pendingCancel = pending;
		const { host, port, path, ssl, connectTimeout } = this.cfg;
		// A socket from a `socket` factory can lead to a proxy or a bastion host, so its peer is not the server.
		const address = this.cfg.socket ? undefined : (this.socket as { remoteAddress?: string } | null)?.remoteAddress;
		const target = { host, port, path, ssl, connectTimeout, ...(address ? { address } : {}) };
		const isQueryRunning = () => {
			pending.isSkipped = this.pendingCancel !== pending || pending.head === null;
			return !pending.isSkipped;
		};
		// A cancel that is still open after connectTimeout counts as failed, so the connection retires
		// instead of waiting for the OS to give up on the cancel socket.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error('cancel request timed out')), this.cfg.connectTimeout);
		});
		Promise.race([cancel(target, key, isQueryRunning), deadline]).finally(() => clearTimeout(timer)).then(
			() => {
				if (pending.isSkipped) return this.skipCancel(pending);
				pending.isConfirmed = true;
				if (this.pendingCancel === pending && !pending.head) this.resolveCanceledHead(pending);
			},
			() => {
				pending.hasFailed = true;
				if (this.pendingCancel === pending && !pending.head) this.resolveCanceledHead(pending);
			},
		);
	}

	/** Pending while a canceled query is still draining. Resolves when the connection is safe to reuse,
	 *  or when it was closed because a cancel request might still reach a later query. */
	get cancelSettled(): Promise<void> | undefined {
		if (!this.pendingCancel && !this.isRetiring) return undefined;
		if (!this.cancelDone) {
			let resolve!: () => void;
			const promise = new Promise<void>((r) => {
				resolve = r;
			});
			this.cancelDone = { promise, resolve };
		}
		return this.cancelDone.promise;
	}

	// Nothing was sent, so no later query can be stopped, and the connection is safe to reuse.
	private skipCancel(pending: PendingCancel): void {
		if (this.pendingCancel !== pending || this.isRetiring) return;
		if (this.lateCancel?.pending === pending) this.lateCancel = null;
		this.clearPendingCancel();
		this.processQueue();
	}

	private clearPendingCancel(): void {
		if (this.pendingCancel?.timer) clearTimeout(this.pendingCancel.timer);
		this.pendingCancel = null;
		this.isRetiring = false;
		const done = this.cancelDone;
		this.cancelDone = undefined;
		done?.resolve();
	}

	// The canceled head ended. If it ended with 57014, the cancel was used up. If the server already
	// closed the cancel connection, the backend got the signal while it was running the head or while
	// it was idle, and Postgres ignores a cancel that reaches a backend that waits for a command. A
	// pooler can close that connection before the backend gets the signal, so there it does not count.
	// Otherwise wait for that confirmation, and retire the connection if it does not come.
	private endCanceledHead(t: Task): void {
		const pending = this.pendingCancel!;
		pending.head = null;
		const isStopped = (t.error as PgError | undefined)?.code === '57014' || t.group?.stopped === true;
		if (!isStopped && this.inflight.length > 0) this.lateCancel = { pending, suspects: new Set(this.inflight) };
		if (this.isRetiring) return;
		if (isStopped) return this.clearPendingCancel();
		this.resolveCanceledHead(pending);
		if (this.pendingCancel === pending && !this.isRetiring) {
			pending.timer = setTimeout(() => {
				if (this.pendingCancel === pending) {
					this.isRetiring = true;
					this.processQueue();
				}
			}, Math.min(this.cfg.connectTimeout, 5000));
		}
	}

	private resolveCanceledHead(pending: PendingCancel): void {
		if (this.isRetiring) return;
		if (pending.hasFailed || (pending.isConfirmed && this.cfg.isBehindPooler)) {
			this.isRetiring = true;
			this.processQueue();
		} else if (pending.isConfirmed) {
			this.clearPendingCancel();
			this.processQueue();
		}
	}

	// A cancel request stops at most one query, so only the first 57014 among the suspects is marked.
	// A statement_timeout or a cancel from another session in the same window is marked too.
	private checkLateCancel(t: Task): void {
		const late = this.lateCancel!;
		late.suspects.delete(t);
		const err = t.error as PgError | undefined;
		if (err?.code === '57014' && !t.settled) {
			err.isLateCancel = true;
			err.hint =
				'A cancel request for an earlier query in the pipeline most likely reached the server after that query ended, and it stopped this query. The server rolled this query back, so it can run again.';
			late.suspects.clear();
			if (this.pendingCancel === late.pending && !this.isRetiring) this.clearPendingCancel();
		}
		if (late.suspects.size === 0) this.lateCancel = null;
	}

	private retire(): void {
		try {
			this.socket?.write(W.terminate());
		} catch { /* */ }
		this.onSocketDown(
			new Error(
				'@drizzle/postgres: the connection was closed because a cancel request could still stop a later query on it. Run the query again on a new connection.',
			),
		);
	}

	private finishTask(): void {
		const t = this.inflight.shift() ?? null; // the head completed (its ReadyForQuery arrived); the next in-flight becomes head
		if (!t) {
			this.processQueue();
			return;
		}
		if (this.syncHold !== null && t === this.syncHold.tail) this.syncHold = null;
		if (this.lateCancel?.suspects.has(t)) this.checkLateCancel(t);
		if (t === this.pendingCancel?.head) {
			// a cancel stops whichever statement of the batch runs: its outcome is known at the batch's end
			if (t.sharesSync) this.pendingCancel.head = t.group!.tail ?? null;
			else this.endCanceledHead(t);
		}
		const next = this.inflight[0];
		if (next?.group?.cancelAtHead) {
			next.group.cancelAtHead = false;
			this.cancelHead(next);
		} else if (next?.cancelAtHead) {
			next.cancelAtHead = false;
			this.cancelHead(next);
		}
		// This task wrote the burst's Parse but its cycle errored before the Describe response cached the name:
		// clear the in-flight marker (later first-uses must Parse again) and flag the name stale — if the Parse
		// itself DID succeed server-side, the next Parse would 42P05 without a Close first (Close of an absent
		// statement is a no-op, so over-flagging is harmless).
		if (t.error && t._cacheName && !this.prepared.has(t._cacheName)) {
			if (this.parseInflight.get(t._cacheName) === parseKey(t)) this.parseInflight.delete(t._cacheName);
			this.staleStatements.add(t._cacheName);
		}
		// A prepared statement invalidated by DDL — 0A000 "cached plan must not change result type" or 26000
		// "prepared statement does not exist" — is dropped from the cache and transparently RE-RUN once. Both
		// are raised before execution (no rows affected), so the retry is side-effect-safe. It Close+re-Parses
		// (staleStatements) and, for a plain query, goes back out TEXT since the new OIDs are unknown again.
		if (t.name && t.error) {
			const code = (t.error as PgError).code;
			if (code === '0A000' || code === '26000') {
				this.prepared.delete(t.name);
				this.staleStatements.add(t.name);
				if (code === '0A000' && this.cfg.isBehindPooler) {
					this.reparses.set(t.name, (this.reparses.get(t.name) ?? 0) + 1);
				}
				// NOT for queryTyped: the caller-declared mapper isn't rebuilt from the fresh RowDescription, so a
				// schema change would silently decode with the stale plan — surface instead. A { shape } query is
				// re-run: its mapper is settled against the fresh RowDescription (applyShape).
				// NOT inside a (now-aborted) transaction: the retry would only hit 25P02; surface the real 0A000.
				// NOT for 'wire': errors are DATA there (the E frame resolves in-band); a transparent re-run would
				// also reorder the response behind later pipeline entries. staleStatements above still self-heals
				// the statement for its next execution.
				if (
					!t.settled && !t.abortReason && !t.stream && (!t._typed || t._plan) && !t.wire && !t.group
					&& !this.inTransaction && (t._retries ?? 0) < 1
				) {
					t._retries = (t._retries ?? 0) + 1;
					(t._retryErrors ??= []).push(code);
					if (t.timer) clearTimeout(t.timer); // old timer cleared here; startTask re-arms a fresh one (else it leaks)
					if (t.graceTimer) clearTimeout(t.graceTimer);
					t.error = undefined;
					t.rows = [];
					t.command = undefined;
					t.rowCount = undefined;
					t.fields = undefined;
					t._debugCols = undefined;
					t._reused = undefined;
					t._paramOids = undefined;
					if (t.perf) t.perf.tFirst = undefined; // measure the retry's ttfb, not the failed attempt's error response
					// plain query: re-run as text; { binary: true } keeps all-binary, a shape keeps its own formats
					if (!t.binary && !t._typed) t.resultFormat = undefined;
					// Re-run at the BACK of the queue (not the front) — one uniform mechanic for gated AND pipelined
					// transport: under pipelining a front re-run can't preempt queries already in flight anyway, and
					// the failed attempt had no side effects (0A000/26000 fire pre-execution) so the later position is
					// correctness-safe. For the sequential-await case the queue is otherwise empty, so it's a no-op.
					this.queue.push(t);
					this.processQueue();
					return; // onQueryStart/End still fire exactly once
				}
			}
		}
		if (t.timer) clearTimeout(t.timer);
		if (t.graceTimer) clearTimeout(t.graceTimer);
		t.signalCleanup?.();
		// the cancel stopped the statement: it rejects with the abort's reason
		if (t.abortReason && (t.error as PgError | undefined)?.code === '57014') t.error = t.abortReason;
		if (!t.settled) { // a timed-out/aborted task was already settled by the caller
			// wire: a backend ErrorResponse is DATA (the E frame is in the array) — resolve. Anything that is
			// NOT a PgError has no frame on the wire (client-side failure) and falls through to the reject.
			if (t.wire && (!t.error || t.error instanceof PgError)) {
				if (t._wireBuf !== undefined) {
					t.wire.push(Buffer.from(t._wireBuf, t._wireStart!, t._wireEnd! - t._wireStart!));
					t._wireBuf = undefined;
				} // close the open span
				this.fireEnd(t, t.error);
				t.resolve?.(t.wire as never);
			} else if (t.error) {
				if (t.debug) (t.error as PgError & { debug?: QueryDebug }).debug = this.buildDebug(t);
				this.fireEnd(t, t.error);
				this.rejectTask(t, t.error);
			} else if (t.stream) {
				this.fireEnd(t);
				t.streamEnd?.({ command: t.command, rowCount: t.rowCount });
			} else {
				const m = this.fireEnd(t);
				const fields = t.fields ?? [];
				const res: QueryResult<never> = {
					rows: t.rows as never[],
					columns: fields.map((f) => f.name),
					rowCount: t.rowCount ?? null,
					command: t.command ?? null,
				};
				if (this.cfg.resultFields) (res as { [RESULT_FIELDS]?: Field[] })[RESULT_FIELDS] = fields;
				if (t.wantMetrics && m) res.metrics = m;
				if (t.debug) res.debug = this.buildDebug(t);
				t.resolve?.(res);
			}
		}
		this.processQueue();
	}

	// Settle (reject) the in-flight query and everything queued — the "every
	// terminal event settles, no hung promise" invariant. Shared by fatal() and end().
	private settlePending(e: Error): void {
		this.outbuf.reset(); // drop any batched-but-unflushed bytes
		this.unflushed = 0;
		this.parseInflight.clear(); // any recorded Parse may never have reached the wire
		this.lateCancel = null;
		this.syncHold = null;
		// Reject every in-flight query. Prefer an informative server error already received for one (e.g. a
		// FATAL 57P01 admin_shutdown that arrives just before the socket closes); the rest take the given error.
		while (this.inflight.length) {
			const t = this.inflight.shift()!;
			if (t.timer) clearTimeout(t.timer);
			if (t.graceTimer) clearTimeout(t.graceTimer);
			t.signalCleanup?.();
			if (!t.settled) {
				const reason = t.error ?? e;
				this.fireEnd(t, reason);
				this.rejectTask(t, reason);
			}
		}
		while (this.queue.length) {
			const t = this.queue.shift()!;
			t.signalCleanup?.();
			if (!t.settled) this.rejectTask(t, e);
		}
	}

	// reject only the queued (not-yet-sent) tasks; the in-flight one is handled separately
	private rejectQueue(err: Error): void {
		while (this.queue.length) {
			const t = this.queue.shift()!;
			this.rejectTask(t, err);
		}
	}

	// An establish attempt (initial connect or a reconnect try) failed.
	private failAttempt(err: Error): void {
		if (!this.connecting) return;
		this.connecting = false;
		clearTimeout(this.connTimer);
		try {
			this.connectAbort?.abort();
		} catch { /* */ } // tear down a pending transport socket (stalled handshake)
		this.connectAbort = undefined;
		const dead = this.socket;
		this.socket = null;
		try {
			dead?.destroy();
		} catch { /* */ }
		const rj = this.attemptReject;
		this.attemptResolve = this.attemptReject = undefined;
		rj?.(markConnectFailed(err));
	}

	// A socket died. During an attempt -> fail the attempt. On a live connection ->
	// reject the in-flight query (NEVER replay) and either reconnect or close.
	private onSocketDown(err: Error): void {
		if (this.state === 'closed') return;
		if (this.connecting) return this.failAttempt(err);
		this.clearPendingCancel();
		const dead = this.socket;
		this.socket = null; // claim the death; further events from `dead` are ignored
		try {
			dead?.destroy();
		} catch { /* */ }
		this.outbuf.reset(); // drop any batched-but-unflushed bytes
		this.unflushed = 0;
		this.syncHold = null;
		// Reject every in-flight query (NEVER replay). The head may carry a server error; the rest take `err`.
		while (this.inflight.length) {
			const t = this.inflight.shift()!;
			if (t.timer) clearTimeout(t.timer);
			if (t.graceTimer) clearTimeout(t.graceTimer);
			t.signalCleanup?.();
			if (!t.settled) {
				const reason = markConnectionLost(t.error ?? err);
				this.fireEnd(t, reason);
				this.rejectTask(t, reason);
			}
		}
		if (this.cfg.reconnect.enabled && !this.ended) {
			this.state = 'reconnecting';
			this.prepared.clear();
			this.staleStatements.clear();
			this.parseInflight.clear(); // server-side prepared statements are gone after a drop/restart
			this.pendingCloses.length = 0;
			void this.startReconnect(err);
		} else {
			this.state = 'closed';
			this.rejectQueue(markConnectionLost(err));
			this.endSession(err);
		}
	}

	// onDisconnect for the plugins, once for the onConnect: when the connection closes for good, with the error that
	// closed it, if any
	private endSession(error?: Error): void {
		if (!this.session) return;
		this.session = false;
		if (!this.instrumented) return;
		for (const pl of this.cfg.plugins) {
			try {
				pl.onDisconnect?.({ error, host: this.cfg.host, backendPid: this.sessionPid });
			} catch { /* */ }
		}
	}

	// Single connection's reconnect loop: backoff+jitter until ready, or give up on a fatal error.
	private async startReconnect(lastErr: Error): Promise<void> {
		const { base, max, maxRetries } = this.cfg.reconnect;
		const backendPid = this.sessionPid; // the backend whose connection was lost
		for (let attempt = 0;; attempt++) {
			if (this.ended || this.state === 'closed') return;
			if (maxRetries != null && attempt >= maxRetries) {
				this.state = 'closed';
				const error = markConnectionLost(new Error(`reconnect failed after ${attempt} attempts: ${lastErr.message}`));
				this.rejectQueue(error);
				this.endSession(error);
				return;
			}
			await sleep(Math.min(max, base * 2 ** attempt) * (0.5 + Math.random() * 0.5));
			if (this.ended || (this.state as string) === 'closed') return; // end() may have run during the backoff
			if (this.instrumented) {
				for (const pl of this.cfg.plugins) {
					try {
						pl.onReconnect?.({ attempt, error: lastErr, host: this.cfg.host, backendPid });
					} catch { /* */ }
				}
			}
			try {
				await this.establish();
				return;
			} // success -> ready() flips to 'ready' and drains the queue
			catch (e) {
				lastErr = e as Error;
				if (isFatalAuth(e)) {
					this.state = 'closed';
					this.rejectQueue(e as Error);
					this.endSession(e as Error);
					return;
				}
			}
		}
	}

	// ---- public query API ----
	// The overloads are the pool's too, with `{ pooled: true }`: declared alike, they keep `Pool | Connection` callable.
	// A shape (without an explicit non-object mode) decodes to objects — matches the runtime default. The shape overload
	// is generic over the shape's column names so editors autocomplete each value to the known type list.
	/** Build a LAZY statement with positional `$1…$n` params, as `pool.query()` does. It does NOT run until awaited,
	 *  `.execute()`d, or passed to `batch(...)` / `pipeline(...)`; awaited, it runs as `execute(...)` does. The row
	 *  type follows `mode`. */
	query<K extends string>(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<K, Config>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a `Pool | Connection` union keeps when the generic ones differ
	query(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<string, Config>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	query(sql: string, ...args: QueryArgs<ArrayQueryOptions<Config>>): LazyQuery<QueryResult<unknown[]>>;
	query(
		sql: string,
		...args: QueryArgsWith<ObjectQueryOptions<Config>>
	): LazyQuery<QueryResult<Record<string, unknown>>>;
	query(sql: string, ...args: QueryArgsWith<WireQueryOptions<Config>>): LazyQuery<Uint8Array[]>;
	query(sql: string, ...args: QueryArgsWith<BufferQueryOptions<Config>>): LazyQuery<QueryResult<(Buffer | null)[]>>;
	query(sql: string, ...args: QueryArgsWith<RawQueryOptions<Config>>): LazyQuery<QueryResult<Buffer>>;
	query(sql: string, ...args: QueryArgs<DecodedQueryOptions<Config>>): LazyQuery<QueryResult<unknown>>;
	query(sql: string, ...args: QueryArgs<AnyQueryOptions<Config>>): LazyQuery<AnyQueryResult>;
	// impl return is `any` ONLY to satisfy every overload (QueryResult<T> shapes + wire's Uint8Array[]);
	// all callers go through the typed overloads above.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	query(sql: string, params?: QueryParams | QueryOptions, opts?: QueryOptions): LazyQuery<any> {
		return new LazyQuery<any, QueryOptions>(this, sql, ...splitArgs(params, opts));
	}

	/** Run one statement NOW with positional `$1…$n` params — the eager sibling of `query()`: `conn.execute(...)` ≡
	 *  `conn.query(...).execute()`. Concurrent calls pipeline on this connection (see `pipeline`). Rejects with a
	 *  PgError when the server refuses the statement. The row type follows `mode`. */
	execute<K extends string>(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<K, Config>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a `Pool | Connection` union keeps when the generic ones differ
	execute(
		sql: string,
		...args: QueryArgsWith<ShapeQueryOptions<string, Config>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(sql: string, ...args: QueryArgs<ArrayQueryOptions<Config>>): Promise<QueryResult<unknown[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<ObjectQueryOptions<Config>>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(sql: string, ...args: QueryArgsWith<WireQueryOptions<Config>>): Promise<Uint8Array[]>;
	execute(sql: string, ...args: QueryArgsWith<BufferQueryOptions<Config>>): Promise<QueryResult<(Buffer | null)[]>>;
	execute(sql: string, ...args: QueryArgsWith<RawQueryOptions<Config>>): Promise<QueryResult<Buffer>>;
	execute(sql: string, ...args: QueryArgs<DecodedQueryOptions<Config>>): Promise<QueryResult<unknown>>;
	execute(sql: string, ...args: QueryArgs<AnyQueryOptions<Config>>): Promise<AnyQueryResult>;
	// impl return is `any` ONLY to satisfy every overload (QueryResult<T> shapes + wire's Uint8Array[]);
	// all callers go through the typed overloads above.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	execute(sql: string, paramsOrOptions?: QueryParams | QueryOptions, options?: QueryOptions): Promise<any> {
		let [params, opts] = splitArgs(paramsOrOptions, options);
		if (opts.snapshot) {
			if (!this.canCancel(opts)) return Promise.reject(cancelNeedsPoolError());
			// snapshot-pinned one-shot: BEGIN + SET SNAPSHOT + query + COMMIT fired back-to-back so
			// they PIPELINE (one round trip, contiguous in the dispatch queue). A failed query
			// aborts the tx, which turns the trailing COMMIT into a rollback — always cleaned up.
			if (this.inTransaction) {
				return Promise.reject(new Error('snapshot queries need a fresh transaction — use them outside begin()'));
			}
			const { snapshot, ...rest } = opts;
			const parts = [
				this.execute('begin isolation level repeatable read read only'),
				this.execute(setTransactionSnapshotSql(snapshot)),
				this.execute(sql, params, rest as never) as Promise<QueryResult<never>>,
				this.execute('commit'),
			] as const;
			return Promise.allSettled(parts).then((r) => {
				for (const s of r) if (s.status === 'rejected') throw s.reason; // first failure wins (SET before its 25P02 fallout)
				return (r[2] as PromiseFulfilledResult<QueryResult<never>>).value;
			});
		}
		const p = new Promise<QueryResult<never>>((resolve, reject) => {
			if (this.state === 'closed') return reject(markConnectionLost(new Error('connection is closed')));
			if (typeof sql !== 'string') {
				return reject(
					new TypeError(
						'@drizzle/postgres: sql must be a string',
					),
				);
			}
			let raw: RawParams | undefined;
			if (isRawParams(params)) {
				raw = params;
				params = [];
			} // pre-encoded Bind bytes: nothing to encode
			const task: Task = {
				sql,
				params: params as unknown[],
				raw,
				name: undefined,
				mode: resultMode(opts.mode, opts.shape),
				rows: [],
				resolve,
				reject,
				timeout: opts.timeout,
				signal: opts.signal,
				cancel: undefined,
				debug: undefined,
				paramTypes: undefined,
				group: this.batchGroup,
				groupEnd: this.batchTail,
				explicit: this.explicitPipeline,
			};
			if (task.group) {
				task.group.tasks.push(task);
				if (task.groupEnd) task.group.tail = task;
			}
			try {
				this.applyQueryOptions(task, opts, raw ? raw.values.length : (params as unknown[]).length);
			} catch (e) {
				return reject(e);
			}
			this.beginPerf(task, params, opts.metrics);
			if (this.armSignal(task)) return;
			this.queue.push(task);
			this.processQueue();
		});
		return opts.trace ? this.retraced(p) : p;
	}

	/** Applies the options `query()` and `stream()` share to `task`: the statement name (dropped when named statements
	 *  are off, as behind a transaction pooler), `cancel`, `debug`, the declared param types, and the decode plan of a
	 *  shape, `binary` or 'wire' mode. Throws what the options get wrong. */
	private applyQueryOptions(task: Task, opts: QueryOptions, nParams: number): void {
		task.name = this.cfg.prepare ? opts.name : undefined; // pooler-safe: never a server-side named prepared statement
		task.cancel = opts.cancel === false && (opts.signal !== undefined || opts.timeout != null) ? false : undefined;
		task.cancelTimeout = cancelTimeoutOf(opts.cancelTimeout);
		task.debug = opts.debug;
		task.paramTypes = declaredParamOids(opts.paramTypes, nParams);
		const mode = task.mode;
		if (mode === 'wire') {
			task.wire = []; // frames collect in handle(); resultFormat stays TEXT — remote clients decode by the T frame, which always claims text
		} else if (opts.shape) {
			// declared column shape: decode with the SAME cached jit/interpreted mapper as any query, and
			// request binary wire format for any column marked format:'binary'. (mode is array|object here.)
			// resolved once per shape object (identity); an inline shape is a new object each call -> resolved each call
			const shape = opts.shape;
			const plan = this.rowMappers.plan(
				shape,
				() => this.resolveCols(typeof shape === 'function' ? (shape.$cols as CodegenCol[]) : shapeCols(shape)),
			);
			task._plan = plan; // the mapper is settled against the real column types when they arrive ('T' or cached fields)
			if (plan.deferred) task._shapeCols = plan.cols; // 'unknown' cols: no mapper until then
			else if (mode === 'array' || mode === 'object') {
				task.mapper = this.rowMappers.planMapper(plan, mode);
				if (opts.debug) task._debugCols = plan.cols;
			} else this.assignMapper(task, plan.cols);
			task.resultFormat = plan.resultFormat; // shapeCols upgraded boost types ('unknown' is always text)
			task._typed = true;
		} else if (opts.binary) {
			// force BINARY for every column; the mapper is built binary from RowDescription OIDs in the 'T'
			// handler (a scalar resultFormat of 1 tells the server "all columns binary").
			task.binary = true;
			task.resultFormat = 1;
		}
	}

	/** Run a query whose result columns are declared upfront (name + wire OID + per-column format/target).
	 *  Requests the given wire formats from the server (binary for `format:'binary'` columns) and decodes
	 *  with a typed mapper — enabling the binary result format for supported types without a Describe round
	 *  trip. `columns` MUST match the SELECT's result columns (count + order). */
	queryTyped(
		sql: string,
		params: unknown[],
		columns: CodegenCol[],
		opts: {
			mode?: 'array' | 'object';
			metrics?: boolean | 'ms' | 'us';
			debug?: boolean;
			trace?: boolean;
		} & QueryCancelOptions<Config> = {},
	): Promise<QueryResult<unknown>> {
		const p = new Promise<QueryResult<never>>((resolve, reject) => {
			if (this.state === 'closed') return reject(markConnectionLost(new Error('connection is closed')));
			const mode = opts.mode ?? 'object';
			const plan = this.rowMappers.plan(columns, () => this.resolveCols(columns)); // cached by array identity
			const cols = plan.cols;
			const task: Task = {
				sql,
				params,
				mode,
				rows: [],
				resolve,
				reject,
				timeout: opts.timeout,
				signal: opts.signal,
				cancel: opts.cancel === false && (opts.signal !== undefined || opts.timeout != null) ? false : undefined,
				cancelTimeout: cancelTimeoutOf(opts.cancelTimeout),
				debug: opts.debug,
				mapper: this.rowMappers.planMapper(plan, mode),
				resultFormat: plan.resultFormat,
				_typed: true,
				explicit: this.explicitPipeline,
			};
			if (opts.debug) task._debugCols = cols;
			this.beginPerf(task, params, opts.metrics);
			if (this.armSignal(task)) return;
			this.queue.push(task);
			this.processQueue();
		});
		return opts.trace ? this.retraced(p) : p;
	}

	/** Batch-insert rows via `insert into t (…) select * from unnest($1::x[], …)` — ONE prepared
	 *  statement regardless of row count, params encoded as BINARY arrays from the first
	 *  execution (declared types), transaction-pooler safe. Rows are arrays (column order) or
	 *  records (keyed by column name). Large batches AUTO-CHUNK adaptively per batch (~1024
	 *  cells and <=~32KB per statement, row size sampled from the batch; explicit `chunk` wins)
	 *  (giant single unnest statements make the server materialize whole arrays first) — the
	 *  chunks pipeline on this connection and the call stays ATOMIC: it wraps itself in a
	 *  transaction unless one is already open. `atomic: false` flips to the WAL-friendly mode:
	 *  chunks run SEQUENTIALLY and each COMMITS on its own — incremental WAL flushes and short
	 *  transactions instead of one giant end-of-load flush; a failure stops at the chunk
	 *  boundary, keeps prior chunks, and the error carries `insertedRows`. `returning` rows
	 *  concatenate across chunks in input order. `chunk` overrides the chunk size; `metrics`
	 *  applies to unchunked calls.
	 *
	 *  `defaults: true` opts OUT of unnest into a multi-row VALUES insert so per-cell column
	 *  DEFAULTs can be requested: a cell that is `undefined` (or a missing object key) emits the
	 *  literal `DEFAULT` keyword (the server applies the column default — a constant, `now()`,
	 *  `nextval(…)`, anything), while an explicit `null` still inserts SQL NULL. (The unnest path
	 *  can't express this: it sends every column, so an undefined there becomes NULL and OVERRIDES
	 *  the default.) Trade-off: the statement text encodes the DEFAULT positions and the chunk size, so
	 *  there is no single immutable statement to prepare: a text goes out unnamed the first time and is
	 *  prepared under a name once it repeats, and the named ones of a connection are kept within a memory
	 *  budget, the least recently used closed on the server (see valuesStatement). Params go out text-encoded with server type inference (no declared OIDs); every other option
	 *  (chunking, atomic/WAL, returning, onProgress) behaves the same.
	 *
	 *  `onConflict` makes it an upsert: ` on conflict ${sql}` ends every chunk's statement, `sql` being for example
	 *  `("id") do update set "name" = excluded."name"`, where `$1`… are `onConflict.params` (the rows' params are
	 *  numbered after them). With `onConflict.key`, the conflict target's columns, rows that share a key are sent
	 *  once, the last of them where it stood: `do update` can't change one row twice in a statement, and upserting
	 *  the rows one by one would leave the last one's values. `rowCount` and `returning` are then those of the rows
	 *  sent. */
	bulkInsert(
		table: string,
		columns: Readonly<Record<string, PgType>>,
		rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
		opts: {
			returning?: string;
			onConflict?: BulkOnConflict;
			name?: string;
			chunk?: number;
			atomic?: OutsideTransaction<Config, boolean, true>;
			defaults?: boolean;
			metrics?: boolean | 'ms' | 'us';
			onProgress?: (p: BulkProgress) => void;
		} & CancelOptions<Config> = {},
	): Promise<QueryResult<unknown>> {
		const names = Object.keys(columns);
		if (names.length === 0) return Promise.reject(new Error('bulkInsert: columns must not be empty'));
		const conflict = opts.onConflict;
		if (conflict?.key?.length) {
			const at = conflict.key.map((k) => names.indexOf(k));
			const missing = conflict.key.find((_, i) => at[i] === -1);
			if (missing !== undefined) {
				return Promise.reject(new Error(`bulkInsert: onConflict key column "${missing}" is not in columns`));
			}
			rows = lastPerKey(rows, names, at);
		}
		const head = conflict?.params ?? [];
		const onConflict = conflict ? ` on conflict ${conflict.sql}` : '';
		if (opts.defaults) {
			// VALUES codegen: undefined cell -> literal DEFAULT, null -> SQL NULL, value -> $n param.
			const prefix = `insert into ${quoteTable(table)} (${names.map(quoteIdent).join(',')}) values `;
			const suffix = onConflict + (opts.returning ? ` returning ${opts.returning}` : '');
			const makeChunk = (start: number, end: number) => {
				const params: unknown[] = [...head];
				const tuples: string[] = new Array(end - start);
				for (let r = start; r < end; r++) {
					const row = rows[r]!;
					const isArr = Array.isArray(row);
					const cells: string[] = new Array(names.length);
					for (let c = 0; c < names.length; c++) {
						const v = isArr ? (row as readonly unknown[])[c] : (row as Record<string, unknown>)[names[c]!];
						if (v === undefined) cells[c] = 'DEFAULT';
						else {
							params.push(v);
							cells[c] = '$' + params.length;
						}
					}
					tuples[r - start] = '(' + cells.join(',') + ')';
				}
				const sql = prefix + tuples.join(',') + suffix;
				const statement = this.valuesStatement(sql);
				return { sql, params, name: statement?.name, oids: undefined, statement };
			};
			return this.runBulk('bulkInsert', names, rows, opts, 'insertedRows', makeChunk);
		}
		const key = 'I\u0000' + table + '\u0000' + names.join('\u0000') + '\u0000'
			+ names.map((n) => columns[n]).join('\u0000') + (opts.returning ? '\u0000' + opts.returning : '')
			+ (conflict ? '\u0000' + head.length + '\u0000' + onConflict : '');
		let meta = this.insertMeta.get(key);
		if (!meta) {
			const { casts, oids } = bulkCasts(names, columns, head.length);
			const sql =
				`insert into ${quoteTable(table)} (${names.map(quoteIdent).join(',')}) select * from unnest(${casts.join(',')})`
				+ onConflict + (opts.returning ? ` returning ${opts.returning}` : '');
			// the clause's params have no declared type: text, typed by the server from where they stand
			meta = { sql, oids: [...new Array<number>(head.length).fill(0), ...oids], name: '_im' + this.insertMeta.size };
			this.insertMeta.set(key, meta);
		}
		const m = meta;
		const input = rows;
		return this.runBulk(
			'bulkInsert',
			names,
			input,
			opts,
			'insertedRows',
			(start, end) => ({
				sql: m.sql,
				params: head.length ? [...head, ...pivotRows(names, input, start, end)] : pivotRows(names, input, start, end),
				name: opts.name ?? m.name,
				oids: m.oids,
			}),
		);
	}

	/**
	 * The server-side name a `bulkInsert({ defaults: true })` statement is sent under, if it gets one.
	 *
	 * The text of such a statement holds which cells are DEFAULT and how many rows the chunk has, so the number of
	 * distinct texts has no bound: rows that leave out different columns, or batches of different sizes, give a new
	 * text almost every call. A name for every text is a prepared statement for every text, kept by the server until
	 * the connection closes (measured: 387 MB of backend memory after 6,000 distinct 64-row statements). No names at
	 * all means the server parses a repeating statement every time, which is up to 1.9x slower. So:
	 * - a text is sent unnamed the first time it is seen, and named from the second time on: a text that never
	 *   repeats leaves nothing behind
	 * - the named statements of a connection stay within VALUES_NAMES_BUDGET of estimated server memory. When a
	 *   new one does not fit, the least recently used ones are dropped here and closed on the server (the Close
	 *   goes out in front of the next statement, in the same write)
	 * - a statement with an execution queued or in flight is never dropped: that execution may reach the server
	 *   after the Close would. If that leaves no room, the new text is sent unnamed
	 */
	private valuesStatement(sql: string): ValuesStatement | undefined {
		if (!this.cfg.prepare) return undefined; // names are never sent on this connection

		const known = this.valuesNames.get(sql);
		if (known) {
			// most recently used last
			this.valuesNames.delete(sql);
			this.valuesNames.set(sql, known);
			return known;
		}

		if (!this.valuesSeen.delete(sql)) {
			this.valuesSeen.add(sql);
			this.valuesSeenChars += sql.length;
			for (const oldest of this.valuesSeen) {
				if (this.valuesSeenChars <= VALUES_SEEN_CHARS) break;
				this.valuesSeen.delete(oldest);
				this.valuesSeenChars -= oldest.length;
			}
			return undefined;
		}
		this.valuesSeenChars -= sql.length;

		const cost = valuesStatementCost(sql);
		for (const [text, statement] of this.valuesNames) {
			if (this.valuesCost + cost <= VALUES_NAMES_BUDGET) break;
			if (statement.uses > 0) continue;
			this.valuesNames.delete(text);
			this.valuesCost -= statement.cost;
			this.pendingCloses.push(statement.name);
		}
		if (this.valuesCost + cost > VALUES_NAMES_BUDGET) return undefined;

		const statement: ValuesStatement = { name: '_iv' + this.valuesSeq++, cost, uses: 0 };
		this.valuesNames.set(sql, statement);
		this.valuesCost += cost;
		return statement;
	}

	/** Bulk-UPDATE rows matched by key column(s):
	 *  `update t set c = u.c, … from unnest($1::…[], …) u(cols…) where t.k = u.k`.
	 *  `columns` declares key + SET columns together (one record, like bulkInsert); `by` names
	 *  the key subset (string or array — composite keys allowed); the remaining columns are SET.
	 *  Same engine as bulkInsert: ONE immutable prepared statement, binary array params,
	 *  adaptive per-batch chunking, atomic by default; `atomic: false` = WAL-friendly per-chunk
	 *  commits (a failure keeps prior chunks; the error carries `updatedRows`). rowCount = rows
	 *  actually updated — keys that match nothing simply don't count. Caveats: a key appearing
	 *  TWICE in one call is indeterminate (Postgres silently picks one winner) — dedupe first;
	 *  NULL keys never match (SQL `=`); `returning` rows arrive in server order, not input order. */
	bulkUpdate(
		table: string,
		columns: Readonly<Record<string, PgType>>,
		rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
		opts: {
			by: string | readonly string[];
			returning?: string;
			name?: string;
			chunk?: number;
			atomic?: OutsideTransaction<Config, boolean, true>;
			metrics?: boolean | 'ms' | 'us';
			onProgress?: (p: BulkProgress) => void;
		} & CancelOptions<Config>,
	): Promise<QueryResult<unknown>> {
		const names = Object.keys(columns);
		if (names.length === 0) return Promise.reject(new Error('bulkUpdate: columns must not be empty'));
		const by = typeof opts.by === 'string' ? [opts.by] : [...(opts.by ?? [])];
		if (by.length === 0) return Promise.reject(new Error('bulkUpdate: `by` must name at least one key column'));
		for (const k of by) {
			if (!names.includes(k)) return Promise.reject(new Error(`bulkUpdate: \`by\` column "${k}" is not in columns`));
		}
		const set = names.filter((n) => !by.includes(n));
		if (set.length === 0) return Promise.reject(new Error('bulkUpdate: no SET columns (every column is in `by`)'));
		const key = 'U\u0000' + table + '\u0000' + names.join('\u0000') + '\u0000'
			+ names.map((n) => columns[n]).join('\u0000') + '\u0000' + by.join('\u0000')
			+ (opts.returning ? '\u0000' + opts.returning : '');
		let meta = this.insertMeta.get(key);
		if (!meta) {
			const { casts, oids } = bulkCasts(names, columns);
			// unnest columns get POSITIONAL aliases (_c0.._cn) so user SQL in `returning` (and the
			// SET/WHERE refs) can never be ambiguous against the real column names
			const pos = (c: string) => `_c${names.indexOf(c)}`;
			const sql = `update ${quoteTable(table)} _t set ${set.map((c) => `${quoteIdent(c)} = _u.${pos(c)}`).join(', ')}`
				+ ` from unnest(${casts.join(',')}) as _u(${names.map((n) => pos(n)).join(',')})`
				+ ` where ${by.map((k) => `_t.${quoteIdent(k)} = _u.${pos(k)}`).join(' and ')}`
				+ (opts.returning ? ` returning ${opts.returning}` : '');
			meta = { sql, oids, name: '_um' + this.insertMeta.size };
			this.insertMeta.set(key, meta);
		}
		const m = meta;
		return this.runBulk(
			'bulkUpdate',
			names,
			rows,
			opts,
			'updatedRows',
			(start, end) => ({
				sql: m.sql,
				params: pivotRows(names, rows, start, end),
				name: opts.name ?? m.name,
				oids: m.oids,
			}),
		);
	}

	// Shared chunked runner for bulkInsert/bulkUpdate. `makeChunk(start,end)` yields the SQL +
	// params + prepared-statement name (+ declared OIDs, if any) for one row range — the unnest
	// paths return a fixed SQL with column-pivoted params, the defaults path a VALUES statement.
	// Then: single statement / atomic pipelined tx / WAL-friendly sequential commits.
	private runBulk(
		label: string,
		names: readonly string[],
		rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
		opts: {
			chunk?: number;
			atomic?: boolean;
			metrics?: boolean | 'ms' | 'us';
			timeout?: number;
			signal?: AbortSignal;
			cancelTimeout?: number;
			onProgress?: (p: BulkProgress) => void;
		},
		errProp: 'insertedRows' | 'updatedRows',
		makeChunk: (
			start: number,
			end: number,
		) => {
			sql: string;
			params: unknown[];
			name: string | undefined;
			oids: readonly number[] | undefined;
			statement?: ValuesStatement;
		},
	): Promise<QueryResult<never>> {
		if (!this.canCancel(opts)) return Promise.reject(cancelNeedsPoolError());
		const t0 = performance.now();
		const onProgress = opts.onProgress;
		const track = onProgress ? { rows: 0, affected: 0, bytes: 0, chunk: 0 } : null;
		const report = (chunkRows: number, r: QueryResult<never>, chunks: number): void => {
			if (!track || !onProgress) return;
			track.rows += chunkRows;
			track.affected += r.rowCount ?? 0;
			track.bytes += r.metrics?.bytesSent ?? 0;
			track.chunk += 1;
			try {
				onProgress({
					rows: track.rows,
					totalRows: rows.length,
					affected: track.affected,
					bytes: track.bytes,
					elapsedMs: performance.now() - t0,
					chunk: track.chunk,
					chunks,
				});
			} catch { /* user callback errors never break the bulk op */ }
		};
		// run one [start,end) range: build its statement, execute it (declared OIDs -> binary plan
		// cache hit by identity; undefined -> text-encoded params with server type inference)
		const run = (
			start: number,
			end: number,
			metrics: boolean | 'ms' | 'us' | undefined,
		): Promise<QueryResult<never>> => {
			const c = makeChunk(start, end);
			const p = (this as Connection).execute(c.sql, c.params, {
				name: c.name,
				paramTypes: c.oids,
				timeout: opts.timeout,
				signal: opts.signal,
				cancelTimeout: opts.cancelTimeout,
				metrics,
			}) as Promise<QueryResult<never>>;
			const statement = c.statement;
			if (statement) {
				// held until this execution has settled: see valuesStatement()
				statement.uses++;
				const release = (): void => {
					statement.uses--;
				};
				p.then(release, release);
			}
			return p;
		};
		const chunkMetrics = onProgress ? ('us' as const) : undefined;
		const chunk = Math.max(1, opts.chunk ?? defaultChunk(names, rows)); // 64, bytes-capped for fat rows; explicit opts.chunk always wins
		if (rows.length <= chunk) {
			const p = run(0, rows.length, opts.metrics ?? chunkMetrics);
			return onProgress
				? p.then((r) => {
					report(rows.length, r, 1);
					return r;
				})
				: p;
		}
		const nChunks = Math.ceil(rows.length / chunk);
		if (opts.atomic === false) {
			// WAL-friendly mode: chunks run SEQUENTIALLY and each COMMITS on its own — incremental
			// WAL flushes + short transactions instead of one giant end-of-load flush. A failure
			// stops at the chunk boundary, keeps prior chunks, and the error carries insertedRows/updatedRows.
			if (this.inTransaction) {
				return Promise.reject(
					new Error(`${label}: atomic:false inside an open transaction has no effect — chunks could not commit`),
				);
			}
			return (async () => {
				const rs: QueryResult<never>[] = [];
				let done = 0;
				for (let i = 0; i < rows.length; i += chunk) {
					try {
						const hi = Math.min(i + chunk, rows.length);
						const r = await run(i, hi, chunkMetrics);
						rs.push(r);
						done += r.rowCount ?? 0;
						report(hi - i, r, nChunks);
					} catch (e) {
						throw Object.assign(e as Error, { [errProp]: done }); // chunks before this one are committed
					}
				}
				return mergeResults(rs);
			})();
		}
		// atomic (default): chunks PIPELINE inside ONE transaction (the caller's, or our own)
		const issueAll = (): Promise<QueryResult<never>>[] => {
			const ps: Promise<QueryResult<never>>[] = [];
			for (let i = 0; i < rows.length; i += chunk) {
				const hi = Math.min(i + chunk, rows.length);
				const p = run(i, hi, chunkMetrics);
				ps.push(
					onProgress
						? p.then((r) => {
							report(hi - i, r, nChunks);
							return r;
						})
						: p,
				); // FIFO resolution -> monotone progress
			}
			return ps;
		};
		// Our own transaction is a pipelinedTransaction: BEGIN, every chunk and COMMIT are queued in this one tick, so
		// statements that other callers pipeline on this connection meanwhile can't land inside it.
		return (this.inTransaction ? Promise.all(issueAll()) : this.pipelinedTransaction(undefined, issueAll)).then(
			mergeResults,
		);
	}

	/** COPY FROM STDIN. `sql` must be a `COPY … FROM STDIN` statement; `source` yields raw
	 *  COPY-format payload (text/csv/binary, matching the SQL) as strings or bytes — chunk
	 *  boundaries need not align with rows, and Node Readable streams / generators work as-is.
	 *  Runs SOLO on the connection (pipelined queries wait for it). Resolves with the server's
	 *  `COPY n` row count. For a rows-in-memory one-liner see copyMany(). Not on an in-process PGlite, which takes
	 *  no COPY data over its wire protocol. */
	copyFrom(
		sql: OnServer<Config, string>,
		source: CopySource,
		opts?: { metrics?: boolean | 'ms' | 'us' } & CancelOptions<Config>,
	): Promise<QueryResult<unknown>>;
	copyFrom(
		sql: string,
		source: CopySource,
		opts: { metrics?: boolean | 'ms' | 'us' } & CancelOptions<Config> = {},
	): Promise<QueryResult<unknown>> {
		return new Promise<QueryResult<never>>((resolve, reject) => {
			if (this.state === 'closed') return reject(markConnectionLost(new Error('connection is closed')));
			const task: Task = {
				sql,
				params: [],
				mode: 'array',
				rows: [],
				resolve,
				reject,
				timeout: opts.timeout,
				signal: opts.signal,
				cancelTimeout: cancelTimeoutOf(opts.cancelTimeout),
				copySource: source,
				group: this.batchGroup, // inside a pipelinedTransaction (chunked copyMany), as query() tags its tasks
			};
			this.beginPerf(task, [], opts.metrics);
			if (this.armSignal(task)) return;
			this.queue.push(task);
			this.processQueue();
		});
	}

	/** Bulk-load rows with COPY — the fastest insert path. Uses FORMAT BINARY when every column
	 *  type supports it (strict client-side typing; a mismatched value rejects with its row and
	 *  column named), else the universal text format (the server parses/validates each field).
	 *  COPY is all-or-nothing (one bad row aborts the whole load) and has no ON CONFLICT /
	 *  RETURNING — for those, COPY into a temp/unlogged table and `insert … select`.
	 *  `chunk` splits huge loads into one COPY statement per chunk (default: one COPY, which is
	 *  fastest); with `atomic: false` each chunk COMMITS on its own — the WAL-friendly mode for
	 *  very large loads (incremental WAL flushes, short transactions; a failure keeps prior
	 *  chunks and the error carries `insertedRows`), otherwise chunks share one transaction. Not on an in-process
	 *  PGlite, which takes no COPY data over its wire protocol. */
	copyMany(
		table: OnServer<Config, string>,
		columns: Readonly<Record<string, PgType>>,
		rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
		opts?: {
			format?: 'binary' | 'text';
			chunk?: number;
			atomic?: OutsideTransaction<Config, boolean, true>;
			metrics?: boolean | 'ms' | 'us';
			onProgress?: (p: BulkProgress) => void;
		} & CancelOptions<Config>,
	): Promise<QueryResult<unknown>>;
	copyMany(
		table: string,
		columns: Readonly<Record<string, PgType>>,
		rows: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[],
		opts: {
			format?: 'binary' | 'text';
			chunk?: number;
			atomic?: OutsideTransaction<Config, boolean, true>;
			metrics?: boolean | 'ms' | 'us';
			onProgress?: (p: BulkProgress) => void;
		} & CancelOptions<Config> = {},
	): Promise<QueryResult<unknown>> {
		const names = Object.keys(columns);
		if (names.length === 0) return Promise.reject(new Error('copyMany: columns must not be empty'));
		if (!this.canCancel(opts)) return Promise.reject(cancelNeedsPoolError());
		let oids: number[];
		try {
			oids = names.map((n) => paramTypeOid(columns[n]!));
		} catch (e) {
			return Promise.reject(e as Error);
		} // also validates aliases
		const format = opts.format ?? (copyBinarySupported(oids) ? 'binary' : 'text');
		const sql = `copy ${quoteTable(table)} (${names.map(quoteIdent).join(',')}) from stdin${
			format === 'binary' ? ' (format binary)' : ''
		}`;
		const enc = (part: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[]) =>
			format === 'binary' ? copyRowsBinary(oids, names, part) : copyRowsText(names, part);
		const t0 = performance.now();
		const onProgress = opts.onProgress;
		const cOpts = {
			metrics: onProgress ? ('us' as const) : opts.metrics,
			timeout: opts.timeout,
			signal: opts.signal,
			cancelTimeout: opts.cancelTimeout,
		};
		const track = onProgress ? { rows: 0, bytes: 0, chunk: 0 } : null;
		const report = (chunkRows: number, r: QueryResult<unknown>, chunks: number): void => {
			if (!track || !onProgress) return;
			track.rows += chunkRows;
			track.bytes += r.metrics?.bytesSent ?? 0;
			track.chunk += 1;
			try {
				onProgress({
					rows: track.rows,
					totalRows: rows.length,
					affected: track.rows,
					bytes: track.bytes,
					elapsedMs: performance.now() - t0,
					chunk: track.chunk,
					chunks,
				});
			} catch { /* user callback errors never break the copy */ }
		};
		const chunk = opts.chunk ?? 0; // default: ONE COPY statement (optimal throughput at every scale)
		if (chunk <= 0 || rows.length <= chunk) {
			const p = (this as Connection).copyFrom(sql, enc(rows), cOpts);
			return onProgress
				? p.then((r) => {
					report(rows.length, r, 1);
					return r;
				})
				: p;
		}
		const nChunks = Math.ceil(rows.length / chunk);
		// a chunk's COPY payload, encoded when its COPY runs, not when it is queued
		const lazy = (part: typeof rows): CopySource => ({ [Symbol.iterator]: () => enc(part)[Symbol.iterator]() });
		// Chunked COPY: one COPY statement per chunk, SEQUENTIAL (COPY runs solo anyway).
		const runSeq = async (): Promise<QueryResult<unknown>> => {
			const rs: QueryResult<unknown>[] = [];
			let inserted = 0;
			for (let i = 0; i < rows.length; i += chunk) {
				try {
					const part = rows.slice(i, i + chunk);
					const r = await (this as Connection).copyFrom(sql, enc(part), cOpts);
					rs.push(r);
					inserted += r.rowCount ?? 0;
					report(part.length, r, nChunks);
				} catch (e) {
					if (opts.atomic === false) throw Object.assign(e as Error, { insertedRows: inserted }); // committed chunks stay
					throw e; // atomic: the wrapping transaction rolls everything back
				}
			}
			return mergeResults(rs);
		};
		if (opts.atomic === false) {
			// WAL-friendly mode: each COPY commits on its own — incremental WAL flushes, short
			// transactions, and a failure keeps prior chunks (error carries insertedRows).
			if (this.inTransaction) {
				return Promise.reject(
					new Error('copyMany: atomic:false inside an open transaction has no effect — chunks could not commit'),
				);
			}
			return runSeq();
		}
		if (this.inTransaction) return runSeq();
		// Our own transaction is a pipelinedTransaction, as in runBulk: every chunk's COPY is queued in this one tick,
		// between BEGIN and COMMIT, so statements that other callers pipeline on this connection can't land inside it.
		return this.pipelinedTransaction(undefined, (conn) => {
			const ps: Promise<QueryResult<unknown>>[] = [];
			for (let i = 0; i < rows.length; i += chunk) {
				const part = rows.slice(i, i + chunk);
				const p = (conn as Connection).copyFrom(sql, lazy(part), cOpts);
				ps.push(
					onProgress
						? p.then((r) => {
							report(part.length, r, nChunks);
							return r;
						})
						: p,
				);
			}
			return ps;
		}).then(mergeResults);
	}

	/** Server-side cursor over a SELECT on THIS connection — created synchronously, opened
	 *  lazily on the first next(). Owns the connection's transaction while open (like begin()):
	 *  don't interleave other transactional work until it's closed/drained. Inside a transaction
	 *  of the connection it runs in a savepoint: closing it releases the savepoint, a failure rolls
	 *  back to it, and the transaction stays the caller's to commit. For a dedicated connection
	 *  per cursor, use pool.cursor(). */
	cursor<Row = Record<string, unknown>>(opts: Omit<CursorOptions, 'snapshot'> & SnapshotOption<Config>): Cursor<Row> {
		return new Cursor<Row>(async () => ({ conn: this, release: () => {} }), opts);
	}

	/** Run `fn` inside a transaction on THIS connection. Sends BEGIN (with optional isolation/mode options),
	 *  runs the callback with the transaction's connection (`tx`, whose calls reject once the callback has settled),
	 *  then COMMITs and resolves with the callback's return value — or ROLLBACKs and rethrows if it throws. A begin()
	 *  while already in a transaction nests via SAVEPOINT (partial rollback), which takes no transaction settings: it
	 *  rejects any. `transaction()` is an alias. Queries issued concurrently inside (e.g. Promise.all) pipeline on this
	 *  one connection. */
	begin<T>(fn: TxFn<T, Config>): Promise<T>;
	begin<T>(options: OutsideTransaction<Config, TxSettings<Config>>, fn: TxFn<T, Config>): Promise<T>;
	begin<T>(a: TxOptions | TxFn<T, Config>, b?: TxFn<T, Config>): Promise<T> {
		return typeof a === 'function' ? this.runTx(undefined, a) : this.runTx(a, b!);
	}
	transaction<T>(fn: TxFn<T, Config>): Promise<T>;
	transaction<T>(options: OutsideTransaction<Config, TxSettings<Config>>, fn: TxFn<T, Config>): Promise<T>;
	transaction<T>(a: TxOptions | TxFn<T, Config>, b?: TxFn<T, Config>): Promise<T> {
		return typeof a === 'function' ? this.runTx(undefined, a) : this.runTx(a, b!);
	}

	/** Run a set of lazy queries (`query(...)` of this connection or of a pool) and statements in object form
	 *  (`{ sql, params, ...options }`, which cost no lazy query) as ONE ATOMIC transaction, in ONE round
	 *  trip: BEGIN, the queries and COMMIT are pipelined back-to-back in a single socket write, ended by one Sync — or
	 *  the transaction rolls back and the call rejects if ANY fails (all-or-nothing). Results in input order. As
	 *  `pool.batch`, on this connection: `options` configure the transaction (isolation, readOnly, deferrable,
	 *  snapshot), with `metrics` on the results carry the batch's telemetry as `results.metrics`, and `timeout` and
	 *  `signal` abort it, as a query's do (see CallCancel). A query's own error carries `failedQueryIndex` (its
	 *  position in `queries`); an error from the snapshot import or COMMIT has none. Inside a transaction of this
	 *  connection, the batch runs in a savepoint, pipelined the same way: a failure rolls back only the batch, and the
	 *  transaction goes on. A savepoint takes no transaction settings or `metrics`. */
	batch<const Q extends readonly BatchQuery[]>(
		queries: Q,
		options: OutsideTransaction<
			Config,
			CallCancelOptions<Config, BatchSettings<Config> & { metrics: true | 'ms' | 'us' }>
		>,
	): Promise<BatchResults<Q> & { metrics: BatchMetrics }>;
	batch<const Q extends readonly BatchQuery[]>(
		queries: Q,
		options?: OutsideTransaction<
			Config,
			CallCancelOptions<Config, BatchSettings<Config>>,
			CallCancelOptions<Config>
		>,
	): Promise<BatchResults<Q> & { metrics?: BatchMetrics }>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `any`: no array relates to the overloads' mapped results
	batch(queries: readonly BatchQuery[], options?: BatchRunOptions): Promise<any> {
		return this._batch(queries, options, options?.metrics ? performance.now() : 0);
	}

	/** @internal `batch`, with `t0` the time the call started: `pool.batch` starts it before it acquires the
	 *  connection, so the acquire is part of the batch's telemetry. */
	async _batch(queries: readonly BatchQuery[], options: BatchRunOptions | undefined, t0: number): Promise<BatchResult> {
		const { timeout, signal: callSignal, cancel, cancelTimeout, ...settings } = options ?? {};
		const call = { timeout, signal: callSignal, cancel };
		if (!this.canCancel(call)) throw cancelNeedsPoolError();
		if (this.inTransaction) {
			if (hasSettings(settings)) {
				throw new Error(
					'batch inside a transaction runs in a savepoint, which takes no transaction settings or `metrics`: pass no options',
				);
			}
			// One at a time per level, as a nested transaction: the savepoint goes out with this call when none is before it
			return withTimeout(
				call,
				(signal) =>
					this.nested(() =>
						this.pipelinedSavepoint((c) => queries.map((q, i) => runIndexed(q, c, i)), {
							signal,
							cancel,
							cancelTimeout,
						})
					),
			);
		}
		const metrics = options?.metrics;
		if (!metrics) {
			return withTimeout(
				call,
				(signal) =>
					this.pipelinedTransaction(settings, (c) => queries.map((q, i) => runIndexed(q, c, i)), {
						signal,
						cancel,
						cancelTimeout,
					}),
			);
		}
		const acquired = performance.now();
		const before = this._wireCounters; // the batch holds this connection, so the difference is its own
		const results: BatchResult = await withTimeout(call, (signal) =>
			this.pipelinedTransaction(
				settings,
				(c) => queries.map((q, i) => runIndexed(q, c, i, metrics)),
				{ signal, cancel, cancelTimeout },
			));
		const after = this._wireCounters;
		results.metrics = batchMetrics(metrics, t0, acquired, performance.now(), results, {
			statements: queries.length + (options.snapshot == null ? 2 : 3),
			writes: after.writes - before.writes,
			roundTrips: after.roundTrips - before.roundTrips,
			backendPid: this.backendKey?.pid,
		});
		return results;
	}

	/** Pipeline a set of lazy queries (`query(...)` of this connection or of a pool) and statements in object form, as
	 *  `batch()` takes them, on this connection with NO
	 *  transaction: sent back-to-back (~1 round trip), each its OWN autocommit — a failure does NOT roll back the
	 *  others. Use `batch()` when you need all-or-nothing atomicity. Never rejects for a query error: waits for every
	 *  query and resolves with one `Promise.allSettled`-style entry per query, in input order. Pipelines even with
	 *  `pipeline: false`, which only covers independent queries. Behind a transaction pooler it sends one query per
	 *  round trip, since each is its own transaction. Not available inside a transaction, where the queries can't
	 *  commit on their own: it rejects there. `timeout` and `signal` abort each query, as a query's do (see
	 *  CallCancel): the entry of one that the cancel stopped, or that wasn't sent, rejects with the abort's reason. */
	pipeline<const Q extends readonly BatchQuery[]>(
		queries: OutsideTransaction<Config, Q>,
		options?: CallCancelOptions<Config>,
	): Promise<SettledResults<Q>>;
	pipeline(
		queries: readonly BatchQuery[],
		options?: CallCancel,
	): Promise<PromiseSettledResult<QueryResult<unknown>>[]> {
		if (this.inTransaction) {
			return Promise.reject(
				new Error(
					"pipeline is not available in transactions: it runs each query in its own autocommit, which a transaction can't do",
				),
			);
		}
		if (options !== undefined && !this.canCancel(options)) return Promise.reject(cancelNeedsPoolError());
		const { timeout, signal: callSignal, cancel, cancelTimeout } = options ?? {};
		return withTimeout({ timeout, signal: callSignal }, (signal) => {
			if (signal?.aborted) return Promise.reject(abortReason(signal)); // nothing was sent
			// each query takes the call's signal: one not sent yet is dropped, and one sent is canceled
			const defaults = signal === undefined ? undefined : { signal, cancel, cancelTimeout };
			return Promise.allSettled(
				this._pipelined(() =>
					queries.map((q) => runElement(q, this, undefined, defaults) as Promise<QueryResult<unknown>>)
				),
			);
		});
	}

	/** @internal The engine behind `batch`: a whole transaction in ONE round trip. BEGIN (built from
	 *  `options`, plus `set transaction snapshot` when one is given), every statement `issue` enqueues, and
	 *  COMMIT are dispatched back-to-back in the SAME tick, so under pipelining they leave in a single socket
	 *  write and settle on a single round trip — where begin() pays three (await BEGIN, run the body, await
	 *  COMMIT). Atomic exactly like begin(): a failing statement aborts the transaction, every statement behind
	 *  it fails with 25P02, and the trailing COMMIT becomes a ROLLBACK server-side — nothing is left open. A
	 *  statement that never reaches the wire (client-side encode failure, …) can't abort anything server-side,
	 *  so its group flips `failed` and the trailing COMMIT is serialized as ROLLBACK instead (see BatchGroup).
	 *  Rejects with the first rejection to fire: statements settle in wire order, so a 25P02 fallout never
	 *  masks the error that caused it, and a failed snapshot import or COMMIT (e.g. a deferred constraint)
	 *  surfaces as itself. Resolves with the statements' results, in order. `issue` MUST enqueue synchronously:
	 *  a statement issued after an `await` lands behind COMMIT, outside the transaction. The statements
	 *  pipeline at any depth, including `pipeline: false` and behind a transaction pooler (one transaction
	 *  keeps one backend).
	 *  Given `batch`, as `batch()` gives it, the statements share COMMIT's Sync, so a proxy that waits at each Sync
	 *  waits once: a failing statement makes the server skip the rest, COMMIT included, and a ROLLBACK goes out ahead
	 *  of anything queued. Its `signal` aborts the transaction, with a CancelRequest unless `cancel` is false.
	 *  Allocation-lean by design (batches are hot): no Promise.allSettled records or intermediate arrays — one
	 *  results array, one shared rejection handler, and one `then` per statement. */
	pipelinedTransaction<T>(
		options: BatchOptions | undefined,
		issue: (conn: Connection<Config>) => Promise<T>[],
		batch?: { signal?: AbortSignal | undefined; cancel?: boolean | undefined; cancelTimeout?: number | undefined },
	): Promise<T[]> {
		if (this.inTransaction) {
			return Promise.reject(new Error('batch needs a fresh transaction — the connection is already inside one'));
		}
		// One transaction, so its statements pipeline at any depth, even behind a transaction pooler: the
		// pooler keeps the same backend from BEGIN to COMMIT.
		let beginSql: string;
		try {
			beginSql = beginClause(options); // built first: a throw here must not leave the flag set
		} catch (e) {
			return Promise.reject(e);
		}
		const snapSql = options?.snapshot != null ? setTransactionSnapshotSql(options.snapshot) : null;
		return this.pipelinedGroup(beginSql, snapSql, issue, 'commit', 'rollback', batch);
	}

	/** A batch inside a transaction: SAVEPOINT, every statement `issue` enqueues and RELEASE SAVEPOINT dispatched
	 *  back-to-back as pipelinedTransaction() does, in ONE round trip — where a nested begin() pays three (await
	 *  SAVEPOINT, run the body, await RELEASE). On a failure, the RELEASE fails along with the statements behind the
	 *  error (25P02), and one more round trip rolls back to the savepoint and releases it: the transaction goes on,
	 *  as after a nested begin() that threw. */
	private async pipelinedSavepoint<T>(
		issue: (conn: Connection<Config>) => Promise<T>[],
		batch: GroupRun,
	): Promise<T[]> {
		const sp = `postgres_sp_${++this.spCounter}`;
		try {
			return await this.pipelinedGroup(
				`savepoint ${sp}`,
				null,
				issue,
				`release savepoint ${sp}`,
				`rollback to savepoint ${sp}`,
				batch,
			);
		} catch (e) {
			// Nothing of the batch may have reached the server, or all of it ran there
			const { group, tail } = batch;
			if (group === undefined || !group.sent) throw e;
			if (await tail!.then(() => group.tail?.sql === `release savepoint ${sp}`, () => false)) throw e;
			const live = this.state === 'ready' && !isConnectionLost(e);
			try {
				await this.execute(`rollback to savepoint ${sp}`);
				await this.execute(`release savepoint ${sp}`);
			} catch (rollbackError) {
				// `e` stays the error thrown; the failed rollback goes with it (see `rollbackError`)
				if (live) markRollbackFailed(e, rollbackError);
			}
			throw e;
		}
	}

	// `head` (and `snapSql`, when given), every statement `issue` enqueues and `tail` in the same tick: see
	// pipelinedTransaction(). `rollback` replaces `tail` when a statement never reached the wire. Given `batch`, they
	// share the tail's Sync.
	private pipelinedGroup<T>(
		head: string,
		snapSql: string | null,
		issue: (conn: Connection<Config>) => Promise<T>[],
		tailSql: string,
		rollback: string,
		batch?: GroupRun,
	): Promise<T[]> {
		const signal = batch?.signal;
		if (signal?.aborted) return Promise.reject(abortReason(signal));
		const group: BatchGroup = {
			failed: false,
			rollback,
			oneSync: batch !== undefined,
			// a skipped RELEASE SAVEPOINT leaves the transaction failed too, and pipelinedSavepoint rolls back to it
			recover: batch !== undefined && tailSql === 'commit' ? 'rollback' : undefined,
			tasks: [],
			sent: false,
			stopped: false,
			canceled: false,
			cancelAtHead: false,
			cancelTimeout: cancelTimeoutOf(batch?.cancelTimeout),
		};
		const wasExplicit = this.explicitPipeline;
		this.explicitPipeline = true;
		this.batchGroup = group; // query() tags every task issued from here on with the group …
		const begin = this.execute(head) as Promise<unknown>;
		const snap = snapSql !== null ? this.execute(snapSql) as Promise<unknown> : null;
		// Statements rejected before they are even queued (closed connection, bad params, pre-aborted signal)
		// leave no task behind to flip the group, so count what issue() actually got onto the queue.
		const before = this.queue.length + this.inflight.length;
		let body: Promise<T>[];
		let failed = false, firstError: unknown;
		try {
			body = issue(this);
		} catch (e) {
			body = NO_STATEMENTS;
			failed = true;
			firstError = e;
		}
		if (failed || this.queue.length + this.inflight.length - before !== body.length) group.failed = true;
		this.batchTail = true; // … and the next one as its trailing COMMIT (or RELEASE SAVEPOINT)
		const tail = this.execute(tailSql) as Promise<unknown>;
		if (batch !== undefined) {
			batch.group = group;
			batch.tail = tail;
		}
		this.batchGroup = null;
		this.batchTail = false;
		this.explicitPipeline = wasExplicit;

		const results = new Array<T>(body.length);
		return new Promise<T[]>((resolve, reject) => {
			let pending = body.length + (snap ? 3 : 2);
			let tailFailed = false, tailError: unknown;
			// Aborted once on the wire, with a cancel: the batch settles with the server's answer, rejecting with this
			// reason if the cancel stopped it
			let aborted: Error | undefined;
			const onAbort = (): void => {
				const reason = abortReason(signal!);
				const isAnswered = group.sent && batch!.cancel !== false;
				this.cancelGroup(group, reason, batch!.cancel !== false);
				if (isAnswered) aborted = reason;
				else reject(reason);
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			const done = (): void => {
				if (--pending !== 0) return;
				signal?.removeEventListener('abort', onAbort);
				// a trailing statement written after the abort rolls back
				if (aborted !== undefined && (group.stopped || group.tail?.sql === group.rollback)) {
					failed = true;
					firstError = aborted;
				}
				const error = failed ? firstError : tailFailed ? tailError : undefined;
				if (!failed && !tailFailed) resolve(results);
				// the batch's ROLLBACK goes first, so that the connection is out of the transaction once this rejects
				else if (group.recovery) void group.recovery.then(() => reject(error));
				else reject(error);
			};
			const onError = (e: unknown): void => {
				if (!failed) { // first to fire = earliest in wire order (an already-rejected statement fires first, as it should)
					failed = true;
					firstError = e;
				}
				done();
			};
			begin.then(done, onError);
			if (snap) snap.then(done, onError);
			for (let i = 0; i < body.length; i++) {
				body[i]!.then((v) => {
					results[i] = v;
					done();
				}, onError);
			}
			// The tail's error counts only when nothing before it failed: a RELEASE SAVEPOINT behind a failed statement
			// fails too (25P02), and it may fire before that statement's error, which callers' wrappers (the
			// `failedQueryIndex` tag) settle a hop later.
			tail.then(done, (e: unknown) => {
				tailFailed = true;
				tailError = e;
				done();
			});
		});
	}

	// Runs a transaction's or savepoint's callback as a level of its own, which its nested transactions queue in.
	private async runLevel<T>(fn: TxFn<T, Config>, root: boolean): Promise<T> {
		const level: TransactionLevel = { conn: this, open: true, tail: undefined };
		if (root) this.txRoot = level;
		// The callback's `tx`: this connection, whose calls fail once the callback has settled, as the connection then
		// runs other work. `query` and `cursor` run through `tx` when they run, so they fail then.
		const tx: TransactionConnection<Config> = new Proxy(this, {
			get: (conn, key) => {
				const value: unknown = Reflect.get(conn, key, conn);
				if (typeof value !== 'function') return value;
				if (key === 'query' || key === 'cursor') return (...args: unknown[]) => value.apply(tx, args);
				return (...args: unknown[]) => {
					if (level.open) return value.apply(conn, args);
					const error = new Error('@drizzle/postgres: the transaction has ended: `tx` runs no more statements');
					if (key === 'stream' || key === 'copyTo') throw error;
					return Promise.reject(error);
				};
			},
		});
		try {
			// a nested transaction that `fn` opens belongs to this level
			return await (transactionLevels ??= new AsyncLocalStorage()).run(level, () => fn(tx));
		} finally {
			level.open = false;
			if (root) this.txRoot = undefined;
		}
	}

	// nested: a SAVEPOINT, which takes no options (runTx rejects them): the outermost BEGIN set the tx's isolation and mode
	private async runSavepoint<T>(fn: TxFn<T, Config>): Promise<T> {
		const sp = `postgres_sp_${++this.spCounter}`;
		await this.execute(`savepoint ${sp}`);
		try {
			const r = await this.runLevel(fn, false);
			await this.execute(`release savepoint ${sp}`);
			return r;
		} catch (e) {
			// roll back to the savepoint (clears any aborted state) and release it; the outer tx continues.
			const live = this.state === 'ready' && !isConnectionLost(e);
			try {
				await this.execute(`rollback to savepoint ${sp}`);
				await this.execute(`release savepoint ${sp}`);
			} catch (rollbackError) {
				// `e` stays the error thrown; the failed rollback goes with it (see `rollbackError`)
				if (live) markRollbackFailed(e, rollbackError);
			}
			throw e;
		}
	}

	private runTx<T>(options: TxOptions | undefined, fn: TxFn<T, Config>): Promise<T> {
		if (!this.inTransaction) return this.runOuterTx(options, fn);
		if (hasSettings(options)) {
			return Promise.reject(
				new Error(
					'a nested transaction runs in a savepoint, which takes no transaction settings: pass no options',
				),
			);
		}
		return this.nested(() => this.runSavepoint(fn));
	}

	// Runs a savepoint (`run`) in the transaction level the call was made in, after the ones before it there.
	private nested<T>(run: () => Promise<T>): Promise<T> {
		// The level this call was made in: the calling code's, or the transaction's own for a caller outside any
		// callback of this connection (a transaction opened with a plain BEGIN, or a level that has ended).
		const here = transactionLevels?.getStore();
		const level = here !== undefined && here.conn === this && here.open
			? here
			: (this.txRoot ??= { conn: this, open: true, tail: undefined });
		// One at a time per level (see TransactionLevel). With none before it, the savepoint goes out with this call.
		const result = level.tail === undefined ? run() : level.tail.then(run);
		const tail = result.then(ignore, ignore);
		level.tail = tail;
		void tail.then(() => {
			if (level.tail === tail) level.tail = undefined;
		});
		return result;
	}

	private async runOuterTx<T>(options: TxOptions | undefined, fn: TxFn<T, Config>): Promise<T> {
		await this.execute(beginClause(options));
		let result: T;
		let commit: QueryResult<unknown[]>;
		try {
			if (typeof options === 'object' && options.snapshot != null) {
				await this.execute(setTransactionSnapshotSql(options.snapshot));
			}
			result = await this.runLevel(fn, true);
			commit = await this.execute('commit');
		} catch (e) {
			// COMMIT that failed already ended the tx server-side, so this ROLLBACK is a harmless no-op then;
			// otherwise it undoes the work. Either way rethrow the ORIGINAL error.
			const live = this.state === 'ready' && !isConnectionLost(e);
			try {
				await this.execute('rollback');
			} catch (rollbackError) {
				// release()/reconnect handles the connection. The failed rollback goes with `e` (see `rollbackError`),
				// unless the connection was already lost, when it can only fail.
				if (live) markRollbackFailed(e, rollbackError);
			}
			throw e;
		}
		// Postgres answers COMMIT of an aborted transaction with the ROLLBACK tag: a statement failed inside and the
		// callback caught its error. Nothing was saved, so don't resolve as if it had been.
		if (commit.command === 'ROLLBACK') {
			throw new Error(
				'COMMIT rolled back the transaction, because a statement in it failed earlier and its error was caught. Nothing in the transaction was saved.',
			);
		}
		return result;
	}

	// `trace`: run the query promise through an async wrapper so a rejection is re-thrown as a fresh error born
	// INSIDE the awaited chain — the runtime's async stack traces then splice in the caller's frames (a raw
	// reject from onData/a timer can't carry them). One extra async hop per query; rebuilds the error only on
	// failure. No built-in links an IO-callback rejection to its origin (verified: async stack traces cover only
	// await/then; AsyncLocalStorage can't attribute a shared socket listener; console.createTask is DevTools-only
	// and absent on Bun/Deno), so moving error creation into the await chain is the one portable way.
	private async retraced<T>(p: Promise<T>): Promise<T> {
		try {
			return await p;
		} catch (err) {
			if (!(err instanceof Error)) throw err;
			const fresh = new Error(err.message); // NEW error -> its stack is captured here, linked to the awaiting caller
			Object.setPrototypeOf(fresh, Object.getPrototypeOf(err) as object); // preserve PgError/AbortError instanceof
			Object.assign(fresh, err); // copy enumerable own props (code, severity, detail, debug, …); message/stack aren't enumerable
			fresh.name = err.name;
			const inner = (err.stack ?? '').split('\n').slice(1).join('\n'); // keep where it actually raised, as a tail
			if (inner && fresh.stack) fresh.stack += '\n    --- driver internals ---\n' + inner;
			throw fresh;
		}
	}

	/** Iterate a query's rows as they arrive (`for await (const row of conn.stream(sql))`), buffering at most about
	 *  `highWaterMark` rows before pausing the socket. Takes the query options that apply to rows as they arrive (see
	 *  StreamOptions); rows are arrays unless `mode` or a `shape` says objects. The stream runs alone on the
	 *  connection: other queries wait for it. Ending the loop early cancels the query on a pooled connection outside a
	 *  transaction; otherwise the rest of the result is read and dropped. */
	stream<Row = unknown[]>(
		sql: string,
		...args: QueryArgs<ConnectionStreamOptions<Config>, readonly unknown[]>
	): AsyncIterableIterator<Row>;
	stream<Row = unknown[]>(
		sql: string,
		paramsOrOptions?: readonly unknown[] | StreamOptions,
		options?: StreamOptions,
	): AsyncIterableIterator<Row> {
		const [params, opts] = splitArgs(paramsOrOptions, options);
		// oxlint-disable-next-line typescript/no-this-alias -- the iterator's own methods rebind `this`
		const self = this;
		const buf: Row[] = [];
		let waiting: { resolve: (r: IteratorResult<Row>) => void; reject: (e: Error) => void } | null = null;
		let done = false, err: Error | null = null, paused = false;
		const HWM = opts.highWaterMark ?? 200;
		// With a snapshot: BEGIN and SET TRANSACTION SNAPSHOT queue ahead of the stream and COMMIT behind it, as for
		// query(). A failure among them aborts the transaction, so the stream fails with 25P02: it reports theirs.
		// The stream ends once COMMIT has, so the loop's end leaves the connection out of the transaction.
		let before: Promise<unknown>[] = [];
		let after: Promise<unknown> | undefined;
		const report = (r: Error) => {
			err = r;
			if (waiting) {
				const w = waiting;
				waiting = null;
				w.reject(r);
			}
		};
		const finish = () => {
			done = true;
			if (waiting) {
				const w = waiting;
				waiting = null;
				w.resolve({ value: undefined, done: true });
			}
		};
		const fail = (e: Error) => {
			if (!before.length) return report(e);
			void Promise.allSettled(before).then((rs) => {
				const first = rs.find((r) => r.status === 'rejected');
				report(first ? (first.reason as Error) : e);
			});
		};
		const t: Task = {
			sql,
			params: params as unknown[],
			name: undefined,
			mode: resultMode(opts.mode, opts.shape),
			stream: true,
			rows: [],
			timeout: opts.timeout,
			signal: opts.signal,
			cancel: undefined,
			debug: undefined,
			paramTypes: undefined,
			onRow(row) {
				buf.push(row as Row);
				if (waiting) {
					const w = waiting;
					waiting = null;
					w.resolve({ value: buf.shift()!, done: false });
				} else if (buf.length > HWM && self.socket && !paused) {
					paused = true;
					self.socket.pause();
				}
			},
			streamEnd() {
				if (after) void after.then(finish, report);
				else finish();
			},
			streamError: fail,
		};
		try {
			if (this.state === 'closed') throw markConnectionLost(new Error('connection is closed'));
			this.applyQueryOptions(t, opts, params.length);
			if (opts.snapshot != null && this.inTransaction) {
				throw new Error('snapshot queries need a fresh transaction — use them outside begin()');
			}
		} catch (e) {
			err = e as Error;
		}
		if (!err) {
			if (opts.snapshot != null) {
				before = [
					this.execute('begin isolation level repeatable read read only'),
					this.execute(setTransactionSnapshotSql(opts.snapshot)),
				];
				for (const b of before) b.catch(() => {}); // reported through the stream
			}
			if (!this.armSignal(t)) {
				this.queue.push(t);
				this.processQueue();
			}
			if (opts.snapshot != null) {
				after = this.execute('commit'); // a ROLLBACK when anything above failed
				after.catch(() => {}); // a failed stream reports its own error
			}
		}
		const traced = (p: Promise<IteratorResult<Row>>) => (opts.trace ? this.retraced(p) : p);
		return {
			[Symbol.asyncIterator]() {
				return this;
			},
			next(): Promise<IteratorResult<Row>> {
				if (buf.length) {
					const v = buf.shift()!;
					if (paused && buf.length < HWM / 2) {
						paused = false;
						self.socket?.resume();
					}
					return Promise.resolve({ value: v, done: false });
				}
				if (err) return traced(Promise.reject(err));
				if (done) return Promise.resolve({ value: undefined, done: true });
				return traced(
					new Promise<IteratorResult<Row>>((resolve, reject) => {
						waiting = { resolve, reject };
					}),
				);
			},
			return(): Promise<IteratorResult<Row>> {
				t.cancelled = true;
				// A cancel inside a transaction would abort the transaction, and a single connection cannot cancel.
				// In both cases the rest is read and dropped.
				if (!done && !err && !self.inTransaction && self.isPooled) {
					self.cancelTask(t, Object.assign(new Error('stream closed early'), { name: 'AbortError' }));
				}
				if (paused) {
					paused = false;
					try {
						self.socket?.resume();
					} catch { /* */ }
				}
				return Promise.resolve({ value: undefined, done: true });
			},
		};
	}

	/** COPY … TO STDOUT as a RAW byte relay — the sending half of a direct copy pipe:
	 *
	 *      await target.copyFrom('copy t from stdin (format binary)',
	 *                            source.copyTo('copy t to stdout (format binary)'))
	 *
	 *  Chunks are opaque bytes with NO row/boundary alignment guarantee (copyFrom is equally
	 *  boundary-agnostic); nothing is decoded, so memory stays bounded regardless of table size.
	 *  Buffered bytes above `highWaterMark` (default 512KB) pause the socket where the transport
	 *  supports pause/resume (node does); `result` resolves with the final 'COPY n' tag. Runs SOLO
	 *  on the connection like copyFrom — `pool.copyTo` checks a connection out for it. On a pooled
	 *  connection, break/return() cancels the COPY like timeout/signal do (CancelRequest where the
	 *  transport has one, else the grace-timer teardown). On a single connection or inside a
	 *  transaction, it ends without a cancel. The driver drops the remaining frames while the server
	 *  finishes the copy. A single connection cannot cancel, and a cancel inside a transaction would
	 *  abort the transaction. COPY accepts no $n params — any dynamic values must be inlined with care. */
	copyTo(
		sql: string,
		opts: { highWaterMark?: number } & CancelOptions<Config> = {},
	): AsyncIterableIterator<Uint8Array> & { result: Promise<{ command: string | null; rowCount: number | null }> } {
		// oxlint-disable-next-line typescript/no-this-alias -- the iterator's own methods rebind `this`
		const self = this;
		let chunks: Buffer[] = [];
		let buffered = 0;
		let waiting: { resolve: (r: IteratorResult<Uint8Array>) => void; reject: (e: Error) => void } | null = null;
		let done = false, err: Error | null = null, paused = false;
		const HWM = opts.highWaterMark ?? 512 * 1024; // BYTES buffered before pausing the socket
		let resolveResult!: (v: { command: string | null; rowCount: number | null }) => void,
			rejectResult!: (e: Error) => void;
		const result = new Promise<{ command: string | null; rowCount: number | null }>((res, rej) => {
			resolveResult = res;
			rejectResult = rej;
		});
		result.catch(
			() => {
				/* branch, not a swallow: errors also surface via the iterator — this stops the mirror becoming an unhandled rejection */
			},
		);
		const resume = (): void => {
			if (paused) {
				paused = false;
				try {
					(self.socket as unknown as { resume?: () => void } | null)?.resume?.();
				} catch { /* */ }
			}
		};
		// every next() drains ALL buffered frames as one coalesced yield — text COPY sends one 'd' PER ROW,
		// so a yield-per-frame iterator would pay an await per row
		const drain = (): Uint8Array => {
			const v = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
			chunks = [];
			buffered = 0;
			resume();
			return v;
		};
		const t: Task = {
			sql,
			params: [],
			mode: 'array',
			rows: [],
			stream: true,
			copyOut: true,
			timeout: opts.timeout,
			signal: opts.signal,
			onCopyData(chunk) {
				if (waiting) {
					const w = waiting;
					waiting = null;
					w.resolve({ value: chunk, done: false });
					return;
				} // direct handoff — no buffering, no copy
				chunks.push(chunk);
				buffered += chunk.length;
				if (buffered > HWM && !paused && self.socket) {
					paused = true;
					try {
						(self.socket as unknown as { pause?: () => void }).pause?.();
					} catch { /* */ }
				}
			},
			streamEnd(s) {
				done = true;
				resolveResult({ command: s.command ?? null, rowCount: s.rowCount ?? null });
				if (waiting) {
					const w = waiting;
					waiting = null;
					w.resolve({ value: undefined as never, done: true });
				} // waiting implies no buffered chunks
			},
			streamError(e) {
				err = e;
				rejectResult(e);
				if (waiting) {
					const w = waiting;
					waiting = null;
					w.reject(e);
				}
			},
		};
		if (this.state === 'closed') {
			err = markConnectionLost(new Error('connection is closed'));
			rejectResult(err);
		} else if (!this.armSignal(t)) {
			this.queue.push(t);
			this.processQueue();
		}
		const it = {
			[Symbol.asyncIterator]() {
				return it;
			},
			next(): Promise<IteratorResult<Uint8Array>> {
				if (chunks.length) return Promise.resolve({ value: drain(), done: false });
				if (err) return Promise.reject(err);
				if (done) return Promise.resolve({ value: undefined as never, done: true });
				return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
					waiting = { resolve, reject };
				});
			},
			return(): Promise<IteratorResult<Uint8Array>> {
				const isRunning = !done && !err;
				t.cancelled = true;
				chunks = [];
				buffered = 0;
				resume();
				done = true; // later 'd' frames are dropped in handle()
				if (isRunning && !self.inTransaction && self.isPooled) {
					self.cancelTask(t, Object.assign(new Error('copy closed early'), { name: 'AbortError' }));
				}
				return Promise.resolve({ value: undefined as never, done: true });
			},
			result,
		};
		return it;
	}

	/** Close the connection: sends Terminate, rejects every queued and in-flight query, and stops a reconnect loop.
	 *  Idempotent. */
	async end(): Promise<void> {
		if (this.state === 'closed') return;
		this.ended = true; // stop any reconnect loop
		clearTimeout(this.connTimer);
		const e = new Error('connection ended (end() called)');
		try {
			this.socket?.write(W.terminate());
		} catch { /* */ }
		this.state = 'closed';
		if (this.connecting) {
			this.connecting = false;
			const rj = this.attemptReject;
			this.attemptResolve = this.attemptReject = undefined;
			rj?.(e);
		}
		this.settlePending(e); // never leave an in-flight or queued query hanging
		this.clearPendingCancel();
		this.endSession();
		// The 1s timer is a SAFETY NET for a socket whose end() callback never fires — it must be cleared on
		// the normal path, or every closed connection leaves a pending timer (Node lingers up to a second
		// before exiting; Deno's test sanitizer reports it as a leak).
		await new Promise<void>((r) => {
			let fin = false;
			let safety: ReturnType<typeof setTimeout> | undefined;
			const done = () => {
				if (fin) return;
				fin = true;
				if (safety !== undefined) clearTimeout(safety);
				r();
			};
			try {
				this.socket?.end(done);
			} catch {
				done();
			}
			if (!fin) safety = setTimeout(done, 1000); // end() may have called back synchronously
		});
		try {
			this.socket?.destroy();
		} catch { /* */ }
	}
}

addBrand(Connection, 'Connection');

/** Decoder map + row mapper cache. A pool builds one and hands it to every connection it opens, so a
 *  shape compiles once per pool. Never shared across pools/clients: they may point at different databases,
 *  where the same type (an extension type, enum, domain) has a different OID. */
export interface DecodeState {
	decoders: Map<number, Decoder>;
	rowMappers: RowMappers;
}

export function createDecodeState(config: ConnectConfig): DecodeState {
	const decoders = buildDecoders(config.types, config.jsonBigints);
	return { decoders, rowMappers: new RowMappers(config.decode, decoders) };
}

/** Creates a connection that a pool owns. Only such a connection cancels its queries. */
export function createPooledConnection(config: ConnectConfig, decode?: DecodeState): Connection<{ pooled: true }> {
	const conn = new Connection<{ pooled: true }>(config, decode);
	pooledConnections.add(conn);
	return conn;
}

// Assemble a batch's telemetry from its timings, its connection's counters and its queries' own metrics.
function batchMetrics(
	unit: true | 'ms' | 'us',
	t0: number,
	acquired: number,
	end: number,
	results: QueryResult<unknown>[],
	wire: { statements: number; writes: number; roundTrips: number; backendPid: number | undefined },
): BatchMetrics {
	// The same conversion as a query's metrics: 'us' multiplies float ms by 1000, 'ms' rounds, true keeps floats.
	const c = unit === 'us' ? (x: number) => Math.round(x * 1000) : unit === 'ms' ? Math.round : (x: number) => x;
	const queries: QueryMetrics[] = new Array(results.length);
	let parsed = 0, reused = 0, unnamed = 0;
	for (let i = 0; i < results.length; i++) {
		const m = results[i]!.metrics!;
		queries[i] = m;
		if (m.statementName === undefined) unnamed++;
		else if (m.prepared) reused++;
		else parsed++;
	}
	return {
		unit: unit === 'us' ? 'us' : 'ms',
		acquire: c(acquired - t0),
		total: c(end - t0),
		...wire,
		parsed,
		reused,
		unnamed,
		queries,
	};
}
