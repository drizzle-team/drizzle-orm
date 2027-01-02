// Drizzle Postgres for the httpostgres gateway — `import { client } from '@drizzle-team/postgres/http'`.
//
// Speaks the gateway protocol (httpostgres PROTOCOL.md): POST /query with a JSON request, and the
// RESPONSE BODY IS the Postgres wire stream — {T, D, C, E, I} frames byte-for-byte as the backend
// framed them. The body is parsed with the driver's own message Parser and decoded with the same
// compiled row mappers as the socket driver, so QueryResult is identical across transports.
//
// No connection string: the bearer token is the whole identity — the gateway owns DATABASE_URL.
// No protocol headers: row shape (object/array) is a client-side decode choice.
//
// Decode defaults are the SAME as every other entry (wire, neon-http, aurora): int8 -> BigInt,
// numeric -> exact string, temporal -> Date. A transport must not change what a value decodes to.
// This entry's common fate is Response.json(rows) in a Worker, where BigInt throws — set
// `int8: 'string'` (lossless and JSON-serialisable) or `'number'` (lossy) for that; per-column
// shape targets always win over both.
import { addBrand } from './brand.ts';
import { decodeRow } from './decode.ts';
import { encodeJsonParams, setTransactionSnapshotSql } from './encode.ts';
import { parseErrorFields, PgError } from './errors.ts';
import { isLazyQuery, LazyQuery } from './lazy-query.ts';
import { installBuffer } from './mini-buffer.ts';
import { parseCommandComplete, Parser, type RawMessage } from './protocol.ts';
import {
	checkIsolation,
	checkStatement,
	declaredParamOids,
	queryArgs,
	resultMode,
	splitArgs,
	withTimeout,
} from './query-args.ts';
import type { ShapeMapper } from './shape.ts';
import type { ParamType, ShapeSpec } from './spec.ts';
import {
	adoptResults,
	endpointServer,
	type HttpStatement,
	prepareEach,
	ResultPlanner,
	setStatements,
	transactionKeyword,
} from './stateless.ts';
import type {
	BatchOptions,
	BatchResults,
	DecodeConfig,
	Field,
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
	SettledResults,
} from './types.ts';

export interface HttpConfig extends DecodeConfig {
	/** The gateway's query endpoint, e.g. 'https://db.example.com/query'. */
	url: string;
	/** Bearer token (or async getter) — the entire identity; nothing about the upstream is the client's business. */
	authToken?: string | (() => string | Promise<string>);
	/** Custom fetch (defaults to the global). */
	fetch?: typeof fetch;
	/** Descriptor elision (default true): echo a hash of each statement's T frame so the gateway may
	 *  omit it next time. Hash = FNV-1a 64 over the raw T frame, 16 lowercase hex chars — the gateway
	 *  must use the SAME algorithm or the optimization silently never engages (always harmless). */
	desc?: boolean;
}

export interface HttpQueryOptions {
	/** Row form: 'array' (default without a shape), 'object' (default with one), 'buffer' (each cell's raw bytes)
	 *  or 'raw' (each row as a DataRow body). */
	mode?: HttpResultMode;
	/** Decode with a declared column shape, as on the wire entries: positional (entry i describes column i),
	 *  `'unknown'` takes a column's type from the result, and it implies `mode: 'object'` unless `mode` says
	 *  otherwise. The protocol carries text, so no column is read in binary. */
	shape?: ShapeSpec | ShapeMapper;
	/** Declared parameter types for Parse (Drizzle Postgres aliases or raw OIDs), as on every entry — validated
	 *  locally, sent to the gateway as given. */
	paramTypes?: readonly ParamType[];
	/** Abort the request after this many ms; it rejects with code QUERY_TIMEOUT. Aborting the request does not
	 *  cancel the statement on the server. */
	timeout?: number;
	/** Abort the request when this signal fires, as `timeout` does. */
	signal?: AbortSignal;
	/** A bearer token (or async getter) for this request, in place of the config's `authToken`. */
	authToken?: string | (() => string | Promise<string>);
}

/** The settings of a request: `timeout`, `signal` and `authToken`, as in query options. */
export type HttpRequestOptions = Pick<HttpQueryOptions, 'timeout' | 'signal' | 'authToken'>;

