import { type AuroraClient, type AuroraConfig, client as createClient } from '#postgres/aurora';
import { entityKind } from '~/entity.ts';
import { DefaultLogger } from '~/logger.ts';
import { PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { DrizzlePostgresConfig } from '~/postgres/utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { postgresAuroraCodecs } from './codecs.ts';
import { PostgresAuroraDialect } from './dialect.ts';
import type { PostgresAuroraClient, PostgresAuroraQueryResultHKT } from './session.ts';
import { PostgresAuroraSession } from './session.ts';
import { createShapeGenerator } from './shape.ts';

export class PostgresAuroraDatabase<
	TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncDatabase<PostgresAuroraQueryResultHKT, TRelations> {
	static override readonly [entityKind]: string = 'PostgresAuroraDatabase';
}

function construct<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends PostgresAuroraClient = PostgresAuroraClient,
>(
	client: TClient,
	config: DrizzlePostgresConfig<TRelations> = {},
): PostgresAuroraDatabase<TRelations> & {
	$client: PostgresAuroraClient extends TClient ? AuroraClient : TClient;
} {
	const codecs = config.codecs ?? postgresAuroraCodecs;
	const dialect = new PostgresAuroraDialect({
		codecs,
		shapeGenerator: createShapeGenerator(codecs),
	});
	let logger;
	if (config.logger === true) {
		logger = new DefaultLogger();
	} else if (config.logger !== false) {
		logger = config.logger;
	}

	const relations = config.relations ?? {};
	const session = new PostgresAuroraSession(client, dialect, relations, {
		logger,
		paramsInErrors: config.paramsInErrors,
	});

	const db = new PostgresAuroraDatabase(
		dialect,
		session,
		relations,
	) as PostgresAuroraDatabase<TRelations>;
	(<any> db).$client = client;

	return db as any;
}

/**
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
 */
export function drizzle<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends PostgresAuroraClient = AuroraClient,
>(
	// The Data API is addressed by cluster + secret ARN, never by a connection string, so there is no
	// string-URL overload here.
	...params: [
		& DrizzlePostgresConfig<TRelations>
		& ({
			client: TClient;
		} | {
			connection: AuroraConfig;
		}),
	]
): PostgresAuroraDatabase<TRelations> & {
	$client: PostgresAuroraClient extends TClient ? AuroraClient : TClient;
} {
	const { connection, client, ...config } = params[0] as (
		& ({ connection?: AuroraConfig; client?: TClient })
		& DrizzlePostgresConfig<TRelations>
	);

	if (client) return construct(client, config);

	const instance = createClient(connection!);

	return construct(instance, config) as any;
}

export namespace drizzle {
	export function mock<
		TRelations extends AnyRelations = EmptyRelations,
	>(
		config?: DrizzlePostgresConfig<TRelations>,
	): PostgresAuroraDatabase<TRelations> & {
		$client: '$client is not available on drizzle.mock()';
	} {
		return construct({} as any, config) as any;
	}
}
