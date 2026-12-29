// Drizzle Postgres for Neon over HTTP — `import { client } from '@drizzle-team/postgres/neon-http'`.
//
// Neon's SQL-over-HTTP endpoint runs ONE SQL statement (or an atomic batch) per fetch — no persistent
// connection, ideal for serverless/edge. It is NOT the Postgres wire protocol: the request is JSON
// (`{query,params}`), the response is JSON. But with `Neon-Raw-Text-Output: true` every cell comes back
// as its exact PG TEXT string, so we reuse Drizzle Postgres's real compiled row MAPPER: we byte-scan the raw
// response and rebuild each row as a synthetic wire DataRow (int16 count + int32-len cells) fed to the
// same jit/interpreted mapper the wire driver uses — identical decode (int8→BigInt, numeric→string,
// temporal→Date, json…) with no JSON.parse of the hot data and near-zero transient allocation.
//
// Constraints (stateless HTTP): no interactive `begin(fn)` (use `batch([...])` for an atomic batch,
// or @drizzle-team/postgres/neon-ws for interactive tx), no LISTEN/COPY/cursors, no prepared-statement reuse, no binary
// wire format (text decode only). `$1` placeholders — same as the wire driver.
import { addBrand } from './brand.ts';
import {
	bufferRow,
	jsonNumberField,
	jsonStringField,
	jsonTextRows,
	jsonValueEnd,
	skipJsonWs,
	textRows,
} from './decode.ts';
import {
	castDeclaredParams,
	dollarPlaceholder,
	encodeNeonHttpParams as encodeParams,
	setTransactionSnapshotSql,
} from './encode.ts';
import { PgError } from './errors.ts';
import { isLazyQuery, LazyQuery } from './lazy-query.ts';
import { SeenBytes } from './mapper.ts';
import { installBuffer } from './mini-buffer.ts';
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
	type HttpStatement,
	prepareEach,
	type ResultPlan,
	ResultPlanner,
	setStatements,
	transactionKeyword,
} from './stateless.ts';
import type {
	BatchOptions,
	BatchResults,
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
	SettledResults,
} from './types.ts';
import { envVar, formatConnectionString, resolveUrl, targetOf, urlOf } from './url.ts';

type Isolation = 'serializable' | 'repeatable read' | 'read committed' | 'read uncommitted';

/** Config for the Neon HTTP driver. Pass a `postgres://…neon.tech/db?sslmode=require` connection string
 *  (as `url` or the first arg) — it carries the credentials Neon's endpoint needs. */
export interface NeonHttpConfig extends DecodeConfig {
	url?: string;
	/** Alias for `url`. Setting both throws. */
	connectionString?: string;
	host?: string;
	port?: number;
	user?: string;
	password?: string;
	database?: string;
	/** Override the SQL endpoint URL (string) or builder `(host, port) => url`. Default derives it from the
	 *  host: replace the first label with `api.` (or `apiauth.` when `authToken` is set) + `/sql`. */
	fetchEndpoint?: string | ((host: string, port: number) => string);
	/** Bearer token (or async getter) for Neon Authorize / RLS — sent as `Authorization: Bearer …`. */
	authToken?: string | (() => string | Promise<string>);
	/** Custom fetch implementation (defaults to the global `fetch`). */
	fetch?: typeof fetch;
}

