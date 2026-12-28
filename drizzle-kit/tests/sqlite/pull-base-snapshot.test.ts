import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pull } from 'src/cli/commands/pull-sqlite';
import { HintsHandler } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { interimToDDL } from 'src/dialects/sqlite/ddl';
import { SchemaSource } from 'src/dialects/sqlite/drizzle';
import { sqliteFormat } from 'src/dialects/sqlite/format';
import { fromDatabaseForDrizzle } from 'src/dialects/sqlite/introspect';
import { expect, onTestFinished, test } from 'vitest';
import { quietly } from '../other/migration-flow';
import { dbFrom } from './mocks';

test('pull into an empty folder writes a base snapshot that check accepts and generate continues', async () => {
	const client = new Database(':memory:');
	onTestFinished(() => {
		client.close();
	});
	client.exec(`
		CREATE TABLE \`users\` (\`id\` integer PRIMARY KEY, \`name\` text NOT NULL, CONSTRAINT \`name_ck\` CHECK (\`name\` <> ''));
		CREATE INDEX \`users_name_idx\` ON \`users\` (\`name\`);
		CREATE TABLE \`posts\` (
			\`id\` integer PRIMARY KEY,
			\`author_id\` integer,
			\`slug\` text,
			CONSTRAINT \`posts_slug_unique\` UNIQUE(\`slug\`),
			FOREIGN KEY (\`author_id\`) REFERENCES \`users\`(\`id\`)
		);
		CREATE VIEW \`user_names\` AS SELECT \`id\`, \`name\` FROM \`users\`;
	`);
	const db = dbFrom(client);
	// The folder is inside the package, because generate imports the schema.ts that pull writes, and it imports
	// drizzle-orm.
	mkdirSync('tests/sqlite/tmp', { recursive: true });
	const out = mkdtempSync(join('tests/sqlite/tmp', 'pull-'));
	onTestFinished(() => rmSync(out, { recursive: true, force: true }));

	const { schemaPath } = await quietly(() =>
		pull(
			'camel',
			out,
			true,
			{ url: ':memory:' },
			{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
			'sqlite',
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			false,
			db as never,
		)
	);

	const folders = readdirSync(out, { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name);
	expect(folders).toHaveLength(1);
	const snapshot = JSON.parse(readFileSync(join(out, folders[0], 'snapshot.json'), 'utf8'));
	expect(snapshot).toMatchObject({ version: '8', dialect: 'sqlite', type: 'base' });
	const migrations = { table: '__drizzle_migrations', schema: 'drizzle' };
	const { ddl: introspected } = interimToDDL(await fromDatabaseForDrizzle(db, () => true, () => {}, migrations));
	expect(normalizeDDL(snapshot.ddl)).toStrictEqual(normalizeDDL(introspected.entities.list()));
	expect([...new Set(snapshot.ddl.map((it: { entityType: string }) => it.entityType))].sort()).toStrictEqual(
		['checks', 'columns', 'fks', 'indexes', 'pks', 'tables', 'uniques', 'views'],
	);
	await quietly(async () => checkDeltaMigrations(out, sqliteFormat));
	const generated = await quietly(() =>
		generateMigration({
			dialect: 'sqlite',
			filenames: [schemaPath],
			schemaSource: SchemaSource.fromFilenames([schemaPath]),
			out,
			breakpoints: true,
			name: 'next',
			custom: false,
			bundle: false,
			explain: false,
			hints: new HintsHandler(),
		}, sqliteFormat)
	);
	expect(generated).toStrictEqual({ status: 'no_changes', dialect: 'sqlite' });
});
