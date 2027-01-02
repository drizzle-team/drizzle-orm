// Helpers that the Effect clients share: transaction settings as SQL, the SQLSTATE table that turns a PgError into
// one of Effect's SqlError reasons, `toSqlError` and the statement compiler. No client's connection code is loaded
// here, so the Aurora and HTTP clients don't load the wire protocol.
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import type * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Reactivity from 'effect/reactivity/Reactivity';
import type * as Result from 'effect/Result';
import * as Client from 'effect/sql/SqlClient';
import type { Acquirer, Borrower, Connection as SqlConnection } from 'effect/sql/SqlConnection';
import {
	AuthenticationError,
	AuthorizationError,
	ConnectionError,
	ConstraintError,
	DeadlockError,
	LockTimeoutError,
	SerializationError,
	SqlError,
	SqlSyntaxError,
	StatementTimeoutError,
	UniqueViolation,
	UnknownError,
} from 'effect/sql/SqlError';
import type { Custom } from 'effect/sql/Statement';
import * as Statement from 'effect/sql/Statement';
import * as Stream from 'effect/Stream';
import * as Tracer from 'effect/Tracer';
import { addBrand } from '../brand.ts';
import { isConnectFailed, isConnectionLost as isConnectionLostError, PgError } from '../errors.ts';
import { transactionModes } from '../query-args.ts';
import type { ElementResult, TxOptions } from '../types.ts';

declare const QueryEffectTypeId: unique symbol;

/** The Effect of a client's `query`, which `batch`, `pipeline` and `parallel` take next to Statements. */
export interface QueryEffect<A> extends Effect.Effect<A, SqlError> {
	readonly [QueryEffectTypeId]: typeof QueryEffectTypeId;
}

/** An item of `batch`, `pipeline` or `parallel`: a Statement, which gives its rows, or a `query`, which gives its result. */
export type BatchItem = Statement.Statement<any> | QueryEffect<any>;

/** Transaction settings, as the async entry points' `transaction(options, fn)` takes them: an object, with `snapshot`
 *  to run the transaction on an exported snapshot, or the modes as a string (`'isolation level serializable'`). */
export type TransactionOptions = TxOptions;

/** The snapshot of the transaction that `withTransaction` begins, for the client's BEGIN to import */
export const TransactionSnapshot = Context.Reference<string | undefined>(
	'@drizzle-team/postgres/effect/TransactionSnapshot',
	{ defaultValue: () => undefined },
);

/** SqlClient's `withTransaction` with transaction settings: the modes go in its BEGIN, and the client's BEGIN imports
 *  the snapshot. The Effect in it doesn't see them, so another client's transaction in it takes none. A nested call is
 *  a savepoint, which takes no settings: given some, it dies. `entry` names the client in an error. */
export const withTransactionSettings = (client: Client.SqlClient, entry: string) => {
	const plainWithTransaction = client.withTransaction;
	return <R, E, A>(self: Effect.Effect<A, E, R>, options?: TransactionOptions): Effect.Effect<A, E | SqlError, R> =>
		Effect.suspend(() => {
			const modes = options === undefined ? '' : transactionModes(options, entry);
			const snapshot = typeof options === 'object' ? options.snapshot ?? undefined : undefined;
			if (modes === '' && snapshot === undefined) return plainWithTransaction(self);
			return Effect.flatMap(Effect.serviceOption(client.transactionService), (outer) => {
				if (Option.isSome(outer)) {
					return Effect.die(
						new Error('a nested transaction runs in a savepoint, which takes no transaction settings: pass no options'),
					);
				}
				const body = self.pipe(
					Effect.provideService(Client.BeginTransaction, undefined),
					Effect.provideService(TransactionSnapshot, undefined),
				);
				return plainWithTransaction(body).pipe(
					Effect.provideService(Client.BeginTransaction, modes === '' ? undefined : 'begin ' + modes),
					Effect.provideService(TransactionSnapshot, snapshot),
				);
			});
		});
};

/** Maps a Drizzle Postgres failure to a SqlError: a server error by its SQLSTATE. A failure that leaves `conn` not
 *  ready, that the driver marks as one that lost its connection, or that isn't a server error and has no `conn`, is a
 *  ConnectionError. A failure to connect has the operation `connect`, whatever the call was: the statement never ran,
 *  so it is safe to retry. A rejected login is an AuthenticationError, or an AuthorizationError. */