export interface NeonHttpQueryOptions {
	/** Row form: 'array' (default without a shape), 'object' (default with one), 'buffer' (each cell's raw bytes)
	 *  or 'raw' (each row as a DataRow body). */
	mode?: HttpResultMode;
	/** Decode with a declared column shape, as on the wire entries: positional (entry i describes column i),
	 *  `'unknown'` takes a column's type from the result, and it implies `mode: 'object'` unless `mode` says
	 *  otherwise. The protocol carries text, so no column is read in binary. */
	shape?: ShapeSpec | ShapeMapper;
	/** Declared parameter types (Drizzle Postgres aliases or raw OIDs of known types), as on every entry. Neon's
	 *  protocol has no field for them, so each declared placeholder is sent as a cast: `($1::type)`. */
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
export type NeonRequestOptions = Pick<NeonHttpQueryOptions, 'timeout' | 'signal' | 'authToken'>;

/** The transaction settings of `batch()` / `transaction()` (isolation, readOnly, deferrable, snapshot), and the
 *  request's settings, as in query options. */
export type NeonBatchOptions = BatchOptions & NeonRequestOptions;
/** @deprecated Renamed to `NeonBatchOptions`, as `batch()` takes it */
export type NeonTxOptions = NeonBatchOptions;

/** A statement of `batch()` / `transaction()` and `parallel()` in object form: its SQL, params, declared `paramTypes`,
 *  `mode` and `shape`, as `query()` takes them. */
export type NeonBatchQuery = HttpStatement;
/** @deprecated Renamed to `NeonBatchQuery`, as `batch()` takes it */
export type NeonTxQuery = NeonBatchQuery;

/** The request options of a query: what a query takes besides `mode` and `shape`. */
type NeonBaseOptions = Omit<NeonHttpQueryOptions, 'mode' | 'shape'>;

/** What `batch()` / `transaction()` and `parallel()` take: lazy queries of `query()`, statements in object form, or
 *  both. */
export type NeonBatchElement = LazyQuery<QueryResult<unknown>, NeonHttpQueryOptions> | HttpStatement;

/** An error body's fields as PgError takes them. Neon sends every field, null (or '') where the server sent none,
 *  which the wire driver leaves undefined. Its `severity` is the server's localized one (tokio-postgres'
 *  DbError::severity, field S): severityLocal on the wire, and severity too, since the unlocalized V isn't sent. */
function errorFields(e: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const k in e) if (e[k] !== null && e[k] !== '') out[k] = e[k];
	if (typeof out.severity === 'string') out.severityLocal ??= out.severity;
	return out;
}

/** command and rowCount of a result: an empty statement comes back with command '', where the wire driver's
 *  EmptyQueryResponse gives null for both */
const completion = (command: string | null, rowCount: number | null) =>
	command ? { rowCount, command } : { rowCount: null, command: null };

// One statement of a request body: declared types ride as casts, since Neon's protocol has no field for them
function statement(sql: string, values: readonly unknown[] | undefined, declared: readonly ParamType[] | undefined) {
	const params = queryArgs(values);
	checkStatement(sql, params.length);
	const oids = declaredParamOids(declared, params.length);
	return {
		query: oids ? castDeclaredParams(sql, oids, dollarPlaceholder) : sql,
		params: encodeParams(params, oids),
	};
}

const ISO_HEADER: Record<Isolation, string> = {
	serializable: 'Serializable',
	'repeatable read': 'RepeatableRead',
	'read committed': 'ReadCommitted',
	'read uncommitted': 'ReadUncommitted',
};

// endpoint: replace the host's first label with api./apiauth., add /sql. Matches @neondatabase/serverless.
function defaultEndpoint(host: string, jwt: boolean): string {
	return `https://${host.replace(/^[^.]+\./, jwt ? 'apiauth.' : 'api.')}/sql`;
}

interface NeonField {
	name: string;
	dataTypeID: number;
}

// what a response's fields and rows follow: made on first use, as Buffer may be installed only by a client
let jsonKeys: { fields: Buffer; rows: Buffer } | undefined;
const keys = () => (jsonKeys ??= { fields: Buffer.from('"fields":'), rows: Buffer.from('"rows":') });

// Transaction control (BEGIN/COMMIT/…) throws: session state doesn't survive a stateless HTTP request, so it would
// silently give no atomicity.

export class NeonHttpClient {
	private endpoint: string | undefined; // the caller's; else derived from host, by whether a token is sent
	private host: string;
	private readonly server: { host: string; port: number; database: string };

	/** @internal The server the connection string names, read from the config: its host, port and database. */
	serverTarget(): { host: string; port: number; database?: string } {
		return this.server;
	}
	private connString: string;
	private authToken?: string | (() => string | Promise<string>);
	private fetchImpl: typeof fetch;
	private results: ResultPlanner<NeonField>; // column plans + row mappers, owned by this client
	// the plans of the `fields` values this client has decoded, by their bytes
	private seenFields: Record<'array' | 'object', SeenBytes<ResultPlan>> = {
		array: new SeenBytes(),
		object: new SeenBytes(),
	};

	/** For API symmetry with the wire driver — an HTTP client is always "ready" (no socket). */
	get state(): 'ready' {
		return 'ready';
	}

