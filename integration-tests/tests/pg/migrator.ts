import { types as neonTypes } from '@neondatabase/serverless';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import { Hint } from 'drizzle-kit/cli';
import { sql } from 'drizzle-orm';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/migrator.utils';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { describe, expect, vi } from 'vitest';
import type { PgTestFixtures, Test } from './instrumentation';

// The tests of drizzle-kit set it, and drizzle-kit adds it to the path of the schema file.
// Empty instead of deleted: drizzle-kit 0.31 loads `.env` again, and dotenv doesn't override a variable that is set
process.env['TEST_CONFIG_PATH_PREFIX'] = '';

export const BREAKPOINT = '\n--> statement-breakpoint\n';

// Migrations create their tables in `dataSchema`, the migrations table is in `ledgerSchema`
export const dataSchema = 'migrator_data';
export const migrationsSchema = 'migrator_ledger';
export const migrationsTable = '__drizzle_migrations';
export const migrationsWithSchema = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

export const migrationsFolder = './migrations/pg-migrator';
export const migrationConfig = { migrationsFolder, migrationsSchema: migrationsSchema };

export const schemasFolder = './migrations/pg-migrator-schemas';

/**
 * Schema file for drizzle-kit. Other tables or indexes are another path: on Bun drizzle-kit loads the file with
 * `import()`, which keeps the first content of a path for the whole test file
 */
const writeSchema = (
	orm: 'orm045' | 'drizzle-orm',
	tables: string[],
	indexes?: GenerateConfig['indexes'],
) => {
	const indexNames = (indexes ?? []).map((it) => `-${it.table}.${it.name}`).join('');
	const path = `${schemasFolder}/${orm}-${tables.join('-')}${indexNames}.ts`;
	mkdirSync(schemasFolder, { recursive: true });
	writeFileSync(
		path,
		[
			`import { integer, pgSchema, index } from '${orm}/pg-core';`,
			`export const schema = pgSchema('${dataSchema}');`,
			...tables.map((it) => {
				let result = `export const ${it} = schema.table('${it}', { id: integer() }`;

				const found = indexes?.find((idx) => idx?.table === it);
				if (found) {
					result += `, (t) => [index('${found.name}').on(t.id)]`;
				}
				result += ');';
				return result;
			}),
		].join('\n'),
	);
	return path;
};

export type GenerateConfig = {
	name: string;
	tables: string[];
	when?: number;
	indexes?: {
		table: string;
		name: string;
	}[];
	hints?: Hint[];
	custom?: boolean;
};

/** CLI of drizzle-kit 0.31. It writes the current time to the journal, so `when` is set there afterwards */
export const generateV0 = ({ name, tables, when }: GenerateConfig) => {
	const schema = writeSchema('orm045', tables);
	const args = ['--dialect=postgresql', `--schema=${schema}`, `--out=${migrationsFolder}`, `--name=${name}`];
	// `env` as it is now, with `TEST_CONFIG_PATH_PREFIX` above: without it, Bun passes the env the process started with
	execSync(`node ./node_modules/kit031/bin.cjs generate ${args.join(' ')}`, { env: { ...process.env } });

	if (!when) return;

	// patch journal with needed when time
	const journalPath = `${migrationsFolder}/meta/_journal.json`;
	const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
	journal.entries.at(-1).when = when;
	writeFileSync(journalPath, JSON.stringify(journal, null, 2));
};

// From `drizzle-kit/dist`, so drizzle-kit has to be built
const importKit = () => import('drizzle-kit/cli');

/** `drizzle-kit up` of this repo: moves the folder of 0.31 to the current layout */
export const up = async () => {
	const kit = await importKit();
	const result = await kit.up({ dialect: 'postgresql', out: migrationsFolder });
	if (result.status !== 'ok') throw new Error(`drizzle-kit up: ${JSON.stringify(result)}`);
};

/** `drizzle-kit generate` of this repo. Returns the content of the new migration */
export const generate = async (
	config: GenerateConfig,
): Promise<string> => {
	const { name, custom, when, tables, indexes, hints } = config;

	const kit = await importKit();

	const schema = writeSchema('drizzle-orm', tables, indexes);

	if (when) vi.setSystemTime(when);

	const result = await kit.generate({ dialect: 'postgresql', schema, out: migrationsFolder, name, custom, hints })
		.finally(() => vi.useRealTimers());

	if (!('migration_path' in result)) throw new Error(`drizzle-kit generate: ${JSON.stringify(result)}`);

	return readFileSync(result.migration_path, 'utf8');
};

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export type Config = { migrationsFolder: string; migrationsSchema: string; migrationsTable?: string };

/**
 * An old version of drizzle-orm on the same database. It gets the client, because `db` is of the current version, and
 * the database's name for a client that isn't bound to one (aws-data-api)
 */
type OldMigrate = (client: any, config: Config, database: string | undefined) => Promise<unknown>;

/**
 * Old drizzle versions also change Neon's process-wide type parsers, read by every client of `@neondatabase/serverless`
 * (0.45 neon-http and netlify-db make dates and intervals come back as text). The parser table is private to its
 * `pg-types`, so each change made during the test is recorded with the parser it replaced, and put back after it
 */
