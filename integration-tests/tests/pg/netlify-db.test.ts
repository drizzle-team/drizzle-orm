import { neon, Pool as NeonPool } from '@neondatabase/serverless';
import { eq, sql } from 'drizzle-orm';
import type { NeonHttpQueryResult } from 'drizzle-orm/neon-http';
import { drizzle } from 'drizzle-orm/netlify-db';
import type { NetlifyDbDatabase } from 'drizzle-orm/netlify-db';
import { migrate } from 'drizzle-orm/netlify-db/migrator';
import {
	bigint,
	bigserial,
	boolean,
	bytea,
	char,
	cidr,
	date,
	doublePrecision,
	getTableConfig,
	inet,
	integer,
	interval,
	json,
	jsonb,
	line,
	macaddr,
	macaddr8,
	numeric,
	pgEnum,
	pgMaterializedView,
	pgTable,
	point,
	real,
	serial,
	smallint,
	smallserial,
	text,
	time,
	timestamp,
	uuid,
	varchar,
} from 'drizzle-orm/pg-core';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { drizzle as drizzleOrm045 } from 'orm045/netlify-db';
import { migrate as migrateOrm045 } from 'orm045/netlify-db/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/netlify-db';
import { migrate as migrateOrmRc6 } from 'ormRc6/netlify-db/migrator';
import pg from 'pg';
import { describe, expect, expectTypeOf } from 'vitest';
import { randomString } from '~/utils';
import { tests } from './common';
import { preparedNameTests } from './common-prepared-names';
import { assertDroppedConnectionRejectsTransaction } from './connection-drop';
import { netlifyDbTest as test } from './instrumentation';
import { tests as migratorTests } from './migrator';
import { usersMigratorTable, usersTable } from './schema';
import {
	assertMalformedSnapshotRejected,
	assertSnapshotIdNotInjectable,
	assertSnapshotIsolatesTransaction,
} from './snapshot';

const skips = [] as string[];

const connectionString = process.env['NETLIFY_DB_URL']!;

// drizzle-orm rc.6 calls the Neon HTTP client with a string. A 1.x client accepts a string only through `query`.
function withStringCallableHttpClient<TClient>(client: TClient): TClient {
	const { driver, httpClient } = client as { driver?: string; httpClient?: any };
	if (driver !== 'serverless') return client;
	return {
		...client,
		httpClient: Object.assign((...args: unknown[]) => httpClient.query(...args), httpClient),
	};
}

// COMMON
tests(test, skips);
migratorTests(test, {
	migrate,
	migrateV0: (client, config) => migrateOrm045(drizzleOrm045({ client }), config),
	migrateV1: (client, config) => migrateOrmRc6(drizzleOrmRc6({ client: withStringCallableHttpClient(client) }), config),
});
// queries outside a transaction go over HTTP, which keeps no statements; a transaction runs on a WebSocket session
preparedNameTests(test);

const testItems = pgTable('netlify_db_test_items', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	value: integer('value').default(0),
});

async function setupTestTable(database: { execute: (query: any) => Promise<any> }) {
	await database.execute(sql`drop table if exists netlify_db_test_items`);
	await database.execute(sql`
		create table netlify_db_test_items (
			id serial primary key,
			name text not null,
			value integer default 0
		)
	`);
}

async function teardownTestTable(database: { execute: (query: any) => Promise<any> }) {
	await database.execute(sql`drop table if exists netlify_db_test_items`);
}

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
	const db = fixtureDb as unknown as NetlifyDbDatabase;
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(sql`create table ${table} ("id" integer primary key, "name" text not null)`);
	expectTypeOf(created).toEqualTypeOf<NeonHttpQueryResult<never>>();
	expect(created).toEqual(expect.objectContaining({ rows: [], command: expect.any(String) }));

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<NeonHttpQueryResult<never>>();
	expect(inserted).toEqual(expect.objectContaining({ rows: [], rowCount: 1 }));

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(selected).toEqualTypeOf<NeonHttpQueryResult<{ id: number; name: string }>>();
	expect(selected).toEqual(expect.objectContaining({ rows: [{ id: 1, name: 'John' }], rowCount: 1 }));

	// Any response
	const any = await db.execute(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(any).toEqualTypeOf<NeonHttpQueryResult<Record<string, unknown>>>();
	expect(any).toEqual(expect.objectContaining({ rows: [{ id: 1, name: 'John' }], rowCount: 1 }));

	await db.execute<never>(sql`drop table ${table}`);
});

