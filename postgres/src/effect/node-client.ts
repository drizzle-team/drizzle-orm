// The DrizzlePostgresClient namespace for Node and Bun. Its make, layer and layerConfig already provide the
// transport that dials with node:net and node:tls.
import type * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Core from './core-client.ts';
import type { DrizzlePostgresClientConfig } from './DrizzlePostgresClient.ts';
import { layer as transport } from './node-transport.ts';

export * from './DrizzlePostgresClient.ts';

/** Creates a client with its own pool. The pool connects on the first statement and ends when the scope closes. */
export const make = (config: DrizzlePostgresClientConfig) => Effect.provide(Core.make(config), transport);

/** A layer with its own pool, created when the layer is built and ended when its scope closes. The pool connects on
 *  the first statement. */
export const layer = (config: DrizzlePostgresClientConfig) => Core.layer(config).pipe(Layer.provide(transport));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<DrizzlePostgresClientConfig>) =>
	Core.layerConfig(config).pipe(Layer.provide(transport));
