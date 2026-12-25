// The Effect drivers of the shared Effect tests (test/common/effect): DrizzlePostgresClient over node's TCP transport,
// over an in-process PGlite, and over Neon's WebSocket proxy (the real one when NEON_WS_URL is set and
// SKIP_EXTERNAL_DB_TESTS is not, else the local one from compose/neon.yml).
import { Effect, Layer, Redacted } from 'effect';
import { DrizzlePostgresClient } from '../../src/effect/index.ts';
import { DrizzlePostgresClient as NeonWsClient } from '../../src/effect/neon-ws.ts';
import { DrizzlePostgresClient as PGliteClient } from '../../src/effect/pglite.ts';
import type { ClientConfig, EffectDriver } from '../common/effect/context.ts';
import { TEST_CONFIG, TEST_TIMEOUT, testConnect, testPool, VARIANT } from './db.ts';
import { neonWsConfig } from './neon.ts';
import { pgliteTestDriver } from './pglite.ts';
import { neonWsDriver, referenceTo } from './services.ts';

/** The node layer's settings for the test database, `o` over them */
export const testClientConfig = (o: Partial<ClientConfig> = {}): ClientConfig => ({
	host: TEST_CONFIG.host,
	port: TEST_CONFIG.port,
	username: TEST_CONFIG.user,
	password: Redacted.make(TEST_CONFIG.password ?? ''),
	database: TEST_CONFIG.database,
	decode: VARIANT,
	...o,
});

export const nodeEffectDriver = (): EffectDriver => ({
	layer: (o) => DrizzlePostgresClient.layer(testClientConfig(o)),
	clientConfig: testClientConfig,
	connect: testConnect,
	pool: testPool,
	config: TEST_CONFIG,
	reference: referenceTo(TEST_CONFIG),
	decode: VARIANT,
	timeout: TEST_TIMEOUT,
});

// What names a server or sizes its pool: a PGlite has none, and its pool has one connection
const SERVER_ONLY = [
	'url',
	'host',
	'port',
	'path',
	'ssl',
	'user',
	'username',
	'password',
	'database',
	'max',
	'maxConnections',
];
const forPGlite = (o: object) => Object.fromEntries(Object.entries(o).filter(([key]) => !SERVER_ONLY.includes(key)));

/** The PGlites of the pglite driver (test/helpers/pglite.ts): each run, connection and pool borrows one for itself, the
 *  file's own while it is free, so a pool that set up a table and ended leaves it to the next run */
export async function pgliteEffectDriver(): Promise<EffectDriver> {
	const pglites = await pgliteTestDriver();
	const config = (o: Partial<ClientConfig> = {}) => forPGlite({ decode: VARIANT, ...o });
	return {
		// a layer a test builds itself borrows its PGlite when it is built, and gives it back when its scope closes
		layer: (o) =>
			Layer.unwrap(Effect.map(
				Effect.acquireRelease(Effect.sync(() => pglites.borrow()), ([, giveBack]) => Effect.sync(giveBack)),
				([pg]) => PGliteClient.layer(pg, config(o)),
			)),
		async run(effect, o) {
			const [pg, giveBack] = pglites.borrow();
			try {
				return await Effect.runPromise(Effect.provide(effect, PGliteClient.layer(pg, config(o))));
			} finally {
				giveBack();
			}
		},
		clientConfig: (o = {}) => ({ decode: VARIANT, ...o }) as ClientConfig,
		connect: pglites.connect,
		pool: pglites.pool,
		reference: pglites.reference,
		config: {},
		decode: VARIANT,
		timeout: TEST_TIMEOUT,
	};
}

export function neonWsEffectDriver(): EffectDriver & { real: boolean; local?: boolean } {
	const plain = neonWsDriver();
	const base = (o: Partial<ClientConfig>) => {
		const { url, ...rest } = neonWsConfig(plain.url!);
		return { url: Redacted.make(url), ...rest, decode: VARIANT, ...o };
	};
	return {
		layer: (o = {}) => NeonWsClient.layer(base(o) as never),
		clientConfig: (o = {}) => base(o) as ClientConfig,
		connect: plain.connect,
		pool: plain.pool,
		config: plain.config,
		reference: plain.reference,
		decode: VARIANT,
		timeout: plain.timeout,
		lacks: plain.lacks,
		setup: plain.setup,
		real: plain.real,
		local: plain.local,
	};
}
