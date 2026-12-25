// `@drizzle-team/postgres/compat-prisma7` for Cloudflare Workers: connections dial through cloudflare:sockets.
// Requires the `nodejs_compat` compatibility flag, like ../cf.ts.
import { cfTransport } from '../cf.ts';
import { constructWith, withTransport } from '../transport.ts';
import { PrismaPg as Base } from './prisma7.ts';

export * from './prisma7-api.ts';

/** The driver adapter factory for `new PrismaClient({ adapter })`, in place of @prisma/adapter-pg's PrismaPg: its
 *  pools dial through cloudflare:sockets. */
export const PrismaPg: typeof Base = constructWith(Base, (c) => withTransport(c, cfTransport));