describe('migrator', () => {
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

	test('migrator : default migration strategy', async ({ db }) => {
		await db.execute(sql`drop table if exists all_columns, users12, "drizzle"."__drizzle_migrations"`);
		await migrate(db, { migrationsFolder: './drizzle2/pg' });

		try {
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

			const result = await db.select().from(usersMigratorTable);

			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns, users12, "drizzle"."__drizzle_migrations"`);
		}
	});

	test('migrator : migrate with custom schema', async ({ db }) => {
		// a leftover migrations table would make migrate() a no-op and users12 would never be created
		await db.execute(sql`drop schema if exists custom_migrations cascade`);
		await db.execute(sql`drop table if exists all_columns, users12, "drizzle"."__drizzle_migrations"`);
		await migrate(db, { migrationsFolder: './drizzle2/pg', migrationsSchema: 'custom_migrations' });

		try {
			// test if the custom migrations table was created
			const { rowCount } = await db.execute(sql`select * from custom_migrations."__drizzle_migrations";`);
			expect(rowCount && rowCount > 0).toBeTruthy();
			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns, users12`);
			await db.execute(sql`drop schema if exists custom_migrations cascade`);
		}
	});

	test('migrator : migrate with custom table', async ({ db }) => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns, users12, "drizzle"."__drizzle_migrations"`);
		await migrate(db, { migrationsFolder: './drizzle2/pg', migrationsTable: customTable });

		try {
			// test if the custom migrations table was created
			const { rowCount } = await db.execute(sql`select * from "drizzle".${sql.identifier(customTable)};`);
			expect(rowCount && rowCount > 0).toBeTruthy();
			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns, users12, "drizzle".${sql.identifier(customTable)}`);
		}
	});

	test('migrator : migrate with custom table and custom schema', async ({ db }) => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns, users12, "drizzle"."__drizzle_migrations"`);
		await migrate(db, {
			migrationsFolder: './drizzle2/pg',
			migrationsTable: customTable,
			migrationsSchema: 'custom_migrations',
		});

		try {
			// test if the custom migrations table was created
			const { rowCount } = await db.execute(
				sql`select * from custom_migrations.${sql.identifier(customTable)};`,
			);
			expect(rowCount && rowCount > 0).toBeTruthy();
			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns, users12`);
			await db.execute(sql`drop schema if exists custom_migrations cascade`);
		}
	});

	test('migrator : --init', async ({ db }) => {
		const migrationsSchema = 'drzl_migrations_init';
		const migrationsTable = 'drzl_init';

		await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
		await db.execute(sql`drop schema if exists public cascade`);
		await db.execute(sql`create schema public`);

		const migratorRes = await migrate(db, {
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
		expect(res.rows[0]?.tableExists).toStrictEqual(false);
	});

	test('migrator : --init - local migrations error', async ({ db }) => {
		const migrationsSchema = 'drzl_migrations_init';
		const migrationsTable = 'drzl_init';

		await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
		await db.execute(sql`drop schema if exists public cascade`);
		await db.execute(sql`create schema public`);

		const migratorRes = await migrate(db, {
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
		expect(res.rows[0]?.tableExists).toStrictEqual(false);
	});

	test('migrator : --init - db migrations error', async ({ db }) => {
		const migrationsSchema = 'drzl_migrations_init';
		const migrationsTable = 'drzl_init';

		await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
		await db.execute(sql`drop schema if exists public cascade`);
		await db.execute(sql`create schema public`);

		await migrate(db, {
			migrationsFolder: './drizzle2/pg-init',
			migrationsSchema,
			migrationsTable,
		});

		const migratorRes = await migrate(db, {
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
		expect(res.rows[0]?.tableExists).toStrictEqual(true);
	});

	test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db }) => {
		const users = pgTable('migrations_users', {
			id: serial('id').primaryKey(),
			name: text().notNull(),
			email: text().notNull(),
			age: integer(),
		});

		const users2 = pgTable('migrations_users2', {
			id: serial('id').primaryKey(),
			name: text().notNull(),
			email: text().notNull(),
			age: integer(),
		});

		await db.execute(sql`drop schema if exists "drizzle" cascade;`);
		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`drop table if exists ${users2}`);

		// create migration directory
		const migrationDir = './migrations/postgres-neon-http';
		if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
		mkdirSync(migrationDir, { recursive: true });

		// first branch
		mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240101010101_initial/migration.sql`,
			`CREATE TABLE "migrations_users" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n);`,
		);
		mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240303030303_third/migration.sql`,
			`ALTER TABLE "migrations_users" ADD COLUMN "age" integer;`,
		);

		await migrate(db, { migrationsFolder: migrationDir });
		const res1 = await db.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

		// second migration was not applied yet
		await expect(db.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrowError();

		// insert migration with earlier timestamp
		mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_second/migration.sql`,
			`CREATE TABLE "migrations_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
		);
		await migrate(db, { migrationsFolder: migrationDir });

		const res2 = await db.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

		const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
		expect(res1).toStrictEqual(expected);
		expect(res2).toStrictEqual(expected);

		rmSync(migrationDir, { recursive: true });
	});

	test('all date and time columns without timezone first case mode string', async ({ db, push }) => {
		const table = pgTable('all_columns', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
		});

		await push({ table });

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

		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);
	});

	test('all date and time columns without timezone second case mode string', async ({ db, push }) => {
		const table = pgTable('all_columns', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
		});

		await push({ table });

		// 1. Insert date in string format with timezone in it
		await db.insert(table).values([
			{ timestamp: '2022-01-01T02:00:00.123456-02' },
		]);

		// 2, Select as raw query and check that values are the same
		const result = await db.execute<{
			id: number;
			timestamp_string: string;
		}>(sql`select "id", "timestamp_string"::text from ${table}`);

		expect(result.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);
	});

	test('all date and time columns without timezone third case mode date', async ({ db, push }) => {
		const table = pgTable('all_columns', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'date', precision: 3 }).notNull(),
		});

		await push({ table });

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
		expect(new Date(result.rows[0]!.timestamp_string + 'Z').getTime()).toBe(insertedDate.getTime());
	});

	test('test mode string for timestamp with timezone', async ({ db, push }) => {
		const table = pgTable('all_columns', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
		});

		await push({ table });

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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);
	});

	test('test mode date for timestamp with timezone', async ({ db, push }) => {
		const table = pgTable('all_columns', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'date', withTimezone: true, precision: 3 }).notNull(),
		});

		await push({ table });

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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.456+00' }]);
	});

	test('test mode string for timestamp with timezone in UTC timezone', async ({ db, push }) => {
		// get current timezone from db
		const timezone = await db.execute<{ TimeZone: string }>(sql`show timezone`);

		// set timezone to UTC
		await db.execute(sql`set time zone 'UTC'`);

		const table = pgTable('all_columns_6', {
			id: serial('id').primaryKey(),
			timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
		});

		await push({ table });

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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

		await db.execute(sql`set time zone '${sql.raw(timezone.rows[0]!.TimeZone)}'`);
	});

	test.skip('test mode string for timestamp with timezone in different timezone', async ({ db }) => {
		// get current timezone from db
		const timezone = await db.execute<{ TimeZone: string }>(sql`show timezone`);

		// set timezone to HST (UTC - 10)
		await db.execute(sql`set time zone 'HST'`);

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

		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 00:00:00.123456+00' }]);

		await db.execute(sql`set time zone '${sql.raw(timezone.rows[0]!.TimeZone)}'`);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('insert via db.execute + select via db.execute', async ({ db, push }) => {
		const usersTable = pgTable('users_execute_raw_netlify_db_1', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${usersTable}`);
		await push({ usersTable });

		await db.execute(
			sql`insert into ${usersTable} (${sql.identifier(usersTable.name.name)}) values (${'John'})`,
		);

		const result = await db.execute<{ id: number; name: string }>(
			sql`select id, name from ${usersTable}`,
		);
		expect(result.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	test('insert via db.execute + returning', async ({ db, push }) => {
		const usersTable = pgTable('users_execute_raw_netlify_db_2', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${usersTable}`);
		await push({ usersTable });

		const inserted = await db.execute<{ id: number; name: string }>(
			sql`insert into ${usersTable} (${
				sql.identifier(
					usersTable.name.name,
				)
			}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
		);
		expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	test('insert via db.execute w/ query builder', async ({ db, push }) => {
		const usersTable = pgTable('users_execute_raw_netlify_db_3', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${usersTable}`);
		await push({ usersTable });

		const inserted = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
			db
				.insert(usersTable)
				.values({ name: 'John' })
				.returning({ id: usersTable.id, name: usersTable.name }),
		);
		expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
	});
});

