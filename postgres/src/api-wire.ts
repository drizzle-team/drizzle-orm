// The public API of the entries that speak the wire protocol (core, node, cf, deno, neon-ws, pglite), minus each
// entry's connect/createPool and what only a TCP entry can use (replication, transports, TLS, connection strings for
// a socket): connections, pools, cursors, lazy queries, raw params, connection errors, and their types.
export * from './api-shared.ts';
export { Connection } from './connection.ts';
export type { TransactionConnection, TxFn } from './connection.ts';
export { Cursor } from './cursor.ts';
export type { CursorOptions } from './cursor.ts';
export type { CodegenCol } from './decode.ts';
export { isRawParams, type RawParams, rawParams } from './encode.ts';
export { ConnectTimeoutError, isConnectFailed, isConnectionLost, rollbackError } from './errors.ts';
export { LazyQuery } from './lazy-query.ts';
/** @deprecated Renamed to `LazyQuery`: `connection.query()` returns it too */
export { LazyQuery as PoolQuery } from './lazy-query.ts';
export type { QueryMetrics } from './plugin.ts';
export { Pool } from './pool.ts';
export type {
	BatchMetrics,
	BatchOptions,
	BatchQuery,
	BatchResult,
	BatchResults,
	BatchRunOptions,
	BatchStatement,
	ConnectConfig,
	ConnectionTypeConfig,
	PoolConfig,
	QueryOptions,
	ResultMode,
	SettledResults,
	StreamOptions,
	TxOptions,
} from './types.ts';
