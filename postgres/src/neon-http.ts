// Drizzle Postgres for Neon over HTTP — `import { connect, createPool } from '@drizzle-team/postgres/neon-http'`.
//
// Neon's SQL-over-HTTP endpoint runs ONE SQL statement (or an atomic batch) per fetch — no persistent
// connection, ideal for serverless/edge. It is NOT the Postgres wire protocol: the request is JSON
// (`{query,params}`), the response is JSON. But with `Neon-Raw-Text-Output: true` every cell comes back
// as its exact PG TEXT string, so we reuse Drizzle Postgres's real compiled row MAPPER: we byte-scan the raw
// response and rebuild each row as a synthetic wire DataRow (int16 count + int32-len cells) fed to the
// same jit/interpreted mapper the wire driver uses — identical decode (int8→BigInt, numeric→string,
// temporal→Date, json…) with no JSON.parse of the hot data and near-zero transient allocation.
//
// Constraints (stateless HTTP): no interactive `begin(fn)` (use `transaction([...])` for an atomic batch,
// or @drizzle-team/postgres/neon-ws for interactive tx), no LISTEN/COPY/cursors, no prepared-statement reuse, no binary
// wire format (text decode only). `$1` placeholders — same as the wire driver.
import './buffer-polyfill.ts'; // MUST be first: installs Buffer where it's missing or lacks what the driver uses
import { addBrand } from './brand.ts';
import {
	bufferRow,
	defaultDecoders,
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
import { SeenBytes } from './mapper.ts';
import { checkIsolation, checkStatement, declaredParamOids, queryArgs, resultMode } from './query-args.ts';
import type { ShapeMapper } from './shape.ts';
import type { ParamType, ShapeSpec } from './spec.ts';
import { type ResultPlan, ResultPlanner, transactionKeyword, withTimeout } from './stateless.ts';
import type { BatchOptions, DecodeConfig, QueryResult, ResultMode } from './types.ts';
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
	mode?: ResultMode;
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

/** The transaction settings of `transaction()` (isolation, readOnly, deferrable, snapshot), and the request's
 *  settings, as in query options. */
export type NeonTxOptions = BatchOptions & NeonRequestOptions;

/** One statement of `transaction()` or `parallel()`: its SQL, params, declared `paramTypes`, `mode` and `shape`, as for
 *  `query()`. */
export interface NeonTxQuery {
	sql: string;
	params?: unknown[];
	/** Declared parameter types, as in query options. */
	paramTypes?: readonly ParamType[];
	mode?: ResultMode;
	shape?: ShapeSpec | ShapeMapper;
}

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
function statement(sql: string, params: unknown[], declared: readonly ParamType[] | undefined) {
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

const FKEY = Buffer.from('"fields":'), RKEY = Buffer.from('"rows":');

// Transaction control (BEGIN/COMMIT/…) throws: session state doesn't survive a stateless HTTP request, so it would
// silently give no atomicity.

export class NeonHttpClient {
	private endpoint: string | undefined; // the caller's; else derived from host, by whether a token is sent
	private host: string;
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
		const c: NeonHttpConfig = typeof config === 'string' ? { url: config } : config;
		const r = resolveUrl(c);
		if (!r.host && !envVar('PGHOST')) {
			throw new Error('@drizzle-team/postgres/neon-http: no host — pass a Neon connection string (url) or { host }');
		}
		const target = targetOf(r);
		const { host } = target;
		this.connString = formatConnectionString(target, urlOf(c));
		this.host = host;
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

	/** Run one SQL statement over HTTP, in a session of its own, so it commits on its own. Rejects with a PgError when
	 *  the server refuses it. The row type follows `mode`. */
	query(
		sql: string,
		params: unknown[],
		opts: Omit<NeonHttpQueryOptions, 'mode' | 'shape'> & { shape: ShapeSpec | ShapeMapper; mode?: 'object' },
	): Promise<QueryResult<Record<string, unknown>>>;
	query(
		sql: string,
		params?: unknown[],
		opts?: Omit<NeonHttpQueryOptions, 'mode'> & { mode?: 'array' },
	): Promise<QueryResult<unknown[]>>;
	query(
		sql: string,
		params: unknown[],
		opts: Omit<NeonHttpQueryOptions, 'mode'> & { mode: 'object' },
	): Promise<QueryResult<Record<string, unknown>>>;
	query(
		sql: string,
		params: unknown[],
		opts: Omit<NeonHttpQueryOptions, 'mode' | 'shape'> & { mode: 'buffer' },
	): Promise<QueryResult<(Buffer | null)[]>>;
	query(
		sql: string,
		params: unknown[],
		opts: Omit<NeonHttpQueryOptions, 'mode' | 'shape'> & { mode: 'raw' },
	): Promise<QueryResult<Buffer>>;
	async query(sql: string, params: unknown[] = [], opts: NeonHttpQueryOptions = {}): Promise<QueryResult<never>> {
		[params, opts] = queryArgs(params, opts);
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

	/** Run a set of queries as ONE ATOMIC transaction in a single request (BEGIN…COMMIT server-side, or
	 *  ROLLBACK on any error). Results in input order. This is the transaction primitive for stateless HTTP;
	 *  the interactive `begin(fn)` form is not available (use @drizzle-team/postgres/neon-ws for that). */
	async transaction(queries: NeonTxQuery[], opts: NeonTxOptions = {}): Promise<QueryResult<unknown>[]> {
		if (typeof queries === 'function') {
			throw new Error(
				'@drizzle-team/postgres/neon-http: interactive transaction(fn) is not available over stateless HTTP — pass an ARRAY of queries for an atomic batch, or use @drizzle-team/postgres/neon-ws for interactive transactions',
			);
		}
		for (const q of queries) {
			const tx = transactionKeyword(q.sql);
			if (tx) {
				throw new Error(
					`@drizzle-team/postgres/neon-http: "${tx}" inside transaction([...]) — the batch is ALREADY wrapped in BEGIN…COMMIT server-side; a nested one would silently break its atomicity`,
				);
			}
		}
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
			queries: [...head, ...queries.map((q) => statement(q.sql, q.params ?? [], q.paramTypes))],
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
	 *  once. Never rejects for a statement error: waits for every request and returns one
	 *  `Promise.allSettled`-style outcome per statement, in input order. */
	parallel(
		queries: NeonTxQuery[],
		opts: NeonRequestOptions = {},
	): Promise<PromiseSettledResult<QueryResult<unknown>>[]> {
		// per-query mode/shape are dynamic, so go through the implementation signature, not the overloads
		const run = this.query as (sql: string, params: unknown[], o: NeonHttpQueryOptions) => Promise<QueryResult<never>>;
		return Promise.allSettled(
			queries.map((q) =>
				run.call(this, q.sql, q.params ?? [], {
					mode: q.mode,
					shape: q.shape,
					paramTypes: q.paramTypes,
					timeout: opts.timeout,
					signal: opts.signal,
					authToken: opts.authToken,
				})
			),
		);
	}

	/** No-op — HTTP holds no connection. Present for API symmetry. */
	async end(): Promise<void> {/* nothing to close */}
}

addBrand(NeonHttpClient, 'NeonHttpClient');

/** Create a Neon HTTP client. Accepts a connection string or a config object. */
export async function connect(config: string | NeonHttpConfig = {}): Promise<NeonHttpClient> {
	return new NeonHttpClient(config);
}

/** `connect` without the promise: the same kind of client, returned at once. HTTP is connectionless, so there is no
 *  pool to manage. */
export function createPool(config: string | NeonHttpConfig = {}): NeonHttpClient {
	return new NeonHttpClient(config);
}

export { defaultDecoders, PgError };
