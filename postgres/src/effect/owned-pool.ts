// For the Effect entries that create their own pool: the Drizzle Postgres pool settings for a
// DrizzlePostgresClientConfig, and a client over a pool that is created now, connects on the first statement and ends
// when the scope closes.
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import type { Pool } from '../pool.ts';
import type { PoolConfig } from '../types.ts';
import { type DrizzlePostgresClientConfig, fromPool, toSqlError } from './DrizzlePostgresClient.ts';

const toMillis = (duration: Duration.Input | undefined) =>
	duration === undefined ? undefined : Duration.toMillis(duration);

/** The pool settings for `config`, without a transport. */
export const toPoolConfig = (config: DrizzlePostgresClientConfig): PoolConfig => ({
	url: config.url && Redacted.value(config.url),
	connectionString: config.connectionString && Redacted.value(config.connectionString),
	host: config.host,
	port: config.port,
	path: config.path,
	ssl: config.ssl, // as given: what each value means is the driver's to decide, for every entry point
	database: config.database,
	user: config.username,
	password: config.password && Redacted.value(config.password),
	connectTimeout: toMillis(config.connectTimeout),
	cancelTimeout: toMillis(config.cancelTimeout),
	idleTimeoutMillis: toMillis(config.idleTimeout),
	acquireTimeoutMillis: toMillis(config.acquireTimeout),
	max: config.maxConnections,
	applicationName: config.applicationName,
	options: config.options,
	statementTimeout: toMillis(config.statementTimeout),
	idleInTransactionSessionTimeout: toMillis(config.idleInTransactionSessionTimeout),
	channelBinding: config.channelBinding,
	decode: config.decode,
	temporal: config.temporal,
	int8: config.int8,
	jsonBigints: config.jsonBigints,
	textValues: config.textValues,
	prepare: config.prepare,
	pooler: config.pooler,
	pipeline: config.pipeline,
	types: config.types,
	encode: config.encode,
	binaryParams: config.binaryParams,
	plugins: config.plugins,
	reconnect: config.reconnect,
} satisfies PoolConfig);

/** A client over the pool that `create` returns. The pool is created now, without connecting, and ends when the scope
 *  closes. */
export const makeWithOwnPool = (config: DrizzlePostgresClientConfig, create: () => Pool) =>
	fromPool({
		...config,
		acquire: Effect.acquireRelease(
			Effect.try({ try: create, catch: (e) => toSqlError(e, 'connect') }),
			(pool) => Effect.promise(() => pool.end()),
		),
	});
