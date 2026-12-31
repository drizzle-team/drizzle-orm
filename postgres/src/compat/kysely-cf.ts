// `@drizzle-team/postgres/compat-kysely` for Cloudflare Workers: connections dial through cloudflare:sockets.
// Requires the `nodejs_compat` compatibility flag, like ../cf.ts.
import { cfTransport } from '../cf.ts';
import { withTransport } from '../transport.ts';
import type { PoolConfig } from '../types.ts';
import { createPool as kyselyPool, type KyselyPool, type KyselyPoolOptions } from './kysely.ts';

export * from './kysely-api.ts';

/** Create a pool for Kysely's PostgresDialect. Accepts a config or a `postgres://…` connection string;
 *  `int8` defaults to 'string', as Kysely's types expect. */
export function createPool(config: string | PoolConfig = {}, options?: KyselyPoolOptions): KyselyPool {
	return kyselyPool(withTransport(config, cfTransport), options);
}
