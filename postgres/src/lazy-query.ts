import { addBrand } from './brand.ts';
import type { QueryArgs, QueryOptions, QueryParams, QueryResult } from './types.ts';

/** What runs a lazy query's statement now: the client that built it (`execute`), or the connection of a `batch` or
 *  `pipeline` it was passed to. */
interface QueryRunner<O> {
	execute(sql: string, ...args: QueryArgs<O>): PromiseLike<unknown>;
}

/** A lazy, awaitable query returned by `query(...)` of every entry. Nothing runs until you `await` it, call
 *  `.execute()`, or pass it to `batch(...)` / `pipeline(...)` / `parallel(...)`. Execution is memoized — awaiting more
 *  than once runs it once, and awaiting it after a batch gives its result there. Awaited or `.execute()`d, it runs as
 *  `execute(...)` of the client that built it: a pool's on a shared, pipelined connection. Passed to `batch` /
 *  `pipeline` of a pool or a connection, it runs on that call's connection, so a set pipelines on one connection, a
 *  batch's BEGIN and COMMIT included; of an HTTP client, it goes in that call's request. `O` is the options of the
 *  entry that built it. */
export class LazyQuery<R = QueryResult<unknown>, O extends object = QueryOptions> implements PromiseLike<R> {
	/** The entry's query options, as a type only: a set takes the lazy queries of its own entry, whose options it
	 *  runs them with. */
	declare readonly '~options': (options: O) => O;
	private promise?: Promise<R>;
	constructor(
		private source: QueryRunner<O>,
		private sql: string,
		private params: QueryParams,
		private opts: O,
	) {}

	/** Inspect WITHOUT executing: the statement exactly as it will be sent (side-effect-free — the
	 *  query stays lazy). Preview a set with `queries.map(q => q.toSQL())`; note `batch()`
	 *  additionally wraps the set in BEGIN … COMMIT. */
	toSQL(): { sql: string; params: QueryParams; options: O } {
		return { sql: this.sql, params: this.params, options: this.opts };
	}

	/** Run now, returning the Promise. Idempotent — the same Promise every call. */
	execute(): Promise<R> {
		return (this.promise ??= this.source.execute(this.sql, this.params, this.opts) as Promise<R>);
	}

	/** @internal Run on the connection of a `batch` or `pipeline`. Enqueues synchronously — `batch` relies on that to
	 *  keep the set contiguous between BEGIN and COMMIT. */
	runOn(conn: QueryRunner<O>, metrics?: true | 'ms' | 'us'): Promise<R> {
		// the batch's `metrics` turns on this query's own metrics, unless the query already chose a unit
		const opts = metrics && !(this.opts as QueryOptions).metrics ? { ...this.opts, metrics } : this.opts;
		return (this.promise ??= conn.execute(this.sql, this.params, opts) as Promise<R>);
	}

	/** @internal Run on `client` with `defaults` under the query's own options: the `timeout` and `signal` of a
	 *  `pipeline` or `parallel`, which apply to each query that sets none. */
	runWith(client: QueryRunner<O>, defaults: Partial<O>): Promise<R> {
		return (this.promise ??= client.execute(this.sql, this.params, { ...defaults, ...this.opts }) as Promise<R>);
	}

	/** @internal Settle with `result`: what an HTTP client's batch, which sends the statement in its own request, gives
	 *  this query. Run already, it keeps its first result. */
	adopt(result: Promise<R>): void {
		if (this.promise) return;
		result.catch(() => {}); // awaited or not: the batch's own rejection reports a failure
		this.promise = result;
	}

	// PromiseLike surface: awaiting (or .then/.catch/.finally) forces execution via `execute()`.
	// oxlint-disable-next-line unicorn/no-thenable -- pg-compatible queries must be awaitable
	then<R1 = R, R2 = never>(
		onF?: ((v: R) => R1 | PromiseLike<R1>) | null,
		onR?: ((e: unknown) => R2 | PromiseLike<R2>) | null,
	): Promise<R1 | R2> {
		return this.execute().then(onF, onR);
	}
	catch<R2 = never>(onR?: ((e: unknown) => R2 | PromiseLike<R2>) | null): Promise<R | R2> {
		return this.execute().catch(onR);
	}
	finally(fn?: (() => void) | null): Promise<R> {
		return this.execute().finally(fn);
	}
}

addBrand(LazyQuery, 'LazyQuery');

/** @internal Whether a `batch` / `pipeline` / `parallel` element is a lazy query, not a `{ sql, params, ... }` object.
 *  By its method, not `instanceof`: drizzle-orm bundles a copy of this class. */
// oxlint-disable-next-line typescript/no-explicit-any -- `any`: a lazy query of any entry, whose options are invariant
export const isLazyQuery = (q: object): q is LazyQuery<any, any> =>
	typeof (q as { runOn?: unknown }).runOn === 'function';

/** @internal A batch element run on the batch's connection: a lazy query's own options, or an object's - which is its
 *  own options, its `sql` and `params` keys read by no option - over the call's `defaults`. */
export function runElement(
	q: LazyQuery<unknown> | BatchStatementLike,
	conn: QueryRunner<QueryOptions>,
	metrics?: true | 'ms' | 'us',
	defaults?: Partial<QueryOptions>,
): Promise<unknown> {
	if (isLazyQuery(q)) {
		const lazy = q as LazyQuery<unknown>;
		return defaults ? lazy.runWith(conn, defaults) : lazy.runOn(conn, metrics);
	}
	const s = defaults ? { ...defaults, ...q as BatchStatementLike } : q as BatchStatementLike;
	const opts = metrics && !s.metrics ? { ...s, metrics } : s;
	return conn.execute(s.sql, s.params ?? [], opts as QueryOptions) as Promise<unknown>;
}

interface BatchStatementLike {
	sql: string;
	params?: QueryParams;
	metrics?: QueryOptions['metrics'];
}

/** A lazy query of a `batch`, run on its connection: its error names its position in the batch as
 *  `failedQueryIndex`. */
export function runIndexed(
	query: LazyQuery<unknown> | BatchStatementLike,
	conn: QueryRunner<QueryOptions>,
	index: number,
	metrics?: true | 'ms' | 'us',
): Promise<QueryResult<unknown>> {
	return (runElement(query, conn, metrics) as Promise<QueryResult<unknown>>).catch((e: unknown) => {
		if (typeof e === 'object' && e !== null && (e as { failedQueryIndex?: number }).failedQueryIndex === undefined) {
			(e as { failedQueryIndex?: number }).failedQueryIndex = index;
		}
		throw e;
	});
}
