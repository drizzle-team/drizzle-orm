// `@drizzle-team/postgres/compat-prisma7` for Node and Bun: connections dial through node:net / node:tls.
import { nodeTransport } from '../transport-node.ts';
import { constructWith, withTransport } from '../transport.ts';
import { PrismaPg as Base } from './prisma7.ts';

export * from './prisma7-api.ts';

/** The driver adapter factory for `new PrismaClient({ adapter })`, in place of @prisma/adapter-pg's PrismaPg: its
 *  pools dial through node:net / node:tls. */
export const PrismaPg: typeof Base = constructWith(Base, (c) => withTransport(c, nodeTransport));
