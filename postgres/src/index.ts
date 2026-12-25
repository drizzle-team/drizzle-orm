// Drizzle Postgres — a small, pure-TypeScript PostgreSQL driver: plain SQL strings + params,
// named prepared statements, pluggable result modes, single connection or pool, COPY, cursors, logical
// replication. No template tags, no LISTEN/NOTIFY.
//
// This is the Node/Bun entry: its connect, createPool and replication dial with the node:net/tls transport (so
// connect({ host, port }) works with no socket), next to the runtime-agnostic API. The cf and Deno entries dial with
// their own transports, so they never pull in node:net/tls.
//
// The package root picks its file by export condition (package.json): `workerd` -> ./cf.ts,
// `deno` -> ./deno.ts, `node` / `bun` -> this file. There is NO default: a target with no TCP
// (browser, edge-light) fails to resolve the root at build time instead of failing at connect.
import { Connection as CoreConnection } from './connection.ts';
import { connect as coreConnect, createPool as corePool } from './core.ts';
import { Pool as CorePool, type PoolKind } from './pool.ts';
import { replication as coreReplication, type ReplicationConfig, type ReplicationConnection } from './replication.ts';
import { nodeTransport } from './transport-node.ts';
import { constructWith, withTransport } from './transport.ts';
import type { ConnectConfig, ConnectionTypeConfig, PoolConfig } from './types.ts';

/** Open and authenticate a single connection over node:net / node:tls. Accepts a config or a `postgres://…`
 *  connection string. */
export function connect(config: string | ConnectConfig = {}): Promise<Connection<{ pooled: false }>> {
	return coreConnect(withTransport(config, nodeTransport));
}
/** Create a lazy connection pool over node:net / node:tls. Accepts a config or a `postgres://…` connection string. */
export function createPool(config: string | PoolConfig = {}): Pool {
	return corePool(withTransport(config, nodeTransport));
}
/** Open a replication connection over node:net / node:tls. Accepts a config or a `postgres://…` connection string. */
export function replication(config: string | ReplicationConfig = {}): Promise<ReplicationConnection> {
	return coreReplication(withTransport(config, nodeTransport));
}
/** A connection that dials through node:net / node:tls, as connect()'s does. Like the driver's
 *  Connection, it takes no connection string */
export const Connection: typeof CoreConnection = constructWith(
	CoreConnection,
	(c: ConnectConfig | string) => typeof c === 'string' ? c : withTransport(c, nodeTransport),
);
export type Connection<Config extends ConnectionTypeConfig = ConnectionTypeConfig> = CoreConnection<Config>;
/** A pool that dials through node:net / node:tls, as createPool()'s does */
export const Pool: typeof CorePool = constructWith(CorePool, (c) => withTransport(c, nodeTransport));
// oxlint-disable-next-line typescript/no-empty-object-type -- `{}`: a server, as Pool's default
export type Pool<Kind extends PoolKind = {}> = CorePool<Kind>;
export * from './api.ts'; // the rest of the public API
