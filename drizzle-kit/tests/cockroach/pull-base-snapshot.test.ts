import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pull } from 'src/cli/commands/pull-cockroach';
import { HintsHandler } from 'src/cli/hints';
import { cockroachFormat } from 'src/dialects/cockroach/format';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import { describe, expect, onTestFinished } from 'vitest';
import { quietly } from '../other/migration-flow';
import { cockroachUrl, test } from './mocks';

describe.skipIf(!process.env.COCKROACH_CONNECTION_STRING)('pull', () => {
	test('pull into an empty folder writes a base snapshot that check accepts and generate continues', async ({ db }) => {
		await db.batch([
			`CREATE TABLE "users" ("id" int4 PRIMARY KEY, "name" string NOT NULL, CONSTRAINT "name_ck" CHECK ("name" <> ''));`,
			`CREATE INDEX "users_name_idx" ON "users" ("name");`,
			`CREATE TABLE "posts" ("id" int4 PRIMARY KEY, "author_id" int4 REFERENCES "users" ("id"));`,
			`CREATE VIEW "user_names" AS SELECT "id", "name" FROM "users";`,
		]);
		// The folder is inside the package, because generate imports the schema.ts that pull writes, and it imports
		// drizzle-orm.
		mkdirSync('tests/cockroach/tmp', { recursive: true });
		const out = mkdtempSync(join('tests/cockroach/tmp', 'pull-'));
		onTestFinished(() => rmSync(out, { recursive: true, force: true }));

		const { schemaPath } = await quietly(() =>
			pull(
				'camel',
				out,
				true,
				{ url: cockroachUrl() },
				{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				false,
				// The database of this test, because the url names the default database.
				db as never,
			)
		);

		expect(readFileSync(schemaPath, 'utf8')).toContain(
			'\tname: string(),\n}).as(sql`SELECT id, name FROM public.users`);',
		);

		const folders = readdirSync(out, { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name);
		expect(folders).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(out, folders[0], 'snapshot.json'), 'utf8'))).toMatchObject({ type: 'base' });
		await quietly(async () => checkDeltaMigrations(out, cockroachFormat));
		const generated = await quietly(() =>
			generateMigration({
				dialect: 'cockroach',
				filenames: [schemaPath],
				schemaSource: SchemaSource.fromFilenames([schemaPath]),
				out,
				breakpoints: true,
				name: 'next',
				custom: false,
				bundle: false,
				explain: false,
				hints: new HintsHandler(),
			}, cockroachFormat)
		);
		expect(generated).toStrictEqual({ status: 'no_changes', dialect: 'cockroach' });
	});
});
