/// <reference types="bun-types" />

import { SQL } from 'bun';
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, test } from 'bun:test';
import {
	and,
	asc,
	avg,
	avgDistinct,
	count,
	countDistinct,
	defineRelations,
	DrizzleQueryError,
	eq,
	exists,
	getTableColumns,
	gt,
	gte,
	inArray,
	lt,
	max,
	min,
	Name,
	notInArray,
	sql,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';
import { migrate } from 'drizzle-orm/bun-sql/migrator';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sql/sqlite';
import {
	alias,
	blob,
	customType,
	except,
	foreignKey,
	getTableConfig,
	getViewConfig,
	index,
	int,
	integer,
	intersect,
	numeric,
	primaryKey,
	real,
	type SQLiteAsyncDatabase,
	type SQLiteTable,
	sqliteTable,
	sqliteTableCreator,
	sqliteView,
	text,
	union,
	unionAll,
	unique,
	uniqueKeyName,
} from 'drizzle-orm/sqlite-core';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { jsonRows, parseStoredJson } from '~/json-values';
import type { Equal } from '~/utils';
import { Expect } from '~/utils';
import type { AllTypes } from '../sqlite/all-types';
import {
	allTypesData,
	allTypesInput,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	createAllTypes,
	dropAllTypes,
	makeAllTypes,
} from '../sqlite/all-types';

export const rqbUser = sqliteTable('user_rqb_test', {
	id: integer().primaryKey().notNull(),
	name: text().notNull(),
	createdAt: integer('created_at', {
		mode: 'timestamp_ms',
	}).notNull(),
});

export const rqbPost = sqliteTable('post_rqb_test', {
	id: integer().primaryKey().notNull(),
	userId: integer('user_id').notNull(),
	content: text(),
	createdAt: integer('created_at', {
		mode: 'timestamp_ms',
	}).notNull(),
});

export const relations = defineRelations({
	rqbUser,
	rqbPost,
}, (r) => ({
	rqbUser: {
		posts: r.many.rqbPost(),
	},
	rqbPost: {
		author: r.one.rqbUser({
			from: r.rqbPost.userId,
			to: r.rqbUser.id,
		}),
	},
}));

const allTypesTable = sqliteTable('all_types', {
	int: integer('int', {
		mode: 'number',
	}),
	bool: integer('bool', {
		mode: 'boolean',
	}),
	time: integer('time', {
		mode: 'timestamp',
	}),
	timeMs: integer('time_ms', {
		mode: 'timestamp_ms',
	}),
	bigint: blob('bigint', {
		mode: 'bigint',
	}),
	buffer: blob('buffer', {
		mode: 'buffer',
	}),
	json: blob('json', {
		mode: 'json',
	}),
	numeric: numeric('numeric'),
	numericNum: numeric('numeric_num', {
		mode: 'number',
	}),
	numericBig: numeric('numeric_big', {
		mode: 'bigint',
	}),
	real: real('real'),
	text: text('text', {
		mode: 'text',
	}),
	jsonText: text('json_text', {
		mode: 'json',
	}),
});

export const usersTable = sqliteTable('users', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
	json: blob('json', { mode: 'json' }).$type<string[]>(),
	createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`strftime('%s', 'now')`),
});

export const usersOnUpdate = sqliteTable('users_on_update', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull(),
	updateCounter: integer('update_counter').default(sql`1`).$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).$onUpdate(() => new Date()),
	alwaysNull: text('always_null').$type<string | null>().$onUpdate(() => null),
	// uppercaseName: text('uppercase_name').$onUpdateFn(() =>
	// 	sql`upper(s.name)`
	// ),  This doesn't seem to be supported in sqlite
});

export const users2Table = sqliteTable('users2', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	cityId: integer('city_id').references(() => citiesTable.id),
});

export const citiesTable = sqliteTable('cities', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const coursesTable = sqliteTable('courses', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	categoryId: integer('category_id').references(() => courseCategoriesTable.id),
});

const courseCategoriesTable = sqliteTable('course_categories', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const orders = sqliteTable('orders', {
	id: integer('id').primaryKey(),
	region: text('region').notNull(),
	product: text('product').notNull().$default(() => 'random_string'),
	amount: integer('amount').notNull(),
	quantity: integer('quantity').notNull(),
});

export const usersMigratorTable = sqliteTable('users12', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull(),
});

export const anotherUsersMigratorTable = sqliteTable('another_users', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull(),
});

const pkExampleTable = sqliteTable('pk_example', {
	id: integer('id').notNull(),
	name: text('name').notNull(),
	email: text('email').notNull(),
}, (table) => ({
	compositePk: primaryKey({ columns: [table.id, table.name] }),
}));

const conflictChainExampleTable = sqliteTable('conflict_chain_example', {
	id: integer('id').notNull().unique(),
	name: text('name').notNull(),
	email: text('email').notNull(),
}, (table) => ({
	compositePk: primaryKey({ columns: [table.id, table.name] }),
}));

const bigIntExample = sqliteTable('big_int_example', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	bigInt: blob('big_int', { mode: 'bigint' }).notNull(),
});

// To test aggregate functions
const aggregateTable = sqliteTable('aggregate_table', {
	id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
	name: text('name').notNull(),
	a: integer('a'),
	b: integer('b'),
	c: integer('c'),
	nullOnly: integer('null_only'),
});

const ENABLE_LOGGING = false;

let db: BunSQLiteDatabase<typeof relations> & { $client: SQL };

const defaultDb = () => db;
let client: SQL;

beforeAll(async () => {
	const dbPath = process.env['SQLITE_DB_PATH'] ?? ':memory:';
	// `bun`'s `SQL` has no per-query integer mode: drizzle requires `safeIntegers` for lossless integers
	client = new SQL(dbPath, { safeIntegers: true });
	db = drizzle.sqlite({ client, logger: ENABLE_LOGGING, relations });
});

test('rejects clients returning integers as numbers', () => {
	const numbersClient = new SQL(':memory:');
	try {
		expect(() => drizzle.sqlite({ client: numbersClient })).toThrow('safeIntegers: true');
		// clients drizzle creates itself read integers losslessly
		expect(drizzle.sqlite(':memory:').$client.options.safeIntegers).toStrictEqual(true);
	} finally {
		numbersClient.close();
	}
});

afterAll(async () => {
	await client?.close();
});

test('migrator', async () => {
	await db.run(sql`drop table if exists another_users`);
	await db.run(sql`drop table if exists users12`);
	await db.run(sql`drop table if exists __drizzle_migrations`);

	await migrate.sqlite(db, { migrationsFolder: './drizzle2/sqlite' });

	await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' }).run();
	const result = await db.select().from(usersMigratorTable).all();

	await db.insert(anotherUsersMigratorTable).values({ name: 'John', email: 'email' }).run();
	const result2 = await db.select().from(anotherUsersMigratorTable).all();

	expect(result).toStrictEqual([{ id: 1, name: 'John', email: 'email' }]);
	expect(result2).toStrictEqual([{ id: 1, name: 'John', email: 'email' }]);

	await db.run(sql`drop table another_users`);
	await db.run(sql`drop table users12`);
	await db.run(sql`drop table __drizzle_migrations`);
});

