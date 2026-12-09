// drizzle-orm/postgres/effect/aurora over the Data API of a hosted Aurora cluster. The Data API holds no
// session outside a transaction: every statement is a request of its own, so session settings (`search_path`,
// `time zone`) do not stick. The tests run in a database of their own, with `public` recreated before each test.
import { createPool as createAuroraClient } from '@drizzle-team/postgres/aurora';
import { assert, expect, expectTypeOf, it } from '@effect/vitest';
import {
	defineRelations,
	type ExtractTablesFromSchema,
	type RelationsBuilder,
	type RelationsBuilderConfig,
	type Schema,
	sql,
} from 'drizzle-orm';
import { getTableConfig, integer, pgTable, serial, text, time, timestamp } from 'drizzle-orm/pg-core';
import { DrizzleAuroraClient } from 'drizzle-orm/postgres/client/effect/aurora';
import * as PostgresAuroraDrizzle from 'drizzle-orm/postgres/effect/aurora';
import { migrate } from 'drizzle-orm/postgres/effect/aurora/migrator';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import * as PostgresAuroraDrizzleRc6 from 'ormRc6/postgres/effect/aurora';
import { migrate as migrateOrmRc6 } from 'ormRc6/postgres/effect/aurora/migrator';
import { Client as PgPeerClient } from 'pg';
import { beforeAll } from 'vitest';
import { randomString } from '~/utils';
import { assertAllTypesBounds, boundsRelations, boundsSchema } from '../all-types';
import {
	DB as CommonDB,
	pushStatements as push,
	relations as commonRelations,
	runCommonEffectPgTests,
} from '../effect-common';
import { allTypesWithReplacementsSkips, allTypesWithReplacementsTests } from '../effect-unsupported-types';
import {
	auroraClientConfig,
	hostedDataApiConfig,
	openHostedDataApiPeer,
	recreateHostedDataApiDatabases,
	type SnapshotPeer,
	testDatabase,
} from '../instrumentation';
import { usersMigratorTable } from '../schema';
import { dataApiRejectedColumns, dataApiReplacements, dataApiTemporalBoundsData } from './all-types';
import { effectMigratorTests } from './migrator-effect';
import { dataApiNoLongerUnsupported } from './unsupported';

const DATABASE = testDatabase('db40');

// Local only: the suite runs on a hosted Aurora cluster and throws without its credentials
hostedDataApiConfig();

const auroraClient = (config: { temporal?: 'string' } = {}) =>
	createAuroraClient({ ...auroraClientConfig(DATABASE), ...config });

/** A second session for snapshot tests: a Data API transaction */
const openPeer = async (): Promise<SnapshotPeer> => openHostedDataApiPeer(DATABASE);

const createDB = <
	TSchema extends Record<string, any>,
	TConfig extends RelationsBuilderConfig<TTables>,
	TTables extends Schema = ExtractTablesFromSchema<TSchema>,
>(
	schema: TSchema,
	relationsOf: (helpers: RelationsBuilder<TTables>) => TConfig,
) => PostgresAuroraDrizzle.makeWithDefaults({ relations: defineRelations(schema, relationsOf) });

class DBTag extends Context.Service<DBTag, PostgresAuroraDrizzle.EffectPostgresAuroraDatabase>()(
	'EffectPostgresAuroraDB',
) {}

const ClientLive = DrizzleAuroraClient.layerFromClient(auroraClient());
const TestLive = Layer.merge(
	ClientLive,
	Layer.effect(DBTag, PostgresAuroraDrizzle.makeWithDefaults()).pipe(Layer.provide(ClientLive)),
);

beforeAll(async () => {
	await recreateHostedDataApiDatabases([DATABASE]);
	// Wakes a paused serverless cluster, whose first requests take long enough to break timeouts
	await auroraClient().query('select 1');
});

