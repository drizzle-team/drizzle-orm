import { createPool as createNeonHttpClient, type NeonHttpClient } from '@drizzle-team/postgres/neon-http';
import { defineRelations, eq, sql } from 'drizzle-orm';
import {
	boolean,
	getTableConfig,
	integer,
	jsonb,
	pgMaterializedView,
	pgTable,
	serial,
	text,
	timestamp,
} from 'drizzle-orm/pg-core';
import { drizzle as drizzleNeonHttp, type PostgresNeonHttpDatabase } from 'drizzle-orm/postgres/neon-http';
import { migrate } from 'drizzle-orm/postgres/neon-http/migrator';
import { migrate as migratePro, resolveMigration } from 'drizzle-orm/postgres/pro-migrations/neon-http';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { describe, expect, expectTypeOf, vi } from 'vitest';
import { randomString } from '~/utils';
import {
	allTypesData,
	allTypesEnum,
	allTypesRelations,
	allTypesTable,
	assertAllTypesBounds,
	assertAllTypesEmptyArrays,
	assertAllTypesNullArrayElements,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
	makeAllTypes,
} from './all-types';
import { tests } from './common';
import { databaseUrl, localNeonHttpOptions, postgresNeonHttpTest as test } from './instrumentation';
import { tests as migratorTests } from './migrator';
import { proTests } from './migrator-pro';
import { usersMigratorTable, usersTable } from './schema';

const skips = [
	// Rows are mapped by driver-side shapes, drivers have no `jit` option
	'Mappers: correct mappers enabled',
	"No nullification on non-joined table's all-null object - Jit mappers",
	'Cross-table group never nullified - Jit mappers',
	'SQL field groups are never nullified - Jit mappers',
	'Nullify all-null group from from nullable join - Jit mappers',
	"Don't disregard added SQL field during join nullification - Jit mappers",
	'Mappers: deep nullification - Jit mappers',
	'Nested partial select left join: null first column - Jit mappers',
	'Mappers: simple select - no rows - Jit mappers',
	'Mappers: select - nothing to decode - text - Jit mappers',
	'Mappers: select - nothing to decode - null - Jit mappers',
	'Mappers: insert returning all + select + update returning + delete returning - Jit mappers',
	'Mappers: select complex selections - Jit mappers',
	'Mappers: relational - Jit mappers',
	'Mappers - JsonObject: field kinds - Jit mappers',
	'Mappers - JsonObject: join nullability - Jit mappers',
	'Mappers - JsonObject: automatic selection - Jit mappers',
	'Mappers: SQL fields of joined subquery are nullable with it - Jit mappers',
	'Subqueries: tables, clashing columns and scalar subqueries are referenced through the source - Jit mappers',
	'Mappers: nullability of nested selections - Jit mappers',
	'Mappers - JsonObject: selection from subquery - Jit mappers',
	'Mappers - JsonObject: selection from $with subquery - Jit mappers',
	'Mappers - JsonObject: joined subquery - Jit mappers',
	'Mappers - JsonArray: field kinds - Jit mappers',
	'Mappers - JsonArray: subqueries - Jit mappers',
	'Mappers: deep nullification of joined subquery - Jit mappers',
	'Column as decoder applies codecs - Jit mappers',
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
	// Default client has no codes, uses shapes instead
	'all types ~codecs~',
];

tests(test, skips);
// drizzle-orm 0.45 has no `postgres/neon-http`
migratorTests(test, {
	migrate,
	// db.batch throws the client's error as it is (postgres/neon-http/session.ts)
	rawBatchErrors: true,
});
proTests(test, {
	connection: ({ database }) => {
		const url = databaseUrl('NEON_CONNECTION_STRING', database!);
		return { url, ...localNeonHttpOptions(url) };
	},
	migrate: migratePro,
	resolveMigration,
	normalMigrate: migrate,
	// db.batch throws the client's error as it is (postgres/neon-http/session.ts)
	rawBatchErrors: true,
	progress: true,
});

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
	const db = fixtureDb as unknown as PostgresNeonHttpDatabase;
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(sql`create table ${table} ("id" integer primary key, "name" text not null)`);
	expectTypeOf(created).toEqualTypeOf<
		{ rows: never[]; columns: string[]; command: string | null; rowCount: number | null }
	>();
	expect(created).toEqual(expect.objectContaining({ rows: [], command: expect.any(String) }));

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<
		{ rows: never[]; columns: string[]; command: string | null; rowCount: number | null }
	>();
	expect(inserted).toEqual(expect.objectContaining({ rows: [], rowCount: 1 }));

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(selected).toEqualTypeOf<
		{ rows: { id: number; name: string }[]; columns: string[]; command: string | null; rowCount: number | null }
	>();
	expect(selected).toEqual(expect.objectContaining({ rows: [{ id: 1, name: 'John' }], columns: ['id', 'name'] }));

	// Any response
	const any = await db.execute(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(any).toEqualTypeOf<
		{ rows: Record<string, unknown>[]; columns: string[]; command: string | null; rowCount: number | null }
	>();
	expect(any).toEqual(expect.objectContaining({ rows: [{ id: 1, name: 'John' }], columns: ['id', 'name'] }));

	await db.execute<never>(sql`drop table ${table}`);
});

