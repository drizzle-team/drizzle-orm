// The public API minus connect/createPool/replication — what every TCP entry (core, node, cf, deno) re-exports next
// to its OWN connect/createPool/replication. Kept separate so no entry has to shadow a star export: `export *`
// over a same-named local export is spec-legal, but some module transforms resolve it the wrong way.
export * from './api-wire.ts';
export * from './replication-api.ts';
export type { PostgresSocket, TlsOptions, Transport, TransportTarget } from './types.ts';
export { parseConnectionString } from './url.ts';
