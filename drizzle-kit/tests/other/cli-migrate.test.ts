import { test as brotest } from '@drizzle-team/brocli';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate as pgliteMigrate } from 'drizzle-orm/pglite/migrator';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/postgres/pro-migrations/migration-program';
import { migrate as proMigrate } from 'drizzle-orm/postgres/pro-migrations/pglite';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { stringWidth, stripAnsi } from 'hanji/utils';
import { tmpdir } from 'os';
import { join } from 'path';
import { BREAKPOINT } from 'src/utils';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { migrate } from '../../src/cli/schema';
import { wrapParam } from '../../src/cli/validations/common';
import { error } from '../../src/cli/views';
import { createConfig } from './utils';

const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
process.env.TEST_CONFIG_PATH_PREFIX = './tests/cli/';

const PATCHED_BREAKPOINT = BREAKPOINT.trimEnd();

afterEach(() => {
	if (originalPrefix === undefined) {
		process.env.TEST_CONFIG_PATH_PREFIX = './tests/cli/';
	} else {
		process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
	}
});

// good:
// #1 drizzle-kit generate
// #2 drizzle-kit generate --config=turso.config.ts
// #3 drizzle-kit generate --config=d1http.config.ts
// #4 drizzle-kit generate --config=postgres.config.ts ## spread connection params
// #5 drizzle-kit generate --config=drizzle2.config.ts ## custom schema and table for migrations journal

// errors:
// #1 drizzle-kit generate --config=expo.config.ts
// TODO: missing required params in config?

test('migrate #1', async (t) => {
	const res = await brotest(migrate, '');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'postgresql',
		out: 'drizzle',
		credentials: {
			url: 'postgresql://postgres:postgres@127.0.0.1:5432/db',
		},
		schema: 'drizzle', // drizzle migrations table schema
		table: '__drizzle_migrations', // drizzle migrations table name
	});
});

test('migrate #2', async (t) => {
	const res = await brotest(migrate, '--config=turso.config.ts');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'turso',
		out: 'drizzle',
		credentials: {
			authToken: 'token',
			url: 'turso.dev',
		},
		schema: 'drizzle', // drizzle migrations table schema
		table: '__drizzle_migrations', // drizzle migrations table name
	});
});

test('migrate #3', async (t) => {
	const res = await brotest(migrate, '--config=d1http.config.ts');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'sqlite',
		out: 'drizzle',
		credentials: {
			driver: 'd1-http',
			accountId: 'accid',
			databaseId: 'dbid',
			token: 'token',
		},
		schema: 'drizzle', // drizzle migrations table schema
		table: '__drizzle_migrations', // drizzle migrations table name
	});
});

test('migrate #4', async (t) => {
	const res = await brotest(migrate, '--config=postgres.config.ts');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'postgresql',
		out: 'drizzle',
		credentials: {
			database: 'db',
			host: '127.0.0.1',
			password: 'postgres',
			port: 5432,
			user: 'postgresql',
		},
		schema: 'drizzle', // drizzle migrations table schema
		table: '__drizzle_migrations', // drizzle migrations table name
	});
});

// catched a bug
test('migrate #5', async (t) => {
	const res = await brotest(migrate, '--config=postgres2.config.ts');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'postgresql',
		out: 'drizzle',
		credentials: {
			database: 'db',
			host: '127.0.0.1',
			password: 'postgres',
			port: 5432,
			user: 'postgresql',
		},
		schema: 'custom', // drizzle migrations table schema
		table: 'custom', // drizzle migrations table name
	});
});

test('migrate --status', async () => {
	const res = await brotest(migrate, '--status');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');
	expect(res.options).toStrictEqual({
		dialect: 'postgresql',
		out: 'drizzle',
		credentials: {
			url: 'postgresql://postgres:postgres@127.0.0.1:5432/db',
		},
		schema: 'drizzle',
		table: '__drizzle_migrations',
		status: true,
	});
});

// --- errors ---
test('err #1', async (t) => {
	const res = await brotest(migrate, '--config=expo.config.ts');
	assert.equal(res.type, 'error');
});

