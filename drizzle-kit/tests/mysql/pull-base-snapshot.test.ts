import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pull } from 'src/cli/commands/pull-mysql';
import { HintsHandler } from 'src/cli/hints';
import { mysqlFormat } from 'src/dialects/mysql/format';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { quietly } from '../other/migration-flow';
import { prepareTestDatabase, type TestDatabase } from './mocks';

describe.skipIf(!process.env.MYSQL_CONNECTION_STRING)('pull', () => {
	let _: TestDatabase;

	beforeAll(async () => {
		_ = await prepareTestDatabase();
		await _.clear();
	});

	afterAll(async () => {
		await _?.close();
	});

	test('pull into an empty folder writes a base snapshot that check accepts and generate continues', async () => {
		for (
			const statement of [
				"CREATE TABLE `users` (`id` int PRIMARY KEY, `name` varchar(255) NOT NULL, CONSTRAINT `name_ck` CHECK (`name` <> ''));",
				'CREATE INDEX `users_name_idx` ON `users` (`name`);',
				'CREATE TABLE `posts` (`id` int PRIMARY KEY, `author_id` int, FOREIGN KEY (`author_id`) REFERENCES `users` (`id`));',
				'CREATE VIEW `user_names` AS SELECT `id`, `name` FROM `users`;',
			]
		) {
			await _.db.query(statement, []);
		}
		// The folder is inside the package, because generate imports the schema.ts that pull writes, and it imports
		// drizzle-orm.
		mkdirSync('tests/mysql/tmp', { recursive: true });
		const out = mkdtempSync(join('tests/mysql/tmp', 'pull-'));
		onTestFinished(() => rmSync(out, { recursive: true, force: true }));

		const { schemaPath } = await quietly(() =>
			pull(
				'camel',
				out,
				true,
				{ url: _.db_url },
				{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				false,
				// The connection of this test, so that the handler opens no connection that the test cannot close.
				{ db: _.db, database: 'drizzle' } as never,
			)
		);

		const folders = readdirSync(out, { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name);
		expect(folders).toHaveLength(1);
		const snapshot = JSON.parse(readFileSync(join(out, folders[0], 'snapshot.json'), 'utf8'));
		expect(snapshot).toMatchObject({ type: 'base' });
		expect([...new Set(snapshot.ddl.map((it: { entityType: string }) => it.entityType))].sort()).toStrictEqual(
			['checks', 'columns', 'fks', 'indexes', 'pks', 'tables', 'views'],
		);
		await quietly(async () => checkDeltaMigrations(out, mysqlFormat));
		const generated = await quietly(() =>
			generateMigration({
				dialect: 'mysql',
				filenames: [schemaPath],
				schemaSource: SchemaSource.fromFilenames([schemaPath]),
				out,
				breakpoints: true,
				name: 'next',
				custom: false,
				bundle: false,
				explain: false,
				hints: new HintsHandler(),
			}, mysqlFormat)
		);
		expect(generated).toStrictEqual({ status: 'no_changes', dialect: 'mysql' });
	});
});
