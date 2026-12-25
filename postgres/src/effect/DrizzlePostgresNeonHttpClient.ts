// Drizzle Postgres over Neon's SQL-over-HTTP endpoint (@drizzle-team/postgres/neon-http) as an Effect SqlClient. Each
// statement is one request, which commits on its own. HTTP holds no session, so there are no interactive
// transactions: withTransaction and reserve fail, and afterCommit dies. `batch` runs statements as one transaction in
// one request, and `parallel` sends each as its own request. Neon's HTTP API has no request that runs
// statements without a transaction, so there is no `pipeline`, as the async client has none. For transactions you
// write as code, use the Neon WebSocket client.
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import type * as Client from 'effect/sql/SqlClient';
import type { Connection as SqlConnection } from 'effect/sql/SqlConnection';
import type { SqlError } from 'effect/sql/SqlError';
import type * as Statement from 'effect/sql/Statement';
import type { NeonHttpClient, NeonHttpQueryOptions } from '../neon-http.ts';
import type { HttpStatement } from '../stateless.ts';
import type { BatchOptions } from '../types.ts';
import { type FromClientOptions, type HttpQueryOf, makeService } from './http-service.ts';
import { type BatchItem, clientLayer, type ItemResults, type SettledResults } from './shared.ts';

export type { FromClientOptions } from './http-service.ts';
export type { ItemResult, ItemResults, QueryEffect, SettledResults } from './shared.ts';

export const TypeId = '~@drizzle/postgres/DrizzlePostgresNeonHttpClient';
export type TypeId = typeof TypeId;

/** A SqlClient over Neon's HTTP endpoint. Every statement is a request; `batch` sends its statements in one request,
 *  `parallel` each in its own. Interrupting an Effect aborts its requests. Its layers provide it under both this
 *  service and SqlClient. */
export interface DrizzlePostgresNeonHttpClient extends Client.Base {
	readonly [TypeId]: TypeId;
	/** SqlClient.withTransaction, which fails: HTTP holds no session, so there are no interactive transactions. Use
	 *  `batch` for statements that run as one transaction. */
	readonly withTransaction: <R, E, A>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SqlError, R>;
	/** SqlClient.reserve, which fails: HTTP holds no session to reserve. */
	readonly reserve: Effect.Effect<SqlConnection, SqlError, Scope.Scope>;
	/** SqlClient.afterCommit, which dies: without transactions there is no commit to run it after. */
	readonly afterCommit: <R>(effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>;

	/** The client that sends the requests. */
	readonly client: NeonHttpClient;
	/** Runs one statement, which commits on its own. The result type follows `mode` and `shape`, as the client's
	 *  `query` types it. */
	readonly query: NeonHttpQuery;
	/** SqlClient.batch, which also takes `query` Effects and statements in object form: runs the items as one
	 *  transaction in one request, all or nothing, and gives each one's value in order (a Statement's rows, the
	 *  others' results). A failure fails the whole batch, with the first error. */
	readonly batch: {
		// SqlClient.batch's own
		<const S extends ReadonlyArray<Statement.Statement<any>>>(statements: S): Effect.Effect<
			{ readonly [K in keyof S]: Effect.Success<S[K]> },
			SqlError
		>;
		<const Q extends ReadonlyArray<NeonBatchElement>>(
			items: Q,
			options?: BatchOptions & NeonRequestOptions,
		): Effect.Effect<ItemResults<Q>, SqlError>;
	};
	/** Runs each statement as its own request, all at once, without a transaction, so each commits on its own, and
	 *  gives each one's outcome in order: its result, or its error. */
	readonly parallel: <const Q extends ReadonlyArray<NeonBatchElement>>(
		items: Q,
		options?: NeonRequestOptions,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
}

/** The settings of a request besides the ones that Effect replaces: the bearer token, in place of the client's. */
export type NeonRequestOptions = Pick<NeonHttpQueryOptions, 'authToken'>;

/** One statement of `batch` or `parallel` in object form. `paramTypes` declares its parameter types, which are sent as
 *  casts in the SQL: Neon's protocol has no field for them. */
export type NeonBatchQuery = HttpStatement;

/** What `batch` and `parallel` take: statements in object form, Statements, which give their rows, and `query`
 *  Effects, mixed in one array. A `query`'s own `authToken` fails the call: the request's applies. */
export type NeonBatchElement = NeonBatchQuery | BatchItem;

/** The query options without the ones that Effect replaces: interrupt the Effect to cancel it. */
export type NeonHttpStatementOptions = Omit<NeonHttpQueryOptions, 'signal' | 'timeout'>;

/** The client's `query`, as an Effect: the same overloads. Options may come as the second argument. */
export type NeonHttpQuery = HttpQueryOf<Omit<NeonHttpStatementOptions, 'mode' | 'shape'>>;

export const DrizzlePostgresNeonHttpClient = Context.Service<
	DrizzlePostgresNeonHttpClient,
	DrizzlePostgresNeonHttpClient & Client.SqlClient
>('@drizzle/postgres/DrizzlePostgresNeonHttpClient');

/** Creates the client over a Neon HTTP client. */
export const fromClient = Effect.fnUntraced(
	function*(client: NeonHttpClient, options: FromClientOptions = {}) {
		const run = yield* makeService(client, 'drizzle-postgres-neon-http', options);
		return Object.assign(run.base, {
			[TypeId]: TypeId,
			client,
			withTransaction: run.withTransaction,
			afterCommit: run.afterCommit,
			query: run.query as NeonHttpQuery,
			batch: run.batch as DrizzlePostgresNeonHttpClient['batch'],
			parallel: run.parallel as DrizzlePostgresNeonHttpClient['parallel'],
		}) as DrizzlePostgresNeonHttpClient & Client.SqlClient;
	},
);

/** A layer of a client built by `build`, under both this service and SqlClient. */
export const layerFrom = <E, R>(build: Effect.Effect<DrizzlePostgresNeonHttpClient & Client.SqlClient, E, R>) =>
	clientLayer(DrizzlePostgresNeonHttpClient, build);

/** A layer over a Neon HTTP client that the caller created. */
export const layerFromClient = (client: NeonHttpClient, options?: FromClientOptions) =>
	layerFrom(fromClient(client, options));
