import { borrowPGlite, returnPGlite } from '@drizzle/test-utils/pglite';
import { sql } from 'drizzle-orm';
import { index, integer, pgSchema, pgTable, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/postgres/pro-migrations/migration-program';
import { stripAnsi } from 'hanji/utils';
import { postponed } from 'node_modules/@drizzle/test-utils/src';
import { BREAKPOINT } from 'src/utils';
import { afterAll, assert, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { handle as pushPostgres } from '../../src/cli/commands/push-postgres';
import { runWithCliContext } from '../../src/cli/context';
import { HintsHandler } from '../../src/cli/hints';
import { formatMissingHintsText } from '../../src/cli/missing-hints-report';
import { fromExports, SchemaSource } from '../../src/dialects/postgres/drizzle';
import { createMigrationFlow } from './migration-flow';
import { diff, prepareTestDatabase, push, type TestDatabase } from './mocks';

const v1 = { users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }) };
const v2 = {
	users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
		index('users_email_idx').on(t.email),
		index('users_name_idx').on(t.name),
	]),
};

test('without a terminal, generate does not stop with a concurrently missing hint for each new index and writes nothing without pro migrations', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);

	const result = await flow.tryGenerate('main', v2);

	expect(result.status).toStrictEqual('ok');
	expect(flow.folders('main')).toHaveLength(2);
});

test('without a terminal, generate stops with a concurrently missing hint for each new index and writes nothing', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);

	const result = await flow.tryGenerate('main', v2);

	expect(result).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});
	expect(flow.folders('main')).toHaveLength(1);
});

test('without pro: a true hint writes the statement without CONCURRENTLY, and the migration does not start with the no-transaction line', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(!sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	expect(sql).toStrictEqual(
		'CREATE INDEX "users_email_idx" ON "users" ("email");' + BREAKPOINT
			+ 'CREATE INDEX "users_name_idx" ON "users" ("name");',
	);
});

test('a true hint writes the statement with CONCURRENTLY, and the migration starts with the no-transaction line', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	const statements = sql.slice(NO_TRANSACTION_DIRECTIVE.length + 1).split(BREAKPOINT).sort();
	expect(statements).toStrictEqual([
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
	]);
});

test('only false hints write the migration without the no-transaction line', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: false },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(sql).not.toContain(NO_TRANSACTION_DIRECTIVE);
	expect(sql.split(BREAKPOINT).sort()).toStrictEqual([
		'CREATE INDEX "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
	]);
});

test('the indexes of a table created in the same migration take no hint, and the migration keeps its transaction', async () => {
	const flow = createMigrationFlow(true);

	const first = await flow.generate('main', v2);

	const sql = flow.sql('main', first.folder);
	expect(sql).not.toContain(NO_TRANSACTION_DIRECTIVE);
	const indexes = sql.split(BREAKPOINT).filter((it) => it.startsWith('CREATE INDEX')).sort();
	expect(indexes).toStrictEqual([
		'CREATE INDEX "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
	]);
});

test('a new table and a new index on an existing table: only the existing table index takes a hint', async () => {
	const flow = createMigrationFlow(true);
	const v1 = { users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }) };
	await flow.generate('main', v1);
	const v3 = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
		]),
		posts: pgTable('posts', { id: integer(), title: varchar() }, (t) => [index('posts_title_idx').on(t.title)]),
	};

	const missing = await flow.tryGenerate('main', v3);
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] }],
	});

	const second = await flow.generate('main', v3, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	const indexes = sql.split(BREAKPOINT).filter((it) => it.startsWith('CREATE INDEX')).sort();
	expect(indexes).toStrictEqual([
		'CREATE INDEX "posts_title_idx" ON "posts" ("title");',
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
	]);
});

test('a dropped index and a recreated index take one hint each, and a recreated index drops before it creates', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);
	await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: false },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});
	const v3 = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};

	const missing = await flow.tryGenerate('main', v3);
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});

	const third = await flow.generate('main', v3, {
		hints: [
			{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
		],
	});

	const sql = flow.sql('main', third.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	const statements = sql.slice(NO_TRANSACTION_DIRECTIVE.length + 1).split(BREAKPOINT);
	expect(statements).toHaveLength(3);
	expect(statements).toContain('DROP INDEX CONCURRENTLY "users_email_idx";');
	const dropName = statements.indexOf('DROP INDEX CONCURRENTLY "users_name_idx";');
	const createName = statements.indexOf('CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");');
	expect(dropName).toBeGreaterThan(-1);
	expect(createName).toBeGreaterThan(dropName);
});

test('after a migration with CONCURRENTLY, the next generate has no changes', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);
	await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: true },
		],
	});

	// The snapshot doesn't keep the decision, so nothing differs from the schema
	expect(await flow.tryGenerate('main', v2)).toMatchObject({ status: 'no_changes' });
});

