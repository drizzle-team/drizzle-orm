// Effect's SqlClient over the Aurora Data API (@drizzle-team/postgres/aurora). The Data API holds no connections:
// each statement is one HTTPS request, and a transaction is a transactionId that its statements carry. So a
// "connection" here is a client, and withTransaction's BEGIN, COMMIT and ROLLBACK become the Data API's
// BeginTransaction, CommitTransaction and RollbackTransaction calls; savepoints run as SQL inside the transaction.
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Client from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import type * as Statement from 'effect/sql/Statement';
import {
	type AuroraClient,
	type AuroraConfig,
	type AuroraQueryOptions as PlainAuroraQueryOptions,
	client,
} from '../aurora.ts';
import { addBrand } from '../brand.ts';
import { dollarToNamed, setTransactionSnapshotSql } from '../encode.ts';
import { isLazyQuery } from '../lazy-query.ts';
import { splitArgs } from '../query-args.ts';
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
	clientLayer,
	type ClientSettings,
	type CompiledStatement,
	compileStatement,
	isStatement,
	type ItemResults,
	makeCompiler,
	notAnItem,
	outsideTransaction,
	type QueryEffect,
	RequestConnection,
	type SettledResults,
	spanAttributesOf,
	statementSettings,
	toSqlError,
	type TransactionOptions,
	TransactionSnapshot,
	withSqlSpan,
	withTransactionSettings,
} from './shared.ts';

export { makeCompiler, toSqlError };
export type { BatchItem, ItemResult, ItemResults, QueryEffect, SettledResults, TransactionOptions } from './shared.ts';

export const TypeId = '~@drizzle/postgres/DrizzleAuroraClient';
export type TypeId = typeof TypeId;

/** A SqlClient over the Aurora Data API. Its layers provide it under both this service and SqlClient. */
export interface DrizzleAuroraClient extends Client.Base {
	readonly [TypeId]: TypeId;
	readonly config: DrizzleAuroraClientConfig;
	/** The Data API client that runs statements outside transactions. */
	readonly client: AuroraClient;
	/** SqlClient.withTransaction with the async `transaction`'s settings, in a Data API transaction. A nested call is a
	 *  savepoint, which takes none: given any, it dies. */
	readonly withTransaction: <R, E, A>(
		self: Effect.Effect<A, E, R>,
		options?: TransactionOptions,
	) => Effect.Effect<A, E | SqlError, R>;
	/** Runs one statement with the Aurora client's options. The result type follows `mode`. Inside withTransaction it
	 *  runs in the transaction. */
	readonly query: AuroraQuery;
	/** SqlClient.batch, which also takes `query` Effects and statements in object form: runs the items in one
	 *  transaction, all or nothing, and gives each one's value in order (a Statement's rows, the others' results).
	 *  `options` are the transaction's settings, as withTransaction takes them. Inside withTransaction it runs in a
	 *  savepoint and takes no options. */
	readonly batch: {
		// SqlClient.batch's own
		<const S extends ReadonlyArray<Statement.Statement<any>>>(statements: S): Effect.Effect<
			{ readonly [K in keyof S]: Effect.Success<S[K]> },
			SqlError
		>;
		<const Q extends ReadonlyArray<AuroraBatchItem>>(
			items: Q,
			options?: TransactionOptions,
		): Effect.Effect<ItemResults<Q>, SqlError>;
	};
	/** Runs the items at once, each as its own request in its own autocommit. Gives one Result per item, in input
	 *  order, its value as `batch` gives it: an item's error fails only its own. Inside withTransaction it dies, as a
	 *  transaction's statements can't commit on their own. */
	readonly parallel: <const Q extends ReadonlyArray<AuroraBatchItem>>(
		items: Q,
	) => Effect.Effect<SettledResults<Q>, SqlError>;
	/** BatchExecuteStatement: one statement over many parameter sets, for insert, update and delete. Inside
	 *  withTransaction it runs in the transaction. */
	readonly batchExecute: (
		sql: string,
		paramSets: unknown[][],
	) => Effect.Effect<{ updateResults: Array<{ generatedFields: unknown[] }> }, SqlError>;
}

