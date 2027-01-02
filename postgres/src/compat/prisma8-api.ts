// The compat-prisma8 API minus createPool(): each runtime's entry exports its own, which dials with its transport.
export { PrismaPgClient, PrismaPgPool } from './prisma8.ts';
export type { PrismaPgPoolConfig, PrismaPgQueryConfig, PrismaPgResult } from './prisma8.ts';