test('generate --explain in json asks for the concurrently hints first, then shows the decision on each index statement', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v1);

	const missing = await flow.tryGenerate('main', v2, { explain: true });
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});

	const explained = await flow.tryGenerate('main', v2, {
		explain: true,
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});
	expect(explained).toMatchObject({ status: 'ok', dialect: 'postgresql' });
	const statements = (explained as { statements: { type: string; index: { name: string }; concurrently?: boolean }[] })
		.statements;
	expect(statements.map((it) => [it.type, it.index.name, it.concurrently ?? false])).toStrictEqual([
		['create_index', 'users_email_idx', true],
		['create_index', 'users_name_idx', false],
	]);
	// --explain writes no migration
	expect(flow.folders('main')).toHaveLength(1);
});

test('generate --explain in text shows a recreated index with CONCURRENTLY', async () => {
	const flow = createMigrationFlow(true);
	await flow.generate('main', v2, {});
	const unique = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});

	const result = await flow.tryGenerate('main', unique, {
		explain: true,
		output: 'text',
		hints: [
			{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
		],
	});

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const printed = stripAnsi(log.mock.calls.map(([line]) => String(line)).join('\n'));
	expect(printed).toContain('DROP INDEX CONCURRENTLY "users_name_idx";');
	expect(printed).toContain('CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");');
	log.mockRestore();
});

// TODO: decide whether an explicit hint for an index of a new table should be honored. Ignored for now
test('a concurrently hint for an index of a table created in the same migration is ignored', async () => {
	const flow = createMigrationFlow(true);

	const first = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
		],
	});

	const sql = flow.sql('main', first.folder);
	expect(sql).not.toContain(NO_TRANSACTION_DIRECTIVE);
	expect(sql).not.toContain('CONCURRENTLY');
});

test('generate: a new index on a renamed table in a renamed schema takes its hint by the new names, after the renames', async () => {
	const app = pgSchema('app');
	const app2 = pgSchema('app2');
	const from = { app, users: app.table('users', { id: integer(), email: varchar() }) };
	const to = {
		app2,
		members: app2.table('members', { id: integer(), email: varchar() }, (t) => [
			index('members_email_idx').on(t.email),
		]),
	};
	const flow = createMigrationFlow(true);
	await flow.generate('main', from);

	// Until the renames are decided the table counts as a new one, whose indexes take no hint
	const first = await flow.tryGenerate('main', to);
	expect(first).toStrictEqual({
		status: 'missing_hints',
		unresolved: [
			{ type: 'rename_or_create', kind: 'schema', entity: ['app2'] },
			{ type: 'rename_or_create', kind: 'table', entity: ['app2', 'members'] },
		],
	});

	const second = await flow.tryGenerate('main', to, {
		hints: [
			{ type: 'rename', kind: 'schema', from: ['app'], to: ['app2'] },
			{ type: 'rename', kind: 'table', from: ['app2', 'users'], to: ['app2', 'members'] },
		],
	});
	expect(second).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'create_index', entity: ['app2', 'members', 'members_email_idx'] }],
	});

	const third = await flow.generate('main', to, {
		hints: [
			{ type: 'rename', kind: 'schema', from: ['app'], to: ['app2'] },
			{ type: 'rename', kind: 'table', from: ['app2', 'users'], to: ['app2', 'members'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['app2', 'members', 'members_email_idx'], value: true },
		],
	});

	const sql = flow.sql('main', third.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	expect(sql.slice(NO_TRANSACTION_DIRECTIVE.length + 1).split(BREAKPOINT)).toStrictEqual([
		'ALTER SCHEMA "app" RENAME TO "app2";\n',
		'ALTER TABLE "app2"."users" RENAME TO "members";',
		'CREATE INDEX CONCURRENTLY "members_email_idx" ON "app2"."members" ("email");',
	]);
});

test('push: a new index on a renamed table in a renamed schema takes its hint by the new names, after the renames', async () => {
	const app2 = pgSchema('app2');
	const to = {
		app2,
		members: app2.table('members', { id: integer(), email: varchar() }, (t) => [
			index('members_email_idx').on(t.email),
		]),
	};
	const client = await borrowPGlite();
	await client.exec('CREATE SCHEMA "app"; CREATE TABLE "app"."users" ("id" integer, "email" varchar);');

	const first = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(first).toStrictEqual({
		status: 'missing_hints',
		unresolved: [
			{ type: 'rename_or_create', kind: 'schema', entity: ['app2'] },
			{ type: 'rename_or_create', kind: 'table', entity: ['app2', 'members'] },
		],
	});

	const second = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'rename', kind: 'schema', from: ['app'], to: ['app2'] },
				{ type: 'rename', kind: 'table', from: ['app2', 'users'], to: ['app2', 'members'] },
			]),
			true,
		));
	expect(second).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'create_index', entity: ['app2', 'members', 'members_email_idx'] }],
	});

	const query = vi.spyOn(client, 'query');
	const third = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'rename', kind: 'schema', from: ['app'], to: ['app2'] },
				{ type: 'rename', kind: 'table', from: ['app2', 'users'], to: ['app2', 'members'] },
				{ type: 'concurrently', kind: 'create_index', entity: ['app2', 'members', 'members_email_idx'], value: true },
			]),
			true,
		));

	expect(third).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) =>
		sql.startsWith('ALTER') || sql.startsWith('CREATE INDEX')
	);
	expect(statements).toStrictEqual([
		'ALTER SCHEMA "app" RENAME TO "app2";\n',
		'ALTER TABLE "app2"."users" RENAME TO "members";',
		'CREATE INDEX CONCURRENTLY "members_email_idx" ON "app2"."members" ("email");',
	]);

	query.mockRestore();
	await returnPGlite(client);
});

