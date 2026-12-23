// What the Effect services over HTTP share: the SqlClient over a client's requests, the `query` overloads and the
// Effects that run a client's requests, each in its span. The gateway's service (DrizzlePostgresHttpClient.ts) and
// Neon's (DrizzlePostgresNeonHttpClient.ts) are built from them. No client's code is loaded here: each service's module
// takes its client from the caller.
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Client from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import { addBrand } from '../brand.ts';
import { splitArgs } from '../query-args.ts';
import type { HttpStatement } from '../stateless.ts';
import type {
	HttpAnyOptions,
	HttpArrayOptions,
	HttpBufferOptions,
	HttpObjectOptions,
	HttpRawOptions,
	HttpShapeOptions,
	QueryArgs,
	QueryArgsWith,
	QueryResult,
} from '../types.ts';
import {
	type BatchItem,
	type ClientSettings,
	type ItemsOf,
	onItems,
	type QueryEffect,
	RequestConnection,
	spanAttributesOf,
	statementSettings,
	toSqlError,
	valuesOf,
	withSqlSpan,
} from './shared.ts';

/** The client's `query`, as an Effect: the same overloads. `B` is what a query takes besides `mode` and `shape`.
 *  Options may come as the second argument. */
export interface HttpQueryOf<B> {
	<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<B, K>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a union of options keeps
	(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<B>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(sql: string, ...args: QueryArgs<HttpArrayOptions<B>, readonly unknown[]>): QueryEffect<QueryResult<unknown[]>>;
	(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<B>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<B>, readonly unknown[]>
	): QueryEffect<QueryResult<(Buffer | null)[]>>;
	(sql: string, ...args: QueryArgsWith<HttpRawOptions<B>, readonly unknown[]>): QueryEffect<QueryResult<Buffer>>;
	// options whose `mode` isn't known statically: rows typed `unknown`, as the client's `query` types them
	(sql: string, ...args: QueryArgs<HttpAnyOptions<B>, readonly unknown[]>): QueryEffect<QueryResult<unknown>>;
}

export type FromClientOptions = ClientSettings;

/** What `batch`, `pipeline` and `parallel` take: statements in object form, Statements and `query` Effects */
type HttpItem = HttpStatement | BatchItem;

type Settled = PromiseSettledResult<QueryResult<unknown>>[];
// The clients' implementations, not their overloads: per-call options are dynamic
type SetCall<R> = (statements: readonly HttpStatement[], options: object & { signal: AbortSignal }) => Promise<R>;

/** What both clients have, as their implementations take it */
interface AnyClient {
	execute(sql: string, params: readonly unknown[], options: object): Promise<QueryResult<unknown>>;
	batch(statements: readonly HttpStatement[], options: object): Promise<QueryResult<unknown>[]>;
	parallel(statements: readonly HttpStatement[], options: object): Promise<Settled>;
	serverTarget(): { host: string; port: number; database?: string | undefined };
}

// No connection to lose: an error that is no PgError (a failed request, a rejected statement) is an UnknownError.
const READY = { state: 'ready' };

// A `query` Effect's statement in object form, and its own bearer token, for `batch`, `pipeline` and `parallel`. One
// map for every service: a statement holds nothing of the service that made it, so any service's set can send it
const queryStatements = new WeakMap<object, { statement: HttpStatement; authToken: unknown }>();

const request = <A>(operation: string, f: (signal: AbortSignal) => Promise<A>) =>
	Effect.tryPromise({ try: f, catch: (e) => toSqlError(e, operation, READY) });

/** Effect's SqlConnection over a client: each statement is one request, which commits on its own. */
class HttpConnection extends RequestConnection {
	constructor(readonly client: AnyClient) {
		super();
	}

