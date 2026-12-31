// Effect's SqlClient contract implemented over the Drizzle Postgres pool and connections. This part is the same
// for every entry point; core-client.ts and the runtime client modules add make, layer and layerConfig.
import * as Arr from 'effect/Array';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Data from 'effect/Data';
import type * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import type * as Redacted from 'effect/Redacted';
import * as Result from 'effect/Result';
import type * as Scope from 'effect/Scope';
import * as Client from 'effect/sql/SqlClient';
import type { Connection as SqlConnection } from 'effect/sql/SqlConnection';
import { SqlError } from 'effect/sql/SqlError';
import type { Fragment } from 'effect/sql/Statement';
import * as Statement from 'effect/sql/Statement';
import * as Stream from 'effect/Stream';
import { addBrand, isBrand } from '../brand.ts';
import { bulkIsChunked, type BulkProgress, type Connection } from '../connection.ts';
import type { CursorOptions } from '../cursor.ts';
import { type RawParams, setTransactionSnapshotSql } from '../encode.ts';
import { PgError } from '../errors.ts';
import { metricAttributes } from '../plugin.ts';
import type { Pool } from '../pool.ts';
import { splitArgs } from '../query-args.ts';
import type { PgType } from '../spec.ts';
import type {
	AnyQueryOptions,
	AnyQueryResult,
	ArrayQueryOptions,
	BatchMetrics,
	BatchRunOptions,
	BatchStatement,
	BufferQueryOptions,
	ConnectConfig,
	DecodedQueryOptions,
	ObjectQueryOptions,
	PoolConfig,
	QueryArgs,
	QueryArgsWith,
	QueryOptions as PostgresQueryOptions,
	QueryResult,
	RawQueryOptions,
	ShapeQueryOptions,
	StreamOptions as PostgresStreamOptions,
	WireQueryOptions,
} from '../types.ts';
import {
	type BatchItem,
	clientLayer,
	type ClientSettings,
	type ItemResults,
	type ItemsOf,
	onItems,
	outsideTransaction,
	PostgresJson,
	type QueryEffect,
	type ResolvedItems,
	type SettledResults,
	spanAttributesOf,
	statementSettings,
	streamSqlSpan,
	toSqlError,
	type TransactionOptions,
	TransactionSnapshot,
	valuesOf,
	withSqlSpan,
	withTransactionSettings,
} from './shared.ts';

// Shared with the Aurora and HTTP clients, which load them from ./shared.ts without this client's connection code
export { makeCompiler, toSqlError } from './shared.ts';
export type { BatchItem, ItemResult, ItemResults, QueryEffect, SettledResults } from './shared.ts';

export const TypeId = '~@drizzle/postgres/DrizzlePostgresClient';
export type TypeId = typeof TypeId;

/** A SqlClient that runs on Drizzle Postgres. Its layers provide it under both this service and SqlClient.
 *
 *  Interrupting a statement that has a connection of its own (in a transaction, a bulk write, a COPY, a `snapshot`
 *  query, any statement of a pool without `pipeline`) cancels it on the server. One that shares a pipelined connection
 *  with other fibers' statements runs to the end, and its result is dropped. */
