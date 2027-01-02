import { createPool, type NeonPoolConfig, type Pool } from '#postgres/neon-ws';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { construct, type PostgresDatabase } from './driver-core.ts';
import type { PostgresClient } from './session.ts';
import type { DrizzlePostgresConfig } from './utils.ts';

export function drizzle<
	TRelations extends AnyRelations = EmptyRelations,
	TClient extends PostgresClient = Pool,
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
				connection: string | NeonPoolConfig;
			}),
		]
): PostgresDatabase<TRelations> & {
	$client: PostgresClient extends TClient ? Pool : TClient;
} {
	if (typeof params[0] === 'string') {
		const instance = createPool({
			url: params[0],
		});

		return construct(
			instance,
			params[1] as DrizzlePostgresConfig<TRelations> | undefined,
		) as any;
	}

	const { connection, client, ...config } = params[0] as (
		& ({ connection?: NeonPoolConfig | string; client?: TClient })
		& DrizzlePostgresConfig<TRelations>
	);

	if (client) return construct(client, config);

	const instance = typeof connection === 'string'
		? createPool({ url: connection })
		: createPool(connection!);

	return construct(instance, config) as any;
}

export namespace drizzle {
	export function mock<
		TRelations extends AnyRelations = EmptyRelations,
	>(
		config?: DrizzlePostgresConfig<TRelations>,
	): PostgresDatabase<TRelations> & {
		$client: '$client is not available on drizzle.mock()';
	} {
		return construct({} as any, config) as any;
	}
}

export * from '#postgres/neon-ws';
export { PostgresDatabase } from './driver-core.ts';
