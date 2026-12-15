import { Pool, type QueryResult } from '@neondatabase/serverless';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/neon-serverless';
import type { NeonDatabase, NeonRawExecuteResult } from 'drizzle-orm/neon-serverless';
import { migrate } from 'drizzle-orm/neon-serverless/migrator';
import { getTableConfig, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { PgAsyncDatabase } from 'drizzle-orm/pg-core/async/db';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { drizzle as drizzleOrm045 } from 'orm045/neon-serverless';
import { migrate as migrateOrm045 } from 'orm045/neon-serverless/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/neon-serverless';
import { migrate as migrateOrmRc6 } from 'ormRc6/neon-serverless/migrator';
import { describe, expect, expectTypeOf } from 'vitest';
import { randomString } from '~/utils';
import { tests } from './common';
import { preparedNameTests } from './common-prepared-names';
import { assertDroppedConnectionRejectsTransaction } from './connection-drop';
import { neonWsTest as test } from './instrumentation';
import { tests as migratorTests } from './migrator';
import { usersMigratorTable, usersMySchemaTable, usersTable } from './schema';
import {
	assertMalformedSnapshotRejected,
	assertSnapshotIdNotInjectable,
	assertSnapshotIsolatesTransaction,
} from './snapshot';

/*
	it doesn't work as expected, scope: "file" treats all these tests as 1 file
	thus extra execute statements below
 */
tests(test, []);
preparedNameTests(test);
migratorTests(test, {
	migrate,
	migrateV0: (client, config) => migrateOrm045(drizzleOrm045({ client }), config),
	migrateV1: (client, config) => migrateOrmRc6(drizzleOrmRc6({ client }), config),
});

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
	const db = fixtureDb as unknown as NeonDatabase;
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(sql`create table ${table} ("id" integer primary key, "name" text not null)`);
	expectTypeOf(created).toEqualTypeOf<QueryResult<never>>();
	expect(created).toEqual(expect.objectContaining({ command: expect.any(String), rows: [] }));

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<QueryResult<never>>();
	expect(inserted).toEqual(expect.objectContaining({ command: expect.any(String), rowCount: 1, rows: [] }));

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(selected).toEqualTypeOf<QueryResult<{ id: number; name: string }>>();
	expect(selected).toEqual(expect.objectContaining({ rowCount: 1, rows: [{ id: 1, name: 'John' }] }));

	// Multi-statement
	const multi = await db.execute(
		sql`insert into ${table} values (2, 'Jane'); select "id", "name" from ${table} order by "id"`,
	);
	expectTypeOf(multi).toEqualTypeOf<NeonRawExecuteResult>();
	expect(multi).toEqual([
		expect.objectContaining({ rowCount: 1, rows: [] }),
		expect.objectContaining({ rows: [{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }] }),
	]);

	await db.execute<never>(sql`drop table ${table}`);
});

