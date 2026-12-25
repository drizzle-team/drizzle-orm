import { addBrand } from './brand.ts';
import { buildDecoders, type CodegenCol, type DecodeDefaults, withDecodeDefaults } from './decode.ts';
import { isLazyQuery, type LazyQuery } from './lazy-query.ts';
import { type RowMapper, RowMappers, type ShapePlan } from './mapper.ts';
import { checkShapeWidth } from './shape-compat.ts';
import type { ShapeMapper } from './shape.ts';
import { mergeUnknownCols, type ShapeSpec, shapeTextCols } from './spec.ts';
import type { ParamType } from './spec.ts';
import type { DecodeConfig, Decoder, HttpResultMode, ResultMode } from './types.ts';

/** A statement of an HTTP entry's `batch`, `pipeline`, `parallel` (and `neon-http`'s `transaction`) in object form:
 *  what `query(sql, params, options)` takes, in one object. */
/** The host and port of an HTTP endpoint, the port from the scheme when the URL has none. Throws on a URL that isn't
 *  http(s), as no request could reach it. */
export function endpointServer(url: string, setting: string): { host: string; port: number } {
	let parsed: URL | undefined;
	try {
		parsed = new URL(url);
	} catch { /* not a URL */ }
	if (parsed?.protocol !== 'http:' && parsed?.protocol !== 'https:') {
		throw new TypeError(
			`${setting} must be an http(s) URL (received: ${JSON.stringify(parsed?.protocol ?? 'not a URL')})`,
		);
	}
	return { host: parsed.hostname, port: Number(parsed.port) || (parsed.protocol === 'http:' ? 80 : 443) };
}

export interface HttpStatement {
	sql: string;
	params?: readonly unknown[];
	/** Declared parameter types, as in query options. */
	paramTypes?: readonly ParamType[];
	/** As in query options. */
	mode?: HttpResultMode;
	shape?: ShapeSpec | ShapeMapper;
}

/** What a set request reads of a lazy query's options. */
interface LazyStatementOptions {
	paramTypes?: readonly ParamType[];
	mode?: ResultMode;
	shape?: ShapeSpec | ShapeMapper;
	timeout?: number;
	signal?: AbortSignal;
	authToken?: unknown;
}

/** The statements of a set sent in one request (`batch`, `pipeline`, `transaction`): objects as they are, a lazy
 *  query's from its arguments. A lazy query's request settings would be lost in the call's request, so they throw. */
export function setStatements(
	queries: readonly (HttpStatement | LazyQuery<unknown, object>)[],
	entry: string,
	method: string,
): readonly HttpStatement[] {
	const out: HttpStatement[] = new Array(queries.length);
	for (let i = 0; i < queries.length; i++) {
		const q = queries[i]!;
		if (!isLazyQuery(q)) {
			out[i] = q as HttpStatement;
			continue;
		}
		const { sql, params, options } = q.toSQL() as {
			sql: string;
			params: readonly unknown[];
			options: LazyStatementOptions;
		};
		if (options.timeout != null || options.signal !== undefined || options.authToken !== undefined) {
			throw new Error(
				`${entry}: query ${i} of ${method}() sets timeout, signal or authToken, which apply to the whole request: pass them to ${method}(queries, options)`,
			);
		}
		out[i] = {
			sql,
			params,
			paramTypes: options.paramTypes,
			mode: options.mode as HttpResultMode,
			shape: options.shape,
		};
	}
	return out;
}

/** Settles each lazy query of `queries` with its result in `results`, as a lazy query passed to a wire entry's batch
 *  is: awaited after the call, it gives that result, and doesn't run again. */
export function adoptResults<T>(
	queries: readonly object[],
	results: Promise<readonly T[]>,
	pick: (result: T) => unknown = (r) => r,
): void {
	for (let i = 0; i < queries.length; i++) {
		const q = queries[i]!;
		if (isLazyQuery(q)) q.adopt(results.then((rs) => pick(rs[i]!)));
	}
}

/** Runs `prepare` for each statement of a set before anything is sent: one that fails names its index, as one that
 *  fails on the server does (`failedQueryIndex`), and as the wire entries' batch reports it. */
export function prepareEach<S, T>(statements: readonly S[], prepare: (statement: S) => T): T[] {
	return statements.map((s, i) => {
		try {
			return prepare(s);
		} catch (e) {
			if (e !== null && typeof e === 'object') (e as { failedQueryIndex?: number }).failedQueryIndex = i;
			throw e;
		}
	});
}

// SAVEPOINT / RELEASE / ROLLBACK TO and SET TRANSACTION are not listed: they are legit inside a transaction these
// clients run, and outside one the server rejects them itself. Best-effort lexical check: a leading comment evades it.
const TX_SQL = /^\s*(begin|start\s+transaction|commit|end|rollback(?!\s+to\b)|abort|prepare\s+transaction)\b/i;

/** The transaction-control keyword `sql` starts with (BEGIN, COMMIT, …), upper-cased, or undefined. */
export function transactionKeyword(sql: string): string | undefined {
	const m = TX_SQL.exec(sql);
	return m ? m[1]!.toUpperCase() : undefined;
}

/** Runs a request (`run`: the fetch and the reading of its body) under a per-query `timeout` combined with the
 *  caller's `signal`. The expiry aborts with the wire driver's error, tagged QUERY_TIMEOUT, so callers can tell it from
 *  their own abort. Once the request settles, the timer is cleared and the listener on the caller's signal removed, as
 *  the wire driver does: a pending timer keeps the process alive until it fires, and a listener left on a long-lived
 *  signal keeps every request's controller with it. Not AbortSignal.any (Node 20.3+; the package supports Node 18),
 *  nor AbortSignal.timeout (its DOMException TimeoutError isn't the wire driver's error). */
