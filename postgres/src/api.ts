// The public API minus connect/createPool — what every TCP entry (core, cf, deno) re-exports next to
// its OWN connect/createPool. Kept separate so no entry has to shadow a star export: `export *`
// over a same-named local export is spec-legal, but some module transforms resolve it the wrong way.
export * from './api-wire.ts';
export {
	batchTransactions,
	InvalidReplicationShape,
	InvalidSlotName,
	lsnFromString,
	lsnToString,
	PublicationEmpty,
	PublicationMissing,
	replication,
	ReplicationBusy,
	ReplicationConnection,
	ReplicationReceiveTimeout,
	ReplicationSessionSpent,
	ReplicationStreamEnded,
} from './replication.ts';
export type {
	ReplicationConfig,
	ReplicationEvent,
	ReplicationRelation,
	ReplicationWarning,
	Row,
	StartOptions,
	TableShape,
	TransactionBatch,
} from './replication.ts';
export type { PostgresSocket, TlsOptions, Transport, TransportTarget } from './types.ts';
export { parseConnectionString } from './url.ts';