	protected result(operation: string, sql: string, params: ReadonlyArray<unknown>, mode: 'object' | 'array') {
		return request(operation, (signal) => this.client.execute(sql, params, { mode, signal }));
	}
	/** The statements in one request, as one transaction. */
	executeBatch(statements: ReadonlyArray<readonly [sql: string, params: ReadonlyArray<unknown>]>) {
		return Effect.map(
			request(
				'executeBatch',
				(signal) =>
					this.client.batch(statements.map(([sql, params]) => ({ sql, params, mode: 'object' as const })), { signal }),
			),
			(results) => results.map((r) => r.rows),
		);
	}
}
addBrand(HttpConnection, 'HttpConnection');

// What needs a session, which HTTP doesn't hold: interactive transactions, a reserved connection, and callbacks run
// after a commit
const noSession = (operation: string, what: string) =>
	new Error(
		`${operation} is not available over HTTP, which holds no session for ${what}: use batch for statements that run as one transaction, or a wire-protocol client`,
	);

/** The service over a client: a SqlClient whose statements are requests, with `query`, `batch`, `parallel` and the
 *  `pipeline` of a client that has one. withTransaction and reserve fail, and afterCommit dies: HTTP holds no session. */
export const makeService = Effect.fnUntraced(function*(
	client: object,
	driver: string,
	options: FromClientOptions,
) {
	const c = client as AnyClient;
	const target = c.serverTarget();
	const spanAttributes = spanAttributesOf(options, [
		['db.namespace', target.database],
		['server.address', target.host],
		['server.port', target.port],
		['driver', driver],
	]);
	const connection = new HttpConnection(c);
	const base = yield* Client.make({
		acquirer: Effect.succeed(connection),
		borrower: (f) => f(connection),
		transactionAcquirer: Effect.fail(toSqlError(noSession('reserve', 'a connection of its own'), 'reserve', READY)),
		...statementSettings(options),
		spanAttributes,
		driver,
	});
	const withTransaction = <R, E, A>(_self: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
		Effect.fail(toSqlError(noSession('withTransaction', 'a transaction'), 'withTransaction', READY));
	const afterCommit = <R>(_effect: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> =>
		Effect.die(noSession('afterCommit', 'a transaction to commit'));

	const query = (sql: string, paramsOrOptions?: readonly unknown[] | object, options?: object) => {
		const [params, opts] = splitArgs(paramsOrOptions, options) as [readonly unknown[], object];
		const effect = withSqlSpan(spanAttributes, 'execute', 1, (span) => {
			span.attribute('db.query.text', sql);
			return request('query', (signal) => c.execute(sql, params, { ...opts, signal }));
		});
		const { mode, shape, paramTypes, authToken } = opts as HttpStatement & { authToken?: unknown };
		queryStatements.set(effect, { statement: { sql, params, paramTypes, mode, shape }, authToken });
		return effect;
	};

	// A `query` with its own bearer token fails the call, as a lazy query with one does in the async client: the
	// request's applies.
	const itemsOf = (operation: string): ItemsOf<HttpStatement> => ({
		registered: (item, i) => {
			const registered = queryStatements.get(item);
			if (registered === undefined) return undefined;
			return registered.authToken === undefined ? registered.statement : toSqlError(
				new Error(
					`query ${i} of ${operation}() sets authToken, which applies to the whole request: pass it to ${operation}(items, options)`,
				),
				operation,
				READY,
			);
		},
		statement: ({ sql, params }) => ({ sql, params, mode: 'object' }),
		object: (item) => item as HttpStatement,
	});
	// A call of items: its requests in its span
	const callItems = <A>(
		method: string,
		operation: string,
		items: ReadonlyArray<HttpItem>,
		send: (statements: readonly HttpStatement[], signal: AbortSignal) => Promise<A>,
	) =>
		onItems(
			spanAttributes,
			method,
			operation,
			items,
			itemsOf(operation),
			({ statements, values }) =>
				Effect.map(request(operation, (signal) => send(statements, signal)), (outcome) => [outcome, values] as const),
		);

	const batch = (items: ReadonlyArray<HttpItem>, options: object = {}) =>
		Effect.map(
			callItems('executeBatch', 'batch', items, (statements, signal) => c.batch(statements, { ...options, signal })),
			([results, values]) => valuesOf(results, values),
		);
	const settled =
		(operation: 'pipeline' | 'parallel', send: SetCall<Settled>) =>
		(items: ReadonlyArray<HttpItem>, options: object = {}) =>
			Effect.map(
				callItems(
					operation === 'pipeline' ? 'executePipeline' : 'executeParallel',
					operation,
					items,
					(statements, signal) => send(statements, { ...options, signal }),
				),
				([outcomes, values]) =>
					outcomes.map((o, i) =>
						o.status === 'fulfilled'
							? Result.succeed(values[i] === undefined ? o.value : values[i]!(o.value))
							: Result.fail(toSqlError(o.reason, operation, READY))
					),
			);
	return {
		base,
		withTransaction,
		afterCommit,
		query,
		batch,
		parallel: settled('parallel', c.parallel.bind(c)),
		/** For a client whose `pipeline` sends the statements in one request */
		pipeline: (send: SetCall<Settled>) => settled('pipeline', send),
	};
});
