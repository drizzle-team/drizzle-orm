import { postponed } from '@drizzle/test-utils';
import { Name, param, sql } from 'drizzle-orm';
import { refineCodecs } from 'drizzle-orm/codecs';
import {
	arrayCompatNormalize,
	arrayCompatNormalizeInput,
	boolean,
	customType,
	getTableConfig,
	integer,
	json,
	jsonb,
	line,
	pgTable,
	point,
	serial,
	text,
	timestamp,
} from 'drizzle-orm/pg-core';
import { drizzle, postgresJsCodecs } from 'drizzle-orm/postgres-js';
import type { PostgresJsDatabase, PostgresJsRawExecuteResult } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { drizzle as drizzleOrm045 } from 'orm045/postgres-js';
import { migrate as migrateOrm045 } from 'orm045/postgres-js/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/postgres-js';
import { migrate as migrateOrmRc6 } from 'ormRc6/postgres-js/migrator';
import postgres, { type RowList } from 'postgres';
import { describe, expect, expectTypeOf } from 'vitest';
import { randomString } from '~/utils';
import { tests } from './common';
import { postgresjsTest as test } from './instrumentation';
import { tests as migratorTests } from './migrator';
import { usersMigratorTable } from './schema';
import {
	assertMalformedSnapshotRejected,
	assertSnapshotIdNotInjectable,
	assertSnapshotIsolatesTransaction,
} from './snapshot';

tests(test, [
	'Issue No1504',
	'set json/jsonb fields with strings and retrieve with the ->> operator',
	'set json/jsonb fields with strings and retrieve with the -> operator',
	// null-element handling is broken on used in tests version of the driver, orm side is fine
	'all types ~codecs~ - null array elements',
	'all types ~codecs~ - custom type null array elements',
]);
migratorTests(test, {
	migrate,
	migrateV0: (client, config) => migrateOrm045(drizzleOrm045({ client }), config),
	migrateV1: (client, config) => migrateOrmRc6(drizzleOrmRc6({ client }), config),
});

