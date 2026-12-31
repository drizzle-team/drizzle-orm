// The DrizzlePostgresClient namespace for Deno. Its make, layer and layerConfig create the pool with
// @drizzle-team/postgres/deno, which dials with Deno.connect and refuses what that can't do, as its `createPool` does.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import { createPool, type DenoPoolConfig, type DenoSsl } from '../deno.ts';
import { type DrizzlePostgresClientConfig, layerFrom } from './DrizzlePostgresClient.ts';
import { makeWithOwnPool, toPoolConfig } from './owned-pool.ts';

export * from './DrizzlePostgresClient.ts';

/** DrizzlePostgresClientConfig with the `ssl` that Deno.startTls can honour. */
export interface DenoClientConfig extends Omit<DrizzlePostgresClientConfig, 'ssl'> {
	readonly ssl?: DenoSsl | undefined;
}

/** Creates a client with its own pool over Deno.connect. The pool connects on the first statement and ends when the
 *  scope closes. */
export const make = (config: DenoClientConfig) =>
	makeWithOwnPool(config, () => createPool(toPoolConfig(config) as DenoPoolConfig));

/** A layer with its own pool, created when the layer is built and ended when its scope closes. The pool connects on
 *  the first statement. */
export const layer = (config: DenoClientConfig) => layerFrom(make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<DenoClientConfig>) =>
	layerFrom(Effect.flatMap(Config.unwrap(config), make));
