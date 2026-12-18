// The DrizzlePostgresClient namespace for Deno. Its make, layer and layerConfig already provide the
// transport that dials with Deno.connect.
import type { DenoSsl } from '../deno.ts';
import { layer as transport } from './deno-transport.ts';
import type { DrizzlePostgresClientConfig } from './DrizzlePostgresClient.ts';
import { provideTransport } from './provide-transport.ts';

export * from './DrizzlePostgresClient.ts';

export interface DenoClientConfig extends Omit<DrizzlePostgresClientConfig, 'ssl'> {
	readonly ssl?: DenoSsl | undefined;
}

export const { make, layer, layerConfig } = provideTransport<DenoClientConfig>(transport);
