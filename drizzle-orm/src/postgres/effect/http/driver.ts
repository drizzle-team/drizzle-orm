import { DrizzlePostgresHttpClient as Client } from '#postgres/effect/http';
import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import type { BatchItem, BatchResponse } from '~/batch.ts';
import { DefaultServices } from '~/effect-core/defaults.ts';
import type { EffectDrizzleQueryError } from '~/effect-core/errors.ts';
import { EffectLogger } from '~/effect-core/index.ts';
import { entityKind } from '~/entity.ts';
import { PgDialect } from '~/pg-core/dialect.ts';
import { PgEffectDatabase } from '~/pg-core/effect/db.ts';
import type { PgEffectTransaction } from '~/pg-core/effect/session.ts';
import type { PgTransactionConfig } from '~/pg-core/session.ts';
import type { EffectDrizzlePostgresConfig } from '~/postgres/utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { postgresCodecs } from './codecs.ts';
import {
	type EffectPostgresHttpBatchOptions,
	type EffectPostgresHttpQueryEffectHKT,
	type EffectPostgresHttpQueryResultHKT,
	EffectPostgresHttpSession,
	type EffectPostgresHttpSessionOptions,
	type EffectPostgresHttpSettledResponse,
} from './session.ts';
import { createShapeGenerator } from './shape.ts';
export { DefaultServices } from '~/effect-core/defaults.ts';

export class EffectPostgresHttpDatabase<TRelations extends AnyRelations = EmptyRelations>
	extends PgEffectDatabase<EffectPostgresHttpQueryEffectHKT, EffectPostgresHttpQueryResultHKT, TRelations>
{
	static override readonly [entityKind]: string = 'EffectPostgresHttpDatabase';

	/** @internal */
	declare session: EffectPostgresHttpSession<TRelations>;

	$withAuth(
		token: NonNullable<EffectPostgresHttpSessionOptions['authToken']>,
	): Omit<this, '$withAuth'> {
		const session = new EffectPostgresHttpSession(this.session.client, this.dialect, this._.relations, {
			...this.session.options,
			authToken: token,
		});

		return new EffectPostgresHttpDatabase(this.dialect, session, this._.relations) as any;
	}

	/**
	 * Not supported: HTTP holds no session, so there are no interactive transactions. The Effect dies with a defect
	 * and runs nothing. Use `db.batch(...)` for an atomic set of statements, or a wire-protocol driver
	 * (`drizzle-orm/postgres/effect`) for interactive transactions.
	 */
	override transaction<A, E, R>(
		transaction: (
			tx: PgEffectTransaction<EffectPostgresHttpQueryEffectHKT, EffectPostgresHttpQueryResultHKT, TRelations>,
		) => Effect.Effect<A, E, R>,
		config?: PgTransactionConfig,
	): Effect.Effect<A, E | SqlError, R> {
		return super.transaction(transaction, config);
	}

	/**
	 * Runs the queries in one transaction, in a single request
	 *
	 * A failing query fails the batch with its `EffectDrizzleQueryError` and rolls back the entire batch
	 *
	 * @example
	 * ```ts
	 * const [inserted, users] = yield* db.batch([db.insert(users).values({ name: 'John' }).returning(), db.select().from(users)]);
	 * ```
	 */
	batch<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
		options?: EffectPostgresHttpBatchOptions,
	): Effect.Effect<BatchResponse<T>, EffectDrizzleQueryError | SqlError> {
		return this.session.batch(batch, options) as Effect.Effect<BatchResponse<T>, EffectDrizzleQueryError | SqlError>;
	}

	/**
	 * Pipelines the queries back-to-back in a single request, without a transaction, so each commits on its own
	 *
	 * A failing query does not fail the others: each gives its own `Result`. Fails only when the request as a whole does
	 */
	pipeline<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
	): Effect.Effect<EffectPostgresHttpSettledResponse<T>, SqlError> {
		return this.session.pipeline(batch) as Effect.Effect<EffectPostgresHttpSettledResponse<T>, SqlError>;
	}

	/**
	 * Runs the queries concurrently, each as its own request, without a transaction
	 *
	 * Never fails because of a failing query: each gives its own `Result`
	 */
	parallel<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
	): Effect.Effect<EffectPostgresHttpSettledResponse<T>> {
		return this.session.parallel(batch) as Effect.Effect<EffectPostgresHttpSettledResponse<T>>;
	}
}

/**
 * Creates an EffectPostgresHttpDatabase instance on top of Drizzle Postgres over the httpostgres gateway. For Neon's
 * SQL-over-HTTP endpoint, use `drizzle-orm/postgres/effect/neon-http`.
 *
 * Requires `DrizzlePostgresHttpClient`, and `EffectLogger` services to be provided.
 * Use `DefaultServices` to provide the default (no-op) logger implementation.
 *
 * HTTP holds no session: there are no interactive transactions (`db.transaction` dies), use `db.batch` for an atomic
 * set of statements.
 *
 * @example
 * ```ts
 * import * as PostgresHttpDrizzle from 'drizzle-orm/postgres/effect/http';
 *
 * const db = yield* PostgresHttpDrizzle.make({ relations }).pipe(
 *   Effect.provide(PostgresHttpDrizzle.DefaultServices),
 *   Effect.provide(PostgresHttpDrizzle.DrizzlePostgresHttpClient.layer({ url: process.env.DATABASE_HTTP_URL! })),
 * );
 * ```
 */
export const make = Effect.fn('PostgresHttpDrizzle.make')(
	function*<
		TRelations extends AnyRelations = EmptyRelations,
	>(config: EffectDrizzlePostgresConfig<TRelations> = {}) {
		const client = yield* Client.DrizzlePostgresHttpClient;
		const logger = yield* EffectLogger;

		const codecs = config.codecs ?? postgresCodecs;
		const dialect = new PgDialect({
			codecs,
			shapeGenerator: createShapeGenerator(codecs),
		});

		const relations = config.relations ?? {} as TRelations;
		const session = new EffectPostgresHttpSession(client, dialect, relations, {
			logger,
			paramsInErrors: config.paramsInErrors,
		});
		const db = new EffectPostgresHttpDatabase(dialect, session, relations) as EffectPostgresHttpDatabase<TRelations>;

		return Object.assign(db, { $client: client });
	},
);

/**
 * Convenience function that creates an EffectPostgresHttpDatabase with `DefaultServices` already provided.
 */
export const makeWithDefaults = <
	TRelations extends AnyRelations = EmptyRelations,
>(config: EffectDrizzlePostgresConfig<TRelations> = {}) => make(config).pipe(Effect.provide(DefaultServices));
