import { client as createClient, type HttpClient, type HttpConfig, type HttpQueryOptions } from '#postgres/http';
import type { BatchItem, BatchResponse, SettledBatchResponse } from '~/batch.ts';
import { entityKind } from '~/entity.ts';
import { DefaultLogger } from '~/logger.ts';
import { PgAsyncDatabase } from '~/pg-core/async/db.ts';
import { PgDialect } from '~/pg-core/dialect.ts';
import type { DrizzlePostgresConfig } from '~/postgres/utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { postgresCodecs } from './codecs.ts';
import {
	type PostgresHttpBatchOptions,
	type PostgresHttpQueryResultHKT,
	type PostgresHttpRequestOptions,
	PostgresHttpSession,
} from './session.ts';
import { createShapeGenerator } from './shape.ts';

export class PostgresHttpDatabase<
	TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncDatabase<PostgresHttpQueryResultHKT, TRelations> {
	static override readonly [entityKind]: string = 'PostgresHttpDatabase';

	/** @internal */
	declare session: PostgresHttpSession<TRelations>;

	$withAuth(
		token: NonNullable<HttpQueryOptions['authToken']>,
	): Omit<this, '$withAuth'> {
		const session = new PostgresHttpSession(this.session.client, this.dialect, this._.relations, {
			...this.session.options,
			authToken: token,
		});

		return new PostgresHttpDatabase(this.dialect, session, this._.relations) as any;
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

	/**
	 * Pipelines queries back-to-back on a single connection, without a transaction
	 *
	 * Never throws because of a failing query
	 *
	 * Failing query does not stop or roll back the others
	 */
	async pipeline<U extends BatchItem<'pg'>, T extends Readonly<[U, ...U[]]>>(
		batch: T,
		options?: PostgresHttpRequestOptions,
	): Promise<SettledBatchResponse<T>> {
		return this.session.pipeline(batch, options) as Promise<SettledBatchResponse<T>>;
	}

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
	TClient extends HttpClient = HttpClient,
>(
	client: TClient,
	config: DrizzlePostgresConfig<TRelations> = {},
): PostgresHttpDatabase<TRelations> & {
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
	const session = new PostgresHttpSession(client, dialect, relations, {
		logger,
		paramsInErrors: config.paramsInErrors,
	});

	const db = new PostgresHttpDatabase(
		dialect,
		session,
		relations,
	) as PostgresHttpDatabase<TRelations>;
	(<any> db).$client = client;

	return db as any;
}

export function drizzle<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends HttpClient = HttpClient,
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
				connection: string | HttpConfig;
			}),
		]
): PostgresHttpDatabase<TRelations> & {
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
		& ({ connection?: HttpConfig | string; client?: TClient })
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
	): PostgresHttpDatabase<TRelations> & {
		$client: '$client is not available on drizzle.mock()';
	} {
		return construct({} as any, config) as any;
	}
}