/** A statement of `batch()`, `pipeline()` and `parallel()` in object form: its SQL, params, declared `paramTypes`,
 *  `mode` and `shape`, as `query()` takes them. */
export type HttpBatchQuery = HttpStatement;

/** The request options of a query: what a query takes besides `mode` and `shape`. */
type HttpBaseOptions = Omit<HttpQueryOptions, 'mode' | 'shape'>;

/** What `batch()`, `pipeline()` and `parallel()` take: lazy queries of `query()`, statements in object form, or
 *  both. */
export type HttpBatchElement = LazyQuery<QueryResult<unknown>, HttpQueryOptions> | HttpStatement;

/** The transaction settings of `batch()` (isolation, readOnly, deferrable, snapshot), and the request's settings, as
 *  in query options. */
export type HttpBatchOptions = BatchOptions & HttpRequestOptions;

/** One statement's outcome from `pipeline()` — the same shape `parallel()` returns. */
export type HttpPipelineResult = PromiseSettledResult<QueryResult<unknown>>;

// FNV-1a 64 over the raw T frame -> 16 lowercase hex chars (the `desc` value), in four 16-bit limbs (h3 the
// highest): the prime is 2^40 + 0x1b3, so h * prime is h * 0x1b3 plus h shifted up 40 bits. No BigInt per byte.
function fnv1a64(b: Uint8Array): string {
	let h0 = 0x2325, h1 = 0x8422, h2 = 0x9ce4, h3 = 0xcbf2; // offset basis 0xcbf29ce484222325
	for (let i = 0; i < b.length; i++) {
		h0 ^= b[i]!;
		const t0 = h0 * 0x1b3, t1 = h1 * 0x1b3, t2 = h2 * 0x1b3, t3 = h3 * 0x1b3;
		// + (h << 40), mod 2^64: limb 0 moves to bits 40-55 (top byte of limb 2, low byte of limb 3), limb 1's low byte
		// to the top byte of limb 3; the rest shifts out
		const s1 = t1 + (t0 >>> 16);
		const s2 = t2 + (s1 >>> 16) + ((h0 << 8) & 0xffff);
		const s3 = t3 + (s2 >>> 16) + (h0 >>> 8) + (h1 << 8);
		h0 = t0 & 0xffff;
		h1 = s1 & 0xffff;
		h2 = s2 & 0xffff;
		h3 = s3 & 0xffff;
	}
	const hex = (x: number) => x.toString(16).padStart(4, '0');
	return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

// One statement's slice of the stream (PROTOCOL.md "Splitting results": C/E/I terminate, never T).
interface RawResult {
	fields: Field[] | null;
	desc: Buffer | null; // the RowDescription body: the row mapper is looked up by these bytes
	rows: Buffer[];
	command: string | null;
	rowCount: number | null;
	error: PgError | null;
}

export class HttpClient {
	private cfg: HttpConfig;
	private fetchImpl: typeof fetch;
	private results: ResultPlanner<Field>; // column plans + row mappers, owned by this client
	private sendDesc: boolean;
	// desc cache: sql -> { hash (sent as `desc`), fields (decode when the gateway omits T) }. Harvested
	// from every T seen — including batch responses — self-correcting: a response WITH T overwrites.
	// desc: a copy of the T body — the row mapper is found by it, kept so a T-less response still finds one.
	private descCache = new Map<string, { hash: string; fields: Field[]; desc: Buffer }>();
	private readonly server: { host: string; port: number };

	/** @internal The gateway the client sends to, read from its config: its host and port. */
	serverTarget(): { host: string; port: number; database?: string } {
		return this.server;
	}

	/** For API symmetry with the wire driver — an HTTP client is always "ready" (no socket). */
	get state(): 'ready' {
		return 'ready';
	}

	constructor(config: HttpConfig) {
		installBuffer(); // where Buffer is missing or lacks what the driver uses
		if (!config.url) {
			throw new Error('@drizzle-team/postgres/http: config.url (the gateway /query endpoint) is required');
		}
		this.server = endpointServer(config.url, "@drizzle-team/postgres/http: config.url, the gateway's /query endpoint,");
		this.cfg = config;
		const f = config.fetch ?? globalThis.fetch;
		if (!f) throw new Error('@drizzle-team/postgres/http: no fetch available — pass { fetch }');
		this.fetchImpl = f;
		this.results = new ResultPlanner<Field>(config, (f) => f.dataTypeOid, (f) => f.name);
		this.sendDesc = config.desc !== false;
	}

	// ---- transport ----
	private async headers(authToken = this.cfg.authToken): Promise<Record<string, string>> {
		const h: Record<string, string> = {
			'Content-Type': 'application/json',
			// EXPLICIT: any Accept mentioning json flips the gateway to casual (decoded JSON) mode
			// The httpostgres gateway defines this media type.
			Accept: 'application/vnd.minipg.pgwire',
		};
		const t = typeof authToken === 'function' ? await authToken() : authToken;
		if (t) h['Authorization'] = 'Bearer ' + t;
		return h;
	}

	private async post(body: unknown, opts: HttpRequestOptions): Promise<RawMessage[]> {
		const headers = await this.headers(opts.authToken);
		return withTimeout(opts, (signal) => this.send(body, headers, signal));
	}

	private async send(body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<RawMessage[]> {
		const res = await this.fetchImpl(this.cfg.url, { method: 'POST', headers, body: JSON.stringify(body), signal });
		const ct = res.headers.get('content-type') ?? '';
		if (!ct.includes('vnd.minipg.pgwire')) {
			// a failure from something in front of the gateway (a load balancer's HTML page): its status says what happened
			if (!res.ok) throw new Error(`@drizzle-team/postgres/http: HTTP ${res.status} ${res.statusText}`);
			throw new Error(
				`@drizzle-team/postgres/http: unexpected response content-type ${
					JSON.stringify(ct || '(none)')
				} — expected application/vnd.minipg.pgwire (is the url the gateway's /query endpoint?)`,
			);
		}
		const buf = Buffer.from(await res.arrayBuffer());
		const msgs = new Parser().push(buf);
		if (!res.ok) { // gateway failures are synthetic E frames with a real SQLSTATE — same parse path as a database error
			const e = msgs.find((m) => m.type === 'E');
			throw e
				? new PgError(parseErrorFields(e.body))
				: new Error(`@drizzle-team/postgres/http: HTTP ${res.status} ${res.statusText}`);
		}
		return msgs;
	}

	// ---- stream splitting (PROTOCOL.md): each result ends with C, E, or I — never T ----
	private split(msgs: RawMessage[], sqls: readonly string[]): { results: RawResult[]; trailing: PgError | null } {
		const results: RawResult[] = [];
		let cur: RawResult = { fields: null, desc: null, rows: [], command: null, rowCount: null, error: null };
		let trailing: PgError | null = null;
		const push = (): void => {
			results.push(cur);
			cur = { fields: null, desc: null, rows: [], command: null, rowCount: null, error: null };
		};
		for (const m of msgs) {
			switch (m.type) {
				case 'T': {
					cur.fields = this.results.rowMappers.fieldsFor(m.body);
					cur.desc = m.body;
					// harvest for desc elision + T-less decode; frame = header (5B, contiguous below body) + body.
					// The same description as last time for this statement: its hash and its copy still hold.
					const i = results.length;
					if (i < sqls.length && !this.descCache.get(sqls[i]!)?.desc.equals(m.body)) {
						this.descCache.set(sqls[i]!, {
							hash: fnv1a64(Buffer.from(m.body.buffer, m.body.byteOffset - 5, m.body.length + 5)),
							fields: cur.fields,
							desc: Buffer.from(m.body),
						});
					}
					break;
				}
				case 'D':
					cur.rows.push(m.body);
					break;
				case 'C': {
					parseCommandComplete(m.body, cur);
					push();
					break;
				}
				case 'I':
					push();
					break;
				case 'E': {
					const err = new PgError(parseErrorFields(m.body));
					if (results.length >= sqls.length) trailing = err;
					// E AFTER the Nth result = transaction-level commit failure
					else {
						cur.error = err;
						push();
					}
					break;
				}
				case 'n':
				case 's':
					break; // defensive: spec'd as strippable/unreachable — never terminators
				case 'R':
				case 'K':
				case 'S':
				case 'Z':
					throw new Error(
						`@drizzle-team/postgres/http: connection-level frame '${m.type}' in the response — the gateway must never forward it; refusing to parse`,
					);
				default:
					break; // unknown tags are ignored (forward-compatible)
			}
		}
		return { results, trailing };
	}

	private decode(
		r: RawResult,
		sql: string,
		mode: ResultMode | undefined,
		shape: ShapeSpec | ShapeMapper | undefined,
	): QueryResult<never> {
		if (r.error) throw r.error;
		const m = resultMode(mode, shape);
		const cached = r.fields ? undefined : this.descCache.get(sql);
		const fields = r.fields ?? cached?.fields ?? null;
		if (!fields) {
			if (r.rows.length > 0) {
				throw new Error(
					'@drizzle-team/postgres/http: rows arrived with no RowDescription and no cached descriptor — desc elision desync (the gateway omitted T for a statement this client never saw)',
				);
			}
			this.results.checkNoColumns(shape);
			return { rows: [], columns: [], rowCount: r.rowCount, command: r.command };
		}
		const desc = r.desc ?? cached?.desc ?? null;
		const { mapper, columns } = this.results.plan(
			fields,
			shape,
			m,
			desc === null ? undefined : (mode, cols) => this.results.rowMappers.forDesc(desc, false, mode, cols),
		);
		const src = r.rows;
		const rows: unknown[] = new Array(src.length);
		if (mapper) { for (let i = 0; i < src.length; i++) rows[i] = mapper(src[i]!); }
		else for (let i = 0; i < src.length; i++) rows[i] = decodeRow(src[i]!, m, fields, this.results.decoders);
		return { rows: rows as never[], columns, rowCount: r.rowCount, command: r.command };
	}

	private guard(sql: string): void {
		const tx = transactionKeyword(sql);
		if (tx) {
			throw new Error(
				`@drizzle-team/postgres/http: "${tx}" is transaction control — the GATEWAY owns the transaction boundary; use batch([...], { isolation }) for atomicity`,
			);
		}
	}

	// ---- public API ----
	/** One statement, as a lazy query: it runs when awaited, `.execute()`d, or passed to `batch()` / `pipeline()` /
	 *  `parallel()`, in that call's request. The row type follows `mode` and `shape`, as on the wire entries. */
	query<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<HttpBaseOptions, K>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, HttpQueryOptions>;
	// the same, not generic: the overload a union of clients keeps
	query(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, HttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown[]>, HttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, HttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<(Buffer | null)[]>, HttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Buffer>, HttpQueryOptions>;
	// options whose `mode` isn't known statically: rows typed `unknown`, as on the wire entries
	query(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<HttpBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown>, HttpQueryOptions>;
	query(
		sql: string,
		params?: readonly unknown[] | HttpQueryOptions,
		opts?: HttpQueryOptions,
	): LazyQuery<any, HttpQueryOptions> {
		return new LazyQuery<any, HttpQueryOptions>(this, sql, ...splitArgs(params, opts));
	}

	/** One statement, sent at once. Rejects with the backend's PgError when the statement failed (an E under 200 is
	 *  normal). The row type follows `mode` and `shape`, as for `query()`. */
	execute<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<HttpBaseOptions, K>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<(Buffer | null)[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Buffer>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<HttpBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown>>;
	async execute(
		sql: string,
		params?: readonly unknown[] | HttpQueryOptions,
		opts?: HttpQueryOptions,
	): Promise<QueryResult<never>> {
		[params, opts] = splitArgs(params, opts);
		params = queryArgs(params);
		checkStatement(sql, params.length);
		this.guard(sql);
		const oids = declaredParamOids(opts.paramTypes, params.length);
		const body: Record<string, unknown> = { sql, params: encodeJsonParams(params, oids) };
		if (opts.paramTypes) body.types = opts.paramTypes; // the gateway protocol's name
		const cached = this.sendDesc ? this.descCache.get(sql) : undefined;
		if (cached) body.desc = cached.hash;
		const { results, trailing } = this.split(await this.post(body, opts), [sql]);
		if (trailing) throw trailing;
		if (results.length !== 1) {
			throw new Error(
				`@drizzle-team/postgres/http: expected 1 result, got ${results.length} — refusing to mis-attribute`,
			);
		}
		return this.decode(results[0]!, sql, opts.mode, opts.shape);
	}

	/** Atomic batch: BEGIN…COMMIT on one gateway connection, in one request. Takes lazy queries of `query()`, statements
	 *  in object form, or both; a lazy query's `timeout`, `signal` and `authToken` would be lost in the request, so
	 *  they throw - pass them here. Any failure — including one that fires AT COMMIT (deferred constraint,
	 *  serializable 40001) — rejects the whole call with the FIRST error; every result set is discarded (they describe
	 *  undone work). Results are typed as their queries', in input order. */
	batch<const Q extends readonly HttpBatchElement[]>(queries: Q, opts?: HttpBatchOptions): Promise<BatchResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `any`: no array relates to the overload's mapped results
	batch(queries: readonly HttpBatchElement[], opts: HttpBatchOptions = {}): Promise<any> {
		let run: Promise<QueryResult<unknown>[]>;
		try {
			run = this.sendBatch(setStatements(queries, '@drizzle-team/postgres/http', 'batch'), opts);
		} catch (e) {
			return Promise.reject(e);
		}
		adoptResults(queries, run);
		return run;
	}

	private async sendBatch(queries: readonly HttpStatement[], opts: HttpBatchOptions): Promise<QueryResult<unknown>[]> {
		const statements = prepareEach(queries, (q) => this.statement(q));
		// the snapshot import has to be the transaction's first statement: it rides as statement 0
		const head = opts.snapshot != null ? [{ sql: setTransactionSnapshotSql(opts.snapshot), params: [] }] : [];
		const body: Record<string, unknown> = { mode: 'batch', queries: [...head, ...statements] };
		if (opts.isolation) {
			checkIsolation(opts.isolation, '@drizzle-team/postgres/http');
			body.isolation = opts.isolation;
		}
		if (opts.readOnly != null) body.readOnly = opts.readOnly;
		if (opts.deferrable != null) body.deferrable = opts.deferrable;
		const sqls = [...head.map((q) => q.sql), ...queries.map((q) => q.sql)];
		const split = this.split(await this.post(body, opts), sqls);
		const { trailing } = split;
		const results = split.results.slice(head.length);
		// The snapshot import failing belongs to no query
		const headError = split.results.slice(0, head.length).find((r) => r.error)?.error;
		if (headError) throw headError;
		// stream order puts the root cause first (25P02s follow it). A statement's error carries its index;
		// a trailing one (COMMIT: deferred constraint, serializable 40001) belongs to no statement.
		const failedQueryIndex = results.findIndex((r) => r.error);
		if (failedQueryIndex !== -1) {
			const err = results[failedQueryIndex]!.error!;
			err.failedQueryIndex = failedQueryIndex;
			throw err;
		}
		if (trailing) throw trailing;
		if (results.length !== queries.length) {
			throw new Error(
				`@drizzle-team/postgres/http: ${queries.length} statements but ${results.length} results — refusing to mis-attribute`,
			);
		}
		return results.map((r, i) => this.decode(r, queries[i]!.sql, queries[i]!.mode, queries[i]!.shape));
	}

	/** Pipelined, NO transaction, in one request: each statement autocommits, so statement i can fail while the others
	 *  committed. Takes what `batch()` takes. Never rejects for a statement error: returns one
	 *  `Promise.allSettled`-style outcome per statement, in input order — the same shape as `parallel()`. */
	pipeline<const Q extends readonly HttpBatchElement[]>(
		queries: Q,
		opts?: HttpRequestOptions,
	): Promise<SettledResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as batch's
	pipeline(queries: readonly HttpBatchElement[], opts: HttpRequestOptions = {}): Promise<any> {
		let run: Promise<PromiseSettledResult<QueryResult<unknown>>[]>;
		try {
			run = this.sendPipeline(setStatements(queries, '@drizzle-team/postgres/http', 'pipeline'), opts);
		} catch (e) {
			return Promise.reject(e);
		}
		// a lazy query's own result: its value, or its rejection
		adoptResults(queries, run, (r) => r.status === 'fulfilled' ? r.value : Promise.reject(r.reason));
		return run;
	}

	private async sendPipeline(
		all: readonly HttpStatement[],
		opts: HttpRequestOptions,
	): Promise<PromiseSettledResult<QueryResult<unknown>>[]> {
		// a statement that fails before it is sent settles as rejected, and the others go, as on the wire entries
		const outcomes: (PromiseSettledResult<QueryResult<unknown>> | undefined)[] = new Array(all.length);
		const queries: HttpStatement[] = [];
		const statements: ReturnType<HttpClient['statement']>[] = [];
		for (let i = 0; i < all.length; i++) {
			try {
				statements.push(this.statement(all[i]!));
				queries.push(all[i]!);
			} catch (reason) {
				outcomes[i] = { status: 'rejected', reason };
			}
		}
		if (queries.length === 0) return outcomes as PromiseSettledResult<QueryResult<unknown>>[];
		const body = { mode: 'pipeline', queries: statements };
		const { results, trailing } = this.split(await this.post(body, opts), queries.map((q) => q.sql));
		if (trailing) throw trailing; // impossible in autocommit mode — protocol desync if it happens
		if (results.length !== queries.length) {
			throw new Error(
				`@drizzle-team/postgres/http: ${queries.length} statements but ${results.length} results — refusing to mis-attribute`,
			);
		}
		let next = 0;
		for (let i = 0; i < outcomes.length; i++) {
			if (outcomes[i]) continue;
			const r = results[next]!;
			const q = queries[next++]!;
			if (r.error) outcomes[i] = { status: 'rejected', reason: r.error };
			else {
				try {
					outcomes[i] = { status: 'fulfilled', value: this.decode(r, q.sql, q.mode, q.shape) };
				} catch (reason) {
					outcomes[i] = { status: 'rejected', reason };
				}
			}
		}
		return outcomes as PromiseSettledResult<QueryResult<unknown>>[];
	}

	/** A statement of a set as the gateway takes it, once it passes the checks a query's statement does */
	private statement(q: HttpStatement) {
		const params = queryArgs(q.params);
		checkStatement(q.sql, params.length);
		this.guard(q.sql);
		const oids = declaredParamOids(q.paramTypes, params.length);
		return {
			sql: q.sql,
			params: encodeJsonParams(params, oids),
			...(q.paramTypes ? { types: q.paramTypes } : {}),
		};
	}

	/** Concurrent, NO transaction: each statement is its OWN request (and autocommit), all in flight at
	 *  once. Takes what `batch()` takes; `opts` applies to each request, under a lazy query's own settings. Never
	 *  rejects for a statement error: waits for every request and returns one `Promise.allSettled`-style outcome per
	 *  statement, in input order. */
	parallel<const Q extends readonly HttpBatchElement[]>(
		queries: Q,
		opts?: HttpRequestOptions,
	): Promise<SettledResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as batch's
	parallel(queries: readonly HttpBatchElement[], opts: HttpRequestOptions = {}): Promise<any> {
		return Promise.allSettled(
			queries.map((q) => {
				if (isLazyQuery(q)) return (q as LazyQuery<unknown, HttpQueryOptions>).runWith(this, opts);
				const s = q as HttpStatement;
				return this.execute(s.sql, s.params ?? [], { ...opts, mode: s.mode, shape: s.shape, paramTypes: s.paramTypes });
			}),
		);
	}

	/** No-op — HTTP holds no connection. Present for API symmetry. */
	async end(): Promise<void> {/* nothing to close */}
}

addBrand(HttpClient, 'HttpClient');

/** Create a gateway client from its /query endpoint URL or a config object. HTTP is connectionless: nothing is opened,
 *  and there is no pool to manage. */
export function client(config: string | HttpConfig): HttpClient {
	return new HttpClient(typeof config === 'string' ? { url: config } : config);
}

export * from './api-shared.ts';
export { LazyQuery };
export type { BatchResults, HttpResultMode, SettledResults };