// should point to test/cli
const prefix = process.env.TEST_CONFIG_PATH_PREFIX || '';
test('validate config #1', async (t) => {
	const { path, name } = createConfig({
		dialect: 'postgresql',
		schema: 'schema.ts',
		dbCredentials: { url: 'test_url' },
		introspect: { casing: 'preserve' },
		// strict: true, // removed. strict by def for now
		schemaFilter: ['public'],
		breakpoints: false,
	}, prefix);

	const res = await brotest(migrate, `--config=${name}`);

	unlinkSync(path);
	assert.equal(res.type, 'handler');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');

	const expected = {
		dialect: 'postgresql',
		out: 'drizzle',
		credentials: {
			url: 'test_url',
		},
		schema: 'drizzle',
		table: '__drizzle_migrations',
	};
	expect(res.options).toStrictEqual(expected);
});

test('validate config #2', async (t) => {
	const { path, name } = createConfig({
		dialect: 'mssql',
		schema: 'schema.ts',
		dbCredentials: { url: 'test_url' },
		introspect: { casing: 'preserve' },
		// strict: true, // removed. strict by def for now
		schemaFilter: ['public'],
		breakpoints: false,
		entities: {
			roles: true,
		},
		extensionsFilters: ['postgis'],
		tablesFilter: 'test',
		migrations: {
			table: 'test_table',
		},
	}, prefix);

	const res = await brotest(migrate, `--config=${name}`);

	unlinkSync(path);
	assert.equal(res.type, 'handler');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');

	const expected = {
		dialect: 'mssql',
		out: 'drizzle',
		credentials: {
			url: 'test_url',
		},
		schema: 'drizzle',
		table: 'test_table',
	};
	expect(res.options).toStrictEqual(expected);
});

test('validate config #3', async (t) => {
	const { path, name } = createConfig({
		dialect: 'mysql',
		// schema: 'schema.ts',
		dbCredentials: { url: 'test_url' },
		introspect: { casing: 'preserve' },
		// strict: true, // removed. strict by def for now
		schemaFilter: ['public'],
		breakpoints: false,
		entities: {
			roles: true,
		},
		extensionsFilters: ['postgis'],
		tablesFilter: 'test',
		migrations: {
			table: 'test_table',
		},
	}, prefix);

	const res = await brotest(migrate, `--config=${name}`);

	unlinkSync(path);
	assert.equal(res.type, 'handler');
	if (res.type !== 'handler') assert.fail(res.type, 'handler');

	const expected = {
		dialect: 'mysql',
		out: 'drizzle',
		credentials: {
			url: 'test_url',
		},
		schema: 'drizzle',
		table: 'test_table',
	};
	expect(res.options).toStrictEqual(expected);
});

test('validate config #3', async (t) => {
	const { path, name } = createConfig(
		// @ts-expect-error
		{ driver: 'aws-data-api', out: 'test' },
		prefix,
	);

	const res = await brotest(migrate, `--config=${name}`);

	unlinkSync(path);

	expect(res.type).toBe('error');
	if (res.type !== 'error') return;
	expect((res.error as Error).message).toBe(
		[error('Please provide required params:'), wrapParam('dialect', undefined)].join('\n'),
	);
});

