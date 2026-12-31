import { sql } from 'drizzle-orm';
import { getTableConfig, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import type { PgRemoteDatabase } from 'drizzle-orm/pg-proxy';
import { migrate } from 'drizzle-orm/pg-proxy/migrator';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { drizzle as drizzleOrm045 } from 'orm045/pg-proxy';
import { migrate as migrateOrm045 } from 'orm045/pg-proxy/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/pg-proxy';
import { migrate as migrateOrmRc6 } from 'ormRc6/pg-proxy/migrator';
import { expect, expectTypeOf } from 'vitest';
import { tests } from './common';
import { proxyTest as test } from './instrumentation';
import { tests as migratorTests } from './migrator';
import { usersMigratorTable, usersTable } from './schema';

const skips = [
	'Query error params - transaction',
	'RQB v2 transaction find first - no rows',
	'RQB v2 transaction find first - multiple rows',
	'RQB v2 transaction find first - with relation',
	'RQB v2 transaction find first - placeholders',
	'RQB v2 transaction find many - no rows',
	'RQB v2 transaction find many - multiple rows',
	'RQB v2 transaction find many - with relation',
	'RQB v2 transaction find many - placeholders',
	'transaction with options (set isolationLevel)',
	'time zones are preserved - non-UTC session',
	'all types ~codecs~ - non-UTC session',
	'transaction with options (accessMode read only)',
	'transaction with options (deferrable)',
	'transaction with an empty options object',
	'transaction',
	'transaction rollback',
	'nested transaction',
	'nested transaction rollback',
];
tests(test, skips);

/** The old versions' proxy and migrations callback, on the server's connection: the fixture's `client` */
const oldProxy = (client: any) => ({
	query: async (sql: string, params: any[], method: 'all' | 'execute') => {
		const result = await client.query({ text: sql, values: params, rowMode: method === 'all' ? 'array' : undefined });
		return { rows: result.rows };
	},
	migrations: async (queries: string[]) => {
		await client.query('begin');
		try {
			for (const query of queries) await client.query(query);
			await client.query('commit');
		} catch (error) {
			await client.query('rollback');
			throw error;
		}
	},
});

migratorTests(test, {
	// The callback is the server. The proxy's server is one connection, so the statements run there through `db`: in a
	// transaction when the migrator asks for one, as they are otherwise
	migrate: (db: PgRemoteDatabase, config) =>
		migrate(db, async (queries, transaction) => {
			if (transaction) await db.execute(sql`begin`);
			try {
				for (const query of queries) await db.execute(sql.raw(query));
				if (transaction) await db.execute(sql`commit`);
			} catch (error) {
				if (transaction) await db.execute(sql`rollback`);
				throw error;
			}
		}, config),
	migrateV0: async (client, config) => {
		const proxy = oldProxy(client);
		await migrateOrm045(drizzleOrm045(proxy.query), proxy.migrations, config);
		// 0.45's pg-proxy migrator always uses `drizzle.__drizzle_migrations`, whatever the config. Its users' table is
		// there, where the current migrator finds it with the default config: it moves to where the tests look for it
		await client.query(`create schema if not exists "${config.migrationsSchema}"`);
		await client.query(`alter table drizzle.__drizzle_migrations set schema "${config.migrationsSchema}"`);
	},
	migrateV1: (client, config) => {
		const proxy = oldProxy(client);
		return migrateOrmRc6(drizzleOrmRc6(proxy.query), proxy.migrations, config);
	},
});

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
	const db = fixtureDb as unknown as PgRemoteDatabase;
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(sql`create table ${table} ("id" integer primary key, "name" text not null)`);
	expectTypeOf(created).toEqualTypeOf<[]>();
	expect(created).toEqual([]);

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<[]>();
	expect(inserted).toEqual([]);

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(selected).toEqualTypeOf<{ id: number; name: string }[]>();
	expect(selected).toEqual([{ id: 1, name: 'John' }]);

	// Any response
	const any = await db.execute(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(any).toEqualTypeOf<Record<string, unknown>[]>();
	expect(any).toEqual([{ id: 1, name: 'John' }]);

	await db.execute<never>(sql`drop table ${table}`);
});

test.beforeEach(async ({ db }) => {
	await db.execute(sql`drop schema if exists public cascade`);
	await db.execute(sql`create schema public`);
	await db.execute(
		sql`
			create table users (
				id serial primary key,
				name text not null,
				verified boolean not null default false, 
				jsonb jsonb,
				created_at timestamptz not null default now()
			)
		`,
	);
});

test('migrator : default migration strategy', async ({ db, simulator }) => {
	await db.execute(sql`drop table if exists all_columns`);
	await db.execute(sql`drop table if exists users12`);
	await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

	// './drizzle2/pg-proxy/first' ??
	await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, { migrationsFolder: './drizzle2/pg' });

	await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

	const result = await db.select().from(usersMigratorTable);

	expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

	await db.execute(sql`drop table all_columns`);
	await db.execute(sql`drop table users12`);
	await db.execute(sql`drop table "drizzle"."__drizzle_migrations"`);
});

