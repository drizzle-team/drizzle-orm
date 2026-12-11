import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pull } from 'src/cli/commands/pull-mssql';
import { HintsHandler } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { interimToDDL } from 'src/dialects/mssql/ddl';
import { mssqlFormat } from 'src/dialects/mssql/format';
import { fromDatabaseForDrizzle } from 'src/dialects/mssql/introspect';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import { describe, expect, onTestFinished, test } from 'vitest';
import { quietly } from '../other/migration-flow';
import { prepareTestDatabase } from './mocks';

describe.skipIf(!process.env.MSSQL_CONNECTION_STRING)('pull', () => {
	test('pull into an empty folder writes a base snapshot that check accepts and generate continues', async () => {
		const { db, close } = await prepareTestDatabase();
		onTestFinished(close);
		await db.query(`CREATE SCHEMA [sales];`);
		await db.query(`
			CREATE TABLE [users] (
				[id] int NOT NULL,
				[name] varchar(100) NOT NULL CONSTRAINT [users_name_default] DEFAULT 'none',
				CONSTRAINT [users_pkey] PRIMARY KEY([id]),
				CONSTRAINT [users_name_unique] UNIQUE([name]),
				CONSTRAINT [users_id_check] CHECK ([id] > 0)
			);
		`);
		await db.query(`CREATE INDEX [users_name_idx] ON [users] ([name]);`);
		await db.query(`
			CREATE TABLE [sales].[orders] (
				[id] int NOT NULL,
				[user_id] int,
				CONSTRAINT [orders_pkey] PRIMARY KEY([id]),
				CONSTRAINT [orders_user_fk] FOREIGN KEY ([user_id]) REFERENCES [users]([id])
			);
		`);
		await db.query(`CREATE VIEW [user_names] AS SELECT [id], [name] FROM [users];`);
		// The folder is inside the package, because generate imports the schema.ts that pull writes, and it imports
		// drizzle-orm.
		mkdirSync('tests/mssql/tmp', { recursive: true });
		const out = mkdtempSync(join('tests/mssql/tmp', 'pull-'));
		onTestFinished(() => rmSync(out, { recursive: true, force: true }));
		const migrations = { table: '__drizzle_migrations', schema: 'drizzle' };

		const { schemaPath } = await quietly(() =>
			pull(
				'camel',
				out,
				true,
				{ url: '' },
				{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
				migrations,
				false,
				{ db, migrate: async () => {} },
			)
		);

		const folders = readdirSync(out, { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name);
		expect(folders).toHaveLength(1);
		const snapshot = JSON.parse(readFileSync(join(out, folders[0], 'snapshot.json'), 'utf8'));
		expect(snapshot).toMatchObject({ version: '3', dialect: 'mssql', type: 'base' });
		const { ddl: introspected } = interimToDDL(await fromDatabaseForDrizzle(db, () => true, () => {}, migrations));
		expect(normalizeDDL(snapshot.ddl)).toStrictEqual(normalizeDDL(introspected.entities.list()));
		expect([...new Set(snapshot.ddl.map((it: { entityType: string }) => it.entityType))].sort()).toStrictEqual(
			['checks', 'columns', 'defaults', 'fks', 'indexes', 'pks', 'schemas', 'tables', 'uniques', 'views'],
		);
		await quietly(async () => checkDeltaMigrations(out, mssqlFormat));
		const generated = await quietly(() =>
			generateMigration({
				dialect: 'mssql',
				filenames: [schemaPath],
				schemaSource: SchemaSource.fromFilenames([schemaPath]),
				out,
				breakpoints: true,
				name: 'next',
				custom: false,
				bundle: false,
				explain: false,
				hints: new HintsHandler(),
			}, mssqlFormat)
		);
		expect(generated).toStrictEqual({ status: 'no_changes', dialect: 'mssql' });
	});
});