describe('instantiation paths', () => {
	test('connection string', async () => {
		const testDb = drizzle(connectionString);
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Alice' });
		const rows = await testDb.select().from(testItems);
		expect(rows).toEqual([{ id: 1, name: 'Alice', value: 0 }]);

		await teardownTestTable(testDb);
	});

	test('config with connection string', async () => {
		const testDb = drizzle({ connection: connectionString });
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Bob' });
		const rows = await testDb.select().from(testItems);
		expect(rows).toEqual([{ id: 1, name: 'Bob', value: 0 }]);

		await teardownTestTable(testDb);
	});

	test('config with connection object', async () => {
		const testDb = drizzle({ connection: { connectionString } });
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Charlie' });
		const rows = await testDb.select().from(testItems);
		expect(rows).toEqual([{ id: 1, name: 'Charlie', value: 0 }]);

		await teardownTestTable(testDb);
	});

	test('zero-config via NETLIFY_DB_URL env var', async () => {
		const savedUrl = process.env['NETLIFY_DB_URL'];
		const savedDriver = process.env['NETLIFY_DB_DRIVER'];

		try {
			process.env['NETLIFY_DB_URL'] = connectionString;
			delete process.env['NETLIFY_DB_DRIVER'];

			const testDb = drizzle();
			await setupTestTable(testDb);

			await testDb.insert(testItems).values({ name: 'ZeroConfig' });
			const rows = await testDb.select().from(testItems);
			expect(rows).toEqual([{ id: 1, name: 'ZeroConfig', value: 0 }]);

			await teardownTestTable(testDb);
		} finally {
			process.env['NETLIFY_DB_URL'] = savedUrl;
			process.env['NETLIFY_DB_DRIVER'] = savedDriver;
		}
	});

	test('zero-config with NETLIFY_DB_DRIVER=server uses node-postgres', async () => {
		const savedUrl = process.env['NETLIFY_DB_URL'];
		const savedDriver = process.env['NETLIFY_DB_DRIVER'];

		try {
			process.env['NETLIFY_DB_URL'] = connectionString;
			process.env['NETLIFY_DB_DRIVER'] = 'server';

			const testDb = drizzle();
			await setupTestTable(testDb);

			await testDb.insert(testItems).values({ name: 'ServerMode' });
			const rows = await testDb.select().from(testItems);
			expect(rows).toEqual([{ id: 1, name: 'ServerMode', value: 0 }]);

			await teardownTestTable(testDb);
		} finally {
			process.env['NETLIFY_DB_URL'] = savedUrl;
			process.env['NETLIFY_DB_DRIVER'] = savedDriver;
		}
	});

	test('explicit serverless client', async () => {
		const httpClient = neon(connectionString);
		const pool = new NeonPool({ connectionString });

		const testDb = drizzle({
			client: {
				driver: 'serverless' as const,
				httpClient,
				pool,
				connectionString,
			},
		});
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Serverless' });
		const rows = await testDb.select().from(testItems);
		expect(rows).toEqual([{ id: 1, name: 'Serverless', value: 0 }]);

		await teardownTestTable(testDb);
		await pool.end();
	});

	test('explicit server client', async () => {
		const pool = new pg.Pool({ connectionString });

		const testDb = drizzle({
			client: {
				driver: 'server' as const,
				pool,
				connectionString,
			},
		});
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Server' });
		const rows = await testDb.select().from(testItems);
		expect(rows).toEqual([{ id: 1, name: 'Server', value: 0 }]);

		await teardownTestTable(testDb);
		await pool.end();
	});
});

