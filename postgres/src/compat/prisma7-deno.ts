// `@drizzle-team/postgres/compat-prisma7` for Deno: connections dial through Deno.connect.
import { denoTransport } from '../deno.ts';
import { constructWith, withTransport } from '../transport.ts';
import { PrismaPg as Base } from './prisma7.ts';

export * from './prisma7-api.ts';

/** The driver adapter factory for `new PrismaClient({ adapter })`, in place of @prisma/adapter-pg's PrismaPg: its
 *  pools dial through Deno.connect. */
export const PrismaPg: typeof Base = constructWith(Base, (c) => withTransport(c, denoTransport));
