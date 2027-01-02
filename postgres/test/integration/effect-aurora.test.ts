// @drizzle-team/postgres/effect/aurora live: DrizzleAuroraClient against a Data API. Uses the env of aurora.test.ts
// (a real cluster, or koxudaxi/local-data-api from `bash compose/dockers.sh up postgres aws-data-api` with
// AURORA_DATA_API_ENDPOINT=http://localhost:8081), and skips when the ARNs are unset; the decode settings run on the
// Data API's fake without them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Config, ConfigProvider, Effect, Exit, Layer, Redacted, Stream } from 'effect';
import { SqlClient } from 'effect/sql/SqlClient';
import { AuroraClient, client as auroraClient } from '../../src/aurora.ts';
import { DrizzleAuroraClient } from '../../src/effect/aurora.ts';
import { floatsByValue, SETTINGS, type Settings, SETTINGS_SQL } from '../common/decode-settings.ts';
import { LOCAL_CONFIG } from '../helpers/db.ts';
import { fakeDataApi } from '../helpers/fakes.ts';
import { auroraDriver } from '../helpers/services.ts';

const READY = !!(process.env.AURORA_RESOURCE_ARN && process.env.AURORA_SECRET_ARN);
const TBL = 'effect_aurora_test';

const config = (): DrizzleAuroraClient.DrizzleAuroraClientConfig => {
	const hasEnvCreds = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
	return {
		resourceArn: process.env.AURORA_RESOURCE_ARN!,
		secretArn: process.env.AURORA_SECRET_ARN!,
		database: process.env.AURORA_DATABASE || undefined,
		endpoint: process.env.AURORA_DATA_API_ENDPOINT || undefined,
		// real AWS reads AWS_* from env; the emulator ignores signing, so supply dummies when none are set
		credentials: hasEnvCreds
			? undefined
			: { accessKeyId: 'localtest', secretAccessKey: Redacted.make('localtest') },
	};
};
const run = <A, E>(effect: Effect.Effect<A, E, DrizzleAuroraClient.DrizzleAuroraClient | SqlClient>) =>
	Effect.runPromise(Effect.provide(effect, DrizzleAuroraClient.layer(config())));
const ids = () =>
	run(Effect.gen(function*() {
		const sql = yield* SqlClient;
		const rows = yield* sql<{ id: number }>`select id from ${sql(TBL)} order by id`;
		return rows.map((r) => r.id);
	}));