describe('serverless transport selection', () => {
	test('regular queries and transactions both work in the same session', async () => {
		const testDb = drizzle(connectionString);
		await setupTestTable(testDb);

		// Regular query — goes over HTTP
		await testDb.insert(testItems).values([
			{ name: 'Alice', value: 10 },
			{ name: 'Bob', value: 20 },
		]);

		const beforeTx = await testDb.select().from(testItems).orderBy(testItems.id);
		expect(beforeTx).toHaveLength(2);

		// Transaction — switches to WebSocket
		await testDb.transaction(async (tx) => {
			await tx.update(testItems).set({ value: 100 }).where(eq(testItems.name, 'Alice'));
			await tx.insert(testItems).values({ name: 'Charlie', value: 30 });
		});

		const afterTx = await testDb.select().from(testItems).orderBy(testItems.id);
		expect(afterTx).toHaveLength(3);
		expect(afterTx[0]).toEqual({ id: 1, name: 'Alice', value: 100 });
		expect(afterTx[2]).toEqual({ id: 3, name: 'Charlie', value: 30 });

		await teardownTestTable(testDb);
	});

	test('transaction rollback works', async () => {
		const testDb = drizzle(connectionString);
		await setupTestTable(testDb);

		await testDb.insert(testItems).values({ name: 'Alice', value: 10 });

		try {
			await testDb.transaction(async (tx) => {
				await tx.insert(testItems).values({ name: 'Ghost' });
				throw new Error('intentional rollback');
			});
		} catch (e: any) {
			expect(e.message).toBe('intentional rollback');
		}

		// The rolled-back row should not exist
		const rows = await testDb.select().from(testItems);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.name).toBe('Alice');

		await teardownTestTable(testDb);
	});

	test('nested transactions use savepoints', async () => {
		const testDb = drizzle(connectionString);
		await setupTestTable(testDb);

		await testDb.transaction(async (tx) => {
			await tx.insert(testItems).values({ name: 'Outer' });

			try {
				await tx.transaction(async (tx2) => {
					await tx2.insert(testItems).values({ name: 'Inner - rolled back' });
					throw new Error('inner rollback');
				});
			} catch {
				// inner savepoint rolled back
			}

			await tx.insert(testItems).values({ name: 'After inner rollback' });
		});

		const rows = await testDb.select().from(testItems).orderBy(testItems.id);
		const names = rows.map((r) => r.name);
		expect(names).toContain('Outer');
		expect(names).toContain('After inner rollback');
		expect(names).not.toContain('Inner - rolled back');

		await teardownTestTable(testDb);
	});
});

