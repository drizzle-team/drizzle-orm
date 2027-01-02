// The DrizzlePostgresClient namespace for Cloudflare Workers. Its make, layer and layerConfig create the pool with
// @drizzle-team/postgres/cf, which dials through cloudflare:sockets and refuses what that can't do, as its
// `createPool` does.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import { type CfPoolConfig, type CfSsl, createPool } from '../cf.ts';
import { type DrizzlePostgresClientConfig, layerFrom } from './DrizzlePostgresClient.ts';
import { makeWithOwnPool, toPoolConfig } from './owned-pool.ts';

export * from './DrizzlePostgresClient.ts';

/** DrizzlePostgresClientConfig without `path`, as cloudflare:sockets has no unix-domain sockets, and with the `ssl`
 *  it can honour. */
export interface CfClientConfig extends Omit<DrizzlePostgresClientConfig, 'path' | 'ssl'> {
	readonly ssl?: CfSsl | undefined;
}

/** Creates a client with its own pool over cloudflare:sockets. The pool connects on the first statement and ends
 *  when the scope closes. */
export const make = (config: CfClientConfig) =>
	makeWithOwnPool(config, () => createPool(toPoolConfig(config) as CfPoolConfig));

/** A layer with its own pool, created when the layer is built and ended when its scope closes. The pool connects on
 *  the first statement. */
export const layer = (config: CfClientConfig) => layerFrom(make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<CfClientConfig>) =>
	layerFrom(Effect.flatMap(Config.unwrap(config), make));