test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async () => {
	const users = sqliteTable('migration_users', {
		id: int('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: int(),
	});

	const users2 = sqliteTable('migration_users2', {
		id: int('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: int(),
	});

	await db.run(sql`drop table if exists "__drizzle_migrations";`);
	await db.run(sql`drop table if exists ${users}`);
	await db.run(sql`drop table if exists ${users2}`);

	// create migration directory
	const migrationDir = './migrations/bun-sqlite';
	if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
	mkdirSync(migrationDir, { recursive: true });

	// first branch
	mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240101010101_initial/migration.sql`,
		`CREATE TABLE "migration_users" (\n"id" INTEGER PRIMARY KEY NOT NULL,\n"name" TEXT NOT NULL,\n"email" TEXT NOT NULL\n);`,
	);
	mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240303030303_third/migration.sql`,
		`ALTER TABLE "migration_users" ADD COLUMN "age" INTEGER;`,
	);

	await migrate.sqlite(db, { migrationsFolder: migrationDir });
	await db.insert(users).values({ name: 'John', email: '', age: 30 });
	const res1 = await db.select().from(users);

	// second migration was not applied yet
	await expect((async () => await db.insert(users2).values({ name: 'John', email: '', age: 30 }))()).rejects
		.toThrowError();

	// insert migration with earlier timestamp
	mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240202020202_second/migration.sql`,
		`CREATE TABLE "migration_users2" (\n"id" INTEGER PRIMARY KEY NOT NULL,\n"name" TEXT NOT NULL,\n"email" TEXT NOT NULL\n,"age" INTEGER\n);`,
	);
	await migrate.sqlite(db, { migrationsFolder: migrationDir });

	await db.insert(users2).values({ name: 'John', email: '', age: 30 });
	const res2 = await db.select().from(users2);

	const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
	expect(res1).toStrictEqual(expected);
	expect(res2).toStrictEqual(expected);

	rmSync(migrationDir, { recursive: true });
});

describe('common', () => {
	beforeEach(async () => {
		await db.run(sql`drop table if exists ${usersTable}`);
		await db.run(sql`drop table if exists ${users2Table}`);
		await db.run(sql`drop table if exists ${citiesTable}`);
		await db.run(sql`drop table if exists ${coursesTable}`);
		await db.run(sql`drop table if exists ${courseCategoriesTable}`);
		await db.run(sql`drop table if exists ${orders}`);
		await db.run(sql`drop table if exists ${bigIntExample}`);
		await db.run(sql`drop table if exists ${pkExampleTable}`);
		await db.run(sql`drop table if exists ${conflictChainExampleTable}`);
		await db.run(sql`drop table if exists ${allTypesTable}`);
		await db.run(sql`drop table if exists user_notifications_insert_into`);
		await db.run(sql`drop table if exists users_insert_into`);
		await db.run(sql`drop table if exists notifications_insert_into`);
		await db.run(sql`drop table if exists ${rqbUser};`);
		await db.run(sql`drop table if exists ${rqbPost};`);

		await db.run(sql`
			create table ${usersTable} (
				id integer primary key,
				name text not null,
				verified integer not null default 0,
				json blob,
				created_at integer not null default (strftime('%s', 'now'))
			)
		`);

		await db.run(sql`
			create table ${citiesTable} (
				id integer primary key,
				name text not null
			)
		`);
		await db.run(sql`
			create table ${courseCategoriesTable} (
				id integer primary key,
				name text not null
			)
		`);

		await db.run(sql`
			create table ${users2Table} (
				id integer primary key,
				name text not null,
				city_id integer references ${citiesTable}(${sql.identifier(citiesTable.id.name)})
			)
		`);
		await db.run(sql`
			create table ${coursesTable} (
				id integer primary key,
				name text not null,
				category_id integer references ${courseCategoriesTable}(${sql.identifier(courseCategoriesTable.id.name)})
			)
		`);
		await db.run(sql`
			create table ${orders} (
				id integer primary key,
				region text not null,
				product text not null,
				amount integer not null,
				quantity integer not null
			)
		`);
		await db.run(sql`
			create table ${pkExampleTable} (
				id integer not null,
				name text not null,
				email text not null,
				primary key (id, name)
			)
		`);
		await db.run(sql`
			create table ${conflictChainExampleTable} (
				id integer not null unique,
				name text not null,
				email text not null,
				primary key (id, name)
			)
		`);
		await db.run(sql`
			create table ${bigIntExample} (
			  id integer primary key,
			  name text not null,
			  big_int blob not null
			)
		`);
		await db.run(sql`
			CREATE TABLE ${rqbUser} (
					"id" INT PRIMARY KEY NOT NULL,
					"name" TEXT NOT NULL,
					"created_at" INT NOT NULL
				 )
		`);
		await db.run(sql`
			CREATE TABLE ${rqbPost} ( 
					"id" INT PRIMARY KEY NOT NULL,
					"user_id" INT NOT NULL,
					"content" TEXT,
					"created_at" INT NOT NULL
			)
		`);
	});

	async function setupSetOperationTest(db: SQLiteAsyncDatabase<any, any, any>) {
		await db.run(sql`drop table if exists users2`);
		await db.run(sql`drop table if exists cities`);
		await db.run(sql`
			create table \`cities\` (
				id integer primary key,
				name text not null
			)
		`);

		await db.run(sql`
			create table \`users2\` (
				id integer primary key,
				name text not null,
				city_id integer references ${citiesTable}(${sql.identifier(citiesTable.id.name)})
			)
		`);

		await db.insert(citiesTable).values([
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
		]);

		await db.insert(users2Table).values([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 2 },
			{ id: 3, name: 'Jack', cityId: 3 },
			{ id: 4, name: 'Peter', cityId: 3 },
			{ id: 5, name: 'Ben', cityId: 2 },
			{ id: 6, name: 'Jill', cityId: 1 },
			{ id: 7, name: 'Mary', cityId: 2 },
			{ id: 8, name: 'Sally', cityId: 1 },
		]);
	}

	async function setupAggregateFunctionsTest(db: SQLiteAsyncDatabase<any, any, any>) {
		await db.run(sql`drop table if exists "aggregate_table"`);
		await db.run(
			sql`
				create table "aggregate_table" (
					"id" integer primary key autoincrement not null,
					"name" text not null,
					"a" integer,
					"b" integer,
					"c" integer,
					"null_only" integer
				);
			`,
		);
		await db.insert(aggregateTable).values([
			{ name: 'value 1', a: 5, b: 10, c: 20 },
			{ name: 'value 1', a: 5, b: 20, c: 30 },
			{ name: 'value 2', a: 10, b: 50, c: 60 },
			{ name: 'value 3', a: 20, b: 20, c: null },
			{ name: 'value 4', a: null, b: 90, c: 120 },
			{ name: 'value 5', a: 80, b: 10, c: null },
			{ name: 'value 6', a: null, b: null, c: 150 },
		]);
	}

	test('table config: foreign keys name', async () => {
		const table = sqliteTable('cities', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		}, (t) => ({
			f: foreignKey({ foreignColumns: [t.id], columns: [t.id], name: 'custom_fk' }),
			f1: foreignKey({ foreignColumns: [t.id], columns: [t.id], name: 'custom_fk_deprecated' }),
		}));

		const tableConfig = getTableConfig(table);

		expect(tableConfig.foreignKeys).toHaveLength(2);
		expect(tableConfig.foreignKeys[0]!.getName()).toStrictEqual('custom_fk');
		expect(tableConfig.foreignKeys[1]!.getName()).toStrictEqual('custom_fk_deprecated');
	});

	test('table config: primary keys name', async () => {
		const table = sqliteTable('cities', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		}, (t) => ({
			f: primaryKey({ columns: [t.id, t.name], name: 'custom_pk' }),
		}));

		const tableConfig = getTableConfig(table);

		expect(tableConfig.primaryKeys).toHaveLength(1);
		expect(tableConfig.primaryKeys[0]!.getName()).toStrictEqual('custom_pk');
	});

	test('insert bigint values', async () => {
		await db.insert(bigIntExample).values({ name: 'one', bigInt: BigInt('0') }).run();
		await db.insert(bigIntExample).values({ name: 'two', bigInt: BigInt('127') }).run();
		await db.insert(bigIntExample).values({ name: 'three', bigInt: BigInt('32767') }).run();
		await db.insert(bigIntExample).values({ name: 'four', bigInt: BigInt('1234567890') }).run();
		await db.insert(bigIntExample).values({ name: 'five', bigInt: BigInt('12345678900987654321') }).run();

		const result = await db.select().from(bigIntExample).all();
		expect(result).toStrictEqual([
			{ id: 1, name: 'one', bigInt: BigInt('0') },
			{ id: 2, name: 'two', bigInt: BigInt('127') },
			{ id: 3, name: 'three', bigInt: BigInt('32767') },
			{ id: 4, name: 'four', bigInt: BigInt('1234567890') },
			{ id: 5, name: 'five', bigInt: BigInt('12345678900987654321') },
		]);
	});

	test('select all fields', async () => {
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' }).run();
		const result = await db.select().from(usersTable).all();
		expect(result[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			json: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	test('select partial', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const result = await db.select({ name: usersTable.name }).from(usersTable).all();

		expect(result).toStrictEqual([{ name: 'John' }]);
	});

	test('select sql', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.select({
			name: sql`upper(${usersTable.name})`,
		}).from(usersTable).all();

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('select typed sql', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.select({
			name: sql<string>`upper(${usersTable.name})`,
		}).from(usersTable).all();

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('select with empty array in inArray', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
		const result = await db
			.select({
				name: sql`upper(${usersTable.name})`,
			})
			.from(usersTable)
			.where(inArray(usersTable.id, []));

		expect(result).toStrictEqual([]);
	});

	test('select with empty array in notInArray', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
		const result = await db
			.select({
				name: sql`upper(${usersTable.name})`,
			})
			.from(usersTable)
			.where(notInArray(usersTable.id, []));

		expect(result).toStrictEqual([{ name: 'JOHN' }, { name: 'JANE' }, { name: 'JANE' }]);
	});

	test('select distinct', async () => {
		const usersDistinctTable = sqliteTable('users_distinct', {
			id: integer('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${usersDistinctTable}`);
		await db.run(sql`create table ${usersDistinctTable} (id integer, name text)`);

		await db.insert(usersDistinctTable).values([
			{ id: 1, name: 'John' },
			{ id: 1, name: 'John' },
			{ id: 2, name: 'John' },
			{ id: 1, name: 'Jane' },
		]).run();
		const users = await db.selectDistinct().from(usersDistinctTable).orderBy(
			usersDistinctTable.id,
			usersDistinctTable.name,
		).all();

		await db.run(sql`drop table ${usersDistinctTable}`);

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }, { id: 1, name: 'John' }, { id: 2, name: 'John' }]);
	});

	test('insert returning sql', async () => {
		const users = await db.insert(usersTable).values({ name: 'John' }).returning({
			name: sql`upper(${usersTable.name})`,
		}).all();

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('$default function', async () => {
		await db.insert(orders).values({ id: 1, region: 'Ukraine', amount: 1, quantity: 1 });
		const selectedOrder = await db.select().from(orders);

		expect(selectedOrder).toStrictEqual([{
			id: 1,
			amount: 1,
			quantity: 1,
			region: 'Ukraine',
			product: 'random_string',
		}]);
	});

	test('delete returning sql', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning({
			name: sql`upper(${usersTable.name})`,
		}).all();

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('query check: insert single empty row', () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		const query = db
			.insert(users)
			.values({})
			.toSQL();

		expect(query).toStrictEqual({
			sql: 'insert into "users" ("id", "name", "state") values (null, ?, null)',
			params: ['Dan'],
		});
	});

	test('query check: insert multiple empty rows', () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		const query = db
			.insert(users)
			.values([{}, {}])
			.toSQL();

		expect(query).toStrictEqual({
			sql: 'insert into "users" ("id", "name", "state") values (null, ?, null), (null, ?, null)',
			params: ['Dan', 'Dan'],
		});
	});

	test('Insert all defaults in 1 row', async () => {
		const users = sqliteTable('empty_insert_single', {
			id: integer('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table ${users} (id integer primary key, name text default 'Dan', state text)`,
		);

		await db.insert(users).values({}).run();

		const res = await db.select().from(users).all();

		expect(res).toStrictEqual([{ id: 1, name: 'Dan', state: null }]);
	});

	test('Insert all defaults in multiple rows', async () => {
		const users = sqliteTable('empty_insert_multiple', {
			id: integer('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table ${users} (id integer primary key, name text default 'Dan', state text)`,
		);

		await db.insert(users).values([{}, {}]).run();

		const res = await db.select().from(users).all();

		expect(res).toStrictEqual([{ id: 1, name: 'Dan', state: null }, { id: 2, name: 'Dan', state: null }]);
	});

	test('update returning sql', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John')).returning({
			name: sql`upper(${usersTable.name})`,
		}).all();

		expect(users).toStrictEqual([{ name: 'JANE' }]);
	});

	test('insert with auto increment', async () => {
		await db.insert(usersTable).values([
			{ name: 'John' },
			{ name: 'Jane' },
			{ name: 'George' },
			{ name: 'Austin' },
		]).run();
		const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).all();

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
			{ id: 2, name: 'Jane' },
			{ id: 3, name: 'George' },
			{ id: 4, name: 'Austin' },
		]);
	});

	test('insert with default values', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const result = await db.select().from(usersTable).all();

		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			json: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	test('insert with overridden default values', async () => {
		await db.insert(usersTable).values({ name: 'John', verified: true }).run();
		const result = await db.select().from(usersTable).all();

		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: true,
			json: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list', async () => {
		const table = sqliteTable('column_selection', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
			verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
			note: text('note'),
		});

		await db.run(sql`drop table if exists ${table}`);
		await db.run(
			sql`create table ${table} (id integer primary key autoincrement, name text not null, verified integer not null default 0, note text)`,
		);

		await db.insert(table, 'name').values([{ name: 'John' }, { name: 'Jane' }]).run();
		await db.insert(table, 'name', 'note').values({ name: 'Jack' }).run();
		await db.insert(table, 'note', 'name').values({ name: 'Jill', note: 'hi' }).run();

		const result = await db.select().from(table).orderBy(table.id).all();
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false, note: null },
			{ id: 2, name: 'Jane', verified: false, note: null },
			{ id: 3, name: 'Jack', verified: false, note: null },
			{ id: 4, name: 'Jill', verified: false, note: 'hi' },
		]);

		await db.run(sql`drop table ${table}`);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list - select', async () => {
		const src = sqliteTable('column_selection_select_src', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});
		const dst = sqliteTable('column_selection_select_dst', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
			verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
		});

		await db.run(sql`drop table if exists ${src}`);
		await db.run(sql`drop table if exists ${dst}`);
		await db.run(sql`create table ${src} (id integer primary key, name text not null)`);
		await db.run(
			sql`create table ${dst} (id integer primary key autoincrement, name text not null, verified integer not null default 0)`,
		);

		await db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]).run();

		await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id)).run();

		const result = await db.select().from(dst).orderBy(dst.id).all();
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false },
			{ id: 2, name: 'Jane', verified: false },
		]);

		await db.run(sql`drop table ${src}`);
		await db.run(sql`drop table ${dst}`);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list - on conflict', async () => {
		const table = sqliteTable('column_selection_conflict', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
			note: text('note'),
		});

		await db.run(sql`drop table if exists ${table}`);
		await db.run(sql`create table ${table} (id integer primary key, name text not null, note text)`);

		await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' }).run();
		await db
			.insert(table, 'id', 'name')
			.values({ id: 1, name: 'Jane' })
			.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' } })
			.run();

		const result = await db.select().from(table).all();
		expect(result).toStrictEqual([{ id: 1, name: 'Updated', note: null }]);

		await db.run(sql`drop table ${table}`);
	});

	test('update with returning all fields', async () => {
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John')).returning()
			.all();

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
		expect(users).toStrictEqual([{ id: 1, name: 'Jane', verified: false, json: null, createdAt: users[0]!.createdAt }]);
	});

	test('update with returning partial', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John')).returning({
			id: usersTable.id,
			name: usersTable.name,
		}).all();

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }]);
	});

	test('delete with returning all fields', async () => {
		const now = Date.now();

		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning().all();

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
		expect(users).toStrictEqual([{ id: 1, name: 'John', verified: false, json: null, createdAt: users[0]!.createdAt }]);
	});

	test('delete with returning partial', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning({
			id: usersTable.id,
			name: usersTable.name,
		}).all();

		expect(users).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('insert + select', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).all();

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);

		await db.insert(usersTable).values({ name: 'Jane' }).run();
		const result2 = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).all();

		expect(result2).toStrictEqual([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);
	});

	test('json insert', async () => {
		await db.insert(usersTable).values({ name: 'John', json: ['foo', 'bar'] }).run();
		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
			json: usersTable.json,
		}).from(usersTable).all();

		expect(result).toStrictEqual([{ id: 1, name: 'John', json: ['foo', 'bar'] }]);
	});

	test('insert many', async () => {
		await db.insert(usersTable).values([
			{ name: 'John' },
			{ name: 'Bruce', json: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]).run();
		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
			json: usersTable.json,
			verified: usersTable.verified,
		}).from(usersTable).all();

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', json: null, verified: false },
			{ id: 2, name: 'Bruce', json: ['foo', 'bar'], verified: false },
			{ id: 3, name: 'Jane', json: null, verified: false },
			{ id: 4, name: 'Austin', json: null, verified: true },
		]);
	});

	test('insert many with returning', async () => {
		const result = await db.insert(usersTable).values([
			{ name: 'John' },
			{ name: 'Bruce', json: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		])
			.returning({
				id: usersTable.id,
				name: usersTable.name,
				json: usersTable.json,
				verified: usersTable.verified,
			})
			.all();

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', json: null, verified: false },
			{ id: 2, name: 'Bruce', json: ['foo', 'bar'], verified: false },
			{ id: 3, name: 'Jane', json: null, verified: false },
			{ id: 4, name: 'Austin', json: null, verified: true },
		]);
	});

	test('partial join with alias', async () => {
		const customerAlias = alias(usersTable, 'customer');

		await db.insert(usersTable).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);

		const result = await db
			.select({
				user: {
					id: usersTable.id,
					name: usersTable.name,
				},
				customer: {
					id: customerAlias.id,
					name: customerAlias.name,
				},
			}).from(usersTable)
			.leftJoin(customerAlias, eq(customerAlias.id, 11))
			.where(eq(usersTable.id, 10));

		expect(result).toStrictEqual([{
			user: { id: 10, name: 'Ivan' },
			customer: { id: 11, name: 'Hans' },
		}]);
	});

	test('full join with alias', async () => {
		const sqliteTable = sqliteTableCreator((name) => `prefixed_${name}`);

		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await db.run(sql`create table ${users} (id integer primary key, name text not null)`);

		const customers = alias(users, 'customer');

		await db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]).run();
		const result = await db
			.select().from(users)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(users.id, 10))
			.all();

		expect(result).toStrictEqual([{
			users: {
				id: 10,
				name: 'Ivan',
			},
			customer: {
				id: 11,
				name: 'Hans',
			},
		}]);

		await db.run(sql`drop table ${users}`);
	});

	test('select from alias', async () => {
		const sqliteTable = sqliteTableCreator((name) => `prefixed_${name}`);

		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await db.run(sql`create table ${users} (id integer primary key, name text not null)`);

		const user = alias(users, 'user');
		const customers = alias(users, 'customer');

		await db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]).run();
		const result = await db
			.select()
			.from(user)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(user.id, 10))
			.all();

		expect(result).toStrictEqual([{
			user: {
				id: 10,
				name: 'Ivan',
			},
			customer: {
				id: 11,
				name: 'Hans',
			},
		}]);

		await db.run(sql`drop table ${users}`);
	});

	test('insert with spaces', async () => {
		await db.insert(usersTable).values({ name: sql`'Jo   h     n'` }).run();
		const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).all();

		expect(result).toStrictEqual([{ id: 1, name: 'Jo   h     n' }]);
	});

	test('prepared statement', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const statement = db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).prepare();
		const result = await statement.all();

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('prepared statement reuse', async () => {
		const stmt = db.insert(usersTable).values({ name: sql.placeholder('name') }).prepare();

		for (let i = 0; i < 10; i++) {
			await stmt.run({ name: `John ${i}` });
		}

		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
		}).from(usersTable).all();

		expect(result).toStrictEqual([
			{ id: 1, name: 'John 0' },
			{ id: 2, name: 'John 1' },
			{ id: 3, name: 'John 2' },
			{ id: 4, name: 'John 3' },
			{ id: 5, name: 'John 4' },
			{ id: 6, name: 'John 5' },
			{ id: 7, name: 'John 6' },
			{ id: 8, name: 'John 7' },
			{ id: 9, name: 'John 8' },
			{ id: 10, name: 'John 9' },
		]);
	});

	test('insert: placeholders on columns with encoder', async () => {
		const stmt = db.insert(usersTable).values({
			name: 'John',
			verified: sql.placeholder('verified'),
		}).prepare();

		await stmt.run({ verified: true });
		await stmt.run({ verified: false });

		const result = await db.select({
			id: usersTable.id,
			verified: usersTable.verified,
		}).from(usersTable).all();

		expect(result).toStrictEqual([
			{ id: 1, verified: true },
			{ id: 2, verified: false },
		]);
	});

	test('prepared statement with placeholder in .where', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const stmt = db.select({
			id: usersTable.id,
			name: usersTable.name,
		}).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare();
		const result = await stmt.all({ id: 1 });

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('prepared statement with placeholder in .limit', async () => {
		await db.insert(usersTable).values({ name: 'John' }).run();
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.limit(sql.placeholder('limit'))
			.prepare();

		const result = await stmt.all({ id: 1, limit: 1 });

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
		expect(result).toHaveLength(1);
	});

	test('prepared statement with placeholder in .offset', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]).run();
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.limit(sql.placeholder('limit'))
			.offset(sql.placeholder('offset'))
			.prepare();

		const result = await stmt.all({ limit: 1, offset: 1 });

		expect(result).toStrictEqual([{ id: 2, name: 'John1' }]);
	});

	test('prepared statement built using $dynamic', async () => {
		function withLimitOffset(qb: any) {
			return qb.limit(sql.placeholder('limit')).offset(sql.placeholder('offset'));
		}

		await db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]).run();
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.$dynamic();
		withLimitOffset(stmt).prepare('stmt_limit');

		const result = await stmt.all({ limit: 1, offset: 1 });

		expect(result).toStrictEqual([{ id: 2, name: 'John1' }]);
		expect(result).toHaveLength(1);
	});

	test('select with group by as field', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.name)
			.all();

		expect(result).toStrictEqual([{ name: 'Jane' }, { name: 'John' }]);
	});

	test('select with exists', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const user = alias(usersTable, 'user');
		const result = await db.select({ name: usersTable.name }).from(usersTable).where(
			exists(
				db.select({ one: sql`1` }).from(user).where(and(eq(usersTable.name, 'John'), eq(user.id, usersTable.id))),
			),
		).all();

		expect(result).toStrictEqual([{ name: 'John' }]);
	});

	test('select with group by as sql', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(sql`${usersTable.name}`)
			.all();

		expect(result).toStrictEqual([{ name: 'Jane' }, { name: 'John' }]);
	});

	test('select with group by as sql + column', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(sql`${usersTable.name}`, usersTable.id)
			.all();

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	});

	test('select with group by as column + sql', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, sql`${usersTable.name}`)
			.all();

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	});

	test('select with group by complex query', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]).run();

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, sql`${usersTable.name}`)
			.orderBy(asc(usersTable.name))
			.limit(1)
			.all();

		expect(result).toStrictEqual([{ name: 'Jane' }]);
	});

	test('build query', async () => {
		const query = db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, usersTable.name)
			.toSQL();

		expect(query).toStrictEqual({
			sql: 'select "id", "name" from "users" group by "users"."id", "users"."name"',
			params: [],
		});
	});

	test('insert via db.run + select via db.all', async () => {
		await db.run(sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`);

		const result = await db.all<{ id: bigint; name: string }>(sql`select id, name from "users"`);
		expect(result).toStrictEqual([{ id: 1n, name: 'John' }]);
	});

	test('insert via db.get', async () => {
		const inserted = await db.get<{ id: bigint; name: string }>(
			sql`insert into ${usersTable} (${new Name(
				usersTable.name.name,
			)}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
		);
		expect(inserted).toStrictEqual({ id: 1n, name: 'John' });
	});

	test('insert via db.run + select via db.get', async () => {
		await db.run(sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`);

		const result = await db.get<{ id: bigint; name: string }>(
			sql`select ${usersTable.id}, ${usersTable.name} from ${usersTable}`,
		);
		expect(result).toStrictEqual({ id: 1n, name: 'John' });
	});

	test('insert via db.get w/ query builder', async () => {
		const inserted = await db.get<{ id: bigint; name: string }>(
			db.insert(usersTable).values({ name: 'John' }).returning({ id: usersTable.id, name: usersTable.name }),
		);
		expect(inserted).toStrictEqual({ id: 1n, name: 'John' });
	});

	test('join subquery', async () => {
		await db.insert(courseCategoriesTable).values([
			{ name: 'Category 1' },
			{ name: 'Category 2' },
			{ name: 'Category 3' },
			{ name: 'Category 4' },
		]).run();

		await db.insert(coursesTable).values([
			{ name: 'Development', categoryId: 2 },
			{ name: 'IT & Software', categoryId: 3 },
			{ name: 'Marketing', categoryId: 4 },
			{ name: 'Design', categoryId: 1 },
		]).run();

		const sq2 = db
			.select({
				categoryId: courseCategoriesTable.id,
				category: courseCategoriesTable.name,
				total: sql<number>`count(${courseCategoriesTable.id})`,
			})
			.from(courseCategoriesTable)
			.groupBy(courseCategoriesTable.id, courseCategoriesTable.name)
			.as('sq2');

		const res = await db
			.select({
				courseName: coursesTable.name,
				categoryId: sq2.categoryId,
			})
			.from(coursesTable)
			.leftJoin(sq2, eq(coursesTable.categoryId, sq2.categoryId))
			.orderBy(coursesTable.name)
			.all();

		expect(res).toStrictEqual([
			{ courseName: 'Design', categoryId: 1 },
			{ courseName: 'Development', categoryId: 2 },
			{ courseName: 'IT & Software', categoryId: 3 },
			{ courseName: 'Marketing', categoryId: 4 },
		]);
	});

	test('with ... select', async () => {
		await db.insert(orders).values([
			{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
			{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
			{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
			{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
			{ region: 'US', product: 'A', amount: 30, quantity: 3 },
			{ region: 'US', product: 'A', amount: 40, quantity: 4 },
			{ region: 'US', product: 'B', amount: 40, quantity: 4 },
			{ region: 'US', product: 'B', amount: 50, quantity: 5 },
		]).run();

		const regionalSales = await db
			.$with('regional_sales')
			.as(
				db
					.select({
						region: orders.region,
						totalSales: sql<bigint>`sum(${orders.amount})`.mapWith(Number).as('total_sales'),
					})
					.from(orders)
					.groupBy(orders.region),
			);

		const topRegions = await db
			.$with('top_regions')
			.as(
				db
					.select({
						region: regionalSales.region,
					})
					.from(regionalSales)
					.where(
						gt(
							regionalSales.totalSales,
							db.select({ sales: sql`sum(${regionalSales.totalSales})/10` }).from(regionalSales),
						),
					),
			);

		const result = await db
			.with(regionalSales, topRegions)
			.select({
				region: orders.region,
				product: orders.product,
				productUnits: sql<number>`cast(sum(${orders.quantity}) as int)`.mapWith(Number),
				productSales: sql<number>`cast(sum(${orders.amount}) as int)`.mapWith(Number),
			})
			.from(orders)
			.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
			.groupBy(orders.region, orders.product)
			.orderBy(orders.region, orders.product)
			.all();

		expect(result).toStrictEqual([
			{
				region: 'Europe',
				product: 'A',
				productUnits: 3,
				productSales: 30,
			},
			{
				region: 'Europe',
				product: 'B',
				productUnits: 5,
				productSales: 50,
			},
			{
				region: 'US',
				product: 'A',
				productUnits: 7,
				productSales: 70,
			},
			{
				region: 'US',
				product: 'B',
				productUnits: 9,
				productSales: 90,
			},
		]);
	});

	test('with ... update', async () => {
		const products = sqliteTable('products', {
			id: integer('id').primaryKey(),
			price: numeric('price').notNull(),
			cheap: integer('cheap', { mode: 'boolean' }).notNull().default(false),
		});

		await db.run(sql`drop table if exists ${products}`);
		await db.run(sql`
			create table ${products} (
				id integer primary key,
				price numeric not null,
				cheap integer not null default 0
			)
		`);

		await db.insert(products).values([
			{ price: '10.99' },
			{ price: '25.85' },
			{ price: '32.99' },
			{ price: '2.50' },
			{ price: '4.59' },
		]);

		const averagePrice = db
			.$with('average_price')
			.as(
				db
					.select({
						value: sql`avg(${products.price})`.as('value'),
					})
					.from(products),
			);

		const result = await db
			.with(averagePrice)
			.update(products)
			.set({
				cheap: true,
			})
			.where(lt(products.price, sql`(select * from ${averagePrice})`))
			.returning({
				id: products.id,
			});

		expect(result).toStrictEqual([
			{ id: 1 },
			{ id: 4 },
			{ id: 5 },
		]);
	});

	test('with ... insert', async () => {
		const users = sqliteTable('users', {
			username: text('username').notNull(),
			admin: integer('admin', { mode: 'boolean' }).notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await db.run(sql`create table ${users} (username text not null, admin integer not null default 0)`);

		const userCount = db
			.$with('user_count')
			.as(
				db
					.select({
						value: sql`count(*)`.as('value'),
					})
					.from(users),
			);

		const result = await db
			.with(userCount)
			.insert(users)
			.values([
				{ username: 'user1', admin: sql`((select * from ${userCount}) = 0)` },
			])
			.returning({
				admin: users.admin,
			});

		expect(result).toStrictEqual([{ admin: true }]);
	});

	test('with ... delete', async () => {
		await db.insert(orders).values([
			{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
			{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
			{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
			{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
			{ region: 'US', product: 'A', amount: 30, quantity: 3 },
			{ region: 'US', product: 'A', amount: 40, quantity: 4 },
			{ region: 'US', product: 'B', amount: 40, quantity: 4 },
			{ region: 'US', product: 'B', amount: 50, quantity: 5 },
		]);

		const averageAmount = db
			.$with('average_amount')
			.as(
				db
					.select({
						value: sql`avg(${orders.amount})`.as('value'),
					})
					.from(orders),
			);

		const result = await db
			.with(averageAmount)
			.delete(orders)
			.where(gt(orders.amount, sql`(select * from ${averageAmount})`))
			.returning({
				id: orders.id,
			});

		expect(result).toStrictEqual([
			{ id: 6 },
			{ id: 7 },
			{ id: 8 },
		]);
	});

	test('select from subquery sql', async () => {
		await db.insert(users2Table).values([{ name: 'John' }, { name: 'Jane' }]).run();

		const sq = db
			.select({ name: sql<string>`${users2Table.name} || ' modified'`.as('name') })
			.from(users2Table)
			.as('sq');

		const res = await db.select({ name: sq.name }).from(sq).all();

		expect(res).toStrictEqual([{ name: 'John modified' }, { name: 'Jane modified' }]);
	});

	test('select a field without joining its table', () => {
		expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare()).toThrowError();
	});

	test('select all fields from subquery without alias', () => {
		const sq = db.$with('sq').as(db.select({ name: sql<string>`upper(${users2Table.name})` }).from(users2Table));

		expect(() => db.select().from(sq).prepare()).toThrowError();
	});

	test('select count()', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]).run();

		const res = await db.select({ count: sql`count(*)`.mapWith(Number) }).from(usersTable).all();

		expect(res).toStrictEqual([{ count: 2 }]);
	});

	test('having', async () => {
		await db.insert(citiesTable).values([{ name: 'London' }, { name: 'Paris' }, { name: 'New York' }]).run();

		await db.insert(users2Table).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 1 },
			{ name: 'Jack', cityId: 2 },
		]).run();

		const result = await db
			.select({
				id: citiesTable.id,
				name: sql<string>`upper(${citiesTable.name})`.as('upper_name'),
				usersCount: sql<number>`count(${users2Table.id})`.mapWith(Number).as('users_count'),
			})
			.from(citiesTable)
			.leftJoin(users2Table, eq(users2Table.cityId, citiesTable.id))
			.where(({ name }) => sql`length(${name}) >= 3`)
			.groupBy(citiesTable.id)
			.having(({ usersCount }) => sql`${usersCount} > 0`)
			.orderBy(({ name }) => name)
			.all();

		expect(result).toStrictEqual([
			{
				id: 1,
				name: 'LONDON',
				usersCount: 2,
			},
			{
				id: 2,
				name: 'PARIS',
				usersCount: 1,
			},
		]);
	});

	test('view', async () => {
		const newYorkers1 = sqliteView('new_yorkers')
			.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

		const newYorkers2 = sqliteView('new_yorkers', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
			cityId: integer('city_id').notNull(),
		}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

		const newYorkers3 = sqliteView('new_yorkers', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
			cityId: integer('city_id').notNull(),
		}).existing();

		await db.run(sql`create view if not exists new_yorkers as ${getViewConfig(newYorkers1).query}`);

		await db.insert(citiesTable).values([{ name: 'New York' }, { name: 'Paris' }]).run();

		await db.insert(users2Table).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 1 },
			{ name: 'Jack', cityId: 2 },
		]).run();

		{
			const result = await db.select().from(newYorkers1).all();
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers2).all();
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers3).all();
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select({ name: newYorkers1.name }).from(newYorkers1).all();
			expect(result).toStrictEqual([
				{ name: 'John' },
				{ name: 'Jane' },
			]);
		}

		await db.run(sql`drop view ${newYorkers1}`);
	});

	test('insert null timestamp', async () => {
		const test = sqliteTable('test', {
			t: integer('t', { mode: 'timestamp' }),
		});

		await db.run(sql`create table ${test} (t timestamp)`);

		await db.insert(test).values({ t: null }).run();
		const res = await db.select().from(test).all();
		expect(res).toStrictEqual([{ t: null }]);

		await db.run(sql`drop table ${test}`);
	});

	test('select from raw sql', async () => {
		const result = await db.select({
			id: sql<number>`id`.mapWith(Number),
			name: sql<string>`name`,
		}).from(sql`(select 1 as id, 'John' as name) as users`).all();

		Expect<Equal<{ id: number; name: string }[], typeof result>>;

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
		]);
	});

	test('select from raw sql with joins', async () => {
		const result = await db
			.select({
				id: sql<number>`users.id`.mapWith(Number),
				name: sql<string>`users.name`.as('userName'),
				userCity: sql<string>`users.city`,
				cityName: sql<string>`cities.name`.as('cityName'),
			})
			.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
			.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, sql`cities.id = users.id`)
			.all();

		Expect<Equal<{ id: number; name: string; userCity: string; cityName: string }[], typeof result>>;

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', userCity: 'New York', cityName: 'Paris' },
		]);
	});

	test('join on aliased sql from select', async () => {
		const result = await db
			.select({
				userId: sql<number>`users.id`.mapWith(Number).as('userId'),
				name: sql<string>`users.name`.as('userName'),
				userCity: sql<string>`users.city`,
				cityId: sql<number>`cities.id`.mapWith(Number).as('cityId'),
				cityName: sql<string>`cities.name`.as('cityName'),
			})
			.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
			.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, (cols) => eq(cols.cityId, cols.userId))
			.all();

		Expect<
			Equal<{ userId: number; name: string; userCity: string; cityId: number; cityName: string }[], typeof result>
		>;

		expect(result).toStrictEqual([
			{ userId: 1, name: 'John', userCity: 'New York', cityId: 1, cityName: 'Paris' },
		]);
	});

	test('join on aliased sql from with clause', async () => {
		const users = db.$with('users').as(
			db.select({
				id: sql<number>`id`.mapWith(Number).as('userId'),
				name: sql<string>`name`.as('userName'),
				city: sql<string>`city`.as('city'),
			}).from(
				sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
			),
		);

		const cities = db.$with('cities').as(
			db.select({
				id: sql<number>`id`.mapWith(Number).as('cityId'),
				name: sql<string>`name`.as('cityName'),
			}).from(
				sql`(select 1 as id, 'Paris' as name) as cities`,
			),
		);

		const result = await db
			.with(users, cities)
			.select({
				userId: users.id,
				name: users.name,
				userCity: users.city,
				cityId: cities.id,
				cityName: cities.name,
			})
			.from(users)
			.leftJoin(cities, (cols) => eq(cols.cityId, cols.userId))
			.all();

		Expect<
			Equal<
				{ userId: number; name: string; userCity: string; cityId: number | null; cityName: string | null }[],
				typeof result
			>
		>;

		expect(result).toStrictEqual([
			{ userId: 1, name: 'John', userCity: 'New York', cityId: 1, cityName: 'Paris' },
		]);
	});

	test('prefixed table', async () => {
		const sqliteTable = sqliteTableCreator((name) => `myprefix_${name}`);

		const users = sqliteTable('test_prefixed_table_with_unique_name', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table myprefix_test_prefixed_table_with_unique_name (id integer not null primary key, name text not null)`,
		);

		await db.insert(users).values({ id: 1, name: 'John' }).run();

		const result = await db.select().from(users).all();

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);

		await db.run(sql`drop table ${users}`);
	});

	test('orderBy with aliased column', () => {
		const query = db.select({
			test: sql`something`.as('test'),
		}).from(users2Table).orderBy((fields) => fields.test).toSQL();

		expect(query.sql).toStrictEqual('select something as "test" from "users2" order by "test"');
	});

	test('transaction', async () => {
		const users = sqliteTable('users_transactions', {
			id: integer('id').primaryKey(),
			balance: integer('balance').notNull(),
		});
		const products = sqliteTable('products_transactions', {
			id: integer('id').primaryKey(),
			price: integer('price').notNull(),
			stock: integer('stock').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await db.run(sql`drop table if exists ${products}`);

		await db.run(sql`create table users_transactions (id integer not null primary key, balance integer not null)`);
		await db.run(
			sql`create table products_transactions (id integer not null primary key, price integer not null, stock integer not null)`,
		);

		const user = await db.insert(users).values({ balance: 100 }).returning().get();
		const product = await db.insert(products).values({ price: 10, stock: 10 }).returning().get();

		await db.transaction(async (tx) => {
			await tx.update(users).set({ balance: user.balance - product.price }).where(eq(users.id, user.id)).run();
			await tx.update(products).set({ stock: product.stock - 1 }).where(eq(products.id, product.id)).run();
		});

		const result = await db.select().from(users).all();

		expect(result).toStrictEqual([{ id: 1, balance: 90 }]);

		await db.run(sql`drop table ${users}`);
		await db.run(sql`drop table ${products}`);
	});

	test('transaction rollback', async () => {
		const users = sqliteTable('users_transactions_rollback', {
			id: integer('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table users_transactions_rollback (id integer not null primary key, balance integer not null)`,
		);
		await expect((async () => {
			await db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 100 }).run();
				tx.rollback();
			});
		})()).rejects.toThrowError(TransactionRollbackError);

		const result = await db.select().from(users).all();

		expect(result).toStrictEqual([]);

		await db.run(sql`drop table ${users}`);
	});

	test('nested transaction', async () => {
		const users = sqliteTable('users_nested_transactions', {
			id: integer('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table users_nested_transactions (id integer not null primary key, balance integer not null)`,
		);

		await db.transaction(async (tx) => {
			await tx.insert(users).values({ balance: 100 }).run();

			await tx.transaction(async (tx) => {
				await tx.update(users).set({ balance: 200 }).run();
			});
		});

		const result = await db.select().from(users).all();

		expect(result).toStrictEqual([{ id: 1, balance: 200 }]);

		await db.run(sql`drop table ${users}`);
	});

	test('nested transaction rollback', async () => {
		const users = sqliteTable('users_nested_transactions_rollback', {
			id: integer('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table users_nested_transactions_rollback (id integer not null primary key, balance integer not null)`,
		);

		await db.transaction(async (tx) => {
			await tx.insert(users).values({ balance: 100 }).run();

			await expect((async () => {
				await tx.transaction(async (tx) => {
					await tx.update(users).set({ balance: 200 }).run();
					tx.rollback();
				});
			})()).rejects.toThrowError(TransactionRollbackError);
		});

		const result = await db.select().from(users).all();

		expect(result).toStrictEqual([{ id: 1, balance: 100 }]);

		await db.run(sql`drop table ${users}`);
	});

	test('join subquery with join', async () => {
		const internalStaff = sqliteTable('internal_staff', {
			userId: integer('user_id').notNull(),
		});

		const customUser = sqliteTable('custom_user', {
			id: integer('id').notNull(),
		});

		const ticket = sqliteTable('ticket', {
			staffId: integer('staff_id').notNull(),
		});

		await db.run(sql`drop table if exists ${internalStaff}`);
		await db.run(sql`drop table if exists ${customUser}`);
		await db.run(sql`drop table if exists ${ticket}`);

		await db.run(sql`create table internal_staff (user_id integer not null)`);
		await db.run(sql`create table custom_user (id integer not null)`);
		await db.run(sql`create table ticket (staff_id integer not null)`);

		await db.insert(internalStaff).values({ userId: 1 }).run();
		await db.insert(customUser).values({ id: 1 }).run();
		await db.insert(ticket).values({ staffId: 1 }).run();

		const subq = await db
			.select()
			.from(internalStaff)
			.leftJoin(customUser, eq(internalStaff.userId, customUser.id))
			.as('internal_staff');

		const mainQuery = await db
			.select()
			.from(ticket)
			.leftJoin(subq, eq(subq.internal_staff.userId, ticket.staffId))
			.all();

		expect(mainQuery).toStrictEqual([{
			ticket: { staffId: 1 },
			internal_staff: {
				internal_staff: { userId: 1 },
				custom_user: { id: 1 },
			},
		}]);

		await db.run(sql`drop table ${internalStaff}`);
		await db.run(sql`drop table ${customUser}`);
		await db.run(sql`drop table ${ticket}`);
	});

	test('join view as subquery', async () => {
		const users = sqliteTable('users_join_view', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
			cityId: integer('city_id').notNull(),
		});

		const newYorkers = sqliteView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

		await db.run(sql`drop table if exists ${users}`);
		await db.run(sql`drop view if exists ${newYorkers}`);

		await db.run(
			sql`create table ${users} (id integer not null primary key, name text not null, city_id integer not null)`,
		);
		await db.run(sql`create view if not exists ${newYorkers} as ${getViewConfig(newYorkers).query}`);

		db.insert(users).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 2 },
			{ name: 'Jack', cityId: 1 },
			{ name: 'Jill', cityId: 2 },
		]).run();

		const sq = db.select().from(newYorkers).as('new_yorkers_sq');

		const result = await db.select().from(users).leftJoin(sq, eq(users.id, sq.id)).all();

		expect(result).toStrictEqual([
			{
				users_join_view: { id: 1, name: 'John', cityId: 1 },
				new_yorkers_sq: { id: 1, name: 'John', cityId: 1 },
			},
			{
				users_join_view: { id: 2, name: 'Jane', cityId: 2 },
				new_yorkers_sq: null,
			},
			{
				users_join_view: { id: 3, name: 'Jack', cityId: 1 },
				new_yorkers_sq: { id: 3, name: 'Jack', cityId: 1 },
			},
			{
				users_join_view: { id: 4, name: 'Jill', cityId: 2 },
				new_yorkers_sq: null,
			},
		]);

		await db.run(sql`drop view ${newYorkers}`);
		await db.run(sql`drop table ${users}`);
	});

	test('insert with onConflict do nothing', async () => {
		await db.insert(usersTable).values({ id: 1, name: 'John' }).run();

		await db
			.insert(usersTable)
			.values({ id: 1, name: 'John' })
			.onConflictDoNothing()
			.run();

		const res = await db
			.select({ id: usersTable.id, name: usersTable.name })
			.from(usersTable)
			.where(eq(usersTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('insert with onConflict do nothing using composite pk', async () => {
		await db
			.insert(pkExampleTable)
			.values({ id: 1, name: 'John', email: 'john@example.com' })
			.run();

		await db
			.insert(pkExampleTable)
			.values({ id: 1, name: 'John', email: 'john1@example.com' })
			.onConflictDoNothing()
			.run();

		const res = await db
			.select({ id: pkExampleTable.id, name: pkExampleTable.name, email: pkExampleTable.email })
			.from(pkExampleTable)
			.where(eq(pkExampleTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john@example.com' }]);
	});

	test('insert with onConflict do nothing using target', async () => {
		await db.insert(usersTable).values({ id: 1, name: 'John' }).run();

		await db
			.insert(usersTable)
			.values({ id: 1, name: 'John' })
			.onConflictDoNothing({ target: usersTable.id })
			.run();

		const res = await db
			.select({ id: usersTable.id, name: usersTable.name })
			.from(usersTable)
			.where(eq(usersTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('insert with onConflict do nothing using composite pk as target', async () => {
		await db
			.insert(pkExampleTable)
			.values({ id: 1, name: 'John', email: 'john@example.com' })
			.run();

		await db
			.insert(pkExampleTable)
			.values({ id: 1, name: 'John', email: 'john1@example.com' })
			.onConflictDoNothing({ target: [pkExampleTable.id, pkExampleTable.name] })
			.run();

		const res = await db
			.select({ id: pkExampleTable.id, name: pkExampleTable.name, email: pkExampleTable.email })
			.from(pkExampleTable)
			.where(eq(pkExampleTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john@example.com' }]);
	});

	test('insert with onConflict do update', async () => {
		await db.insert(usersTable).values({ id: 1, name: 'John' }).run();

		await db
			.insert(usersTable)
			.values({ id: 1, name: 'John' })
			.onConflictDoUpdate({ target: usersTable.id, set: { name: 'John1' } })
			.run();

		const res = await db
			.select({ id: usersTable.id, name: usersTable.name })
			.from(usersTable)
			.where(eq(usersTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John1' }]);
	});

	test('insert with onConflict do update where', async () => {
		await db
			.insert(usersTable)
			.values([{ id: 1, name: 'John', verified: false }])
			.run();

		await db
			.insert(usersTable)
			.values({ id: 1, name: 'John1', verified: true })
			.onConflictDoUpdate({
				target: usersTable.id,
				set: { name: 'John1', verified: true },
				where: eq(usersTable.verified, false),
			})
			.run();

		const res = await db
			.select({ id: usersTable.id, name: usersTable.name, verified: usersTable.verified })
			.from(usersTable)
			.where(eq(usersTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John1', verified: true }]);
	});

	test('insert with onConflict do update using composite pk', async () => {
		await db.insert(pkExampleTable).values({ id: 1, name: 'John', email: 'john@example.com' }).run();

		await db
			.insert(pkExampleTable)
			.values({ id: 1, name: 'John', email: 'john@example.com' })
			.onConflictDoUpdate({ target: [pkExampleTable.id, pkExampleTable.name], set: { email: 'john1@example.com' } })
			.run();

		const res = await db
			.select({ id: pkExampleTable.id, name: pkExampleTable.name, email: pkExampleTable.email })
			.from(pkExampleTable)
			.where(eq(pkExampleTable.id, 1))
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john1@example.com' }]);
	});

	test('insert with onConflict chained (.update -> .nothing)', async () => {
		await db.insert(conflictChainExampleTable).values([{ id: 1, name: 'John', email: 'john@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]).run();

		await db
			.insert(conflictChainExampleTable)
			.values([{ id: 1, name: 'John', email: 'john@example.com' }, {
				id: 2,
				name: 'Anthony',
				email: 'idthief@example.com',
			}])
			.onConflictDoUpdate({
				target: [conflictChainExampleTable.id, conflictChainExampleTable.name],
				set: { email: 'john1@example.com' },
			})
			.onConflictDoNothing({ target: conflictChainExampleTable.id })
			.run();

		const res = await db
			.select({
				id: conflictChainExampleTable.id,
				name: conflictChainExampleTable.name,
				email: conflictChainExampleTable.email,
			})
			.from(conflictChainExampleTable)
			.orderBy(conflictChainExampleTable.id)
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john1@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]);
	});

	test('insert with onConflict chained (.nothing -> .update)', async () => {
		await db.insert(conflictChainExampleTable).values([{ id: 1, name: 'John', email: 'john@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]).run();

		await db
			.insert(conflictChainExampleTable)
			.values([{ id: 1, name: 'John', email: 'john@example.com' }, {
				id: 2,
				name: 'Anthony',
				email: 'idthief@example.com',
			}])
			.onConflictDoUpdate({
				target: [conflictChainExampleTable.id, conflictChainExampleTable.name],
				set: { email: 'john1@example.com' },
			})
			.onConflictDoNothing({ target: conflictChainExampleTable.id })
			.run();

		const res = await db
			.select({
				id: conflictChainExampleTable.id,
				name: conflictChainExampleTable.name,
				email: conflictChainExampleTable.email,
			})
			.from(conflictChainExampleTable)
			.orderBy(conflictChainExampleTable.id)
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john1@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]);
	});

	test('insert with onConflict chained (.update -> .update)', async () => {
		await db.insert(conflictChainExampleTable).values([{ id: 1, name: 'John', email: 'john@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]).run();

		await db
			.insert(conflictChainExampleTable)
			.values([{ id: 1, name: 'John', email: 'john@example.com' }, {
				id: 2,
				name: 'Anthony',
				email: 'idthief@example.com',
			}])
			.onConflictDoUpdate({
				target: [conflictChainExampleTable.id, conflictChainExampleTable.name],
				set: { email: 'john1@example.com' },
			})
			.onConflictDoUpdate({ target: conflictChainExampleTable.id, set: { email: 'john2@example.com' } })
			.run();

		const res = await db
			.select({
				id: conflictChainExampleTable.id,
				name: conflictChainExampleTable.name,
				email: conflictChainExampleTable.email,
			})
			.from(conflictChainExampleTable)
			.orderBy(conflictChainExampleTable.id)
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john1@example.com' }, {
			id: 2,
			name: 'John Second',
			email: 'john2@example.com',
		}]);
	});

	test('insert with onConflict chained (.nothing -> .nothing)', async () => {
		await db.insert(conflictChainExampleTable).values([{ id: 1, name: 'John', email: 'john@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]).run();

		await db
			.insert(conflictChainExampleTable)
			.values([{ id: 1, name: 'John', email: 'john@example.com' }, {
				id: 2,
				name: 'Anthony',
				email: 'idthief@example.com',
			}])
			.onConflictDoNothing({
				target: [conflictChainExampleTable.id, conflictChainExampleTable.name],
			})
			.onConflictDoNothing({ target: conflictChainExampleTable.id })
			.run();

		const res = await db
			.select({
				id: conflictChainExampleTable.id,
				name: conflictChainExampleTable.name,
				email: conflictChainExampleTable.email,
			})
			.from(conflictChainExampleTable)
			.orderBy(conflictChainExampleTable.id)
			.all();

		expect(res).toStrictEqual([{ id: 1, name: 'John', email: 'john@example.com' }, {
			id: 2,
			name: 'John Second',
			email: '2john@example.com',
		}]);
	});

	test('insert undefined', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		await expect((async () => {
			await db.insert(users).values({ name: undefined }).run();
		})()).resolves.toStrictEqual(undefined);

		await db.run(sql`drop table ${users}`);
	});

	test('update undefined', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		await db.run(sql`drop table if exists ${users}`);

		await db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		await expect((async () => {
			await db.update(users).set({ name: undefined }).run();
		})()).rejects.toThrowError();
		await expect((async () => {
			await db.update(users).set({ id: 1, name: undefined }).run();
		})()).resolves.toStrictEqual(undefined);

		await db.run(sql`drop table ${users}`);
	});

	test('async api - CRUD', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		db.run(sql`drop table if exists ${users}`);

		db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		await db.insert(users).values({ id: 1, name: 'John' });

		const res = await db.select().from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);

		await db.update(users).set({ name: 'John1' }).where(eq(users.id, 1));

		const res1 = await db.select().from(users);

		expect(res1).toStrictEqual([{ id: 1, name: 'John1' }]);

		await db.delete(users).where(eq(users.id, 1));

		const res2 = await db.select().from(users);

		expect(res2).toStrictEqual([]);

		await db.run(sql`drop table ${users}`);
	});

	test('async api - insert + select w/ prepare + async execute', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		db.run(sql`drop table if exists ${users}`);

		db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		const insertStmt = db.insert(users).values({ id: 1, name: 'John' }).prepare();
		await insertStmt.execute();

		const selectStmt = db.select().from(users).prepare();
		const res = await selectStmt.execute();

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);

		const updateStmt = db.update(users).set({ name: 'John1' }).where(eq(users.id, 1)).prepare();
		await updateStmt.execute();

		const res1 = await selectStmt.execute();

		expect(res1).toStrictEqual([{ id: 1, name: 'John1' }]);

		const deleteStmt = db.delete(users).where(eq(users.id, 1)).prepare();
		await deleteStmt.execute();

		const res2 = await selectStmt.execute();

		expect(res2).toStrictEqual([]);

		await db.run(sql`drop table ${users}`);
	});

	test('async api - insert + select w/ prepare + sync execute', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		db.run(sql`drop table if exists ${users}`);

		db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		const insertStmt = db.insert(users).values({ id: 1, name: 'John' }).prepare();
		await insertStmt.execute();

		const selectStmt = db.select().from(users).prepare();
		const res = await selectStmt.execute();

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);

		const updateStmt = db.update(users).set({ name: 'John1' }).where(eq(users.id, 1)).prepare();
		await updateStmt.execute();

		const res1 = await selectStmt.execute();

		expect(res1).toStrictEqual([{ id: 1, name: 'John1' }]);

		const deleteStmt = db.delete(users).where(eq(users.id, 1)).prepare();
		await deleteStmt.execute();

		const res2 = await selectStmt.execute();

		expect(res2).toStrictEqual([]);

		await db.run(sql`drop table ${users}`);
	});

	test('select + .get() for empty result', async () => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey(),
			name: text('name'),
		});

		db.run(sql`drop table if exists ${users}`);

		db.run(
			sql`create table ${users} (id integer primary key, name text)`,
		);

		const res = await db.select().from(users).where(eq(users.id, 1)).get();

		expect(res).toBeUndefined();

		await db.run(sql`drop table ${users}`);
	});

	test('set operations (union) from query builder with subquery', async () => {
		await setupSetOperationTest(db);

		const sq = db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).union(
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table),
			).orderBy(asc(sql`name`)).as('sq');

		const result = await db.select().from(sq).limit(5).offset(5);

		expect(result).toHaveLength(5);

		expect(result).toStrictEqual([
			{ id: 2, name: 'London' },
			{ id: 7, name: 'Mary' },
			{ id: 1, name: 'New York' },
			{ id: 4, name: 'Peter' },
			{ id: 8, name: 'Sally' },
		]);

		await expect((async () => {
			db
				.select({ name: citiesTable.name, id: citiesTable.id })
				.from(citiesTable).union(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table),
				).orderBy(asc(sql`name`));
		})()).rejects.toThrowError();
	});

	test('set operations (union) as function', async () => {
		await setupSetOperationTest(db);

		const result = await union(
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		).orderBy(asc(sql`name`));

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
			{ id: 1, name: 'New York' },
		]);

		await expect((async () => {
			union(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
			).orderBy(asc(sql`name`));
		})()).rejects.toThrowError();
	});

	test('set operations (union all) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).unionAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable),
			).orderBy(asc(citiesTable.id)).limit(5).offset(1);

		expect(result).toHaveLength(5);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
			{ id: 3, name: 'Tampa' },
		]);

		await expect((async () => {
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).unionAll(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable),
				).orderBy(asc(citiesTable.id)).limit(5).offset(1);
		})()).rejects.toThrowError();
	});

	test('set operations (union all) as function', async () => {
		await setupSetOperationTest(db);

		const result = await unionAll(
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		);

		expect(result).toHaveLength(3);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 1, name: 'John' },
			{ id: 1, name: 'John' },
		]);

		await expect((async () => {
			unionAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
			);
		})()).rejects.toThrowError();
	});

	test('set operations (intersect) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).intersect(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(gt(citiesTable.id, 1)),
			).orderBy(asc(sql`name`));

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
		]);

		await expect((async () => {
			db
				.select({ name: citiesTable.name, id: citiesTable.id })
				.from(citiesTable).intersect(
					db
						.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable).where(gt(citiesTable.id, 1)),
				).orderBy(asc(sql`name`));
		})()).rejects.toThrowError();
	});

	test('set operations (intersect) as function', async () => {
		await setupSetOperationTest(db);

		const result = await intersect(
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		);

		expect(result).toHaveLength(0);

		expect(result).toStrictEqual([]);

		await expect((async () => {
			intersect(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
			);
		})()).rejects.toThrowError();
	});

	test('set operations (except) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select()
			.from(citiesTable).except(
				db
					.select()
					.from(citiesTable).where(gt(citiesTable.id, 1)),
			);

		expect(result).toHaveLength(1);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
		]);

		await expect((async () => {
			db
				.select()
				.from(citiesTable).except(
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(citiesTable).where(gt(citiesTable.id, 1)),
				);
		})()).rejects.toThrowError();
	});

	test('set operations (except) as function', async () => {
		await setupSetOperationTest(db);

		const result = await except(
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable),
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		).orderBy(asc(sql`id`));

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
		]);

		await expect((async () => {
			except(
				db
					.select({ name: citiesTable.name, id: citiesTable.id })
					.from(citiesTable),
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
			).orderBy(asc(sql`id`));
		})()).rejects.toThrowError();
	});

	test('set operations (mixed) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select()
			.from(citiesTable).except(
				({ unionAll }) =>
					unionAll(
						db
							.select()
							.from(citiesTable).where(gt(citiesTable.id, 1)),
						db.select().from(citiesTable).where(eq(citiesTable.id, 2)),
					),
			);

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
		]);

		await expect((async () => {
			db
				.select()
				.from(citiesTable).except(
					({ unionAll }) =>
						unionAll(
							db
								.select()
								.from(citiesTable).where(gt(citiesTable.id, 1)),
							db.select({ name: citiesTable.name, id: citiesTable.id })
								.from(citiesTable).where(eq(citiesTable.id, 2)),
						),
				);
		})()).rejects.toThrowError();
	});

	test('set operations (mixed all) as function with subquery', async () => {
		await setupSetOperationTest(db);

		const sq = union(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			except(
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(gte(users2Table.id, 5)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 7)),
			),
			db
				.select().from(citiesTable).where(gt(citiesTable.id, 1)),
		).orderBy(asc(sql`id`)).as('sq');

		const result = await db.select().from(sq).limit(4).offset(1);

		expect(result).toHaveLength(4);

		expect(result).toStrictEqual([
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
			{ id: 5, name: 'Ben' },
			{ id: 6, name: 'Jill' },
		]);

		await expect((async () => {
			union(
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
				except(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(gte(users2Table.id, 5)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 7)),
				),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(citiesTable).where(gt(citiesTable.id, 1)),
			).orderBy(asc(sql`id`));
		})()).rejects.toThrowError();
	});

	test('define constraints as array', async (_ctx) => {
		const table = sqliteTable('name', {
			id: int(),
		}, (t) => [
			index('name').on(t.id),
			primaryKey({ columns: [t.id], name: 'custom' }),
		]);

		const { indexes, primaryKeys } = getTableConfig(table);

		expect(indexes.length).toStrictEqual(1);
		expect(primaryKeys.length).toStrictEqual(1);
	});

	test('define constraints as array inside third param', async (_ctx) => {
		const table = sqliteTable('name', {
			id: int(),
		}, (t) => [
			index('name').on(t.id),
			primaryKey({ columns: [t.id], name: 'custom' }),
		]);

		const { indexes, primaryKeys } = getTableConfig(table);

		expect(indexes.length).toStrictEqual(1);
		expect(primaryKeys.length).toStrictEqual(1);
	});

	test('aggregate function: count', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: count() }).from(table);
		const result2 = await db.select({ value: count(table.a) }).from(table);
		const result3 = await db.select({ value: countDistinct(table.name) }).from(table);

		expect(result1[0]?.value).toStrictEqual(7);
		expect(result2[0]?.value).toStrictEqual(5);
		expect(result3[0]?.value).toStrictEqual(6);
	});

	test('aggregate function: avg', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: avg(table.a) }).from(table);
		const result2 = await db.select({ value: avg(table.nullOnly) }).from(table);
		const result3 = await db.select({ value: avgDistinct(table.b) }).from(table);

		expect(result1[0]?.value).toStrictEqual('24');
		expect(result2[0]?.value).toBeNull();
		expect(result3[0]?.value).toStrictEqual('42.5');
	});

	test('aggregate function: sum', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: sum(table.b) }).from(table);
		const result2 = await db.select({ value: sum(table.nullOnly) }).from(table);
		const result3 = await db.select({ value: sumDistinct(table.b) }).from(table);

		expect(result1[0]?.value).toStrictEqual('200');
		expect(result2[0]?.value).toBeNull();
		expect(result3[0]?.value).toStrictEqual('170');
	});

	test('aggregate function: max', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: max(table.b) }).from(table);
		const result2 = await db.select({ value: max(table.nullOnly) }).from(table);

		expect(result1[0]?.value).toStrictEqual(90);
		expect(result2[0]?.value).toBeNull();
	});

	test('aggregate function: min', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: min(table.b) }).from(table);
		const result2 = await db.select({ value: min(table.nullOnly) }).from(table);

		expect(result1[0]?.value).toStrictEqual(10);
		expect(result2[0]?.value).toBeNull();
	});

	test('test $onUpdateFn and $onUpdate works as $default', async () => {
		await db.run(sql`drop table if exists ${usersOnUpdate}`);

		await db.run(
			sql`
				create table ${usersOnUpdate} (
				id integer primary key autoincrement,
				name text not null,
				update_counter integer default 1 not null,
				updated_at integer,
				always_null text
				)
			`,
		);

		await db.insert(usersOnUpdate).values([
			{ name: 'John' },
			{ name: 'Jane' },
			{ name: 'Jack' },
			{ name: 'Jill' },
		]);
		const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

		const justDates = await db.select({ updatedAt }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

		const response = await db.select({ ...rest }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

		expect(response).toStrictEqual([
			{ name: 'John', id: 1, updateCounter: 1, alwaysNull: null },
			{ name: 'Jane', id: 2, updateCounter: 1, alwaysNull: null },
			{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
			{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
		]);
		const msDelay = 250;

		for (const eachUser of justDates) {
			expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
		}
	});

	test('test $onUpdateFn and $onUpdate works updating', async () => {
		await db.run(sql`drop table if exists ${usersOnUpdate}`);

		await db.run(
			sql`
				create table ${usersOnUpdate} (
				id integer primary key autoincrement,
				name text not null,
				update_counter integer default 1,
				updated_at integer,
				always_null text
				)
			`,
		);

		await db.insert(usersOnUpdate).values([
			{ name: 'John', alwaysNull: 'this will be null after updating' },
			{ name: 'Jane' },
			{ name: 'Jack' },
			{ name: 'Jill' },
		]);
		const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

		await db.update(usersOnUpdate).set({ name: 'Angel' }).where(eq(usersOnUpdate.id, 1));
		await db.update(usersOnUpdate).set({ updateCounter: null }).where(eq(usersOnUpdate.id, 2));

		const justDates = await db.select({ updatedAt }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

		const response = await db.select({ ...rest }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

		expect(response).toStrictEqual([
			{ name: 'Angel', id: 1, updateCounter: 2, alwaysNull: null },
			{ name: 'Jane', id: 2, updateCounter: null, alwaysNull: null },
			{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
			{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
		]);
		const msDelay = 250;

		for (const eachUser of justDates) {
			expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
		}
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5780
	test('$onUpdateFn called only when needed', async () => {
		let counter = 0;
		const table = sqliteTable('on_update_call_test', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
			inc: integer('inc').$onUpdateFn(() => counter++),
		});

		await db.run(sql`drop table if exists ${table}`);
		await db.run(sql`create table ${table} (
			id integer primary key,
			name text not null,
			inc integer
		)`);

		let res = await db.insert(table).values({ id: 1, name: 'First', inc: 0 }).returning();
		expect(counter).toStrictEqual(0);
		expect(res).toStrictEqual([{ id: 1, name: 'First', inc: 0 }]);

		res = await db.update(table).set({ name: 'Second', inc: null }).returning();
		expect(counter).toStrictEqual(0);
		expect(res).toStrictEqual([{ id: 1, name: 'Second', inc: null }]);

		res = await db.update(table).set({ name: 'Third', inc: 10 }).returning();
		expect(counter).toStrictEqual(0);
		expect(res).toStrictEqual([{ id: 1, name: 'Third', inc: 10 }]);

		res = await db.update(table).set({ name: 'Fourth' }).returning();
		expect(counter).toStrictEqual(1);
		expect(res).toStrictEqual([{ id: 1, name: 'Fourth', inc: 0 }]);

		res = await db.update(table).set({ name: 'Fifth' }).returning();
		expect(counter).toStrictEqual(2);
		expect(res).toStrictEqual([{ id: 1, name: 'Fifth', inc: 1 }]);

		res = await db.insert(table).values({ id: 2, name: 'Second' }).returning();
		expect(counter).toStrictEqual(3);
		expect(res).toStrictEqual([{ id: 2, name: 'Second', inc: 2 }]);
	});

	test('$count separate', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable);

		await db.run(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual(4);
	});

	test('$count embedded', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.select({
			count: db.$count(countTestTable),
		}).from(countTestTable);

		await db.run(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual([
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
		]);
	});

	test('$count separate reuse', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = db.$count(countTestTable);

		const count1 = await count;

		await db.insert(countTestTable).values({ id: 5, name: 'fifth' });

		const count2 = await count;

		await db.insert(countTestTable).values({ id: 6, name: 'sixth' });

		const count3 = await count;

		await db.run(sql`drop table ${countTestTable}`);

		expect(count1).toStrictEqual(4);
		expect(count2).toStrictEqual(5);
		expect(count3).toStrictEqual(6);
	});

	test('$count embedded reuse', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = db.select({
			count: db.$count(countTestTable),
		}).from(countTestTable);

		const count1 = await count;

		await db.insert(countTestTable).values({ id: 5, name: 'fifth' });

		const count2 = await count;

		await db.insert(countTestTable).values({ id: 6, name: 'sixth' });

		const count3 = await count;

		await db.run(sql`drop table ${countTestTable}`);

		expect(count1).toStrictEqual([
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
		]);
		expect(count2).toStrictEqual([
			{ count: 5 },
			{ count: 5 },
			{ count: 5 },
			{ count: 5 },
			{ count: 5 },
		]);
		expect(count3).toStrictEqual([
			{ count: 6 },
			{ count: 6 },
			{ count: 6 },
			{ count: 6 },
			{ count: 6 },
			{ count: 6 },
		]);
	});

	test('$count separate with filters', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable, gt(countTestTable.id, 1));

		await db.run(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual(3);
	});

	test('$count embedded with filters', async () => {
		const countTestTable = sqliteTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${countTestTable}`);
		await db.run(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.select({
			count: db.$count(countTestTable, gt(countTestTable.id, 1)),
		}).from(countTestTable);

		await db.run(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual([
			{ count: 3 },
			{ count: 3 },
			{ count: 3 },
			{ count: 3 },
		]);
	});

	test('update with limit and order by', async () => {
		await db.insert(usersTable).values([
			{ name: 'Barry', verified: false },
			{ name: 'Alan', verified: false },
			{ name: 'Carl', verified: false },
		]);

		await db.update(usersTable).set({ verified: true }).limit(2).orderBy(asc(usersTable.name));

		const result = await db.select({ name: usersTable.name, verified: usersTable.verified }).from(usersTable).orderBy(
			asc(usersTable.name),
		);

		expect(result).toStrictEqual([
			{ name: 'Alan', verified: true },
			{ name: 'Barry', verified: true },
			{ name: 'Carl', verified: false },
		]);
	});

	test('delete with limit and order by', async () => {
		await db.insert(usersTable).values([
			{ name: 'Barry', verified: false },
			{ name: 'Alan', verified: false },
			{ name: 'Carl', verified: false },
		]);

		await db.delete(usersTable).where(eq(usersTable.verified, false)).limit(1).orderBy(asc(usersTable.name));

		const result = await db.select({ name: usersTable.name, verified: usersTable.verified }).from(usersTable).orderBy(
			asc(usersTable.name),
		);
		expect(result).toStrictEqual([
			{ name: 'Barry', verified: false },
			{ name: 'Carl', verified: false },
		]);
	});

	test('cross join', async () => {
		await db
			.insert(usersTable)
			.values([
				{ name: 'John' },
				{ name: 'Jane' },
			]);

		await db
			.insert(citiesTable)
			.values([
				{ name: 'Seattle' },
				{ name: 'New York City' },
			]);

		const result = await db
			.select({
				user: usersTable.name,
				city: citiesTable.name,
			})
			.from(usersTable)
			.crossJoin(citiesTable)
			.orderBy(usersTable.name, citiesTable.name);

		expect(result).toStrictEqual([
			{ city: 'New York City', user: 'Jane' },
			{ city: 'Seattle', user: 'Jane' },
			{ city: 'New York City', user: 'John' },
			{ city: 'Seattle', user: 'John' },
		]);
	});

	test('RQB v2 simple find first - no rows', async () => {
		const result = await db.query.rqbUser.findFirst();

		expect(result).toStrictEqual(undefined);
	});

	test('RQB v2 simple find first - multiple rows', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		const result = await db.query.rqbUser.findFirst({
			orderBy: {
				id: 'desc',
			},
		});

		expect(result).toStrictEqual({
			id: 2,
			createdAt: date,
			name: 'Second',
		});
	});

	test('RQB v2 simple find first - with relation', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.insert(rqbPost).values([{
			id: 1,
			userId: 1,
			createdAt: date,
			content: null,
		}, {
			id: 2,
			userId: 1,
			createdAt: date,
			content: 'Has message this time',
		}]);

		const result = await db.query.rqbUser.findFirst({
			with: {
				posts: {
					orderBy: {
						id: 'asc',
					},
				},
			},
			orderBy: {
				id: 'asc',
			},
		});

		expect(result).toStrictEqual({
			id: 1,
			createdAt: date,
			name: 'First',
			posts: [{
				id: 1,
				userId: 1,
				createdAt: date,
				content: null,
			}, {
				id: 2,
				userId: 1,
				createdAt: date,
				content: 'Has message this time',
			}],
		});
	});

	test('RQB v2 simple find first - placeholders', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		const query = db.query.rqbUser.findFirst({
			where: {
				id: {
					eq: sql.placeholder('filter'),
				},
			},
			orderBy: {
				id: 'asc',
			},
		}).prepare();

		const result = await query.execute({
			filter: 2,
		});

		expect(result).toStrictEqual({
			id: 2,
			createdAt: date,
			name: 'Second',
		});
	});

	test('RQB v2 simple find many - no rows', async () => {
		const result = await db.query.rqbUser.findMany();

		expect(result).toStrictEqual([]);
	});

	test('RQB v2 simple find many - multiple rows', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		const result = await db.query.rqbUser.findMany({
			orderBy: {
				id: 'desc',
			},
		});

		expect(result).toStrictEqual([{
			id: 2,
			createdAt: date,
			name: 'Second',
		}, {
			id: 1,
			createdAt: date,
			name: 'First',
		}]);
	});

	test('RQB v2 simple find many - with relation', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.insert(rqbPost).values([{
			id: 1,
			userId: 1,
			createdAt: date,
			content: null,
		}, {
			id: 2,
			userId: 1,
			createdAt: date,
			content: 'Has message this time',
		}]);

		const result = await db.query.rqbPost.findMany({
			with: {
				author: true,
			},
			orderBy: {
				id: 'asc',
			},
		});

		expect(result).toStrictEqual([{
			id: 1,
			userId: 1,
			createdAt: date,
			content: null,
			author: {
				id: 1,
				createdAt: date,
				name: 'First',
			},
		}, {
			id: 2,
			userId: 1,
			createdAt: date,
			content: 'Has message this time',
			author: {
				id: 1,
				createdAt: date,
				name: 'First',
			},
		}]);
	});

	test('RQB v2 simple find many - placeholders', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		const query = db.query.rqbUser.findMany({
			where: {
				id: {
					eq: sql.placeholder('filter'),
				},
			},
			orderBy: {
				id: 'asc',
			},
		}).prepare();

		const result = await query.execute({
			filter: 2,
		});

		expect(result).toStrictEqual([{
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);
	});

	test('RQB v2 transaction find first - no rows', async () => {
		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findFirst();

			expect(result).toStrictEqual(undefined);
		});
	});

	test('RQB v2 transaction find first - multiple rows', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findFirst({
				orderBy: {
					id: 'desc',
				},
			});

			expect(result).toStrictEqual({
				id: 2,
				createdAt: date,
				name: 'Second',
			});
		});
	});

	test('RQB v2 transaction find first - with relation', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.insert(rqbPost).values([{
			id: 1,
			userId: 1,
			createdAt: date,
			content: null,
		}, {
			id: 2,
			userId: 1,
			createdAt: date,
			content: 'Has message this time',
		}]);

		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findFirst({
				with: {
					posts: {
						orderBy: {
							id: 'asc',
						},
					},
				},
				orderBy: {
					id: 'asc',
				},
			});

			expect(result).toStrictEqual({
				id: 1,
				createdAt: date,
				name: 'First',
				posts: [{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
				}],
			});
		});
	});

	test('RQB v2 transaction find first - placeholders', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.transaction(async (db) => {
			const query = db.query.rqbUser.findFirst({
				where: {
					id: {
						eq: sql.placeholder('filter'),
					},
				},
				orderBy: {
					id: 'asc',
				},
			}).prepare();

			const result = await query.execute({
				filter: 2,
			});

			expect(result).toStrictEqual({
				id: 2,
				createdAt: date,
				name: 'Second',
			});
		});
	});

	test('RQB v2 transaction find many - no rows', async () => {
		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findMany();

			expect(result).toStrictEqual([]);
		});
	});

	test('RQB v2 transaction find many - multiple rows', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findMany({
				orderBy: {
					id: 'desc',
				},
			});

			expect(result).toStrictEqual([{
				id: 2,
				createdAt: date,
				name: 'Second',
			}, {
				id: 1,
				createdAt: date,
				name: 'First',
			}]);
		});
	});

	test('RQB v2 transaction find many - with relation', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.insert(rqbPost).values([{
			id: 1,
			userId: 1,
			createdAt: date,
			content: null,
		}, {
			id: 2,
			userId: 1,
			createdAt: date,
			content: 'Has message this time',
		}]);

		await db.transaction(async (db) => {
			const result = await db.query.rqbPost.findMany({
				with: {
					author: true,
				},
				orderBy: {
					id: 'asc',
				},
			});

			expect(result).toStrictEqual([{
				id: 1,
				userId: 1,
				createdAt: date,
				content: null,
				author: {
					id: 1,
					createdAt: date,
					name: 'First',
				},
			}, {
				id: 2,
				userId: 1,
				createdAt: date,
				content: 'Has message this time',
				author: {
					id: 1,
					createdAt: date,
					name: 'First',
				},
			}]);
		});
	});

	test('RQB v2 transaction find many - placeholders', async () => {
		const date = new Date(120000);

		await db.insert(rqbUser).values([{
			id: 1,
			createdAt: date,
			name: 'First',
		}, {
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);

		await db.transaction(async (db) => {
			const query = db.query.rqbUser.findMany({
				where: {
					id: {
						eq: sql.placeholder('filter'),
					},
				},
				orderBy: {
					id: 'asc',
				},
			}).prepare();

			const result = await query.execute({
				filter: 2,
			});

			expect(result).toStrictEqual([{
				id: 2,
				createdAt: date,
				name: 'Second',
			}]);
		});
	});

	test('limit 0', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db
			.select()
			.from(usersTable)
			.limit(0);

		expect(users).toStrictEqual([]);
	});

	test('limit -1', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db
			.select()
			.from(usersTable)
			.limit(-1);

		expect(users.length).toBeGreaterThan(0);
	});

	test('all types', async () => {
		const allTypesTable = makeAllTypes('all_types');
		await db.run(sql.raw(dropAllTypes('all_types')));
		await db.run(sql.raw(createAllTypes('all_types')));

		await db.insert(allTypesTable).values(allTypesInput);

		const rawRes = await db.select().from(allTypesTable);

		expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
		expect(rawRes).toStrictEqual([allTypesData]);

		await assertAllTypesUnions(db as any, allTypesTable);
		await assertAllTypesBounds(db as any);
		await assertAllTypesTemporalBounds(db as any);
	});

	test('all types ~json~', async () => {
		const table = sqliteTable('all_types_json', {
			id: integer('id').primaryKey(),
			jsonText: text('jsonText', { mode: 'json' }),
			jsonBlob: blob('jsonBlob', { mode: 'json' }),
		});
		await db.run(sql`drop table if exists ${table}`);
		await db.run(sql`create table ${table} (id integer primary key, jsonText text, jsonBlob blob)`);

		const { input, output } = jsonRows(['jsonText', 'jsonBlob']);

		await db.insert(table).values(input);

		// json text as the database stores it, read without decoding
		const stored = await db.select({
			id: table.id,
			jsonText: sql<string>`cast(${table.jsonText} as text)`,
			jsonBlob: sql<string>`cast(${table.jsonBlob} as text)`,
		}).from(table).orderBy(table.id);

		expect(await db.select().from(table).orderBy(table.id)).toStrictEqual(output);
		expect(parseStoredJson(stored)).toStrictEqual(output);
	});
});

test('table configs: unique third param', () => {
	const cities1Table = sqliteTable('cities1', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
		state: text('state'),
	}, (t) => ({
		f: unique().on(t.name, t.state),
		f1: unique('custom').on(t.name, t.state),
	}));

	const tableConfig = getTableConfig(cities1Table);

	expect(tableConfig.uniqueConstraints).toHaveLength(2);

	expect(tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name)).toStrictEqual(['name', 'state']);
	expect(
		tableConfig.uniqueConstraints[0]?.name,
	).toStrictEqual(
		uniqueKeyName(cities1Table, tableConfig.uniqueConstraints[0]?.columns?.map((column) => column.name) ?? []),
	);

	expect(tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name)).toStrictEqual(['name', 'state']);
	expect(tableConfig.uniqueConstraints[1]?.name).toStrictEqual('custom');
});

test('table configs: unique in column', () => {
	const cities1Table = sqliteTable('cities1', {
		id: int('id').primaryKey(),
		name: text('name').notNull().unique(),
		state: text('state').unique('custom'),
		field: text('field').unique(),
	});

	const tableConfig = getTableConfig(cities1Table);

	const columnName = tableConfig.columns.find((it) => it.name === 'name');
	expect(columnName?.isUnique).toBeTruthy();
	expect(columnName?.uniqueName).toStrictEqual(undefined);

	const columnState = tableConfig.columns.find((it) => it.name === 'state');
	expect(columnState?.isUnique).toBeTruthy();
	expect(columnState?.uniqueName).toStrictEqual('custom');

	const columnField = tableConfig.columns.find((it) => it.name === 'field');
	expect(columnField?.isUnique).toBeTruthy();
	expect(columnField?.uniqueName).toStrictEqual(undefined);
});

test('update ... from', async () => {
	await db.run(sql`drop table if exists \`cities\``);
	await db.run(sql`drop table if exists \`users2\``);
	await db.run(sql`
		create table \`cities\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null
		)
	`);
	await db.run(sql`
		create table \`users2\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null,
			\`city_id\` integer references \`cities\`(\`id\`)
		)
	`);

	await db.insert(citiesTable).values([
		{ name: 'New York City' },
		{ name: 'Seattle' },
	]);
	await db.insert(users2Table).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 2 },
	]);

	const result = await db
		.update(users2Table)
		.set({
			cityId: citiesTable.id,
		})
		.from(citiesTable)
		.where(and(eq(citiesTable.name, 'Seattle'), eq(users2Table.name, 'John')))
		.returning();

	expect(result).toStrictEqual([{
		id: 1,
		name: 'John',
		cityId: 2,
	}]);
});

test('update ... from with alias', async () => {
	await db.run(sql`drop table if exists \`users2\``);
	await db.run(sql`drop table if exists \`cities\``);
	await db.run(sql`
		create table \`cities\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null
		)
	`);
	await db.run(sql`
		create table \`users2\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null,
			\`city_id\` integer references \`cities\`(\`id\`)
		)
	`);

	await db.insert(citiesTable).values([
		{ name: 'New York City' },
		{ name: 'Seattle' },
	]);
	await db.insert(users2Table).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 2 },
	]);

	const cities = alias(citiesTable, 'c');
	const result = await db
		.update(users2Table)
		.set({
			cityId: cities.id,
		})
		.from(cities)
		.where(and(eq(cities.name, 'Seattle'), eq(users2Table.name, 'John')))
		.returning();

	expect(result).toStrictEqual([{
		id: 1,
		name: 'John',
		cityId: 2,
	}]);

	await db.run(sql`drop table if exists \`users2\``);
});