describe('transaction snapshot', () => {
	test('isolates the transaction', async ({ db, peer }) => {
		await assertSnapshotIsolatesTransaction(db, peer!, expect, 'netlify');
	});

	test('rejects a malformed id', async ({ db }) => {
		await assertMalformedSnapshotRejected(db, expect);
	});

	test('does not let the id inject SQL', async ({ db }) => {
		await assertSnapshotIdNotInjectable(db, expect, 'netlify');
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/6437
test('transaction rejects when pooled connection is dropped', async ({ db, peer }) => {
	await assertDroppedConnectionRejectsTransaction(db, peer!, expect);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6023
// https://github.com/drizzle-team/drizzle-orm/issues/6114
// https://github.com/drizzle-team/drizzle-orm/issues/6241
// https://github.com/drizzle-team/drizzle-orm/issues/6341
// https://github.com/drizzle-team/drizzle-orm/issues/6622
test('failed begin on transaction does not return client to the pool', async ({ kit, peer }) => {
	const url = new URL(process.env['NETLIFY_DB_URL']!);
	url.pathname = `/${kit.database}`;
	const connectionString = url.toString();
	const pool = new NeonPool({ connectionString, max: 1, query_timeout: 1000 });
	const db = drizzle({
		client: { driver: 'serverless' as const, httpClient: neon(connectionString), pool, connectionString },
	});

	try {
		await peer!.query('drop table if exists begin_timeout_probe');
		await peer!.query('create table begin_timeout_probe (id text primary key)');

		// `begin` response arrives past its own `query_timeout`, but within the next query's
		const client = await pool.connect();
		client.release();
		const stream = (client as any).connection.stream;
		const { emit } = stream;
		const held: any[][] = [];
		stream.emit = (event: string, ...args: any[]) => {
			if (event !== 'data') return emit.call(stream, event, ...args);
			held.push(args);
			return true;
		};
		setTimeout(() => {
			stream.emit = emit;
			// discarded client has no query to receive the response, replaying it would throw
			if ((client as any)._ending) return;
			for (const args of held) stream.emit('data', ...args);
		}, 1500);

		await expect(db.transaction(async () => {})).rejects.toThrow('Failed query: begin');

		await pool.query(`insert into begin_timeout_probe (id) values ('1')`);
		expect(await peer!.query('select id from begin_timeout_probe')).toEqual([{ id: '1' }]);
	} finally {
		await pool.end();
		await peer!.query('drop table if exists begin_timeout_probe');
	}
});