export const toSqlError = (cause: unknown, operation: string, conn?: { readonly state: string }) => {
	if (isConnectFailed(cause)) {
		const message = cause instanceof Error ? cause.message : String(cause);
		const props = { cause, message, operation: 'connect' };
		return new SqlError({
			reason: cause instanceof PgError && cause.code?.startsWith('28')
				? new AuthenticationError(props)
				: cause instanceof PgError && cause.code === '42501'
				? new AuthorizationError(props)
				: new ConnectionError(props),
		});
	}
	const isConnectionLost = (conn !== undefined && conn.state !== 'ready') || isConnectionLostError(cause);
	const message = cause instanceof Error ? cause.message : String(cause);
	if (cause instanceof PgError && !isConnectionLost) {
		if (cause.code === '42601' && /multiple commands/.test(message)) {
			return new SqlError({
				reason: new SqlSyntaxError({
					cause,
					message:
						'SQL with several statements is not supported: Drizzle Postgres sends each query as one statement. Run the statements one by one.',
					operation,
				}),
			});
		}
		// the same SQLSTATE table as @effect/sql-pg
		const props = { cause, message, operation };
		const code = cause.code;
		return new SqlError({
			reason: code === undefined
				? new UnknownError(props)
				: code.startsWith('08')
				? new ConnectionError(props)
				: code.startsWith('28')
				? new AuthenticationError(props)
				: code === '42501'
				? new AuthorizationError(props)
				: code.startsWith('42')
				? new SqlSyntaxError(props)
				: code === '23505'
				? new UniqueViolation({
					...props,
					constraint: typeof cause.constraint === 'string' && cause.constraint.trim() !== ''
						? cause.constraint.trim()
						: 'unknown',
				})
				: code.startsWith('23')
				? new ConstraintError(props)
				: code === '40P01'
				? new DeadlockError(props)
				: code === '40001'
				? new SerializationError(props)
				: code === '55P03'
				? new LockTimeoutError(props)
				: code === '57014'
				? new StatementTimeoutError(props)
				: new UnknownError(props),
		});
	}
	const props = { cause, message, operation };
	if (isConnectionLost || conn === undefined) return new SqlError({ reason: new ConnectionError(props) });
	return new SqlError({ reason: new UnknownError(props) });
};

/** The Postgres statement compiler: $n placeholders, double-quoted identifiers, and json fragments as jsonb. */
export const makeCompiler = (transform?: (_: string) => string, transformJson = true) => {
	const transformValue = transformJson && transform ? Statement.defaultTransforms(transform).value : undefined;
	return Statement.makeCompiler<PostgresJson>({
		dialect: 'pg',
		placeholder: (i) => `$${i}`,
		onIdentifier: transform
			? (value, withoutTransform) => escape(withoutTransform ? value : transform(value))
			: escape,
		onRecordUpdate(placeholders, valueAlias, valueColumns, values, returning) {
			return [
				`(values ${placeholders}) AS ${valueAlias}${valueColumns}${returning ? ` RETURNING ${returning[0]}` : ''}`,
				returning ? values.flat().concat(returning[1]) : values.flat(),
			];
		},
		onCustom(type, placeholder, withoutTransform) {
			const value = withoutTransform || transformValue === undefined ? type.paramA : transformValue(type.paramA);
			return [`${placeholder(undefined)}::jsonb`, [JSON.stringify(value)]];
		},
	});
};

const escape = Statement.defaultEscape('"');

export interface PostgresJson extends Custom<'PostgresJson', unknown> {}
export const PostgresJson = Statement.custom<PostgresJson>('PostgresJson');

/** The value of a `batch` or `pipeline` item: a Statement's rows, a `query` Effect's result, or a lazy query's or a
 *  statement in object form's result, as the async `batch` types it. */
export type ItemResult<E> = E extends Effect.Effect<unknown, unknown, unknown> ? Effect.Success<E> : ElementResult<E>;

/** The values of a `batch`, in input order. */
export type ItemResults<Q extends ReadonlyArray<unknown>> = {
	-readonly [K in keyof Q]: ItemResult<Q[K]>;
};