// --- running migrate and migrate --status on PGlite ---
// The command runs as the CLI runs it: its options parsed from a config and the flags, then its handler. The config
// is written as JSON, so it can't hold the test's PGlite instance: the parsed options get it as their credentials.
// brocli types a command's handler by flag values only, hence `as never`. In a describe of their own, so only these
// tests start a PGlite
describe('migrate on PGlite', () => {
	let client: PGlite;
	const folders: string[] = [];

	beforeEach(() => {
		client = new PGlite();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await client.close();
		for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
	});

	test('migrate --status: no migrations table yet', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		writeFileSync(
			join(migrationsFolder, '20260102000000_second', 'migration.sql'),
			'CREATE TABLE "posts" ("id" int);\n',
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first',
			'  Applied:                       0',
			'  Pending:                       2',
		]);
		// --status only reads: it doesn't create the table, as migrate does
		const table = await client.query(`select to_regclass('drizzle.__drizzle_migrations') as "table"`);
		expect(table.rows).toStrictEqual([{ table: null }]);
	});

	test('migrate --status: all applied, in a custom migrations table', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		writeFileSync(
			join(migrationsFolder, '20260102000000_second', 'migration.sql'),
			'CREATE TABLE "posts" ("id" int);\n',
		);
		await pgliteMigrate(drizzle({ client }), {
			migrationsFolder,
			migrationsTable: 'applied',
			migrationsSchema: 'custom',
		});

		const config = createConfig(
			{
				dialect: 'postgresql',
				driver: 'pglite',
				dbCredentials: { url: 'memory://' },
				out: migrationsFolder,
				migrations: { table: 'applied', schema: 'custom' },
			},
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: OK',
			'  Current fully applied version: 20260102000000_second',
			'  Next version to apply:         none',
			'  Applied:                       2',
			'  Pending:                       0',
		]);
	});

	test('migrate --status: a new folder after the applied ones', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		await pgliteMigrate(drizzle({ client }), { migrationsFolder });
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		writeFileSync(
			join(migrationsFolder, '20260102000000_second', 'migration.sql'),
			'CREATE TABLE "posts" ("id" int);\n',
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: 20260101000000_first',
			'  Next version to apply:         20260102000000_second',
			'  Applied:                       1',
			'  Pending:                       1',
		]);
	});

	test('migrate --status: a migrations table of an old format', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		// Version 0 of the table, without the names of the migrations
		await client.exec(`
		CREATE SCHEMA "drizzle";
		CREATE TABLE "drizzle"."__drizzle_migrations" (
			"id" serial PRIMARY KEY,
			"hash" text NOT NULL,
			"created_at" bigint
		);
	`);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual(['[i] The migrations table has an old format']);
	});

	test('migrate --pro --status: a failed migration without a transaction points to the line of the failed statement', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		// Statement 3 repeats statement 1, after a blank line: the line is the second copy's, not the first one's
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "users" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first (1 of 3 statements left)',
			'  Applied:                       0',
			'  Pending:                       1',
			'\nLast migration attempt had errors:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}:6`,
			'  -- ERROR: relation "users" already exists',
		]);
	});

	test('migrate --pro --status: a failed first statement is on the line after the no-transaction directive', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "missing"."users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first (2 of 2 statements left)',
			'  Applied:                       0',
			'  Pending:                       1',
			'\nLast migration attempt had errors:',
			'  -- SQL:   CREATE TABLE "missing"."users" ("id" int);',
			`  -- at:    ${path}:2`,
			'  -- ERROR: schema "missing" does not exist',
		]);
	});

	test('migrate --pro --status: a long failed statement is cut to the width of the output', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const statement = `SELECT '${'x'.repeat(500)}' FROM "missing";`;
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			[NO_TRANSACTION_DIRECTIVE, statement, ''].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		// Not a terminal (vitest's output): 200 characters, as in CI logs
		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		const sql = lines.find((line) => line.startsWith('  -- SQL:'))!;
		expect(sql.startsWith(`  -- SQL:   SELECT 'xxxxxxxxxx`)).toBe(true);
		expect(sql.endsWith(` … (${statement.length} chars)`)).toBe(true);
		expect(lines.map((line) => stringWidth(line)).filter((width) => width > 200)).toStrictEqual([]);
	});

	test('migrate --pro --status: a failed statement that changed in the file since', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "users" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();
		// The failed statement fixed, for the next migrate to retry
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				'',
			].join('\n'),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines.slice(lines.indexOf('\nLast migration attempt had errors:'))).toStrictEqual([
			'\nLast migration attempt had errors:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}:4`,
			'  -- ERROR: relation "users" already exists',
			'  -- note:  this statement was edited after it failed. The next migrate runs the edited version',
		]);
	});

	test('migrate --pro --status: a failed statement that was deleted from the file since', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "users" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();
		// Statement 3 taken out of the file, to skip it: the next migrate has nothing left to run
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				'',
			].join('\n'),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		// The table has the error until the next migrate. The statement has no place in the file any more
		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first (0 of 2 statements left)',
			'  Applied:                       0',
			'  Pending:                       1',
			'\nLast migration attempt had errors:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}`,
			'  -- ERROR: relation "users" already exists',
		]);
	});

	test('migrate --pro --status: a migration that stopped partway without an error', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "comments" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "likes" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();
		// As the table is after the process was killed between two statements (a deploy timeout, Ctrl+C): the applied
		// statements are recorded, and no statement got to fail
		await client.exec('UPDATE "drizzle"."__drizzle_migrations" SET "error" = NULL, "error_statement" = NULL;');

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first (3 of 5 statements left)',
			'  Applied:                       0',
			'  Pending:                       1',
		]);
	});

	test('migrate --status: a folder from a merged branch that sorts before an applied one', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		mkdirSync(join(migrationsFolder, '20260103000000_third'));
		writeFileSync(
			join(migrationsFolder, '20260103000000_third', 'migration.sql'),
			'CREATE TABLE "comments" ("id" int);\n',
		);
		await pgliteMigrate(drizzle({ client }), { migrationsFolder });
		// A teammate's migration, written before the third one and merged after it was applied
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		writeFileSync(
			join(migrationsFolder, '20260102000000_second', 'migration.sql'),
			'CREATE TABLE "posts" ("id" int);\n',
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		// The current version is the newest applied folder, not the one before the pending one
		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: 20260103000000_third',
			'  Next version to apply:         20260102000000_second',
			'  Applied:                       2',
			'  Pending:                       1',
		]);
	});

	test('migrate --pro --status: a multi-line statement and a multi-line error are each shown on one line', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'DO $$',
				'BEGIN',
				`\tRAISE EXCEPTION E'first\\nsecond';`,
				'END $$;',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines.slice(lines.indexOf('\nLast migration attempt had errors:'))).toStrictEqual([
			'\nLast migration attempt had errors:',
			`  -- SQL:   DO $$ BEGIN RAISE EXCEPTION E'first\\nsecond'; END $$;`,
			`  -- at:    ${path}:2`,
			'  -- ERROR: first second',
		]);
	});

	test('migrate --status: a failed migration in a transaction leaves nothing to show', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			['CREATE TABLE "users" ("id" int);', PATCHED_BREAKPOINT, 'CREATE TABLE "users" ("id" int);', ''].join(
				'\n',
			),
		);
		await expect(pgliteMigrate(drizzle({ client }), { migrationsFolder })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		// The transaction rolled back the migration's row too: only migrate shows this failure
		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first',
			'  Applied:                       0',
			'  Pending:                       1',
		]);
	});

	test('migrate --pro --status: a file with CRLF line breaks gives the same line', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				PATCHED_BREAKPOINT,
				'',
				'CREATE TABLE "users" ("id" int);',
				'',
			].join('\r\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --status`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const lines = log.mock.calls.map(([line]) => stripAnsi(line));
		expect(lines).toStrictEqual([
			'Migration status: PENDING',
			'  Current fully applied version: none',
			'  Next version to apply:         20260101000000_first (1 of 3 statements left)',
			'  Applied:                       0',
			'  Pending:                       1',
			'\nLast migration attempt had errors:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}:7`,
			'  -- ERROR: relation "users" already exists',
		]);
	});

	test('migrate --pro: applies the pending folders', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		writeFileSync(
			join(migrationsFolder, '20260102000000_second', 'migration.sql'),
			'CREATE TABLE "posts" ("id" int);\n',
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		// Without a terminal (vitest's output) the folders are logged as they run, and the result is written last
		const writes = write.mock.calls.map(([chunk]) => stripAnsi(String(chunk)));
		console.log(writes);
		expect(writes).toContain('\n--  20260101000000_first (1 of 2)\n');
		expect(writes).toContain('    -> CREATE TABLE "users" ("id" int);\n');
		expect(writes).toContainEqual(expect.stringMatching(/^ {2}-- ok \(.+\)\n$/));
		expect(writes).toContain('\n--  20260102000000_second (2 of 2)\n');
		expect(writes).toContain('    -> CREATE TABLE "posts" ("id" int);\n');
		expect(writes).toContainEqual(expect.stringMatching(/^ {2}-- ok \(.+\)\n$/));
		expect(writes.at(-1)).toBe('[✓] migrations applied successfully!\n');
		expect(exit).not.toHaveBeenCalled();
	});

	test('migrate --pro: nothing pending', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		await pgliteMigrate(drizzle({ client }), { migrationsFolder });

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const output = stripAnsi(String(write.mock.calls.at(-1)![0]));
		expect(output).toBe('[✓] No pending migrations\n');
		expect(exit).not.toHaveBeenCalled();
	});

	test('migrate --pro: a failed statement is shown as --status shows it, with the database error after it', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		writeFileSync(
			join(migrationsFolder, '20260101000000_first', 'migration.sql'),
			'CREATE TABLE "users" ("id" int);\n',
		);
		mkdirSync(join(migrationsFolder, '20260102000000_second'));
		const path = join(migrationsFolder, '20260102000000_second', 'migration.sql');
		// In a transaction: --status can't show this failure, as nothing of it stays in the database
		writeFileSync(
			path,
			['CREATE TABLE "posts" ("id" int);', PATCHED_BREAKPOINT, 'CREATE TABLE "users" ("id" int);', ''].join(
				'\n',
			),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const output = stripAnsi(String(write.mock.calls.at(-1)![0]));
		// The failure, then the database's error as a block of its own, after one blank line
		const [failure, cause] = output.split('\n\n');
		expect(failure!.split('\n')).toStrictEqual([
			'[✗] 20260102000000_second failed:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}:3`,
			'  -- ERROR: relation "users" already exists',
		]);
		expect(cause).toContain('relation "users" already exists');
		// Not the query error's own text, with the whole statement
		expect(output).not.toContain('Failed query');
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('migrate --pro: a failed statement without a transaction, whose text is in the migration twice, is on its own line', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		// As generate writes it: statements 1 and 3 are the same, the first applies and the second fails. The error has
		// only the text: the migrations table tells it's statement 3
		// 1 -- drizzle:no-transaction
		// 2 CREATE TABLE "users" ("id" int);--> statement-breakpoint
		// 3 CREATE TABLE "posts" ("id" int);--> statement-breakpoint
		// 4 CREATE TABLE "users" ("id" int);
		writeFileSync(
			path,
			`${NO_TRANSACTION_DIRECTIVE}\n`
				+ ['CREATE TABLE "users" ("id" int);', 'CREATE TABLE "posts" ("id" int);', 'CREATE TABLE "users" ("id" int);']
					.join(BREAKPOINT),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const output = stripAnsi(String(write.mock.calls.at(-1)![0]));
		const [failure] = output.split('\n\n');
		expect(failure!.split('\n')).toStrictEqual([
			'[✗] 20260101000000_first failed:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}:4`,
			'  -- ERROR: relation "users" already exists',
		]);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('migrate --pro: a failed statement in a transaction, whose text is in the migration twice, is shown without a line', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		// As generate writes it: statements 2 and 3 are the same, the first applies and the second fails. The transaction
		// leaves nothing in the migrations table, and the text doesn't tell which one failed
		writeFileSync(
			path,
			['CREATE TABLE "posts" ("id" int);', 'CREATE TABLE "users" ("id" int);', 'CREATE TABLE "users" ("id" int);']
				.join(BREAKPOINT),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const output = stripAnsi(String(write.mock.calls.at(-1)![0]));
		const [failure] = output.split('\n\n');
		expect(failure!.split('\n')).toStrictEqual([
			'[✗] 20260101000000_first failed:',
			'  -- SQL:   CREATE TABLE "users" ("id" int);',
			`  -- at:    ${path}`,
			'  -- ERROR: relation "users" already exists',
		]);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('migrate --pro: an error that is not a failed statement keeps its own text', async () => {
		const migrationsFolder = mkdtempSync(join(tmpdir(), 'dk-migrate-'));
		folders.push(migrationsFolder);
		mkdirSync(join(migrationsFolder, '20260101000000_first'));
		const path = join(migrationsFolder, '20260101000000_first', 'migration.sql');
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "users" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "users" ("id" int);',
				'',
			].join('\n'),
		);
		await expect(proMigrate(client, { migrationsFolder, logger: false })).rejects.toThrow();
		// The applied statement 1 edited: the migration can't continue after it
		writeFileSync(
			path,
			[
				NO_TRANSACTION_DIRECTIVE,
				'CREATE TABLE "accounts" ("id" int);',
				PATCHED_BREAKPOINT,
				'CREATE TABLE "posts" ("id" int);',
				'',
			].join('\n'),
		);

		const config = createConfig(
			{ dialect: 'postgresql', driver: 'pglite', dbCredentials: { url: 'memory://' }, out: migrationsFolder },
			prefix,
		);
		const res = await brotest(migrate, `--config=${config.name} --pro`);
		unlinkSync(config.path);
		if (res.type !== 'handler') assert.fail(res.type, 'handler');

		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit);
		await migrate.handler!({ ...res.options, credentials: { driver: 'pglite', client } } as never);

		const output = stripAnsi(String(write.mock.calls.at(-1)![0]));
		expect(output.split('\n')).toStrictEqual([
			'[✗] 20260101000000_first failed:',
			'Migration "20260101000000_first" is partially applied, and its statement 1 has changed since it was applied. '
			+ 'The first 1 statement(s) of the file must stay as they were, so the migration can continue after them',
			'',
		]);
		expect(exit).toHaveBeenCalledWith(1);
	});
});