describe('postgres neon-http', () => {
	test('interactive transactions are rejected', async ({ db }) => {
		await expect(db.transaction(async () => {})).rejects.toThrow(/No interactive transactions/);
	});

	test('backend errors keep their SQLSTATE across the HTTP hop', async ({ db }) => {
		const err = await db.execute(sql`select * from definitely_not_a_table`).catch((e) => e);

		expect(err.name).toBe('DrizzleQueryError');
		expect(err.cause?.message).toMatch(/does not exist/i);
		expect((err.cause as any)?.code).toBe('42P01');
	});
});

describe('migrator', () => {
	test('migrator : default migration strategy', async ({ db }) => {
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db as any as PostgresNeonHttpDatabase<any>, { migrationsFolder: './drizzle2/pg' });

		try {
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

			const result = await db.select().from(usersMigratorTable);

			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);
		}
	});

	test('migrator : migrate with custom schema', async ({ db }) => {
		const customSchema = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db as any as PostgresNeonHttpDatabase<any>, {
			migrationsFolder: './drizzle2/pg',
			migrationsSchema: customSchema,
		});

		try {
			const { rowCount } = await db.execute(
				sql`select * from ${sql.identifier(customSchema)}."__drizzle_migrations";`,
			);
			expect(rowCount && rowCount > 0).toBeTruthy();

			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop schema if exists ${sql.identifier(customSchema)} cascade`);
		}
	});

	test('migrator : migrate with custom table', async ({ db }) => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db as any as PostgresNeonHttpDatabase<any>, {
			migrationsFolder: './drizzle2/pg',
			migrationsTable: customTable,
		});

		try {
			const { rowCount } = await db.execute(sql`select * from "drizzle".${sql.identifier(customTable)};`);
			expect(rowCount && rowCount > 0).toBeTruthy();

			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle".${sql.identifier(customTable)}`);
		}
	});

	test('migrator : --init', async ({ db }) => {
		const migrationsSchema = 'drzl_migrations_init';
		const migrationsTable = 'drzl_init';

		await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
		await db.execute(sql`drop schema if exists public cascade`);
		await db.execute(sql`create schema public`);

		const migratorRes = await migrate(db as any as PostgresNeonHttpDatabase<any>, {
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

	test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db }) => {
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

		const migrationDir = './migrations/postgres-neon-http';
		if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
		mkdirSync(migrationDir, { recursive: true });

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

		await migrate(db as any as PostgresNeonHttpDatabase<any>, { migrationsFolder: migrationDir });
		const res1 = await db.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

		// second migration was not applied yet
		await expect(db.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrowError();

		mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_second/migration.sql`,
			`CREATE TABLE "migration_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
		);
		await migrate(db as any as PostgresNeonHttpDatabase<any>, { migrationsFolder: migrationDir });

		const res2 = await db.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

		const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
		expect(res1).toStrictEqual(expected);
		expect(res2).toStrictEqual(expected);

		rmSync(migrationDir, { recursive: true });
	});

	test('migrator : a failing migration rolls back all pending ones', async ({ db }) => {
		await db.execute(sql`drop schema if exists "drizzle" cascade;`);
		await db.execute(sql`drop table if exists neon_http_mig_ok`);

		const migrationDir = './migrations/postgres-neon-http-fail';
		if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
		mkdirSync(`${migrationDir}/20240101010101_ok`, { recursive: true });
		writeFileSync(`${migrationDir}/20240101010101_ok/migration.sql`, 'CREATE TABLE "neon_http_mig_ok" ("id" integer);');
		mkdirSync(`${migrationDir}/20240202020202_bad`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_bad/migration.sql`,
			'CREATE TABLE "neon_http_mig_ok" ("id" integer);',
		);

		// The statements of a migration go as one batch, and this driver gives the database's error for it as it is
		await expect(migrate(db as any as PostgresNeonHttpDatabase<any>, { migrationsFolder: migrationDir })).rejects
			.toThrow(
				/already exists/i,
			);

		const present = await db.execute<{ present: boolean }>(
			sql`select to_regclass('public.neon_http_mig_ok') is not null as present`,
		);
		// All pending migrations are one batch, so the first one is rolled back too
		expect(present.rows[0]!.present).toBe(false);

		const applied = await db.execute<{ n: number }>(
			sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
		);
		expect(applied.rows[0]!.n).toBe(0);

		await db.execute(sql`drop schema "drizzle" cascade`);
		rmSync(migrationDir, { recursive: true });
	});

	test('migrator : migrate with custom table and custom schema', async ({ db }) => {
		const customTable = randomString();
		const customSchema = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db as any as PostgresNeonHttpDatabase<any>, {
			migrationsFolder: './drizzle2/pg',
			migrationsTable: customTable,
			migrationsSchema: customSchema,
		});

		try {
			// test if the custom migrations table was created
			const { rowCount } = await db.execute(
				sql`select * from ${sql.identifier(customSchema)}.${sql.identifier(customTable)};`,
			);
			expect(rowCount && rowCount > 0).toBeTruthy();

			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		} finally {
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop schema if exists ${sql.identifier(customSchema)} cascade`);
		}
	});

	test('migrator : --init - local migrations error', async ({ db }) => {
		const migrationsSchema = 'drzl_migrations_init';
		const migrationsTable = 'drzl_init';

		await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
		await db.execute(sql`drop schema if exists public cascade`);
		await db.execute(sql`create schema public`);

		const migratorRes = await migrate(db as any as PostgresNeonHttpDatabase<any>, {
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
		}) as ${sql.identifier('tableExists')};`);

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

		await migrate(db as any as PostgresNeonHttpDatabase<any>, {
			migrationsFolder: './drizzle2/pg-init',
			migrationsSchema,
			migrationsTable,
		});

		const migratorRes = await migrate(db as any as PostgresNeonHttpDatabase<any>, {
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
		}) as ${sql.identifier('tableExists')};`);

		expect(migratorRes).toStrictEqual({ exitCode: 'databaseMigrations' });
		expect(meta.length).toStrictEqual(1);
		expect(res.rows[0]?.tableExists).toStrictEqual(true);
	});
});