export interface DrizzlePostgresClient extends Client.Base {
	readonly [TypeId]: TypeId;
	readonly config: DrizzlePostgresClientConfig;
	/** The Drizzle Postgres pool that runs every statement. */
	readonly pool: Pool;
	/** Binds a value as jsonb, with the same signature as PgClient.json. */
	readonly json: (value: unknown) => Fragment;
	/** SqlClient.withTransaction with the async `transaction`'s settings. A nested call is a savepoint, which takes
	 *  none: given any, it dies. */
	readonly withTransaction: <R, E, A>(
		self: Effect.Effect<A, E, R>,
		options?: TransactionOptions,
	) => Effect.Effect<A, E | SqlError, R>;
	/** `pool.query` as an Effect, with the same overloads. Inside withTransaction it runs in the transaction. */
	readonly query: PostgresQuery;
	/** `pool.batch` in place of SqlClient.batch: runs Statements, `query` Effects and statements in object form as one
	 *  transaction in one round trip, all or nothing. Gives each item's value in order (a Statement's rows, the others'
	 *  results), and with `metrics` the batch's telemetry. Inside withTransaction it runs in a savepoint and takes no
	 *  options. An interrupt cancels it on the server, and it rolls back. A failure's `reason.cause` is the driver's
	 *  error, with `failedQueryIndex`. */
	readonly batch: {
		<const Q extends ReadonlyArray<PostgresBatchItem>>(
			items: Q,
			options: EffectQueryOptions<BatchRunOptions> & { metrics: true | 'ms' | 'us' },
		): Effect.Effect<ItemResults<Q> & { metrics: BatchMetrics }, SqlError>;
		<const Q extends ReadonlyArray<PostgresBatchItem>>(
			items: Q,
			options?: EffectQueryOptions<BatchRunOptions>,
		): Effect.Effect<ItemResults<Q> & { metrics?: BatchMetrics }, SqlError>;
	};
	/** `pool.pipeline`: runs the items back to back on one connection in one round trip, each in its own autocommit.
	 *  Gives one Result per item, in input order, its value as `batch` gives it: an item's error fails only its own.
	 *  Inside withTransaction it dies, as a transaction's statements can't commit on their own. It has a connection of
	 *  its own: an interrupt cancels on the server the statement it runs, and the rest don't run. */
	readonly pipeline: <const Q extends ReadonlyArray<PostgresBatchItem>>(
		items: Q,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
	/** `pool.parallel`: runs the items at once across pooled connections, each in its own autocommit. Gives one Result
	 *  per item, as `pipeline` does. Inside withTransaction it dies, as a transaction has one connection. An interrupt
	 *  aborts each item as it aborts a statement. */
	readonly parallel: <const Q extends ReadonlyArray<PostgresBatchItem>>(
		items: Q,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
	/** `pool.bulkInsert` as an Effect. Inside withTransaction it runs in the transaction. */
	readonly bulkInsert: <R = never>(
		table: string,
		columns: BulkColumns,
		rows: BulkRows,
		options?: BulkInsertOptions<R>,
	) => Effect.Effect<QueryResult<unknown>, BulkError, R>;
	/** `pool.bulkUpdate` as an Effect. Inside withTransaction it runs in the transaction. */
	readonly bulkUpdate: <R = never>(
		table: string,
		columns: BulkColumns,
		rows: BulkRows,
		options: BulkUpdateOptions<R>,
	) => Effect.Effect<QueryResult<unknown>, BulkError, R>;
	/** `pool.copyMany` as an Effect. Inside withTransaction it runs in the transaction. */
	readonly copyMany: <R = never>(
		table: string,
		columns: BulkColumns,
		rows: BulkRows,
		options?: CopyManyOptions<R>,
	) => Effect.Effect<QueryResult<unknown>, BulkError, R>;
	/** COPY … FROM STDIN with the payload read from a Stream. An interrupt or a failed source aborts the COPY, so none
	 *  of its rows remain. Inside withTransaction it runs in the transaction. */
	readonly copyFrom: <E, R>(
		sql: string,
		source: Stream.Stream<Uint8Array | string, E, R>,
	) => Effect.Effect<QueryResult<unknown>, SqlError | E, R>;
	/** COPY … TO STDOUT as a Stream of raw bytes. Closing the Stream early cancels the COPY, except inside
	 *  withTransaction, where the rest of it is read and dropped. */
	readonly copyTo: (sql: string, options?: { readonly highWaterMark?: number }) => Stream.Stream<Uint8Array, SqlError>;
	/** `pool.cursor` as a Stream of row batches of up to `fetchSize` rows. Inside withTransaction it runs in the
	 *  transaction and takes no `snapshot`. */
	readonly cursor: <Row = Record<string, unknown>>(options: CursorOptions) => Stream.Stream<Row[], SqlError>;
	/** `pool.stream` as a Stream of rows. Closing it early stops the statement. Inside withTransaction it runs in the
	 *  transaction and takes no `snapshot`. */
	readonly stream: <Row = unknown[]>(
		sql: string,
		...args: QueryArgs<StreamOptions, readonly unknown[]>
	) => Stream.Stream<Row, SqlError>;
}

/** An item of `batch`, `pipeline` and `parallel`: a Statement, which gives its rows, a `query` Effect or a statement in
 *  object form, which give their results. */
export type PostgresBatchItem = BatchItem | BatchStatement;

export type BulkColumns = Readonly<Record<string, PgType>>;
export type BulkRows = readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[];

/** A bulk call's options without the ones an interrupt replaces, with `onProgress` as an Effect. */
type EffectBulkOptions<O, R> = Omit<O, 'signal' | 'timeout' | 'cancelTimeout' | 'onProgress'> & {
	/** Runs after each chunk is confirmed, one at a time and in chunk order. The call returns after the last one. */
	readonly onProgress?: ((progress: BulkProgress) => Effect.Effect<void, never, R>) | undefined;
};
export type BulkInsertOptions<R = never> = EffectBulkOptions<NonNullable<Parameters<Connection['bulkInsert']>[3]>, R>;
export type BulkUpdateOptions<R = never> = EffectBulkOptions<Parameters<Connection['bulkUpdate']>[3], R>;
export type CopyManyOptions<R = never> = EffectBulkOptions<NonNullable<Parameters<Connection['copyMany']>[3]>, R>;
export type { BulkProgress };

/** Input that a bulk call rejects before the server sees it: empty columns, a `by` column that is not in
 *  `columns`, a value that can't be encoded as its column's type, or `atomic: false` inside a transaction. */
export class BulkInputError extends Data.TaggedError('BulkInputError')<{
	readonly operation: string;
	readonly message: string;
	readonly cause?: unknown;
}> {}

/** A failed chunk of a bulk call with `atomic: false` whose rows went out in more than one chunk. The chunks
 *  before it committed on their own: `committedRows` of the input rows stay written. */
export class BulkPartialError extends Data.TaggedError('BulkPartialError')<{
	readonly operation: string;
	readonly message: string;
	readonly committedRows: number;
	readonly error: SqlError | BulkInputError;
}> {}

addBrand(BulkInputError, 'BulkInputError');
addBrand(BulkPartialError, 'BulkPartialError');

export type BulkError = SqlError | BulkInputError | BulkPartialError;

/** `pool.query`'s options without the ones an interrupt replaces */
export type QueryOptions = Omit<PostgresQueryOptions, 'signal' | 'timeout' | 'cancel' | 'cancelTimeout' | 'trace'>;
/** `pool.stream`'s options without the ones an interrupt replaces */
export type StreamOptions = Omit<PostgresStreamOptions, 'signal' | 'timeout' | 'cancel' | 'cancelTimeout' | 'trace'>;
type Params = unknown[] | RawParams;

// A `query` Effect's statement in object form, for `batch`, `pipeline` and `parallel` to send. One map for every
// client: a statement holds nothing of the client that made it, so it runs on the connection of whichever client's
// set it is passed to, as a Statement does
const queryStatements = new WeakMap<object, readonly [sql: string, params: Params, options: QueryOptions]>();

/** A query option type of the async entry point without what an Effect has no use for: an interrupt replaces `timeout`,
 *  `signal` and `cancel`, and a failure's Cause keeps the caller's trace. */
type EffectQueryOptions<O> = O extends unknown ? Omit<O, 'signal' | 'timeout' | 'cancel' | 'cancelTimeout' | 'trace'>
	: never;

/** `query`: the row type follows `mode`, with the overloads of the async entry point's `query`. */
export interface PostgresQuery {
	<K extends string>(
		sql: string,
		...args: QueryArgsWith<EffectQueryOptions<ShapeQueryOptions<K>>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(
		sql: string,
		...args: QueryArgsWith<EffectQueryOptions<ShapeQueryOptions<string>>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(sql: string, ...args: QueryArgs<EffectQueryOptions<ArrayQueryOptions>>): QueryEffect<QueryResult<unknown[]>>;
	(
		sql: string,
		...args: QueryArgsWith<EffectQueryOptions<ObjectQueryOptions>>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(sql: string, ...args: QueryArgsWith<EffectQueryOptions<WireQueryOptions>>): QueryEffect<Uint8Array[]>;
	(
		sql: string,
		...args: QueryArgsWith<EffectQueryOptions<BufferQueryOptions>>
	): QueryEffect<QueryResult<(Buffer | null)[]>>;
	(sql: string, ...args: QueryArgsWith<EffectQueryOptions<RawQueryOptions>>): QueryEffect<QueryResult<Buffer>>;
	(sql: string, ...args: QueryArgs<EffectQueryOptions<DecodedQueryOptions>>): QueryEffect<QueryResult<unknown>>;
	(sql: string, ...args: QueryArgs<EffectQueryOptions<AnyQueryOptions>>): QueryEffect<AnyQueryResult>;
}

export type { TransactionOptions };

export const DrizzlePostgresClient = Context.Service<DrizzlePostgresClient, DrizzlePostgresClient & Client.SqlClient>(
	'@drizzle/postgres/DrizzlePostgresClient',
);

/** Effect-style names and types, as in @effect/sql-pg, plus the Drizzle Postgres settings that have no Effect equivalent. */
export interface DrizzlePostgresClientConfig extends ClientSettings {
	readonly url?: Redacted.Redacted | undefined;
	/** Alias for `url`. Setting both throws. */
	readonly connectionString?: Redacted.Redacted | undefined;
	readonly host?: string | undefined;
	readonly port?: number | undefined;
	/** A unix-domain socket path, used instead of host and port. */
	readonly path?: string | undefined;
	/** The driver's own setting, with the driver's meaning: `true` and `'require'` encrypt without verifying the
	 *  server certificate, `'verify-ca'` and `'verify-full'` verify it, an object goes to `tls.connect`. In
	 *  @effect/sql-pg `true` verifies: that is `'verify-full'` here. */
	readonly ssl?: ConnectConfig['ssl'] | undefined;
	readonly database?: string | undefined;
	readonly username?: string | undefined;
	readonly password?: Redacted.Redacted | undefined;
	readonly connectTimeout?: Duration.Input | undefined;
	/** How long an interrupted statement waits for the server's answer to its cancel (5 seconds by default). With none
	 *  by then, the connection closes: the statement may have run. */
	readonly cancelTimeout?: Duration.Input | undefined;
	readonly idleTimeout?: Duration.Input | undefined;
	readonly maxConnections?: number | undefined;
	readonly applicationName?: string | undefined;
	/** How long a statement waits for a free connection of the pool (30 seconds by default; 0 waits forever). */
	readonly acquireTimeout?: Duration.Input | undefined;
	/** Command-line options sent in the startup packet, such as `'-c search_path=app'`. */
	readonly options?: ConnectConfig['options'];
	/** The session's statement_timeout, sent at startup. */
	readonly statementTimeout?: Duration.Input | undefined;
	/** The session's idle_in_transaction_session_timeout, sent at startup. */
	readonly idleInTransactionSessionTimeout?: Duration.Input | undefined;
	readonly channelBinding?: ConnectConfig['channelBinding'];
	/** Adds Drizzle Postgres's per-query timings and sizes to each statement span, and turns on Effect's
	 *  SpanPropagationEnabled for the layer. Off by default, and then the driver collects no timings. */
	readonly metrics?: boolean | undefined;

	readonly decode?: ConnectConfig['decode'];
	readonly temporal?: ConnectConfig['temporal'];
	readonly int8?: ConnectConfig['int8'];
	readonly jsonBigints?: ConnectConfig['jsonBigints'];
	readonly textValues?: ConnectConfig['textValues'];
	readonly prepare?: ConnectConfig['prepare'];
	readonly pooler?: ConnectConfig['pooler'];
	readonly pipeline?: ConnectConfig['pipeline'];
	readonly types?: ConnectConfig['types'];
	readonly encode?: ConnectConfig['encode'];
	readonly binaryParams?: ConnectConfig['binaryParams'];
	readonly plugins?: ConnectConfig['plugins'];
	/** The pool's reconnect: on by default. `false` fails a statement as soon as its connect fails; the object tunes the
	 *  backoff and how long a statement waits for the database to come back (`acquireTimeoutMs`, 30 seconds by
	 *  default). */
	readonly reconnect?: PoolConfig['reconnect'] | undefined;
}

/** The client settings that apply on top of an existing pool. */
export type FromPoolOptions = Pick<
	DrizzlePostgresClientConfig,
	'spanAttributes' | 'transformResultNames' | 'transformQueryNames' | 'transformJson' | 'metrics'
>;

/** Creates a client over the pool that `acquire` yields, as `PgClient.fromPool` does. `acquire` runs in
 *  the client's scope, so `Effect.acquireRelease` ties the pool's lifetime to it, and `Effect.succeed`
 *  passes a pool that the caller owns and keeps open. */
export const fromPool = Effect.fnUntraced(
	function*(options: FromPoolOptions & { readonly acquire: Effect.Effect<Pool, SqlError, Scope.Scope> }) {
		const { acquire: acquirePool, ...config } = options;
		const pool = yield* acquirePool;
		// No connection is opened here: the first statement dials, as in @effect/sql-pg. So the layer builds while the
		// database is down, and a wrong address or login fails the first statement with a ConnectionError (or an
		// AuthenticationError) of operation `connect`.
		const target = yield* Effect.try({ try: () => pool.serverTarget(), catch: (e) => toSqlError(e, 'connect') });
		const { compiler, transformRows } = statementSettings(config);

		const poolConnection = Effect.uninterruptibleMask((restore) => {
			let acquired: Connection | undefined;
			return restore(acquire(pool, (conn) => {
				acquired = conn;
			})).pipe(
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						if (acquired) pool.release(acquired);
					})
				),
				Effect.tap((conn) => Effect.addFinalizer(() => Effect.sync(() => pool.release(conn)))),
			);
		});
		const metrics = config.metrics === true;
		const toTarget = (conn: Connection) => new TargetConnection(conn, metrics);
		const poolTarget = new TargetConnection(pool, metrics);
		const acquirer = Effect.map(poolConnection, toTarget);
		// A statement outside a transaction (SqlClient finds that one itself) runs where drizzle-orm's async session runs
		// it: as a pool query. Streams and `reserve` keep the acquirer.
		const borrower = <A, E, R>(f: (connection: SqlConnection) => Effect.Effect<A, E, R>) => f(poolTarget);

		const spanAttributes = spanAttributesOf(config, [
			['db.namespace', target.database],
			['server.address', target.host],
			['server.port', target.port],
			['driver', 'drizzle-postgres'],
		]);
		const client = yield* Client.make({
			acquirer,
			borrower,
			// Transactions are SqlClient's own, as in @effect/sql-pg: BEGIN on a connection that the transaction holds,
			// SAVEPOINT inside one, and COMMIT or ROLLBACK
			transactionAcquirer: acquirer,
			// the statements of the async client's transactions
			begin: (conn, statement) =>
				Effect.withFiber((fiber) => {
					const begin = conn.executeUnprepared(statement ?? 'begin', [], undefined);
					const snapshot = fiber.getRef(TransactionSnapshot);
					return snapshot === undefined
						? begin
						: Effect.andThen(begin, conn.executeUnprepared(setTransactionSnapshotSql(snapshot), [], undefined));
				}),
			savepoint: (name) => `savepoint ${name}`,
			rollback: 'rollback',
			rollbackSavepoint: (name) => `rollback to savepoint ${name}`,
			// a COMMIT that the server answers with ROLLBACK saved nothing
			commit: (conn) => (conn as TargetConnection).commit(),
			// a COMMIT that failed before it ran leaves the transaction open; the COMMIT's error is the one reported
			onCommitFailure: (conn) => Effect.ignore(conn.executeUnprepared('rollback', [], undefined)),
			// a connection that was lost has nothing left to roll back
			isTransaction: (conn) => ((conn as TargetConnection).target as Connection).state === 'ready',
			releaseSavepoint: (name) => `release savepoint ${name}`,
			compiler,
			spanAttributes,
			transformRows,
			driver: 'drizzle-postgres',
		});
		const transactionService = client.transactionService;

		// Where a call runs, as drizzle-orm's async session decides it: on the transaction's connection inside a
		// transaction, else on the pool.
		// A transaction that has ended fails the call, as a statement of SqlClient's does.
		const withTarget = <A, E, R>(f: (target: Pool | Connection) => Effect.Effect<A, E, R>) =>
			Effect.withFiber<A, E | SqlError, R>((fiber) => {
				const tx = Context.getOrUndefined(fiber.context, transactionService);
				return tx === undefined
					? f(pool)
					: Effect.flatMap(Client.activeTransactionConnection(tx), (conn) => f((conn as TargetConnection).target));
			});
		// `copyTo` streams on one connection: the transaction's, or one checked out for it
		const scopedConnection = withTarget((target) =>
			target === pool
				? Effect.map(acquirer, (sqlConnection) => sqlConnection.target as Connection)
				: Effect.succeed(target as Connection)
		);

		// A call of one statement, `text`, in its span, made as Effect makes a statement's: `method` is its
		// `effect.sql.method`
		const traced = <A, E, R>(method: string, text: string, effect: Effect.Effect<A, E, R>) =>
			withSqlSpan(spanAttributes, method, 1, (span) => {
				span.attribute('db.query.text', text);
				return effect;
			});

		const query = ((sql: string, params?: Params | QueryOptions, options?: QueryOptions) => {
			[params, options] = splitArgs(params, options);
			const effect = traced(
				'execute',
				sql,
				withTarget((target) =>
					run(
						target,
						'query',
						metrics,
						(cancel) => queryOn(target, sql, params, withMetrics({ ...options, ...cancel }, metrics)),
						options.snapshot !== undefined,
					)
				),
			);
			queryStatements.set(effect, [sql, params, options]);
			return effect;
		}) as PostgresQuery;

		// SqlClient's own transaction, in the calling fiber, with the settings in its BEGIN
		const withTransaction = withTransactionSettings(client, 'DrizzlePostgresClient');

		// A bulk call whose rows go out in more than one chunk with `atomic` runs them in a transaction: the open one, or
		// its own, which the driver queues in one piece.
		const bulk = <O extends { readonly chunk?: number; readonly atomic?: boolean }, R>(
			operation: BulkOperation,
			table: string,
			columns: BulkColumns,
			rows: BulkRows,
			options: EffectBulkOptions<O, R>,
			send: (
				// the pool or a connection: both take the same bulk calls
				target: Connection,
				options: Omit<EffectBulkOptions<O, R>, 'onProgress'> & {
					metrics?: boolean;
					onProgress?: (progress: BulkProgress) => void;
				},
			) => Promise<QueryResult<unknown>>,
		): Effect.Effect<QueryResult<unknown>, BulkError, R> => {
			const { onProgress, ...driverOptions } = options;
			const atomic = driverOptions.atomic !== false;
			const chunked = bulkIsChunked(operation, Object.keys(columns), rows, driverOptions.chunk);
			const call = withProgress(onProgress, (report) =>
				withTarget((target) => {
					const options = withMetrics(
						report === undefined ? driverOptions : { ...driverOptions, onProgress: report },
						metrics,
					);
					// a bulk call has a connection of its own: an interrupt cancels it on the server
					const effect = Effect.tryPromise({
						try: (signal) => send(target as Connection, { ...options, signal }),
						catch: (e) => toBulkError(e, operation, stateOf(target), !atomic && chunked),
					});
					return metrics ? annotateMetrics(effect) : effect;
				}));
			return traced(
				operation,
				table,
				Effect.flatMap(Effect.serviceOption(transactionService), (tx): Effect.Effect<
					QueryResult<unknown>,
					BulkError,
					R
				> => {
					if (Option.isNone(tx) || atomic || !chunked) return call;
					return Effect.fail(
						new BulkInputError({
							operation,
							message:
								`${operation}: atomic: false inside a transaction has no effect, because its chunks can't commit on their own. Leave atomic on, or run the call outside the transaction.`,
						}),
					);
				}),
			);
		};
		const bulkInsert = <R = never>(
			table: string,
			columns: BulkColumns,
			rows: BulkRows,
			options: BulkInsertOptions<R> = {},
		) =>
			bulk<NonNullable<Parameters<Connection['bulkInsert']>[3]>, R>(
				'bulkInsert',
				table,
				columns,
				rows,
				options,
				(conn, o) => conn.bulkInsert(table, columns, rows, o),
			);
		const bulkUpdate = <R = never>(
			table: string,
			columns: BulkColumns,
			rows: BulkRows,
			options: BulkUpdateOptions<R>,
		) =>
			bulk<Parameters<Connection['bulkUpdate']>[3], R>(
				'bulkUpdate',
				table,
				columns,
				rows,
				options,
				(conn, o) => conn.bulkUpdate(table, columns, rows, o),
			);
		const copyMany = <R = never>(
			table: string,
			columns: BulkColumns,
			rows: BulkRows,
			options: CopyManyOptions<R> = {},
		) =>
			bulk<NonNullable<Parameters<Connection['copyMany']>[3]>, R>(
				'copyMany',
				table,
				columns,
				rows,
				options,
				(conn, o) => conn.copyMany(table, columns, rows, o),
			);

		const copyFrom = <E, R>(sql: string, source: Stream.Stream<Uint8Array | string, E, R>) =>
			traced(
				'copyFrom',
				sql,
				Effect.scoped(Effect.gen(function*() {
					// The source runs in a fiber of this one, a chunk ahead of the driver, which reads them from `chunks`
					const chunks = yield* Queue.bounded<Uint8Array | string, SourceFailure | Cause.Done>(1);
					yield* Effect.forkScoped(
						Stream.runForEach(source, (chunk) => Queue.offer(chunks, chunk)).pipe(
							Effect.matchCauseEffect({
								onSuccess: () => Queue.end(chunks),
								onFailure: (cause) => {
									const failure = cause.reasons.find(Cause.isFailReason);
									return failure === undefined
										? Queue.failCause(chunks, cause as Cause.Cause<never>)
										: Queue.fail(chunks, new SourceFailure(failure.error));
								},
							}),
						),
					);
					// Drizzle Postgres turns a failed source into CopyFail and reports the server's error, so the source's own
					// failure is kept here to fail with it instead.
					let sourceFailure: { error: unknown } | undefined;
					// The driver call takes no AbortSignal. An interrupt ends the source instead, as a failed source does:
					// the driver sends CopyFail on the COPY's own connection, so no rows remain, and a source that never
					// ends can't hold the connection.
					const payload = (signal: AbortSignal) => ({
						[Symbol.asyncIterator]: () => ({
							next: async (): Promise<IteratorResult<Uint8Array | string>> => {
								if (signal.aborted) throw signal.reason;
								const exit = await Effect.runPromiseExit(Queue.take(chunks), { signal });
								if (Exit.isSuccess(exit)) return { done: false, value: exit.value };
								const failure = exit.cause.reasons.find(Cause.isFailReason)?.error;
								if (Cause.isDone(failure)) return { done: true, value: undefined };
								if (failure instanceof SourceFailure) {
									sourceFailure = { error: failure.error };
									throw failure;
								}
								throw signal.aborted ? signal.reason : Cause.squash(exit.cause);
							},
						}),
					});
					return yield* withTarget((target) => {
						const effect = Effect.tryPromise({
							try: (signal) => (target as Connection).copyFrom(sql, payload(signal), withMetrics({ signal }, metrics)),
							catch: (e) =>
								sourceFailure ? new SourceFailure(sourceFailure.error) : toSqlError(e, 'copyFrom', stateOf(target)),
						});
						return (metrics ? annotateMetrics(effect) : effect).pipe(
							Effect.catch((e): Effect.Effect<never, SqlError | E> =>
								e instanceof SourceFailure
									? Effect.fail(e.error as E)
									: e instanceof SqlError
									? Effect.fail(e)
									: Effect.die(e)
							),
						);
					});
				})),
			);

		const copyTo = (sql: string, options: { readonly highWaterMark?: number } = {}) =>
			streamSqlSpan(
				spanAttributes,
				'copyTo',
				sql,
				Stream.unwrap(Effect.map(scopedConnection, (conn) =>
					Stream.fromAsyncIterable({
						[Symbol.asyncIterator]: () => conn.copyTo(sql, options),
					}, (e) => toSqlError(e, 'copyTo', conn)))),
			);

		// `pool.cursor` and `pool.stream`, as in the async entry point: each checks out a connection for itself and
		// releases it when it's drained or closed, which closing the Stream does. Inside a transaction they run on its
		// connection.
		const cursor = <Row = Record<string, unknown>>(options: CursorOptions) =>
			streamSqlSpan(
				spanAttributes,
				'executeStream',
				options.sql,
				Stream.unwrap(withTarget((target) =>
					Effect.sync(() => {
						const serverCursor = (target as Pool).cursor<Row>(options);
						const batches = {
							[Symbol.asyncIterator]: () => ({
								next: async () => {
									const rows = await serverCursor.next();
									return rows === null ? { done: true, value: undefined } : { done: false, value: rows };
								},
								return: async () => {
									await serverCursor.close();
									return { done: true, value: undefined };
								},
							}),
						};
						return Stream.fromAsyncIterable(batches, (e) => toSqlError(e, 'cursor', stateOf(target)));
					})
				)),
			);
		const stream = <Row = unknown[]>(
			sql: string,
			paramsOrOptions?: readonly unknown[] | StreamOptions,
			streamOptions?: StreamOptions,
		) => {
			const [params, options] = splitArgs(paramsOrOptions, streamOptions);
			return streamSqlSpan(
				spanAttributes,
				'executeStream',
				sql,
				Stream.unwrap(withTarget((target) =>
					Effect.succeed(Stream.fromAsyncIterable(
						{ [Symbol.asyncIterator]: () => (target as Pool).stream<Row>(sql, params, options) },
						(e) => toSqlError(e, 'stream', stateOf(target)),
					))
				)),
			);
		};

		// `batch`'s, `pipeline`'s and `parallel`'s items as `pool.batch` takes them: a lazy query of the async pool, like a
		// statement in object form, as it is
		const itemsOf: ItemsOf<BatchStatement> = {
			registered: (item) => {
				const args = queryStatements.get(item);
				return args === undefined
					? undefined
					: withMetrics({ ...args[2], sql: args[0], params: args[1] } as BatchStatement, metrics);
			},
			statement: ({ sql, params }) => withMetrics({ sql, params: params as unknown[], mode: 'object' }, metrics),
			object: (item) => item as BatchStatement,
		};
		// Each result as its item's value, the batch's `metrics` kept
		const valuesWithMetrics = (
			results: QueryResult<unknown>[] & { metrics?: BatchMetrics },
			values: ResolvedItems<BatchStatement>['values'],
		) => {
			if (values.every((value) => value === undefined)) return results;
			const out: unknown[] & { metrics?: BatchMetrics } = valuesOf(results, values);
			if (results.metrics !== undefined) out.metrics = results.metrics;
			return out;
		};

		const batch = (items: ReadonlyArray<PostgresBatchItem>, options?: EffectQueryOptions<BatchRunOptions>) =>
			items.length === 0 && options === undefined
				? Effect.succeed([])
				: onItems(
					spanAttributes,
					'executeBatch',
					'batch',
					items,
					itemsOf,
					({ statements, values }) =>
						// a batch has a connection of its own: an interrupt cancels it on the server
						withTarget((target) =>
							Effect.tryPromise({
								try: (signal) =>
									target.batch(statements, { ...options, signal }).then((results) =>
										valuesWithMetrics(results, values)
									),
								catch: (e) => toSqlError(e, 'batch', stateOf(target)),
							})
						),
				);
		// `pool.pipeline` / `pool.parallel` outside a transaction, each item's outcome as a Result of its value
		const settled = (
			operation: 'pipeline' | 'parallel',
			items: ReadonlyArray<PostgresBatchItem>,
			message: string,
			run: (
				statements: BatchStatement[],
				signal: AbortSignal,
			) => Promise<PromiseSettledResult<QueryResult<unknown>>[]>,
		) =>
			outsideTransaction(client, message, () =>
				items.length === 0
					? Effect.succeed([])
					: onItems(
						spanAttributes,
						operation === 'pipeline' ? 'executePipeline' : 'executeParallel',
						operation,
						items,
						itemsOf,
						({ statements, values }) =>
							Effect.tryPromise({
								try: async (signal) =>
									(await run(statements, signal)).map((r, i) =>
										r.status === 'fulfilled'
											? Result.succeed(values[i] === undefined ? r.value : values[i]!(r.value))
											: Result.fail(toSqlError(r.reason, operation, POOLED))
									),
								// what rejects the call itself is having no connection to run on
								catch: (e) => toSqlError(e, operation),
							}),
					));
		const pipeline = (items: ReadonlyArray<PostgresBatchItem>) =>
			settled(
				'pipeline',
				items,
				"`pipeline` is not available in transactions: it runs each query in its own autocommit, which a transaction can't do",
				// on a connection of its own, as a batch: an interrupt cancels it on the server
				(statements, signal) => pool.pipeline(statements, { signal }),
			);
		const parallel = (items: ReadonlyArray<PostgresBatchItem>) =>
			settled(
				'parallel',
				items,
				'`parallel` is not available in transactions: it fans queries out across pooled connections, and a transaction has one connection',
				// each query as `query` runs one: one that shares a pipelined connection runs on
				(statements, signal) => pool.parallel(statements, pool.sharesQueries ? undefined : { signal }),
			);

		return Object.assign(client, {
			[TypeId]: TypeId,
			config,
			pool,
			json: (value: unknown) => Statement.fragment([PostgresJson(value)]),
			withTransaction,
			query,
			batch: batch as DrizzlePostgresClient['batch'],
			pipeline: pipeline as DrizzlePostgresClient['pipeline'],
			parallel: parallel as DrizzlePostgresClient['parallel'],
			bulkInsert,
			bulkUpdate,
			copyMany,
			copyFrom,
			copyTo,
			cursor,
			stream,
		}) as DrizzlePostgresClient & Client.SqlClient;
	},
);

// Waits for a pool connection. If the fiber is interrupted while it waits, the connection that
// arrives later goes straight back to the pool.
const acquire = (pool: Pool, onAcquired: (conn: Connection) => void) =>
	Effect.callback<Connection, SqlError>((resume, signal) => {
		pool.acquire().then(
			(conn) => {
				if (signal.aborted) return pool.release(conn);
				onAcquired(conn);
				resume(Effect.succeed(conn));
			},
			(e: unknown) => {
				if (!signal.aborted) resume(Effect.fail(toSqlError(e, 'acquire')));
			},
		);
	});

/** What a pool query's error is checked against: whether the pool's connection was lost shows in the error itself,
 *  which the driver marks. */
const POOLED = { state: 'ready' } as const;
const isPool = (target: Pool | Connection): target is Pool => isBrand<Pool>(target, 'Pool');
const stateOf = (target: Pool | Connection): { readonly state: string } => isPool(target) ? POOLED : target;

/** `options` with `metrics` on when the client collects them, else as they are. */
const withMetrics = <O extends object>(options: O, metrics: boolean): O =>
	metrics ? { metrics: true, ...options } : options;

/** `execute` on the pool or a connection, the call drizzle-orm's async session makes. */
const queryOn = (target: Pool | Connection, sql: string, params: Params, options: PostgresQueryOptions) =>
	(target as unknown as {
		execute(sql: string, params: Params, options: PostgresQueryOptions): PromiseLike<any>;
	}).execute(sql, params, options);

/** One statement as an Effect. An interrupt aborts it as @effect/sql-pg aborts one: on a connection of its own (a
 *  transaction's, the pool's without `pipeline`, or one a `snapshot` query takes) the server cancels it; one that
 *  shares a pipelined connection with other fibers' statements runs on, as a cancel could stop theirs, and its result
 *  is dropped. */
const run = <A>(
	target: Pool | Connection,
	operation: string,
	metrics: boolean,
	f: (cancel: { signal: AbortSignal } | undefined) => PromiseLike<A>,
	ownConnection = false,
): Effect.Effect<A, SqlError> => {
	const catcher = (e: unknown) => toSqlError(e, operation, stateOf(target));
	const effect = isPool(target) && !ownConnection && target.sharesQueries
		? Effect.tryPromise({ try: () => f(undefined), catch: catcher })
		: Effect.tryPromise({ try: (signal) => f({ signal }), catch: catcher });
	return metrics ? annotateMetrics(effect as Effect.Effect<QueryResult<unknown>, SqlError>) as typeof effect : effect;
};

/** Effect's SqlConnection over the pool or one of its connections: every statement is the `query` call that
 *  drizzle-orm's async session makes on it. */
class TargetConnection implements SqlConnection {
	constructor(readonly target: Pool | Connection, readonly metrics = false) {}

	private result<Row>(operation: string, sql: string, params: ReadonlyArray<unknown>, mode: 'object' | 'array') {
		return run(
			this.target,
			operation,
			this.metrics,
			(cancel) => queryOn(this.target, sql, params as unknown[], withMetrics({ mode, ...cancel }, this.metrics)),
		) as Effect.Effect<QueryResult<Row>, SqlError>;
	}

	commit(): Effect.Effect<void, SqlError> {
		return Effect.flatMap(
			this.result<unknown[]>('commit', 'commit', [], 'array'),
			(result) =>
				result.command === 'ROLLBACK'
					? Effect.fail(toSqlError(
						new Error(
							'COMMIT rolled back the transaction: a statement in it had failed, and its error was caught. Nothing in the transaction was saved.',
						),
						'commit',
					))
					: Effect.void,
		);
	}
	execute(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		const rows = Effect.map(this.result<Record<string, unknown>>('execute', sql, params, 'object'), (r) => r.rows);
		return transformRows ? Effect.map(rows, transformRows) : rows;
	}
	// SqlClient sends its transaction control statements through here: an error is named for the statement
	executeUnprepared(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		const control = /^(begin|savepoint|rollback|release)\b/i.exec(sql);
		if (control === null) return this.execute(sql, params, transformRows);
		return Effect.map(
			this.result<Record<string, unknown>>(control[1]!.toLowerCase(), sql, params, 'object'),
			(r) => r.rows,
		);
	}
	executeValues(sql: string, params: ReadonlyArray<unknown>) {
		return Effect.map(this.result<unknown[]>('execute', sql, params, 'array'), (r) => r.rows);
	}
	executeValuesUnprepared(sql: string, params: ReadonlyArray<unknown>) {
		return this.executeValues(sql, params);
	}
	executeRaw(sql: string, params: ReadonlyArray<unknown>) {
		return this.result<Record<string, unknown>>('executeRaw', sql, params, 'object');
	}
	// SqlClient streams through the acquirer, so the target is a connection; on the pool, the stream checks one out
	executeStream(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		const target = this.target;
		const streamOn = (conn: Connection) =>
			Stream.fromAsyncIterable(
				{ [Symbol.asyncIterator]: () => conn.stream<Record<string, unknown>>(sql, params, { mode: 'object' }) },
				(e) => toSqlError(e, 'executeStream', conn),
			);
		const rows = isPool(target)
			? Stream.unwrap(Effect.map(
				Effect.acquireRelease(acquire(target, () => {}), (conn) => Effect.sync(() => target.release(conn))),
				streamOn,
			))
			: streamOn(target);
		// transformRows keeps every row, so the fallback to `chunk` only satisfies the non-empty type.
		return transformRows
			? Stream.mapArray(rows, (chunk) => {
				const renamed = transformRows(chunk);
				return Arr.isReadonlyArrayNonEmpty(renamed) ? renamed : chunk;
			})
			: rows;
	}
}
addBrand(TargetConnection, 'TargetConnection');

const annotateMetrics = <A extends QueryResult<unknown> | Uint8Array[], E>(effect: Effect.Effect<A, E>) =>
	Effect.tap(
		effect,
		(result) =>
			'metrics' in result && result.metrics
				? Effect.annotateCurrentSpan(metricAttributes(result.metrics))
				: Effect.void,
	);

type BulkOperation = 'bulkInsert' | 'bulkUpdate' | 'copyMany';

/** Runs `run` with a progress callback that queues each report for `onProgress`. The reports run one at a time, in
 *  order, in this fiber's context, and the result waits for the last one, also when the call fails. */
const withProgress = <A, E, R>(
	onProgress: ((progress: BulkProgress) => Effect.Effect<void, never, R>) | undefined,
	run: (report: ((progress: BulkProgress) => void) | undefined) => Effect.Effect<A, E>,
): Effect.Effect<A, E, R> =>
	onProgress === undefined ? run(undefined) : Effect.gen(function*() {
		const reports = yield* Queue.unbounded<BulkProgress, Cause.Done>();
		const consumer = yield* Effect.forkChild(Stream.runForEach(Stream.fromQueue(reports), onProgress));
		const exit = yield* Effect.exit(run((progress) => void Queue.offerUnsafe(reports, progress)));
		yield* Queue.end(reports);
		yield* Fiber.join(consumer);
		return yield* exit;
	});

/** A driver error that is no PgError and leaves the connection usable came from the input. With `atomic: false` and
 *  more than one chunk, the driver reports how many rows the chunks before the failed one committed. */
const toBulkError = (
	cause: unknown,
	operation: BulkOperation,
	conn: { readonly state: string },
	partial: boolean,
): BulkError => {
	const sqlError = toSqlError(cause, operation, conn);
	const error = !(cause instanceof PgError) && sqlError.reason._tag === 'UnknownError'
		? new BulkInputError({ operation, message: sqlError.reason.message, cause })
		: sqlError;
	if (!partial) return error;
	const counted = cause as { insertedRows?: number; updatedRows?: number };
	const committedRows = counted.insertedRows ?? counted.updatedRows ?? 0;
	return new BulkPartialError({
		operation,
		message: `${operation}: ${committedRows} rows committed before a chunk failed: ${error.message}`,
		committedRows,
		error,
	});
};

class SourceFailure {
	constructor(readonly error: unknown) {}
}
addBrand(SourceFailure, 'SourceFailure');

/** A layer from an Effect that builds the client: provides it as DrizzlePostgresClient and as SqlClient, with
 *  Reactivity, and turns on span propagation when the client's `metrics` is on. */
export const layerFrom = <E, R>(
	build: Effect.Effect<DrizzlePostgresClient & Client.SqlClient, E, R>,
) =>
	// The driver can reach the statement span only when Effect propagates it.
	clientLayer(
		DrizzlePostgresClient,
		build,
		(context, client) => client.config.metrics ? Context.add(context, Statement.SpanPropagationEnabled, true) : context,
	);

/** A layer over a pool that the caller owns. Closing the layer's scope leaves the pool open. */
export const layerFromPool = (pool: Pool, options?: FromPoolOptions) =>
	layerFrom(fromPool({ ...options, acquire: Effect.succeed(pool) }));