describe('neon-serverless', () => {
	let db: PgAsyncDatabase<any, any>;
	test('_', { concurrent: false }, async ({ db: _db, push }) => {
		db = _db;

		await db.execute('drop schema if exists public, "mySchema" cascade;');
		await db.execute('create schema public');
		await db.execute('create schema "mySchema";');

		await push({ usersTable, usersMySchemaTable });
	});

	test('migrator : default migration strategy', async () => {
		await db.execute(sql`drop table if exists all_columns,users12,"drizzle"."__drizzle_migrations"`);

		await migrate(db, { migrationsFolder: './drizzle2/pg' });

		try {
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

			const result = await db.select().from(usersMigratorTable);

			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns,users12,"drizzle"."__drizzle_migrations"`);
		}
	});

	test('migrator : migrate with custom schema', async () => {
		// a leftover migrations table would make migrate() a no-op and users12 would never be created
		await db.execute(sql`drop schema if exists custom_migrations cascade`);
		await db.execute(sql`drop table if exists all_columns,users12,"drizzle"."__drizzle_migrations"`);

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
			await db.execute(sql`drop table if exists all_columns,users12`);
			await db.execute(sql`drop schema if exists custom_migrations cascade`);
		}
	});

	test('migrator : migrate with custom table', async () => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns,users12,"drizzle"."__drizzle_migrations"`);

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
			await db.execute(sql`drop table if exists all_columns,users12,"drizzle".${sql.identifier(customTable)}`);
		}
	});

	test('migrator : migrate with custom table and custom schema', async () => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns,users12,"drizzle"."__drizzle_migrations"`);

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
			await db.execute(sql`drop table if exists all_columns,users12`);
			await db.execute(sql`drop schema if exists custom_migrations cascade`);
		}
	});

	test('all date and time columns without timezone first case mode string', async () => {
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

		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('all date and time columns without timezone second case mode string', async () => {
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

		expect(result.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('all date and time columns without timezone third case mode date', async () => {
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
		expect(new Date(result.rows[0]!.timestamp_string + 'Z').getTime()).toBe(insertedDate.getTime());

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('test mode string for timestamp with timezone', async () => {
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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('test mode date for timestamp with timezone', async () => {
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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.456+00' }]);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('test mode string for timestamp with timezone in UTC timezone', async () => {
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
		expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

		await db.execute(sql`set time zone '${sql.raw(timezone.rows[0]!.TimeZone)}'`);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test.skip('test mode string for timestamp with timezone in different timezone', async () => {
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

	test('select all fields', async () => {
		await db.execute(`truncate table users restart identity;`);
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' });
		const result = await db.select().from(usersTable);

		expect(result[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
		expect(result).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt }]);
	});

	test('update with returning all fields', async () => {
		await db.execute(`truncate table users restart identity;`);
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' });
		const users = await db
			.update(usersTable)
			.set({ name: 'Jane' })
			.where(eq(usersTable.name, 'John'))
			.returning();

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(3000);
		expect(users).toEqual([
			{ id: 1, name: 'Jane', verified: false, jsonb: null, createdAt: users[0]!.createdAt },
		]);
	});

	test('delete with returning all fields', async () => {
		await db.execute(`truncate table users restart identity;`);
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' });
		const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning();

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(3000);
		expect(users).toEqual([
			{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: users[0]!.createdAt },
		]);
	});

	test('mySchema :: select all fields', async () => {
		await db.execute(`truncate table users restart identity;`);
		const now = Date.now();

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const result = await db.select().from(usersMySchemaTable);

		expect(result[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(3000);
		expect(result).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt }]);
	});

	test('mySchema :: delete with returning all fields', async () => {
		await db.execute(`truncate table "mySchema"."users" restart identity;`);
		const now = Date.now();

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const users = await db.delete(usersMySchemaTable).where(eq(usersMySchemaTable.name, 'John')).returning();

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(3000);
		expect(users).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: users[0]!.createdAt }]);
	});

	test('insert via db.execute + select via db.execute', async () => {
		await db.execute(`truncate table users restart identity;`);
		await db.execute(
			sql`insert into ${usersTable} (${sql.identifier(usersTable.name.name)}) values (${'John'})`,
		);

		const result = await db.execute<{ id: number; name: string }>(
			sql`select id, name from "users"`,
		);
		expect(result.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	test('insert via db.execute + returning', async () => {
		await db.execute(`truncate table users restart identity;`);
		const inserted = await db.execute<{ id: number; name: string }>(
			sql`insert into ${usersTable} (${
				sql.identifier(
					usersTable.name.name,
				)
			}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
		);
		expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	test('insert via db.execute w/ query builder', async () => {
		await db.execute(`truncate table users restart identity;`);
		const inserted = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
			db
				.insert(usersTable)
				.values({ name: 'John' })
				.returning({ id: usersTable.id, name: usersTable.name }),
		);
		expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	test('migrator : --init', async () => {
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

	test('migrator : --init - local migrations error', async () => {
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

	test('migrator : --init - db migrations error', async () => {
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

	test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db: database }) => {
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

		await database.execute(sql`drop schema if exists "drizzle" cascade;`);
		await database.execute(sql`drop table if exists ${users}`);
		await database.execute(sql`drop table if exists ${users2}`);

		// create migration directory
		const migrationDir = './migrations/postgres-neon-serverless';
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

		await migrate(database, { migrationsFolder: migrationDir });
		const res1 = await database.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

		// second migration was not applied yet
		await expect(database.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrowError();

		// insert migration with earlier timestamp
		mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_second/migration.sql`,
			`CREATE TABLE "migration_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
		);
		await migrate(database, { migrationsFolder: migrationDir });

		const res2 = await database.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

		const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
		expect(res1).toStrictEqual(expected);
		expect(res2).toStrictEqual(expected);

		rmSync(migrationDir, { recursive: true });
	});
});

describe('transaction snapshot', () => {
	test('isolates the transaction', async ({ db, peer }) => {
		await assertSnapshotIsolatesTransaction(db, peer!, expect, 'neonws');
	});

	test('rejects a malformed id', async ({ db }) => {
		await assertMalformedSnapshotRejected(db, expect);
	});

	test('does not let the id inject SQL', async ({ db }) => {
		await assertSnapshotIdNotInjectable(db, expect, 'neonws');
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
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${kit.database}`;
	const pool = new Pool({ connectionString: url.toString(), max: 1, query_timeout: 1000 });
	const db = drizzle({ client: pool });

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
