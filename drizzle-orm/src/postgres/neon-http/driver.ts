import {
	client as createClient,
	type NeonHttpClient,
	type NeonHttpConfig,
	type NeonHttpQueryOptions,
} from '#postgres/neon-http';
import type { BatchItem, BatchResponse, SettledBatchResponse } from '~/batch.ts';
import { entityKind } from '~/entity.ts';
import { DefaultLogger } from '~/logger.ts';
import { PgAsyncDatabase } from '~/pg-core/async/db.ts';
import { PgDialect } from '~/pg-core/dialect.ts';
import type { DrizzlePostgresConfig } from '~/postgres/utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import type {
	PostgresHttpBatchOptions,
	PostgresHttpQueryResultHKT,
	PostgresHttpRequestOptions,
} from '../http/session.ts';
import { postgresCodecs } from './codecs.ts';
import { PostgresNeonHttpSession } from './session.ts';
import { createShapeGenerator } from './shape.ts';

export class PostgresNeonHttpDatabase<
	TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncDatabase<PostgresHttpQueryResultHKT, TRelations> {
	static override readonly [entityKind]: string = 'PostgresNeonHttpDatabase';

	/** @internal */
	declare session: PostgresNeonHttpSession<TRelations>;

	/**
	 * A database whose queries send `token` as their bearer token, in place of the client's own `authToken`
	 */
	$withAuth(
		token: NonNullable<NeonHttpQueryOptions['authToken']>,
	): Omit<this, '$withAuth'> {
		const session = new PostgresNeonHttpSession(this.session.client, this.dialect, this._.relations, {
			...this.session.options,
			authToken: token,
		});

		return new PostgresNeonHttpDatabase(this.dialect, session, this._.relations) as any;
	}

	/**
	 * Runs multiple queries at once in transaction
	 *
	 * Failing query will throw, stop remaining queries and roll back entire batch
	 */
	async batch<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
		options?: PostgresHttpBatchOptions,
	): Promise<BatchResponse<T>> {
		return this.session.batch(batch, options) as Promise<BatchResponse<T>>;
	}

	// No `pipeline`: Neon's multi-statement endpoint always wraps the set in a transaction (that is `batch`)

	/**
	 * Runs queries concurrently, each as its own request, without a transaction
	 *
	 * Never throws because of a failing query
	 *
	 * Failing query does not stop or roll back the others
	 */
	async parallel<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
		options?: PostgresHttpRequestOptions,
	): Promise<SettledBatchResponse<T>> {
		return this.session.parallel(batch, options) as Promise<SettledBatchResponse<T>>;
	}
}

function construct<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends NeonHttpClient = NeonHttpClient,
>(
	client: TClient,
	config: DrizzlePostgresConfig<TRelations> = {},
): PostgresNeonHttpDatabase<TRelations> & {
	$client: TClient;
} {
	const codecs = config.codecs ?? postgresCodecs;
	const dialect = new PgDialect({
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
	const session = new PostgresNeonHttpSession(client, dialect, relations, {
		logger,
		paramsInErrors: config.paramsInErrors,
	});

	const db = new PostgresNeonHttpDatabase(
		dialect,
		session,
		relations,
	) as PostgresNeonHttpDatabase<TRelations>;
	(<any> db).$client = client;

	return db as any;
}

export function drizzle<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends NeonHttpClient = NeonHttpClient,
>(
	...params:
		| [
			string,
		]
		| [
			string,
			DrizzlePostgresConfig<TRelations>,
		]
		| [
			& DrizzlePostgresConfig<TRelations>
			& ({
				client: TClient;
			} | {
				connection: string | NeonHttpConfig;
			}),
		]
): PostgresNeonHttpDatabase<TRelations> & {
	$client: TClient;
} {
	if (typeof params[0] === 'string') {
		const instance = createClient({
			url: params[0],
		});

		return construct(
			instance,
			params[1] as DrizzlePostgresConfig<TRelations> | undefined,
		) as any;
	}

	const { connection, client, ...config } = params[0] as (
		& ({ connection?: NeonHttpConfig | string; client?: TClient })
		& DrizzlePostgresConfig<TRelations>
	);

	if (client) return construct(client, config) as any;

	const instance = typeof connection === 'string'
		? createClient({ url: connection })
		: createClient(connection!);

	return construct(instance, config) as any;
}

export namespace drizzle {
	export function mock<
		TRelations extends AnyRelations = EmptyRelations,
	>(
		config?: DrizzlePostgresConfig<TRelations>,
	): PostgresNeonHttpDatabase<TRelations> & {
		$client: '$client is not available on drizzle.mock()';
	} {
		return construct({} as any, config) as any;
	}
}
