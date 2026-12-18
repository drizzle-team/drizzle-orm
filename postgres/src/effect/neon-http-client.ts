// The DrizzlePostgresHttpClient namespace for Neon's SQL-over-HTTP endpoint: make, layer and layerConfig create the
// client with @drizzle-team/postgres/neon-http.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { NeonHttpClient, type NeonHttpConfig } from '../neon-http.ts';
import * as Shared from './DrizzlePostgresHttpClient.ts';
import { toSqlError } from './shared.ts';

export * from './DrizzlePostgresHttpClient.ts';

/** The Neon HTTP client's settings, with the connection string, password and auth token as Redacted, plus span
 *  attributes. */
export interface NeonHttpClientConfig
	extends Omit<NeonHttpConfig, 'url' | 'connectionString' | 'password' | 'authToken'>, Shared.FromClientOptions
{
	readonly url?: Redacted.Redacted | undefined;
	/** Alias for `url`. Setting both throws. */
	readonly connectionString?: Redacted.Redacted | undefined;
	readonly password?: Redacted.Redacted | undefined;
	/** A bearer token (or a getter) for Neon Authorize / RLS. */
	readonly authToken?: Redacted.Redacted | (() => string | Promise<string>) | undefined;
}

const hostOf = (config: NeonHttpClientConfig) => {
	if (config.host) return config.host;
	try {
		const url = config.url ?? config.connectionString;
		return url ? new URL(Redacted.value(url)).hostname : undefined;
	} catch {
		return undefined;
	}
};

/** The service over a Neon HTTP client that the caller created. */
export const fromClient = (client: NeonHttpClient, options?: Shared.FromClientOptions) =>
	Shared.fromClient('neon', client, options);

/** Creates the service with its own Neon HTTP client. HTTP holds no connections, so there is nothing to close. */
export const make = (config: NeonHttpClientConfig) =>
	Effect.try({
		try: () => {
			const { url, connectionString, password, authToken, spanAttributes, ...rest } = config;
			const client = new NeonHttpClient({
				...rest,
				url: url && Redacted.value(url),
				connectionString: connectionString && Redacted.value(connectionString),
				password: password && Redacted.value(password),
				authToken: Redacted.isRedacted(authToken) ? Redacted.value(authToken) : authToken,
			});
			return Shared.fromClient('neon', client, { spanAttributes, host: hostOf(config) });
		},
		catch: (e) => toSqlError(e, 'connect'),
	});

/** A layer with its own Neon HTTP client. */
export const layer = (config: NeonHttpClientConfig) => Layer.effect(Shared.DrizzlePostgresHttpClient, make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<NeonHttpClientConfig>) =>
	Layer.effect(Shared.DrizzlePostgresHttpClient, Effect.flatMap(Config.unwrap(config), make));

/** A layer over a Neon HTTP client that the caller created. */
export const layerFromClient = (client: NeonHttpClient, options?: Shared.FromClientOptions) =>
	Shared.layerFromClient('neon', client, options);
