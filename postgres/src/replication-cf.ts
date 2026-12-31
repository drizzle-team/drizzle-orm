// `@drizzle-team/postgres/replication` for Cloudflare Workers: replication() dials through cloudflare:sockets (needs the `nodejs_compat` flag).
export { replication } from './cf.ts';
export * from './replication-api.ts';
