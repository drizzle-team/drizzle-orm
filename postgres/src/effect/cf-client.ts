// The DrizzlePostgresClient namespace for Cloudflare Workers. Its make, layer and layerConfig already provide the
// transport that dials with cloudflare:sockets.
import type { CfSsl } from '../cf.ts';
import { layer as transport } from './cf-transport.ts';
import type { DrizzlePostgresClientConfig } from './DrizzlePostgresClient.ts';
import { provideTransport } from './provide-transport.ts';

export * from './DrizzlePostgresClient.ts';

export interface CfClientConfig extends Omit<DrizzlePostgresClientConfig, 'path' | 'ssl'> {
	readonly ssl?: CfSsl | undefined;
}

export const { make, layer, layerConfig } = provideTransport<CfClientConfig>(transport);