export async function withTimeout<T>(
	o: { timeout?: number; signal?: AbortSignal },
	run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	if (o.timeout == null) return run(o.signal);
	const ac = new AbortController();
	const sig = o.signal;
	const onAbort = () => ac.abort(sig!.reason);
	if (sig?.aborted) ac.abort(sig.reason);
	else sig?.addEventListener('abort', onAbort, { once: true });
	const timeout = o.timeout;
	const timer = setTimeout(
		() => ac.abort(Object.assign(new Error(`query timed out after ${timeout}ms`), { code: 'QUERY_TIMEOUT' })),
		timeout,
	);
	try {
		return await run(ac.signal);
	} finally {
		clearTimeout(timer);
		sig?.removeEventListener('abort', onAbort);
	}
}

/** A result's row mapper (null in buffer/raw mode) and column names */
export interface ResultPlan {
	mapper: RowMapper | null;
	columns: string[];
}

/** The column plans and row mappers of one client, for results whose column descriptions are of type `F`. */
export class ResultPlanner<F> {
	readonly decoders: Map<number, Decoder>;
	readonly rowMappers: RowMappers;
	private readonly defaults: DecodeDefaults;
	/** A column's OID for planning: 0 (a type the transport can't name) reads as text */
	private readonly planOid: (f: F) => number;

	constructor(
		config: DecodeConfig,
		private readonly oidOf: (f: F) => number,
		private readonly nameOf: (f: F) => string,
	) {
		this.decoders = buildDecoders(config.types, config.jsonBigints);
		this.rowMappers = new RowMappers(config.decode, this.decoders);
		this.defaults = {
			temporal: config.temporal ?? 'date',
			int8: config.int8 ?? 'bigint',
			textValues: config.textValues ?? false,
		};
		this.planOid = (f) => oidOf(f) || 25;
	}

	resolveCols(cols: CodegenCol[]): CodegenCol[] {
		return withDecodeDefaults(cols, this.defaults);
	}

	/** The columns of a result: the shape's when given, its 'unknown' ones resolved positionally against the
	 *  reported types first (the passes after key off the real OID), else the reported ones. Reconciling a shape
	 *  (`plan`) keeps OID 0 instead: there it means the declared type stands. */
	planCols(fields: readonly F[], shape: ShapeSpec | ShapeMapper | undefined): CodegenCol[] {
		if (shape) return this.resolveCols(mergeUnknownCols(shapeTextCols(shape), fields, this.planOid));
		const cols: CodegenCol[] = new Array(fields.length);
		for (let i = 0; i < fields.length; i++) cols[i] = { name: this.nameOf(fields[i]!), oid: this.planOid(fields[i]!) };
		return this.resolveCols(cols);
	}

	/** The plan of a declared shape: resolved once per shape object */
	shapePlan(shape: ShapeSpec | ShapeMapper): ShapePlan {
		return this.rowMappers.plan(shape, () => this.resolveCols(shapeTextCols(shape)));
	}

	/** The row mapper and columns of a result. Cached, cheapest first: a static shape by identity (a column whose real
	 *  type differs from the declared one is read by its real type, shape-compat.ts), then `keyed`, which looks a
	 *  plain result's mapper up by a key of its description (RowDescription bytes, a `fields` JSON) and builds it
	 *  from the columns on a miss, then the resolved columns. buffer/raw modes have no mapper. */
	plan(
		fields: readonly F[],
		shape: ShapeSpec | ShapeMapper | undefined,
		mode: 'array' | 'object' | 'buffer' | 'raw' | 'wire',
		keyed?: (mode: 'array' | 'object', cols: () => CodegenCol[]) => RowMapper,
	): ResultPlan {
		const plan = shape ? this.shapePlan(shape) : undefined;
		// a shape is positional: one of another width throws in every mode, as on the wire
		if (plan) checkShapeWidth(plan.cols.length, fields, this.nameOf);
		if (plan && !plan.deferred) {
			const columns = this.rowMappers.names(plan);
			if (mode !== 'array' && mode !== 'object') return { mapper: null, columns };
			const real = this.rowMappers.reconciledBy(plan, fields, this.oidOf, (cols) => this.resolveCols(cols));
			return { mapper: this.rowMappers.reconciledMapper(real, mode), columns };
		}
		if (mode !== 'array' && mode !== 'object') {
			return { mapper: null, columns: plan ? this.rowMappers.names(plan) : this.namesOf(fields) };
		}
		if (!plan && keyed) {
			return { mapper: keyed(mode, () => this.planCols(fields, undefined)), columns: this.namesOf(fields) };
		}
		const cols = this.planCols(fields, shape);
		const columns: string[] = new Array(cols.length);
		for (let i = 0; i < cols.length; i++) columns[i] = cols[i]!.name;
		return { mapper: this.rowMappers.forCols(cols, mode), columns };
	}

	/** For a result without a row description, which `plan` never sees: throws when a shape was given (shape-compat.ts) */
	checkNoColumns(shape: ShapeSpec | ShapeMapper | undefined): void {
		if (shape) checkShapeWidth(this.shapePlan(shape).cols.length, [], this.nameOf);
	}

	private namesOf(fields: readonly F[]): string[] {
		const names: string[] = new Array(fields.length);
		for (let i = 0; i < fields.length; i++) names[i] = this.nameOf(fields[i]!);
		return names;
	}
}

addBrand(ResultPlanner, 'ResultPlanner');