/** The outcomes of a `pipeline` or `parallel`: one Result per item, in input order, each typed as the item's value. */
export type SettledResults<Q extends ReadonlyArray<unknown>> = {
	-readonly [K in keyof Q]: Result.Result<ItemResult<Q[K]>, SqlError>;
};

// The span of a call, made as Effect's sql statements make theirs: named by the SpanNameGenerator, or, for several
// statements, `BATCH <target>` as SqlClient's `batch` names its span; with the client's span attributes and
// `effect.sql.method`, and for several statements `db.operation.name` BATCH and `db.operation.batch.size`. With
// SpanPropagationEnabled, it is the parent span of what runs in it.
const sqlSpanName = (
	fiber: Fiber.Fiber<unknown, unknown>,
	spanAttributes: ReadonlyArray<readonly [string, unknown]>,
	statements: number,
) => {
	if (statements <= 1) return fiber.getRef(Statement.SpanNameGenerator)(spanAttributes);
	const target = Statement.spanTarget(spanAttributes);
	return target === undefined ? 'BATCH' : `BATCH ${target}`;
};
const annotateSqlSpan = (
	span: Tracer.Span,
	spanAttributes: ReadonlyArray<readonly [string, unknown]>,
	method: string,
	statements: number,
) => {
	for (const [key, value] of spanAttributes) span.attribute(key, value);
	span.attribute('effect.sql.method', method);
	if (statements > 1) {
		span.attribute('db.operation.name', 'BATCH');
		span.attribute('db.operation.batch.size', statements);
	}
};