describe.skipIf(!READY)('DrizzleAuroraClient over the Data API', () => {
	beforeAll(async () => {
		const db = auroraClient({ ...config(), credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' } });
		await db.query(`drop table if exists ${TBL}`);
		await db.query(`create table ${TBL} (id int primary key, name text)`);
	}, 30000);
	afterAll(async () => {
		const db = auroraClient({ ...config(), credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' } });
		await db.query(`drop table if exists ${TBL}`).catch(() => {});
	});

	test('withTransaction commits, rolls back, and a nested one rolls back to its savepoint', async () => {
		await run(Effect.gen(function*() {
			const sql = yield* SqlClient;
			yield* sql.withTransaction(sql`insert into ${sql(TBL)} values (1, 'committed')`);
			yield* sql.withTransaction(Effect.andThen(sql`insert into ${sql(TBL)} values (2, 'dropped')`, Effect.fail('no')))
				.pipe(Effect.ignore);
			yield* sql.withTransaction(Effect.gen(function*() {
				yield* sql`insert into ${sql(TBL)} values (3, 'outer')`;
				yield* sql.withTransaction(Effect.andThen(sql`insert into ${sql(TBL)} values (4, 'inner')`, Effect.fail('no')))
					.pipe(Effect.ignore);
			}));
		}));
		expect(await ids()).toEqual([1, 3]);
	}, 30000);

	test('a statement in the transaction sees its uncommitted rows; one outside does not', async () => {
		let seen: unknown;
		const outcome = await run(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			const sql = yield* SqlClient;
			return yield* sql.withTransaction(Effect.gen(function*() {
				yield* client.query(`insert into ${TBL} values (:p1, :p2)`, [10, 'pending']);
				const inside = yield* client.query(`select count(*)::int as n from ${TBL} where id = 10`, [], {
					mode: 'object',
				});
				const outside = yield* Effect.promise(async () => {
					const db = auroraClient({
						...config(),
						credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
					});
					return (await db.query(`select count(*)::int as n from ${TBL} where id = 10`, [], { mode: 'object' })).rows;
				});
				seen = [inside.rows, outside];
				return yield* Effect.fail('roll back' as const);
			})).pipe(Effect.catch((e) => Effect.succeed(e)));
		}));
		expect(outcome).toBe('roll back');
		expect(seen).toEqual([[{ n: 1 }], [{ n: 0 }]]);
		expect(await ids()).not.toContain(10);
	}, 30000);

	test('batch is all or nothing; batchExecute writes every parameter set', async () => {
		const exit = await run(Effect.exit(Effect.gen(function*() {
			const client = yield* DrizzleAuroraClient.DrizzleAuroraClient;
			yield* client.batchExecute(`insert into ${TBL} values (:p1, :p2)`, [[20, 'a'], [21, 'b']]);
			return yield* client.batch([
				client.query(`insert into ${TBL} values (30, 'x')`),
				client.unsafe(`insert into ${TBL} values (20, 'duplicate')`),
			]);
		})));
		expect(Exit.isFailure(exit)).toBe(true);
		const rows = await ids();
		expect(rows).toContain(20);
		expect(rows).toContain(21);
		expect(rows).not.toContain(30);
	}, 30000);
});

// Each decode setting on the layer gives the rows @drizzle-team/postgres/node gives with it, over the same database:
// the cluster behind the Data API when AURORA_PG_URL reaches it, else the Data API's fake over the local cluster
// (test/helpers/fakes.ts).
describe('decode settings', () => {
	const plain = auroraDriver();
	const fake = plain.real ? undefined : fakeDataApi(LOCAL_CONFIG);
	afterAll(async () => {
		await Promise.all([fake?.end(), plain.teardown?.()]);
	});
	const layer = (o: Settings) =>
		DrizzleAuroraClient.layer(
			fake
				? {
					resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:fake',
					secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fake',
					credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
					endpoint: 'https://rds-data.test',
					fetch: fake,
					...o,
				}
				: { ...config(), ...o },
		);
	for (const [label, o] of Object.entries(SETTINGS)) {
		test.skipIf(!plain.reference)(`${label}: the rows node gives`, async () => {
			const r = await plain.reference!(o);
			let expected: unknown[];
			try {
				expected = (await r.query(SETTINGS_SQL, [], { mode: 'object' })).rows;
			} finally {
				await r.end();
			}
			const got = await Effect.runPromise(
				Effect.provide(
					Effect.gen(function*() {
						const sql = yield* SqlClient;
						return yield* sql.unsafe(SETTINGS_SQL);
					}),
					layer(o),
				),
			);
			// floats arrive as numbers: a float as text is the number's JS text, so floats compare by value
			expect(floatsByValue(got as unknown[])).toEqual(floatsByValue(expected));
		});
	}
});

// The rest of the client over the Data API's fake: `.values` and `.stream` on a statement, and the constructors besides
// `layer` (over a client the caller created, and with the settings read from Effect Config)
describe('DrizzleAuroraClient: values, stream and constructors (over the fake)', () => {
	const fake = fakeDataApi(LOCAL_CONFIG);
	afterAll(() => fake.end());
	const ARNS = {
		resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:fake',
		secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fake',
	};
	const layer = DrizzleAuroraClient.layer({
		...ARNS,
		credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
		endpoint: 'https://rds-data.test',
		fetch: fake,
	});
	const SQL = 'select g as n, g::text as t from generate_series(1, 3) g';
	const select = Effect.gen(function*() {
		const sql = yield* SqlClient;
		return yield* sql.unsafe(SQL);
	});

	test('.values gives arrays; .stream emits every row, as the statement gives them', async () => {
		const got = await Effect.runPromise(Effect.provide(
			Effect.gen(function*() {
				const sql = yield* SqlClient;
				return {
					values: yield* sql.unsafe(SQL).values,
					streamed: yield* Stream.runCollect(sql.unsafe(SQL).stream),
					inTx: yield* sql.withTransaction(Stream.runCollect(sql.unsafe(SQL).stream)),
				};
			}),
			layer,
		));
		expect(got.values).toEqual([[1, '1'], [2, '2'], [3, '3']]);
		const rows = [{ n: 1, t: '1' }, { n: 2, t: '2' }, { n: 3, t: '3' }];
		expect(got.streamed).toEqual(rows);
		expect(got.inTx).toEqual(rows);
	});

	// A declared type wraps its placeholder alone: `(:p1::type)` in the SQL the Data API gets
	test('a declared array param can be subscripted and sliced', async () => {
		const got = await Effect.runPromise(Effect.provide(
			Effect.flatMap(
				Effect.service(DrizzleAuroraClient.DrizzleAuroraClient),
				(c) => c.query('select :p1[2] as a, :p1[2:3] as b', [[10, 20, 30]], { paramTypes: ['int4[]'], mode: 'object' }),
			),
			layer,
		));
		expect(got.rows).toEqual([{ a: 20, b: [20, 30] }]);
	});

	test('layerFromClient runs on the given client', async () => {
		let requests = 0;
		const fetch = ((...a: Parameters<typeof globalThis.fetch>) => (requests++, fake(...a))) as typeof globalThis.fetch;
		const client = new AuroraClient({
			...ARNS,
			credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
			endpoint: 'https://rds-data.test',
			fetch,
		});
		const rows = await Effect.runPromise(Effect.provide(select, DrizzleAuroraClient.layerFromClient(client)));
		expect(rows).toEqual([{ n: 1, t: '1' }, { n: 2, t: '2' }, { n: 3, t: '3' }]);
		expect(requests).toBe(1);
	});

	test('layerConfig reads its settings, the secret key Redacted, from a ConfigProvider', async () => {
		const layer = DrizzleAuroraClient.layerConfig({
			resourceArn: Config.String('RESOURCE_ARN'),
			secretArn: Config.String('SECRET_ARN'),
			endpoint: Config.String('ENDPOINT'),
			credentials: { accessKeyId: Config.String('KEY_ID'), secretAccessKey: Config.Redacted('SECRET_KEY') },
			fetch: Config.succeed(fake as typeof globalThis.fetch),
		}).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
			RESOURCE_ARN: ARNS.resourceArn,
			SECRET_ARN: ARNS.secretArn,
			ENDPOINT: 'https://rds-data.test',
			KEY_ID: 'AKID',
			SECRET_KEY: 'SECRET',
		}))));
		const rows = await Effect.runPromise(Effect.provide(select, layer));
		expect(rows).toEqual([{ n: 1, t: '1' }, { n: 2, t: '2' }, { n: 3, t: '3' }]);
	});
});