test('update ... from with join', async () => {
	const states = sqliteTable('states', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
	});
	const cities = sqliteTable('cities', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
		stateId: integer('state_id').references(() => states.id),
	});
	const users = sqliteTable('users', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull().references(() => cities.id),
	});

	await db.run(sql`drop table if exists \`states\``);
	await db.run(sql`drop table if exists \`cities\``);
	await db.run(sql`drop table if exists \`users\``);
	await db.run(sql`
		create table \`states\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null
		)
	`);
	await db.run(sql`
		create table \`cities\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null,
			\`state_id\` integer references \`states\`(\`id\`)
		)
	`);
	await db.run(sql`
		create table \`users\` (
			\`id\` integer primary key autoincrement,
			\`name\` text not null,
			\`city_id\` integer not null references \`cities\`(\`id\`)
		)
	`);

	await db.insert(states).values([
		{ name: 'New York' },
		{ name: 'Washington' },
	]);
	await db.insert(cities).values([
		{ name: 'New York City', stateId: 1 },
		{ name: 'Seattle', stateId: 2 },
		{ name: 'London' },
	]);
	await db.insert(users).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 2 },
		{ name: 'Jack', cityId: 3 },
	]);

	const result1 = await db
		.update(users)
		.set({
			cityId: cities.id,
		})
		.from(cities)
		.leftJoin(states, eq(cities.stateId, states.id))
		.where(and(eq(cities.name, 'Seattle'), eq(users.name, 'John')))
		.returning();
	const result2 = await db
		.update(users)
		.set({
			cityId: cities.id,
		})
		.from(cities)
		.leftJoin(states, eq(cities.stateId, states.id))
		.where(and(eq(cities.name, 'London'), eq(users.name, 'Jack')))
		.returning();

	expect(result1).toStrictEqual([{
		id: 1,
		name: 'John',
		cityId: 2,
	}]);
	expect(result2).toStrictEqual([{
		id: 3,
		name: 'Jack',
		cityId: 3,
	}]);
});