const stringTemporalDb = (database: string) => {
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${database}`;

	return drizzleNeonHttp({
		client: createNeonHttpClient({ url: url.toString(), temporal: 'string', ...localNeonHttpOptions(url.toString()) }),
	});
};

describe('driver-specific', () => {
	test('all date and time columns without timezone first case mode string', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('all date and time columns without timezone second case mode string', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('all date and time columns without timezone third case mode date', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('test mode string for timestamp with timezone', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('test mode date for timestamp with timezone', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('test mode string for timestamp with timezone in UTC timezone', async ({ kit }) => {
		const db = stringTemporalDb(kit.database!);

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

	test('insert via db.execute + select via db.execute', async ({ db, push }) => {
		const usersTable = pgTable('users_execute_raw_postgres_1', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});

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
		const usersTable = pgTable('users_execute_raw_postgres_2', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});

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
		const usersTable = pgTable('users_execute_raw_postgres_3', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});

		await push({ usersTable });

		const inserted = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
			db
				.insert(usersTable)
				.values({ name: 'John' })
				.returning({ id: usersTable.id, name: usersTable.name }),
		);
		expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
	});

	// Can't test shapes via generic codecs test
	test('all types ~shapes~', async ({ createDB, push }) => {
		const db = createDB({ allTypesTable, ...boundsSchema }, (r) => ({
			...allTypesRelations(r),
			...boundsRelations(r),
		}));
		await push({ en: allTypesEnum, allTypesTable });
		await db.insert(allTypesTable).values(allTypesData);

		const [flat] = await db.select().from(allTypesTable);
		expect(flat).toStrictEqual(allTypesData);

		const nested = await db.query.allTypesTable.findFirst({ with: { self: true } });
		expect(nested).toStrictEqual({ ...allTypesData, self: [allTypesData] });

		await assertAllTypesUnions(db);
		await assertAllTypesBounds(db, { rqb: true });
		await assertAllTypesNullArrayElements(db, { rqb: true });
		await assertAllTypesTemporalBounds(db, { rqb: true });

		await assertAllTypesEmptyArrays(db, allTypesTable, { rqb: true });
	});
});

for (
	const [label, auth, expectToken] of [
		['$withAuth tests', (token: string) => token, (got: unknown, token: string) => expect(got).toStrictEqual(token)],
		[
			'$withAuth callback tests',
			(token: string) => () => token,
			(got: unknown, token: string) => expect((got as () => string)()).toStrictEqual(token),
		],
		['$withAuth async callback tests', (token: string) => async () => token, async (got: unknown, token: string) => {
			const pending = (got as () => Promise<string>)();
			expect(pending).toBeInstanceOf(Promise);
			expect(await pending).toStrictEqual(token);
		}],
	] as const
) {
	describe(label, (it) => {
		const client = {
			query: vi.fn(async (..._args: unknown[]) => ({ rows: [], fields: [], rowCount: 0, command: 'SELECT' })),
			transaction: vi.fn(async (..._args: unknown[]) => []),
			parallel: vi.fn(async (..._args: unknown[]) => []),
		};
		const db = drizzleNeonHttp({
			client: client as unknown as NeonHttpClient,
			relations: defineRelations({ usersTable }),
		});
		const lastQuery = (token: string) =>
			expectToken((client.query.mock.lastCall?.[2] as { authToken?: unknown } | undefined)?.authToken, token);

		it('$count', async () => {
			await db.$withAuth(auth('$count')).$count(usersTable).catch(() => null);

			await lastQuery('$count');
		});

		it('delete', async () => {
			await db.$withAuth(auth('delete')).delete(usersTable).catch(() => null);

			await lastQuery('delete');
		});

		it('select', async () => {
			await db.$withAuth(auth('select')).select().from(usersTable).catch(() => null);

			await lastQuery('select');
		});

		it('selectDistinct', async () => {
			await db.$withAuth(auth('selectDistinct')).selectDistinct().from(usersTable).catch(() => null);

			await lastQuery('selectDistinct');
		});

		it('selectDistinctOn', async () => {
			await db.$withAuth(auth('selectDistinctOn')).selectDistinctOn([usersTable.name]).from(usersTable).catch(() =>
				null
			);

			await lastQuery('selectDistinctOn');
		});

		it('update', async () => {
			await db.$withAuth(auth('update')).update(usersTable).set({
				name: 'CHANGED',
			}).where(eq(usersTable.name, 'TARGET')).catch(() => null);

			await lastQuery('update');
		});

		it('insert', async () => {
			await db.$withAuth(auth('insert')).insert(usersTable).values({
				name: 'WITHAUTHUSER',
			}).catch(() => null);

			await lastQuery('insert');
		});

		it('with', async () => {
			await db.$withAuth(auth('with')).with(db.$with('WITH').as((qb) => qb.select().from(usersTable))).select().from(
				usersTable,
			).catch(() => null);

			await lastQuery('with');
		});

		it('rqbV2', async () => {
			await db.$withAuth(auth('rqbV2')).query.usersTable.findFirst().catch(() => null);

			await lastQuery('rqbV2');
		});

		it('exec', async () => {
			await db.$withAuth(auth('exec')).execute(`SELECT 1`).catch(() => null);

			await lastQuery('exec');
		});

		it('prepared', async () => {
			const prep = db.$withAuth(auth('prepared')).select().from(usersTable).prepare('withAuthPrepared');

			await prep.execute().catch(() => null);

			await lastQuery('prepared');
		});

		it('refreshMaterializedView', async () => {
			const johns = pgMaterializedView('johns')
				.as((qb) => qb.select().from(usersTable).where(eq(usersTable.name, 'John')));

			await db.$withAuth(auth('refreshMaterializedView')).refreshMaterializedView(johns);

			await lastQuery('refreshMaterializedView');
		});

		it('batch', async () => {
			await db.$withAuth(auth('batch')).batch([db.select().from(usersTable)]).catch(() => null);

			await expectToken(
				(client.transaction.mock.lastCall?.[1] as { authToken?: unknown } | undefined)?.authToken,
				'batch',
			);
		});

		it('parallel', async () => {
			await db.$withAuth(auth('parallel')).parallel([db.select().from(usersTable)]).catch(() => null);

			await expectToken(
				(client.parallel.mock.lastCall?.[1] as { authToken?: unknown } | undefined)?.authToken,
				'parallel',
			);
		});
	});
}