test('custom codecs for client with custom types (changelog example)', async ({ kit, push }) => {
	type Line = [a: number, b: number, c: number];

	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${kit.database}`;
	const client = postgres(url.toString(), {
		max: 1,
		onnotice: () => {},
		types: {
			// `point` (and `point[]`) is returned as `{ x, y }` instead of `(x,y)` text
			point: {
				to: 600,
				from: [600],
				// drizzle already encodes points to `(x,y)` text
				serialize: (value: string) => value,
				parse: (value: string) => {
					const [x, y] = value.slice(1, -1).split(',').map(Number);
					return { x, y };
				},
			},
			// `line` (and `line[]`) is returned as `[a, b, c]` instead of `{a,b,c}` text, params are expected as `[a, b, c]`
			line: {
				to: 628,
				from: [628],
				serialize: ([a, b, c]: Line) => `{${a},${b},${c}}`,
				parse: (value: string) => value.slice(1, -1).split(',').map(Number) as Line,
			},
		},
	});
	const toABC = ([a, b, c]: Line) => ({ a, b, c });
	const toLine = (value: string) => value.slice(1, -1).split(',').map(Number) as Line;
	const db = drizzle({
		client,
		codecs: refineCodecs(postgresJsCodecs(client), {
			// default `point` codecs parse `(x,y)` text - client's output is already final
			point: { normalize: undefined, normalizeArray: undefined },
			// `line({ mode: 'abc' })` columns
			line: {
				normalize: toABC,
				normalizeArray: arrayCompatNormalize(toABC),
				// drizzle encodes `{ a, b, c }` to `{a,b,c}` text
				normalizeParam: toLine,
				// `postgres.js` 4 serializes array params element by element, with the type's `serialize` - elements are typed,
				// or it would read the tuples as nested arrays
				normalizeParamArray: arrayCompatNormalizeInput((value: string) => client.typed(toLine(value) as any, 628)),
			},
		}),
	});
	const defaultDb = drizzle({ client });

	const table = pgTable('custom_codecs_types', {
		id: integer().primaryKey(),
		point: point({ mode: 'xy' }).notNull(),
		points: point({ mode: 'xy' }).array().notNull(),
		line: line({ mode: 'abc' }).notNull(),
		lines: line({ mode: 'abc' }).array().notNull(),
	});
	await push({ table });

	try {
		const row = {
			id: 1,
			point: { x: 1, y: 2 },
			points: [{ x: 3, y: 4 }, { x: 5.5, y: -6 }],
			line: { a: 1, b: 2, c: 3 },
			lines: [{ a: 4, b: 5, c: 6 }, { a: 7.5, b: -8, c: 0 }],
		};
		await db.insert(table).values(row);

		expect(await db.select().from(table)).toStrictEqual([row]);
		expect(await db.select().from(table).where(sql`${table.line} = ${param(row.line, table.line)}`))
			.toStrictEqual([row]);
		await expect(defaultDb.select().from(table)).rejects.toThrow();
		await expect(defaultDb.insert(table).values({ ...row, id: 2 })).rejects.toThrow();
	} finally {
		await client.end();
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
	const db = fixtureDb as unknown as PostgresJsDatabase;
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(sql`create table ${table} ("id" integer primary key, "name" text not null)`);
	expectTypeOf(created).toEqualTypeOf<RowList<never[]>>();
	expect([...created]).toStrictEqual([]);
	expect(created.command).toStrictEqual('CREATE TABLE');

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<RowList<never[]>>();
	expect([...inserted]).toStrictEqual([]);
	expect({ command: inserted.command, count: inserted.count }).toMatchObject({ command: 'INSERT', count: 1 });

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select "id", "name" from ${table} order by "id"`);
	expectTypeOf(selected).toEqualTypeOf<RowList<{ id: number; name: string }[]>>();
	expect([...selected]).toStrictEqual([{ id: 1, name: 'John' }]);
	expect({ command: selected.command, count: selected.count }).toMatchObject({ command: 'SELECT', count: 1 });

	// Multi-statement
	const multi = await db.execute(
		sql`insert into ${table} values (2, 'Jane'); select "id", "name" from ${table} order by "id"`,
	);
	expectTypeOf(multi).toEqualTypeOf<PostgresJsRawExecuteResult>();
	expect(multi).toHaveLength(2);
	const [multiInserted, multiSelected] = multi as RowList<Record<string, unknown>[]>[];
	expect([...multiInserted!]).toStrictEqual([]);
	expect({ command: multiInserted!.command, count: multiInserted!.count }).toMatchObject({
		command: 'INSERT',
		count: 1,
	});
	expect([...multiSelected!]).toStrictEqual([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

	await db.execute<never>(sql`drop table ${table}`);
});

describe('postgresjs', () => {
	test('migrator : default migration strategy', async ({ db }) => {
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db, { migrationsFolder: './drizzle2/pg' });

		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

		const result = await db.select().from(usersMigratorTable);

		expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table all_columns`);
		await db.execute(sql`drop table users12`);
		await db.execute(sql`drop table "drizzle"."__drizzle_migrations"`);
	});

	test('migrator : migrate with custom schema', async ({ db }) => {
		const customSchema = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db, { migrationsFolder: './drizzle2/pg', migrationsSchema: customSchema });

		// test if the custom migrations table was created
		const { count } = await db.execute(sql`select * from ${sql.identifier(customSchema)}."__drizzle_migrations";`);
		expect(count > 0).toBeTruthy();

		// test if the migrated table are working as expected
		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result = await db.select().from(usersMigratorTable);
		expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table all_columns`);
		await db.execute(sql`drop table users12`);
		await db.execute(sql`drop table ${sql.identifier(customSchema)}."__drizzle_migrations"`);
	});

	test('migrator : migrate with custom table', async ({ db }) => {
		const customTable = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db, { migrationsFolder: './drizzle2/pg', migrationsTable: customTable });

		// test if the custom migrations table was created
		const { count } = await db.execute(sql`select * from "drizzle".${sql.identifier(customTable)};`);
		expect(count > 0).toBeTruthy();

		// test if the migrated table are working as expected
		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result = await db.select().from(usersMigratorTable);
		expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table all_columns`);
		await db.execute(sql`drop table users12`);
		await db.execute(sql`drop table "drizzle".${sql.identifier(customTable)}`);
	});

	test('migrator : migrate with custom table and custom schema', async ({ db }) => {
		const customTable = randomString();
		const customSchema = randomString();
		await db.execute(sql`drop table if exists all_columns`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

		await migrate(db, {
			migrationsFolder: './drizzle2/pg',
			migrationsTable: customTable,
			migrationsSchema: customSchema,
		});

		// test if the custom migrations table was created
		const { count } = await db.execute(
			sql`select * from ${sql.identifier(customSchema)}.${sql.identifier(customTable)};`,
		);
		expect(count > 0).toBeTruthy();

		// test if the migrated table are working as expected
		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result = await db.select().from(usersMigratorTable);
		expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table all_columns`);
		await db.execute(sql`drop table users12`);
		await db.execute(sql`drop table ${sql.identifier(customSchema)}.${sql.identifier(customTable)}`);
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

		// create migration directory
		const migrationDir = './migrations/postgres-js';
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

		await migrate(db, { migrationsFolder: migrationDir });
		const res1 = await db.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

		// second migration was not applied yet
		await expect(db.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrowError();

		// insert migration with earlier timestamp
		mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_second/migration.sql`,
			`CREATE TABLE "migration_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
		);
		await migrate(db, { migrationsFolder: migrationDir });

		const res2 = await db.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

		const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
		expect(res1).toStrictEqual(expected);
		expect(res2).toStrictEqual(expected);

		rmSync(migrationDir, { recursive: true });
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

		expect([...result2]).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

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

		expect([...result]).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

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
		expect([...result2]).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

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
		expect([...result2]).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.456+00' }]);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('test mode string for timestamp with timezone in UTC timezone', async ({ db }) => {
		// get current timezone from db
		const [timezone] = await db.execute<{ TimeZone: string }>(sql`show timezone`);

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
		expect([...result2]).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456+00' }]);

		await db.execute(sql`set time zone '${sql.raw(timezone!.TimeZone)}'`);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('test mode string for timestamp with timezone in different timezone', async ({ db }) => {
		// get current timezone from db
		const [timezone] = await db.execute<{ TimeZone: string }>(sql`show timezone`);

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

		expect([...result2]).toEqual([{ id: 1, timestamp_string: '2022-01-01 00:00:00.123456-10' }]);

		await db.execute(sql`set time zone '${sql.raw(timezone!.TimeZone)}'`);

		await db.execute(sql`drop table if exists ${table}`);
	});

	test('insert via db.execute + select via db.execute', async ({ db, push }) => {
		const usersTable = pgTable('users2', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});
		await push({ usersTable });

		await db.execute(sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`);

		const result = await db.execute<{ id: number; name: string }>(
			sql`select id, name from "users2";`,
		);
		expect(Array.prototype.slice.call(result)).toEqual([{ id: 1, name: 'John' }]);
		await db.execute(sql`drop table ${usersTable};`);
	});

	test('insert via db.execute + returning', async ({ db, push }) => {
		const usersTable = pgTable('users3', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});
		await push({ usersTable });

		const result = await db.execute<{ id: number; name: string }>(
			sql`insert into ${usersTable} (${new Name(
				usersTable.name.name,
			)}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
		);
		expect(Array.prototype.slice.call(result)).toEqual([{ id: 1, name: 'John' }]);
		await db.execute(sql`drop table ${usersTable};`);
	});

	test('insert via db.execute w/ query builder', async ({ db, push }) => {
		const usersTable = pgTable('users4', {
			id: serial('id' as string).primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			jsonb: jsonb('jsonb').$type<string[]>(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		});
		await push({ usersTable });
		const result = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
			db.insert(usersTable).values({ name: 'John' }).returning({ id: usersTable.id, name: usersTable.name }),
		);
		expect(Array.prototype.slice.call(result)).toEqual([{ id: 1, name: 'John' }]);
		await db.execute(sql`drop table ${usersTable};`);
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
		expect(res[0]?.tableExists).toStrictEqual(false);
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
		expect(res[0]?.tableExists).toStrictEqual(false);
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
		expect(res[0]?.tableExists).toStrictEqual(true);
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/3171
// https://github.com/drizzle-team/drizzle-orm/issues/5789
describe('raw sql`` params', () => {
	test('insert -> select roundtrip over json, jsonb and date columns', async ({ db }) => {
		const table = pgTable('raw_sql_params', {
			id: integer('id').primaryKey(),
			json: json('json').$type<{ hello: string }>().notNull(),
			jsonb: jsonb('jsonb').$type<{ foo: string }>().notNull(),
			ts: timestamp('ts', { withTimezone: true, mode: 'date' }).notNull(),
		});

		await db.execute(sql`drop table if exists ${table}`);
		await db.execute(
			sql`create table ${table} (id integer primary key, json json not null, jsonb jsonb not null, ts timestamptz not null)`,
		);

		const jsonValue = { hello: 'world' };
		const jsonbValue = { foo: 'bar' };
		const ts = new Date('2024-03-05T06:07:08.900Z');

		await db.execute(
			sql`insert into ${table} (id, json, jsonb, ts) values (${1}, ${jsonValue}, ${jsonbValue}, ${ts})`,
		);

		expect(await db.select().from(table)).toEqual([{ id: 1, json: jsonValue, jsonb: jsonbValue, ts }]);

		await db.execute(sql`drop table if exists ${table}`);
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/3171
describe('json params', () => {
	test.concurrent('Issue No1504 - postgres-js', async ({ push, db }) => {
		type PropTypes = { [key: string]: any };

		const jsonDbType = customType<{ data: PropTypes }>({
			dataType() {
				return 'jsonb';
			},
			toDriver(value: PropTypes) {
				return sql`${value}::jsonb`;
			},
			fromDriver(value: any): PropTypes {
				return JSON.parse(value);
			},
		});

		const table = pgTable('table', {
			column: jsonDbType('column'),
		});

		await db.execute(sql`DROP TABLE IF EXISTS ${table}`);
		await push({ table });

		await db.insert(table).values({ column: { hello: 'world' } });
		const res = await db
			.select({ value: sql`${table.column} ->> 'hello'` })
			.from(table);
		expect(res).toStrictEqual([{ value: 'world' }]);
	});

	test.concurrent(
		'set json/jsonb fields with strings and retrieve with the ->> operator - postgres-js',
		async ({ db, push }) => {
			const jsonTestTable = pgTable('json_test_25', {
				id: serial('id').primaryKey(),
				json: json('json').notNull(),
				jsonb: jsonb('jsonb').notNull(),
			});

			await push({ jsonTestTable });

			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				json: sql`${obj}`,
				jsonb: sql`${obj}`,
			});

			const result = await db
				.select({
					jsonStringField: sql<string>`${jsonTestTable.json}->>'string'`,
					jsonNumberField: sql<string>`${jsonTestTable.json}->>'number'`,
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->>'string'`,
					jsonbNumberField: sql<string>`${jsonTestTable.jsonb}->>'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonStringField: testString,
					jsonNumberField: String(testNumber),
					jsonbStringField: testString,
					jsonbNumberField: String(testNumber),
				},
			]);
		},
	);

	test.concurrent(
		'set json/jsonb fields with strings and retrieve with the -> operator - postgres-js',
		async ({ db, push }) => {
			const jsonTestTable = pgTable('json_test_27', {
				id: serial('id').primaryKey(),
				json: json('json').notNull(),
				jsonb: jsonb('jsonb').notNull(),
			});

			await push({ jsonTestTable });

			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				json: sql`${obj}`,
				jsonb: sql`${obj}`,
			});

			const result = await db
				.select({
					jsonStringField: sql<string>`${jsonTestTable.json}->'string'`,
					jsonNumberField: sql<number>`${jsonTestTable.json}->'number'`,
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
					jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonStringField: testString,
					jsonNumberField: testNumber,
					jsonbStringField: testString,
					jsonbNumberField: testNumber,
				},
			]);
		},
	);

	// A `json` column keeps the text it is given: the order of keys, and keys that repeat. `jsonb` sorts the keys.
	// A value sent as a `jsonb` parameter is parsed as `jsonb` first and only then cast to `json`, so it reaches
	// the `json` column with its keys already sorted
	test.skipIf(postponed).concurrent(
		'a json column keeps the order of keys - postgres-js',
		async ({ db, push }) => {
			const jsonOrderTable = pgTable('json_key_order_10', {
				id: serial('id').primaryKey(),
				json: json('json').notNull(),
				jsonb: jsonb('jsonb').notNull(),
			});

			await push({ jsonOrderTable });

			const value = { b: 1, a: 2, nested: { z: 1, y: 2 } };
			await db.insert(jsonOrderTable).values({ json: value, jsonb: value });

			const [stored] = await db
				.select({ json: sql<string>`${jsonOrderTable.json}::text`, jsonb: sql<string>`${jsonOrderTable.jsonb}::text` })
				.from(jsonOrderTable);
			expect(stored).toStrictEqual({
				json: '{"b":1,"a":2,"nested":{"z":1,"y":2}}',
				jsonb: '{"a": 2, "b": 1, "nested": {"y": 2, "z": 1}}',
			});

			const [row] = await db.select({ json: jsonOrderTable.json }).from(jsonOrderTable);
			expect(Object.keys(row!.json as object)).toStrictEqual(['b', 'a', 'nested']);
		},
	);
});

describe('transaction snapshot', () => {
	test('isolates the transaction', async ({ db, peer }) => {
		await assertSnapshotIsolatesTransaction(db, peer!, expect, 'pgjs');
	});

	test('rejects a malformed id', async ({ db }) => {
		await assertMalformedSnapshotRejected(db, expect);
	});

	test('does not let the id inject SQL', async ({ db }) => {
		await assertSnapshotIdNotInjectable(db, expect, 'pgjs');
	});
});
