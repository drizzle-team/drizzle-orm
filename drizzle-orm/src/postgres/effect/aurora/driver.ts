import { DrizzleAuroraClient as Client } from '#postgres/effect/aurora';
import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import { DefaultServices } from '~/effect-core/defaults.ts';
import { EffectLogger } from '~/effect-core/index.ts';
import { entityKind } from '~/entity.ts';
import { PgEffectDatabase } from '~/pg-core/effect/db.ts';
import type { PgTransactionConfig } from '~/pg-core/session.ts';
import { PostgresAuroraDialect } from '~/postgres/aurora/dialect.ts';
import type { EffectDrizzlePostgresConfig } from '~/postgres/utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { postgresAuroraCodecs } from './codecs.ts';
import {
	type EffectPostgresAuroraQueryEffectHKT,
	type EffectPostgresAuroraQueryResultHKT,
	EffectPostgresAuroraSession,
	type EffectPostgresAuroraTransaction,
} from './session.ts';
import { createShapeGenerator } from './shape.ts';
export { DefaultServices } from '~/effect-core/defaults.ts';

export class EffectPostgresAuroraDatabase<TRelations extends AnyRelations = EmptyRelations>
	extends PgEffectDatabase<EffectPostgresAuroraQueryEffectHKT, EffectPostgresAuroraQueryResultHKT, TRelations>
{
	static override readonly [entityKind]: string = 'EffectPostgresAuroraDatabase';

	/** @internal */
	declare session: EffectPostgresAuroraSession<TRelations>;

	override transaction<A, E, R>(
		transaction: (tx: EffectPostgresAuroraTransaction<TRelations>) => Effect.Effect<A, E, R>,
		config?: PgTransactionConfig,
	): Effect.Effect<A, E | SqlError, R> {
		return this.session.transaction(transaction, config);
	}
}

/**
 * Creates an EffectPostgresAuroraDatabase instance on top of Drizzle Postgres's Aurora Data API client.
 *
 * Requires `DrizzleAuroraClient`, and `EffectLogger` services to be provided.
 * Use `DefaultServices` to provide the default (no-op) logger implementation.
 *
 * Driver quirks:
 * - `time` `24:00:00` is returned as `00:00:00`
 * - non-integer numbers in `json`, `jsonb` values are returned as doubles (`1.10` as `1.1`): Data API re-serializes them
 * - string params are typed as `text`: untyped `sql` params need casts to other types
 * - Data API rejects results holding `interval`, `point`, `line`, `"char"`, `money`, `bit`, `varbit`, `macaddr`,
 *   `macaddr8`, `xml`, `tsvector`, `tsquery`, `box`, `circle`, `lseg`, `path`, `polygon`, `daterange`, `tsrange`,
 *   multiranges, `timetz` values, multidimensional arrays, `NaN` / `Infinity` floats and numerics, `infinity` dates,
 *   dates past year 262142 and `bytea[]` elements that aren't valid UTF-8 (it has no binary arrays and returns their
 *   elements as text)
 *
 * Unsupported column types (throw on non-null values):
 * - `timestamptz` in `string` mode (converted to UTC, offset dropped)
 *
 * @example
 * ```ts
 * import * as PostgresAuroraDrizzle from 'drizzle-orm/postgres/effect/aurora';
 *
 * const db = yield* PostgresAuroraDrizzle.make({ relations }).pipe(
 *   Effect.provide(PostgresAuroraDrizzle.DefaultServices),
 *   Effect.provide(PostgresAuroraDrizzle.DrizzleAuroraClient.layer({ resourceArn, secretArn, database })),
 * );
 * ```
 */
export const make = Effect.fn('PostgresAuroraDrizzle.make')(
	function*<
		TRelations extends AnyRelations = EmptyRelations,
	>(config: EffectDrizzlePostgresConfig<TRelations> = {}) {
		const client = yield* Client.DrizzleAuroraClient;
		const logger = yield* EffectLogger;

		const codecs = config.codecs ?? postgresAuroraCodecs;
		const dialect = new PostgresAuroraDialect({
			codecs,
			shapeGenerator: createShapeGenerator(codecs),
		});

		const relations = config.relations ?? {} as TRelations;
		const session = new EffectPostgresAuroraSession(client, dialect, relations, {
			logger,
			paramsInErrors: config.paramsInErrors,
		});
		const db = new EffectPostgresAuroraDatabase(dialect, session, relations) as EffectPostgresAuroraDatabase<
			TRelations
		>;

		return Object.assign(db, { $client: client });
	},
);

/**
 * Convenience function that creates an EffectPostgresAuroraDatabase with `DefaultServices` already provided.
 */
export const makeWithDefaults = <
	TRelations extends AnyRelations = EmptyRelations,
>(config: EffectDrizzlePostgresConfig<TRelations> = {}) => make(config).pipe(Effect.provide(DefaultServices));
