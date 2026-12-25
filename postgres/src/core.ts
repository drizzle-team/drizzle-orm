// Runtime-agnostic core entry — connect/createPool/replication, Connection and Pool, and the public API, with no
// transport (so it loads on workerd/Deno/edge): what it creates needs config.transport or config.socket, and throws
// "no transport" without either. The runtime entries (./index.ts, ./cf.ts, ./deno.ts) create with their own.
import { Connection } from './connection.ts';
import { Pool } from './pool.ts';
import type { ConnectConfig, PoolConfig } from './types.ts';

/** Open and authenticate a single connection. Accepts a config or a `postgres://…` connection string. */
export async function connect(config: string | ConnectConfig = {}): Promise<Connection<{ pooled: false }>> {
	const conn = new Connection<{ pooled: false }>(typeof config === 'string' ? { url: config } : config);
	await conn.connect();
	return conn;
}

/** Create a lazy connection pool. Accepts a config or a `postgres://…` connection string. */
export function createPool(config: string | PoolConfig = {}): Pool {
	return new Pool(config);
}

export * from './api.ts';
export { Connection } from './connection.ts';
export { Pool } from './pool.ts';
export { replication } from './replication.ts';
