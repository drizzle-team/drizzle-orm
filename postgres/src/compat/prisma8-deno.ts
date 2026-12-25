// `@drizzle-team/postgres/compat-prisma8` for Deno: connections dial through Deno.connect.
import { denoTransport } from '../deno.ts';
import { withTransport } from '../transport.ts';
import { createPool as prismaPool, type PrismaPgPool, type PrismaPgPoolConfig } from './prisma8.ts';

export * from './prisma8-api.ts';

/** Create a pool for Prisma 8's `postgres({ binding: { kind: 'pgPool', pool } })`. Accepts a config or a
 *  `postgres://…` connection string. */
export function createPool(config: string | PrismaPgPoolConfig = {}): PrismaPgPool {
	return prismaPool(withTransport(config, denoTransport));
}
