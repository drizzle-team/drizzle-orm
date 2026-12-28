import { expect, it } from '@effect/vitest';
import { sql } from 'drizzle-orm';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { Predicate } from 'effect';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import { SqlError } from 'effect/sql/SqlError';
import { appendFileSync, rmSync, writeFileSync } from 'fs';
import { assert, describe } from 'vitest';
import { DB } from './effect-common';
import {
	BREAKPOINT,
	dataSchema,
	generate as generateFiles,
	type GenerateConfig,
	migrationConfig,
	migrationsFolder,
	migrationsSchema,
	migrationsTable,
	migrationsWithSchema,
	schemasFolder,
	sha256,
} from './migrator';

/** The tests of `migrator.ts`, for the Effect drivers. `testLayer` provides `DB` */
export function effectMigratorTests(
	testLayer: Layer.Layer<any, any, never>,
	{ migrate, rawBatchErrors }: {
		migrate: (db: any, config: MigrationConfig) => Effect.Effect<unknown, unknown, any>;
		/**
		 * A migration's transaction runs as one HTTP batch, which fails with the client's `SqlError` as it is, not an
		 * `EffectDrizzleQueryError` with the failed query and the `SqlError` in its `Cause` (neon-http)
		 */
		rawBatchErrors?: boolean;
	},
) {
	const generate = (config: GenerateConfig) => Effect.promise(() => generateFiles(config));

	// What `migrator.ts` does before each test. Gives the db
	const reset = Effect.gen(function*() {
		const db = yield* DB;
		yield* db.execute(sql`drop schema if exists public cascade`);
		yield* db.execute(sql`create schema public`);
		yield* db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade`);
		yield* db.execute(sql`drop schema if exists ${sql.identifier(dataSchema)} cascade`);
		return db;
	});

	it.layer(testLayer)('migrator', (it) => {
		it.afterEach(() => {
			rmSync(migrationsFolder, { recursive: true, force: true });
			rmSync(schemasFolder, { recursive: true, force: true });
		});

		describe('migrations table', () => {
			it.effect('migrator : new database gets the v1 table', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					// The folder gets its name from `when`: 20250101000000_first
					const first = yield* generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

					yield* migrate(db, migrationConfig);

					const columns = yield* db.execute(
						sql`
							select column_name, data_type, is_nullable, column_default
							from information_schema.columns
							where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
							order by ordinal_position
						`,
						'objects',
					);
					expect(columns).toEqual([
						{
							column_name: 'id',
							data_type: 'integer',
							is_nullable: 'NO',
							column_default: `nextval('${migrationsSchema}.${migrationsTable}_id_seq'::regclass)`,
						},
						{ column_name: 'hash', data_type: 'text', is_nullable: 'NO', column_default: null },
						{ column_name: 'created_at', data_type: 'bigint', is_nullable: 'YES', column_default: null },
						{ column_name: 'name', data_type: 'text', is_nullable: 'YES', column_default: null },
						{
							column_name: 'applied_at',
							data_type: 'timestamp with time zone',
							is_nullable: 'YES',
							column_default: 'now()',
						},
					]);

					const ledgerData = yield* db.execute(
						sql`SELECT applied_at, created_at, hash, id, name FROM ${migrationsWithSchema}`,
						'objects',
					);
					expect(ledgerData.map((it) => ({ ...it, created_at: undefined, applied_at: undefined }))).toStrictEqual([{
						applied_at: undefined,
						created_at: undefined,
						hash: sha256(first),
						id: 1,
						name: '20250101000000_first',
					}]);

					const createdTable = yield* db.execute(
						sql`
							select column_name, data_type
							from information_schema.columns
							where table_schema = ${dataSchema} and table_name = 'first'
							order by ordinal_position
						`,
						'objects',
					);
					expect(createdTable).toStrictEqual([
						{
							column_name: 'id',
							data_type: 'integer',
						},
					]);
				}));

			it.effect('migrator : applied migrations are recorded, second run does nothing', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					const first = yield* generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

					// A row, so a second run of this migration would be seen in the data
					const second = `${yield* generate({
						name: 'second',
						tables: ['first', 'second'],
						when: Date.UTC(2025, 0, 2, 3, 4, 5),
					})}${BREAKPOINT}insert into ${dataSchema}.second values (1);`;
					writeFileSync(`${migrationsFolder}/20250102030405_second/migration.sql`, second);

					// An empty custom migration, replaced by an index
					yield* generate({ name: 'third', tables: ['first', 'second'], when: Date.UTC(2025, 0, 3), custom: true });
					const third = `create index second_id on ${dataSchema}.second (id);`;
					writeFileSync(`${migrationsFolder}/20250103000000_third/migration.sql`, third);

					const expected = [
						{ id: 1, name: '20250101000000_first', created_at: `${Date.UTC(2025, 0, 1)}`, hash: sha256(first) },
						{
							id: 2,
							name: '20250102030405_second',
							created_at: `${Date.UTC(2025, 0, 2, 3, 4, 5)}`,
							hash: sha256(second),
						},
						{ id: 3, name: '20250103000000_third', created_at: `${Date.UTC(2025, 0, 3)}`, hash: sha256(third) },
					].map((it) => ({ ...it, applied_at: true }));

					yield* migrate(db, migrationConfig);

					const rows = yield* db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at is not null as applied_at
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows).toEqual(expected);

					const expectedTables = [
						{ table_name: 'first', column_name: 'id', data_type: 'integer' },
						{ table_name: 'second', column_name: 'id', data_type: 'integer' },
					];
					const expectedIndexes = [{ name: 'second_id', valid: true }];
					const createdTables = yield* db.execute(
						sql`
							select table_name, column_name, data_type
							from information_schema.columns
							where table_schema = ${dataSchema}
							order by table_name, ordinal_position
						`,
						'objects',
					);
					expect(createdTables).toStrictEqual(expectedTables);

					const createdIndexes = yield* db.execute(
						sql`
							select c.relname as name, i.indisvalid as valid
							from pg_index i join pg_class c on c.oid = i.indexrelid
							where i.indrelid = ${`${dataSchema}.second`}::regclass
						`,
						'objects',
					);
					expect(createdIndexes).toStrictEqual(expectedIndexes);

					const expectedSecondData = [{ id: 1 }];
					const secondData = yield* db.execute(sql`select id from ${sql.identifier(dataSchema)}.second`, 'objects');
					expect(secondData).toStrictEqual(expectedSecondData);

					yield* migrate(db, migrationConfig);

					const rowsAfterSecondRun = yield* db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at is not null as applied_at
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rowsAfterSecondRun).toEqual(expected);

					const createdTablesAfterSecondRun = yield* db.execute(
						sql`
							select table_name, column_name, data_type
							from information_schema.columns
							where table_schema = ${dataSchema}
							order by table_name, ordinal_position
						`,
						'objects',
					);
					expect(createdTablesAfterSecondRun).toStrictEqual(expectedTables);

					const createdIndexesAfterSecondRun = yield* db.execute(
						sql`
							select c.relname as name, i.indisvalid as valid
							from pg_index i join pg_class c on c.oid = i.indexrelid
							where i.indrelid = ${`${dataSchema}.second`}::regclass
						`,
						'objects',
					);
					expect(createdIndexesAfterSecondRun).toStrictEqual(expectedIndexes);

					const secondDataAfterSecondRun = yield* db.execute(
						sql`select id from ${sql.identifier(dataSchema)}.second`,
						'objects',
					);
					expect(secondDataAfterSecondRun).toStrictEqual(expectedSecondData);
				}));
		});

		describe('with a transaction', () => {
			it.effect('migrator : a failed migration rolls back all pending ones', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					yield* generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 2, 3, 4, 4) });

					const brokenMigration = `insert into ${dataSchema}.missing values (1);`;
					const fixedMigration = `insert into ${dataSchema}.second values (1);`;
					const second = yield* generate({
						name: 'second',
						tables: ['first', 'second'],
						when: Date.UTC(2025, 0, 2, 3, 4, 5),
					});
					appendFileSync(
						`${migrationsFolder}/20250102030405_second/migration.sql`,
						'\n' + BREAKPOINT + '\n' + brokenMigration,
					);

					yield* generate({ name: 'third', tables: ['first', 'second', 'third'], when: Date.UTC(2025, 0, 2, 3, 4, 6) });

					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							rawBatchErrors
								? `relation "${dataSchema}.missing" does not exist`
								: `insert into ${dataSchema}.missing values (1);`,
						),
					});

					const tables = yield* db.execute(
						sql`select table_name from information_schema.tables where table_schema = ${dataSchema} order by table_name`,
						'objects',
					);
					const rows = yield* db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
					// One transaction for all of them, so the first one is rolled back too
					expect(tables).toEqual([]);
					expect(rows).toEqual([]);

					// fix second migration
					writeFileSync(
						`${migrationsFolder}/20250102030405_second/migration.sql`,
						second + '\n' + BREAKPOINT + '\n' + fixedMigration,
					);
					yield* migrate(db, migrationConfig);

					const tablesAfterFix = yield* db.execute(
						sql`select table_name from information_schema.tables where table_schema = ${dataSchema} order by table_name`,
						'objects',
					);
					const rowsAfterFix = yield* db.execute(
						sql`select name from ${migrationsWithSchema} order by id asc`,
						'objects',
					);
					expect(tablesAfterFix).toEqual([{ table_name: 'first' }, { table_name: 'second' }, { table_name: 'third' }]);
					expect(rowsAfterFix).toEqual([
						{ name: '20250102030404_first' },
						{ name: '20250102030405_second' },
						{ name: '20250102030406_third' },
					]);
				}));

			it.effect('migrator : CONCURRENTLY fails', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					yield* generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
					appendFileSync(
						`${migrationsFolder}/20250101000000_users/migration.sql`,
						`\n${BREAKPOINT}\nCREATE INDEX CONCURRENTLY "test_idx" ON users(id);`,
					);

					// The database's error is in the `SqlError` inside the Effect `Cause` of the query error, or in the batch's
					// `SqlError` as it is
					const error: any = yield* Effect.flip(migrate(db, migrationConfig));
					let sqlError: unknown = error;
					if (!rawBatchErrors) {
						assert(Predicate.isTagged(error, 'EffectDrizzleQueryError'));
						const { query, params, cause } = error as EffectDrizzleQueryError;
						expect(query).toContain('CREATE INDEX CONCURRENTLY "test_idx" ON users(id);');
						expect(params).toBeUndefined();

						assert(Cause.isCause(cause));
						const reason = cause.reasons[0];
						assert(reason !== undefined && Cause.isFailReason(reason));
						sqlError = reason.error;
					}
					assert(sqlError instanceof SqlError);
					expect(sqlError.reason.cause).toMatchObject({
						message: expect.stringContaining('CREATE INDEX CONCURRENTLY cannot run inside a transaction block'),
					});

					const indexes = yield* db.execute(
						sql`select indexname from pg_indexes where schemaname = ${dataSchema}`,
						'objects',
					);
					const rows = yield* db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
					expect(indexes).toEqual([]);
					expect(rows).toEqual([]);
				}));
		});
	});
}