test('insert into ... select', async () => {
	const notifications = sqliteTable('notifications_insert_into', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		sentAt: integer('sent_at', { mode: 'timestamp' }).notNull().default(sql`current_timestamp`),
		message: text('message').notNull(),
	});
	const users = sqliteTable('users_insert_into', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
	});
	const userNotications = sqliteTable('user_notifications_insert_into', {
		userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
		notificationId: integer('notification_id').notNull().references(() => notifications.id, { onDelete: 'cascade' }),
	}, (t) => ({
		pk: primaryKey({ columns: [t.userId, t.notificationId] }),
	}));

	await db.run(sql`drop table if exists notifications_insert_into`);
	await db.run(sql`drop table if exists users_insert_into`);
	await db.run(sql`drop table if exists user_notifications_insert_into`);
	await db.run(sql`
		create table notifications_insert_into (
			id integer primary key autoincrement,
			sent_at integer not null default (current_timestamp),
			message text not null
		)
	`);
	await db.run(sql`
		create table users_insert_into (
			id integer primary key autoincrement,
			name text not null
		)
	`);
	await db.run(sql`
		create table user_notifications_insert_into (
			user_id integer references users_insert_into(id) on delete cascade,
			notification_id integer references notifications_insert_into(id) on delete cascade,
			primary key (user_id, notification_id)
		)
	`);

	const newNotification = await db
		.insert(notifications)
		.values({ message: 'You are one of the 3 lucky winners!' })
		.returning({ id: notifications.id })
		.then((result) => result[0]);
	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	const sentNotifications = await db
		.insert(userNotications)
		.select(
			db
				.select({
					userId: users.id,
					notificationId: sql`${newNotification!.id}`.as('notification_id'),
				})
				.from(users)
				.where(inArray(users.name, ['Alice', 'Charlie', 'Eve']))
				.orderBy(asc(users.id)),
		)
		.returning();

	expect(sentNotifications).toStrictEqual([
		{ userId: 1, notificationId: newNotification!.id },
		{ userId: 3, notificationId: newNotification!.id },
		{ userId: 5, notificationId: newNotification!.id },
	]);
});

