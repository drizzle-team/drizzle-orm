import { expect, it } from '@effect/vitest';
import { sql } from 'drizzle-orm';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/migrator.utils';
import { Predicate } from 'effect';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import { SqlError } from 'effect/sql/SqlError';
import { appendFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { assert, describe } from 'vitest';
import { DB } from './effect-common';
import {
	BREAKPOINT,
	type Config,
	dataSchema,
	generate as generateFiles,
	type GenerateConfig,
	generateV0,
	migrationConfig,
	migrationsFolder,
	migrationsSchema,
	migrationsTable,
	migrationsWithSchema,
	schemasFolder,
	sha256,
	up as upFiles,
} from './migrator';

/** An old version of drizzle-orm on the same database, through its Promise driver */
type OldMigrate = (config: Config) => Effect.Effect<unknown, unknown, any>;

/** The tests of `migrator.ts`, for the Effect drivers. `testLayer` provides `DB` */
export function effectMigratorTests(
	testLayer: Layer.Layer<any, any, never>,
	{ migrate, migrateV1, rawBatchErrors, skipTests = [] }: {
		migrate: (db: any, config: MigrationConfig) => Effect.Effect<unknown, unknown, any>;
		/** drizzle-orm 1.0.0-rc.6 */
		migrateV1?: OldMigrate;
		/**
		 * A migration's transaction runs as one HTTP batch, which fails with the client's `SqlError` as it is, not an
		 * `EffectDrizzleQueryError` with the failed query and the `SqlError` in its `Cause` (neon-http)
		 */
		rawBatchErrors?: boolean;
		/** Names of the tests the driver skips, as `skipTests` of `runCommonEffectPgTests` */
		skipTests?: string[];
	},
) {
	const generate = (config: GenerateConfig) => Effect.promise(() => generateFiles(config));
	const up = Effect.promise(() => upFiles());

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
		it.beforeEach(({ task, skip }) => {
			if (skipTests.includes(task.name)) skip();
		});

		it.afterEach(() => {
			rmSync(migrationsFolder, { recursive: true, force: true });
			rmSync(schemasFolder, { recursive: true, force: true });
		});

		describe('migrations table', () => {
			it.effect('migrator : new database gets the v2 table', () =>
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
						{ column_name: 'name', data_type: 'text', is_nullable: 'YES', column_default: null },
						{ column_name: 'created_at', data_type: 'bigint', is_nullable: 'YES', column_default: null },
						{ column_name: 'hash', data_type: 'text', is_nullable: 'NO', column_default: null },
						{
							column_name: 'applied_at',
							data_type: 'timestamp with time zone',
							is_nullable: 'YES',
							column_default: 'now()',
						},
						{ column_name: 'error_statement', data_type: 'text', is_nullable: 'YES', column_default: null },
						{ column_name: 'error', data_type: 'text', is_nullable: 'YES', column_default: null },
						{ column_name: 'applied_statements', data_type: 'text', is_nullable: 'YES', column_default: null },
					]);

					const ledgerData = yield* db.execute(
						sql`SELECT applied_at, applied_statements, created_at, error, error_statement, hash, id, name FROM ${migrationsWithSchema}`,
						'objects',
					);
					expect(ledgerData.map((it) => ({ ...it, created_at: undefined, applied_at: undefined }))).toStrictEqual([{
						applied_at: undefined,
						applied_statements: null,
						created_at: undefined,
						error: null,
						error_statement: null,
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

					// An empty custom migration, replaced by one without a transaction
					yield* generate({ name: 'third', tables: ['first', 'second'], when: Date.UTC(2025, 0, 3), custom: true });
					const third =
						`${NO_TRANSACTION_DIRECTIVE}\ncreate index concurrently second_id on ${dataSchema}.second (id);`;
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
					].map((it) => ({ ...it, applied_at: true, error_statement: null, error: null, applied_statements: null }));

					yield* migrate(db, migrationConfig);

					const rows = yield* db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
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
							select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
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

		describe('migrations table upgrade', () => {
			it.effect.skipIf(!migrateV1)('migrator : v1 -> v2', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					// rc.6 wrote the same migration files as the current version
					const firstWhen = Date.UTC(2025, 0, 1);
					const first = yield* generate({ name: 'first', tables: ['first'], when: firstWhen });

					yield* migrateV1!(migrationConfig);
					yield* db.execute(sql`insert into ${sql.identifier(dataSchema)}.first values (1)`);

					const columnsV1 = yield* db.execute<{ column_name: string }>(
						sql`
							select column_name from information_schema.columns
							where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
							order by ordinal_position
						`,
						'objects',
					);
					expect(columnsV1.map((it) => it.column_name)).toEqual(['id', 'hash', 'created_at', 'name', 'applied_at']);

					const rowsV1 = yield* db.execute<{ applied_at: string }>(
						sql`select id, name, created_at::text, hash, applied_at::text from ${migrationsWithSchema}`,
						'objects',
					);
					expect(rowsV1).toEqual([{
						id: 1,
						name: '20250101000000_first',
						created_at: `${firstWhen}`,
						hash: sha256(first),
						applied_at: expect.any(String),
					}]);

					const secondWhen = Date.UTC(2025, 0, 2);
					const second = yield* generate({ name: 'second', tables: ['first', 'second'], when: secondWhen });

					// migrate with v2 folders
					yield* migrate(db, { migrationsFolder, migrationsSchema, migrationsTable });

					const columns = yield* db.execute<{ column_name: string }>(
						sql`
							select column_name from information_schema.columns
							where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
							order by ordinal_position
						`,
						'objects',
					);
					expect(columns.map((it) => it.column_name)).toEqual([
						'id',
						'hash',
						'created_at',
						'name',
						'applied_at',
						'error_statement',
						'error',
						'applied_statements',
					]);

					const rows = yield* db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at::text, error_statement, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows).toEqual([
						rowsV1[0]!,
						{
							id: 2,
							name: '20250102000000_second',
							created_at: `${secondWhen}`,
							hash: sha256(second),
							applied_at: expect.any(String),
						},
					].map((it) => ({ ...it, error_statement: null, error: null, applied_statements: null })));

					const createdTables = yield* db.execute(
						sql`
							select table_name, column_name, data_type
							from information_schema.columns
							where table_schema = ${dataSchema}
							order by table_name, ordinal_position
						`,
						'objects',
					);
					expect(createdTables).toStrictEqual([
						{ table_name: 'first', column_name: 'id', data_type: 'integer' },
						{ table_name: 'second', column_name: 'id', data_type: 'integer' },
					]);

					const firstData = yield* db.execute(sql`select id from ${sql.identifier(dataSchema)}.first`, 'objects');
					expect(firstData).toStrictEqual([{ id: 1 }]);

					yield* db.execute(sql`drop schema ${sql.identifier(migrationsSchema)} cascade`);
				}));
		});

		describe('with a transaction', () => {
			it.effect('migrator : failed migration leaves nothing', () =>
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
					expect(tables).toEqual([{ table_name: 'first' }]);
					expect(rows).toEqual([{ name: '20250102030404_first' }]);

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

			it.effect('migrator : CONCURRENTLY without the directive fails', () =>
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

		describe('without a transaction', () => {
			it.effect('migrator : CONCURRENTLY with the directive', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					// The table first: an index of a table created in the same migration is never CONCURRENTLY
					const users = yield* generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
					const index = yield* generate({
						name: 'index',
						tables: ['users'],
						when: Date.UTC(2025, 0, 2),
						indexes: [{
							name: 'id_idx',
							table: 'users',
						}],
						hints: [{
							type: 'concurrently',
							kind: 'create_index',
							entity: [dataSchema, 'users', 'id_idx'],
							value: true, // concurrent
						}],
					});

					expect(users).not.toContain(NO_TRANSACTION_DIRECTIVE);
					expect(index).toContain(NO_TRANSACTION_DIRECTIVE);

					yield* migrate(db, migrationConfig);

					const indexes = yield* db.execute(
						sql`
							select c.relname as name, i.indisvalid as valid
							from pg_index i join pg_class c on c.oid = i.indexrelid
							where i.indrelid = ${`${dataSchema}.users`}::regclass
						`,
						'objects',
					);
					const rows = yield* db.execute(
						sql`
							select id, name, hash, applied_at is not null as applied, error_statement, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(indexes).toEqual([{ name: 'id_idx', valid: true }]);
					expect(rows).toEqual([
						{ id: 1, name: '20250101000000_users', hash: sha256(users) },
						{ id: 2, name: '20250102000000_index', hash: sha256(index) },
					].map((it) => ({ ...it, applied: true, error_statement: null, error: null, applied_statements: null })));
				}));

			it.effect('migrator : directive works only on the first line', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					yield* generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
					yield* generate({ name: 'index', tables: ['users'], when: Date.UTC(2025, 0, 2), custom: true });
					// Below the comment of kit's custom migration, so on the second line
					appendFileSync(
						`${migrationsFolder}/20250102000000_index/migration.sql`,
						`\n${NO_TRANSACTION_DIRECTIVE}\ncreate index concurrently users_id on ${dataSchema}.users (id);`,
					);

					const error: any = yield* Effect.flip(migrate(db, migrationConfig));
					let sqlError: unknown = error;
					if (!rawBatchErrors) {
						assert(Predicate.isTagged(error, 'EffectDrizzleQueryError'));
						const { query, params, cause } = error as EffectDrizzleQueryError;
						expect(query).toContain('create index concurrently users_id on migrator_data.users (id);');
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

					const rows = yield* db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
					expect(rows).toEqual([{ name: '20250101000000_users' }]);
				}));

			// directive is not stored or used in db queries. it is stripped
			it.effect('migrator : directive is not sent to the database', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					yield* generate({ name: 'select', tables: [], when: Date.UTC(2025, 0, 1), custom: true });

					writeFileSync(
						`${migrationsFolder}/20250101000000_select/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\nselect * from ${dataSchema}.missing1;`,
					);

					yield* Effect.flip(migrate(db, migrationConfig));
					const [row] = yield* db.execute<{ error_statement: string }>(
						sql`select error_statement from ${migrationsWithSchema}`,
						'objects',
					);
					expect(row!.error_statement.trim()).toBe(`select * from ${dataSchema}.missing1;`);

					// The same file with the other line ending
					writeFileSync(
						`${migrationsFolder}/20250101000000_select/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\r\nselect * from ${dataSchema}.missing2;`,
					);
					yield* Effect.flip(migrate(db, migrationConfig));

					const [crlfRow] = yield* db.execute<{ error_statement: string }>(
						sql`select error_statement from ${migrationsWithSchema}`,
						'objects',
					);
					expect(crlfRow!.error_statement.trim()).toBe(`select * from ${dataSchema}.missing2;`);
				}));

			it.effect(
				'migrator : failure stores how far the migration got. and next run continues after the last applied statement',
				() =>
					Effect.gen(function*() {
						const db = yield* reset;

						const statement2 = `create unique index concurrently users_2 on ${dataSchema}.users (id);`;
						const statement3 = `create index concurrently users_3 on ${dataSchema}.users (id desc);`;

						// The same id twice, so the unique index fails
						yield* generate({ name: 'first', tables: ['users'], when: Date.UTC(2025, 0, 1) });
						appendFileSync(
							`${migrationsFolder}/20250101000000_first/migration.sql`,
							`${BREAKPOINT}insert into ${dataSchema}.users values (1), (1);`,
						);

						// create index
						const createIndex = yield* generate({
							name: 'second',
							tables: ['users'],
							when: Date.UTC(2025, 0, 2),
							// this will create NO_TRANSACTION_DIRECTIVE
							indexes: [{
								table: 'users',
								name: 'users_idx',
							}],
							hints: [{
								type: 'concurrently',
								kind: 'create_index',
								entity: [dataSchema, 'users', 'users_idx'],
								value: true, // concurrent
							}],
						});
						appendFileSync(
							`${migrationsFolder}/20250102000000_second/migration.sql`,
							`\n${BREAKPOINT}\n${statement2}\n${BREAKPOINT}\n${statement3}`, // add breaking sql statements
						);

						yield* generate({
							name: 'third',
							tables: ['users', 'third'],
							when: Date.UTC(2025, 0, 3),
							indexes: [{
								table: 'users',
								name: 'users_idx',
							}],
						});

						expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
							message: expect.stringContaining(statement2),
						});

						const rows = yield* db.execute<{ error_statement: string | null }>(
							sql`
								select id, name, applied_at is not null as applied, error_statement, error, applied_statements
								from ${migrationsWithSchema} order by id
							`,
							'objects',
						);

						expect(rows.map((it) => ({ ...it, error_statement: it.error_statement?.trim() ?? null }))).toEqual([
							{
								id: 1,
								name: '20250101000000_first',
								applied: true,
								error_statement: null,
								error: null,
								applied_statements: null,
							},
							{
								id: 2,
								name: '20250102000000_second',
								applied: false,
								error_statement: statement2,
								error: expect.stringContaining('could not create unique index "users_2"'),
								// All hashes are trimmed
								applied_statements: JSON.stringify([
									`st1:${sha256(createIndex.replace(NO_TRANSACTION_DIRECTIVE, '').trim())}`,
								]),
							},
						]);

						// The failed unique index stays in the database as invalid, the statement after it did not run
						const indexes = yield* db.execute(
							sql`
								select c.relname as name, i.indisvalid as valid
								from pg_index i join pg_class c on c.oid = i.indexrelid
								where i.indrelid in (to_regclass('${sql.raw(dataSchema)}.users'))
								order by c.relname
							`,
							'objects',
						);
						expect(indexes).toStrictEqual([{ name: 'users_2', valid: false }, { name: 'users_idx', valid: true }]);

						const thirdTable = yield* db.execute(
							sql`select table_name from information_schema.tables where table_schema = ${dataSchema} and table_name = 'third'`,
							'objects',
						);
						expect(thirdTable).toEqual([]);

						// fix 2nd migration by removing breaking sql
						writeFileSync(
							`${migrationsFolder}/20250102000000_second/migration.sql`,
							`${createIndex}\n${BREAKPOINT}\n${statement3}`,
						);

						yield* migrate(db, migrationConfig);

						const rowsAfterPatch = yield* db.execute<{ error_statement: string | null }>(
							sql`
								select id, name, applied_at is not null as applied, error_statement, error, applied_statements
								from ${migrationsWithSchema} order by id
							`,
							'objects',
						);

						expect(rowsAfterPatch.map((it) => ({ ...it, error_statement: it.error_statement?.trim() ?? null })))
							.toEqual(
								[
									{
										id: 1,
										name: '20250101000000_first',
										applied: true,
										error_statement: null,
										error: null,
										applied_statements: null,
									},
									{
										id: 2,
										name: '20250102000000_second',
										applied: true,
										error_statement: null,
										error: null,
										applied_statements: null,
									},
									{
										id: 3,
										name: '20250103000000_third',
										applied: true,
										error_statement: null,
										error: null,
										applied_statements: null,
									},
								],
							);

						// The failed unique index stays in the database as invalid, the statement after it did not run
						const indexesAfterPatch = yield* db.execute(
							sql`
								select c.relname as name, i.indisvalid as valid
								from pg_index i join pg_class c on c.oid = i.indexrelid
								where i.indrelid in (to_regclass('${sql.raw(dataSchema)}.users'))
								order by c.relname
							`,
							'objects',
						);
						expect(indexesAfterPatch).toStrictEqual([{ name: 'users_2', valid: false }, {
							name: 'users_3',
							valid: true,
						}, {
							name: 'users_idx',
							valid: true,
						}]);

						const thirdTableAfterPatch = yield* db.execute(
							sql`select table_name from information_schema.tables where table_schema = ${dataSchema} and table_name = 'third'`,
							'objects',
						);
						expect(thirdTableAfterPatch).toEqual([{ table_name: 'third' }]);
					}),
			);

			it.effect('migrator : changed applied statement fails and runs nothing', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					const statement1 = `create table first (id integer);`;
					const statement2 = `create table second (id integer);`;
					const statement3 = `create table third (id integer);`;

					yield* generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2, `select * from missing;`].join(BREAKPOINT)}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from missing;`),
					});

					const rowsBefore = yield* db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
					expect(rowsBefore).toEqual([
						expect.objectContaining({
							name: '20250102000000_tables',
							applied_statements: JSON.stringify([`st1:${sha256(statement1)}`, `st2:${sha256(statement2)}`]),
						}),
					]);

					// Edited
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[statement1, `create table second (id bigint);`, statement3].join(BREAKPOINT)
						}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
						),
					});

					// Moved
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement1, statement3].join(BREAKPOINT)}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
						),
					});

					// Removed
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement3].join(BREAKPOINT)}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
						),
					});

					// Another statement is inserted between the applied ones
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement3, statement2].join(BREAKPOINT)}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
						),
					});

					const rowsAfter = yield* db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
					const tables = yield* db.execute(
						sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
						'objects',
					);
					expect(rowsAfter).toEqual(rowsBefore);
					expect(tables).toEqual([{ table_name: 'first' }, { table_name: 'second' }]);

					// Back to the applied statements: continues
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2, statement3].join(BREAKPOINT)}`,
					);
					yield* migrate(db, migrationConfig);

					const tablesAfterFix = yield* db.execute(
						sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
						'objects',
					);
					expect(tablesAfterFix).toEqual([{ table_name: 'first' }, { table_name: 'second' }, { table_name: 'third' }]);
				}));

			it.effect('migrator : fewer statements than applied fails', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					const statement1 = `create table ${dataSchema}.first (id integer);`;
					const statement2 = `create table ${dataSchema}.second (id integer);`;

					// just create schema here
					yield* generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });

					yield* generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });

					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[statement1, statement2, `select * from ${dataSchema}.missing;`].join(BREAKPOINT)
						}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from ${dataSchema}.missing;`),
					});

					const rowsBefore = yield* db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${statement1}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(
							'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
						),
					});

					const rowsAfter = yield* db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
					expect(rowsAfter).toEqual(rowsBefore);
				}));

			it.effect('migrator : first statement fails, next run starts over in the same row', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					yield* generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });
					yield* generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[`select * from "missing";`, `create table "second" (id integer);`].join(BREAKPOINT)
						}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from "missing";`),
					});

					const rows = yield* db.execute(
						sql`
							select id, applied_at is not null as applied, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows).toEqual([
						{ id: 1, applied: true, error: null, applied_statements: null },
						{
							id: 2,
							applied: false,
							error: expect.stringContaining(`relation "missing" does not exist`),
							applied_statements: '[]',
						},
					]);

					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[`create table first (id integer);`, `create table second (id integer);`].join(
								BREAKPOINT,
							)
						}`,
					);
					yield* migrate(db, migrationConfig);

					const rowsAfterFix = yield* db.execute(
						sql`
							select id, applied_at is not null as applied, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					const tables = yield* db.execute(
						sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
						'objects',
					);
					expect(rowsAfterFix).toEqual([
						{ id: 1, applied: true, error: null, applied_statements: null },
						{ id: 2, applied: true, error: null, applied_statements: null },
					]);
					expect(tables).toEqual([{ table_name: 'first' }, { table_name: 'second' }]);
				}));

			it.effect('migrator : all statements are applied but the row is not finished', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					const statement1 = `create table first (id integer);`;
					const statement2 = `create table second (id integer);`;

					yield* generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2) });
					writeFileSync(
						`${migrationsFolder}/20250102000000_tables/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2].join(BREAKPOINT)}`,
					);
					yield* migrate(db, migrationConfig);

					// What stays when the process dies after the last statement
					yield* db.execute(sql`
						update ${migrationsWithSchema} set applied_at = null, applied_statements = ${
						JSON.stringify([`st1:${sha256(statement1)}`, `st2:${sha256(statement2)}`])
					}
						where name = '20250102000000_tables'
					`);

					// not unapplied statements, so just update row to finished
					yield* migrate(db, migrationConfig);

					const rows = yield* db.execute(
						sql`
							select id, applied_at is not null as applied, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows).toEqual([
						{ id: 1, applied: true, applied_statements: null },
					]);
				}));

			it.effect('migrator : merged migration in the middle runs before the partially applied one continues', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					// first.sql
					yield* generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

					// Made on another branch from `first`, and merged after `second` failed
					yield* generate({ name: 'between', tables: ['first', 'between'], when: Date.UTC(2025, 0, 1, 12) });
					cpSync(
						`${migrationsFolder}/20250101120000_between`,
						`${migrationsFolder}-copy/20250101120000_between`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}/20250101120000_between`, { recursive: true });

					// Without a transaction because of the concurrent index, and fails at statement 2
					const second = yield* generate({
						name: 'second',
						tables: ['first'],
						when: Date.UTC(2025, 0, 2),
						indexes: [{ table: 'first', name: 'first_idx' }],
						hints: [{
							type: 'concurrently',
							kind: 'create_index',
							entity: [dataSchema, 'first', 'first_idx'],
							value: true,
						}],
					});

					const statement3 = `create index concurrently first_2 on ${dataSchema}.first (id desc);`;
					appendFileSync(
						`${migrationsFolder}/20250102000000_second/migration.sql`,
						`${BREAKPOINT}select * from ${dataSchema}.missing;${BREAKPOINT}${statement3}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from ${dataSchema}.missing;`),
					});

					// The merge, and `second` is fixed
					cpSync(
						`${migrationsFolder}-copy/20250101120000_between`,
						`${migrationsFolder}/20250101120000_between`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}-copy`, { recursive: true });
					writeFileSync(
						`${migrationsFolder}/20250102000000_second/migration.sql`,
						`${second}${BREAKPOINT}${statement3}`,
					);

					yield* migrate(db, migrationConfig);

					const rows = yield* db.execute(
						sql`select id, name, applied_at is not null as applied, applied_statements from ${migrationsWithSchema} order by id`,
						'objects',
					);
					expect(rows).toEqual([
						{ id: 1, name: '20250101000000_first', applied: true, applied_statements: null },
						// Keeps the row of the first run
						{ id: 2, name: '20250102000000_second', applied: true, applied_statements: null },
						{ id: 3, name: '20250101120000_between', applied: true, applied_statements: null },
					]);

					// OIDs are given out in increasing order, so this is the order in which the tables and indexes were created:
					// `between` runs first, then `second` continues after its applied statement
					const created = yield* db.execute(
						sql`select relname from pg_class where relnamespace = ${dataSchema}::regnamespace order by oid`,
						'objects',
					);
					expect(created).toEqual([
						{ relname: 'first' },
						{ relname: 'first_idx' },
						{ relname: 'between' },
						{ relname: 'first_2' },
					]);
				}));

			it.effect('migrator : two partially applied migrations continue in folder name order', () =>
				Effect.gen(function*() {
					const db = yield* reset;

					const second1 = `create table ${dataSchema}.second_1 (id integer);`;
					const second2 = `create table ${dataSchema}.second_2 (id integer);`;
					const between1 = `create table ${dataSchema}.between_1 (id integer);`;
					const between2 = `create table ${dataSchema}.between_2 (id integer);`;

					yield* generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

					// Made on another branch from `first`, and merged after `second` failed
					yield* generate({ name: 'between', tables: ['first'], when: Date.UTC(2025, 0, 1, 12), custom: true });
					cpSync(
						`${migrationsFolder}/20250101120000_between`,
						`${migrationsFolder}-copy/20250101120000_between`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}/20250101120000_between`, { recursive: true });

					yield* generate({ name: 'second', tables: ['first'], when: Date.UTC(2025, 0, 2), custom: true });
					writeFileSync(
						`${migrationsFolder}/20250102000000_second/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[second1, `select * from ${dataSchema}.missing;`, second2].join(BREAKPOINT)
						}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from ${dataSchema}.missing;`),
					});

					// The merge. `between` sorts before `second`, so it runs first, and fails too
					cpSync(
						`${migrationsFolder}-copy/20250101120000_between`,
						`${migrationsFolder}/20250101120000_between`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}-copy`, { recursive: true });
					writeFileSync(
						`${migrationsFolder}/20250101120000_between/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${
							[between1, `select * from ${dataSchema}.missing2;`, between2].join(BREAKPOINT)
						}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from ${dataSchema}.missing2;`),
					});

					const rows = yield* db.execute<{ error_statement: string | null }>(
						sql`
							select id, name, applied_at is not null as applied, error_statement, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows.map((it) => ({ ...it, error_statement: it.error_statement?.trim() ?? null }))).toEqual([
						{ id: 1, name: '20250101000000_first', applied: true, error_statement: null, applied_statements: null },
						{
							id: 2,
							name: '20250102000000_second',
							applied: false,
							error_statement: `select * from ${dataSchema}.missing;`,
							applied_statements: JSON.stringify([`st1:${sha256(second1)}`]),
						},
						{
							id: 3,
							name: '20250101120000_between',
							applied: false,
							error_statement: `select * from ${dataSchema}.missing2;`,
							applied_statements: JSON.stringify([`st1:${sha256(between1)}`]),
						},
					]);

					// Only `between` is fixed: it finishes, then `second` fails again
					writeFileSync(
						`${migrationsFolder}/20250101120000_between/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[between1, between2].join(BREAKPOINT)}`,
					);
					expect(yield* Effect.flip(migrate(db, migrationConfig))).toMatchObject({
						message: expect.stringContaining(`select * from ${dataSchema}.missing;`),
					});

					const rowsAfterBetween = yield* db.execute(
						sql`select id, applied_at is not null as applied from ${migrationsWithSchema} order by id`,
						'objects',
					);
					expect(rowsAfterBetween).toEqual([
						{ id: 1, applied: true },
						{ id: 2, applied: false },
						{ id: 3, applied: true },
					]);

					// `second` is fixed too
					writeFileSync(
						`${migrationsFolder}/20250102000000_second/migration.sql`,
						`${NO_TRANSACTION_DIRECTIVE}\n${[second1, second2].join(BREAKPOINT)}`,
					);
					yield* migrate(db, migrationConfig);

					const rowsAfterFix = yield* db.execute(
						sql`select id, applied_at is not null as applied, applied_statements from ${migrationsWithSchema} order by id`,
						'objects',
					);
					expect(rowsAfterFix).toEqual([
						{ id: 1, applied: true, applied_statements: null },
						{ id: 2, applied: true, applied_statements: null },
						{ id: 3, applied: true, applied_statements: null },
					]);

					// OIDs are given out in increasing order, so this is the order in which the tables were created
					const created = yield* db.execute(
						sql`select relname from pg_class where relnamespace = ${dataSchema}::regnamespace order by oid`,
						'objects',
					);
					expect(created).toEqual([
						{ relname: 'first' },
						{ relname: 'second_1' },
						{ relname: 'between_1' },
						{ relname: 'between_2' },
						{ relname: 'second_2' },
					]);
				}));
		});
	});
}
