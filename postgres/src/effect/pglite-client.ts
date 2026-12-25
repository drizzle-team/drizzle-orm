// The DrizzlePostgresClient namespace for an in-process PGlite. Its make, layer and layerConfig create the pool with
// @drizzle-team/postgres/pglite: one connection, which every statement shares, and which ends PGlite's session
// when it closes. The PGlite instance stays the caller's: closing the layer leaves it open.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import { createPool, type PGliteLike } from '../pglite.ts';
import { type DrizzlePostgresClientConfig, layerFrom } from './DrizzlePostgresClient.ts';
import { makeWithOwnPool, toPoolConfig } from './owned-pool.ts';

export * from './DrizzlePostgresClient.ts';
export type { PGliteLike };

/** The DrizzlePostgresClientConfig settings that apply to PGlite: a server's connection settings don't, nor the
 *  settings PGlite can't honour (see the `pglite` entry), and PGlite runs one session, so the pool has one
 *  connection. */
export interface PGliteClientConfig extends
	Omit<
		DrizzlePostgresClientConfig,
		| 'url'
		| 'connectionString'
		| 'host'
		| 'port'
		| 'path'
		| 'ssl'
		| 'channelBinding'
		| 'database'
		| 'username'
		| 'password'
		| 'maxConnections'
		| 'pooler'
		| 'statementTimeout'
		| 'idleInTransactionSessionTimeout'
	>
{}

/** Creates a client over `pg`. Its pool connects on the first statement and ends when the scope closes; `pg` stays
 *  open. An interrupted statement runs to the end, as on a server, and the next statement runs after it. */
export const make = (pg: PGliteLike, config: PGliteClientConfig = {}) =>
	makeWithOwnPool(config, () =>
		createPool(
			pg,
			// the settings left unset keep the entry's defaults, such as the session's user and database
			Object.fromEntries(Object.entries(toPoolConfig(config)).filter(([, value]) => value !== undefined)),
		));

/** A layer over `pg`, with a pool created when the layer is built and ended when its scope closes. */
export const layer = (pg: PGliteLike, config?: PGliteClientConfig) => layerFrom(make(pg, config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (pg: PGliteLike, config: Config.Wrap<PGliteClientConfig>) =>
	layerFrom(Effect.flatMap(Config.unwrap(config), (resolved) => make(pg, resolved)));