/** Runs `f` in the span of a call of `statements` statements. `f` sets `db.query.text`, once it knows the text. */
export const withSqlSpan = <A, E, R>(
	spanAttributes: ReadonlyArray<readonly [string, unknown]>,
	method: string,
	statements: number,
	f: (span: Tracer.Span) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.withFiber((fiber) =>
		Effect.useSpan(sqlSpanName(fiber, spanAttributes, statements), { kind: 'client' }, (span) => {
			annotateSqlSpan(span, spanAttributes, method, statements);
			const effect = f(span);
			return fiber.cache.tracerEnabled && fiber.getRef(Statement.SpanPropagationEnabled)
				? Effect.provideService(effect, Tracer.ParentSpan, span)
				: effect;
		})
	);

/** `stream` in the span of one statement, `text`, open while the stream runs. */
export const streamSqlSpan = <A, E, R>(
	spanAttributes: ReadonlyArray<readonly [string, unknown]>,
	method: string,
	text: string,
	stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E, R> =>
	Stream.unwrap(
		Effect.withFiber((fiber) =>
			Effect.map(Effect.makeSpanScoped(sqlSpanName(fiber, spanAttributes, 1), { kind: 'client' }), (span) => {
				annotateSqlSpan(span, spanAttributes, method, 1);
				span.attribute('db.query.text', text);
				return fiber.cache.tracerEnabled && fiber.getRef(Statement.SpanPropagationEnabled)
					? Stream.provideService(stream, Tracer.ParentSpan, span)
					: stream;
			})
		),
	);

/** Whether a `batch`, `pipeline` or `parallel` item is a Statement */
export const isStatement = (item: unknown): item is Statement.Statement<unknown> =>
	Statement.isFragment(item) && 'compile' in item;

/** The parts of a Statement that make a constructor of its own client, as Effect reads them for a transformer */
interface StatementParts {
	readonly sql: Statement.Constructor | undefined;
	readonly acquirer: Acquirer;
	readonly compiler: Statement.Compiler;
	readonly spanAttributes: ReadonlyArray<readonly [string, unknown]>;
	readonly transformRows: (<A extends object>(rows: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined;
	readonly borrower?: Borrower | undefined;
}

/** A Statement as a set item: its text and params, as it compiles them, and its value from the rows, transformed as it
 *  transforms them */
export interface CompiledStatement {
	readonly sql: string;
	readonly params: ReadonlyArray<unknown>;
	readonly value: (rows: ReadonlyArray<unknown>) => unknown;
}

const compiled = (statement: Statement.Statement<unknown>): CompiledStatement => {
	const [sql, params] = statement.compile();
	const { transformRows } = statement as unknown as StatementParts;
	return {
		sql,
		params,
		value: transformRows === undefined ? identityRows : (rows) => transformRows(rows as ReadonlyArray<object>),
	};
};
const identityRows = (rows: ReadonlyArray<unknown>) => rows;

/** A Statement as the client of the set it is passed to sends it, whichever client made it. A CurrentTransformer runs
 *  on it first, with the Statement's own constructor, as Effect runs one on any Statement: the result is then an
 *  Effect. */
export const compileStatement = (
	statement: Statement.Statement<unknown>,
	fiber: Fiber.Fiber<unknown, unknown>,
	span: Tracer.Span,
): CompiledStatement | Effect.Effect<CompiledStatement> => {
	const transform = fiber.getRef(Statement.CurrentTransformer);
	if (transform === undefined) return compiled(statement);
	const parts = statement as unknown as StatementParts;
	const constructor = parts.sql
		?? Statement.make(parts.acquirer, parts.compiler, parts.spanAttributes, parts.transformRows, parts.borrower);
	return Effect.map(transform(statement, constructor, fiber, span), compiled);
};

/** The SqlClient settings every Effect client takes: span attributes and the name transforms of its Statements. */
export interface ClientSettings {
	readonly spanAttributes?: Record<string, unknown> | undefined;
	/** Renames the columns of a Statement's rows, as SqlClient's `transformResultNames` does. */
	readonly transformResultNames?: ((str: string) => string) | undefined;
	/** Renames the identifiers a Statement interpolates, as SqlClient's `transformQueryNames` does. */
	readonly transformQueryNames?: ((str: string) => string) | undefined;
	/** Whether the transforms apply inside json values too (default true). */
	readonly transformJson?: boolean | undefined;
}

/** The compiler and row transform of a client's Statements, from its settings */
export const statementSettings = (settings: ClientSettings) => ({
	compiler: makeCompiler(settings.transformQueryNames, settings.transformJson),
	transformRows: settings.transformResultNames
		? Statement.defaultTransforms(settings.transformResultNames, settings.transformJson).array
		: undefined,
});

/** A client's span attributes: the configured ones, then the database's and the driver's */
export const spanAttributesOf = (
	settings: ClientSettings,
	attributes: ReadonlyArray<readonly [string, unknown]>,
): ReadonlyArray<readonly [string, unknown]> => [
	...(settings.spanAttributes ? Object.entries(settings.spanAttributes) : []),
	['db.system.name', 'postgresql'],
	...attributes.filter(([, value]) => value !== undefined),
];

/** A layer of the client `build` makes, provided as `tag` and as SqlClient, with Reactivity. `extend` adds to its
 *  context. */
export const clientLayer = <I, S extends Client.SqlClient, E, R>(
	tag: Context.Key<I, S>,
	build: Effect.Effect<S, E, R>,
	extend?: (context: Context.Context<I | Client.SqlClient>, client: S) => Context.Context<I | Client.SqlClient>,
) =>
	Layer.effectContext(
		Effect.map(build, (client) => {
			const context = Context.make(tag, client).pipe(Context.add(Client.SqlClient, client));
			return extend === undefined ? context : extend(context, client);
		}),
	).pipe(Layer.provide(Reactivity.layer));

/** Dies with `message` inside a transaction of `client`, else runs `f` */
export const outsideTransaction = <A, E, R>(
	client: Client.SqlClient,
	message: string,
	f: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.flatMap(
		Effect.serviceOption(client.transactionService),
		(tx) => (Option.isSome(tx) ? Effect.die(new Error(message)) : f()),
	);

/** What dies when a set is given something it doesn't take */
export const notAnItem = (operation: string) =>
	Effect.die(new Error(`${operation} takes Statements, \`query\` Effects and statements in object form`));

/** The items of a set as the statements its client sends, and what turns each one's result into the item's value:
 *  a Statement's rows (transformed as it transforms them), or, where it is undefined, the result itself */
export interface ResolvedItems<S> {
	readonly statements: S[];
	readonly values: (((result: StatementRows) => unknown) | undefined)[];
}

/** How a client takes each kind of set item. `registered` is a `query` Effect's statement, undefined for an item that
 *  is none; it may fail the set instead. */
export interface ItemsOf<S> {
	readonly registered: (item: object, index: number) => S | SqlError | undefined;
	readonly statement: (compiled: CompiledStatement) => S;
	readonly object: (item: object) => S;
}

/** Resolves a set's items in the order given: a `query` Effect, then a Statement (through the CurrentTransformer, as
 *  SqlClient's own `batch` runs it), then a statement in object form; any other Effect dies. */
export const resolveItems = <S>(
	operation: string,
	items: ReadonlyArray<unknown>,
	of: ItemsOf<S>,
	fiber: Fiber.Fiber<unknown, unknown>,
	span: Tracer.Span,
): Effect.Effect<ResolvedItems<S>, SqlError> => {
	const statements: S[] = [];
	const values: ResolvedItems<S>['values'] = [];
	let transformed: Effect.Effect<void>[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as object;
		const registered = of.registered(item, i);
		if (registered !== undefined) {
			if (registered instanceof SqlError) return Effect.fail(registered);
			statements.push(registered);
			values.push(undefined);
		} else if (isStatement(item)) {
			const index = statements.length;
			const add = (c: CompiledStatement) => {
				statements[index] = of.statement(c);
				values[index] = (result) => c.value(result.rows);
			};
			const statement = compileStatement(item, fiber, span);
			statements.push(undefined!);
			values.push(undefined);
			if (Effect.isEffect(statement)) (transformed ??= []).push(Effect.map(statement, add));
			else add(statement);
		} else if (Effect.isEffect(item)) {
			return notAnItem(operation);
		} else {
			statements.push(of.object(item));
			values.push(undefined);
		}
	}
	const resolved = { statements, values };
	return transformed === undefined ? Effect.succeed(resolved) : Effect.as(Effect.all(transformed), resolved);
};

/** A set call in its span, its text set once the items are resolved: a CurrentTransformer takes the span */
export const onItems = <S extends { readonly sql: string }, A>(
	spanAttributes: ReadonlyArray<readonly [string, unknown]>,
	method: string,
	operation: string,
	items: ReadonlyArray<unknown>,
	of: ItemsOf<S>,
	f: (resolved: ResolvedItems<S>) => Effect.Effect<A, SqlError>,
): Effect.Effect<A, SqlError> =>
	withSqlSpan(
		spanAttributes,
		method,
		items.length,
		(span) =>
			Effect.withFiber<A, SqlError>((fiber) =>
				Effect.flatMap(resolveItems(operation, items, of, fiber, span), (resolved) => {
					span.attribute('db.query.text', resolved.statements.map((s) => s.sql).join('; '));
					return f(resolved);
				})
			),
	);

/** Each result as its item's value */
export const valuesOf = <R extends StatementRows>(
	results: readonly R[],
	values: ResolvedItems<unknown>['values'],
): unknown[] => results.map((result, i) => (values[i] === undefined ? result : values[i]!(result)));

/** A statement's result as a request gives it */
export interface StatementRows {
	readonly rows: ReadonlyArray<unknown>;
}

/** A SqlConnection whose every statement is one request of a client without sessions: each commits on its own, unless
 *  the client runs it in a transaction of its own. */
export abstract class RequestConnection implements SqlConnection {
	/** One statement's result, its rows in `mode` */
	protected abstract result(
		operation: string,
		sql: string,
		params: ReadonlyArray<unknown>,
		mode: 'object' | 'array',
	): Effect.Effect<StatementRows, SqlError>;

	execute(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		const rows = Effect.map(this.result('execute', sql, params, 'object'), (r) => r.rows as ReadonlyArray<object>);
		return transformRows ? Effect.map(rows, transformRows) : rows;
	}
	/** A request has no prepared statement to skip: the same request as `execute`. */
	executeUnprepared(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		return this.execute(sql, params, transformRows);
	}
	executeValues(sql: string, params: ReadonlyArray<unknown>) {
		return Effect.map(
			this.result('execute', sql, params, 'array'),
			(r) => r.rows as ReadonlyArray<ReadonlyArray<unknown>>,
		);
	}
	executeValuesUnprepared(sql: string, params: ReadonlyArray<unknown>) {
		return this.executeValues(sql, params);
	}
	executeRaw(sql: string, params: ReadonlyArray<unknown>) {
		return this.result('executeRaw', sql, params, 'object');
	}
	/** A response holds all of a statement's rows, so the Stream emits them from it. */
	executeStream(
		sql: string,
		params: ReadonlyArray<unknown>,
		transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
	) {
		return Stream.fromIterableEffect(this.execute(sql, params, transformRows));
	}
}
addBrand(RequestConnection, 'RequestConnection');
