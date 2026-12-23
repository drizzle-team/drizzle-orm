// The DrizzlePostgresNeonHttpClient namespace for Neon's SQL-over-HTTP endpoint: make, layer and layerConfig create the
// client with @drizzle-team/postgres/neon-http; fromClient and layerFromClient, re-exported from
// DrizzlePostgresNeonHttpClient.ts, take one the caller created.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { client, type NeonHttpConfig } from '../neon-http.ts';
import * as Shared from './DrizzlePostgresNeonHttpClient.ts';
import { toSqlError } from './shared.ts';

export * from './DrizzlePostgresNeonHttpClient.ts';

/** The Neon HTTP client's settings, with the connection string, password and auth token as Redacted, plus the
 *  SqlClient settings. */
export interface DrizzlePostgresNeonHttpClientConfig
	extends Omit<NeonHttpConfig, 'url' | 'connectionString' | 'password' | 'authToken'>, Shared.FromClientOptions
{
	readonly url?: Redacted.Redacted | undefined;
	/** Alias for `url`. Setting both throws. */
	readonly connectionString?: Redacted.Redacted | undefined;
	readonly password?: Redacted.Redacted | undefined;
	/** A bearer token (or a getter) for Neon Authorize / RLS. */
	readonly authToken?: Redacted.Redacted | (() => string | Promise<string>) | undefined;
}

/** Creates the client with its own Neon HTTP client. HTTP holds no connections, so there is nothing to close. */
export const make = (config: DrizzlePostgresNeonHttpClientConfig) => {
	const {
		url,
		connectionString,
		password,
		authToken,
		spanAttributes,
		transformResultNames,
		transformQueryNames,
		transformJson,
		...rest
	} = config;
	return Effect.flatMap(
		Effect.try({
			try: () =>
				client({
					...rest,
					url: url && Redacted.value(url),
					connectionString: connectionString && Redacted.value(connectionString),
					password: password && Redacted.value(password),
					authToken: Redacted.isRedacted(authToken) ? Redacted.value(authToken) : authToken,
				}),
			catch: (e) => toSqlError(e, 'connect'),
		}),
		(base) =>
			Shared.fromClient(base, {
				spanAttributes,
				transformResultNames,
				transformQueryNames,
				transformJson,
			}),
	);
};

/** A layer with its own Neon HTTP client. */
export const layer = (config: DrizzlePostgresNeonHttpClientConfig) => Shared.layerFrom(make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<DrizzlePostgresNeonHttpClientConfig>) =>
	Shared.layerFrom(Effect.flatMap(Config.unwrap(config), make));