// Push runs each statement on its own, outside a transaction: it asks the same as generate, and runs a CONCURRENTLY
// statement as it is. These run the push command's handler on PGlite, without a terminal, as an agent or CI runs it

test('push without a terminal stops with a concurrently missing hint for each new index of an existing table, and applies nothing', async () => {
	const client = await borrowPGlite();
	await client.exec('CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);');

	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));

	expect(result).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});
	const indexes = await client.query(`select indexname from pg_indexes where tablename = 'users'`);
	expect(indexes.rows).toStrictEqual([]);

	await returnPGlite(client);
});

test('push without a terminal does not stop with a concurrently missing hint for each new index of a new table', async () => {
	const client = await borrowPGlite();

	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));

	const indexes = await client.query(`select indexname from pg_indexes where tablename = 'users'`);
	expect(indexes.rows).toStrictEqual([
		{
			indexname: 'users_email_idx',
		},
		{
			indexname: 'users_name_idx',
		},
	]);

	await returnPGlite(client);
});

test('push creates an index CONCURRENTLY for a true hint and as usual for a false one', async () => {
	const client = await borrowPGlite();
	await client.exec('CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);');
	const query = vi.spyOn(client, 'query');

	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith('CREATE INDEX'));
	expect(statements.sort()).toStrictEqual([
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
	]);
	const indexes = await client.query(
		`select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
		where c.relname in ('users_email_idx', 'users_name_idx') order by c.relname`,
	);
	expect(indexes.rows).toStrictEqual([
		{ name: 'users_email_idx', valid: true },
		{ name: 'users_name_idx', valid: true },
	]);

	query.mockRestore();
	await returnPGlite(client);
});

test('push creates the indexes of a table it creates without a hint', async () => {
	const client = await borrowPGlite();
	const query = vi.spyOn(client, 'query');

	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith('CREATE INDEX'));
	expect(statements.sort()).toStrictEqual([
		'CREATE INDEX "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
	]);

	query.mockRestore();
	await returnPGlite(client);
});

test('push takes a hint for a dropped index, and drops it CONCURRENTLY for a true one', async () => {
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
	`);

	const missing = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v1)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'] }],
	});

	const query = vi.spyOn(client, 'query');
	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v1)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith('DROP INDEX'));
	expect(statements).toStrictEqual(['DROP INDEX CONCURRENTLY "users_email_idx";']);
	const indexes = await client.query(`select indexname from pg_indexes where tablename = 'users'`);
	expect(indexes.rows).toStrictEqual([]);

	query.mockRestore();
	await returnPGlite(client);
});

test('push --explain in json asks for the concurrently hints first, then shows the decision and applies nothing', async () => {
	const client = await borrowPGlite();
	await client.exec('CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);');

	const missing = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			true,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});

	const explained = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			true,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
			]),
			true,
		));
	expect(explained).toMatchObject({ status: 'ok', dialect: 'postgresql' });
	const statements = (explained as { statements: { type: string; index: { name: string }; concurrently?: boolean }[] })
		.statements;
	expect(statements.map((it) => [it.type, it.index.name, it.concurrently ?? false])).toStrictEqual([
		['create_index', 'users_email_idx', true],
		['create_index', 'users_name_idx', false],
	]);
	const indexes = await client.query(`select indexname from pg_indexes where tablename = 'users'`);
	expect(indexes.rows).toStrictEqual([]);

	await returnPGlite(client);
});

// TODO: decide whether an explicit hint for an index of a new table should be honored. Ignored for now
test('push ignores a concurrently hint for an index of a table it creates', async () => {
	const client = await borrowPGlite();
	const query = vi.spyOn(client, 'query');

	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(v2)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith('CREATE INDEX'));
	expect(statements.sort()).toStrictEqual([
		'CREATE INDEX "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
	]);

	query.mockRestore();
	await returnPGlite(client);
});

test('push takes one hint for a recreated index, and drops and creates it CONCURRENTLY for a true one', async () => {
	const unique = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
		CREATE INDEX "users_name_idx" ON "users" ("name");
	`);

	const missing = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(unique)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'] }],
	});

	const query = vi.spyOn(client, 'query');
	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(unique)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.includes('INDEX'));
	expect(statements).toStrictEqual([
		'DROP INDEX CONCURRENTLY "users_name_idx";',
		'CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");',
	]);

	query.mockRestore();
	await returnPGlite(client);
});

