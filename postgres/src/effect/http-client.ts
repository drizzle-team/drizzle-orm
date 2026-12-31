// The DrizzlePostgresHttpClient namespace for the httpostgres gateway: make, layer and layerConfig create the
// client with @drizzle-team/postgres/http; fromClient and layerFromClient, re-exported from
// DrizzlePostgresHttpClient.ts, take one the caller created.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { client, type HttpConfig } from '../http.ts';
import * as Shared from './DrizzlePostgresHttpClient.ts';
import { toSqlError } from './shared.ts';

export * from './DrizzlePostgresHttpClient.ts';

/** The gateway client's settings, with the auth token as Redacted (or a getter), plus the SqlClient settings. */
export interface DrizzlePostgresHttpClientConfig extends Omit<HttpConfig, 'authToken'>, Shared.FromClientOptions {
	readonly authToken?: Redacted.Redacted | (() => string | Promise<string>) | undefined;
}

/** Creates the client with its own gateway client. HTTP holds no connections, so there is nothing to close. */
export const make = (config: DrizzlePostgresHttpClientConfig) => {
	const { authToken, spanAttributes, transformResultNames, transformQueryNames, transformJson, ...rest } = config;
	return Effect.flatMap(
		Effect.try({
			try: () =>
				client({
					...rest,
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

/** A layer with its own gateway client. */
export const layer = (config: DrizzlePostgresHttpClientConfig) => Shared.layerFrom(make(config));

/** Like `layer`, with the settings read from Effect Config. */
export const layerConfig = (config: Config.Wrap<DrizzlePostgresHttpClientConfig>) =>
	Shared.layerFrom(Effect.flatMap(Config.unwrap(config), make));