/** The Aurora client's query options without the ones that Effect replaces: interrupt the Effect to cancel it. */
export type AuroraQueryOptions = Omit<PlainAuroraQueryOptions, 'signal' | 'timeout'>;

/** A statement in object form: the arguments of `query` */
export interface AuroraStatement extends AuroraQueryOptions {
	readonly sql: string;
	readonly params?: readonly unknown[] | undefined;
}

/** An item of `batch` and `parallel`: a Statement, which gives its rows, a `query` Effect or a statement in object
 *  form, which give their results. */
export type AuroraBatchItem = BatchItem | AuroraStatement;

/** The options of a query besides `mode` and `shape` */
type AuroraBaseOptions = Omit<AuroraQueryOptions, 'mode' | 'shape'>;

// A `query` Effect's statement, for `batch` and `parallel` to run on their own client. One map for every client: a
// statement holds nothing of the client that made it, so it runs in the transaction of whichever client's set it is
// passed to
const queryStatements = new WeakMap<
	object,
	readonly [sql: string, params: readonly unknown[], options: AuroraQueryOptions]
>();

/** The Aurora client's `query`, as an Effect: the same overloads. Options may come as the second argument. */
export interface AuroraQuery {
	<K extends string>(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions, K>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	// the same, not generic: the overload a union of options keeps
	(
		sql: string,
		...args: QueryArgsWith<HttpShapeOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(
		sql: string,
		...args: QueryArgs<HttpArrayOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<unknown[]>>;
	(
		sql: string,
		...args: QueryArgsWith<HttpObjectOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<Record<string, unknown>>>;
	(
		sql: string,
		...args: QueryArgsWith<HttpBufferOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<(Buffer | null)[]>>;
	(
		sql: string,
		...args: QueryArgsWith<HttpRawOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<Buffer>>;
	// options whose `mode` isn't known statically: rows typed `unknown`, as the client's `query` types them
	(
		sql: string,
		...args: QueryArgs<HttpAnyOptions<AuroraBaseOptions>, readonly unknown[]>
	): QueryEffect<QueryResult<unknown>>;
}

export const DrizzleAuroraClient = Context.Service<DrizzleAuroraClient, DrizzleAuroraClient & Client.SqlClient>(
	'@drizzle/postgres/DrizzleAuroraClient',
);

/** The Aurora client's settings, with the AWS secrets as Redacted, plus the SqlClient settings. */
export interface DrizzleAuroraClientConfig extends Omit<AuroraConfig, 'credentials'>, ClientSettings {
	readonly credentials?: {
		readonly accessKeyId: string;
		readonly secretAccessKey: Redacted.Redacted;
		readonly sessionToken?: Redacted.Redacted | undefined;
	} | undefined;
}

/** The client settings that apply on top of an existing AuroraClient. */
export type FromClientOptions = ClientSettings;

// The settings of SqlClient's BeginTransaction statement (`begin isolation level …`), and SqlClient's ROLLBACK, which
// become the Data API's calls. ROLLBACK TO SAVEPOINT runs as SQL in the transaction.
const BEGIN_SQL = /^\s*(?:begin|start\s+transaction)(?:\s+(?:transaction|work)\b)?\s*(.*?)\s*;?\s*$/is;
const ROLLBACK_SQL = /^\s*(?:rollback|abort)(?:\s+(?:transaction|work))?\s*;?\s*$/i;

/** One SqlClient connection: the base client, or a transaction once BEGIN has run on it. */
class AuroraConnection extends RequestConnection {
	tx: AuroraClient | undefined;

	constructor(readonly base: AuroraClient) {
		super();
	}

	get current(): AuroraClient {
		return this.tx ?? this.base;
	}

	private run<A>(operation: string, f: (client: AuroraClient, signal: AbortSignal) => Promise<A>) {
		const client = this.current;
		return Effect.tryPromise({
			try: (signal) => f(client, signal),
			catch: (e) => toSqlError(e, operation, client),
		});
	}

	/** BeginTransaction, then the transaction's modes and snapshot, as the async client's transaction sets them */
	begin(settings: string, snapshot?: string) {
		return this.run('begin', async (client) => {
			const tx = await client.openTransaction();
			this.tx = tx;
			if (settings) await tx.execute(`set transaction ${settings}`);
			if (snapshot !== undefined) await tx.execute(setTransactionSnapshotSql(snapshot));
			return [];
		});
	}

	/** CommitTransaction or RollbackTransaction. The transaction is over either way, so the connection is too. */
	end(operation: 'commit' | 'rollback') {
		return this.run(operation, async (tx) => {
			this.tx = undefined;
			await (operation === 'commit' ? tx.commitTransaction() : tx.rollbackTransaction());
		});
	}

	/** A Statement's `$n` placeholders are sent as the Data API's `:pN` ones. */
	protected result(operation: string, sql: string, params: ReadonlyArray<unknown>, mode: 'object' | 'array') {
		return this.run(operation, (client, signal) => client.execute(dollarToNamed(sql), params, { mode, signal }));
	}
	/** SqlClient's ROLLBACK of a transaction ends it with RollbackTransaction. */
	override executeUnprepared(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		if (params.length === 0 && this.tx !== undefined && ROLLBACK_SQL.test(sql)) {
			return Effect.as(this.end('rollback'), []);
		}
		return this.execute(sql, params, transformRows);
	}
}
addBrand(AuroraConnection, 'AuroraConnection');

/** Creates a client over an AuroraClient. */
export const fromClient = Effect.fnUntraced(
	function*(base: AuroraClient, options: FromClientOptions & Partial<DrizzleAuroraClientConfig> = {}) {
		const config = options as DrizzleAuroraClientConfig;
		const { compiler, transformRows } = statementSettings(config);
		const target = base.serverTarget();
		const spanAttributes = spanAttributesOf(config, [
			['db.namespace', target.database],
			['server.address', target.host],
			['server.port', target.port],
			['driver', 'drizzle-postgres-aurora'],
		]);

		// Statements outside transactions share one stateless connection; a transaction gets one of its own.
		const shared = new AuroraConnection(base);
		const client = yield* Client.make({
			acquirer: Effect.succeed(shared),
			transactionAcquirer: Effect.sync(() => new AuroraConnection(base)),
			compiler,
			begin: (conn, statement) =>
				Effect.withFiber((fiber) =>
					Effect.asVoid(
						(conn as AuroraConnection).begin(
							statement === undefined ? '' : BEGIN_SQL.exec(statement)?.[1] ?? '',
							fiber.getRef(TransactionSnapshot),
						),
					)
				),
			commit: (conn) => (conn as AuroraConnection).end('commit'),
			isTransaction: (conn) => (conn as AuroraConnection).tx !== undefined,
			// the statements of the async client's savepoints
			savepoint: (name) => `savepoint ${name}`,
			rollbackSavepoint: (name) => `rollback to savepoint ${name}`,
			releaseSavepoint: (name) => `release savepoint ${name}`,
			spanAttributes,
			transformRows,
			driver: 'drizzle-postgres-aurora',
		});

		// A transaction that has ended fails the call, as a statement of SqlClient's does
		const current = Effect.flatMap(
			Effect.serviceOption(client.transactionService),
			(tx) =>
				Option.isSome(tx)
					? Effect.map(Client.activeTransactionConnection(tx.value), (conn) => (conn as AuroraConnection).current)
					: Effect.succeed(base),
		);
		// One request, on the transaction's client inside one
		const request = <A>(operation: string, f: (client: AuroraClient, signal: AbortSignal) => Promise<A>) =>
			Effect.flatMap(current, (aurora) =>
				Effect.tryPromise({
					try: (signal) => f(aurora, signal),
					catch: (e) => toSqlError(e, operation, aurora),
				}));
		// One request in its span, made as Effect makes a statement's: `method` is its `effect.sql.method`
		const run = <A>(
			method: string,
			operation: string,
			text: string,
			f: (client: AuroraClient, signal: AbortSignal) => Promise<A>,
		) =>
			withSqlSpan(spanAttributes, method, 1, (span) => {
				span.attribute('db.query.text', text);
				return request(operation, f);
			});

		const query = ((sql: string, params?: readonly unknown[] | AuroraQueryOptions, options?: AuroraQueryOptions) => {
			[params, options] = splitArgs(params, options);
			const effect = run(
				'execute',
				'query',
				sql,
				(aurora, signal) => aurora.execute(sql, params, { ...options, signal } as never),
			);
			queryStatements.set(effect, [sql, params, options]);
			return effect;
		}) as AuroraQuery;

		// SqlClient's own transaction, with the settings in its BEGIN
		const withTransaction = withTransactionSettings(client, 'DrizzleAuroraClient');

		// A Statement of any client, compiled and sent by this one, its `$n` placeholders as `:pN`, in the span Effect gives
		// a statement: its rows
		const statementEffect = (statement: Statement.Statement<unknown>) =>
			withSqlSpan(spanAttributes, 'execute', 1, (span) =>
				Effect.withFiber((fiber) => {
					const send = ({ sql, params, value }: CompiledStatement) => {
						span.attribute('db.query.text', sql);
						return Effect.map(
							request(
								'query',
								(aurora, signal) => aurora.execute(dollarToNamed(sql), params, { mode: 'object', signal }),
							),
							(result) => value(result.rows),
						);
					};
					const compiled = compileStatement(statement, fiber, span);
					return Effect.isEffect(compiled) ? Effect.flatMap(compiled, send) : send(compiled);
				}));
		// An item as the Effect that runs it on this client: a Statement or a `query` Effect of any client, and a statement
		// in object form as `query`
		const effectOf = (operation: string) => (item: AuroraBatchItem): Effect.Effect<unknown, SqlError> => {
			const args = queryStatements.get(item);
			if (args !== undefined) return query(...args);
			if (isStatement(item)) return statementEffect(item);
			if (Effect.isEffect(item) || isLazyQuery(item)) return notAnItem(operation);
			const { sql, params, ...options } = item;
			return query(sql, params, options as never);
		};
		const batch = (items: ReadonlyArray<AuroraBatchItem>, options?: TransactionOptions) =>
			items.length === 0 && options === undefined
				? Effect.succeed([])
				: withTransaction(Effect.all(items.map(effectOf('batch'))), options);
		const parallel = (items: ReadonlyArray<AuroraBatchItem>) =>
			outsideTransaction(
				client,
				"`parallel` is not available in transactions: it runs each statement in its own autocommit, which a transaction can't do",
				() => Effect.all(items.map((item) => Effect.result(effectOf('parallel')(item))), { concurrency: 'unbounded' }),
			);
		const batchExecute = (sql: string, paramSets: unknown[][]) =>
			run('batchExecute', 'batchExecute', sql, (aurora, signal) => aurora.batch(sql, paramSets, { signal }));

		return Object.assign(client, {
			[TypeId]: TypeId,
			config,
			client: base,
			withTransaction,
			query,
			batch: batch as DrizzleAuroraClient['batch'],
			parallel: parallel as DrizzleAuroraClient['parallel'],
			batchExecute,
		}) as DrizzleAuroraClient & Client.SqlClient;
	},
);

const toAuroraConfig = (config: DrizzleAuroraClientConfig): AuroraConfig => ({
	...config,
	credentials: config.credentials && {
		accessKeyId: config.credentials.accessKeyId,
		secretAccessKey: Redacted.value(config.credentials.secretAccessKey),
		sessionToken: config.credentials.sessionToken && Redacted.value(config.credentials.sessionToken),
	},
});

/** Creates a client with its own AuroraClient. The Data API holds no connections, so there is nothing to close. */
export const make = (config: DrizzleAuroraClientConfig) =>
	Effect.flatMap(
		Effect.try({ try: () => client(toAuroraConfig(config)), catch: (e) => toSqlError(e, 'connect') }),
		(base) => fromClient(base, config),
	);

/** A layer of a client built by `build`, under both this service and SqlClient. */
export const layerFrom = <E, R>(build: Effect.Effect<DrizzleAuroraClient & Client.SqlClient, E, R>) =>
	clientLayer(DrizzleAuroraClient, build);

/** A layer with its own AuroraClient. */
export const layer = (config: DrizzleAuroraClientConfig) => layerFrom(make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<DrizzleAuroraClientConfig>) =>
	layerFrom(Effect.flatMap(Config.unwrap(config), make));

/** A layer over an AuroraClient that the caller created. */
export const layerFromClient = (client: AuroraClient, options?: FromClientOptions) =>
	layerFrom(fromClient(client, options));