test('insert into ... select with keys in different order', async () => {
	const users1 = sqliteTable('users1', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
	});
	const users2 = sqliteTable('users2', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
	});

	await db.run(sql`drop table if exists users1`);
	await db.run(sql`drop table if exists users2`);
	await db.run(sql`
		create table users1 (
			id integer primary key autoincrement,
			name text not null
		)
	`);
	await db.run(sql`
		create table users2 (
			id integer primary key autoincrement,
			name text not null
		)
	`);

	await db.insert(users2).values({ id: 1, name: 'First' });
	const res = await db.insert(users1).select(
		db
			.select({
				name: users2.name,
				id: users2.id,
			})
			.from(users2),
	).returning();

	expect(res).toStrictEqual([{
		id: 1,
		name: 'First',
	}]);
});

test('Object keys as column names', async () => {
	// Tests the following:
	// Column with optional config without providing a value
	// Column with optional config providing a value
	// Column without config
	const users = sqliteTable('users', {
		id: integer().primaryKey({ autoIncrement: true }),
		createdAt: integer({ mode: 'timestamp' }),
		name: text(),
	});

	await db.run(sql`drop table if exists users`);
	await db.run(
		sql`
			create table users (
				\`id\` integer primary key autoincrement,
				\`createdAt\` integer,
				\`name\` text
			)
		`,
	);

	await db.insert(users).values([
		{ createdAt: new Date(Date.now() - 2592000000), name: 'John' },
		{ createdAt: new Date(Date.now() - 86400000), name: 'Jane' },
	]);
	const result = await db
		.select({ id: users.id, name: users.name })
		.from(users)
		.where(gt(users.createdAt, new Date(Date.now() - 2592000000)));

	expect(result).toStrictEqual([
		{ id: 2, name: 'Jane' },
	]);

	await db.run(sql`drop table users`);
});

test('sql operator as cte', async () => {
	const users = sqliteTable('users', {
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
	});

	await db.run(sql`drop table if exists ${users}`);
	await db.run(sql`create table ${users} (id integer not null primary key autoincrement, name text not null)`);
	await db.insert(users).values([
		{ name: 'John' },
		{ name: 'Jane' },
	]);

	const sq1 = db.$with('sq', {
		userId: users.id,
		data: {
			name: users.name,
		},
	}).as(sql`select * from ${users} where ${users.name} = 'John'`);
	const result1 = await db.with(sq1).select().from(sq1);

	const sq2 = db.$with('sq', {
		userId: users.id,
		data: {
			name: users.name,
		},
	}).as(() => sql`select * from ${users} where ${users.name} = 'Jane'`);
	const result2 = await db.with(sq2).select().from(sq1);

	expect(result1).toStrictEqual([{ userId: 1, data: { name: 'John' } }]);
	expect(result2).toStrictEqual([{ userId: 2, data: { name: 'Jane' } }]);
});

