// `@drizzle-team/postgres/compat-kysely` for Deno: connections dial through Deno.connect.
import { denoTransport } from '../deno.ts';
import { withTransport } from '../transport.ts';
import type { PoolConfig } from '../types.ts';
import { createPool as kyselyPool, type KyselyPool, type KyselyPoolOptions } from './kysely.ts';

export * from './kysely-api.ts';

/** Create a pool for Kysely's PostgresDialect. Accepts a config or a `postgres://…` connection string;
 *  `int8` defaults to 'string', as Kysely's types expect. */
export function createPool(config: string | PoolConfig = {}, options?: KyselyPoolOptions): KyselyPool {
	return kyselyPool(withTransport(config, denoTransport), options);
}