runCommonEffectPgTests<DBTag | DrizzleAuroraClient.DrizzleAuroraClient>({
	testLayer: Layer.merge(
		TestLive,
		Layer.effect(CommonDB, PostgresAuroraDrizzle.makeWithDefaults({ relations: commonRelations })).pipe(
			Layer.provide(ClientLive),
		),
	),
	PgDrizzle: PostgresAuroraDrizzle,
	createDB,
	usedSchema: 'public',
	skipTests: [
		// Rows are mapped by driver-side shapes, drivers have no `jit` option
		'Mappers: - correct mappers enabled',
		"No nullification on non-joined table's all-null object - Jit mappers",
		'Cross-table group never nullified - Jit mappers',
		'SQL field groups are never nullified - Jit mappers',
		'Nullify all-null group from from nullable join - Jit mappers',
		"Don't disregard added SQL field during join nullification - Jit mappers",
		'Mappers: deep nullification - Jit mappers',
		'Mappers: simple select - no rows - Jit mappers',
		'Mappers: select - nothing to decode - text - Jit mappers',
		'Mappers: select - nothing to decode - null - Jit mappers',
		'Mappers: insert returning all + select + update returning + delete returning - Jit mappers',
		'Mappers: select complex selections - Jit mappers',
		'Mappers: relational - Jit mappers',
		'Mappers - JsonObject: field kinds - Jit mappers',
		'Mappers - JsonObject: join nullability - Jit mappers',
		'Mappers - JsonObject: automatic selection - Jit mappers',
		'Mappers: SQL fields of joined subquery are nullable with it - Jit mappers',
		'Mappers: nullability of nested selections - Jit mappers',
		'Mappers - JsonObject: selection from subquery - Jit mappers',
		'Mappers - JsonObject: selection from $with subquery - Jit mappers',
		'Mappers - JsonObject: joined subquery - Jit mappers',
		'Mappers - JsonArray: field kinds - Jit mappers',
		'Mappers - JsonArray: subqueries - Jit mappers',
		'Column as decoder applies codecs - Jit mappers',
		// Data API rejects results holding all-types tables' `interval`, `line`, `macaddr`, `macaddr8`, `point` columns,
		// whatever their values, and some of their arrays; redefined as `all types (with replacements)` below
		...allTypesWithReplacementsSkips,
		'time zones are preserved',
		'time zones are preserved - non-UTC session',
	],
	addTests: (it) => {
		// https://github.com/drizzle-team/drizzle-orm/issues/661
		// https://github.com/drizzle-team/drizzle-orm/issues/6382
		it.effect('raw db.execute type matches returned data', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const table = sql.identifier('raw_execute_types');

				// DDL
				const created = yield* db.execute<never>(
					sql`create table ${table} ("id" integer primary key, "name" text not null)`,
				);
				expectTypeOf(created).toEqualTypeOf<
					{ rows: never[]; columns: string[]; command: string | null; rowCount: number | null }
				>();
				expect(created).toEqual({ rows: [], columns: [], command: 'CREATE', rowCount: 0 });

				// `insert` without returning
				const inserted = yield* db.execute<never>(sql`insert into ${table} values (1, 'John')`);
				expect(inserted).toEqual({ rows: [], columns: [], command: 'INSERT', rowCount: 1 });

				// Simple select
				const selected = yield* db.execute<{ id: number; name: string }>(
					sql`select "id", "name" from ${table} order by "id"`,
				);
				expect(selected).toEqual({
					rows: [{ id: 1, name: 'John' }],
					columns: ['id', 'name'],
					command: 'SELECT',
					rowCount: 1,
				});
			}));

		it.effect('2 consecutive use of .toSQL - :pN placeholders', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const t1 = pgTable('table', (t) => ({ id: t.text().primaryKey() }));
				expect(db.insert(t1).values({ id: '1' }).toSQL()).toStrictEqual({
					sql: 'insert into "table" ("id") values (:p1::text)',
					params: ['1'],
				});

				const t2 = pgTable('table', (t) => ({ id: t.text().primaryKey(), name: t.text() }));
				expect(db.insert(t2).values({ id: '1', name: 'test' }).toSQL()).toStrictEqual({
					sql: 'insert into "table" ("id", "name") values (:p1::text, :p2::text)',
					params: ['1', 'test'],
				});
			}));

		it.effect('insert, select and update run with :pN params', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const users = pgTable('aurora_users', { id: serial('id').primaryKey(), name: text('name').notNull() });
				yield* push(db, { users });

				expect(yield* db.insert(users).values({ name: 'John' }).returning()).toStrictEqual([{ id: 1, name: 'John' }]);
				yield* db.update(users).set({ name: 'Jane' }).where(sql`${users.id} = ${1}`);
				expect(yield* db.select().from(users)).toStrictEqual([{ id: 1, name: 'Jane' }]);
			}));

		it.effect('transaction commits and rolls back', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const users = pgTable('aurora_tx_users', { id: integer('id').primaryKey(), name: text('name').notNull() });
				yield* push(db, { users });

				yield* db.transaction((tx) => tx.insert(users).values({ id: 1, name: 'Kept' }));

				const rolledBack = yield* Effect.result(db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ id: 2, name: 'Dropped' });
						return yield* tx.rollback();
					})
				));
				assert(Result.isFailure(rolledBack));

				expect(yield* db.select().from(users)).toStrictEqual([{ id: 1, name: 'Kept' }]);
			}));

		it.effect('test mode string for timestamp with timezone', () =>
			Effect.gen(function*() {
				const db = yield* PostgresAuroraDrizzle.makeWithDefaults().pipe(
					Effect.provide(DrizzleAuroraClient.layerFromClient(auroraClient({ temporal: 'string' }))),
				);
				const table = pgTable('all_columns', {
					id: serial('id').primaryKey(),
					timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
				});
				yield* db.execute(sql`create table ${table} (id serial primary key, timestamp_string timestamp(6) not null)`);

				yield* db.insert(table).values([{ timestamp: '2022-01-01 02:00:00.123456' }]);

				expect(yield* db.select().from(table)).toEqual([{ id: 1, timestamp: '2022-01-01 02:00:00.123456' }]);
			}));

		it.effect('Expected unsupported types remain unsupported', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const context = yield* Effect.context<never>();
				const execute = (query: string) => Effect.runPromiseWith(context)(db.execute(sql.raw(query)));
				expect(yield* Effect.promise(() => dataApiNoLongerUnsupported(execute))).toStrictEqual([]);
			}));

		// Can't test shapes via generic codecs test; all-types tables hold column types Data API rejects in results
		it.effect('all types bounds ~shapes~', () =>
			Effect.gen(function*() {
				const db = yield* createDB({ ...boundsSchema }, boundsRelations);

				const context = yield* Effect.context<never>();
				const run = (query: any) => Effect.runPromiseWith(context)(query);
				yield* Effect.promise(() => assertAllTypesBounds(db as any, { run, rqb: true }));
			}));

		allTypesWithReplacementsTests(it, createDB, dataApiReplacements, {
			omit: dataApiRejectedColumns,
			temporalBounds: dataApiTemporalBoundsData,
		});

		it.effect('transaction snapshot: isolates the transaction', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const table = sql.identifier('aurora_snapshot');

				const peer = yield* Effect.promise(openPeer);
				const peerQuery = (query: string) => Effect.promise(() => peer.query(query));

				const body = Effect.gen(function*() {
					yield* db.execute(sql`create table ${table} (id integer)`);
					yield* db.execute(sql`insert into ${table} values (1)`);

					yield* peerQuery('begin isolation level repeatable read');
					const [{ snapshot }] = yield* peerQuery('select pg_export_snapshot() as snapshot');

					yield* db.execute(sql`insert into ${table} values (2)`);

					yield* db.transaction((tx) =>
						Effect.gen(function*() {
							const res = yield* tx.execute<{ id: number }>(sql`select id from ${table} order by id`, 'objects');
							expect(res).toEqual([{ id: 1 }]);
						}), { isolationLevel: 'repeatable read', snapshot });
				});

				yield* body.pipe(
					Effect.ensuring(Effect.promise(() => peer.query('commit').catch(() => null))),
					Effect.ensuring(Effect.promise(() => peer.close())),
				);
			}));

		it.effect('migrator : default migration strategy', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;

				yield* migrate(db, { migrationsFolder: './drizzle2/pg' });
				yield* db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

				expect(yield* db.select().from(usersMigratorTable)).toEqual([{ id: 1, name: 'John', email: 'email' }]);
			}));

		it.effect('migrator : migrate with custom table and custom schema', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const customTable = randomString();
				const customSchema = randomString();

				yield* migrate(db, {
					migrationsFolder: './drizzle2/pg',
					migrationsTable: customTable,
					migrationsSchema: customSchema,
				});

				const { rowCount } = yield* db.execute(
					sql`select * from ${sql.identifier(customSchema)}.${sql.identifier(customTable)};`,
				);
				expect(rowCount && rowCount > 0).toBeTruthy();

				yield* db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
				expect(yield* db.select().from(usersMigratorTable)).toEqual([{ id: 1, name: 'John', email: 'email' }]);

				yield* db.execute(sql`drop schema ${sql.identifier(customSchema)} cascade`);
			}));

		it.effect('migrator : --init', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const migrationsSchema = 'drzl_migrations_init';
				const migrationsTable = 'drzl_init';

				const migratorRes = yield* migrate(db, {
					migrationsFolder: './drizzle2/pg-init',
					migrationsTable,
					migrationsSchema,
					// @ts-ignore - internal param
					init: true,
				});

				const meta = yield* db.select({ hash: sql<string>`${sql.identifier('hash')}`.as('hash') })
					.from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);
				const res = yield* db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1 FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'}
				AND tablename = ${getTableConfig(usersMigratorTable).name}
			) as ${sql.identifier('tableExists')};`);

				expect(migratorRes).toStrictEqual(undefined);
				expect(meta.length).toStrictEqual(1);
				expect(res.rows[0]?.['tableExists']).toStrictEqual(false);
			}));

		it.effect('migrator : --init - db migrations error', () =>
			Effect.gen(function*() {
				const db = yield* DBTag;
				const migrationsSchema = 'drzl_migrations_init';
				const migrationsTable = 'drzl_init';

				yield* migrate(db, { migrationsFolder: './drizzle2/pg-init', migrationsSchema, migrationsTable });

				const migratorRes = yield* migrate(db, {
					migrationsFolder: './drizzle2/pg',
					migrationsTable,
					migrationsSchema,
					// @ts-ignore - internal param
					init: true,
				}).pipe(Effect.result);

				assert(Result.isFailure(migratorRes));
				assert(Predicate.isTagged(migratorRes.failure, 'MigratorInitError'));
				expect(migratorRes.failure.exitCode).toBe('databaseMigrations');
			}));
	},
});

/** The suite's database, with the client rc.6's driver looks up */
const MigratorLive = Layer.merge(
	ClientLive,
	Layer.effect(CommonDB, PostgresAuroraDrizzle.makeWithDefaults({ relations: commonRelations })).pipe(
		Layer.provide(ClientLive),
	),
);

// drizzle-orm 0.45 has no `postgres/effect/aurora`. rc.6 runs on the Data API client of `ClientLive`
effectMigratorTests(MigratorLive, {
	migrate,
	migrateV1: (config) =>
		PostgresAuroraDrizzleRc6.makeWithDefaults().pipe(Effect.flatMap((db) => migrateOrmRc6(db, config))),
	// local-data-api runs every statement in a transaction, a request without a `transactionId` too: it turns autocommit
	// off and commits after the statement. Postgres refuses `CREATE INDEX CONCURRENTLY` inside a transaction block, so
	// these migrations without a transaction fail there. The real Data API commits each such statement on its own
	skipTests: realDataApi ? [] : [
		'migrator : applied migrations are recorded, second run does nothing',
		'migrator : CONCURRENTLY with the directive',
		'migrator : failure stores how far the migration got. and next run continues after the last applied statement',
		'migrator : merged migration in the middle runs before the partially applied one continues',
	],
});
