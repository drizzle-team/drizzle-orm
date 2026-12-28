import { sql } from 'drizzle-orm';
import type { MigrationConfig, MigratorInitFailResponse } from 'drizzle-orm/migrator';
import type { PgMigrationConfig, PgResolveMigration } from 'drizzle-orm/postgres/pro-migrations';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/postgres/pro-migrations/migration-program';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { describe, expect, vi } from 'vitest';
import type { PgTestFixtures, Test } from './instrumentation';
import {
	BREAKPOINT,
	dataSchema,
	generate,
	generateV0,
	migrationConfig,
	migrationsFolder,
	migrationsSchema,
	migrationsTable,
	migrationsWithSchema,
	type OldMigrate,
	schemasFolder,
	sha256,
	up,
} from './migrator';

/** `init` is only for drizzle-kit, so it isn't in the public type */
type ProConfig = PgMigrationConfig & { init?: boolean };

/**
 * The tests of `drizzle-orm/postgres/pro-migrations`. Its migrators take credentials and open connections of their own,
 * so `connection` gives what they take for the test's database, and `db` is only what the tests read with
 */
export function proTests<TConnection>(
	test: Test,
	{
		connection,
		migrate: migrateDatabase,
		resolveMigration,
		normalMigrate,
		migrateV0,
		progress,
		rawBatchErrors,
	}: {
		connection: (kit: PgTestFixtures['kit']) => TConnection;
		migrate: (connection: TConnection, config: PgMigrationConfig) => Promise<void | MigratorInitFailResponse>;
		resolveMigration: (connection: TConnection, config: MigrationConfig, target: PgResolveMigration) => Promise<void>;
		/** The migrator that takes a `drizzle()` instance. It makes the v1 table that the pro one upgrades */
		normalMigrate: (db: any, config: MigrationConfig) => Promise<unknown>;
		/** drizzle-orm 0.45 */
		migrateV0?: OldMigrate;
		/** The driver reads the progress of a concurrent index while it runs. Without it (PGlite) none is logged */
		progress: boolean;
		/**
		 * A migration's transaction runs as `db.batch`, which fails with the database's error as it is, not a
		 * `DrizzleQueryError` with the failed query and the database's error as `cause` (neon-http)
		 */
		rawBatchErrors?: boolean;
	},
) {
	const migrate = (kit: PgTestFixtures['kit'], config: ProConfig) =>
		migrateDatabase(connection(kit), { logger: false, ...config });

	/** Writes a migration as it is, without drizzle-kit */
	const write = (name: string, text: string, noTransaction: boolean = false) => {
		mkdirSync(`${migrationsFolder}/${name}`, { recursive: true });
		writeFileSync(
			`${migrationsFolder}/${name}/migration.sql`,
			noTransaction ? `${NO_TRANSACTION_DIRECTIVE}\n${text}` : text,
		);
	};

	const readLedger = async (db: PgTestFixtures['db']) => {
		const rows = await db.execute<{ error_statement: string | null }>(
			sql`
				select name, applied_at is not null as applied, applied_statements, error_statement, error
				from ${migrationsWithSchema} order by id
			`,
			'objects',
		);
		// A statement is stored as it is between its breakpoints, with their line breaks
		return rows; // .map((it) => ({ ...it, error_statement: it.error_statement?.trim() ?? null }));
	};

	/** What the migrations table has of a migration's first statements */
	const hashes = (...statements: string[]) => JSON.stringify(statements.map((it, i) => `st${i + 1}:${sha256(it)}`));

	/** What a run writes to stderr, as it does outside a terminal: line by line */
	const captureLog = () => {
		const { isTTY } = process.stderr;
		process.stderr.isTTY = false;
		let text = '';
		const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
			text += String(chunk);
			return true;
		});
		return {
			/** With `Ns` for the durations */
			text: () => text.replace(/\d+\.\ds/g, 'Ns'),
			stop: () => {
				write.mockRestore();
				process.stderr.isTTY = isTTY;
			},
		};
	};

	describe('pro migrator', () => {
		// As in `migrator.ts`: 0.45 changes the client it gets, so each test here has a client of its own
		test.override('kit', async ({ provider }, { onCleanup }) => {
			const pooled = await provider();
			const { client, query, batch, database }: PgTestFixtures['kit'] = await pooled.reopen();
			onCleanup(async () => {
				await (client.end?.() ?? client.close?.());
				pooled.release();
			});
			return { client, query, batch, database };
		});

		test.beforeEach(async ({ db }) => {
			await db.execute(sql`drop schema if exists public cascade`);
			await db.execute(sql`create schema public`);
			await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade`);
			await db.execute(sql`drop schema if exists ${sql.identifier(dataSchema)} cascade`);
		});

		test.afterEach(() => {
			rmSync(migrationsFolder, { recursive: true, force: true });
			rmSync(schemasFolder, { recursive: true, force: true });
		});

		describe('migrations table', () => {
			test('pro migrator : new database gets the v2 table', async ({ db, kit }) => {
				// The folder gets its name from `when`: 20250101000000_first
				const first = await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

				await migrate(kit, migrationConfig);

				const columns = await db.execute(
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
					{ column_name: 'error_statement', data_type: 'text', is_nullable: 'YES', column_default: null },
					{ column_name: 'error', data_type: 'text', is_nullable: 'YES', column_default: null },
					{ column_name: 'applied_statements', data_type: 'text', is_nullable: 'YES', column_default: null },
				]);

				const ledgerData = await db.execute(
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

				const createdTable = await db.execute(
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
			});

			test('pro migrator : applied migrations are recorded, second run does nothing', async ({ db, kit }) => {
				const first = await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

				// A row, so a second run of this migration would be seen in the data
				const second = `${await generate({
					name: 'second',
					tables: ['first', 'second'],
					when: Date.UTC(2025, 0, 2, 3, 4, 5),
				})}${BREAKPOINT}insert into ${dataSchema}.second values (1);`;
				writeFileSync(`${migrationsFolder}/20250102030405_second/migration.sql`, second);

				// An empty custom migration, replaced by one without a transaction
				await generate({ name: 'third', tables: ['first', 'second'], when: Date.UTC(2025, 0, 3), custom: true });
				const third = `${NO_TRANSACTION_DIRECTIVE}\ncreate index concurrently second_id on ${dataSchema}.second (id);`;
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

				await migrate(kit, migrationConfig);

				const rows = await db.execute(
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
				const createdTables = await db.execute(
					sql`
						select table_name, column_name, data_type
						from information_schema.columns
						where table_schema = ${dataSchema}
						order by table_name, ordinal_position
					`,
					'objects',
				);
				expect(createdTables).toStrictEqual(expectedTables);

				const createdIndexes = await db.execute(
					sql`
						select c.relname as name, i.indisvalid as valid
						from pg_index i join pg_class c on c.oid = i.indexrelid
						where i.indrelid = ${`${dataSchema}.second`}::regclass
					`,
					'objects',
				);
				expect(createdIndexes).toStrictEqual(expectedIndexes);

				const expectedSecondData = [{ id: 1 }];
				const secondData = await db.execute(sql`select id from ${sql.identifier(dataSchema)}.second`, 'objects');
				expect(secondData).toStrictEqual(expectedSecondData);

				await migrate(kit, migrationConfig);

				const rowsAfterSecondRun = await db.execute(
					sql`
						select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
						from ${migrationsWithSchema} order by id
					`,
					'objects',
				);
				expect(rowsAfterSecondRun).toEqual(expected);

				const createdTablesAfterSecondRun = await db.execute(
					sql`
						select table_name, column_name, data_type
						from information_schema.columns
						where table_schema = ${dataSchema}
						order by table_name, ordinal_position
					`,
					'objects',
				);
				expect(createdTablesAfterSecondRun).toStrictEqual(expectedTables);

				const createdIndexesAfterSecondRun = await db.execute(
					sql`
						select c.relname as name, i.indisvalid as valid
						from pg_index i join pg_class c on c.oid = i.indexrelid
						where i.indrelid = ${`${dataSchema}.second`}::regclass
					`,
					'objects',
				);
				expect(createdIndexesAfterSecondRun).toStrictEqual(expectedIndexes);

				const secondDataAfterSecondRun = await db.execute(
					sql`select id from ${sql.identifier(dataSchema)}.second`,
					'objects',
				);
				expect(secondDataAfterSecondRun).toStrictEqual(expectedSecondData);
			});
		});

		describe('migrations table upgrade', () => {
			test.skipIf(!migrateV0)('pro migrator : v0 -> v2', async ({ db, client, kit }) => {
				// v0 stored milliseconds, the names of the folders have only seconds
				const firstWhen = Date.UTC(2025, 0, 1) + 123;
				const secondWhen = Date.UTC(2025, 0, 2) + 999;
				generateV0({ name: 'first', tables: ['first'], when: firstWhen });
				generateV0({ name: 'second', tables: ['first', 'second'], when: secondWhen });

				const first = readFileSync(`${migrationsFolder}/0000_first.sql`, 'utf8');
				const second = readFileSync(`${migrationsFolder}/0001_second.sql`, 'utf8');

				await migrateV0!(client, migrationConfig, kit.database);
				await db.execute(sql`insert into ${sql.identifier(dataSchema)}.second values (1)`);

				const columnsV0 = await db.execute<{ column_name: string }>(
					sql`
						select column_name from information_schema.columns
						where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
						order by ordinal_position
					`,
					'objects',
				);
				expect(columnsV0.map((it) => it.column_name)).toStrictEqual(['id', 'hash', 'created_at']);

				await up();

				const thirdWhen = Date.UTC(2025, 0, 3);
				const third = await generate({ name: 'third', tables: ['first', 'second', 'third'], when: thirdWhen });
				// The second one was edited after it was applied: its hash differs, so it's matched by time
				writeFileSync(`${migrationsFolder}/20250102000000_second/migration.sql`, `-- edited\n${second}`);

				await migrate(kit, migrationConfig);

				const columns = await db.execute<{ column_name: string }>(
					sql`
						select column_name from information_schema.columns
						where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
						order by ordinal_position
					`,
					'objects',
				);
				expect(columns.map((it) => it.column_name)).toStrictEqual([
					'id',
					'hash',
					'created_at',
					'name',
					'applied_at',
					'error_statement',
					'error',
					'applied_statements',
				]);

				const rows = await db.execute(
					sql`
						select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
						from ${migrationsWithSchema} order by id
					`,
					'objects',
				);
				expect(rows).toEqual([
					// The time when they were applied isn't known
					{ id: 1, name: '20250101000000_first', created_at: `${firstWhen}`, hash: sha256(first), applied_at: false },
					{
						id: 2,
						name: '20250102000000_second',
						created_at: `${secondWhen}`,
						hash: sha256(second),
						applied_at: false,
					},
					{
						id: 3,
						name: '20250103000000_third',
						created_at: `${thirdWhen}`,
						hash: sha256(third),
						applied_at: true,
					},
				].map((it) => ({ ...it, error_statement: null, error: null, applied_statements: null })));

				const createdTables = await db.execute(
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
					{ table_name: 'third', column_name: 'id', data_type: 'integer' },
				]);

				const secondData = await db.execute(sql`select id from ${sql.identifier(dataSchema)}.second`, 'objects');
				expect(secondData).toStrictEqual([{ id: 1 }]);
			});

			test.skipIf(!migrateV0)(
				'pro migrator : v0 -> v2, migrations of the same second are matched by hash',
				async ({ db, client, kit }) => {
					const firstWhen = Date.UTC(2025, 0, 1) + 100;
					const secondWhen = Date.UTC(2025, 0, 1) + 200;
					generateV0({ name: 'first', tables: ['first'], when: firstWhen });
					generateV0({ name: 'second', tables: ['first', 'second'], when: secondWhen });

					const first = readFileSync(`${migrationsFolder}/0000_first.sql`, 'utf8');
					const second = readFileSync(`${migrationsFolder}/0001_second.sql`, 'utf8');

					await migrateV0!(client, migrationConfig, kit.database);

					await up();

					const thirdWhen = Date.UTC(2025, 0, 2);
					const third = await generate({ name: 'third', tables: ['first', 'second', 'third'], when: thirdWhen });

					await migrate(kit, migrationConfig);

					const rows = await db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rows).toEqual([
						{ id: 1, name: '20250101000000_first', created_at: `${firstWhen}`, hash: sha256(first), applied_at: false },
						{
							id: 2,
							name: '20250101000000_second',
							created_at: `${secondWhen}`,
							hash: sha256(second),
							applied_at: false,
						},
						{
							id: 3,
							name: '20250102000000_third',
							created_at: `${thirdWhen}`,
							hash: sha256(third),
							applied_at: true,
						},
					].map((it) => ({ ...it, error_statement: null, error: null, applied_statements: null })));

					const createdTables = await db.execute(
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
						{ table_name: 'third', column_name: 'id', data_type: 'integer' },
					]);
				},
			);

			test.skipIf(!migrateV0)(
				'pro migrator : v0 row without a local migration fails and changes nothing',
				async ({ db, client, kit }) => {
					const firstWhen = Date.UTC(2025, 0, 1) + 123;
					const secondWhen = Date.UTC(2025, 0, 2) + 999;
					generateV0({ name: 'first', tables: ['first'], when: firstWhen });
					generateV0({ name: 'second', tables: ['first', 'second'], when: secondWhen });

					const first = readFileSync(`${migrationsFolder}/0000_first.sql`, 'utf8');
					const second = readFileSync(`${migrationsFolder}/0001_second.sql`, 'utf8');

					await migrateV0!(client, migrationConfig, kit.database);
					await db.execute(sql`insert into ${sql.identifier(dataSchema)}.second values (1)`);

					await up();

					const thirdWhen = Date.UTC(2025, 0, 3);
					await generate({ name: 'third', tables: ['first', 'second', 'third'], when: thirdWhen });
					const third = readFileSync(`${migrationsFolder}/20250103000000_third/migration.sql`, 'utf8');
					cpSync(
						`${migrationsFolder}/20250102000000_second`,
						`${migrationsFolder}-copy/20250102000000_second`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}/20250102000000_second`, { recursive: true });

					// double check
					await expect(migrate(kit, migrationConfig)).rejects.toThrow(
						'While upgrading your database migrations table we found 1 migrations ([id: 2, created_at: 1735776000999]) in the database that do not match any local migration. A row matches the local migration with the same hash, or the only unused local migration in the same second. This means that some migrations were applied to the database but are missing from the local environment',
					);
					await expect(migrate(kit, migrationConfig)).rejects.toThrow(
						'While upgrading your database migrations table we found 1 migrations ([id: 2, created_at: 1735776000999]) in the database that do not match any local migration. A row matches the local migration with the same hash, or the only unused local migration in the same second. This means that some migrations were applied to the database but are missing from the local environment',
					);

					// Still the v0 table, with the same rows
					const columns = await db.execute<{ column_name: string }>(
						sql`
							select column_name from information_schema.columns
							where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
							order by ordinal_position
						`,
						'objects',
					);
					expect(columns.map((it) => it.column_name)).toStrictEqual(['id', 'hash', 'created_at']);

					const rows = await db.execute(
						sql`select id, created_at::text, hash from ${migrationsWithSchema} order by id`,
						'objects',
					);
					expect(rows).toEqual([
						{ id: 1, created_at: `${firstWhen}`, hash: sha256(first) },
						{ id: 2, created_at: `${secondWhen}`, hash: sha256(second) },
					]);

					const createdTables = await db.execute(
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

					const secondData = await db.execute(sql`select id from ${sql.identifier(dataSchema)}.second`, 'objects');
					expect(secondData).toStrictEqual([{ id: 1 }]);

					// return back
					cpSync(
						`${migrationsFolder}-copy/20250102000000_second`,
						`${migrationsFolder}/20250102000000_second`,
						{ recursive: true },
					);
					rmSync(`${migrationsFolder}-copy/20250102000000_second`, { recursive: true });

					await migrate(kit, migrationConfig);

					// Still the v0 table, with the same rows
					const columnsAfterPatch = await db.execute<{ column_name: string }>(
						sql`
							select column_name from information_schema.columns
							where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
							order by ordinal_position
						`,
						'objects',
					);
					expect(columnsAfterPatch.map((it) => it.column_name)).toStrictEqual([
						'id',
						'hash',
						'created_at',
						'name',
						'applied_at',
						'error_statement',
						'error',
						'applied_statements',
					]);

					const rowsAfterPatch = await db.execute(
						sql`
							select id, name, created_at::text, hash, applied_at is not null as applied_at, error_statement, error, applied_statements
							from ${migrationsWithSchema} order by id
						`,
						'objects',
					);
					expect(rowsAfterPatch).toEqual([
						{ id: 1, name: '20250101000000_first', created_at: `${firstWhen}`, hash: sha256(first), applied_at: false },
						{
							id: 2,
							name: '20250102000000_second',
							created_at: `${secondWhen}`,
							hash: sha256(second),
							applied_at: false,
						},
						{ id: 3, name: '20250103000000_third', created_at: `${thirdWhen}`, hash: sha256(third), applied_at: true },
					].map((it) => ({ ...it, error_statement: null, error: null, applied_statements: null })));

					const createdTablesAfterPatch = await db.execute(
						sql`
							select table_name, column_name, data_type
							from information_schema.columns
							where table_schema = ${dataSchema}
							order by table_name, ordinal_position
						`,
						'objects',
					);
					expect(createdTablesAfterPatch).toStrictEqual([
						{ table_name: 'first', column_name: 'id', data_type: 'integer' },
						{ table_name: 'second', column_name: 'id', data_type: 'integer' },
						{ table_name: 'third', column_name: 'id', data_type: 'integer' },
					]);

					const secondDataAfterPatch = await db.execute(
						sql`select id from ${sql.identifier(dataSchema)}.second`,
						'objects',
					);
					expect(secondDataAfterPatch).toStrictEqual([{ id: 1 }]);
				},
			);

			test('pro migrator : v1 -> v2', async ({ db, kit }) => {
				const firstWhen = Date.UTC(2025, 0, 1);
				const first = await generate({ name: 'first', tables: ['first'], when: firstWhen });

				await normalMigrate(db, migrationConfig);
				await db.execute(sql`insert into ${sql.identifier(dataSchema)}.first values (1)`);

				const columnsV1 = await db.execute<{ column_name: string }>(
					sql`
						select column_name from information_schema.columns
						where table_schema = ${migrationsSchema} and table_name = ${migrationsTable}
						order by ordinal_position
					`,
					'objects',
				);
				expect(columnsV1.map((it) => it.column_name)).toEqual(['id', 'hash', 'created_at', 'name', 'applied_at']);

				const rowsV1 = await db.execute<{ applied_at: string }>(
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
				const second = await generate({ name: 'second', tables: ['first', 'second'], when: secondWhen });

				// migrate with v2 folders
				await migrate(kit, { migrationsFolder, migrationsSchema, migrationsTable });

				const columns = await db.execute<{ column_name: string }>(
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

				const rows = await db.execute(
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

				const createdTables = await db.execute(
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

				const firstData = await db.execute(sql`select id from ${sql.identifier(dataSchema)}.first`, 'objects');
				expect(firstData).toStrictEqual([{ id: 1 }]);

				await db.execute(sql`drop schema ${sql.identifier(migrationsSchema)} cascade`);
			});
		});

		describe('with a transaction', () => {
			test('pro migrator : failed migration leaves nothing, the ones before it stay', async ({ db, kit }) => {
				await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 2, 3, 4, 4) });

				const brokenMigration = `insert into ${dataSchema}.missing values (1);`;
				const fixedMigration = `insert into ${dataSchema}.second values (1);`;
				const second = await generate({
					name: 'second',
					tables: ['first', 'second'],
					when: Date.UTC(2025, 0, 2, 3, 4, 5),
				});
				appendFileSync(
					`${migrationsFolder}/20250102030405_second/migration.sql`,
					'\n' + BREAKPOINT + '\n' + brokenMigration,
				);

				await generate({ name: 'third', tables: ['first', 'second', 'third'], when: Date.UTC(2025, 0, 2, 3, 4, 6) });

				await expect(migrate(kit, migrationConfig)).rejects.toThrow(
					rawBatchErrors
						? `relation "${dataSchema}.missing" does not exist`
						: `insert into ${dataSchema}.missing values (1);`,
				);

				const tables = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = ${dataSchema} order by table_name`,
					'objects',
				);
				const rows = await db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
				expect(tables).toEqual([{ table_name: 'first' }]);
				expect(rows).toEqual([{ name: '20250102030404_first' }]);

				// fix second migration
				writeFileSync(
					`${migrationsFolder}/20250102030405_second/migration.sql`,
					second + '\n' + BREAKPOINT + '\n' + fixedMigration,
				);
				await migrate(kit, migrationConfig);

				const tablesAfterFix = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = ${dataSchema} order by table_name`,
					'objects',
				);
				const rowsAfterFix = await db.execute(
					sql`select name from ${migrationsWithSchema} order by id asc`,
					'objects',
				);
				expect(tablesAfterFix).toEqual([{ table_name: 'first' }, { table_name: 'second' }, { table_name: 'third' }]);
				expect(rowsAfterFix).toEqual([
					{ name: '20250102030404_first' },
					{ name: '20250102030405_second' },
					{ name: '20250102030406_third' },
				]);
			});

			test('pro migrator : CONCURRENTLY without the directive fails', async ({ db, kit }) => {
				await generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
				appendFileSync(
					`${migrationsFolder}/20250101000000_users/migration.sql`,
					`\n${BREAKPOINT}\nCREATE INDEX CONCURRENTLY "test_idx" ON users(id);`,
				);

				const inTransaction = expect.objectContaining({
					message: expect.stringContaining('cannot run inside a transaction block'),
				});
				await expect(migrate(kit, migrationConfig)).rejects.toMatchObject(
					rawBatchErrors ? inTransaction : { cause: inTransaction },
				);

				const indexes = await db.execute(
					sql`select indexname from pg_indexes where schemaname = ${dataSchema}`,
					'objects',
				);
				const rows = await db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
				expect(indexes).toEqual([]);
				expect(rows).toEqual([]);
			});
		});

		describe('without a transaction', () => {
			test('pro migrator : CONCURRENTLY with the directive', async ({ db, kit }) => {
				// The table first: an index of a table created in the same migration is never CONCURRENTLY
				const users = await generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
				const index = await generate({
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
					pro: true,
				});

				expect(users).not.toContain(NO_TRANSACTION_DIRECTIVE);
				expect(index).toContain(NO_TRANSACTION_DIRECTIVE);

				await migrate(kit, migrationConfig);

				const indexes = await db.execute(
					sql`
						select c.relname as name, i.indisvalid as valid
						from pg_index i join pg_class c on c.oid = i.indexrelid
						where i.indrelid = ${`${dataSchema}.users`}::regclass
					`,
					'objects',
				);
				const rows = await db.execute(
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
			});

			test('pro migrator : directive works only on the first line', async ({ db, kit }) => {
				await generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
				await generate({ name: 'index', tables: ['users'], when: Date.UTC(2025, 0, 2), custom: true });
				// Below the comment of kit's custom migration, so on the second line
				appendFileSync(
					`${migrationsFolder}/20250102000000_index/migration.sql`,
					`\n${NO_TRANSACTION_DIRECTIVE}\ncreate index concurrently users_id on ${dataSchema}.users (id);`,
				);

				const inTransaction = expect.objectContaining({
					message: expect.stringContaining('cannot run inside a transaction block'),
				});
				await expect(migrate(kit, migrationConfig)).rejects.toMatchObject(
					rawBatchErrors ? inTransaction : { cause: inTransaction },
				);

				const rows = await db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
				expect(rows).toEqual([{ name: '20250101000000_users' }]);
			});

			// directive is not stored or used in db queries. it is stripped
			test('pro migrator : directive is not sent to the database', async ({ db, kit }) => {
				await generate({ name: 'select', tables: [], when: Date.UTC(2025, 0, 1), custom: true });

				writeFileSync(
					`${migrationsFolder}/20250101000000_select/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\nselect * from ${dataSchema}.missing1;`,
				);

				await expect(migrate(kit, migrationConfig)).rejects.toThrow();
				const [row] = await db.execute<{ error_statement: string }>(
					sql`select error_statement from ${migrationsWithSchema}`,
					'objects',
				);
				expect(row!.error_statement.trim()).toBe(`select * from ${dataSchema}.missing1;`);

				// The same file with the other line ending
				writeFileSync(
					`${migrationsFolder}/20250101000000_select/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\r\nselect * from ${dataSchema}.missing2;`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow();

				const [crlfRow] = await db.execute<{ error_statement: string }>(
					sql`select error_statement from ${migrationsWithSchema}`,
					'objects',
				);
				expect(crlfRow!.error_statement.trim()).toBe(`select * from ${dataSchema}.missing2;`);
			});

			test('pro migrator : failure stores how far the migration got. and next run continues after the last applied statement', async ({ db, kit }) => {
				const statement2 = `create unique index concurrently users_2 on ${dataSchema}.users (id);`;
				const statement3 = `create index concurrently users_3 on ${dataSchema}.users (id desc);`;

				// The same id twice, so the unique index fails
				await generate({ name: 'first', tables: ['users'], when: Date.UTC(2025, 0, 1) });
				appendFileSync(
					`${migrationsFolder}/20250101000000_first/migration.sql`,
					`${BREAKPOINT}insert into ${dataSchema}.users values (1), (1);`,
				);

				// create index
				const createIndex = await generate({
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
					pro: true,
				});
				appendFileSync(
					`${migrationsFolder}/20250102000000_second/migration.sql`,
					`\n${BREAKPOINT}\n${statement2}\n${BREAKPOINT}\n${statement3}`, // add breaking sql statements
				);

				await generate({
					name: 'third',
					tables: ['users', 'third'],
					when: Date.UTC(2025, 0, 3),
					indexes: [{
						table: 'users',
						name: 'users_idx',
					}],
				});

				await expect(migrate(kit, migrationConfig)).rejects.toThrow(statement2);

				const rows = await db.execute<{ error_statement: string | null }>(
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
				const indexes = await db.execute(
					sql`
						select c.relname as name, i.indisvalid as valid
						from pg_index i join pg_class c on c.oid = i.indexrelid
						where i.indrelid in (to_regclass('${sql.raw(dataSchema)}.users'))
						order by c.relname
					`,
					'objects',
				);
				expect(indexes).toStrictEqual([{ name: 'users_2', valid: false }, { name: 'users_idx', valid: true }]);

				const thirdTable = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = ${dataSchema} and table_name = 'third'`,
					'objects',
				);
				expect(thirdTable).toEqual([]);

				// fix 2nd migration by removing breaking sql
				writeFileSync(
					`${migrationsFolder}/20250102000000_second/migration.sql`,
					`${createIndex}\n${BREAKPOINT}\n${statement3}`,
				);

				await migrate(kit, migrationConfig);

				const rowsAfterPatch = await db.execute<{ error_statement: string | null }>(
					sql`
						select id, name, applied_at is not null as applied, error_statement, error, applied_statements
						from ${migrationsWithSchema} order by id
					`,
					'objects',
				);

				expect(rowsAfterPatch.map((it) => ({ ...it, error_statement: it.error_statement?.trim() ?? null }))).toEqual([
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
				]);

				// The failed unique index stays in the database as invalid, the statement after it did not run
				const indexesAfterPatch = await db.execute(
					sql`
						select c.relname as name, i.indisvalid as valid
						from pg_index i join pg_class c on c.oid = i.indexrelid
						where i.indrelid in (to_regclass('${sql.raw(dataSchema)}.users'))
						order by c.relname
					`,
					'objects',
				);
				expect(indexesAfterPatch).toStrictEqual([{ name: 'users_2', valid: false }, { name: 'users_3', valid: true }, {
					name: 'users_idx',
					valid: true,
				}]);

				const thirdTableAfterPatch = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = ${dataSchema} and table_name = 'third'`,
					'objects',
				);
				expect(thirdTableAfterPatch).toEqual([{ table_name: 'third' }]);
			});

			test('pro migrator : changed applied statement fails and runs nothing', async ({ db, kit }) => {
				const statement1 = `create table first (id integer);`;
				const statement2 = `create table second (id integer);`;
				const statement3 = `create table third (id integer);`;

				// await generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });
				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2, `select * from missing;`].join(BREAKPOINT)}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from missing;`);

				const rowsBefore = await db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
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
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Moved
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement1, statement3].join(BREAKPOINT)}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Removed
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement3].join(BREAKPOINT)}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Another statement is inserted between the applied ones
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement3, statement2].join(BREAKPOINT)}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				const rowsAfter = await db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
				const tables = await db.execute(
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
				await migrate(kit, migrationConfig);

				const tablesAfterFix = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				);
				expect(tablesAfterFix).toEqual([{ table_name: 'first' }, { table_name: 'second' }, { table_name: 'third' }]);
			});

			test('pro migrator : first statement fails, next run starts over in the same row', async ({ db, kit }) => {
				await generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });
				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${
						[`select * from "missing";`, `create table "second" (id integer);`].join(BREAKPOINT)
					}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from "missing";`);

				const rows = await db.execute(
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
						// The Data API wraps the database's message: `Database error code: 0. Message: ERROR: relation …`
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
				await migrate(kit, migrationConfig);

				const rowsAfterFix = await db.execute(
					sql`
						select id, applied_at is not null as applied, error, applied_statements
						from ${migrationsWithSchema} order by id
					`,
					'objects',
				);
				const tables = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				);
				expect(rowsAfterFix).toEqual([
					{ id: 1, applied: true, error: null, applied_statements: null },
					{ id: 2, applied: true, error: null, applied_statements: null },
				]);
				expect(tables).toEqual([{ table_name: 'first' }, { table_name: 'second' }]);
			});

			test('pro migrator : all statements are applied but the row is not finished', async ({ db, kit }) => {
				const statement1 = `create table first (id integer);`;
				const statement2 = `create table second (id integer);`;

				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2) });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2].join(BREAKPOINT)}`,
				);
				await migrate(kit, migrationConfig);

				// What stays when the process dies after the last statement
				await db.execute(sql`
					update ${migrationsWithSchema} set applied_at = null, applied_statements = ${
					JSON.stringify([`st1:${sha256(statement1)}`, `st2:${sha256(statement2)}`])
				}
					where name = '20250102000000_tables'
				`);

				// not unapplied statements, so just update row to finished
				await migrate(kit, migrationConfig);

				const rows = await db.execute(
					sql`
						select id, applied_at is not null as applied, applied_statements
						from ${migrationsWithSchema} order by id
					`,
					'objects',
				);
				expect(rows).toEqual([
					{ id: 1, applied: true, applied_statements: null },
				]);
			});

			test('pro migrator : merged migration in the middle runs before the partially applied one continues', async ({ db, kit }) => {
				// first.sql
				await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

				// Made on another branch from `first`, and merged after `second` failed
				await generate({ name: 'between', tables: ['first', 'between'], when: Date.UTC(2025, 0, 1, 12) });
				cpSync(
					`${migrationsFolder}/20250101120000_between`,
					`${migrationsFolder}-copy/20250101120000_between`,
					{ recursive: true },
				);
				rmSync(`${migrationsFolder}/20250101120000_between`, { recursive: true });

				// Without a transaction because of the concurrent index, and fails at statement 2
				// first.sql +
				// second.sql -> create index success, create first_idx success, select * from ${dataSchema}.missing; breaks
				const second = await generate({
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
					pro: true,
				});

				const statement3 = `create index concurrently first_2 on ${dataSchema}.first (id desc);`;
				appendFileSync(
					`${migrationsFolder}/20250102000000_second/migration.sql`,
					`${BREAKPOINT}select * from ${dataSchema}.missing;${BREAKPOINT}${statement3}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

				// The merge, and `second` is fixed
				// first.sql +
				// between.sql -> create table between
				// second.sql -> create index success, create first_idx success, select * from ${dataSchema}.missing removed, statement3 applied
				cpSync(
					`${migrationsFolder}-copy/20250101120000_between`,
					`${migrationsFolder}/20250101120000_between`,
					{ recursive: true },
				);
				rmSync(`${migrationsFolder}-copy`, { recursive: true });
				writeFileSync(`${migrationsFolder}/20250102000000_second/migration.sql`, `${second}${BREAKPOINT}${statement3}`);

				await migrate(kit, migrationConfig);

				const rows = await db.execute(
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
				const created = await db.execute(
					sql`select relname from pg_class where relnamespace = ${dataSchema}::regnamespace order by oid`,
					'objects',
				);
				expect(created).toEqual([
					{ relname: 'first' },
					{ relname: 'first_idx' },
					{ relname: 'between' },
					{ relname: 'first_2' },
				]);
			});

			test('pro migrator : two partially applied migrations continue in folder name order', async ({ db, kit }) => {
				const second1 = `create table ${dataSchema}.second_1 (id integer);`;
				const second2 = `create table ${dataSchema}.second_2 (id integer);`;
				const between1 = `create table ${dataSchema}.between_1 (id integer);`;
				const between2 = `create table ${dataSchema}.between_2 (id integer);`;

				await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

				// Made on another branch from `first`, and merged after `second` failed
				await generate({ name: 'between', tables: ['first'], when: Date.UTC(2025, 0, 1, 12), custom: true });
				cpSync(
					`${migrationsFolder}/20250101120000_between`,
					`${migrationsFolder}-copy/20250101120000_between`,
					{ recursive: true },
				);
				rmSync(`${migrationsFolder}/20250101120000_between`, { recursive: true });

				await generate({ name: 'second', tables: ['first'], when: Date.UTC(2025, 0, 2), custom: true });
				writeFileSync(
					`${migrationsFolder}/20250102000000_second/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[second1, `select * from ${dataSchema}.missing;`, second2].join(BREAKPOINT)}`,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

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
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing2;`);

				const rows = await db.execute<{ error_statement: string | null }>(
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
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

				const rowsAfterBetween = await db.execute(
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
				await migrate(kit, migrationConfig);

				const rowsAfterFix = await db.execute(
					sql`select id, applied_at is not null as applied, applied_statements from ${migrationsWithSchema} order by id`,
					'objects',
				);
				expect(rowsAfterFix).toEqual([
					{ id: 1, applied: true, applied_statements: null },
					{ id: 2, applied: true, applied_statements: null },
					{ id: 3, applied: true, applied_statements: null },
				]);

				// OIDs are given out in increasing order, so this is the order in which the tables were created
				const created = await db.execute(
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
			});
		});

		describe('config', () => {
			test('pro migrator : own schema and table name', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id integer);');
				const config = { migrationsFolder, migrationsSchema, migrationsTable: 'My migrations' };

				await migrate(kit, config);
				await migrate(kit, config);

				const rows = await db.execute(
					sql`select id, name from ${sql.identifier(migrationsSchema)}.${sql.identifier('My migrations')}`,
					'objects',
				);
				expect(rows).toEqual([{ id: 1, name: '20250101000000_first' }]);
			});

			test('pro migrator : init records the only migration without running it', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id integer);');

				expect(await migrate(kit, { ...migrationConfig, init: true })).toBeUndefined();

				expect(await readLedger(db)).toEqual([{
					name: '20250101000000_first',
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);

				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual([]);

				expect(await migrate(kit, { ...migrationConfig, init: true })).toEqual({ exitCode: 'databaseMigrations' });
			});

			test('pro migrator : init fails with several migrations', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id integer);');
				write('20250102000000_second', 'create table second (id integer);');

				expect(await migrate(kit, { ...migrationConfig, init: true })).toEqual({ exitCode: 'localMigrations' });

				expect(await readLedger(db)).toEqual([]);
			});

			test('pro migrator : a normal migrator works on the v2 table', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id integer);');
				await migrate(kit, migrationConfig);

				write('20250102000000_second', 'create table second (id integer);');
				await normalMigrate(db, migrationConfig);

				write('20250103000000_third', 'create table third (id integer);');
				await migrate(kit, migrationConfig);

				expect(await readLedger(db)).toEqual([
					{
						name: '20250101000000_first',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
					{
						name: '20250102000000_second',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
					{
						name: '20250103000000_third',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
				]);

				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['first', 'second', 'third']);
			});
		});

		describe('resolve a statement', () => {
			const name = '20250101000000_tables';
			const first = 'create table first (id int);';
			const broken = 'select 1/0;';
			const third = 'create table third (id int);';

			test('pro migrator : the failed statement is recorded without being run, and migrate continues after it', async ({ db, kit }) => {
				write(name, [first, broken, third].join(`${BREAKPOINT}\n`), true);

				await expect(migrate(kit, migrationConfig)).rejects.toThrow(broken);

				expect(await readLedger(db)).toEqual([{
					name,
					applied: false,
					applied_statements: hashes(first),
					error_statement: expect.stringContaining(broken),
					error: expect.stringContaining('division by zero'),
				}]);

				expect(await resolveMigration(connection(kit), migrationConfig, { migration: name, statement: 2 }))
					.toBeUndefined();
				// Recorded only: the third statement is not run by it
				expect(await readLedger(db)).toEqual([{
					name,
					applied: false,
					applied_statements: hashes(first, broken),
					error_statement: null,
					error: null,
				}]);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['first']);

				await migrate(kit, migrationConfig);
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);
				const createdTablesAfterMigrate = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTablesAfterMigrate).toEqual(['first', 'third']);
			});

			test('pro migrator : the last statement finishes the migration', async ({ db, kit }) => {
				write(name, [first, broken].join(BREAKPOINT), true);
				write('20250102000000_next', 'create table next (id int);');

				await expect(migrate(kit, migrationConfig)).rejects.toThrow(broken);
				expect(await readLedger(db)).toEqual([{
					name,
					applied: false,
					applied_statements: hashes(first),
					error_statement: expect.stringContaining(broken),
					error: expect.stringContaining('division by zero'),
				}]);

				await resolveMigration(connection(kit), migrationConfig, { migration: name, statement: 2 });
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);

				await migrate(kit, migrationConfig);
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}, {
					name: '20250102000000_next',
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['first', 'next']);
			});

			test('pro migrator : the first statement of a migration that never started', async ({ db, kit }) => {
				write(name, [broken, third].join(BREAKPOINT), true);

				await resolveMigration(connection(kit), migrationConfig, { migration: name, statement: 1 });
				expect(await readLedger(db)).toEqual([{
					name,
					applied: false,
					applied_statements: hashes(broken),
					error_statement: null,
					error: null,
				}]);

				await migrate(kit, migrationConfig);
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['third']);
			});

			test('pro migrator : only the statement the migration stopped at', async ({ db, kit }) => {
				write(name, [first, broken, third, 'create table fourth (id int);'].join(BREAKPOINT), true);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow(broken);
				const before = await readLedger(db);

				const resolve = (statement: number) =>
					resolveMigration(connection(kit), migrationConfig, { migration: name, statement });

				await expect(resolve(1)).rejects.toThrow(
					`Can't resolve statement 1 of migration "${name}": it is already recorded as applied. 1 of the migration's 4 statement(s) are applied, so only statement 2 can be resolved`,
				);
				await expect(resolve(3)).rejects.toThrow(
					`Can't resolve statement 3 of migration "${name}": the statement(s) before it are not applied. 1 of the migration's 4 statement(s) are applied, so only statement 2 can be resolved`,
				);
				for (const statement of [0, 5, 1.5, -1]) {
					await expect(resolve(statement)).rejects.toThrow(
						`Can't resolve statement ${statement} of migration "${name}": the migration has 4 statement(s), numbered from 1`,
					);
				}

				// Nothing was recorded by them
				expect(await readLedger(db)).toEqual(before);
			});

			test('pro migrator : not of a migration that runs in a transaction', async ({ db, kit }) => {
				write(name, [first, third].join(BREAKPOINT));

				await expect(resolveMigration(connection(kit), migrationConfig, { migration: name, statement: 1 }))
					.rejects.toThrow(
						`Can't resolve statement 1 of migration "${name}": it runs in a transaction, so all of its statements are applied or none is. Resolve the whole migration, without a statement.`,
					);
				// Refused before the database is touched
				const ledgerSchema = await db.execute(
					sql`select schema_name from information_schema.schemata where schema_name = ${migrationsSchema}`,
					'objects',
				);
				expect(ledgerSchema).toEqual([]);
			});
		});

		describe('resolve a whole migration', () => {
			const name = '20250101000000_tables';

			test('pro migrator : one with a transaction is recorded as applied, and is not run', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id int);');
				write('20250102000000_second', 'create table second (id int);');
				write('20250103000000_third', 'create table third (id int);');

				await resolveMigration(connection(kit), migrationConfig, { migration: '20250102000000_second' });
				expect(await readLedger(db)).toEqual([{
					name: '20250102000000_second',
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual([]);

				// The others are still to run
				await migrate(kit, migrationConfig);
				expect(await readLedger(db)).toEqual([
					{
						name: '20250102000000_second',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
					{
						name: '20250101000000_first',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
					{
						name: '20250103000000_third',
						applied: true,
						applied_statements: null,
						error_statement: null,
						error: null,
					},
				]);
				const createdTablesAfterMigrate = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTablesAfterMigrate).toEqual(['first', 'third']);
			});

			test('pro migrator : one without a transaction that never started', async ({ db, kit }) => {
				write(name, ['create table first (id int);', 'create table second (id int);'].join(BREAKPOINT), true);

				await resolveMigration(connection(kit), migrationConfig, { migration: name });
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);

				await migrate(kit, migrationConfig);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual([]);
			});

			test('pro migrator : the row of a partially applied one becomes the row of an applied one', async ({ db, kit }) => {
				write(
					name,
					['create table first (id int);', 'select 1/0;', 'create table third (id int);'].join(BREAKPOINT),
					true,
				);
				await expect(migrate(kit, migrationConfig)).rejects.toThrow('select 1/0;');

				// Also after the file was changed: the whole file is what is recorded
				write(name, ['create table first (id bigint);', 'create table third (id int);'].join(BREAKPOINT), true);

				await resolveMigration(connection(kit), migrationConfig, { migration: name });
				expect(await readLedger(db)).toEqual([{
					name,
					applied: true,
					applied_statements: null,
					error_statement: null,
					error: null,
				}]);

				await migrate(kit, migrationConfig);
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['first']);
			});

			test('pro migrator : a migration that is not in the folder is refused', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id int);');

				await expect(resolveMigration(connection(kit), migrationConfig, { migration: '20250101000000_missing' }))
					.rejects.toThrow(
						`Can't resolve migration "20250101000000_missing": the migrations folder has no migration with this name`,
					);
				const ledgerSchema = await db.execute(
					sql`select schema_name from information_schema.schemata where schema_name = ${migrationsSchema}`,
					'objects',
				);
				expect(ledgerSchema).toEqual([]);
			});

			test('pro migrator : an applied migration is refused, as a whole and by statement', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id int);');
				write('20250102000000_second', 'create table second (id int);', true);
				await migrate(kit, migrationConfig);
				const before = await readLedger(db);

				for (
					const target of [
						{ migration: '20250101000000_first' },
						{ migration: '20250102000000_second' },
						{ migration: '20250102000000_second', statement: 1 },
					]
				) {
					await expect(resolveMigration(connection(kit), migrationConfig, target)).rejects.toThrow(
						`Can't resolve migration "${target.migration}": it is already applied`,
					);
				}
				expect(await readLedger(db)).toEqual(before);
			});
		});

		describe('logger', () => {
			test('pro migrator : migrations and their statements are logged', async ({ kit }) => {
				write(
					'20250101000000_first',
					['create table first (id int);', `insert into first\n  select 1;`, `select '${'x'.repeat(200)}';`]
						.join(BREAKPOINT),
				);
				write('20250102000000_second', ['create table second (id int);', 'select 1/0;'].join(BREAKPOINT), true);

				const log = captureLog();
				try {
					await expect(migrate(kit, { ...migrationConfig, logger: true })).rejects.toThrow('select 1/0;');
					expect(log.text()).toBe(
						[
							'Migrating to version 20250102000000_second (2 migrations in total):',
							'',
							'--  20250101000000_first (1 of 2)',
							'    -> create table first (id int);',
							'    -> insert into first select 1;',
							`    -> select '${'x'.repeat(91)}…`,
							'  -- ok (Ns)',
							'',
							'--  20250102000000_second (2 of 2)',
							'    -> create table second (id int);',
							'    -> select 1/0;',
							'',
							'  -- failed (Ns): division by zero',
							'',
						].join('\n'),
					);
				} finally {
					log.stop();
				}

				write('20250102000000_second', ['create table second (id int);', 'select 1;'].join(BREAKPOINT), true);
				const next = captureLog();
				try {
					await migrate(kit, { ...migrationConfig, logger: true });
					await migrate(kit, { ...migrationConfig, logger: true });
					expect(next.text()).toBe(
						[
							'Migrating to version 20250102000000_second (1 migration in total):',
							'',
							'--  20250102000000_second',
							'    -> select 1;',
							'  -- ok (Ns)',
							'No migrations to apply',
							'',
						].join('\n'),
					);
				} finally {
					next.stop();
				}
			});

			test('pro migrator : logger: false logs nothing', async ({ db, kit }) => {
				write('20250101000000_first', 'create table first (id int);');
				write('20250102000000_index', 'create index concurrently first_id on first (id);', true);

				const log = captureLog();
				try {
					await migrate(kit, { ...migrationConfig, logger: false });
					expect(log.text()).toBe('');
				} finally {
					log.stop();
				}
				const createdTables = (await db.execute<{ table_name: string }>(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				)).map((it) => it.table_name);
				expect(createdTables).toEqual(['first']);
			});

			test.skipIf(progress)('pro migrator : a concurrent index is logged without its progress', async ({ kit }) => {
				write('20250101000000_first', 'create table first (id int);');
				write('20250102000000_index', 'create index concurrently first_id on first (id);', true);

				const log = captureLog();
				try {
					await migrate(kit, { ...migrationConfig, logger: true });
					expect(log.text()).toContain('    -> create index concurrently first_id on first (id);\n  -- ok (Ns)\n');
				} finally {
					log.stop();
				}
			});

			test.skipIf(!progress)('pro migrator : progress of a concurrent index is logged', async ({ db, kit, peer }) => {
				write('20250101000000_first', 'create table first (id int);');
				await migrate(kit, migrationConfig);

				/** Runs the pending migration while `peer` has a transaction on the table, until `waiting` is logged */
				const migrateWhileHeld = async (waiting: string) => {
					const log = captureLog();
					try {
						await peer!.query('begin');
						await peer!.query('insert into first values (1)');
						const run = migrate(kit, { ...migrationConfig, logger: true });
						try {
							// The first read of the progress is after 2 seconds
							await vi.waitFor(() => expect(log.text()).toContain(waiting), { timeout: 20_000, interval: 100 });
						} finally {
							await peer!.query('commit');
							await run;
						}
						return log.text();
					} finally {
						log.stop();
					}
				};

				write('20250102000000_create', 'create index concurrently first_id on first (id);', true);
				expect(await migrateWhileHeld('waiting for writers before build')).toBe(
					`Migrating to version 20250102000000_create (1 migration in total):

--  20250102000000_create
    -> create index concurrently first_id on first (id);
       waiting for writers before build
       done in Ns
  -- ok (Ns)
`,
				);

				write('20250103000000_drop', 'drop index concurrently first_id;', true);
				expect(await migrateWhileHeld('waiting for transactions that use the table, 1 of 2')).toBe(
					`Migrating to version 20250103000000_drop (1 migration in total):

--  20250103000000_drop
    -> drop index concurrently first_id;
       waiting for transactions that use the table, 1 of 2
       done in Ns
  -- ok (Ns)
`,
				);

				const indexes = await db.execute(sql`select indexname from pg_indexes where schemaname = 'public'`, 'objects');
				expect(indexes).toEqual([]);
			});

			test.skipIf(!progress)('pro migrator : an index that a failed build left is logged', async ({ kit }) => {
				write(
					'20250101000000_first',
					['create table first (id int);', 'insert into first values (1), (1);'].join(BREAKPOINT),
				);
				write('20250102000000_index', 'create unique index concurrently first_id on first (id);', true);

				const log = captureLog();
				try {
					await expect(migrate(kit, { ...migrationConfig, logger: true })).rejects.toThrow();
					expect(log.text()).toContain(
						`       failed in Ns
       Note: the failed build left the index "first_id" invalid. Queries don't use it, and every write to the table still updates it. Drop it before the next run: DROP INDEX CONCURRENTLY "public"."first_id";

  -- failed (Ns): could not create unique index "first_id"
`,
					);
				} finally {
					log.stop();
				}
			});
		});
	});
}
