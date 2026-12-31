// Drizzle Postgres for AWS Aurora Serverless — the RDS Data API — `import { client, bind } from '@drizzle-team/postgres/aurora'`.
//
// The Data API is a stateless HTTPS+JSON service (NOT the Postgres wire protocol): one SigV4-signed POST
// per statement, DB credentials held server-side in Secrets Manager. This driver signs requests with a
// zero-dep WebCrypto SigV4 (src/sigv4.ts; override via config.sign) and reuses Drizzle Postgres's REAL compiled row
// mapper for decode — it converts each typed `Field` back to its PG text and feeds a synthetic wire
// DataRow to the shared row mappers (mapper.ts), so results decode identically to the socket driver (int8→BigInt,
// numeric→string, temporal→Date, bytea→Buffer, …). We force resultSetOptions longReturnType/decimalReturnType
// = STRING so int8/numeric arrive as exact text; arrays (and emulators like local-data-api, which ignore the
// option) still send bare JSON numbers, so a body carrying one is parsed with integers past 2^53 kept as their
// exact digits. Where the Data API's own formatting differs from PG's text output (BC years, fractional seconds,
// jsonb[]/bytea[] elements), the field is rewritten to PG's text before decoding.
//
// Params: the CALLER owns the SQL and its `:name`/`:pN` placeholders — we never rewrite it. Use `bind()`:
//   db.query('insert into t (a,b) values (:p1, :uid)', [ bind.bigint(10), bind.uuid(id, 'uid') ])
//
// Output shapes work here as on every other entry: `{ shape: { id: 'int4', tags: 'text[]' } }` takes the
// decode targets from YOUR declaration instead of the Data API's reported typeName — the only way to
// decode a type its metadata cannot name (enum/domain/composite arrive as their own typname).
// Interactive transactions work (begin/transaction) via a threaded transactionId. No streaming/cursors
// (1 MiB response cap), no COPY/LISTEN — Data API limitations. Array params: the Data API rejects native
// arrayValue parameters, so a raw JS array is sent as a PG '{…}' literal string. Array RESULTS arrive as
// typed arrayValue lists, NULL elements as JSON nulls.
import { addBrand } from './brand.ts';
import {
	bufferRow,
	type DataApiColumn,
	type DataApiField,
	dataApiRows,
	oidOfTypeName,
	parseDataApiBody,
} from './decode.ts';
import {
	bind,
	type BindType,
	type Bound,
	castDeclaredParams,
	setTransactionSnapshotSql,
	type SqlParameter,
	toParameters,
} from './encode.ts';
import { dataApiErrorFields, markRollbackFailed, PgError, rollbackError } from './errors.ts';
import { LazyQuery } from './lazy-query.ts';
import { installBuffer } from './mini-buffer.ts';
import {
	checkStatement,
	declaredParamOids,
	hasSettings,
	queryArgs,
	resultMode,
	splitArgs,
	transactionModes,
	withTimeout,
} from './query-args.ts';
import type { ShapeMapper } from './shape.ts';
import { type AwsCredentials, signRequest } from './sigv4.ts';
import type { ParamType, ShapeSpec } from './spec.ts';
import { endpointServer, ResultPlanner, transactionKeyword } from './stateless.ts';
import type {
	DecodeConfig,
	HttpAnyOptions,
	HttpArrayOptions,
	HttpBufferOptions,
	HttpObjectOptions,
	HttpRawOptions,
	HttpResultMode,
	HttpShapeOptions,
	QueryArgs,
	QueryArgsWith,
	QueryResult,
	ResultMode,
	TxOptions,
} from './types.ts';

const SERVICE = 'rds-data';
const RESULT_SET_OPTIONS = { longReturnType: 'STRING', decimalReturnType: 'STRING' } as const;

/** A positional `:pN` placeholder at `sql[i]`. */
function namedPlaceholder(sql: string, i: number): { length: number; index: number } | undefined {
	if (sql[i] !== ':' || sql[i + 1] !== 'p' || /[\w:]/.test(sql[i - 1] ?? '')) return undefined;
	const m = /^\d+(?![\w$])/.exec(sql.slice(i + 2, i + 14));
	return m ? { length: 2 + m[0].length, index: +m[0] - 1 } : undefined;
}