test('all date and time columns without timezone first case mode string', async ({ db }) => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(6) not null
			)
	`);

	// 1. Insert date in string format without timezone in it
	await db.insert(table).values([
		{ timestamp: '2022-01-01 02:00:00.123456' },
	]);

	// 2, Select in string format and check that values are the same
	const result = await db.select().from(table);

	expect(result).toEqual([{ id: 1, timestamp: '2022-01-01 02:00:00.123456' }]);

	// 3. Select as raw query and check that values are the same
	const result2 = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	expect(result2).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

	await db.execute(sql`drop table if exists ${table}`);
});

test('all date and time columns without timezone second case mode string', async ({ db }) => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(6) not null
			)
	`);

	// 1. Insert date in string format with timezone in it
	await db.insert(table).values([
		{ timestamp: '2022-01-01T02:00:00.123456-02' },
	]);

	// 2, Select as raw query and check that values are the same
	const result = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	expect(result).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

	await db.execute(sql`drop table if exists ${table}`);
});

test('all date and time columns without timezone third case mode date', async ({ db }) => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'date', precision: 3 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(3) not null
			)
	`);

	const insertedDate = new Date('2022-01-01 20:00:00.123+04');

	// 1. Insert date as new date
	await db.insert(table).values([
		{ timestamp: insertedDate },
	]);

	// 2, Select as raw query as string
	const result = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	// 3. Compare both dates using orm mapping - Need to add 'Z' to tell JS that it is UTC
	expect(new Date(result[0]!.timestamp_string + 'Z').getTime()).toBe(insertedDate.getTime());

	await db.execute(sql`drop table if exists ${table}`);
});

test('test mode string for timestamp with timezone', async ({ db }) => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(6) with time zone not null
			)
	`);

	const timestampString = '2022-01-01 00:00:00.123456-0200';

	// 1. Insert date in string format with timezone in it
	await db.insert(table).values([
		{ timestamp: timestampString },
	]);

	// 2. Select date in string format and check that the values are the same
	const result = await db.select().from(table);

	// 2.1 Notice that postgres will return the date in UTC, but it is exactly the same
	expect(result).toEqual([{ id: 1, timestamp: '2022-01-01 02:00:00.123456+00' }]);

	// 3. Select as raw query and checke that values are the same
	const result2 = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	// 3.1 Notice that postgres will return the date in UTC, but it is exactlt the same
	expect(result2).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

	await db.execute(sql`drop table if exists ${table}`);
});

test('test mode date for timestamp with timezone', async ({ db }) => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'date', withTimezone: true, precision: 3 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(3) with time zone not null
			)
	`);

	const timestampString = new Date('2022-01-01 00:00:00.456-0200');

	// 1. Insert date in string format with timezone in it
	await db.insert(table).values([
		{ timestamp: timestampString },
	]);

	// 2. Select date in string format and check that the values are the same
	const result = await db.select().from(table);

	// 2.1 Notice that postgres will return the date in UTC, but it is exactly the same
	expect(result).toEqual([{ id: 1, timestamp: timestampString }]);

	// 3. Select as raw query and checke that values are the same
	const result2 = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	// 3.1 Notice that postgres will return the date in UTC, but it is exactlt the same
	expect(result2).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.456+00' }]);

	await db.execute(sql`drop table if exists ${table}`);
});

test('test mode string for timestamp with timezone in UTC timezone', async ({ db }) => {
	// get current timezone from db
	const timezone = await db.execute<{ TimeZone: string }>(sql`show timezone`);

	// set timezone to UTC
	await db.execute(sql`set time zone 'UTC'`);

	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(6) with time zone not null
			)
	`);

	const timestampString = '2022-01-01 00:00:00.123456-0200';

	// 1. Insert date in string format with timezone in it
	await db.insert(table).values([
		{ timestamp: timestampString },
	]);

	// 2. Select date in string format and check that the values are the same
	const result = await db.select().from(table);

	// 2.1 Notice that postgres will return the date in UTC, but it is exactly the same
	expect(result).toEqual([{ id: 1, timestamp: '2022-01-01 02:00:00.123456+00' }]);

	// 3. Select as raw query and checke that values are the same
	const result2 = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	// 3.1 Notice that postgres will return the date in UTC, but it is exactlt the same
	expect(result2).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

	await db.execute(sql`set time zone '${sql.raw(timezone[0]!.TimeZone)}'`);

	await db.execute(sql`drop table if exists ${table}`);
});

