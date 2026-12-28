import { freshPGlite } from '@drizzle/test-utils/pglite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pull } from 'src/cli/commands/pull-postgres';
import { HintsHandler } from 'src/cli/hints';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import { postgresFormat } from 'src/dialects/postgres/format';
import { expect, onTestFinished, test } from 'vitest';
import { quietly } from '../other/migration-flow';

test('pull into an empty folder writes a base snapshot that check accepts and generate continues', async () => {
	const client = await freshPGlite();
	onTestFinished(() => client.close());
	await client.exec(`
		CREATE TABLE "users" ("id" integer PRIMARY KEY, "name" text NOT NULL, CONSTRAINT "name_ck" CHECK ("name" <> ''));
		CREATE INDEX "users_name_idx" ON "users" ("name");
		CREATE TABLE "posts" ("id" integer PRIMARY KEY, "author_id" integer REFERENCES "users" ("id"));
		CREATE VIEW "user_names" AS SELECT "id", "name" FROM "users";
	`);
	// The folder is inside the package, because generate imports the schema.ts that pull writes, and it imports
	// drizzle-orm.
	mkdirSync('tests/postgres/tmp', { recursive: true });
	const out = mkdtempSync(join('tests/postgres/tmp', 'pull-'));
	onTestFinished(() => rmSync(out, { recursive: true, force: true }));

	const { schemaPath } = await quietly(() =>
		pull(
			'camel',
			out,
			true,
			{ driver: 'pglite', client } as never,
			{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			false,
		)
	);

	const folders = readdirSync(out, { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name);
	expect(folders).toHaveLength(1);
	expect(JSON.parse(readFileSync(join(out, folders[0], 'snapshot.json'), 'utf8'))).toMatchObject({ type: 'base' });
	await quietly(async () => checkDeltaMigrations(out, postgresFormat));
	const generated = await quietly(() =>
		generateMigration({
			dialect: 'postgresql',
			filenames: [schemaPath],
			schemaSource: SchemaSource.fromFilenames([schemaPath]),
			out,
			breakpoints: true,
			name: 'next',
			custom: false,
			bundle: false,
			explain: false,
			hints: new HintsHandler(),
		}, postgresFormat)
	);
	expect(generated).toStrictEqual({ status: 'no_changes', dialect: 'postgresql' });
});
