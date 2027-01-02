// The compat-prisma7 API minus PrismaPg: each runtime's entry exports its own, which dials with its transport.
export { DriverAdapterError, PrismaPgAdapter, PrismaPgQueryable, PrismaPgTransaction } from './prisma7.ts';
export type { PrismaPgConfig, PrismaPgOptions, SqlQuery, SqlResultSet } from './prisma7.ts';