test('test mode string for timestamp with timezone in different timezone', async ({ db }) => {
	// get current timezone from db
	const timezone = await db.execute<{ TimeZone: string }>(sql`show timezone`);

	// set timezone to HST (UTC - 10)
	await db.execute(sql`set time zone '-10'`);

	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					timestamp_string timestamp(6) with time zone not null
			)
	`);

	const timestampString = '2022-01-01 00:00:00.123456-1000';

	// 1. Insert date in string format with timezone in it
	await db.insert(table).values([
		{ timestamp: timestampString },
	]);

	// 2. Select date in string format and check that the values are the same
	const result = await db.select().from(table);

	expect(result).toEqual([{ id: 1, timestamp: '2022-01-01 00:00:00.123456-10' }]);

	// 3. Select as raw query and checke that values are the same
	const result2 = await db.execute<{
		id: number;
		timestamp_string: string;
	}>(sql`select "id", "timestamp_string"::text from ${table}`);

	expect(result2).toEqual([{ id: 1, timestamp_string: '2022-01-01 00:00:00.123456-10' }]);

	await db.execute(sql`set time zone '${sql.raw(timezone[0]!.TimeZone)}'`);

	await db.execute(sql`drop table if exists ${table}`);
});

test('insert via db.execute + select via db.execute', async ({ db }) => {
	await db.execute(
		sql`insert into ${usersTable} (${sql.identifier(usersTable.name.name)}) values (${'John'})`,
	);

	const result = await db.execute<{ id: number; name: string }>(
		sql`select id, name from "users"`,
	);
	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('insert via db.execute + returning', async ({ db }) => {
	const inserted = await db.execute<{ id: number; name: string }>(
		sql`insert into ${usersTable} (${
			sql.identifier(
				usersTable.name.name,
			)
		}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
	);
	expect(inserted).toEqual([{ id: 1, name: 'John' }]);
});

test('insert via db.execute w/ query builder', async ({ db }) => {
	const inserted = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
		db
			.insert(usersTable)
			.values({ name: 'John' })
			.returning({ id: usersTable.id, name: usersTable.name }),
	);
	expect(inserted).toEqual([{ id: 1, name: 'John' }]);
});

test('migrator : --init', async ({ db, simulator }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
	await db.execute(sql`drop schema if exists public cascade`);
	await db.execute(sql`create schema public`);

	const migratorRes = await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, {
		migrationsFolder: './drizzle2/pg-init',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db.select({
		hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
		createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
	}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1
				FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
		getTableConfig(usersMigratorTable).name
	}
			) as ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual(undefined);
	expect(meta.length).toStrictEqual(1);
	expect(res[0]?.tableExists).toStrictEqual(false);
});

test('migrator : --init - local migrations error', async ({ db, simulator }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
	await db.execute(sql`drop schema if exists public cascade`);
	await db.execute(sql`create schema public`);

	const migratorRes = await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, {
		migrationsFolder: './drizzle2/pg',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db.select({
		hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
		createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
	}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1
				FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
		getTableConfig(usersMigratorTable).name
	}
			) as ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual({ exitCode: 'localMigrations' });
	expect(meta.length).toStrictEqual(0);
	expect(res[0]?.tableExists).toStrictEqual(false);
});

test('migrator : --init - db migrations error', async ({ db, simulator }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
	await db.execute(sql`drop schema if exists public cascade`);
	await db.execute(sql`create schema public`);

	await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, {
		migrationsFolder: './drizzle2/pg-init',
		migrationsSchema,
		migrationsTable,
	});

	const migratorRes = await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, {
		migrationsFolder: './drizzle2/pg',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db.select({
		hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
		createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
	}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1
				FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
		getTableConfig(usersMigratorTable).name
	}
			) as ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual({ exitCode: 'databaseMigrations' });
	expect(meta.length).toStrictEqual(1);
	expect(res[0]?.tableExists).toStrictEqual(true);
});

test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db, simulator }) => {
	const users = pgTable('migration_users', {
		id: serial('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: integer(),
	});

	const users2 = pgTable('migration_users2', {
		id: serial('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: integer(),
	});

	await db.execute(sql`drop schema if exists "drizzle" cascade;`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop table if exists ${users2}`);

	// create migration directory
	const migrationDir = './migrations/pg-proxy';
	if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
	mkdirSync(migrationDir, { recursive: true });

	// first branch
	mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240101010101_initial/migration.sql`,
		`CREATE TABLE "migration_users" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n);`,
	);
	mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240303030303_third/migration.sql`,
		`ALTER TABLE "migration_users" ADD COLUMN "age" integer;`,
	);

	await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, { migrationsFolder: migrationDir });
	const res1 = await db.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

	// second migration was not applied yet
	await expect(db.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrowError();

	// insert migration with earlier timestamp
	mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240202020202_second/migration.sql`,
		`CREATE TABLE "migration_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
	);
	await migrate(db, async (queries) => {
		try {
			await simulator.migrations(queries);
		} catch (e) {
			console.error(e);
			throw new Error('Proxy server cannot run migrations');
		}
	}, { migrationsFolder: migrationDir });

	const res2 = await db.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

	const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
	expect(res1).toStrictEqual(expected);
	expect(res2).toStrictEqual(expected);

	rmSync(migrationDir, { recursive: true });
});