test('push: a new table and a new index on an existing table: only the existing table index takes a hint', async () => {
	const to = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
		]),
		posts: pgTable('posts', { id: integer(), title: varchar() }, (t) => [index('posts_title_idx').on(t.title)]),
	};
	const client = await borrowPGlite();
	await client.exec('CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);');

	const missing = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] }],
	});

	const query = vi.spyOn(client, 'query');
	const result = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) =>
		sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX')
	).sort((a, b) => Number(b.startsWith('CREATE TABLE')) - Number(a.startsWith('CREATE TABLE')));
	expect(statements).toStrictEqual([
		`CREATE TABLE "posts" (
\t"id" integer,
\t"title" varchar
);\n`,
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "posts_title_idx" ON "posts" ("title");',
	]);

	query.mockRestore();
	await returnPGlite(client);
});

// Which hints generate and push ask for, where it differs from one hint for each index that changes

test('generate: the indexes of a dropped column and of a dropped table take no hint', async () => {
	const withEmail = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			index('users_email_name_idx').on(t.email, t.name),
		]),
	};
	const withoutEmail = { users: pgTable('users', { id: integer(), name: varchar() }) };
	const flow = createMigrationFlow(true);
	await flow.generate('main', withEmail);

	const second = await flow.generate('main', withoutEmail);
	const third = await flow.generate('main', {});

	expect(flow.sql('main', second.folder)).toBe('ALTER TABLE "users" DROP COLUMN "email";');
	expect(flow.sql('main', third.folder)).toBe('DROP TABLE "users";');
});

test('push: the indexes of a dropped column and of a dropped table take no hint', async () => {
	const withoutEmail = { users: pgTable('users', { id: integer(), name: varchar() }) };
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
		CREATE INDEX "users_email_name_idx" ON "users" ("email", "name");
	`);
	const query = vi.spyOn(client, 'query');

	const dropColumn = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(withoutEmail)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	const dropTable = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports({})),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));

	expect(dropColumn).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	expect(dropTable).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const statements = query.mock.calls.map(([sql]) => String(sql)).filter((sql) =>
		sql.startsWith('ALTER') || sql.startsWith('DROP')
	);
	expect(statements).toStrictEqual(['ALTER TABLE "users" DROP COLUMN "email";', 'DROP TABLE "users";']);

	query.mockRestore();
	await returnPGlite(client);
});

test('an index with a changed where: generate takes a recreate hint, while push keeps the index and takes none', async () => {
	const from = {
		users: pgTable('users', { id: integer(), email: varchar() }, (t) => [
			index('users_email_idx').on(t.email).where(sql`email is not null`),
		]),
	};
	const to = {
		users: pgTable('users', { id: integer(), email: varchar() }, (t) => [
			index('users_email_idx').on(t.email).where(sql`email <> ''`),
		]),
	};
	const flow = createMigrationFlow(true);
	await flow.generate('main', from);

	const generated = await flow.tryGenerate('main', to);
	expect(generated).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_email_idx'] }],
	});

	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email") WHERE email is not null;
	`);
	const pushed = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(pushed).toStrictEqual({ status: 'no_changes', dialect: 'postgresql' });

	await returnPGlite(client);
});