const dnStaff = sqliteTable('dn_staff', (t) => ({ userId: t.integer('user_id').primaryKey() }));
const dnPeople = sqliteTable('dn_people', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
	nick: t.text('nick'),
}));
const dnTicket = sqliteTable('dn_ticket', (t) => ({
	id: t.integer('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnVStaff = sqliteTable('dn_vstaff', (t) => ({
	id: t.integer('id').primaryKey(),
	deptId: t.integer('dept_id'),
}));
const dnDept = sqliteTable('dn_dept', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
}));
const dnEmp = sqliteTable('dn_emp', (t) => ({
	id: t.integer('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnStaffView = sqliteView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

async function setupDeepTables(db: SQLiteAsyncDatabase<any, any, any>) {
	await db.run(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
	for (const t of [dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp]) {
		await db.run(sql`DROP TABLE IF EXISTS ${t}`);
	}
	await db.run(sql`CREATE TABLE ${dnStaff} (user_id INTEGER PRIMARY KEY)`);
	await db.run(sql`CREATE TABLE ${dnPeople} (id INTEGER PRIMARY KEY, name TEXT NOT NULL, nick TEXT)`);
	await db.run(sql`CREATE TABLE ${dnTicket} (id INTEGER PRIMARY KEY, staff_id INTEGER)`);
	await db.run(sql`CREATE TABLE ${dnVStaff} (id INTEGER PRIMARY KEY, dept_id INTEGER)`);
	await db.run(sql`CREATE TABLE ${dnDept} (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`);
	await db.run(sql`CREATE TABLE ${dnEmp} (id INTEGER PRIMARY KEY, staff_id INTEGER)`);
	await db.run(sql`CREATE VIEW ${dnStaffView} AS ${getViewConfig(dnStaffView).query}`);
}

async function runDeepNullification(db: SQLiteAsyncDatabase<any, any, any>) {
	await db.insert(dnStaff).values([{ userId: 1 }, { userId: 2 }]);
	await db.insert(dnPeople).values([{ id: 1, name: 'Ann', nick: null }, { id: 2, name: 'Bob', nick: 'b' }]);
	await db.insert(dnTicket).values([{ id: 1, staffId: 1 }, { id: 2, staffId: 2 }, { id: 3, staffId: 3 }]);
	await db.insert(dnVStaff).values([{ id: 1, deptId: 1 }, { id: 2, deptId: 1 }]);
	await db.insert(dnDept).values([{ id: 1, name: 'Eng' }]);
	await db.insert(dnEmp).values([{ id: 1, staffId: 1 }, { id: 2, staffId: 2 }, { id: 3, staffId: 3 }]);

	const crew = db.select().from(dnStaff).leftJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew');

	const sqJoin = await db
		.select()
		.from(dnTicket)
		.leftJoin(crew, eq(crew.dn_staff.userId, dnTicket.staffId))
		.orderBy(dnTicket.id);
	expect(sqJoin).toEqual([
		{
			dn_ticket: { id: 1, staffId: 1 },
			crew: { dn_staff: { userId: 1 }, dn_people: { id: 1, name: 'Ann', nick: null } },
		},
		{
			dn_ticket: { id: 2, staffId: 2 },
			crew: { dn_staff: { userId: 2 }, dn_people: { id: 2, name: 'Bob', nick: 'b' } },
		},
		{ dn_ticket: { id: 3, staffId: 3 }, crew: null },
	]);

	const viewJoin = await db
		.select()
		.from(dnEmp)
		.leftJoin(dnStaffView, eq(dnStaffView.staffId, dnEmp.staffId))
		.orderBy(dnEmp.id);
	expect(viewJoin).toEqual([
		{ dn_emp: { id: 1, staffId: 1 }, dn_staff_view: { staffId: 1, dept: { id: 1, name: 'Eng' } } },
		{ dn_emp: { id: 2, staffId: 2 }, dn_staff_view: { staffId: 2, dept: { id: 1, name: 'Eng' } } },
		{ dn_emp: { id: 3, staffId: 3 }, dn_staff_view: null },
	]);

	const crewInner = db.select().from(dnStaff).innerJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew_inner');
	const innerFold = await db
		.select({
			ticketId: dnTicket.id,
			person: { id: crewInner.dn_people.id, name: crewInner.dn_people.name, nick: crewInner.dn_people.nick },
		})
		.from(dnTicket)
		.leftJoin(crewInner, eq(crewInner.dn_staff.userId, dnTicket.staffId))
		.orderBy(dnTicket.id);
	expect(innerFold).toEqual([
		{ ticketId: 1, person: { id: 1, name: 'Ann', nick: null } },
		{ ticketId: 2, person: { id: 2, name: 'Bob', nick: 'b' } },
		{ ticketId: 3, person: null },
	]);
}

const mappersDate = new Date('2026-04-02T00:00:00.000Z');

async function createJsonObjectTables(db: BunSQLiteDatabase<any>, users: SQLiteTable, posts: SQLiteTable) {
	await db.run(sql`drop table if exists ${posts}`);
	await db.run(sql`drop table if exists ${users}`);
	await db.run(
		sql`create table ${users} (id integer primary key, name text not null, bio text, created_at integer not null, meta text)`,
	);
	await db.run(sql`create table ${posts} (id integer primary key, author_id integer, title text not null)`);
}

const jsonObjectUsers = [{
	id: 1,
	name: 'First',
	bio: null,
	createdAt: mappersDate,
	meta: { tags: ['a', 'b'] },
}, {
	id: 2,
	name: 'Second',
	bio: 'About',
	createdAt: mappersDate,
	meta: null,
}];

const jsonObjectPosts = [
	{ id: 1, authorId: 1, title: 'P1' },
	{ id: 2, authorId: 1, title: 'P2' },
	{ id: 3, authorId: null, title: 'Orphan' },
];

for (const jit of [false, true]) {
	test(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('nullify1_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			city: t.text('city'),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();

		await db.run(sql`DROP TABLE IF EXISTS nullify1_users`);
		await db.run(sql`CREATE TABLE nullify1_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, bio TEXT, city TEXT)`);

		await db.insert(users).values({ id: 1, name: 'John' });

		const res = await db.select({ id: users.id, meta: { bio: users.bio, city: users.city } }).from(users);

		expect(res).toEqual([{ id: 1, meta: { bio: null, city: null } }]);

		await db.run(sql`DROP TABLE nullify1_users`);
	});

	test(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = sqliteTable('nullify2_cities', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = sqliteTable('nullify2_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();

		await db.run(sql`DROP TABLE IF EXISTS nullify2_users`);
		await db.run(sql`DROP TABLE IF EXISTS nullify2_cities`);
		await db.run(sql`CREATE TABLE nullify2_cities (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`);
		await db.run(
			sql`CREATE TABLE nullify2_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, bio TEXT, city_id INTEGER)`,
		);

		await db.insert(cities).values([{ id: 1, name: 'Paris' }]);
		await db.insert(users).values([{ id: 1, name: 'John', cityId: 1 }, { id: 2, name: 'Jane' }]);

		const res = await db
			.select({ id: users.id, g: { user: users.name, cityId: cities.id, cityName: cities.name } })
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(res).toEqual([
			{ id: 1, g: { user: 'John', cityId: 1, cityName: 'Paris' } },
			{ id: 2, g: { user: 'Jane', cityId: null, cityName: null } },
		]);

		const onlyJoinedSideNotNull = await db
			.select({ id: users.id, g: { bio: users.bio, cityId: cities.id } })
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(onlyJoinedSideNotNull).toEqual([
			{ id: 1, g: { bio: null, cityId: 1 } },
			{ id: 2, g: { bio: null, cityId: null } },
		]);

		await db.run(sql`DROP TABLE nullify2_users`);
		await db.run(sql`DROP TABLE nullify2_cities`);
	});

	test(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = sqliteTable('nullify3_cities', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = sqliteTable('nullify3_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();

		await db.run(sql`DROP TABLE IF EXISTS nullify3_users`);
		await db.run(sql`DROP TABLE IF EXISTS nullify3_cities`);
		await db.run(sql`CREATE TABLE nullify3_cities (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`);
		await db.run(sql`CREATE TABLE nullify3_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

		await db.insert(cities).values([{ id: 1, name: 'Paris' }]);
		await db.insert(users).values([{ id: 1, name: 'John', cityId: 1 }, { id: 2, name: 'Jane' }]);

		const res = await db
			.select({
				id: users.id,
				calc: { user: sql<string>`upper(${users.name})`, city: sql<string | null>`upper(${cities.name})` },
			})
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(res).toEqual([
			{ id: 1, calc: { user: 'JOHN', city: 'PARIS' } },
			{ id: 2, calc: { user: 'JANE', city: null } },
		]);

		await db.run(sql`DROP TABLE nullify3_users`);
		await db.run(sql`DROP TABLE nullify3_cities`);
	});

	test(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = sqliteTable('nullify4_cities', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
			zip: t.text('zip'),
		}));
		const users = sqliteTable('nullify4_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();

		await db.run(sql`DROP TABLE IF EXISTS nullify4_users`);
		await db.run(sql`DROP TABLE IF EXISTS nullify4_cities`);
		await db.run(
			sql`CREATE TABLE nullify4_cities (id INTEGER PRIMARY KEY, name TEXT NOT NULL, state TEXT, zip TEXT)`,
		);
		await db.run(sql`CREATE TABLE nullify4_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

		await db.insert(cities).values([
			{ id: 1, name: 'Paris', state: 'IDF', zip: '75' },
			{ id: 2, name: 'London' },
		]);
		await db.insert(users).values([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 2 },
			{ id: 3, name: 'Jack' },
		]);

		const res = await db
			.select({ name: users.name, c: { state: cities.state, zip: cities.zip } })
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(res).toEqual([
			{ name: 'John', c: { state: 'IDF', zip: '75' } },
			{ name: 'Jane', c: null },
			{ name: 'Jack', c: null },
		]);

		await db.run(sql`DROP TABLE nullify4_users`);
		await db.run(sql`DROP TABLE nullify4_cities`);
	});

	test(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = sqliteTable('nullify5_cities', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
		}));
		const users = sqliteTable('nullify5_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();

		await db.run(sql`DROP TABLE IF EXISTS nullify5_users`);
		await db.run(sql`DROP TABLE IF EXISTS nullify5_cities`);
		await db.run(sql`CREATE TABLE nullify5_cities (id INTEGER PRIMARY KEY, name TEXT NOT NULL, state TEXT)`);
		await db.run(sql`CREATE TABLE nullify5_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

		await db.insert(cities).values([{ id: 1, name: 'Paris', state: 'IDF' }, { id: 2, name: 'London' }]);
		await db.insert(users).values([{ id: 1, name: 'John', cityId: 1 }, { id: 2, name: 'Jane', cityId: 2 }]);

		const res = await db
			.select({ name: users.name, c: { state: cities.state, cityUpper: sql<string | null>`upper(${cities.name})` } })
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(res).toEqual([
			{ name: 'John', c: { state: 'IDF', cityUpper: 'PARIS' } },
			{ name: 'Jane', c: { state: null, cityUpper: 'LONDON' } },
		]);

		await db.run(sql`DROP TABLE nullify5_users`);
		await db.run(sql`DROP TABLE nullify5_cities`);
	});

	test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async () => {
		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await setupDeepTables(db);
		await runDeepNullification(db);
	});

	test(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_kinds_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_kinds_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const res = await db.select({
			id: users.id,
			object: sql.jsonObject({
				id: users.id,
				name: users.name,
				bio: users.bio,
				createdAt: users.createdAt,
				meta: users.meta,
				upperName: sql<string>`upper(${users.name})`.as('upper_name'),
				doubleId: sql`${users.id} * 2`.mapWith(Number),
				mappedCreatedAt: sql`${users.createdAt}`.mapWith(users.createdAt),
				postCount: db.select({ count: count().as('count') }).from(posts).where(eq(posts.authorId, users.id)).as(
					'post_count',
				),
				nested: sql.jsonObject({
					createdAt: users.createdAt,
					deeper: sql.jsonObject({ name: users.name, meta: users.meta }),
				}),
			}),
			aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
			table: sql.jsonObject(users),
		}).from(users).orderBy(users.id);

		expectTypeOf(res).toEqualTypeOf<{
			id: number;
			object: {
				id: number;
				name: string;
				bio: string | null;
				createdAt: Date;
				meta: { tags: string[] } | null;
				upperName: string;
				doubleId: number;
				mappedCreatedAt: Date;
				postCount: number | null;
				nested: {
					createdAt: Date;
					deeper: { name: string; meta: { tags: string[] } | null };
				};
			};
			aliased: { name: string; createdAt: Date };
			table: {
				id: number;
				name: string;
				bio: string | null;
				createdAt: Date;
				meta: { tags: string[] } | null;
			};
		}[]>();

		expect(res).toStrictEqual([{
			id: 1,
			object: {
				id: 1,
				name: 'First',
				bio: null,
				createdAt: mappersDate,
				meta: { tags: ['a', 'b'] },
				upperName: 'FIRST',
				doubleId: 2,
				mappedCreatedAt: mappersDate,
				postCount: 2,
				nested: {
					createdAt: mappersDate,
					deeper: { name: 'First', meta: { tags: ['a', 'b'] } },
				},
			},
			aliased: { name: 'First', createdAt: mappersDate },
			table: jsonObjectUsers[0]!,
		}, {
			id: 2,
			object: {
				id: 2,
				name: 'Second',
				bio: 'About',
				createdAt: mappersDate,
				meta: null,
				upperName: 'SECOND',
				doubleId: 4,
				mappedCreatedAt: mappersDate,
				postCount: 0,
				nested: {
					createdAt: mappersDate,
					deeper: { name: 'Second', meta: null },
				},
			},
			aliased: { name: 'Second', createdAt: mappersDate },
			table: jsonObjectUsers[1]!,
		}]);

		const empty = await db.select({
			empty: sql.jsonObject({}),
			nested: sql.jsonObject({ empty: sql.jsonObject({}) }),
			inArray: sql.jsonArray(sql.jsonObject({})),
		}).from(users).where(eq(users.id, 1));

		expectTypeOf(empty).toEqualTypeOf<{ empty: {}; nested: { empty: {} }; inArray: {}[] }[]>();
		expect(empty).toStrictEqual([{ empty: {}, nested: { empty: {} }, inArray: [{}] }]);

		// Aggregates in objects are computed over the query's groups
		const aggregated = await db.select({
			id: users.id,
			stats: sql.jsonObject({ count: count(posts.id), titles: sql.jsonArray(posts.title) }),
		}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

		expectTypeOf(aggregated).toEqualTypeOf<{ id: number; stats: { count: number; titles: (string | null)[] } }[]>();
		// Order of aggregated elements is up to the database
		expect(aggregated.map((row) => ({ ...row, stats: { ...row.stats, titles: [...row.stats.titles].sort() } })))
			.toStrictEqual([
				{ id: 1, stats: { count: 2, titles: ['P1', 'P2'] } },
				{ id: 2, stats: { count: 0, titles: [null] } },
			]);

		// Legacy custom column JSON api, used both directly and as a decoder of an expression
		const customText = customType<{ data: string; driverData: string; jsonData: string }>({
			dataType: () => 'text',
			forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
			fromJson: (value) => `json:${value}`,
		});
		const customs = sqliteTable('jo_kinds_custom', { value: customText('value').notNull() });

		await db.run(sql`drop table if exists ${customs}`);
		await db.run(sql`create table ${customs} (value text not null)`);
		await db.insert(customs).values({ value: 'nick' });

		const customRes = await db.select({
			plain: customs.value,
			object: sql.jsonObject({
				direct: customs.value,
				mapped: sql`${customs.value}`.mapWith(customs.value),
			}),
		}).from(customs);

		expectTypeOf(customRes).toEqualTypeOf<{ plain: string; object: { direct: string; mapped: string } }[]>();
		expect(customRes).toStrictEqual([{ plain: 'nick', object: { direct: 'json:NICK', mapped: 'json:NICK' } }]);
	});

	test(`Mappers - JsonObject: join nullability${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_joins_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_joins_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const left = await db.select({
			post: sql.jsonObject({ id: posts.id, title: posts.title }),
			author: sql.jsonObject({ id: users.id, name: users.name, bio: users.bio }),
			aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(left).toEqualTypeOf<{
			post: { id: number; title: string };
			author: { id: number | null; name: string | null; bio: string | null };
			aliased: { name: string | null; createdAt: Date | null };
		}[]>();

		expect(left).toStrictEqual([{
			post: { id: 1, title: 'P1' },
			author: { id: 1, name: 'First', bio: null },
			aliased: { name: 'First', createdAt: mappersDate },
		}, {
			post: { id: 2, title: 'P2' },
			author: { id: 1, name: 'First', bio: null },
			aliased: { name: 'First', createdAt: mappersDate },
		}, {
			post: { id: 3, title: 'Orphan' },
			author: { id: null, name: null, bio: null },
			aliased: { name: null, createdAt: null },
		}]);

		const right = await db.select({
			post: sql.jsonObject({ id: posts.id, title: posts.title }),
			author: sql.jsonObject({ id: users.id, name: users.name }),
		}).from(posts).rightJoin(users, eq(users.id, posts.authorId)).orderBy(users.id, posts.id);

		expectTypeOf(right).toEqualTypeOf<{
			post: { id: number | null; title: string | null };
			author: { id: number; name: string };
		}[]>();

		expect(right).toStrictEqual([{
			post: { id: 1, title: 'P1' },
			author: { id: 1, name: 'First' },
		}, {
			post: { id: 2, title: 'P2' },
			author: { id: 1, name: 'First' },
		}, {
			post: { id: null, title: null },
			author: { id: 2, name: 'Second' },
		}]);

		const inner = await db.select({
			post: sql.jsonObject({ title: posts.title }),
			author: sql.jsonObject({ name: users.name }),
		}).from(posts).innerJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(inner).toEqualTypeOf<{
			post: { title: string };
			author: { name: string };
		}[]>();

		expect(inner).toStrictEqual([
			{ post: { title: 'P1' }, author: { name: 'First' } },
			{ post: { title: 'P2' }, author: { name: 'First' } },
		]);

		const full = await db.select({
			post: sql.jsonObject({ title: posts.title }),
			author: sql.jsonObject({ name: users.name }),
		}).from(posts).fullJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id, users.id);

		expectTypeOf(full).toEqualTypeOf<{
			post: { title: string | null };
			author: { name: string | null };
		}[]>();

		expect(full).toStrictEqual([
			{ post: { title: null }, author: { name: 'Second' } },
			{ post: { title: 'P1' }, author: { name: 'First' } },
			{ post: { title: 'P2' }, author: { name: 'First' } },
			{ post: { title: 'Orphan' }, author: { name: null } },
		]);
	});

	test(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_auto_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_auto_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const sq = db.select({
			id: users.id,
			profile: sql.jsonObject({ name: users.name, createdAt: users.createdAt, meta: users.meta }).as('profile'),
		}).from(users).as('sq');

		const fromSubquery = await db.select().from(sq).orderBy(sq.id);

		expectTypeOf(fromSubquery).toEqualTypeOf<{
			id: number;
			profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
		}[]>();

		expect(fromSubquery).toStrictEqual([
			{ id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
			{ id: 2, profile: { name: 'Second', createdAt: mappersDate, meta: null } },
		]);

		const joined = await db.select().from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(joined).toEqualTypeOf<{
			jo_auto_posts: { id: number; authorId: number | null; title: string };
			sq: {
				id: number;
				profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
			} | null;
		}[]>();

		expect(joined).toStrictEqual([{
			jo_auto_posts: jsonObjectPosts[0]!,
			sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
		}, {
			jo_auto_posts: jsonObjectPosts[1]!,
			sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
		}, {
			jo_auto_posts: jsonObjectPosts[2]!,
			sq: null,
		}]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/1421
	test(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('sql_null_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('sql_null_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = sqliteView('sql_null_view').as((qb) =>
			qb.select({
				id: users.id,
				upper: sql<string>`upper(${users.name})`.as('upper'),
				group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
				object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
			}).from(users)
		);

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await db.run(sql`drop view if exists ${view}`);
		await createJsonObjectTables(db, users, posts);
		await db.run(sql`create view ${view} as ${getViewConfig(view).query}`);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const sq = db.select({
			id: users.id,
			upper: sql<string>`upper(${users.name})`.as('upper'),
			mapped: sql`${users.id}`.mapWith(Number).as('mapped'),
			group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
		}).from(users).as('sq');

		const left = await db.select({
			title: posts.title,
			upper: sq.upper,
			mapped: sq.mapped,
			group: sq.group,
			object: sql.jsonObject({ upper: sq.upper }),
		}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(left).toEqualTypeOf<{
			title: string;
			upper: string | null;
			mapped: number | null;
			group: { upper: string } | null;
			object: { upper: string | null };
		}[]>();

		const first = { upper: 'FIRST', mapped: 1, group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
		expect(left).toStrictEqual([
			{ title: 'P1', ...first },
			{ title: 'P2', ...first },
			{ title: 'Orphan', upper: null, mapped: null, group: null, object: { upper: null } },
		]);

		// Fields reselected by another subquery keep their nullability
		const reselected = db.select({ id: posts.id, upper: sq.upper, group: sq.group }).from(posts).leftJoin(
			sq,
			eq(sq.id, posts.authorId),
		).as('reselected');

		const fromReselected = await db.select().from(reselected).orderBy(reselected.id);

		expectTypeOf(fromReselected).toEqualTypeOf<
			{ id: number; upper: string | null; group: { upper: string | null } }[]
		>();
		expect(fromReselected).toStrictEqual([
			{ id: 1, upper: 'FIRST', group: { upper: 'FIRST' } },
			{ id: 2, upper: 'FIRST', group: { upper: 'FIRST' } },
			{ id: 3, upper: null, group: { upper: null } },
		]);

		// https://github.com/drizzle-team/drizzle-orm/issues/6703
		// Fields of aliased views are referenced through the alias
		const aliasedView = alias(view, 'aliased_view');
		const fromAliasedView = await db.select({
			title: posts.title,
			upper: aliasedView.upper,
			group: aliasedView.group,
			object: aliasedView.object,
		}).from(posts).leftJoin(aliasedView, eq(aliasedView.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(fromAliasedView).toEqualTypeOf<{
			title: string;
			upper: string | null;
			group: { upper: string } | null;
			object: { upper: string } | null;
		}[]>();
		const viewFirst = { upper: 'FIRST', group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
		expect(fromAliasedView).toStrictEqual([
			{ title: 'P1', ...viewFirst },
			{ title: 'P2', ...viewFirst },
			{ title: 'Orphan', upper: null, group: null, object: null },
		]);
	});

	test(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('nest_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('nest_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = sqliteView('nest_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const jsonView = sqliteView('nest_json_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const deepView = sqliteView('nest_deep_view').as((qb) => {
			const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as('base');
			const sq = qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

			return qb.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.baseId} + 1`));
		});

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await db.run(sql`drop view if exists ${view}`);
		await db.run(sql`drop view if exists ${jsonView}`);
		await db.run(sql`drop view if exists ${deepView}`);
		await createJsonObjectTables(db, users, posts);
		await db.run(sql`create view ${view} as ${getViewConfig(view).query}`);
		await db.run(sql`create view ${jsonView} as ${getViewConfig(jsonView).query}`);
		await db.run(sql`create view ${deepView} as ${getViewConfig(deepView).query}`);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		// Groups of plain selects are nullable as a whole when their source-bound fields come from one outer-joined table
		const plain = await db.select({
			post: { id: posts.id, title: posts.title },
			author: { name: users.name, bio: users.bio },
			mixed: { title: posts.title, name: users.name },
			computed: { upper: sql<string>`upper(${posts.title})` },
			aliased: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			// in-place `sql` is assumed to belong to group's source - with data on a join miss it's a mistake in the query,
			// such row is passed through as is
			authorComputed: { name: users.name, upper: sql<string>`upper(${posts.title})` },
			// in-place `sql` that is `null` together with joined columns nullifies the group
			authorNullable: { name: users.name, upper: sql<string | null>`upper(${users.name})` },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(plain).toEqualTypeOf<{
			post: { id: number; title: string };
			author: { name: string; bio: string | null } | null;
			mixed: { title: string; name: string | null };
			computed: { upper: string };
			aliased: { upper: string };
			authorComputed: { name: string; upper: string } | null;
			authorNullable: { name: string; upper: string | null } | null;
		}[]>();
		// rows passed through as is contradict the result type
		expect<unknown>(plain).toStrictEqual([{
			post: { id: 1, title: 'P1' },
			author: { name: 'First', bio: null },
			mixed: { title: 'P1', name: 'First' },
			computed: { upper: 'P1' },
			aliased: { upper: 'P1' },
			authorComputed: { name: 'First', upper: 'P1' },
			authorNullable: { name: 'First', upper: 'FIRST' },
		}, {
			post: { id: 2, title: 'P2' },
			author: { name: 'First', bio: null },
			mixed: { title: 'P2', name: 'First' },
			computed: { upper: 'P2' },
			aliased: { upper: 'P2' },
			authorComputed: { name: 'First', upper: 'P2' },
			authorNullable: { name: 'First', upper: 'FIRST' },
		}, {
			post: { id: 3, title: 'Orphan' },
			author: null,
			mixed: { title: 'Orphan', name: null },
			computed: { upper: 'ORPHAN' },
			aliased: { upper: 'ORPHAN' },
			authorComputed: { name: null, upper: 'ORPHAN' },
			authorNullable: null,
		}]);

		const inner = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts).innerJoin(
			users,
			eq(users.id, posts.authorId),
		).orderBy(posts.id);

		expectTypeOf(inner).toEqualTypeOf<{ post: { title: string }; author: { name: string } }[]>();
		expect(inner).toStrictEqual([
			{ post: { title: 'P1' }, author: { name: 'First' } },
			{ post: { title: 'P2' }, author: { name: 'First' } },
		]);

		const right = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts).rightJoin(
			users,
			eq(users.id, posts.authorId),
		).orderBy(users.id, posts.id);

		expectTypeOf(right).toEqualTypeOf<{ post: { title: string } | null; author: { name: string } }[]>();
		expect(right).toStrictEqual([
			{ post: { title: 'P1' }, author: { name: 'First' } },
			{ post: { title: 'P2' }, author: { name: 'First' } },
			{ post: null, author: { name: 'Second' } },
		]);

		type NestedRow = {
			id: number;
			post: { title: string };
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		};
		const first: NestedRow = {
			id: 1,
			post: { title: 'P1' },
			author: { name: 'First', bio: null },
			computed: { upper: 'P1' },
		};
		const second: NestedRow = {
			id: 2,
			post: { title: 'P2' },
			author: { name: 'First', bio: null },
			computed: { upper: 'P2' },
		};
		const orphan: NestedRow = {
			id: 3,
			post: { title: 'Orphan' },
			author: { name: null, bio: null },
			computed: { upper: 'ORPHAN' },
		};
		const rows = [first, second, orphan];
		// Groups projected from a source outer-joined to `posts` by `id + 1`: matched with inner match, matched with inner miss, missed
		const matched = { author: { name: 'First', bio: null }, computed: { upper: 'P2' } };
		const innerMiss = { author: null, computed: { upper: 'ORPHAN' } };
		const missed = { author: null, computed: null };
		const projected = [matched, innerMiss, missed];
		const base = db.select({ id: posts.id }).from(posts).as('base');

		// Groups nested inside a subquery aren't nullable as a whole when it's selected
		const sq = db.select({
			id: posts.id,
			post: { title: posts.title },
			author: { name: users.name, bio: users.bio },
			computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

		const fromSq = await db.select().from(sq).orderBy(sq.id);

		expectTypeOf(fromSq).toEqualTypeOf<NestedRow[]>();
		expect(fromSq).toStrictEqual(rows);

		const joinedSq = await db.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.id} + 1`)).orderBy(base.id);

		expectTypeOf(joinedSq).toEqualTypeOf<{ base: { id: number }; sq: NestedRow | null }[]>();
		expect(joinedSq).toStrictEqual([
			{ base: { id: 1 }, sq: second },
			{ base: { id: 2 }, sq: orphan },
			{ base: { id: 3 }, sq: null },
		]);

		// Groups projected from an outer-joined subquery are nullable with it - in-place `sql` with data on a miss is passed through as is
		const sqGroups = await db.select({
			post: sq.post,
			author: sq.author,
			computed: sq.computed,
			mixed: { title: posts.title, name: sq.author.name },
			withSql: { title: sq.post.title, label: sql<string>`'label'` },
		}).from(posts).leftJoin(sq, eq(sq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

		expectTypeOf(sqGroups).toEqualTypeOf<{
			post: { title: string } | null;
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string } | null;
			mixed: { title: string; name: string | null };
			withSql: { title: string; label: string } | null;
		}[]>();
		// rows passed through as is contradict the result type
		expect<unknown>(sqGroups).toStrictEqual([
			{
				post: { title: 'P2' },
				...matched,
				mixed: { title: 'P1', name: 'First' },
				withSql: { title: 'P2', label: 'label' },
			},
			{
				post: { title: 'Orphan' },
				...innerMiss,
				mixed: { title: 'P2', name: null },
				withSql: { title: 'Orphan', label: 'label' },
			},
			{ post: null, ...missed, mixed: { title: 'Orphan', name: null }, withSql: { title: null, label: 'label' } },
		]);

		const innerSqGroups = await db.select({ author: sq.author, computed: sq.computed }).from(posts).innerJoin(
			sq,
			eq(sq.id, sql`${posts.id} + 1`),
		).orderBy(posts.id);

		expectTypeOf(innerSqGroups).toEqualTypeOf<
			{ author: { name: string | null; bio: string | null }; computed: { upper: string } }[]
		>();
		expect(innerSqGroups).toStrictEqual([
			{ author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
			{ author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
		]);

		// Groups reselected by another subquery keep nullability per field
		const reselected = db.select({ id: posts.id, author: sq.author, computed: sq.computed }).from(posts).leftJoin(
			sq,
			eq(sq.id, sql`${posts.id} + 1`),
		).as('reselected');

		const fromReselected = await db.select().from(reselected).orderBy(reselected.id);

		expectTypeOf(fromReselected).toEqualTypeOf<
			{ id: number; author: { name: string | null; bio: string | null }; computed: { upper: string | null } }[]
		>();
		expect(fromReselected).toStrictEqual([
			{ id: 1, author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
			{ id: 2, author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
			{ id: 3, author: { name: null, bio: null }, computed: { upper: null } },
		]);

		// CTEs
		const cte = db.$with('cte').as(
			db.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)),
		);

		const fromCte = await db.with(cte).select().from(cte).orderBy(cte.id);

		expectTypeOf(fromCte).toEqualTypeOf<NestedRow[]>();
		expect(fromCte).toStrictEqual(rows);

		const cteGroups = await db.with(cte).select({ author: cte.author, computed: cte.computed }).from(posts).leftJoin(
			cte,
			eq(cte.id, sql`${posts.id} + 1`),
		).orderBy(posts.id);

		expectTypeOf(cteGroups).toEqualTypeOf<
			{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
		>();
		expect(cteGroups).toStrictEqual(projected);

		// Views
		const fromView = await db.select().from(view).orderBy(view.id);

		expectTypeOf(fromView).toEqualTypeOf<NestedRow[]>();
		expect(fromView).toStrictEqual(rows);

		const aliasedView = alias(view, 'nested_view');
		const joinedView = await db.select().from(base).leftJoin(aliasedView, eq(aliasedView.id, sql`${base.id} + 1`))
			.orderBy(
				base.id,
			);

		expectTypeOf(joinedView).toEqualTypeOf<{ base: { id: number }; nested_view: NestedRow | null }[]>();
		expect(joinedView).toStrictEqual([
			{ base: { id: 1 }, nested_view: second },
			{ base: { id: 2 }, nested_view: orphan },
			{ base: { id: 3 }, nested_view: null },
		]);

		const viewGroups = await db.select({ author: view.author, computed: view.computed }).from(posts).leftJoin(
			view,
			eq(view.id, sql`${posts.id} + 1`),
		).orderBy(posts.id);
		const aliasedViewGroups = await db.select({ author: aliasedView.author, computed: aliasedView.computed }).from(
			posts,
		)
			.leftJoin(aliasedView, eq(aliasedView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

		expectTypeOf(viewGroups).toEqualTypeOf<
			{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
		>();
		expectTypeOf(aliasedViewGroups).toEqualTypeOf<typeof viewGroups>();
		expect(viewGroups).toStrictEqual(projected);
		expect(aliasedViewGroups).toStrictEqual(projected);

		// JSON fields in groups - in-place ones return objects of `null`s on a miss, so their groups are never `null` as a whole,
		// fields are nullable with their sources; ones from an outer-joined source are nullable with it
		const plainJson = await db.select({
			author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }) },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(plainJson).toEqualTypeOf<
			{ author: { name: string | null; profile: { name: string | null; bio: string | null } } }[]
		>();
		expect(plainJson).toStrictEqual([
			{ author: { name: 'First', profile: { name: 'First', bio: null } } },
			{ author: { name: 'First', profile: { name: 'First', bio: null } } },
			{ author: { name: null, profile: { name: null, bio: null } } },
		]);

		type JsonGroups = {
			post: { title: string; meta: { id: number; title: string } } | null;
			author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
			profile: { name: string | null; bio: string | null } | null;
			withJson: { title: string | null; extra: { id: number } };
		};
		// Same order as `projected`: matched with inner match, matched with inner miss, missed - `withJson` with in-place `extra` is never `null`
		const jsonProjected = [{
			post: { title: 'P2', meta: { id: 2, title: 'P2' } },
			author: { name: 'First', profile: { name: 'First', bio: null } },
			profile: { name: 'First', bio: null },
			withJson: { title: 'P2', extra: { id: 1 } },
		}, {
			post: { title: 'Orphan', meta: { id: 3, title: 'Orphan' } },
			author: { name: null, profile: { name: null, bio: null } },
			profile: { name: null, bio: null },
			withJson: { title: 'Orphan', extra: { id: 2 } },
		}, {
			post: null,
			author: null,
			profile: null,
			withJson: { title: null, extra: { id: 3 } },
		}];

		const jsonSq = db.select({
			id: posts.id,
			post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
			author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('json_sq');
		const sqJsonGroups = await db.select({
			post: jsonSq.post,
			author: jsonSq.author,
			profile: jsonSq.author.profile,
			withJson: { title: jsonSq.post.title, extra: sql.jsonObject({ id: posts.id }) },
		}).from(posts).leftJoin(jsonSq, eq(jsonSq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

		expectTypeOf(sqJsonGroups).toEqualTypeOf<JsonGroups[]>();
		expect(sqJsonGroups).toStrictEqual(jsonProjected);

		const viewJsonGroups = await db.select({
			post: jsonView.post,
			author: jsonView.author,
			profile: jsonView.author.profile,
			withJson: { title: jsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
		}).from(posts).leftJoin(jsonView, eq(jsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);
		const aliasedJsonView = alias(jsonView, 'nested_json_view');
		const aliasedViewJsonGroups = await db.select({
			post: aliasedJsonView.post,
			author: aliasedJsonView.author,
			profile: aliasedJsonView.author.profile,
			withJson: { title: aliasedJsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
		}).from(posts).leftJoin(aliasedJsonView, eq(aliasedJsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

		expectTypeOf(viewJsonGroups).toEqualTypeOf<JsonGroups[]>();
		expectTypeOf(aliasedViewJsonGroups).toEqualTypeOf<JsonGroups[]>();
		expect(viewJsonGroups).toStrictEqual(jsonProjected);
		expect(aliasedViewJsonGroups).toStrictEqual(jsonProjected);

		// Deeply nested selections - selecting a joined subquery as a whole nests its groups in a group keyed by its alias,
		// inference and mapping support any depth, explicit selections are one level deep
		type DeepRow = {
			id: number | null;
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
			computed: { upper: string | null };
		};
		type DeepOuterRow = { base: { baseId: number }; sq: DeepRow };
		type DeepGroups = {
			post: { title: string | null } | null;
			author: { name: string | null; bio: string | null } | null;
			title: string | null;
			mixed: { title: string; sqTitle: string | null };
		};
		const deepMissed: DeepRow = {
			id: null,
			post: { title: null },
			author: { name: null, bio: null },
			computed: { upper: null },
		};
		const deepRows: DeepOuterRow[] = [
			{ base: { baseId: 1 }, sq: second },
			{ base: { baseId: 2 }, sq: orphan },
			{ base: { baseId: 3 }, sq: deepMissed },
		];
		// Same order as `projected`: matched with inner match, matched with inner miss, missed
		const deepProjected: DeepGroups[] = [
			{ post: { title: 'Orphan' }, author: null, title: 'Orphan', mixed: { title: 'P1', sqTitle: 'Orphan' } },
			{ post: null, author: null, title: null, mixed: { title: 'P2', sqTitle: null } },
			{ post: null, author: null, title: null, mixed: { title: 'Orphan', sqTitle: null } },
		];
		const outerPosts = alias(posts, 'outer_posts');
		const deepBase = db.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
			'base',
		);

		const outer = db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)).as('outer');
		const fromOuter = await db.select().from(outer).orderBy(outer.base.baseId);

		expectTypeOf(fromOuter).toEqualTypeOf<DeepOuterRow[]>();
		expect(fromOuter).toStrictEqual(deepRows);

		const joinedOuter = await db.select().from(outerPosts).leftJoin(
			outer,
			eq(outer.base.baseId, sql`${outerPosts.id} + 1`),
		)
			.orderBy(outerPosts.id);

		expectTypeOf(joinedOuter).toEqualTypeOf<{ outer_posts: typeof posts.$inferSelect; outer: DeepOuterRow | null }[]>();
		expect(joinedOuter).toStrictEqual([
			{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, outer: { base: { baseId: 2 }, sq: orphan } },
			{ outer_posts: { id: 2, authorId: 1, title: 'P2' }, outer: { base: { baseId: 3 }, sq: deepMissed } },
			{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, outer: null },
		]);

		const outerGroups = await db.select({
			post: outer.sq.post,
			author: outer.sq.author,
			title: outer.sq.post.title,
			mixed: { title: outerPosts.title, sqTitle: outer.sq.post.title },
		}).from(outerPosts).leftJoin(outer, eq(outer.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);

		expectTypeOf(outerGroups).toEqualTypeOf<DeepGroups[]>();
		expect(outerGroups).toStrictEqual(deepProjected);

		// One more level
		const top = db.select({ topId: sql<number>`${posts.id}`.mapWith(Number).as('top_id') }).from(posts).as('top');
		const outer2 = db.select().from(top).leftJoin(outer, eq(outer.base.baseId, sql`${top.topId} + 1`)).as('outer2');
		const fromOuter2 = await db.select().from(outer2).orderBy(outer2.top.topId);

		expectTypeOf(fromOuter2).toEqualTypeOf<
			{ top: { topId: number }; outer: { base: { baseId: number | null }; sq: DeepRow } }[]
		>();
		expect(fromOuter2).toStrictEqual([
			{ top: { topId: 1 }, outer: { base: { baseId: 2 }, sq: orphan } },
			{ top: { topId: 2 }, outer: { base: { baseId: 3 }, sq: deepMissed } },
			{ top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } },
		]);

		const outer2Groups = await db.select({
			post: outer2.outer.sq.post,
			author: outer2.outer.sq.author,
			title: outer2.outer.sq.post.title,
			mixed: { title: outerPosts.title, sqTitle: outer2.outer.sq.post.title },
		}).from(outerPosts).leftJoin(outer2, eq(outer2.top.topId, outerPosts.id)).orderBy(outerPosts.id);

		expectTypeOf(outer2Groups).toEqualTypeOf<DeepGroups[]>();
		expect(outer2Groups).toStrictEqual(deepProjected);

		const deepCte = db.$with('deep_cte').as(
			db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)),
		);
		const fromDeepCte = await db.with(deepCte).select().from(deepCte).orderBy(deepCte.base.baseId);

		expectTypeOf(fromDeepCte).toEqualTypeOf<DeepOuterRow[]>();
		expect(fromDeepCte).toStrictEqual(deepRows);

		const cteDeepGroups = await db.with(deepCte).select({
			post: deepCte.sq.post,
			author: deepCte.sq.author,
			title: deepCte.sq.post.title,
			mixed: { title: outerPosts.title, sqTitle: deepCte.sq.post.title },
		}).from(outerPosts).leftJoin(deepCte, eq(deepCte.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);

		expectTypeOf(cteDeepGroups).toEqualTypeOf<DeepGroups[]>();
		expect(cteDeepGroups).toStrictEqual(deepProjected);

		// JSON objects of deeply nested sources keep their nesting at any depth
		const outerJson = await db.select({ object: sql.jsonObject(outer) }).from(outer).orderBy(outer.base.baseId);

		expectTypeOf(outerJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
		expect(outerJson).toStrictEqual(deepRows.map((object) => ({ object })));

		const outer2Json = await db.select({ object: sql.jsonObject(outer2) }).from(outerPosts).leftJoin(
			outer2,
			eq(outer2.top.topId, sql`${outerPosts.id} + 2`),
		).orderBy(outerPosts.id);

		expectTypeOf(outer2Json).toEqualTypeOf<
			{ object: { top: { topId: number | null }; outer: { base: { baseId: number | null }; sq: DeepRow } } }[]
		>();
		expect(outer2Json).toStrictEqual([
			{ object: { top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } } },
			{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
			{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
		]);

		const fromDeepView = await db.select().from(deepView).orderBy(deepView.base.baseId);

		expectTypeOf(fromDeepView).toEqualTypeOf<DeepOuterRow[]>();
		expect(fromDeepView).toStrictEqual(deepRows);

		const aliasedDeepView = alias(deepView, 'nested_deep_view');
		const joinedDeepView = await db.select().from(outerPosts).leftJoin(
			aliasedDeepView,
			eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`),
		).orderBy(outerPosts.id);

		expectTypeOf(joinedDeepView).toEqualTypeOf<
			{ outer_posts: typeof posts.$inferSelect; nested_deep_view: DeepOuterRow | null }[]
		>();
		expect(joinedDeepView).toStrictEqual([
			{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, nested_deep_view: { base: { baseId: 2 }, sq: orphan } },
			{ outer_posts: { id: 2, authorId: 1, title: 'P2' }, nested_deep_view: { base: { baseId: 3 }, sq: deepMissed } },
			{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, nested_deep_view: null },
		]);

		const deepViewGroups = await db.select({
			post: deepView.sq.post,
			author: deepView.sq.author,
			title: deepView.sq.post.title,
			mixed: { title: outerPosts.title, sqTitle: deepView.sq.post.title },
		}).from(outerPosts).leftJoin(deepView, eq(deepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);
		const aliasedDeepViewGroups = await db.select({
			post: aliasedDeepView.sq.post,
			author: aliasedDeepView.sq.author,
			title: aliasedDeepView.sq.post.title,
			mixed: { title: outerPosts.title, sqTitle: aliasedDeepView.sq.post.title },
		}).from(outerPosts).leftJoin(aliasedDeepView, eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
			outerPosts.id,
		);

		expectTypeOf(deepViewGroups).toEqualTypeOf<DeepGroups[]>();
		expectTypeOf(aliasedDeepViewGroups).toEqualTypeOf<DeepGroups[]>();
		expect(deepViewGroups).toStrictEqual(deepProjected);
		expect(aliasedDeepViewGroups).toStrictEqual(deepProjected);

		const viewJson = await db.select({ object: sql.jsonObject(aliasedDeepView) }).from(aliasedDeepView).orderBy(
			aliasedDeepView.base.baseId,
		);

		expectTypeOf(viewJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
		expect(viewJson).toStrictEqual(deepRows.map((object) => ({ object })));
	});

	test(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const sq = db.select({
			id: posts.id,
			title: posts.title,
			author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

		const res = await db.select({
			title: sq.title,
			author: sq.author,
			wrapped: sql.jsonObject({ title: sq.title, author: sq.author }),
		}).from(sq).orderBy(sq.id);

		expectTypeOf(res).toEqualTypeOf<{
			title: string;
			author: { id: number | null; name: string | null; createdAt: Date | null };
			wrapped: {
				title: string;
				author: { id: number | null; name: string | null; createdAt: Date | null };
			};
		}[]>();

		const first = { id: 1, name: 'First', createdAt: mappersDate };
		const none = { id: null, name: null, createdAt: null };
		expect(res).toStrictEqual([
			{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
			{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
			{ title: 'Orphan', author: none, wrapped: { title: 'Orphan', author: none } },
		]);

		// Nested selections of subqueries become nested objects
		const nestedSq = db.select({
			id: users.id,
			profile: { name: users.name, createdAt: users.createdAt, meta: users.meta },
		}).from(users).as('nested_sq');

		const nested = await db.select({
			title: posts.title,
			author: sql.jsonObject(nestedSq),
			wrapped: sql.jsonObject({ author: sql.jsonObject(nestedSq) }),
		}).from(posts).leftJoin(nestedSq, eq(nestedSq.id, posts.authorId)).orderBy(posts.id);

		type NestedAuthor = {
			id: number | null;
			profile: { name: string | null; createdAt: Date | null; meta: { tags: string[] } | null };
		};
		expectTypeOf(nested).toEqualTypeOf<{ title: string; author: NestedAuthor; wrapped: { author: NestedAuthor } }[]>();

		const nestedFirst = { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } };
		const nestedNone = { id: null, profile: { name: null, createdAt: null, meta: null } };
		expect(nested).toStrictEqual([
			{ title: 'P1', author: nestedFirst, wrapped: { author: nestedFirst } },
			{ title: 'P2', author: nestedFirst, wrapped: { author: nestedFirst } },
			{ title: 'Orphan', author: nestedNone, wrapped: { author: nestedNone } },
		]);

		const unaliased = db.select({ object: sql.jsonObject({ id: users.id }) }).from(users).as('unaliased');
		expect(() => unaliased.object).toThrowError(
			'You tried to reference "object" field from a subquery, which is an un-aliased JSON object field. Please add an alias to the field using ".as(\'alias\')" method.',
		);
	});

	test(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_with_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_with_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const w = db.$with('w').as(
			db.select({
				id: users.id,
				profile: sql.jsonObject({ name: users.name, meta: users.meta }).as('profile'),
			}).from(users),
		);

		const all = await db.with(w).select().from(w).orderBy(w.id);

		expectTypeOf(all).toEqualTypeOf<{
			id: number;
			profile: { name: string; meta: { tags: string[] } | null };
		}[]>();

		expect(all).toStrictEqual([
			{ id: 1, profile: { name: 'First', meta: { tags: ['a', 'b'] } } },
			{ id: 2, profile: { name: 'Second', meta: null } },
		]);

		const joined = await db.with(w).select({
			title: posts.title,
			profile: w.profile,
			wrapped: sql.jsonObject({ title: posts.title, profile: w.profile }),
		}).from(posts).leftJoin(w, eq(w.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(joined).toEqualTypeOf<{
			title: string;
			profile: { name: string; meta: { tags: string[] } | null } | null;
			wrapped: {
				title: string;
				profile: { name: string; meta: { tags: string[] } | null } | null;
			};
		}[]>();

		const first = { name: 'First', meta: { tags: ['a', 'b'] } };
		expect(joined).toStrictEqual([
			{ title: 'P1', profile: first, wrapped: { title: 'P1', profile: first } },
			{ title: 'P2', profile: first, wrapped: { title: 'P2', profile: first } },
			{ title: 'Orphan', profile: null, wrapped: { title: 'Orphan', profile: null } },
		]);
	});

	test(`Mappers - JsonObject: joined subquery${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('jo_joined_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('jo_joined_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const first = { id: 1, name: 'First', createdAt: mappersDate };

		const sq = db.select({
			id: users.id,
			author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
		}).from(users).as('sq');

		const left = await db.select({
			title: posts.title,
			author: sq.author,
			wrapped: sql.jsonObject({ title: posts.title, author: sq.author }),
		}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(left).toEqualTypeOf<{
			title: string;
			author: { id: number; name: string; createdAt: Date } | null;
			wrapped: { title: string; author: { id: number; name: string; createdAt: Date } | null };
		}[]>();

		expect(left).toStrictEqual([
			{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
			{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
			{ title: 'Orphan', author: null, wrapped: { title: 'Orphan', author: null } },
		]);

		const inner = await db.select({
			title: posts.title,
			author: sq.author,
		}).from(posts).innerJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

		expectTypeOf(inner).toEqualTypeOf<{
			title: string;
			author: { id: number; name: string; createdAt: Date };
		}[]>();

		expect(inner).toStrictEqual([
			{ title: 'P1', author: first },
			{ title: 'P2', author: first },
		]);

		const authorOf = db.select({
			author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
		}).from(users).where(eq(users.id, posts.authorId)).as('author');

		const scalar = await db.select({
			title: posts.title,
			author: authorOf,
			// JSON of correlated subquery embedded into JSON
			wrapped: sql.jsonObject({ author: authorOf }),
		}).from(posts).orderBy(posts.id);

		expectTypeOf(scalar).toEqualTypeOf<{
			title: string;
			author: { id: number; name: string; createdAt: Date } | null;
			wrapped: { author: { id: number; name: string; createdAt: Date } | null };
		}[]>();

		expect(scalar).toStrictEqual([
			{ title: 'P1', author: first, wrapped: { author: first } },
			{ title: 'P2', author: first, wrapped: { author: first } },
			{ title: 'Orphan', author: null, wrapped: { author: null } },
		]);

		// Objects of joined subqueries are `null` as a whole when the join has no match
		const nestedSq = db.select({
			id: posts.id,
			object: sql.jsonObject({ title: posts.title, author: sq.author }).as('object'),
		}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('nested_sq');

		const nested = await db.select({ post: nestedSq.object }).from(nestedSq).orderBy(nestedSq.id);

		expectTypeOf(nested).toEqualTypeOf<{
			post: { title: string; author: { id: number; name: string; createdAt: Date } | null };
		}[]>();

		expect(nested).toStrictEqual([
			{ post: { title: 'P1', author: first } },
			{ post: { title: 'P2', author: first } },
			{ post: { title: 'Orphan', author: null } },
		]);

		const reselectedSq = db.select({
			id: posts.id,
			author: sq.author,
		}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('reselected_sq');

		const reselected = await db.select().from(reselectedSq).orderBy(reselectedSq.id);

		expectTypeOf(reselected).toEqualTypeOf<{
			id: number;
			author: { id: number; name: string; createdAt: Date } | null;
		}[]>();

		expect(reselected).toStrictEqual([
			{ id: 1, author: first },
			{ id: 2, author: first },
			{ id: 3, author: null },
		]);

		const stats = await db.select({
			id: users.id,
			wrapped: sql.jsonObject({
				stats: db.select({ stats: sql.jsonObject({ count: count() }).as('stats') }).from(posts).where(
					eq(posts.authorId, users.id),
				).as('stats'),
			}),
		}).from(users).orderBy(users.id);

		expectTypeOf(stats).toEqualTypeOf<{ id: number; wrapped: { stats: { count: number } | null } }[]>();

		expect(stats).toStrictEqual([
			{ id: 1, wrapped: { stats: { count: 2 } } },
			{ id: 2, wrapped: { stats: { count: 0 } } },
		]);

		// Arrays in objects: aggregated by correlated subqueries, selected from subqueries and from joined subqueries
		const correlatedArrays = await db.select({
			id: users.id,
			object: sql.jsonObject({
				titles: db.select({ titles: sql.jsonArray(posts.title).as('titles') }).from(posts).where(
					eq(posts.authorId, users.id),
				).as('titles'),
			}),
		}).from(users).orderBy(users.id);

		expectTypeOf(correlatedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
		// Order of aggregated elements is up to the database
		expect(
			correlatedArrays.map((row) => ({
				id: row.id,
				object: { titles: row.object.titles && [...row.object.titles].sort() },
			})),
		)
			.toStrictEqual([
				{ id: 1, object: { titles: ['P1', 'P2'] } },
				{ id: 2, object: { titles: [] } },
			]);

		const titlesSq = db.select({
			id: users.id,
			titles: sql.jsonArray(posts.title).as('titles'),
		}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('titles_sq');

		const storedArrays = await db.select({
			id: titlesSq.id,
			object: sql.jsonObject({ titles: titlesSq.titles }),
		}).from(titlesSq).orderBy(titlesSq.id);

		expectTypeOf(storedArrays).toEqualTypeOf<{ id: number; object: { titles: (string | null)[] } }[]>();
		// Order of aggregated elements is up to the database
		expect(storedArrays.map((row) => ({ id: row.id, object: { titles: [...row.object.titles].sort() } })))
			.toStrictEqual([
				{ id: 1, object: { titles: ['P1', 'P2'] } },
				{ id: 2, object: { titles: [null] } },
			]);

		// Arrays of joined subqueries are `null` as a whole when the join has no match
		const authorTitles = db.select({
			authorId: posts.authorId,
			array: sql.jsonArray(posts.title).as('array'),
		}).from(posts).groupBy(posts.authorId).as('author_titles');

		const joinedArrays = await db.select({
			id: users.id,
			object: sql.jsonObject({ titles: authorTitles.array }),
		}).from(users).leftJoin(authorTitles, eq(authorTitles.authorId, users.id)).orderBy(users.id);

		expectTypeOf(joinedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
		expect(
			joinedArrays.map((row) => ({
				id: row.id,
				object: { titles: row.object.titles && [...row.object.titles].sort() },
			})),
		)
			.toStrictEqual([
				{ id: 1, object: { titles: ['P1', 'P2'] } },
				{ id: 2, object: { titles: null } },
			]);
	});

	test(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('ja_kinds_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('ja_kinds_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const res = await db.select({
			ids: sql.jsonArray(users.id),
			bios: sql.jsonArray(users.bio),
			createdAts: sql.jsonArray(users.createdAt),
			metas: sql.jsonArray(users.meta),
			doubled: sql.jsonArray(sql`${users.id} * 2`.mapWith(Number)),
			mapped: sql.jsonArray(sql`${users.createdAt}`.mapWith(users.createdAt)).as('mapped'),
			objects: sql.jsonArray(sql.jsonObject({
				id: users.id,
				createdAt: users.createdAt,
				nested: sql.jsonObject({ meta: users.meta }),
			})),
			aliased: sql.jsonArray(users.name).as('aliased'),
		}).from(users);

		expectTypeOf(res).toEqualTypeOf<{
			ids: number[];
			bios: (string | null)[];
			createdAts: Date[];
			metas: ({ tags: string[] } | null)[];
			doubled: number[];
			mapped: Date[];
			objects: { id: number; createdAt: Date; nested: { meta: { tags: string[] } | null } }[];
			aliased: string[];
		}[]>();

		expect(res).toStrictEqual([{
			ids: [1, 2],
			bios: [null, 'About'],
			createdAts: [mappersDate, mappersDate],
			metas: [{ tags: ['a', 'b'] }, null],
			doubled: [2, 4],
			mapped: [mappersDate, mappersDate],
			objects: [
				{ id: 1, createdAt: mappersDate, nested: { meta: { tags: ['a', 'b'] } } },
				{ id: 2, createdAt: mappersDate, nested: { meta: null } },
			],
			aliased: ['First', 'Second'],
		}]);

		// Rows of groups without joined matches aggregate to `null` elements
		const grouped = await db.select({
			id: users.id,
			titles: sql.jsonArray(posts.title),
		}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

		expectTypeOf(grouped).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();
		// Order of aggregated elements is up to the database
		expect(grouped.map((row) => ({ ...row, titles: [...row.titles].sort() }))).toStrictEqual([
			{ id: 1, titles: ['P1', 'P2'] },
			{ id: 2, titles: [null] },
		]);

		const empty = await db.select({ ids: sql.jsonArray(users.id) }).from(users).where(eq(users.id, 0));

		expectTypeOf(empty).toEqualTypeOf<{ ids: number[] }[]>();
		expect(empty).toStrictEqual([{ ids: [] }]);

		// Legacy custom column JSON api, used both directly and as a decoder of an expression
		const customText = customType<{ data: string; driverData: string; jsonData: string }>({
			dataType: () => 'text',
			forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
			fromJson: (value) => `json:${value}`,
		});
		const customs = sqliteTable('ja_kinds_custom', { value: customText('value').notNull() });

		await db.run(sql`drop table if exists ${customs}`);
		await db.run(sql`create table ${customs} (value text not null)`);
		await db.insert(customs).values({ value: 'nick' });

		const customRes = await db.select({
			direct: sql.jsonArray(customs.value),
			mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
		}).from(customs);

		expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
		expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
	});

	test(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = sqliteTable('ja_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
		}));
		const posts = sqliteTable('ja_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle.sqlite({ client, jit: true }) : defaultDb();
		await createJsonObjectTables(db, users, posts);
		await db.insert(users).values(jsonObjectUsers);
		await db.insert(posts).values(jsonObjectPosts);

		const scalar = await db.select({
			id: users.id,
			posts: db.select({
				posts: sql.jsonArray(sql.jsonObject({ id: posts.id, title: posts.title })).as('posts'),
			}).from(posts).where(eq(posts.authorId, users.id)).as('posts'),
		}).from(users).orderBy(users.id);

		expectTypeOf(scalar).toEqualTypeOf<{
			id: number;
			posts: { id: number; title: string }[] | null;
		}[]>();

		// Order of aggregated elements is up to the database
		expect(scalar.map((row) => ({ id: row.id, posts: row.posts && [...row.posts].sort((a, b) => a.id - b.id) })))
			.toStrictEqual([{
				id: 1,
				posts: [{ id: 1, title: 'P1' }, { id: 2, title: 'P2' }],
			}, {
				id: 2,
				posts: [],
			}]);

		const sq = db.select({
			id: users.id,
			titles: sql.jsonArray(posts.title).as('titles'),
		}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('sq');

		const fromSubquery = await db.select({
			id: sq.id,
			titles: sq.titles,
		}).from(sq).orderBy(sq.id);

		expectTypeOf(fromSubquery).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();

		// Order of aggregated elements is up to the database
		expect(fromSubquery.map((row) => ({ id: row.id, titles: [...row.titles].sort() }))).toStrictEqual([
			{ id: 1, titles: ['P1', 'P2'] },
			{ id: 2, titles: [null] },
		]);

		const nested = await db.select({ all: sql.jsonArray(sq.titles) }).from(sq).where(eq(sq.id, 1));

		expectTypeOf(nested).toEqualTypeOf<{ all: (string | null)[][] }[]>();
		expect(nested.map((row) => ({ all: row.all.map((titles) => [...titles].sort()) }))).toStrictEqual([{
			all: [['P1', 'P2']],
		}]);

		// Arrays of joined subqueries are `null` as a whole when the join has no match
		const titles = db.select({
			authorId: posts.authorId,
			array: sql.jsonArray(posts.title).as('array'),
		}).from(posts).groupBy(posts.authorId).as('titles');

		const joinedTitles = await db.select({
			id: users.id,
			titles: titles.array,
		}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).orderBy(users.id);

		expectTypeOf(joinedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();

		// Order of aggregated elements is up to the database
		expect(joinedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() }))).toStrictEqual([
			{ id: 1, titles: ['P1', 'P2'] },
			{ id: 2, titles: null },
		]);

		const reselectedTitlesSq = db.select({
			id: users.id,
			titles: titles.array,
		}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).as('reselected_titles');

		const reselectedTitles = await db.select().from(reselectedTitlesSq).orderBy(reselectedTitlesSq.id);

		expectTypeOf(reselectedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();
		expect(reselectedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() }))).toStrictEqual(
			[
				{ id: 1, titles: ['P1', 'P2'] },
				{ id: 2, titles: null },
			],
		);

		const unaliased = db.select({ titles: sql.jsonArray(users.name) }).from(users).as('unaliased');
		expect(() => unaliased.titles).toThrowError(
			'You tried to reference "titles" field from a subquery, which is an un-aliased JSON array field. Please add an alias to the field using ".as(\'alias\')" method.',
		);
	});
}

test('Default value priority', async () => {
	const exTbl = sqliteTable('no_default_override', (t) => ({
		id: t.integer('id').primaryKey(),
		defSql: t.integer('def_sql').default(sql`1`),
		defNum: t.integer('def_num').default(1),
		defFn: t.integer('def_fn').$defaultFn(() => 1),
		defUpdFn: t.integer('def_upd_fn').$onUpdateFn(() => 1),
		defMix1: t.integer('def_mix1').default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
		defMix2: t.integer('def_mix2').$defaultFn(() => 2).$onUpdateFn(() => 3),
		defMix3: t.integer('def_mix3').default(1).$defaultFn(() => 2),
		defMix4: t.integer('def_mix4').default(sql`1`).$onUpdateFn(() => 3),
	}));

	await db.run(sql`DROP TABLE IF EXISTS no_default_override`);
	await db.run(sql`CREATE TABLE no_default_override (
		id INTEGER PRIMARY KEY,
		def_sql INTEGER DEFAULT 1,
		def_num INTEGER DEFAULT 1,
		def_fn INTEGER,
		def_upd_fn INTEGER,
		def_mix1 INTEGER DEFAULT 1,
		def_mix2 INTEGER,
		def_mix3 INTEGER DEFAULT 1,
		def_mix4 INTEGER DEFAULT 1
	)`);

	await db.insert(exTbl).values({ id: 1 });

	const res = await db.select().from(exTbl).get();

	expect(res).toStrictEqual({
		id: 1,
		defSql: 1,
		defNum: 1,
		defFn: 1,
		defUpdFn: 1,
		defMix1: 2,
		defMix2: 2,
		defMix3: 2,
		defMix4: 1,
	});

	await db.run(sql`DROP TABLE no_default_override`);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5939
test('Query error params', async () => {
	await db.run(sql`drop table if exists params_in_errors`);
	await db.run(sql`create table params_in_errors (id integer primary key, name text not null)`);

	const queries = [
		{ query: sql`select * from params_in_errors_missing where id = ${'S3CRET'}`, params: ['S3CRET'] },
		{
			query: sql`insert into params_in_errors (id, name) values (${1}, ${'First'}), (${1}, ${'Second'}) returning id`,
			params: [1, 'First', 1, 'Second'],
		},
	];

	for (const paramsInErrors of [undefined, false, true]) {
		const paramsDb = drizzle.sqlite({ client, paramsInErrors });

		for (const { query, params } of queries) {
			for (
				const run of [
					() => paramsDb.get(query),
					() => paramsDb.all(query),
					() => paramsDb.run(query),
					() => paramsDb.values(query),
				]
			) {
				const error = await (async () => run())().catch((e) => e);

				expect(error).toBeInstanceOf(DrizzleQueryError);
				expect(error.params).toStrictEqual(paramsInErrors ? params : undefined);
				expect(error.message).toBe(
					paramsInErrors ? `Failed query: ${error.query}\nparams: ${params}` : `Failed query: ${error.query}`,
				);
			}
		}
	}

	await db.run(sql`drop table params_in_errors`);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5939
test('Query error params - transaction', async () => {
	await db.run(sql`drop table if exists params_in_errors`);
	await db.run(sql`create table params_in_errors (id integer primary key, name text not null)`);

	const queries = [
		{ query: sql`select * from params_in_errors_missing where id = ${'S3CRET'}`, params: ['S3CRET'] },
		{
			query: sql`insert into params_in_errors (id, name) values (${1}, ${'First'}), (${1}, ${'Second'}) returning id`,
			params: [1, 'First', 1, 'Second'],
		},
	];

	for (const paramsInErrors of [undefined, false, true]) {
		const paramsDb = drizzle.sqlite({ client, paramsInErrors });

		for (const { query, params } of queries) {
			for (
				const run of [
					() =>
						paramsDb.transaction(async (tx) => {
							await tx.get(query);
						}),
					() =>
						paramsDb.transaction(async (tx) => {
							await tx.all(query);
						}),
					() =>
						paramsDb.transaction(async (tx) => {
							await tx.run(query);
						}),
					() =>
						paramsDb.transaction(async (tx) => {
							await tx.values(query);
						}),
				]
			) {
				const error = await run().catch((e) => e);

				expect(error).toBeInstanceOf(DrizzleQueryError);
				expect(error.params).toStrictEqual(paramsInErrors ? params : undefined);
				expect(error.message).toBe(
					paramsInErrors ? `Failed query: ${error.query}\nparams: ${params}` : `Failed query: ${error.query}`,
				);
			}
		}
	}

	await db.run(sql`drop table params_in_errors`);
});