const firstKeyword = (sql: string): string | null => {
	const m = sql.match(/^[\s(]*([a-zA-Z]+)/);
	return m ? m[1]!.toUpperCase() : null;
};

// The statements whose command tag carries a row count; for the rest (DDL, SET, DO, an empty statement) the Data API
// reports 0 updated records where the server sent no count
const COUNTED = new Set([
	'INSERT',
	'UPDATE',
	'DELETE',
	'MERGE',
	'SELECT',
	'WITH',
	'VALUES',
	'TABLE',
	'MOVE',
	'FETCH',
	'COPY',
]);

export interface AuroraConfig extends DecodeConfig {
	/** Aurora cluster ARN. Required. */
	resourceArn: string;
	/** Secrets Manager secret ARN holding the DB credentials. Required. */
	secretArn: string;
	database?: string;
	/** AWS region. Defaults to the region parsed from resourceArn. */
	region?: string;
	/** AWS credentials. Defaults to AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN env vars. */
	credentials?: AwsCredentials;
	/** Override the endpoint URL. Defaults to https://rds-data.<region>.amazonaws.com. */
	endpoint?: string;
	/** Bring-your-own signer (e.g. an aws4fetch client or the AWS SDK) — returns the headers to send.
	 *  When set, the built-in WebCrypto SigV4 is bypassed. */
	sign?: (
		req: { method: string; url: string; body: string; headers: Record<string, string> },
	) => Record<string, string> | Promise<Record<string, string>>;
	/** Custom fetch (defaults to the global fetch). */
	fetch?: typeof fetch;
	/** How many times to retry a resuming (Aurora v2 wake-up) or throttled call. Default 5. */
	maxRetries?: number;
	/** Decode every column to its Postgres text (a string, or null for NULL): no number, Date, JSON or
	 *  array parsing. The Data API sends typed values rather than text; they are written back as Postgres
	 *  writes them (timestamps, arrays, bytea included), except floats, which are the JS number's text
	 *  (`1000000000000000` for `1e+15`). A column with a target from a shape keeps it. */
	textValues?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface AuroraQueryOptions {
	/** Row form: 'array' (default without a shape), 'object' (default with one), 'buffer' (each cell's raw bytes)
	 *  or 'raw' (each row as a DataRow body). */
	mode?: HttpResultMode;
	/** Decode with a declared column shape, as on the wire entries: positional (entry i describes column i),
	 *  `'unknown'` takes a column's type from the result, and it implies `mode: 'object'` unless `mode` says
	 *  otherwise. Decode targets come from the shape instead of the Data API's reported types. */
	shape?: ShapeSpec | ShapeMapper;
	/** Declared types of the positional `:pN` params (Drizzle Postgres aliases or raw OIDs of known types), as on
	 *  every entry. The Data API has no field for them, so each `:pN` is sent as `(:pN::type)`. */
	paramTypes?: readonly ParamType[];
	/** Abort the request after this many ms; it rejects with code QUERY_TIMEOUT. Aborting the request does not
	 *  cancel the statement on the server. */
	timeout?: number;
	/** Abort the request when this signal fires, as `timeout` does. */
	signal?: AbortSignal;
}
const ignore = (): void => {};

/** The request options of a query: what a query takes besides `mode` and `shape`. */
type AuroraBaseOptions = Omit<AuroraQueryOptions, 'mode' | 'shape'>;

/** Callback run inside begin()/transaction() with the transaction-scoped client. */
export type AuroraTxFn<T> = (tx: AuroraClient) => T | Promise<T>;

// Transaction control throws: Data API transactions are real but threaded via transactionId (begin(fn)), so a
// textual BEGIN/COMMIT either silently auto-commits per statement (outside begin()) or desyncs the threaded
// transaction (inside). runTx's own nesting uses SAVEPOINT / RELEASE / ROLLBACK TO and SET TRANSACTION, which the
// guard lets through (stateless.ts).

export class AuroraClient {
	private readonly resourceArn: string;
	private readonly secretArn: string;
	private readonly database?: string;
	// the cluster, secret and database every call names
	private readonly target: { resourceArn: string; secretArn: string; database?: string };
	private readonly region: string;
	/** The Data API endpoint the client calls. */
	readonly endpoint: string;
	private readonly server: { host: string; port: number; database?: string | undefined };

	/** @internal The Data API endpoint the client calls, read from its config: its host and port, and the database. */
	serverTarget(): { host: string; port: number; database?: string | undefined } {
		return this.server;
	}
	private readonly credentials?: AwsCredentials;
	private readonly signOverride?: AuroraConfig['sign'];
	private readonly fetchImpl: typeof fetch;
	private readonly maxRetries: number;
	private readonly results: ResultPlanner<DataApiColumn>; // column plans + row mappers, owned by this client
	private txId?: string; // set on a transaction-scoped clone
	// The transaction's savepoint counter, shared by its levels, so each savepoint has a name of its own
	private txShared?: { sp: number; ended: boolean };
	// This level of the transaction (the transaction itself, or a nested begin()'s savepoint): its nested begin() calls
	// queue on `tail`, one at a time, as on a wire connection (see TransactionLevel in connection.ts), and `failed`
	// records a statement of the level that the server rejected, which aborts the transaction (or the savepoint).
	private txLevel?: { tail: Promise<unknown> | undefined; failed: boolean };
	// Set on the client a callback gets, once the callback has settled: its statements reject from then on, as they
	// would run outside the transaction (with no transactionId) or in the level above
	private txEnded?: { ended: boolean };
	// Set once the transaction has ended: the statements of every level reject
	private get hasTxEnded(): boolean {
		return this.txEnded?.ended === true || this.txShared?.ended === true;
	}

	/** For API symmetry with the wire driver — a Data API client is always "ready" (no socket). */
	get state(): 'ready' {
		return 'ready';
	}
	/** True on the client a transaction callback (or `openTransaction()`) gets. */
	get inTransaction(): boolean {
		return this.txId != null;
	}

	constructor(config: AuroraConfig) {
		installBuffer(); // where Buffer is missing or lacks what the driver uses
		if (!config.resourceArn || !config.secretArn) {
			throw new Error('@drizzle-team/postgres/aurora: resourceArn and secretArn are required');
		}
		this.resourceArn = config.resourceArn;
		this.secretArn = config.secretArn;
		this.database = config.database;
		this.target = {
			resourceArn: this.resourceArn,
			secretArn: this.secretArn,
			...(this.database ? { database: this.database } : {}),
		};
		this.region = config.region ?? config.resourceArn.split(':')[3] ?? 'us-east-1';
		this.endpoint = config.endpoint ?? `https://rds-data.${this.region}.amazonaws.com`;
		this.server = {
			...endpointServer(this.endpoint, '@drizzle-team/postgres/aurora: endpoint'),
			database: this.database,
		};
		this.credentials = config.credentials ?? envCredentials();
		this.signOverride = config.sign;
		if (!this.credentials && !this.signOverride) {
			throw new Error(
				'@drizzle-team/postgres/aurora: no AWS credentials — pass { credentials } or set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or provide { sign }',
			);
		}
		const f = config.fetch ?? globalThis.fetch;
		if (!f) throw new Error('@drizzle-team/postgres/aurora: no fetch available — pass { fetch }');
		this.fetchImpl = f;
		this.maxRetries = config.maxRetries ?? 5;
		this.results = new ResultPlanner<DataApiColumn>(
			config,
			(c) => oidOfTypeName(c.typeName),
			(c) => c.label ?? c.name ?? '?',
		);
	}

	// ---- transport: sign + POST one Data API operation, with resume/throttle retry ----
	private async call<T = unknown>(op: string, body: object, signal?: AbortSignal): Promise<T> {
		const url = `${this.endpoint}/${op}`;
		const payload = JSON.stringify(body);
		for (let attempt = 0;; attempt++) {
			const headers = this.signOverride
				? await this.signOverride({
					method: 'POST',
					url,
					body: payload,
					headers: { 'Content-Type': 'application/json' },
				})
				: await signRequest({
					method: 'POST',
					url,
					body: payload,
					service: SERVICE,
					region: this.region,
					credentials: this.credentials!,
					headers: { 'Content-Type': 'application/json' },
				});
			const res = await this.fetchImpl(url, { method: 'POST', headers, body: payload, signal });
			if (res.ok) return parseDataApiBody(Buffer.from(await res.arrayBuffer())) as T;
			const errType = (res.headers.get('x-amzn-errortype') ?? '').split(':')[0] ?? '';
			let parsed: { message?: string } = {};
			try {
				parsed = ((await res.json()) as { message?: string } | null) ?? {};
			} catch { /* non-JSON */ }
			if (
				attempt < this.maxRetries
				&& (errType.includes('DatabaseResuming') || errType.includes('Throttling') || res.status === 429)
			) {
				await sleep(Math.min(5000, 200 * 2 ** attempt) * (0.5 + Math.random() * 0.5));
				continue;
			}
			const message = parsed.message ?? `${res.status} ${res.statusText}`;
			// A SQL/database error: real Aurora tags it via x-amzn-errortype (Database/BadRequest/Statement*Exception),
			// but some proxies/emulators leave that header empty and put the PG text in the body. Detect either and
			// map to PgError with the bare PG message and the SQLSTATE the service appends to it (errors.ts).
			const looksPg = /\bERROR:|Database error code|SQLSTATE/i.test(message);
			if (looksPg || errType.includes('Database') || errType.includes('BadRequest') || errType.includes('Statement')) {
				throw Object.assign(new PgError(dataApiErrorFields(message)), { awsErrorType: errType });
			}
			throw Object.assign(new Error(`@drizzle-team/postgres/aurora: ${errType || 'HTTP ' + res.status} — ${message}`), {
				code: errType,
			});
		}
	}

	private decodeResult(
		r: { columnMetadata?: DataApiColumn[]; records?: DataApiField[][]; numberOfRecordsUpdated?: number },
		sql: string,
		mode: ResultMode,
		shape?: ShapeSpec | ShapeMapper,
	): QueryResult<never> {
		const meta = r.columnMetadata;
		if (!meta || !r.records) { // DML with no result set
			this.results.checkNoColumns(shape);
			const command = firstKeyword(sql);
			const rowCount = command !== null && COUNTED.has(command) ? r.numberOfRecordsUpdated ?? null : null;
			return { rows: [], columns: [], rowCount, command };
		}
		// No RowDescription-style key: the Data API response arrives parsed
		const { mapper, columns } = this.results.plan(meta, shape, mode);
		const rows = dataApiRows(
			r.records,
			meta,
			columns.length,
			mapper ?? (mode === 'buffer' ? bufferRow : (b) => Buffer.from(b)),
		);
		return { rows: rows as never[], columns, rowCount: r.records.length, command: firstKeyword(sql) };
	}

	/** One SQL statement, as a lazy query: it runs via the Data API when awaited or `.execute()`d. `params` may mix raw
	 *  values and `bind()` markers. The row type follows `mode` and `shape`, as on the wire entries. */
	query<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions, K>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, AuroraQueryOptions>;
	// the same, not generic: the overload a union of clients keeps
	query(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, AuroraQueryOptions>;
	query(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown[]>, AuroraQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, AuroraQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<(Buffer | null)[]>, AuroraQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Buffer>, AuroraQueryOptions>;
	// options whose `mode` isn't known statically: rows typed `unknown`, as on the wire entries
	query(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<AuroraBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown>, AuroraQueryOptions>;
	query(
		sql: string,
		params?: readonly unknown[] | AuroraQueryOptions,
		opts?: AuroraQueryOptions,
	): LazyQuery<any, AuroraQueryOptions> {
		return new LazyQuery<any, AuroraQueryOptions>(this, sql, ...splitArgs(params, opts));
	}

	/** Run one SQL statement via the Data API now. `params` may mix raw values and `bind()` markers. The row type
	 *  follows `mode` and `shape`, as for `query()`. */
	execute<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions, K>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<(Buffer | null)[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Buffer>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<AuroraBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown>>;
	async execute(
		sql: string,
		params?: readonly unknown[] | AuroraQueryOptions,
		opts?: AuroraQueryOptions,
	): Promise<QueryResult<never>> {
		if (this.hasTxEnded) throw txEndedError();
		[params, opts] = splitArgs(params, opts);
		params = queryArgs(params);
		checkStatement(sql, params.length);
		const tx = transactionKeyword(sql);
		if (tx) {
			throw new Error(
				`@drizzle-team/postgres/aurora: "${tx}" bypasses the Data API's transaction threading — outside begin() each statement auto-commits (a textual BEGIN silently does nothing), and inside begin() it would desync the threaded transactionId; use begin(fn)/transaction(fn)`,
			);
		}
		const oids = declaredParamOids(opts.paramTypes, params.length);
		const body = {
			...this.target,
			sql: oids ? castDeclaredParams(sql, oids, namedPlaceholder) : sql,
			...(params.length ? { parameters: toParameters(params, oids) } : {}),
			includeResultMetadata: true,
			resultSetOptions: RESULT_SET_OPTIONS,
			...(this.txId ? { transactionId: this.txId } : {}),
		};
		const r = await this.failsLevel(withTimeout(opts, (signal) =>
			this.call<
				{ columnMetadata?: DataApiColumn[]; records?: DataApiField[][]; numberOfRecordsUpdated?: number }
			>('Execute', body, signal)));
		return this.decodeResult(r, sql, resultMode(opts.mode, opts.shape), opts.shape);
	}

	// A statement the server rejected aborts the transaction it ran in: the level it ran in records it, for commit.
	private async failsLevel<T>(p: Promise<T>): Promise<T> {
		try {
			return await p;
		} catch (e) {
			if (this.txLevel && e instanceof PgError) this.txLevel.failed = true;
			throw e;
		}
	}

	/** Bulk-execute ONE statement over many parameter sets (BatchExecuteStatement). For INSERT/UPDATE/DELETE —
	 *  it returns no result rows. Each set is a params array (raw values and/or `bind()`), like `query`. `timeout`
	 *  and `signal` abort the request, as a query's do. */
	async batch(
		sql: string,
		paramSets: unknown[][],
		opts: Pick<AuroraQueryOptions, 'timeout' | 'signal'> = {},
	): Promise<{ updateResults: Array<{ generatedFields: unknown[] }> }> {
		if (this.hasTxEnded) throw txEndedError();
		const sets = paramSets.map(queryArgs);
		checkStatement(sql, sets.reduce((n, set) => Math.max(n, set.length), 0));
		const tx = transactionKeyword(sql);
		if (tx) {
			throw new Error(
				`@drizzle-team/postgres/aurora: "${tx}" bypasses the Data API's transaction threading — use begin(fn)/transaction(fn)`,
			);
		}
		const body = {
			...this.target,
			sql,
			parameterSets: sets.map((set) => toParameters(set)),
			...(this.txId ? { transactionId: this.txId } : {}),
		};
		return this.failsLevel(withTimeout(opts, (signal) => this.call('BatchExecute', body, signal)));
	}

	/** Run `fn` inside a Data API transaction (BeginTransaction → threaded transactionId → Commit, or
	 *  Rollback + rethrow on error; a failed Rollback goes with the error, read by `rollbackError(error)`). A nested
	 *  begin() uses a SAVEPOINT, which takes no transaction settings: it rejects any. `transaction()` is an alias. */
	begin<T>(fn: AuroraTxFn<T>): Promise<T>;
	begin<T>(options: TxOptions, fn: AuroraTxFn<T>): Promise<T>;
	begin<T>(a: TxOptions | AuroraTxFn<T>, b?: AuroraTxFn<T>): Promise<T> {
		return typeof a === 'function' ? this.runTx(undefined, a) : this.runTx(a, b!);
	}
	transaction<T>(fn: AuroraTxFn<T>): Promise<T>;
	transaction<T>(options: TxOptions, fn: AuroraTxFn<T>): Promise<T>;
	transaction<T>(a: TxOptions | AuroraTxFn<T>, b?: AuroraTxFn<T>): Promise<T> {
		return typeof a === 'function' ? this.runTx(undefined, a) : this.runTx(a, b!);
	}

	private runTx<T>(options: TxOptions | undefined, fn: AuroraTxFn<T>): Promise<T> {
		if (this.hasTxEnded) return Promise.reject(txEndedError());
		if (!this.txId) return this.runOuterTx(options, fn);
		if (hasSettings(options)) {
			return Promise.reject(
				new Error('a nested transaction runs in a savepoint, which takes no transaction settings: pass no options'),
			);
		}
		// nested: a SAVEPOINT on the same transactionId, after the nested begin() calls made before it on this level
		const level = this.txLevel!;
		const result = level.tail === undefined ? this.runSavepoint(fn) : level.tail.then(() => this.runSavepoint(fn));
		const tail = result.then(ignore, ignore);
		level.tail = tail;
		void tail.then(() => {
			if (level.tail === tail) level.tail = undefined;
		});
		return result;
	}

	// A savepoint, its callback given a level of its own: the client its nested begin() calls queue on. The savepoint's
	// own statements go through a client of that level too, so a failed RELEASE doesn't mark the level above as failed.
	private async runSavepoint<T>(fn: AuroraTxFn<T>): Promise<T> {
		const sp = `postgres_sp_${++this.txShared!.sp}`;
		const level = { tail: undefined, failed: false };
		const own: AuroraClient = Object.create(this);
		own.txLevel = level;
		const inner: AuroraClient = Object.create(this);
		inner.txLevel = level;
		inner.txEnded = { ended: false };
		await own.execute(`savepoint ${sp}`);
		try {
			const r = await inner.runCallback(fn);
			await own.execute(`release savepoint ${sp}`);
			return r;
		} catch (e) {
			try {
				await own.execute(`rollback to savepoint ${sp}`);
				await own.execute(`release savepoint ${sp}`);
			} catch (failedRollback) {
				// `e` stays the error thrown; the failed rollback goes with it (see `rollbackError`)
				markRollbackFailed(e, failedRollback);
			}
			throw e;
		}
	}

	// Runs a transaction's or savepoint's callback on this client, whose statements reject once it has settled
	private async runCallback<T>(fn: AuroraTxFn<T>): Promise<T> {
		try {
			return await fn(this);
		} finally {
			this.txEnded!.ended = true;
		}
	}

	private async runOuterTx<T>(options: TxOptions | undefined, fn: AuroraTxFn<T>): Promise<T> {
		const set = options ? transactionModes(options, '@drizzle-team/postgres/aurora') : ''; // built first: a bad option must not open a transaction
		const tx = await this.openTransaction();
		try {
			if (set) await tx.execute('set transaction ' + set);
			if (typeof options === 'object' && options.snapshot != null) {
				await tx.execute(setTransactionSnapshotSql(options.snapshot));
			}
			const r = await tx.runCallback(fn);
			await tx.commitTransaction();
			return r;
		} catch (e) {
			try {
				await tx.rollbackTransaction();
			} catch (failedRollback) {
				// `e` stays the error thrown; the failed rollback goes with it (see `rollbackError`)
				markRollbackFailed(e, failedRollback);
			}
			throw e;
		}
	}

	/** Starts a Data API transaction (BeginTransaction) and returns a client whose statements run in it. End it with
	 *  `commitTransaction()` or `rollbackTransaction()` on that client. For a caller that owns the transaction's
	 *  boundaries, like the Effect entry; begin(fn) does both ends for you. */
	async openTransaction(): Promise<AuroraClient> {
		if (this.txId) {
			throw new Error('@drizzle-team/postgres/aurora: openTransaction() on a client that is already in one');
		}
		const { transactionId } = await this.call<{ transactionId: string }>('BeginTransaction', this.target);
		const tx: AuroraClient = Object.create(this);
		tx.txId = transactionId;
		tx.txShared = { sp: 0, ended: false };
		tx.txLevel = { tail: undefined, failed: false };
		tx.txEnded = { ended: false };
		return tx;
	}

	/** Commits the transaction of a client from `openTransaction()` (CommitTransaction). When a statement in it failed
	 *  and its error was caught, the transaction is aborted: this rolls it back and rejects, as COMMIT does on the wire
	 *  entries. */
	async commitTransaction(): Promise<void> {
		if (this.txLevel?.failed) {
			await this.endTransaction('RollbackTransaction');
			throw new Error(
				'COMMIT rolled back the transaction, because a statement in it failed earlier and its error was caught. Nothing in the transaction was saved.',
			);
		}
		await this.endTransaction('CommitTransaction');
	}

	/** Rolls back the transaction of a client from `openTransaction()` (RollbackTransaction). */
	async rollbackTransaction(): Promise<void> {
		await this.endTransaction('RollbackTransaction');
	}

	private async endTransaction(op: 'CommitTransaction' | 'RollbackTransaction'): Promise<void> {
		const transactionId = this.txId;
		if (!transactionId) throw new Error(`@drizzle-team/postgres/aurora: ${op} on a client that is in no transaction`);
		this.txShared!.ended = true;
		await this.call(op, { resourceArn: this.resourceArn, secretArn: this.secretArn, transactionId });
		this.txId = undefined;
	}

	/** No-op — the Data API holds no connection. Present for API symmetry. */
	async end(): Promise<void> {/* nothing to close */}
}

addBrand(AuroraClient, 'AuroraClient');

const txEndedError = (): Error =>
	new Error('@drizzle-team/postgres/aurora: the transaction has ended: `tx` runs no more statements');

function envCredentials(): AwsCredentials | undefined {
	const p = typeof process !== 'undefined' ? process.env : undefined;
	if (p && p.AWS_ACCESS_KEY_ID && p.AWS_SECRET_ACCESS_KEY) {
		return {
			accessKeyId: p.AWS_ACCESS_KEY_ID,
			secretAccessKey: p.AWS_SECRET_ACCESS_KEY,
			sessionToken: p.AWS_SESSION_TOKEN,
		};
	}
	return undefined;
}

/** Create an Aurora Data API client. The Data API is connectionless: nothing is opened, and there is no pool to
 *  manage. */
export function client(config: AuroraConfig): AuroraClient {
	return new AuroraClient(config);
}

export * from './api-shared.ts';
export { LazyQuery };
export type { HttpResultMode };
export { bind, rollbackError, toParameters };
export type { AwsCredentials, BindType, Bound, SqlParameter };