	constructor(config: string | NeonHttpConfig = {}) {
		installBuffer(); // where Buffer is missing or lacks what the driver uses
		const c: NeonHttpConfig = typeof config === 'string' ? { url: config } : config;
		const r = resolveUrl(c);
		if (!r.host && !envVar('PGHOST')) {
			throw new Error('@drizzle-team/postgres/neon-http: no host — pass a Neon connection string (url) or { host }');
		}
		const target = targetOf(r);
		const { host } = target;
		this.connString = formatConnectionString(target, urlOf(c));
		this.host = host;
		this.server = { host, port: target.port, database: target.database };
		this.endpoint = typeof c.fetchEndpoint === 'function' ? c.fetchEndpoint(host, target.port) : c.fetchEndpoint;
		this.authToken = c.authToken;
		const f = c.fetch ?? globalThis.fetch;
		if (!f) {
			throw new Error(
				'@drizzle-team/postgres/neon-http: no fetch available — pass { fetch } (global fetch exists on Node ≥18, Bun, Deno, CF, browsers)',
			);
		}
		this.fetchImpl = f;
		this.results = new ResultPlanner<NeonField>(c, (f) => f.dataTypeID, (f) => f.name);
	}

	/** The endpoint and headers of a request: `authToken` (the request's, else the config's) as a bearer token, sent to
	 *  Neon's authorized endpoint unless the caller set one */
	private async target(authToken = this.authToken): Promise<{ endpoint: string; headers: Record<string, string> }> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'Neon-Connection-String': this.connString,
			'Neon-Raw-Text-Output': 'true',
			'Neon-Array-Mode': 'true',
		};
		if (authToken) {
			const t = typeof authToken === 'function' ? await authToken() : authToken;
			if (t) headers['Authorization'] = 'Bearer ' + t;
		}
		return { endpoint: this.endpoint ?? defaultEndpoint(this.host, !!authToken), headers };
	}

	private async post(
		body: unknown,
		{ endpoint, headers }: { endpoint: string; headers: Record<string, string> },
		signal?: AbortSignal,
	): Promise<Response> {
		const res = await this.fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
		if (!res.ok) {
			let parsed: unknown;
			try {
				parsed = await res.json();
			} catch { /* not JSON */ }
			const e = parsed as { message?: string; code?: string } | undefined;
			if (e && (e.message || e.code)) throw new PgError(errorFields(e) as never);
			throw new Error(
				`@drizzle-team/postgres/neon-http: HTTP ${res.status} ${res.statusText}${
					parsed ? ' — ' + JSON.stringify(parsed) : ''
				}`,
			);
		}
		return res;
	}

	// Decode a single-statement response straight from the raw bytes, without JSON.parse of the rows. A plain
	// query's `fields` value is compared, byte for byte and in place, with the ones this client has already
	// decoded. A match gives the mapper and the column names without finding the value's end, building its string
	// or parsing it: on a small result that work costs more than the rows do. The remembered bytes are one whole
	// JSON array, so matching them at `fvs` means the value there IS that array.
	private decodeSingleRaw(
		raw: Buffer,
		mode: ResultMode,
		shape: ShapeSpec | ShapeMapper | undefined,
	): QueryResult<never> {
		const { fields: FKEY, rows: RKEY } = keys();
		const fvs = skipJsonWs(raw, raw.indexOf(FKEY) + FKEY.length);
		let fve: number;
		let plan: ResultPlan;
		const seen = shape === undefined && (mode === 'array' || mode === 'object') ? this.seenFields[mode] : null;
		const hit = seen?.find(raw, fvs, -1);
		if (hit) {
			fve = fvs + hit.bytes.length;
			plan = hit.value;
		} else {
			fve = jsonValueEnd(raw, fvs);
			const fieldsJson = raw.toString('utf8', fvs, fve);
			plan = this.plan(JSON.parse(fieldsJson) as NeonField[], fieldsJson, shape, mode);
			seen?.add(raw, fvs, fve, plan);
		}
		const { rows, end } = jsonTextRows(
			raw,
			skipJsonWs(raw, raw.indexOf(RKEY, fve) + RKEY.length),
			plan.columns.length,
			this.rowOf(mode, plan),
		);
		return {
			rows: rows as never[],
			columns: plan.columns,
			...completion(jsonStringField(raw, '"command":', end), jsonNumberField(raw, '"rowCount":', end)),
		};
	}

	// Decode an already-parsed result (transaction responses are small, so JSON.parse is fine)
	private decodeParsed(
		result: { fields: NeonField[]; rows: (string | null)[][]; command?: string | null; rowCount?: number | null },
		mode: ResultMode,
		shape: ShapeSpec | ShapeMapper | undefined,
	): QueryResult<never> {
		const plan = this.plan(result.fields, null, shape, mode);
		const rows = textRows(result.rows, plan.columns.length, this.rowOf(mode, plan));
		return {
			rows: rows as never[],
			columns: plan.columns,
			...completion(result.command ?? null, result.rowCount ?? rows.length),
		};
	}

	// The plan of a result: a plain one's mapper is cached by its `fields` JSON text when there is one
	private plan(
		fields: NeonField[],
		fieldsJson: string | null,
		shape: ShapeSpec | ShapeMapper | undefined,
		mode: ResultMode,
	): ResultPlan {
		return this.results.plan(
			fields,
			shape,
			mode,
			fieldsJson === null
				? undefined
				: (m, cols) => this.results.rowMappers.forDescKey(fieldsJson, false, m, cols),
		);
	}

	private rowOf(mode: ResultMode, plan: ResultPlan): (body: Buffer) => unknown {
		const { mapper } = plan;
		if (mapper) return mapper;
		return mode === 'buffer' ? bufferRow : (body) => Buffer.from(body); // 'raw': the reconstructed DataRow
	}

	/** One SQL statement, as a lazy query: it runs when awaited, `.execute()`d, or passed to `batch()` / `parallel()`,
	 *  in that call's request. The row type follows `mode` and `shape`, as on the wire entries. */
	query<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<NeonBaseOptions, K>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, NeonHttpQueryOptions>;
	// the same, not generic: the overload a union of clients keeps
	query(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, NeonHttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown[]>, NeonHttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Record<string, unknown>>, NeonHttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<(Buffer | null)[]>, NeonHttpQueryOptions>;
	query(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<Buffer>, NeonHttpQueryOptions>;
	// options whose `mode` isn't known statically: rows typed `unknown`, as on the wire entries
	query(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<NeonBaseOptions>, readonly unknown[]>
	): LazyQuery<QueryResult<unknown>, NeonHttpQueryOptions>;
	query(
		sql: string,
		params?: readonly unknown[] | NeonHttpQueryOptions,
		opts?: NeonHttpQueryOptions,
	): LazyQuery<any, NeonHttpQueryOptions> {
		return new LazyQuery<any, NeonHttpQueryOptions>(this, sql, ...splitArgs(params, opts));
	}

	/** Run one SQL statement over HTTP now, in a session of its own, so it commits on its own. Rejects with a PgError
	 *  when the server refuses it. The row type follows `mode` and `shape`, as for `query()`. */
	execute<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<NeonBaseOptions, K>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Record<string, unknown>>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<(Buffer | null)[]>>;
	execute(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<Buffer>>;
	execute(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<NeonBaseOptions>, readonly unknown[]>
	): Promise<QueryResult<unknown>>;
	async execute(
		sql: string,
		params?: readonly unknown[] | NeonHttpQueryOptions,
		opts?: NeonHttpQueryOptions,
	): Promise<QueryResult<never>> {
		[params, opts] = splitArgs(params, opts);
		const mode = resultMode(opts.mode, opts.shape);
		const tx = transactionKeyword(sql);
		if (tx) {
			throw new Error(
				`@drizzle-team/postgres/neon-http: "${tx}" does NOTHING over stateless HTTP — every query() runs in its OWN session, so hand-rolled BEGIN…COMMIT gives zero atomicity with no error; use transaction([...]) for an atomic batch, or @drizzle-team/postgres/neon-ws for interactive transactions`,
			);
		}
		const body = statement(sql, params, opts.paramTypes);
		const target = await this.target(opts.authToken);
		const raw = await withTimeout(opts, async (signal) => (await this.post(body, target, signal)).arrayBuffer());
		return this.decodeSingleRaw(Buffer.from(raw), mode, opts.shape);
	}

	/** Run a set of queries as ONE ATOMIC batch in a single request: BEGIN…COMMIT server-side, or ROLLBACK on any error.
	 *  Takes lazy queries of `query()`, statements in object form, or both; a lazy query's `timeout`, `signal` and
	 *  `authToken` would be lost in the request, so they throw - pass them here. Results are typed as their queries',
	 *  in input order. The interactive `begin(fn)` form is not available over stateless HTTP (use
	 *  @drizzle-team/postgres/neon-ws for that). */
	batch<const Q extends readonly NeonBatchElement[]>(queries: Q, opts?: NeonBatchOptions): Promise<BatchResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `any`: no array relates to the overload's mapped results
	batch(queries: readonly NeonBatchElement[], opts: NeonBatchOptions = {}): Promise<any> {
		return this.runBatch(queries, opts, 'batch');
	}

	/** `batch()` under the name `@neondatabase/serverless` gives it: despite the name, not an interactive transaction -
	 *  it takes an ARRAY of queries and runs them as one atomic batch, in a single request. A callback throws: use
	 *  @drizzle-team/postgres/neon-ws for interactive transactions. */
	transaction<const Q extends readonly NeonBatchElement[]>(
		queries: Q,
		opts?: NeonBatchOptions,
	): Promise<BatchResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as batch's
	transaction(queries: readonly NeonBatchElement[], opts: NeonBatchOptions = {}): Promise<any> {
		if (typeof queries === 'function') {
			return Promise.reject(
				new Error(
					'@drizzle-team/postgres/neon-http: interactive transaction(fn) is not available over stateless HTTP — pass an ARRAY of queries for an atomic batch, or use @drizzle-team/postgres/neon-ws for interactive transactions',
				),
			);
		}
		return this.runBatch(queries, opts, 'transaction');
	}

	private runBatch(
		queries: readonly NeonBatchElement[],
		opts: NeonBatchOptions,
		method: string,
	): Promise<QueryResult<unknown>[]> {
		let run: Promise<QueryResult<unknown>[]>;
		try {
			const statements = setStatements(queries, '@drizzle-team/postgres/neon-http', method);
			for (const q of statements) {
				const tx = transactionKeyword(q.sql);
				if (tx) {
					throw new Error(
						`@drizzle-team/postgres/neon-http: "${tx}" inside ${method}([...]) — the batch is ALREADY wrapped in BEGIN…COMMIT server-side; a nested one would silently break its atomicity`,
					);
				}
			}
			run = this.sendBatch(statements, opts);
		} catch (e) {
			return Promise.reject(e);
		}
		adoptResults(queries, run);
		return run;
	}

	private async sendBatch(queries: readonly HttpStatement[], opts: NeonBatchOptions): Promise<QueryResult<unknown>[]> {
		const target = await this.target(opts.authToken);
		const { headers } = target;
		if (opts.isolation) {
			checkIsolation(opts.isolation, '@drizzle-team/postgres/neon-http');
			headers['Neon-Batch-Isolation-Level'] = ISO_HEADER[opts.isolation];
		}
		if (opts.readOnly != null) headers['Neon-Batch-Read-Only'] = String(opts.readOnly);
		if (opts.deferrable != null) headers['Neon-Batch-Deferrable'] = String(opts.deferrable);
		const head = opts.snapshot != null ? [{ query: setTransactionSnapshotSql(opts.snapshot), params: [] }] : [];
		const body = {
			queries: [...head, ...prepareEach(queries, (q) => statement(q.sql, q.params, q.paramTypes))],
		};
		const j = await withTimeout(opts, async (signal) =>
			(await (await this.post(body, target, signal)).json()) as {
				results: Array<
					{ fields: NeonField[]; rows: (string | null)[][]; command?: string | null; rowCount?: number | null }
				>;
			});
		return j.results.slice(head.length).map((r, i) => {
			const q = queries[i]!;
			return this.decodeParsed(r, resultMode(q.mode, q.shape), q.shape);
		});
	}

	/** Concurrent, NO transaction: each statement is its OWN request (and autocommit), all in flight at
	 *  once. Takes what `batch()` takes; `opts` applies to each request, under a lazy query's own settings. Never
	 *  rejects for a statement error: waits for every request and returns one `Promise.allSettled`-style outcome per
	 *  statement, in input order. */
	parallel<const Q extends readonly NeonBatchElement[]>(
		queries: Q,
		opts?: NeonRequestOptions,
	): Promise<SettledResults<Q>>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as batch's
	parallel(queries: readonly NeonBatchElement[], opts: NeonRequestOptions = {}): Promise<any> {
		return Promise.allSettled(
			queries.map((q) => {
				if (isLazyQuery(q)) return (q as LazyQuery<unknown, NeonHttpQueryOptions>).runWith(this, opts);
				const s = q as HttpStatement;
				return this.execute(s.sql, s.params ?? [], { ...opts, mode: s.mode, shape: s.shape, paramTypes: s.paramTypes });
			}),
		);
	}

	/** No-op — HTTP holds no connection. Present for API symmetry. */
	async end(): Promise<void> {/* nothing to close */}
}

addBrand(NeonHttpClient, 'NeonHttpClient');

/** Create a Neon HTTP client from a connection string or a config object. HTTP is connectionless: nothing is opened,
 *  and there is no pool to manage. */
export function client(config: string | NeonHttpConfig = {}): NeonHttpClient {
	return new NeonHttpClient(config);
}

export * from './api-shared.ts';
export { LazyQuery };
export type { BatchResults, HttpResultMode, SettledResults };
export { parseConnectionString } from './url.ts';