test('an index that moves to a table created with it takes one hint, for its drop from the old table', async () => {
	const from = {
		users: pgTable('users', { id: integer(), email: varchar() }, (t) => [index('email_idx').on(t.email)]),
	};
	const to = {
		users: pgTable('users', { id: integer(), email: varchar() }),
		accounts: pgTable('accounts', { id: integer(), email: varchar() }, (t) => [index('email_idx').on(t.email)]),
	};
	const flow = createMigrationFlow(true);
	await flow.generate('main', from);

	const generated = await flow.tryGenerate('main', to);
	expect(generated).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'email_idx'] }],
	});

	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar);
		CREATE INDEX "email_idx" ON "users" ("email");
	`);
	const pushed = await runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));
	expect(pushed).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'email_idx'] }],
	});

	await returnPGlite(client);
});

// TODO: the ALTER TABLE that recreates the column already locks the table. Asked as any other index for now
test('generate: the index of a recreated column takes a create hint', async () => {
	const from = {
		users: pgTable('users', { id: integer(), name: varchar(), upper: varchar() }, (t) => [
			index('users_upper_idx').on(t.upper),
		]),
	};
	const to = {
		users: pgTable('users', {
			id: integer(),
			name: varchar(),
			upper: varchar().generatedAlwaysAs(sql`upper(${from.users.name})`),
		}, (t) => [index('users_upper_idx').on(t.upper)]),
	};
	const flow = createMigrationFlow(true);
	await flow.generate('main', from);

	const generated = await flow.tryGenerate('main', to);

	expect(generated).toStrictEqual({
		status: 'missing_hints',
		unresolved: [{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_upper_idx'] }],
	});
});

// A recreated index in text output, without a terminal: the report that names the hint, the plan of --explain, and
// the statements a verbose push prints

test('generate and push in text report a recreated index as one decision, with both hints', async () => {
	const unique = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};
	const flow = createMigrationFlow(true);
	await flow.generate('main', v2);
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
		CREATE INDEX "users_name_idx" ON "users" ("name");
	`);

	const generated = await flow.tryGenerate('main', unique, { output: 'text' });
	const pushed = await runWithCliContext({ output: 'text', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(unique)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler(),
			true,
		));

	// The commands print this report of their result and exit with code 2
	for (const result of [generated, pushed]) {
		if (result.status !== 'missing_hints') assert.fail(result.status, 'missing_hints');
		const report = stripAnsi(formatMissingHintsText(result));
		expect(report).toContain('missing_hints: 1 unresolved decisions');
		expect(report).toMatch(/1\. Recreate index concurrently\?\s+—\s+public\.users\.users_name_idx/);
		expect(report).toContain(
			`{ "type": "concurrently", "kind": "recreate_index", "entity": ["public", "users", "users_name_idx"], "value": true }`,
		);
		expect(report).toContain(
			`{ "type": "concurrently", "kind": "recreate_index", "entity": ["public", "users", "users_name_idx"], "value": false }`,
		);
	}

	await returnPGlite(client);
});

test('push --explain in text shows a recreated index with CONCURRENTLY, and applies nothing', async () => {
	const unique = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
		CREATE INDEX "users_name_idx" ON "users" ("name");
	`);
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});

	const result = await runWithCliContext({ output: 'text', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(unique)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			true,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const printed = stripAnsi(log.mock.calls.map(([line]) => String(line)).join('\n'));
	expect(printed).toContain('DROP INDEX CONCURRENTLY "users_name_idx";');
	expect(printed).toContain('CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");');
	const indexes = await client.query(
		`select indexdef from pg_indexes where tablename = 'users' and indexname = 'users_name_idx'`,
	);
	expect(indexes.rows).toStrictEqual([{ indexdef: 'CREATE INDEX users_name_idx ON public.users USING btree (name)' }]);

	log.mockRestore();
	await returnPGlite(client);
});

test('push --verbose in text prints the statements of a recreated index with CONCURRENTLY, and runs them', async () => {
	const unique = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			index('users_email_idx').on(t.email),
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "email" varchar, "name" varchar);
		CREATE INDEX "users_email_idx" ON "users" ("email");
		CREATE INDEX "users_name_idx" ON "users" ("name");
	`);
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

	const result = await runWithCliContext({ output: 'text', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(unique)),
			true,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
			]),
			true,
		));

	expect(result).toStrictEqual({ status: 'ok', dialect: 'postgresql' });
	const printed = log.mock.calls.map(([line]) => stripAnsi(String(line)));
	expect(printed.filter((line) => line.includes('INDEX'))).toStrictEqual([
		'DROP INDEX CONCURRENTLY "users_name_idx";',
		'CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");',
	]);
	expect(stripAnsi(write.mock.calls.map(([chunk]) => String(chunk)).join(''))).toContain('[✓] Changes applied');
	const indexes = await client.query(
		`select indexdef from pg_indexes where tablename = 'users' and indexname = 'users_name_idx'`,
	);
	expect(indexes.rows).toStrictEqual([
		{ indexdef: 'CREATE UNIQUE INDEX users_name_idx ON public.users USING btree (name)' },
	]);

	log.mockRestore();
	write.mockRestore();
	await returnPGlite(client);
});

// A CONCURRENTLY build that fails leaves its index in the database, marked invalid: Postgres can't roll it back, as
// it isn't in a transaction. The index has to be dropped before it can be built again

test('push: a unique index that fails to build CONCURRENTLY stops the push and leaves an invalid index', async () => {
	const to = {
		users: pgTable('users', { id: integer(), name: varchar() }, (t) => [uniqueIndex('users_name_idx').on(t.name)]),
	};
	const client = await borrowPGlite();
	await client.exec(`
		CREATE TABLE "users" ("id" integer, "name" varchar);
		INSERT INTO "users" VALUES (1, 'drizzle'), (2, 'drizzle');
	`);

	const pushed = runWithCliContext({ output: 'json', interactive: false }, () =>
		pushPostgres(
			SchemaSource.fromSchema(fromExports(to)),
			false,
			{ driver: 'pglite', client } as never,
			[] as never,
			false,
			false,
			{ table: '__drizzle_migrations', schema: 'drizzle' },
			new HintsHandler([
				{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: true },
			]),
			true,
		));

	await expect(pushed).rejects.toThrow('could not create unique index "users_name_idx"');
	const indexes = await client.query(
		`select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
		where c.relname = 'users_name_idx'`,
	);
	expect(indexes.rows).toStrictEqual([{ name: 'users_name_idx', valid: false }]);

	await returnPGlite(client);
});

