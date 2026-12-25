// Drizzle Postgres over the httpostgres gateway (@drizzle-team/postgres/http) as an Effect SqlClient. Each statement is
// one request, which commits on its own. HTTP holds no session, so there are no interactive transactions:
// withTransaction and reserve fail, and afterCommit dies. `batch` runs statements as one transaction in one request,
// `pipeline` runs them in one request without one, and `parallel` sends each as its own request. For transactions you
// write as code, use the TCP, Neon WebSocket or Aurora clients.
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import type * as Client from 'effect/sql/SqlClient';
import type { Connection as SqlConnection } from 'effect/sql/SqlConnection';
import type { SqlError } from 'effect/sql/SqlError';
import type * as Statement from 'effect/sql/Statement';
import type { HttpClient, HttpQueryOptions } from '../http.ts';
import type { HttpStatement as StatelessStatement } from '../stateless.ts';
import type { BatchOptions } from '../types.ts';
import { type FromClientOptions, type HttpQueryOf, makeService } from './http-service.ts';
import { type BatchItem, clientLayer, type ItemResults, type SettledResults } from './shared.ts';

export type { FromClientOptions } from './http-service.ts';
export type { ItemResult, ItemResults, QueryEffect, SettledResults } from './shared.ts';

export const TypeId = '~@drizzle/postgres/DrizzlePostgresHttpClient';
export type TypeId = typeof TypeId;

/** A SqlClient over the httpostgres gateway. Every statement is a request; `batch` and `pipeline` send theirs in one
 *  request, `parallel` each in its own. Interrupting an Effect aborts its requests. Its layers provide it under both
 *  this service and SqlClient. */
export interface DrizzlePostgresHttpClient extends Client.Base {
	readonly [TypeId]: TypeId;
	/** SqlClient.withTransaction, which fails: HTTP holds no session, so there are no interactive transactions. Use
	 *  `batch` for statements that run as one transaction. */
	readonly withTransaction: <R, E, A>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SqlError, R>;
	/** SqlClient.reserve, which fails: HTTP holds no session to reserve. */
	readonly reserve: Effect.Effect<SqlConnection, SqlError, Scope.Scope>;
	/** SqlClient.afterCommit, which dies: without transactions there is no commit to run it after. */
	readonly afterCommit: <R>(effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>;

	/** The client that sends the requests. */
	readonly client: HttpClient;
	/** Runs one statement, which commits on its own. The result type follows `mode` and `shape`, as the client's
	 *  `query` types it. */
	readonly query: HttpQuery;
	/** SqlClient.batch, which also takes `query` Effects and statements in object form: runs the items as one
	 *  transaction in one request, all or nothing, and gives each one's value in order (a Statement's rows, the
	 *  others' results). A failure fails the whole batch, with the first error. */
	readonly batch: {
		// SqlClient.batch's own
		<const S extends ReadonlyArray<Statement.Statement<any>>>(statements: S): Effect.Effect<
			{ readonly [K in keyof S]: Effect.Success<S[K]> },
			SqlError
		>;
		<const Q extends ReadonlyArray<HttpElement>>(
			items: Q,
			options?: BatchOptions & HttpRequestOptions,
		): Effect.Effect<ItemResults<Q>, SqlError>;
	};
	/** Runs the statements in one request without a transaction, so each commits on its own, and gives each one's
	 *  outcome in order: its result, or its error. Fails only when the request as a whole does. */
	readonly pipeline: <const Q extends ReadonlyArray<HttpElement>>(
		items: Q,
		options?: HttpRequestOptions,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
	/** Runs each statement as its own request, all at once, without a transaction, and gives each one's outcome in
	 *  order, as `pipeline` does. */
	readonly parallel: <const Q extends ReadonlyArray<HttpElement>>(
		items: Q,
		options?: HttpRequestOptions,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
}

/** The settings of a request besides the ones that Effect replaces: the bearer token, in place of the client's. */
export type HttpRequestOptions = Pick<HttpQueryOptions, 'authToken'>;

/** One statement of `batch`, `pipeline` or `parallel` in object form. `paramTypes` declares its parameter types, which
 *  the gateway takes as given. */
export type HttpStatement = StatelessStatement;

/** What `batch`, `pipeline` and `parallel` take: statements in object form, Statements, which give their rows, and
 *  `query` Effects, mixed in one array. A `query`'s own `authToken` fails the call: the request's applies. */
export type HttpElement = HttpStatement | BatchItem;

/** The query options without the ones that Effect replaces: interrupt the Effect to cancel it. */
export type HttpStatementOptions = Omit<HttpQueryOptions, 'signal' | 'timeout'>;

/** The client's `query`, as an Effect: the same overloads. Options may come as the second argument. */
export type HttpQuery = HttpQueryOf<Omit<HttpStatementOptions, 'mode' | 'shape'>>;

export const DrizzlePostgresHttpClient = Context.Service<
	DrizzlePostgresHttpClient,
	DrizzlePostgresHttpClient & Client.SqlClient
>('@drizzle/postgres/DrizzlePostgresHttpClient');

/** Creates the client over a gateway client. */
export const fromClient = Effect.fnUntraced(
	function*(client: HttpClient, options: FromClientOptions = {}) {
		const run = yield* makeService(client, 'drizzle-postgres-http', options);
		return Object.assign(run.base, {
			[TypeId]: TypeId,
			client,
			withTransaction: run.withTransaction,
			afterCommit: run.afterCommit,
			query: run.query as HttpQuery,
			batch: run.batch as DrizzlePostgresHttpClient['batch'],
			pipeline: run.pipeline(client.pipeline.bind(client) as never) as DrizzlePostgresHttpClient['pipeline'],
			parallel: run.parallel as DrizzlePostgresHttpClient['parallel'],
		}) as DrizzlePostgresHttpClient & Client.SqlClient;
	},
);

/** A layer of a client built by `build`, under both this service and SqlClient. */
export const layerFrom = <E, R>(build: Effect.Effect<DrizzlePostgresHttpClient & Client.SqlClient, E, R>) =>
	clientLayer(DrizzlePostgresHttpClient, build);

/** A layer over a gateway client that the caller created. */
export const layerFromClient = (client: HttpClient, options?: FromClientOptions) =>
	layerFrom(fromClient(client, options));
