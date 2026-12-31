// What the shared Effect tests get: the runner's functions (skip-aware) and the Effect driver under test, whose layer
// provides DrizzlePostgresClient (node, pglite, neon-ws, cf, deno) and a plain pool over the same database to set up and
// check what the Effects did.
import { Effect, type Layer } from 'effect';
import type { SqlClient } from 'effect/sql/SqlClient';
import type { ConnectConfig, Connection, Pool, PoolConfig } from '../../../src/core.ts';
import { PgError } from '../../../src/core.ts';
import type { DrizzlePostgresClient } from '../../../src/effect/core.ts';
import { caught, type Lack, type SuiteOptions, type Target, targetOf } from '../context.ts';
import { type Registrar, registrar, type Runner } from '../suite.ts';

export type ClientConfig = DrizzlePostgresClient.DrizzlePostgresClientConfig;
export type ClientLayer = Layer.Layer<DrizzlePostgresClient.DrizzlePostgresClient | SqlClient, unknown>;

export interface EffectDriver {
	/** A fresh layer with the driver's settings, `o` over them */
	layer(o?: Partial<ClientConfig>): ClientLayer;
	/** Runs the Effect with a fresh layer, for a driver whose layer holds something it must give back afterwards.
	 *  Defaults to providing `layer(o)`. */
	run?<A, E>(
		effect: Effect.Effect<A, E, DrizzlePostgresClient.DrizzlePostgresClient | SqlClient>,
		o?: Partial<ClientConfig>,
	): Promise<A>;
	/** The driver's layer settings with `o` over them, for the layers a test builds itself (layerConfig, a wrong
	 *  password) */
	clientConfig(o?: Partial<ClientConfig>): ClientConfig;
	/** A plain connection to the same database */
	connect(o?: Partial<ConnectConfig>): Promise<Connection<{ pooled: false }>>;
	/** A plain pool over the same database */
	pool(o?: Partial<PoolConfig>): Pool;
	/** What the layer connects to: host/port/user/password/database. Empty for an in-process database. */
	config: ConnectConfig;
	/** A node connection over TCP to the same database, its session in UTC: what the layer must decode as */
	reference?(o?: Partial<ConnectConfig>): Promise<Connection<{ pooled: false }>>;
	decode: 'jit' | 'interpreted';
	timeout: number;
	/** What the driver's server can't do (Lack) */
	lacks?: readonly Lack[];
	/** Before the tests: prepares a database of the driver's own */
	setup?(): Promise<void>;
	teardown?(): Promise<void>;
}

export interface EffectSuite extends Registrar<Record<never, never>> {
	driver: EffectDriver;
	PgError: typeof PgError;
	TEST_CONFIG: ConnectConfig;
	/** Where TEST_CONFIG logs in, read out of its url when it has one */
	TARGET: Target;
	TEST_TIMEOUT: number;
	/** Whether the driver lacks `what` */
	lacks(what: Lack): boolean;
	/** Provides a fresh layer, runs the Effect, and closes the layer's pool afterwards */
	runTest<A, E>(
		effect: Effect.Effect<A, E, DrizzlePostgresClient.DrizzlePostgresClient | SqlClient>,
		o?: Partial<ClientConfig>,
	): Promise<A>;
	testLayer: EffectDriver['layer'];
	testClientConfig: EffectDriver['clientConfig'];
	testConnect: EffectDriver['connect'];
	testPool: EffectDriver['pool'];
	caught(fn: () => unknown): Promise<unknown>;
}

export type EffectSuiteOptions = SuiteOptions<EffectSuite>;

/** The Effect suite context for `driver`, its skip list applied */
export function effectSuiteFor(
	driver: EffectDriver,
	runner: Runner,
	skipTests?: readonly string[],
): EffectSuite & { checkSkips(): void } {
	return {
		...registrar<Record<never, never>>(runner, {}, skipTests, driver.timeout),
		driver,
		PgError,
		TEST_CONFIG: driver.config,
		TARGET: targetOf(driver.config),
		TEST_TIMEOUT: driver.timeout,
		lacks: (what) => driver.lacks?.includes(what) ?? false,
		runTest: (effect, o) =>
			driver.run ? driver.run(effect, o) : Effect.runPromise(Effect.provide(effect, driver.layer(o))) as never,
		testLayer: (o) => driver.layer(o),
		testClientConfig: (o) => driver.clientConfig(o),
		testConnect: (o) => driver.connect(o),
		testPool: (o) => driver.pool(o),
		caught,
	};
}

/** Fails to compile unless the value's type is exactly `T` (bun's expectTypeOf, for the runners that have none) */
type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
export const expectTypeOf = <A>(_value: A) => ({
	toEqualTypeOf: <B>(..._: Equal<A, B> extends true ? [] : [never]): void => {},
});