// TODO: push reads the invalid index as the index of the schema and answers no_changes from then on, with the data
// fixed too, so the index is never built. An invalid index should be dropped and created again
// skipIf(postponed) - just to make it searchable
test.skipIf(postponed)(
	'push: after the data is fixed, the next push builds the index that failed CONCURRENTLY',
	async () => {
		const to = {
			users: pgTable('users', { id: integer(), name: varchar() }, (t) => [uniqueIndex('users_name_idx').on(t.name)]),
		};
		const client = await borrowPGlite();
		await client.exec(`
			CREATE TABLE "users" ("id" integer, "name" varchar);
			INSERT INTO "users" VALUES (1, 'drizzle'), (2, 'drizzle');
		`);
		const pushed = runWithCliContext({ output: 'json', interactive: false }, () =>
			pushPostgres(
				SchemaSource.fromSchema(fromExports(to)),
				false,
				{ driver: 'pglite', client } as never,
				[] as never,
				false,
				false,
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				new HintsHandler([
					{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: true },
				]),
				true,
			));
		await expect(pushed).rejects.toThrow();
		await client.exec('DELETE FROM "users" WHERE "id" = 2;');

		await runWithCliContext({ output: 'json', interactive: false }, () =>
			pushPostgres(
				SchemaSource.fromSchema(fromExports(to)),
				false,
				{ driver: 'pglite', client } as never,
				[] as never,
				false,
				false,
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				new HintsHandler([
					{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: true },
					{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
				]),
				true,
			));

		const indexes = await client.query(
			`select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
			where c.relname = 'users_name_idx'`,
		);
		expect(indexes.rows).toStrictEqual([{ name: 'users_name_idx', valid: true }]);

		await returnPGlite(client);
	},
);

// ddlDiff as generate and push run it, with each index's CONCURRENTLY decision given by `schema.table.name`, as the
// hints give it. Push runs the statements, outside a transaction, and checks that a second push has nothing to do
describe('diff and push', () => {
	let _: TestDatabase;
	let db: TestDatabase['db'];

	beforeAll(async () => {
		_ = await prepareTestDatabase(false);
		db = _.db;
	});

	afterAll(async () => {
		await _.close();
	});

	beforeEach(async () => {
		await _.clear();
	});

	test('create index: CONCURRENTLY for a true decision, as usual for a false one', async () => {
		const concurrently = ['public.users.users_email_idx'];

		const { sqlStatements: st, noTransaction } = await diff(v1, v2, [], concurrently);

		await push({ db, to: v1 });
		const { sqlStatements: pst } = await push({ db, to: v2, concurrently });

		const st0 = [
			'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
			'CREATE INDEX "users_name_idx" ON "users" ("name");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('create index: without CONCURRENTLY the migration keeps its transaction', async () => {
		const { sqlStatements: st, noTransaction } = await diff(v1, v2, []);

		await push({ db, to: v1 });
		const { sqlStatements: pst } = await push({ db, to: v2 });

		const st0 = [
			'CREATE INDEX "users_email_idx" ON "users" ("email");',
			'CREATE INDEX "users_name_idx" ON "users" ("name");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(false);
	});

	test('create table: its indexes are never CONCURRENTLY, even when the decision is true', async () => {
		const concurrently = ['public.users.users_email_idx', 'public.users.users_name_idx'];

		const { sqlStatements: st, noTransaction } = await diff({}, v2, [], concurrently);

		const { sqlStatements: pst } = await push({ db, to: v2, concurrently });

		const st0 = [
			'CREATE TABLE "users" (\n\t"id" integer,\n\t"email" varchar,\n\t"name" varchar\n);\n',
			'CREATE INDEX "users_email_idx" ON "users" ("email");',
			'CREATE INDEX "users_name_idx" ON "users" ("name");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(false);
	});

	test('create table and an index on an existing table: only the existing table index is CONCURRENTLY', async () => {
		const v3 = {
			users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
				index('users_email_idx').on(t.email),
			]),
			posts: pgTable('posts', { id: integer(), title: varchar() }, (t) => [index('posts_title_idx').on(t.title)]),
		};
		const concurrently = ['public.users.users_email_idx', 'public.posts.posts_title_idx'];

		const { sqlStatements: st, noTransaction } = await diff(v1, v3, [], concurrently);

		await push({ db, to: v1 });
		const { sqlStatements: pst } = await push({ db, to: v3, concurrently });

		const st0 = [
			'CREATE TABLE "posts" (\n\t"id" integer,\n\t"title" varchar\n);\n',
			'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
			'CREATE INDEX "posts_title_idx" ON "posts" ("title");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('drop index: CONCURRENTLY for a true decision, as usual for a false one', async () => {
		const concurrently = ['public.users.users_email_idx'];

		const { sqlStatements: st, noTransaction } = await diff(v2, v1, [], concurrently);

		await push({ db, to: v2 });
		const { sqlStatements: pst } = await push({ db, to: v1, concurrently });

		const st0 = [
			'DROP INDEX CONCURRENTLY "users_email_idx";',
			'DROP INDEX "users_name_idx";',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('recreate index: drops and creates it CONCURRENTLY for a true decision', async () => {
		const unique = {
			users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
				index('users_email_idx').on(t.email),
				uniqueIndex('users_name_idx').on(t.name),
			]),
		};
		const concurrently = ['public.users.users_name_idx'];

		const { sqlStatements: st, noTransaction } = await diff(v2, unique, [], concurrently);

		await push({ db, to: v2 });
		const { sqlStatements: pst } = await push({ db, to: unique, concurrently });

		const st0 = [
			'DROP INDEX CONCURRENTLY "users_name_idx";',
			'CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('drop table: its indexes go with it, without an index statement', async () => {
		const concurrently = ['public.users.users_email_idx', 'public.users.users_name_idx'];

		const { sqlStatements: st, noTransaction } = await diff(v2, {}, [], concurrently);

		await push({ db, to: v2 });
		const { sqlStatements: pst } = await push({ db, to: {}, concurrently });

		const st0 = ['DROP TABLE "users";'];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(false);
	});

	test('drop column: the indexes that use it go with it, without an index statement', async () => {
		const before = {
			users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
				index('users_email_idx').on(t.email),
				index('users_email_name_idx').on(t.email, t.name),
				index('users_name_idx').on(t.name),
			]),
		};
		const after = {
			users: pgTable('users', { id: integer(), name: varchar() }, (t) => [index('users_name_idx').on(t.name)]),
		};
		const concurrently = [
			'public.users.users_email_idx',
			'public.users.users_email_name_idx',
			'public.users.users_name_idx',
		];

		const { sqlStatements: st, noTransaction } = await diff(before, after, [], concurrently);

		await push({ db, to: before });
		const { sqlStatements: pst } = await push({ db, to: after, concurrently });

		const st0 = ['ALTER TABLE "users" DROP COLUMN "email";'];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(false);
	});

	// TODO: the ALTER TABLE that recreates the column already locks the table, and a true decision takes the
	// transaction away from a drop and an add of the column. Asked as any other index for now
	test('recreate column: its index is created again after it, and is asked about as any other', async () => {
		const from = {
			users: pgTable('users', { id: integer(), name: varchar(), upper: varchar() }, (t) => [
				index('users_upper_idx').on(t.upper),
			]),
		};
		const to = {
			users: pgTable('users', {
				id: integer(),
				name: varchar(),
				upper: varchar().generatedAlwaysAs(sql`upper(${from.users.name})`),
			}, (t) => [index('users_upper_idx').on(t.upper)]),
		};
		const concurrently = ['public.users.users_upper_idx'];

		const { sqlStatements: st, noTransaction } = await diff(from, to, [], concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, concurrently });

		const st0 = [
			'ALTER TABLE "users" DROP COLUMN "upper";',
			'ALTER TABLE "users" ADD COLUMN "upper" varchar GENERATED ALWAYS AS (upper("users"."name")) STORED;',
			'CREATE INDEX CONCURRENTLY "users_upper_idx" ON "users" ("upper");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('an index that moves to a table created in the same migration: only its drop is asked about', async () => {
		const from = {
			users: pgTable('users', { id: integer(), email: varchar() }, (t) => [index('email_idx').on(t.email)]),
		};
		const to = {
			users: pgTable('users', { id: integer(), email: varchar() }),
			accounts: pgTable('accounts', { id: integer(), email: varchar() }, (t) => [index('email_idx').on(t.email)]),
		};
		const concurrently = ['public.users.email_idx', 'public.accounts.email_idx'];

		const { sqlStatements: st, noTransaction } = await diff(from, to, [], concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, concurrently });

		const st0 = [
			'CREATE TABLE "accounts" (\n\t"id" integer,\n\t"email" varchar\n);\n',
			'DROP INDEX CONCURRENTLY "email_idx";',
			'CREATE INDEX "email_idx" ON "accounts" ("email");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('a new index on a renamed table in a renamed schema: the decision and the statement use the new names', async () => {
		const app = pgSchema('app');
		const app2 = pgSchema('app2');
		const from = { app, users: app.table('users', { id: integer(), email: varchar() }) };
		const to = {
			app2,
			members: app2.table('members', { id: integer(), email: varchar() }, (t) => [
				index().on(t.email),
			]),
		};
		const renames = ['app->app2', 'app2.users->app2.members'];
		const concurrently = ['app2.members.members_email_index'];

		const { sqlStatements: st, noTransaction } = await diff(from, to, renames, concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, renames, concurrently });

		const st0 = [
			'ALTER SCHEMA "app" RENAME TO "app2";\n',
			'ALTER TABLE "app2"."users" RENAME TO "members";',
			'CREATE INDEX CONCURRENTLY "members_email_index" ON "app2"."members" ("email");',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('recreate index for a changed where: CONCURRENTLY in generate, while push keeps the index', async () => {
		const from = {
			users: pgTable('users', { id: integer(), email: varchar() }, (t) => [
				index().on(t.email).where(sql`email is not null`),
			]),
		};
		const to = {
			users: pgTable('users', { id: integer(), email: varchar() }, (t) => [
				index().on(t.email).where(sql`email <> ''`),
			]),
		};
		const concurrently = ['public.users.users_email_index'];

		const { sqlStatements: st, noTransaction } = await diff(from, to, [], concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, concurrently });

		expect(st).toStrictEqual([
			'DROP INDEX CONCURRENTLY "users_email_index";',
			`CREATE INDEX CONCURRENTLY "users_email_index" ON "users" ("email") WHERE email <> '';`,
		]);
		expect(pst).toStrictEqual([]);
		expect(noTransaction).toBe(true);
	});

	test('recreate index for changed columns: CONCURRENTLY in generate, while push keeps the index', async () => {
		const from = {
			users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
				index('users_name_index').on(t.email),
			]),
		};
		const to = {
			users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
				index('users_name_index').on(t.name),
			]),
		};
		const concurrently = ['public.users.users_name_index'];

		const { sqlStatements: st, noTransaction } = await diff(from, to, [], concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, concurrently });

		expect(st).toStrictEqual([
			'DROP INDEX CONCURRENTLY "users_name_index";',
			'CREATE INDEX CONCURRENTLY "users_name_index" ON "users" ("name");',
		]);
		expect(pst).toStrictEqual([]);
		expect(noTransaction).toBe(true);
	});

	test('create index with options: CONCURRENTLY comes right after INDEX', async () => {
		const from = { users: pgTable('users', { id: integer(), name: varchar() }) };
		const to = {
			users: pgTable('users', { id: integer(), name: varchar() }, (t) => [
				index()
					.on(t.name.desc(), t.id.asc().nullsLast())
					.with({ fillfactor: 70 })
					.where(sql`name != 'alef'`),
				index('users_name_hash_index').using('hash', t.name).with({ fillfactor: 70 }),
				index('users_lower_name_index').on(sql`lower(${t.name})`),
				uniqueIndex('users_name_unique_index').on(t.name).where(sql`name is not null`),
			]),
		};
		const concurrently = [
			'public.users.users_name_id_index',
			'public.users.users_name_hash_index',
			'public.users.users_lower_name_index',
			'public.users.users_name_unique_index',
		];

		const { sqlStatements: st, noTransaction } = await diff(from, to, [], concurrently);

		await push({ db, to: from });
		const { sqlStatements: pst } = await push({ db, to, concurrently });

		const st0 = [
			`CREATE INDEX CONCURRENTLY "users_name_id_index" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70) WHERE name != 'alef';`,
			'CREATE INDEX CONCURRENTLY "users_name_hash_index" ON "users" USING hash ("name") WITH (fillfactor=70);',
			'CREATE INDEX CONCURRENTLY "users_lower_name_index" ON "users" (lower("name"));',
			'CREATE UNIQUE INDEX CONCURRENTLY "users_name_unique_index" ON "users" ("name") WHERE name is not null;',
		];
		expect(st).toStrictEqual(st0);
		expect(pst).toStrictEqual(st0);
		expect(noTransaction).toBe(true);
	});

	test('an index in another schema is created and dropped CONCURRENTLY with its schema', async () => {
		const schema = pgSchema('app');
		const base = { schema, users: schema.table('users', { id: integer(), email: varchar() }) };
		const indexed = {
			schema,
			users: schema.table('users', { id: integer(), email: varchar() }, (t) => [index('users_email_idx').on(t.email)]),
		};
		const concurrently = ['app.users.users_email_idx'];

		const { sqlStatements: create } = await diff(base, indexed, [], concurrently);
		const { sqlStatements: drop } = await diff(indexed, base, [], concurrently);

		await push({ db, to: base });
		const { sqlStatements: pushCreate } = await push({ db, to: indexed, concurrently });
		const { sqlStatements: pushDrop } = await push({ db, to: base, concurrently });

		const create0 = ['CREATE INDEX CONCURRENTLY "users_email_idx" ON "app"."users" ("email");'];
		const drop0 = ['DROP INDEX CONCURRENTLY "app"."users_email_idx";'];
		expect(create).toStrictEqual(create0);
		expect(pushCreate).toStrictEqual(create0);
		expect(drop).toStrictEqual(drop0);
		expect(pushDrop).toStrictEqual(drop0);
	});
});