const trackTypeParsers = () => {
	const { setTypeParser } = neonTypes;
	const undo: (() => void)[] = [];
	neonTypes.setTypeParser = ((oid: any, format: any, parser?: any) => {
		// `setTypeParser(oid, parser)` sets the text format's
		const parserFormat = typeof format === 'function' ? 'text' : format;
		const previous = neonTypes.getTypeParser(oid, parserFormat);
		undo.push(() => setTypeParser(oid, parserFormat, previous));
		return setTypeParser(oid, format, parser);
	}) as typeof setTypeParser;

	return () => {
		neonTypes.setTypeParser = setTypeParser;
		for (const fn of undo.reverse()) fn();
	};
};

export function tests(
	test: Test,
	{ migrate, migrateV0, migrateV1, rawBatchErrors }: {
		migrate: (db: any, config: MigrationConfig) => Promise<unknown>;
		/** drizzle-orm 0.45 */
		migrateV0?: OldMigrate;
		/** drizzle-orm 1.0.0-rc.5 */
		migrateV1?: OldMigrate;
		/**
		 * A migration's transaction runs as `db.batch`, which fails with the database's error as it is, not a
		 * `DrizzleQueryError` with the failed query and the database's error as `cause` (neon-http)
		 */
		rawBatchErrors?: boolean;
	},
) {
	describe('migrator', () => {
		// Old drizzle versions change the client they get (0.45 postgres-js stops encoding json and date params): each test
		// here gets a client of its own, on one of the pool's databases, closed after it, so no other test runs on it.
		// `override` in this describe: only its tests, and the file's pool stays one (`extend` would start a second one)
		test.override('kit', async ({ provider }, { onCleanup }) => {
			const restoreTypeParsers = trackTypeParsers();
			const pooled = await provider();
			const { client, query, batch, database }: PgTestFixtures['kit'] = await pooled.reopen();
			onCleanup(async () => {
				await (client.end?.() ?? client.close?.() ?? client.pool?.end());
				pooled.release();
				restoreTypeParsers();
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
			test('migrator : new database gets the v2 table', async ({ db }) => {
				// The folder gets its name from `when`: 20250101000000_first
				const first = await generate({ name: 'first', tables: ['first'], when: Date.UTC(2025, 0, 1) });

				await migrate(db, migrationConfig);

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

			test('migrator : applied migrations are recorded, second run does nothing', async ({ db }) => {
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

				await migrate(db, migrationConfig);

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

				await migrate(db, migrationConfig);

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
			test.skipIf(!migrateV0)('migrator : v0 -> v2', async ({ db, client, kit }) => {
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

				await migrate(db, migrationConfig);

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
				'migrator : v0 -> v2, migrations of the same second are matched by hash',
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

					await migrate(db, migrationConfig);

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
				'migrator : v0 row without a local migration fails and changes nothing',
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
					await expect(migrate(db, migrationConfig)).rejects.toThrow(
						'While upgrading your database migrations table we found 1 migrations ([id: 2, created_at: 1735776000999]) in the database that do not match any local migration. A row matches the local migration with the same hash, or the only unused local migration in the same second. This means that some migrations were applied to the database but are missing from the local environment',
					);
					await expect(migrate(db, migrationConfig)).rejects.toThrow(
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

					await migrate(db, migrationConfig);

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

			test.skipIf(!migrateV1)('migrator : v1 -> v2', async ({ db, client, kit }) => {
				// rc.5 wrote the same migration files as the current version
				const firstWhen = Date.UTC(2025, 0, 1);
				const first = await generate({ name: 'first', tables: ['first'], when: firstWhen });

				await migrateV1!(client, migrationConfig, kit.database);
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
				await migrate(db, { migrationsFolder, migrationsSchema, migrationsTable });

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
			test('migrator : failed migration leaves nothing', async ({ db }) => {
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

				await expect(migrate(db, migrationConfig)).rejects.toThrow(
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
				await migrate(db, migrationConfig);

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

			test('migrator : CONCURRENTLY without the directive fails', async ({ db }) => {
				await generate({ name: 'users', tables: ['users'], when: Date.UTC(2025, 0, 1) });
				appendFileSync(
					`${migrationsFolder}/20250101000000_users/migration.sql`,
					`\n${BREAKPOINT}\nCREATE INDEX CONCURRENTLY "test_idx" ON users(id);`,
				);

				const inTransaction = expect.objectContaining({
					message: expect.stringContaining('cannot run inside a transaction block'),
				});
				await expect(migrate(db, migrationConfig)).rejects.toMatchObject(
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
			test('migrator : CONCURRENTLY with the directive', async ({ db }) => {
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
				});

				expect(users).not.toContain(NO_TRANSACTION_DIRECTIVE);
				expect(index).toContain(NO_TRANSACTION_DIRECTIVE);

				await migrate(db, migrationConfig);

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

			test('migrator : directive works only on the first line', async ({ db }) => {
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
				await expect(migrate(db, migrationConfig)).rejects.toMatchObject(
					rawBatchErrors ? inTransaction : { cause: inTransaction },
				);

				const rows = await db.execute(sql`select name from ${migrationsWithSchema} order by id`, 'objects');
				expect(rows).toEqual([{ name: '20250101000000_users' }]);
			});

			// directive is not stored or used in db queries. it is stripped
			test('migrator : directive is not sent to the database', async ({ db }) => {
				await generate({ name: 'select', tables: [], when: Date.UTC(2025, 0, 1), custom: true });

				writeFileSync(
					`${migrationsFolder}/20250101000000_select/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\nselect * from ${dataSchema}.missing1;`,
				);

				await expect(migrate(db, migrationConfig)).rejects.toThrow();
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
				await expect(migrate(db, migrationConfig)).rejects.toThrow();

				const [crlfRow] = await db.execute<{ error_statement: string }>(
					sql`select error_statement from ${migrationsWithSchema}`,
					'objects',
				);
				expect(crlfRow!.error_statement.trim()).toBe(`select * from ${dataSchema}.missing2;`);
			});

			test('migrator : failure stores how far the migration got. and next run continues after the last applied statement', async ({ db }) => {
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

				await expect(migrate(db, migrationConfig)).rejects.toThrow(statement2);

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

				await migrate(db, migrationConfig);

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

			test('migrator : changed applied statement fails and runs nothing', async ({ db }) => {
				const statement1 = `create table first (id integer);`;
				const statement2 = `create table second (id integer);`;
				const statement3 = `create table third (id integer);`;

				// await generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });
				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2, `select * from missing;`].join(BREAKPOINT)}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from missing;`);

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
				await expect(migrate(db, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Moved
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement1, statement3].join(BREAKPOINT)}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Removed
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement2, statement3].join(BREAKPOINT)}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 1 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				// Another statement is inserted between the applied ones
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement3, statement2].join(BREAKPOINT)}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(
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
				await migrate(db, migrationConfig);

				const tablesAfterFix = await db.execute(
					sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
					'objects',
				);
				expect(tablesAfterFix).toEqual([{ table_name: 'first' }, { table_name: 'second' }, { table_name: 'third' }]);
			});

			test('migrator : fewer statements than applied fails', async ({ db }) => {
				const statement1 = `create table ${dataSchema}.first (id integer);`;
				const statement2 = `create table ${dataSchema}.second (id integer);`;

				// just create schema here
				await generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });

				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });

				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${
						[statement1, statement2, `select * from ${dataSchema}.missing;`].join(BREAKPOINT)
					}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

				const rowsBefore = await db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${statement1}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(
					'Migration "20250102000000_tables" is partially applied, and its statement 2 has changed since it was applied. The first 2 statement(s) of the file must stay as they were, so the migration can continue after them',
				);

				const rowsAfter = await db.execute(sql`select * from ${migrationsWithSchema} order by id`, 'objects');
				expect(rowsAfter).toEqual(rowsBefore);
			});

			test('migrator : first statement fails, next run starts over in the same row', async ({ db }) => {
				await generate({ name: 'schema', tables: [], when: Date.UTC(2025, 0, 1) });
				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2), custom: true });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${
						[`select * from "missing";`, `create table "second" (id integer);`].join(BREAKPOINT)
					}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from "missing";`);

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
				await migrate(db, migrationConfig);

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

			test('migrator : all statements are applied but the row is not finished', async ({ db }) => {
				const statement1 = `create table first (id integer);`;
				const statement2 = `create table second (id integer);`;

				await generate({ name: 'tables', tables: [], when: Date.UTC(2025, 0, 2) });
				writeFileSync(
					`${migrationsFolder}/20250102000000_tables/migration.sql`,
					`${NO_TRANSACTION_DIRECTIVE}\n${[statement1, statement2].join(BREAKPOINT)}`,
				);
				await migrate(db, migrationConfig);

				// What stays when the process dies after the last statement
				await db.execute(sql`
					update ${migrationsWithSchema} set applied_at = null, applied_statements = ${
					JSON.stringify([`st1:${sha256(statement1)}`, `st2:${sha256(statement2)}`])
				}
					where name = '20250102000000_tables'
				`);

				// not unapplied statements, so just update row to finished
				await migrate(db, migrationConfig);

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

			test('migrator : merged migration in the middle runs before the partially applied one continues', async ({ db }) => {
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
				});

				const statement3 = `create index concurrently first_2 on ${dataSchema}.first (id desc);`;
				appendFileSync(
					`${migrationsFolder}/20250102000000_second/migration.sql`,
					`${BREAKPOINT}select * from ${dataSchema}.missing;${BREAKPOINT}${statement3}`,
				);
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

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

				await migrate(db, migrationConfig);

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

			test('migrator : two partially applied migrations continue in folder name order', async ({ db }) => {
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
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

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
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing2;`);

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
				await expect(migrate(db, migrationConfig)).rejects.toThrow(`select * from ${dataSchema}.missing;`);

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
				await migrate(db, migrationConfig);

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
	});
}
