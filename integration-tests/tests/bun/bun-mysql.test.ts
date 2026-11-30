/// <reference types="bun-types" />

import { composeHint, requireEnv } from '@drizzle/test-utils';
import retry from 'async-retry';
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
	getColumns,
	getTableColumns,
	gt,
	gte,
	inArray,
	is,
	like,
	lt,
	makeDefaultQueryMapper,
	makeDefaultRqbMapper,
	makeJitQueryMapper,
	makeJitRqbMapper,
	max,
	min,
	Name,
	not,
	notInArray,
	sql,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import { migrate } from 'drizzle-orm/bun-sql/migrator';
import { drizzle } from 'drizzle-orm/bun-sql/mysql';
import type { BunMySqlDatabase, BunMySqlRawExecuteResult } from 'drizzle-orm/bun-sql/mysql';
import {
	alias,
	bigint,
	boolean,
	char,
	customType,
	date,
	datetime,
	decimal,
	except,
	exceptAll,
	foreignKey,
	getTableConfig,
	getViewConfig,
	index,
	int,
	intersect,
	intersectAll,
	json,
	mediumint,
	type MySqlAsyncDatabase,
	MySqlAsyncSession,
	MySqlDialect,
	mysqlEnum,
	mysqlSchema,
	type MySqlTable,
	mysqlTable,
	mysqlTableCreator,
	MySqlView,
	mysqlView,
	primaryKey,
	serial,
	smallint,
	text,
	time,
	timestamp,
	tinyint,
	union,
	unionAll,
	unique,
	uniqueIndex,
	varchar,
	year,
} from 'drizzle-orm/mysql-core';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { v4 as uuid } from 'uuid';
import { jsonRows, parseStoredJson } from '~/json-values';
import { normalizeDataWithDbCodecs } from '~/mysql/utils';
import { type Equal, Expect } from '~/utils';
import {
	type AllTypes,
	allTypesDataWith,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	boundsRelations,
	boundsSchema,
	makeAllTypes,
	temporalBoundsData,
} from '../mysql/all-types';

// Driver quirks of `bun`'s `SQL`: MySQL's text protocol (queries without params) rounds `float` to 6 significant digits,
// string-mode `datetime`, `timestamp` lose microseconds (decoded to `Date`s). All-types tests hold a `float` value that
// rounds to itself, leave out unions, which pair `float` with other columns, and temporal bounds hold `null`s in place of
// string-mode values with microseconds
const allTypesTable = makeAllTypes('all_types_codecs');
const allTypesData = allTypesDataWith({ float: 1.0486 });
const temporalBoundsDataNoStrings = temporalBoundsData.map((row) => ({
	...row,
	datetimeStr: null,
	timestampStr: null,
}));

export const rqbUser = mysqlTable('user_rqb_test', {
	id: serial().primaryKey().notNull(),
	name: text().notNull(),
	createdAt: timestamp('created_at', {
		mode: 'date',
	}).notNull(),
});

export const rqbPost = mysqlTable('post_rqb_test', {
	id: serial().primaryKey().notNull(),
	userId: bigint('user_id', {
		mode: 'number',
	}).notNull(),
	content: text(),
	createdAt: timestamp('created_at', {
		mode: 'date',
	}).notNull(),
});

export const relations = defineRelations({ rqbUser, rqbPost }, (r) => ({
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

const usersTable = mysqlTable('userstest', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: json('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { fsp: 2 }).notNull().defaultNow(),
});

const users2Table = mysqlTable('users2', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	cityId: bigint('city_id', { unsigned: true, mode: 'number' }).references(() => citiesTable.id),
});

const citiesTable = mysqlTable('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const usersOnUpdate = mysqlTable('users_on_update', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	updateCounter: int('update_counter').default(sql`1`).$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).$onUpdate(() => new Date()),
	uppercaseName: text('uppercase_name').$onUpdateFn(() => sql`upper(name)`),
	alwaysNull: text('always_null').$type<string | null>().$onUpdateFn(() => null), // need to add $type because $onUpdate add a default value
});

const datesTable = mysqlTable('datestable', {
	date: date('date'),
	dateAsString: date('date_as_string', { mode: 'string' }),
	time: time('time', { fsp: 1 }),
	datetime: datetime('datetime', { fsp: 2 }),
	datetimeAsString: datetime('datetime_as_string', { fsp: 2, mode: 'string' }),
	timestamp: timestamp('timestamp', { fsp: 3 }),
	timestampAsString: timestamp('timestamp_as_string', { fsp: 3, mode: 'string' }),
	year: year('year'),
});

const coursesTable = mysqlTable('courses', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	categoryId: bigint('category_id', { unsigned: true, mode: 'number' }).references(() => courseCategoriesTable.id),
});

const courseCategoriesTable = mysqlTable('course_categories', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const orders = mysqlTable('orders', {
	id: serial('id').primaryKey(),
	region: text('region').notNull(),
	product: text('product').notNull().$default(() => 'random_string'),
	amount: int('amount').notNull(),
	quantity: int('quantity').notNull(),
});

const usersMigratorTable = mysqlTable('users12', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull(),
}, (table) => {
	return {
		name: uniqueIndex('').on(table.name).using('btree'),
	};
});

// To test aggregate functions
const aggregateTable = mysqlTable('aggregate_table', {
	id: serial('id').notNull(),
	name: text('name').notNull(),
	a: int('a'),
	b: int('b'),
	c: int('c'),
	nullOnly: int('null_only'),
});

// To test another schema and multischema
const mySchema = mysqlSchema(`mySchema`);

const usersMySchemaTable = mySchema.table('userstest', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: json('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { fsp: 2 }).notNull().defaultNow(),
});

const users2MySchemaTable = mySchema.table('users2', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	cityId: int('city_id').references(() => citiesTable.id),
});

const citiesMySchemaTable = mySchema.table('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const ENABLE_LOGGING = false;

let db: BunMySqlDatabase<typeof relations> & { $client: SQL };
const defaultDb = () => db;
let client: SQL;

const CONNECT_RETRY_INTERVAL = 250;
const CONNECT_RETRIES = 240;
const CONNECT_TIMEOUT = CONNECT_RETRIES * CONNECT_RETRY_INTERVAL;

beforeAll(async () => {
	const connectionString = requireEnv('MYSQL_CONNECTION_STRING', composeHint('mysql'));
	client = await retry(async () => {
		client = await new SQL({
			url: connectionString,
			adapter: 'mysql',
			// mysql8 defaults to caching_sha2_password; bun >=1.4 refuses the RSA key exchange without this
			allowPublicKeyRetrieval: true,
		}).connect();
		return client;
	}, {
		retries: CONNECT_RETRIES,
		factor: 1,
		minTimeout: CONNECT_RETRY_INTERVAL,
		maxTimeout: CONNECT_RETRY_INTERVAL,
		randomize: false,
		onRetry() {
			client?.end();
		},
	});
	db = drizzle({ client, logger: ENABLE_LOGGING, relations });
}, CONNECT_TIMEOUT + 10_000);

afterAll(async () => {
	await client?.end();
});

// bun can't import drizzle-kit's diff helper, so create the schema entities directly from their
// drizzle definitions instead of relying on the shared `push`. Only the column shapes used by the
// carried-over mapper / codec tests are needed (column-level PK / NOT NULL / AUTO_INCREMENT, plus
// `.as(...)` views); FKs are intentionally omitted since the tests rely on RQB relations, not DB FKs.
const push = async (schema: Record<string, any>) => {
	// Disable FK checks so a referenced table can be dropped/recreated even if leftover tables from a
	// previous run still carry FK constraints against it.
	await db.execute(sql.raw('set foreign_key_checks = 0'));
	for (const entity of Object.values(schema)) {
		if (is(entity, MySqlView)) {
			const { name, query } = getViewConfig(entity);
			await db.execute(sql.raw(`drop view if exists \`${name}\``));
			await db.execute(sql`create view ${sql.identifier(name)} as ${query!}`);
			continue;
		}

		const { name, columns } = getTableConfig(entity);
		const cols = columns.map((c) => {
			let def = `\`${c.name}\` ${c.getSQLType()}`;
			if (c.notNull) def += ' not null';
			if ((c as any).autoIncrement) def += ' auto_increment';
			if (c.primary) def += ' primary key';
			return def;
		});
		await db.execute(sql.raw(`drop table if exists \`${name}\``));
		await db.execute(sql.raw(`create table \`${name}\` (${cols.join(', ')})`));
	}
	await db.execute(sql.raw('set foreign_key_checks = 1'));
};

const mappersDate = new Date('2026-04-02T00:00:00.000Z');

describe('common', () => {
	beforeEach(async () => {
		await db.execute(sql`drop table if exists ${rqbUser} CASCADE;`);
		await db.execute(sql`drop table if exists ${rqbPost} CASCADE;`);
		await db.execute(sql`drop table if exists userstest`);
		await db.execute(sql`drop table if exists users2`);
		await db.execute(sql`drop table if exists cities`);
		await db.execute(sql`drop table if exists \`all_types\``);
		await db.execute(sql`drop schema if exists \`mySchema\``);
		await db.execute(sql`create schema if not exists \`mySchema\``);

		await db.execute(
			sql`
				create table userstest (
					id serial primary key,
					name text not null,
					verified boolean not null default false,
					jsonb json,
					created_at timestamp not null default now()
				)
			`,
		);

		await db.execute(
			sql`
				create table cities (
					id serial primary key,
					name text not null
				)
			`,
		);

		await db.execute(
			sql`
				create table users2 (
					id serial primary key,
					name text not null,
					city_id bigint unsigned references cities(id)
				)
			`,
		);

		await db.execute(
			sql`
				create table \`mySchema\`.\`userstest\` (
					\`id\` serial primary key,
					\`name\` text not null,
					\`verified\` boolean not null default false,
					\`jsonb\` json,
					\`created_at\` timestamp not null default now()
				)
			`,
		);

		await db.execute(
			sql`
				create table \`mySchema\`.\`cities\` (
					\`id\` serial primary key,
					\`name\` text not null
				)
			`,
		);

		await db.execute(
			sql`
				create table \`mySchema\`.\`users2\` (
					\`id\` serial primary key,
					\`name\` text not null,
					\`city_id\` bigint unsigned references \`mySchema\`.\`cities\`(\`id\`)
				)
			`,
		);

		await db.execute(sql`
			CREATE TABLE ${rqbUser} (
					\`id\` SERIAL PRIMARY KEY NOT NULL,
					\`name\` TEXT NOT NULL,
					\`created_at\` TIMESTAMP NOT NULL
				 )
		`);
		await db.execute(sql`
			CREATE TABLE ${rqbPost} ( 
					\`id\` SERIAL PRIMARY KEY NOT NULL,
					\`user_id\` BIGINT(20) UNSIGNED NOT NULL,
					\`content\` TEXT,
					\`created_at\` TIMESTAMP NOT NULL
			)
		`);
	});

	async function setupReturningFunctionsTest(db: MySqlAsyncDatabase<any, any>) {
		await db.execute(sql`drop table if exists \`users_default_fn\``);
		await db.execute(
			sql`
				create table \`users_default_fn\` (
					\`id\` varchar(256) primary key,
					\`name\` text not null
				);
			`,
		);
	}

	async function setupSetOperationTest(db: MySqlAsyncDatabase<any, any>) {
		await db.execute(sql`drop table if exists \`users2\``);
		await db.execute(sql`drop table if exists \`cities\``);

		await db.execute(
			sql`
				create table \`cities\` (
					\`id\` serial primary key,
					\`name\` text not null
				)
			`,
		);

		await db.execute(
			sql`
				create table \`users2\` (
					\`id\` serial primary key,
					\`name\` text not null,
					\`city_id\` bigint unsigned references \`cities\`(\`id\`)
				)
			`,
		);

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

	async function setupAggregateFunctionsTest(db: MySqlAsyncDatabase<any, any>) {
		await db.execute(sql`drop table if exists \`aggregate_table\``);
		await db.execute(
			sql`
				create table \`aggregate_table\` (
					\`id\` integer primary key auto_increment not null,
					\`name\` text not null,
					\`a\` integer,
					\`b\` integer,
					\`c\` integer,
					\`null_only\` integer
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

	test('table config: unsigned ints', async () => {
		const unsignedInts = mysqlTable('cities1', {
			bigint: bigint('bigint', { mode: 'number', unsigned: true }),
			int: int('int', { unsigned: true }),
			smallint: smallint('smallint', { unsigned: true }),
			mediumint: mediumint('mediumint', { unsigned: true }),
			tinyint: tinyint('tinyint', { unsigned: true }),
		});

		const tableConfig = getTableConfig(unsignedInts);

		const bigintColumn = tableConfig.columns.find((c) => c.name === 'bigint')!;
		const intColumn = tableConfig.columns.find((c) => c.name === 'int')!;
		const smallintColumn = tableConfig.columns.find((c) => c.name === 'smallint')!;
		const mediumintColumn = tableConfig.columns.find((c) => c.name === 'mediumint')!;
		const tinyintColumn = tableConfig.columns.find((c) => c.name === 'tinyint')!;

		expect(bigintColumn.getSQLType()).toStrictEqual('bigint unsigned');
		expect(intColumn.getSQLType()).toStrictEqual('int unsigned');
		expect(smallintColumn.getSQLType()).toStrictEqual('smallint unsigned');
		expect(mediumintColumn.getSQLType()).toStrictEqual('mediumint unsigned');
		expect(tinyintColumn.getSQLType()).toStrictEqual('tinyint unsigned');
	});

	test('table config: signed ints', async () => {
		const unsignedInts = mysqlTable('cities1', {
			bigint: bigint('bigint', { mode: 'number' }),
			int: int('int'),
			smallint: smallint('smallint'),
			mediumint: mediumint('mediumint'),
			tinyint: tinyint('tinyint'),
		});

		const tableConfig = getTableConfig(unsignedInts);

		const bigintColumn = tableConfig.columns.find((c) => c.name === 'bigint')!;
		const intColumn = tableConfig.columns.find((c) => c.name === 'int')!;
		const smallintColumn = tableConfig.columns.find((c) => c.name === 'smallint')!;
		const mediumintColumn = tableConfig.columns.find((c) => c.name === 'mediumint')!;
		const tinyintColumn = tableConfig.columns.find((c) => c.name === 'tinyint')!;

		expect(bigintColumn.getSQLType()).toStrictEqual('bigint');
		expect(intColumn.getSQLType()).toStrictEqual('int');
		expect(smallintColumn.getSQLType()).toStrictEqual('smallint');
		expect(mediumintColumn.getSQLType()).toStrictEqual('mediumint');
		expect(tinyintColumn.getSQLType()).toStrictEqual('tinyint');
	});

	test('table config: foreign keys name', async () => {
		const table = mysqlTable('cities', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		}, (t) => ({
			f: foreignKey({ foreignColumns: [t.id], columns: [t.id], name: 'custom_fk' }),
		}));

		const tableConfig = getTableConfig(table);

		expect(tableConfig.foreignKeys).toHaveLength(1);
		expect(tableConfig.foreignKeys[0]!.getName()).toStrictEqual('custom_fk');
	});

	test('table configs: unique third param', async () => {
		const cities1Table = mysqlTable('cities1', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		}, (t) => ({
			f: unique('custom_name').on(t.name, t.state),
			f1: unique('custom_name1').on(t.name, t.state),
		}));

		const tableConfig = getTableConfig(cities1Table);

		expect(tableConfig.uniqueConstraints).toHaveLength(2);

		expect(tableConfig.uniqueConstraints[0]?.name).toStrictEqual('custom_name');
		expect(tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name)).toStrictEqual(['name', 'state']);

		expect(tableConfig.uniqueConstraints[1]?.name).toStrictEqual('custom_name1');
		expect(tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name)).toStrictEqual(['name', 'state']);
	});

	test('table configs: unique in column', async () => {
		const cities1Table = mysqlTable('cities1', {
			id: serial('id').primaryKey(),
			name: text('name').notNull().unique(),
			state: text('state').unique('custom'),
			field: text('field').unique('custom_field'),
		});

		const tableConfig = getTableConfig(cities1Table);

		const columnName = tableConfig.columns.find((it) => it.name === 'name');
		expect(columnName?.uniqueName).toStrictEqual(undefined);
		expect(columnName?.isUnique).toBeTruthy();

		const columnState = tableConfig.columns.find((it) => it.name === 'state');
		expect(columnState?.uniqueName).toStrictEqual('custom');
		expect(columnState?.isUnique).toBeTruthy();

		const columnField = tableConfig.columns.find((it) => it.name === 'field');
		expect(columnField?.uniqueName).toStrictEqual('custom_field');
		expect(columnField?.isUnique).toBeTruthy();
	});

	test('select all fields', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const result = await db.select().from(usersTable);

		expect(result[0]!.createdAt).toBeInstanceOf(Date);
		// not timezone based timestamp, thats why it should not work here
		// t.assert(Math.abs(result[0]!.createdAt.getTime() - now) < 2000);
		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	test('select sql', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db.select({
			name: sql`upper(${usersTable.name})`,
		}).from(usersTable);

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('select typed sql', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db.select({
			name: sql<string>`upper(${usersTable.name})`,
		}).from(usersTable);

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
		const usersDistinctTable = mysqlTable('users_distinct', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${usersDistinctTable}`);
		await db.execute(sql`create table ${usersDistinctTable} (id int, name text)`);

		await db.insert(usersDistinctTable).values([
			{ id: 1, name: 'John' },
			{ id: 1, name: 'John' },
			{ id: 2, name: 'John' },
			{ id: 1, name: 'Jane' },
		]);
		const users = await db.selectDistinct().from(usersDistinctTable).orderBy(
			usersDistinctTable.id,
			usersDistinctTable.name,
		);

		await db.execute(sql`drop table ${usersDistinctTable}`);

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }, { id: 1, name: 'John' }, { id: 2, name: 'John' }]);
	});

	test('insert returning sql', async () => {
		const result = await db.insert(usersTable).values({ name: 'John' });

		expect(result['lastInsertRowid']).toStrictEqual(1);
	});

	test('delete returning sql', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db.delete(usersTable).where(eq(usersTable.name, 'John'));

		expect(users['affectedRows']).toStrictEqual(1);
	});

	test('update returning sql', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const users = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John'));

		expect(users['affectedRows']).toStrictEqual(1);
	});

	test('update with returning all fields', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const updatedUsers = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John'));

		const users = await db.select().from(usersTable).where(eq(usersTable.id, 1));

		expect(updatedUsers['affectedRows']).toStrictEqual(1);

		expect(users[0]!.createdAt).toBeInstanceOf(Date);
		// not timezone based timestamp, thats why it should not work here
		// t.assert(Math.abs(users[0]!.createdAt.getTime() - now) < 2000);
		expect(users).toStrictEqual([{
			id: 1,
			name: 'Jane',
			verified: false,
			jsonb: null,
			createdAt: users[0]!.createdAt,
		}]);
	});

	test('update with returning partial', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const updatedUsers = await db.update(usersTable).set({ name: 'Jane' }).where(eq(usersTable.name, 'John'));

		const users = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(
			eq(usersTable.id, 1),
		);

		expect(updatedUsers['affectedRows']).toStrictEqual(1);

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }]);
	});

	test('delete with returning all fields', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const deletedUser = await db.delete(usersTable).where(eq(usersTable.name, 'John'));

		expect(deletedUser['affectedRows']).toStrictEqual(1);
	});

	test('delete with returning partial', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const deletedUser = await db.delete(usersTable).where(eq(usersTable.name, 'John'));

		expect(deletedUser['affectedRows']).toStrictEqual(1);
	});

	test('insert + select', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const result = await db.select().from(usersTable);
		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);

		await db.insert(usersTable).values({ name: 'Jane' });
		const result2 = await db.select().from(usersTable);
		expect(result2).toStrictEqual([
			{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result2[0]!.createdAt },
			{ id: 2, name: 'Jane', verified: false, jsonb: null, createdAt: result2[1]!.createdAt },
		]);
	});

	test('json insert', async () => {
		await db.insert(usersTable).values({ name: 'John', jsonb: ['foo', 'bar'] });
		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
			jsonb: usersTable.jsonb,
		}).from(usersTable);

		expect(result).toStrictEqual([{ id: 1, name: 'John', jsonb: ['foo', 'bar'] }]);
	});

	test('insert with overridden default values', async () => {
		await db.insert(usersTable).values({ name: 'John', verified: true });
		const result = await db.select().from(usersTable);

		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: true,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list', async () => {
		const table = mysqlTable('column_selection', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			note: text('note'),
		});

		await db.execute(sql`drop table if exists ${table}`);
		await db.execute(
			sql`create table ${table} (id serial primary key, name text not null, verified boolean not null default false, note text)`,
		);

		await db.insert(table, 'name').values([{ name: 'John' }, { name: 'Jane' }]);
		await db.insert(table, 'name', 'note').values({ name: 'Jack' });
		await db.insert(table, 'note', 'name').values({ name: 'Jill', note: 'hi' });

		const result = await db.select().from(table).orderBy(table.id);
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false, note: null },
			{ id: 2, name: 'Jane', verified: false, note: null },
			{ id: 3, name: 'Jack', verified: false, note: null },
			{ id: 4, name: 'Jill', verified: false, note: 'hi' },
		]);

		await db.execute(sql`drop table ${table}`);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list - select', async () => {
		const src = mysqlTable('column_selection_select_src', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});
		const dst = mysqlTable('column_selection_select_dst', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
		});

		await db.execute(sql`drop table if exists ${src}`);
		await db.execute(sql`drop table if exists ${dst}`);
		await db.execute(sql`create table ${src} (id int primary key, name text not null)`);
		await db.execute(
			sql`create table ${dst} (id serial primary key, name text not null, verified boolean not null default false)`,
		);

		await db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

		await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id));

		const result = await db.select().from(dst).orderBy(dst.id);
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false },
			{ id: 2, name: 'Jane', verified: false },
		]);

		await db.execute(sql`drop table ${src}`);
		await db.execute(sql`drop table ${dst}`);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test('insert with explicit column list - on duplicate key update', async () => {
		const table = mysqlTable('column_selection_conflict', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			note: text('note'),
		});

		await db.execute(sql`drop table if exists ${table}`);
		await db.execute(sql`create table ${table} (id int primary key, name text not null, note text)`);

		await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' });
		await db
			.insert(table, 'id', 'name')
			.values({ id: 1, name: 'Jane' })
			.onDuplicateKeyUpdate({ set: { name: 'Updated' } });

		const result = await db.select().from(table);
		expect(result).toStrictEqual([{ id: 1, name: 'Updated', note: null }]);

		await db.execute(sql`drop table ${table}`);
	});

	test('insert many', async () => {
		await db.insert(usersTable).values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);
		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
			jsonb: usersTable.jsonb,
			verified: usersTable.verified,
		}).from(usersTable);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', jsonb: null, verified: false },
			{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
			{ id: 3, name: 'Jane', jsonb: null, verified: false },
			{ id: 4, name: 'Austin', jsonb: null, verified: true },
		]);
	});

	test('insert many with returning', async () => {
		const result = await db.insert(usersTable).values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);

		expect(result['affectedRows']).toStrictEqual(4);
	});

	test('select with group by as field', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.name);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }]);
	});

	test('select with exists', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const user = alias(usersTable, 'user');
		const result = await db.select({ name: usersTable.name }).from(usersTable).where(
			exists(
				db.select({ one: sql`1` }).from(user).where(and(eq(usersTable.name, 'John'), eq(user.id, usersTable.id))),
			),
		);

		expect(result).toStrictEqual([{ name: 'John' }]);
	});

	test('select with group by as sql', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(sql`${usersTable.name}`);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }]);
	});

	test('$default function', async () => {
		await db.execute(sql`drop table if exists \`orders\``);
		await db.execute(
			sql`
				create table \`orders\` (
					\`id\` serial primary key,
					\`region\` text not null,
					\`product\` text not null,
					\`amount\` int not null,
					\`quantity\` int not null
				)
			`,
		);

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

	test('$default with empty array', async () => {
		await db.execute(sql`drop table if exists \`s_orders\``);
		await db.execute(
			sql`
				create table \`s_orders\` (
					\`id\` serial primary key,
					\`region\` text default ('Ukraine'),
					\`product\` text not null
				)
			`,
		);

		const users = mysqlTable('s_orders', {
			id: serial('id').primaryKey(),
			region: text('region').default('Ukraine'),
			product: text('product').$defaultFn(() => 'random_string'),
		});

		await db.insert(users).values({});
		const selectedOrder = await db.select().from(users);

		expect(selectedOrder).toStrictEqual([{
			id: 1,
			region: 'Ukraine',
			product: 'random_string',
		}]);
	});

	test('select with group by as sql + column', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(sql`${usersTable.name}`, usersTable.id);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	});

	test('select with group by as column + sql', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, sql`${usersTable.name}`);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	});

	test('select with group by complex query', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, sql`${usersTable.name}`)
			.orderBy(asc(usersTable.name))
			.limit(1);

		expect(result).toStrictEqual([{ name: 'Jane' }]);
	});

	test('build query', async () => {
		const query = db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable)
			.groupBy(usersTable.id, usersTable.name)
			.toSQL();

		expect(query).toStrictEqual({
			sql: `select \`id\`, \`name\` from \`userstest\` group by \`userstest\`.\`id\`, \`userstest\`.\`name\``,
			params: [],
		});
	});

	test('Query check: Insert all defaults in 1 row', async () => {
		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		const query = db
			.insert(users)
			.values({})
			.toSQL();

		expect(query).toStrictEqual({
			sql: 'insert into `users` (`id`, `name`, `state`) values (default, default, default)',
			params: [],
		});
	});

	test('Query check: Insert all defaults in multiple rows', async () => {
		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state').default('UA'),
		});

		const query = db
			.insert(users)
			.values([{}, {}])
			.toSQL();

		expect(query).toStrictEqual({
			sql:
				'insert into `users` (`id`, `name`, `state`) values (default, default, default), (default, default, default)',
			params: [],
		});
	});

	test('Insert all defaults in 1 row', async () => {
		const users = mysqlTable('empty_insert_single', {
			id: serial('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table ${users} (id serial primary key, name text default ('Dan'), state text)`,
		);

		await db.insert(users).values({});

		const res = await db.select().from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'Dan', state: null }]);
	});

	test('Insert all defaults in multiple rows', async () => {
		const users = mysqlTable('empty_insert_multiple', {
			id: serial('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table ${users} (id serial primary key, name text default ('Dan'), state text)`,
		);

		await db.insert(users).values([{}, {}]);

		const res = await db.select().from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'Dan', state: null }, { id: 2, name: 'Dan', state: null }]);
	});

	test('build query insert with onDuplicate', async () => {
		const query = db.insert(usersTable)
			.values({ name: 'John', jsonb: ['foo', 'bar'] })
			.onDuplicateKeyUpdate({ set: { name: 'John1' } })
			.toSQL();

		expect(query).toStrictEqual({
			sql:
				'insert into `userstest` (`id`, `name`, `verified`, `jsonb`, `created_at`) values (default, ?, default, ?, default) on duplicate key update `name` = ?',
			params: ['John', '["foo","bar"]', 'John1'],
		});
	});

	test('insert with onDuplicate', async () => {
		await db.insert(usersTable)
			.values({ name: 'John' });

		await db.insert(usersTable)
			.values({ id: 1, name: 'John' })
			.onDuplicateKeyUpdate({ set: { name: 'John1' } });

		const res = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(
			eq(usersTable.id, 1),
		);

		expect(res).toStrictEqual([{ id: 1, name: 'John1' }]);
	});

	test('insert conflict', async () => {
		await db.insert(usersTable)
			.values({ name: 'John' });

		await expect((async () => {
			await db.insert(usersTable).values({ id: 1, name: 'John1' });
		})()).rejects.toThrowError();
	});

	test('insert conflict with ignore', async () => {
		await db.insert(usersTable)
			.values({ name: 'John' });

		await db.insert(usersTable)
			.ignore()
			.values({ id: 1, name: 'John1' });

		const res = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(
			eq(usersTable.id, 1),
		);

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('insert sql', async () => {
		await db.insert(usersTable).values({ name: sql`${'John'}` });
		const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable);
		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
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
		const mysqlTable = mysqlTableCreator((name) => `prefixed_${name}`);

		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`create table ${users} (id serial primary key, name text not null)`);

		const customers = alias(users, 'customer');

		await db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
		const result = await db
			.select().from(users)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(users.id, 10));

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

		await db.execute(sql`drop table ${users}`);
	});

	test('select from alias', async () => {
		const mysqlTable = mysqlTableCreator((name) => `prefixed_${name}`);

		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`create table ${users} (id serial primary key, name text not null)`);

		const user = alias(users, 'user');
		const customers = alias(users, 'customer');

		await db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
		const result = await db
			.select()
			.from(user)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(user.id, 10));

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

		await db.execute(sql`drop table ${users}`);
	});

	test('insert with spaces', async () => {
		await db.insert(usersTable).values({ name: sql`'Jo   h     n'` });
		const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable);

		expect(result).toStrictEqual([{ id: 1, name: 'Jo   h     n' }]);
	});

	test('prepared statement', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const statement = db.select({
			id: usersTable.id,
			name: usersTable.name,
		}).from(usersTable)
			.prepare();
		const result = await statement.execute();

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('insert: placeholders on columns with encoder', async () => {
		const date = new Date('2024-08-07T15:30:00Z');

		const statement = db.insert(usersTable).values({
			name: 'John',
			createdAt: sql.placeholder('createdAt'),
		}).prepare();

		await statement.execute({ createdAt: date });

		const result = await db
			.select({
				id: usersTable.id,
				createdAt: usersTable.createdAt,
			})
			.from(usersTable);

		expect(result).toStrictEqual([
			{ id: 1, createdAt: date },
		]);
	});

	test('prepared statement reuse', async () => {
		const stmt = db.insert(usersTable).values({
			verified: true,
			name: sql.placeholder('name'),
		}).prepare();

		for (let i = 0; i < 10; i++) {
			await stmt.execute({ name: `John ${i}` });
		}

		const result = await db.select({
			id: usersTable.id,
			name: usersTable.name,
			verified: usersTable.verified,
		}).from(usersTable);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John 0', verified: true },
			{ id: 2, name: 'John 1', verified: true },
			{ id: 3, name: 'John 2', verified: true },
			{ id: 4, name: 'John 3', verified: true },
			{ id: 5, name: 'John 4', verified: true },
			{ id: 6, name: 'John 5', verified: true },
			{ id: 7, name: 'John 6', verified: true },
			{ id: 8, name: 'John 7', verified: true },
			{ id: 9, name: 'John 8', verified: true },
			{ id: 10, name: 'John 9', verified: true },
		]);
	});

	test('prepared statement with placeholder in .where', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const stmt = db.select({
			id: usersTable.id,
			name: usersTable.name,
		}).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare();
		const result = await stmt.execute({ id: 1 });

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('prepared statement with placeholder in .limit', async () => {
		await db.insert(usersTable).values({ name: 'John' });
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.limit(sql.placeholder('limit'))
			.prepare();

		const result = await stmt.execute({ id: 1, limit: 1 });

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
		expect(result).toHaveLength(1);
	});

	test('prepared statement with placeholder in .offset', async () => {
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]);
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.limit(sql.placeholder('limit'))
			.offset(sql.placeholder('offset'))
			.prepare();

		const result = await stmt.execute({ limit: 1, offset: 1 });

		expect(result).toStrictEqual([{ id: 2, name: 'John1' }]);
	});

	test('prepared statement built using $dynamic', async () => {
		function withLimitOffset(qb: any) {
			return qb.limit(sql.placeholder('limit')).offset(sql.placeholder('offset'));
		}

		await db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]);
		const stmt = db
			.select({
				id: usersTable.id,
				name: usersTable.name,
			})
			.from(usersTable)
			.$dynamic();
		withLimitOffset(stmt).prepare('stmt_limit');

		const result = await stmt.execute({ limit: 1, offset: 1 });

		expect(result).toStrictEqual([{ id: 2, name: 'John1' }]);
		expect(result).toHaveLength(1);
	});

	test('migrator', async () => {
		await db.execute(sql`drop table if exists cities_migration`);
		await db.execute(sql`drop table if exists users_migration`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists __drizzle_migrations`);

		await migrate.mysql(db, { migrationsFolder: './drizzle2/mysql' });

		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

		const result = await db.select().from(usersMigratorTable);

		expect(result).toStrictEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table cities_migration`);
		await db.execute(sql`drop table users_migration`);
		await db.execute(sql`drop table users12`);
		await db.execute(sql`drop table __drizzle_migrations`);
	});

	test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async () => {
		const users = mysqlTable('migration_users', {
			id: serial('id').primaryKey(),
			name: text().notNull(),
			email: text().notNull(),
			age: int(),
		});

		const users2 = mysqlTable('migration_users2', {
			id: serial('id').primaryKey(),
			name: text().notNull(),
			email: text().notNull(),
			age: int(),
		});

		await db.execute(sql`drop table if exists \`__drizzle_migrations\`;`);
		await db.execute(sql`drop table if exists ${users};`);
		await db.execute(sql`drop table if exists ${users2};`);

		// create migration directory
		const migrationDir = './migrations/bun-mysql';
		if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
		mkdirSync(migrationDir, { recursive: true });

		// first branch
		mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240101010101_initial/migration.sql`,
			'CREATE TABLE `migration_users` (\n`id` serial PRIMARY KEY NOT NULL,\n`name` text NOT NULL,\n`email` text NOT NULL\n);',
		);
		mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240303030303_third/migration.sql`,
			'ALTER TABLE `migration_users` ADD COLUMN `age` INT;',
		);

		await migrate.mysql(db, { migrationsFolder: migrationDir });
		await db.insert(users).values({ name: 'John', email: '', age: 30 });
		const res1 = await db.select().from(users);

		// second migration was not applied yet
		await expect((async () => await db.insert(users2).values({ name: 'John', email: '', age: 30 }))()).rejects
			.toThrowError();

		// insert migration with earlier timestamp
		mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
		writeFileSync(
			`${migrationDir}/20240202020202_second/migration.sql`,
			'CREATE TABLE `migration_users2` (\n`id` serial PRIMARY KEY NOT NULL,\n`name` text NOT NULL,\n`email` text NOT NULL\n,`age` INT\n);',
		);
		await migrate.mysql(db, { migrationsFolder: migrationDir });

		await db.insert(users2).values({ name: 'John', email: '', age: 30 });
		const res2 = await db.select().from(users2);

		const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
		expect(res1).toStrictEqual(expected);
		expect(res2).toStrictEqual(expected);

		rmSync(migrationDir, { recursive: true });
	});

	// TODO: Breaks further tests
	test.todo('managing multiple databases #1', async () => {
		await db.execute('drop database if exists drizzle1;');
		await db.execute('create database drizzle1;');
		await db.execute('drop database if exists drizzle2;');
		await db.execute('create database drizzle2;');

		await db.execute(`use drizzle1`);
		await migrate.mysql(db, { migrationsFolder: './drizzle2/mysql' });

		// drizzle1
		// session.transaction(), which calls client.begin(), spawns a new connection that resets the database context back to the default db from connection string
		// After the migration completes, subsequent queries on db are running against the default db from connection string, not drizzle1
		await db.execute(`use drizzle1`);
		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result1 = await db.select().from(usersMigratorTable);

		await db.execute(`use drizzle2`);
		await migrate.mysql(db, { migrationsFolder: './drizzle2/mysql' });

		// drizzle2
		// session.transaction(), which calls client.begin(), spawns a new connection that resets the database context back to the default db from connection string
		// After the migration completes, subsequent queries on db are running against the default db from connection string, not drizzle2
		await db.execute(`use drizzle2`);
		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result2 = await db.select().from(usersMigratorTable);

		await db.execute('drop database drizzle1;');
		await db.execute('drop database drizzle2;');

		expect(result1).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		expect(result2).toEqual([{ id: 1, name: 'John', email: 'email' }]);
	});

	// TODO: Breaks further tests
	test.skip('managing multiple databases #2', async () => {
		await db.execute('create database if not exists drizzle1;');
		await db.execute('create database if not exists drizzle2;');

		const client1 = await new SQL({
			url: process.env['MYSQL_CONNECTION_STRING'],
			adapter: 'mysql',
			allowPublicKeyRetrieval: true,
			bigint: true,
			database: 'drizzle1',
		}).connect();

		const client2 = await new SQL({
			url: process.env['MYSQL_CONNECTION_STRING'],
			adapter: 'mysql',
			allowPublicKeyRetrieval: true,
			bigint: true,
			database: 'drizzle2',
		}).connect();

		const db1 = drizzle({ client: client1 });
		const db2 = drizzle({ client: client2 });

		await migrate.mysql(db1, { migrationsFolder: './drizzle2/mysql' });
		await migrate.mysql(db2, { migrationsFolder: './drizzle2/mysql' });

		// drizzle1
		await db1.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result1 = await db1.select().from(usersMigratorTable);

		// drizzle2
		await db2.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
		const result2 = await db2.select().from(usersMigratorTable);

		await client1.unsafe('drop database drizzle1;');
		await client2.unsafe('drop database drizzle2;');

		expect(result1).toEqual([{ id: 1, name: 'John', email: 'email' }]);
		expect(result2).toEqual([{ id: 1, name: 'John', email: 'email' }]);
	});

	test('insert via db.execute + select via db.execute', async () => {
		await db.execute(sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`);

		const result: Record<string, unknown>[] = await db.execute<{ id: number; name: string }>(
			sql`select id, name from ${usersTable}`,
		);
		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/4464
	test('db.execute modes', async () => {
		const users = mysqlTable('users_execute_modes_1', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});

		await push({ users });

		await db.insert(users).values([
			{
				id: 1,
				name: 'First',
			},
			{
				id: 2,
				name: 'Second',
			},
		]);

		const rObj = await db.execute<{ id: number; name: string }>(
			sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
			'objects',
		);
		const rArr = await db.execute<[number, string]>(
			sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
			'arrays',
		);

		Expect<Equal<{ id: number; name: string }[], typeof rObj>>;
		Expect<Equal<[number, string][], typeof rArr>>;

		expect(rObj).toStrictEqual([
			{
				id: 1,
				name: 'First',
			},
			{
				id: 2,
				name: 'Second',
			},
		]);
		expect(rArr).toStrictEqual([[1, 'First'], [2, 'Second']]);
	});

	test('insert via db.execute w/ query builder', async () => {
		const inserted = await db.execute<never>(
			db.insert(usersTable).values({ name: 'John' }),
		);
		expect(inserted['affectedRows']).toStrictEqual(1);
	});

	test('insert + select all possible dates', async () => {
		await db.execute(sql`drop table if exists \`datestable\``);
		await db.execute(
			sql`
				create table \`datestable\` (
					\`date\` date,
					\`date_as_string\` date,
					\`time\` time,
					\`datetime\` datetime,
					\`datetime_as_string\` datetime,
					\`timestamp\` timestamp(3),
					\`timestamp_as_string\` timestamp(3),
					\`year\` year
				)
			`,
		);

		const date = new Date('2022-11-11');
		const dateWithMilliseconds = new Date('2022-11-11 12:12:12.123');

		await db.insert(datesTable).values({
			date: date,
			dateAsString: '2022-11-11',
			time: '12:12:12',
			datetime: date,
			year: 22,
			datetimeAsString: '2022-11-11 12:12:12',
			timestamp: dateWithMilliseconds,
			timestampAsString: '2022-11-11 12:12:12.123',
		});

		const res = await db.select().from(datesTable);

		expect(res[0]?.date).toBeInstanceOf(Date);
		expect(res[0]?.datetime).toBeInstanceOf(Date);
		expect(typeof res[0]?.dateAsString).toStrictEqual('string');
		expect(typeof res[0]?.datetimeAsString).toStrictEqual('string');

		expect(res).toStrictEqual([{
			date: new Date('2022-11-11'),
			dateAsString: '2022-11-11',
			time: '12:12:12',
			datetime: new Date('2022-11-11'),
			year: 2022,
			datetimeAsString: '2022-11-11 12:12:12',
			timestamp: new Date('2022-11-11 12:12:12.123'),
			timestampAsString: '2022-11-11 12:12:12.123',
		}]);

		await db.execute(sql`drop table if exists \`datestable\``);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/1442
	test('date and time columns keep UTC values regardless of process timezone', async () => {
		const datesTable = mysqlTable('dates_tz', {
			id: int('id').primaryKey(),
			date: date('date').notNull(),
			dateStr: date('date_str', { mode: 'string' }).notNull(),
			datetime: datetime('datetime', { fsp: 3 }).notNull(),
			datetimeStr: datetime('datetime_str', { fsp: 3, mode: 'string' }).notNull(),
			timestamp: timestamp('timestamp', { fsp: 3 }).notNull(),
			timestampStr: timestamp('timestamp_str', { fsp: 3, mode: 'string' }).notNull(),
			time: time('time', { fsp: 3 }).notNull(),
			year: year('year').notNull(),
		});
		const db = drizzle({
			client,
			logger: ENABLE_LOGGING,
			relations: defineRelations({ datesTable }, (r) => ({
				datesTable: { self: r.many.datesTable({ from: r.datesTable.id, to: r.datesTable.id }) },
			})),
		});

		await db.execute(sql`drop table if exists ${datesTable}`);
		await db.execute(sql`
			create table ${datesTable} (
				\`id\` int primary key,
				\`date\` date not null,
				\`date_str\` date not null,
				\`datetime\` datetime(3) not null,
				\`datetime_str\` datetime(3) not null,
				\`timestamp\` timestamp(3) not null,
				\`timestamp_str\` timestamp(3) not null,
				\`time\` time(3) not null,
				\`year\` year not null
			)
		`);

		const startOfDay = new Date('2022-11-11T00:00:00.000Z');
		const endOfDay = new Date('2022-11-11T23:59:59.999Z');
		const rows = [{
			id: 1,
			date: new Date('2022-11-11'),
			dateStr: '2022-11-11',
			datetime: startOfDay,
			datetimeStr: '2022-11-11 00:00:00.000',
			timestamp: startOfDay,
			timestampStr: '2022-11-11 00:00:00.000',
			time: '00:00:00.000',
			year: 2022,
		}, {
			id: 2,
			date: new Date('2022-11-11'),
			dateStr: '2022-11-11',
			datetime: endOfDay,
			datetimeStr: '2022-11-11 23:59:59.999',
			timestamp: endOfDay,
			timestampStr: '2022-11-11 23:59:59.999',
			time: '23:59:59.999',
			year: 2022,
		}];

		// `bun` decodes string-mode `datetime`, `timestamp` from `Date`s (driver quirk): zero fractional seconds are dropped.
		// Nested relations are decoded from JSON text and keep them
		const decoded = rows.map((row) => ({
			...row,
			datetimeStr: row.datetimeStr.replace(/\.000$/, ''),
			timestampStr: row.timestampStr.replace(/\.000$/, ''),
		}));

		const originalTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		try {
			for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati']) {
				process.env['TZ'] = tz;

				await db.delete(datesTable);
				await db.insert(datesTable).values(rows.map((row) => ({ ...row, date: row.datetime })));

				const stored = await db.select({
					id: datesTable.id,
					date: sql<string>`cast(${datesTable.date} as char)`,
					datetime: sql<string>`cast(${datesTable.datetime} as char)`,
					timestamp: sql<string>`cast(${datesTable.timestamp} as char)`,
				}).from(datesTable).orderBy(datesTable.id);
				expect({ tz, stored }).toStrictEqual({
					tz,
					stored: rows.map((row) => ({
						id: row.id,
						date: row.dateStr,
						datetime: row.datetimeStr,
						timestamp: row.timestampStr,
					})),
				});

				expect({ tz, res: await db.select().from(datesTable).orderBy(datesTable.id) }).toStrictEqual({
					tz,
					res: decoded,
				});
				expect({
					tz,
					res: await db.select().from(datesTable).where(eq(datesTable.date, endOfDay)).orderBy(datesTable.id),
				}).toStrictEqual({ tz, res: decoded });
				expect({ tz, res: await db.select().from(datesTable).where(eq(datesTable.datetime, endOfDay)) })
					.toStrictEqual({ tz, res: [decoded[1]!] });
				expect({ tz, res: await db.select().from(datesTable).where(eq(datesTable.timestamp, startOfDay)) })
					.toStrictEqual({ tz, res: [decoded[0]!] });

				expect({ tz, res: await db.query.datesTable.findMany({ orderBy: { id: 'asc' }, with: { self: true } }) })
					.toStrictEqual({ tz, res: decoded.map((row, i) => ({ ...row, self: [rows[i]!] })) });
			}
		} finally {
			process.env['TZ'] = originalTz;
			await db.execute(sql`drop table if exists ${datesTable}`);
		}
	});

	const tableWithEnums = mysqlTable('enums_test_case', {
		id: serial('id').primaryKey(),
		enum1: mysqlEnum('enum1', ['a', 'b', 'c']).notNull(),
		enum2: mysqlEnum('enum2', ['a', 'b', 'c']).default('a'),
		enum3: mysqlEnum('enum3', ['a', 'b', 'c']).notNull().default('b'),
	});

	test('Mysql enum as ts enum', async () => {
		enum Test {
			a = 'a',
			b = 'b',
			c = 'c',
		}

		const tableWithTsEnums = mysqlTable('enums_test_case', {
			id: serial('id').primaryKey(),
			enum1: mysqlEnum('enum1', Test).notNull(),
			enum2: mysqlEnum('enum2', Test).default(Test.a),
			enum3: mysqlEnum('enum3', Test).notNull().default(Test.b),
		});

		await db.execute(sql`drop table if exists \`enums_test_case\``);

		await db.execute(sql`
			create table \`enums_test_case\` (
				\`id\` serial primary key,
				\`enum1\` ENUM('a', 'b', 'c') not null,
				\`enum2\` ENUM('a', 'b', 'c') default 'a',
				\`enum3\` ENUM('a', 'b', 'c') not null default 'b'
			)
		`);

		await db.insert(tableWithTsEnums).values([
			{ id: 1, enum1: Test.a, enum2: Test.b, enum3: Test.c },
			{ id: 2, enum1: Test.a, enum3: Test.c },
			{ id: 3, enum1: Test.a },
		]);

		const res = await db.select().from(tableWithTsEnums);

		await db.execute(sql`drop table \`enums_test_case\``);

		expect(res).toStrictEqual([
			{ id: 1, enum1: 'a' as Test, enum2: 'b' as Test, enum3: 'c' as Test },
			{ id: 2, enum1: 'a' as Test, enum2: 'a' as Test, enum3: 'c' as Test },
			{ id: 3, enum1: 'a' as Test, enum2: 'a' as Test, enum3: 'b' as Test },
		]);
	});

	test('Mysql enum test case #1', async () => {
		await db.execute(sql`drop table if exists \`enums_test_case\``);

		await db.execute(sql`
			create table \`enums_test_case\` (
				\`id\` serial primary key,
				\`enum1\` ENUM('a', 'b', 'c') not null,
				\`enum2\` ENUM('a', 'b', 'c') default 'a',
				\`enum3\` ENUM('a', 'b', 'c') not null default 'b'
			)
		`);

		await db.insert(tableWithEnums).values([
			{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
			{ id: 2, enum1: 'a', enum3: 'c' },
			{ id: 3, enum1: 'a' },
		]);

		const res = await db.select().from(tableWithEnums);

		await db.execute(sql`drop table \`enums_test_case\``);

		expect(res).toStrictEqual([
			{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
			{ id: 2, enum1: 'a', enum2: 'a', enum3: 'c' },
			{ id: 3, enum1: 'a', enum2: 'a', enum3: 'b' },
		]);
	});

	test('left join (flat object fields)', async () => {
		await db.insert(citiesTable)
			.values([{ name: 'Paris' }, { name: 'London' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

		const res = await db.select({
			userId: users2Table.id,
			userName: users2Table.name,
			cityId: citiesTable.id,
			cityName: citiesTable.name,
		}).from(users2Table)
			.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

		expect(res).toStrictEqual([
			{ userId: 1, userName: 'John', cityId: 1, cityName: 'Paris' },
			{ userId: 2, userName: 'Jane', cityId: null, cityName: null },
		]);
	});

	test('left join (grouped fields)', async () => {
		await db.insert(citiesTable)
			.values([{ name: 'Paris' }, { name: 'London' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

		const res = await db.select({
			id: users2Table.id,
			user: {
				name: users2Table.name,
				nameUpper: sql<string>`upper(${users2Table.name})`,
			},
			city: {
				id: citiesTable.id,
				name: citiesTable.name,
				nameUpper: sql<string | null>`upper(${citiesTable.name})`,
			},
		}).from(users2Table)
			.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

		expect(res).toStrictEqual([
			{
				id: 1,
				user: { name: 'John', nameUpper: 'JOHN' },
				city: { id: 1, name: 'Paris', nameUpper: 'PARIS' },
			},
			{
				id: 2,
				user: { name: 'Jane', nameUpper: 'JANE' },
				city: null,
			},
		]);
	});

	test('left join (all fields)', async () => {
		await db.insert(citiesTable)
			.values([{ name: 'Paris' }, { name: 'London' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

		const res = await db.select().from(users2Table)
			.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

		expect(res).toStrictEqual([
			{
				users2: {
					id: 1,
					name: 'John',
					cityId: 1,
				},
				cities: {
					id: 1,
					name: 'Paris',
				},
			},
			{
				users2: {
					id: 2,
					name: 'Jane',
					cityId: null,
				},
				cities: null,
			},
		]);
	});

	test('join subquery', async () => {
		await db.execute(sql`drop table if exists \`courses\``);
		await db.execute(sql`drop table if exists \`course_categories\``);

		await db.execute(
			sql`
				create table \`course_categories\` (
					\`id\` serial primary key,
					\`name\` text not null
				)
			`,
		);

		await db.execute(
			sql`
				create table \`courses\` (
					\`id\` serial primary key,
					\`name\` text not null,
					\`category_id\` bigint unsigned references \`course_categories\`(\`id\`)
				)
			`,
		);

		await db.insert(courseCategoriesTable).values([
			{ name: 'Category 1' },
			{ name: 'Category 2' },
			{ name: 'Category 3' },
			{ name: 'Category 4' },
		]);

		await db.insert(coursesTable).values([
			{ name: 'Development', categoryId: 2 },
			{ name: 'IT & Software', categoryId: 3 },
			{ name: 'Marketing', categoryId: 4 },
			{ name: 'Design', categoryId: 1 },
		]);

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
			.orderBy(coursesTable.name);

		expect(res).toStrictEqual([
			{ courseName: 'Design', categoryId: 1 },
			{ courseName: 'Development', categoryId: 2 },
			{ courseName: 'IT & Software', categoryId: 3 },
			{ courseName: 'Marketing', categoryId: 4 },
		]);

		await db.execute(sql`drop table if exists \`courses\``);
		await db.execute(sql`drop table if exists \`course_categories\``);
	});

	test('with ... select', async () => {
		await db.execute(sql`drop table if exists \`orders\``);
		await db.execute(
			sql`
				create table \`orders\` (
					\`id\` serial primary key,
					\`region\` text not null,
					\`product\` text not null,
					\`amount\` int not null,
					\`quantity\` int not null
				)
			`,
		);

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

		const regionalSales = db
			.$with('regional_sales')
			.as(
				db
					.select({
						region: orders.region,
						totalSales: sql<number>`sum(${orders.amount})`.as('total_sales'),
					})
					.from(orders)
					.groupBy(orders.region),
			);

		const topRegions = db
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
				productUnits: sql<number>`cast(sum(${orders.quantity}) as unsigned)`,
				productSales: sql<number>`cast(sum(${orders.amount}) as unsigned)`,
			})
			.from(orders)
			.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
			.groupBy(orders.region, orders.product)
			.orderBy(orders.region, orders.product);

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
		const products = mysqlTable('products', {
			id: serial('id').primaryKey(),
			price: decimal('price', {
				precision: 15,
				scale: 2,
			}).notNull(),
			cheap: boolean('cheap').notNull().default(false),
		});

		await db.execute(sql`drop table if exists ${products}`);
		await db.execute(sql`
			create table ${products} (
				id serial primary key,
				price decimal(15, 2) not null,
				cheap boolean not null default false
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

		await db
			.with(averagePrice)
			.update(products)
			.set({
				cheap: true,
			})
			.where(lt(products.price, sql`(select * from ${averagePrice})`));

		const result = await db
			.select({
				id: products.id,
			})
			.from(products)
			.where(eq(products.cheap, true));

		expect(result).toStrictEqual([
			{ id: 1 },
			{ id: 4 },
			{ id: 5 },
		]);
	});

	test('with ... delete', async () => {
		await db.execute(sql`drop table if exists \`orders\``);
		await db.execute(
			sql`
				create table \`orders\` (
					\`id\` serial primary key,
					\`region\` text not null,
					\`product\` text not null,
					\`amount\` int not null,
					\`quantity\` int not null
				)
			`,
		);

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

		await db
			.with(averageAmount)
			.delete(orders)
			.where(gt(orders.amount, sql`(select * from ${averageAmount})`));

		const result = await db
			.select({
				id: orders.id,
			})
			.from(orders);

		expect(result).toStrictEqual([
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
		]);
	});

	test('select from subquery sql', async () => {
		await db.insert(users2Table).values([{ name: 'John' }, { name: 'Jane' }]);

		const sq = db
			.select({ name: sql<string>`concat(${users2Table.name}, " modified")`.as('name') })
			.from(users2Table)
			.as('sq');

		const res = await db.select({ name: sq.name }).from(sq);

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
		await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

		const res = await db.select({ count: sql`count(*)` }).from(usersTable);

		expect(res).toStrictEqual([{ count: 2 }]);
	});

	test('select for ...', () => {
		{
			const query = db.select().from(users2Table).for('update').toSQL();
			expect(query.sql).toMatch(/ for update$/);
		}
		{
			const query = db.select().from(users2Table).for('share', { skipLocked: true }).toSQL();
			expect(query.sql).toMatch(/ for share skip locked$/);
		}
		{
			const query = db.select().from(users2Table).for('update', { noWait: true }).toSQL();
			expect(query.sql).toMatch(/ for update nowait$/);
		}
	});

	test('having', async () => {
		await db.insert(citiesTable).values([{ name: 'London' }, { name: 'Paris' }, { name: 'New York' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 1 }, {
			name: 'Jack',
			cityId: 2,
		}]);

		const result = await db
			.select({
				id: citiesTable.id,
				name: sql<string>`upper(${citiesTable.name})`.as('upper_name'),
				usersCount: sql<number>`count(${users2Table.id})`.as('users_count'),
			})
			.from(citiesTable)
			.leftJoin(users2Table, eq(users2Table.cityId, citiesTable.id))
			.where(({ name }) => sql`length(${name}) >= 3`)
			.groupBy(citiesTable.id)
			.having(({ usersCount }) => sql`${usersCount} > 0`)
			.orderBy(({ name }) => name);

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
		const newYorkers1 = mysqlView('new_yorkers')
			.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

		const newYorkers2 = mysqlView('new_yorkers', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

		const newYorkers3 = mysqlView('new_yorkers', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		}).existing();

		await db.execute(sql`create view new_yorkers as ${getViewConfig(newYorkers1).query}`);

		await db.insert(citiesTable).values([{ name: 'New York' }, { name: 'Paris' }]);

		await db.insert(users2Table).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 1 },
			{ name: 'Jack', cityId: 2 },
		]);

		{
			const result = await db.select().from(newYorkers1);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers2);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers3);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
			expect(result).toStrictEqual([
				{ name: 'John' },
				{ name: 'Jane' },
			]);
		}

		await db.execute(sql`drop view ${newYorkers1}`);
	});

	test('select from raw sql', async () => {
		const result = await db.select({
			id: sql<number>`id`,
			name: sql<string>`name`,
		}).from(sql`(select 1 as id, 'John' as name) as users`);

		Expect<Equal<{ id: number; name: string }[], typeof result>>;

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
		]);
	});

	test('select from raw sql with joins', async () => {
		const result = await db
			.select({
				id: sql<number>`users.id`,
				name: sql<string>`users.name`,
				userCity: sql<string>`users.city`,
				cityName: sql<string>`cities.name`,
			})
			.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
			.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, sql`cities.id = users.id`);

		Expect<Equal<{ id: number; name: string; userCity: string; cityName: string }[], typeof result>>;

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', userCity: 'New York', cityName: 'Paris' },
		]);
	});

	test('join on aliased sql from select', async () => {
		const result = await db
			.select({
				userId: sql<number>`users.id`.as('userId'),
				name: sql<string>`users.name`,
				userCity: sql<string>`users.city`,
				cityId: sql<number>`cities.id`.as('cityId'),
				cityName: sql<string>`cities.name`,
			})
			.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
			.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, (cols) => eq(cols.cityId, cols.userId));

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
				id: sql<number>`id`.as('userId'),
				name: sql<string>`name`.as('userName'),
				city: sql<string>`city`.as('city'),
			}).from(
				sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
			),
		);

		const cities = db.$with('cities').as(
			db.select({
				id: sql<number>`id`.as('cityId'),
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
			.leftJoin(cities, (cols) => eq(cols.cityId, cols.userId));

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
		const mysqlTable = mysqlTableCreator((name) => `myprefix_${name}`);

		const users = mysqlTable('test_prefixed_table_with_unique_name', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table myprefix_test_prefixed_table_with_unique_name (id int not null primary key, name text not null)`,
		);

		await db.insert(users).values({ id: 1, name: 'John' });

		const result = await db.select().from(users);

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);

		await db.execute(sql`drop table ${users}`);
	});

	test('orderBy with aliased column', () => {
		const query = db.select({
			test: sql`something`.as('test'),
		}).from(users2Table).orderBy((fields) => fields.test).toSQL();

		expect(query.sql).toStrictEqual('select something as `test` from `users2` order by `test`');
	});

	test('timestamp timezone', async () => {
		const date = new Date(Date.parse('2020-01-01T12:34:56+07:00'));

		await db.insert(usersTable).values({ name: 'With default times' });
		await db.insert(usersTable).values({
			name: 'Without default times',
			createdAt: date,
		});
		const users = await db.select().from(usersTable);

		// check that the timestamps are set correctly for default times
		expect(Math.abs(users[0]!.createdAt.getTime() - Date.now())).toBeLessThan(2000);

		// check that the timestamps are set correctly for non default times
		expect(Math.abs(users[1]!.createdAt.getTime() - date.getTime())).toBeLessThan(2000);
	});

	test('transaction', async () => {
		const users = mysqlTable('users_transactions', {
			id: serial('id').primaryKey(),
			balance: int('balance').notNull(),
		});
		const products = mysqlTable('products_transactions', {
			id: serial('id').primaryKey(),
			price: int('price').notNull(),
			stock: int('stock').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`drop table if exists ${products}`);

		await db.execute(sql`create table users_transactions (id serial not null primary key, balance int not null)`);
		await db.execute(
			sql`create table products_transactions (id serial not null primary key, price int not null, stock int not null)`,
		);

		const { lastInsertRowid: userId } = await db.insert(users).values({ balance: 100 });
		const user = await db.select().from(users).where(eq(users.id, userId as number)).then((rows) => rows[0]!);
		const { lastInsertRowid: productId } = await db.insert(products).values({ price: 10, stock: 10 });
		const product = await db.select().from(products).where(eq(products.id, productId as number)).then((rows) =>
			rows[0]!
		);

		await db.transaction(async (tx) => {
			await tx.update(users).set({ balance: user.balance - product.price }).where(eq(users.id, user.id));
			await tx.update(products).set({ stock: product.stock - 1 }).where(eq(products.id, product.id));
		});

		const result = await db.select().from(users);

		expect(result).toStrictEqual([{ id: 1, balance: 90 }]);

		await db.execute(sql`drop table ${users}`);
		await db.execute(sql`drop table ${products}`);
	});

	test(
		'transaction with options (set isolationLevel)',
		async () => {
			const users = mysqlTable('users_transactions', {
				id: serial('id').primaryKey(),
				balance: int('balance').notNull(),
			});
			const products = mysqlTable('products_transactions', {
				id: serial('id').primaryKey(),
				price: int('price').notNull(),
				stock: int('stock').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop table if exists ${products}`);

			await db.execute(sql`create table users_transactions (id serial not null primary key, balance int not null)`);
			await db.execute(
				sql`create table products_transactions (id serial not null primary key, price int not null, stock int not null)`,
			);

			const { lastInsertRowid: userId } = await db.insert(users).values({ balance: 100 });
			const user = await db.select().from(users).where(eq(users.id, userId as number)).then((rows) => rows[0]!);
			const { lastInsertRowid: productId } = await db.insert(products).values({ price: 10, stock: 10 });
			const product = await db.select().from(products).where(eq(products.id, productId as number)).then((rows) =>
				rows[0]!
			);

			await db.transaction(async (tx) => {
				await tx.update(users).set({ balance: user.balance - product.price }).where(eq(users.id, user.id));
				await tx.update(products).set({ stock: product.stock - 1 }).where(eq(products.id, product.id));
			}, { isolationLevel: 'serializable' });

			const result = await db.select().from(users);

			expect(result).toStrictEqual([{ id: 1, balance: 90 }]);

			await db.execute(sql`drop table ${users}`);
			await db.execute(sql`drop table ${products}`);
		},
	);

	describe('transaction config', () => {
		const withPeer = async (fn: (peer: SQL) => Promise<void>) => {
			const peer = await new SQL({
				url: process.env['MYSQL_CONNECTION_STRING']!,
				adapter: 'mysql',
				allowPublicKeyRetrieval: true,
				bigint: true,
			}).connect();

			try {
				await fn(peer);
			} finally {
				await peer.end();
			}
		};

		const rows = mysqlTable('bun_tx_cfg', {
			id: serial('id').primaryKey(),
			v: int('v').notNull(),
		});

		beforeEach(async () => {
			await db.execute(sql`drop table if exists ${rows}`);
			await db.execute(sql`create table bun_tx_cfg (id serial not null primary key, v int not null)`);
			await db.insert(rows).values({ v: 1 });
		});

		test('isolationLevel read committed sees concurrent commits', async () => {
			await withPeer(async (peer) => {
				await db.transaction(async (tx) => {
					expect(await tx.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }]);

					await peer.unsafe('insert into bun_tx_cfg (v) values (2)');

					expect(await tx.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }, { id: 2, v: 2 }]);
				}, { isolationLevel: 'read committed' });
			});
		});

		test('isolationLevel repeatable read hides concurrent commits', async () => {
			await withPeer(async (peer) => {
				await db.transaction(async (tx) => {
					expect(await tx.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }]);

					await peer.unsafe('insert into bun_tx_cfg (v) values (2)');

					expect(await tx.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }]);
				}, { isolationLevel: 'repeatable read' });
			});
		});

		test('accessMode read only rejects writes', async () => {
			let failure: any;
			try {
				await db.transaction(async (tx) => {
					await tx.insert(rows).values({ v: 99 });
				}, { isolationLevel: 'repeatable read', accessMode: 'read only' });
			} catch (e) {
				failure = e;
			}
			expect(String(failure?.cause?.message ?? failure?.message)).toContain('READ ONLY transaction');

			expect(await db.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }]);
		});

		test('withConsistentSnapshot takes the read view at start', async () => {
			await withPeer(async (peer) => {
				await db.transaction(async (tx) => {
					await peer.unsafe('insert into bun_tx_cfg (v) values (2)');

					expect(await tx.select().from(rows)).toStrictEqual([{ id: 1, v: 1 }]);
				}, { isolationLevel: 'repeatable read', withConsistentSnapshot: true });
			});
		});

		test('withConsistentSnapshot combined with accessMode', async () => {
			const read = await db.transaction(async (tx) => tx.select().from(rows), {
				isolationLevel: 'repeatable read',
				accessMode: 'read only',
				withConsistentSnapshot: true,
			});

			expect(read).toStrictEqual([{ id: 1, v: 1 }]);
		});
	});

	test('transaction rollback', async () => {
		const users = mysqlTable('users_transactions_rollback', {
			id: serial('id').primaryKey(),
			balance: int('balance').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table users_transactions_rollback (id serial not null primary key, balance int not null)`,
		);

		await expect((async () => {
			await db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 100 });
				tx.rollback();
			});
		})()).rejects.toThrowError(TransactionRollbackError);

		const result = await db.select().from(users);

		expect(result).toStrictEqual([]);

		await db.execute(sql`drop table ${users}`);
	});

	test('nested transaction', async () => {
		const users = mysqlTable('users_nested_transactions', {
			id: serial('id').primaryKey(),
			balance: int('balance').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table users_nested_transactions (id serial not null primary key, balance int not null)`,
		);

		await db.transaction(async (tx) => {
			await tx.insert(users).values({ balance: 100 });

			await tx.transaction(async (tx) => {
				await tx.update(users).set({ balance: 200 });
			});
		});

		const result = await db.select().from(users);

		expect(result).toStrictEqual([{ id: 1, balance: 200 }]);

		await db.execute(sql`drop table ${users}`);
	});

	test('nested transaction rollback', async () => {
		const users = mysqlTable('users_nested_transactions_rollback', {
			id: serial('id').primaryKey(),
			balance: int('balance').notNull(),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table users_nested_transactions_rollback (id serial not null primary key, balance int not null)`,
		);

		await db.transaction(async (tx) => {
			await tx.insert(users).values({ balance: 100 });

			await expect((async () => {
				await tx.transaction(async (tx) => {
					await tx.update(users).set({ balance: 200 });
					tx.rollback();
				});
			})()).rejects.toThrowError(TransactionRollbackError);
		});

		const result = await db.select().from(users);

		expect(result).toStrictEqual([{ id: 1, balance: 100 }]);

		await db.execute(sql`drop table ${users}`);
	});

	test('join subquery with join', async () => {
		const internalStaff = mysqlTable('internal_staff', {
			userId: int('user_id').notNull(),
		});

		const customUser = mysqlTable('custom_user', {
			id: int('id').notNull(),
		});

		const ticket = mysqlTable('ticket', {
			staffId: int('staff_id').notNull(),
		});

		await db.execute(sql`drop table if exists ${internalStaff}`);
		await db.execute(sql`drop table if exists ${customUser}`);
		await db.execute(sql`drop table if exists ${ticket}`);

		await db.execute(sql`create table internal_staff (user_id integer not null)`);
		await db.execute(sql`create table custom_user (id integer not null)`);
		await db.execute(sql`create table ticket (staff_id integer not null)`);

		await db.insert(internalStaff).values({ userId: 1 });
		await db.insert(customUser).values({ id: 1 });
		await db.insert(ticket).values({ staffId: 1 });

		const subq = db
			.select()
			.from(internalStaff)
			.leftJoin(customUser, eq(internalStaff.userId, customUser.id))
			.as('internal_staff');

		const mainQuery = await db
			.select()
			.from(ticket)
			.leftJoin(subq, eq(subq.internal_staff.userId, ticket.staffId));

		expect(mainQuery).toStrictEqual([{
			ticket: { staffId: 1 },
			internal_staff: {
				internal_staff: { userId: 1 },
				custom_user: { id: 1 },
			},
		}]);

		await db.execute(sql`drop table ${internalStaff}`);
		await db.execute(sql`drop table ${customUser}`);
		await db.execute(sql`drop table ${ticket}`);
	});

	test('subquery with view', async () => {
		const users = mysqlTable('users_subquery_view', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		});

		const newYorkers = mysqlView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`drop view if exists ${newYorkers}`);

		await db.execute(
			sql`create table ${users} (id serial not null primary key, name text not null, city_id integer not null)`,
		);
		await db.execute(sql`create view ${newYorkers} as select * from ${users} where city_id = 1`);

		await db.insert(users).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 2 },
			{ name: 'Jack', cityId: 1 },
			{ name: 'Jill', cityId: 2 },
		]);

		const sq = db.$with('sq').as(db.select().from(newYorkers));
		const result = await db.with(sq).select().from(sq);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 3, name: 'Jack', cityId: 1 },
		]);

		await db.execute(sql`drop view ${newYorkers}`);
		await db.execute(sql`drop table ${users}`);
	});

	test('join view as subquery', async () => {
		const users = mysqlTable('users_join_view', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		});

		const newYorkers = mysqlView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`drop view if exists ${newYorkers}`);

		await db.execute(
			sql`create table ${users} (id serial not null primary key, name text not null, city_id integer not null)`,
		);
		await db.execute(sql`create view ${newYorkers} as select * from ${users} where city_id = 1`);

		await db.insert(users).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 2 },
			{ name: 'Jack', cityId: 1 },
			{ name: 'Jill', cityId: 2 },
		]);

		const sq = db.select().from(newYorkers).as('new_yorkers_sq');

		const result = await db.select().from(users).leftJoin(sq, eq(users.id, sq.id));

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

		await db.execute(sql`drop view ${newYorkers}`);
		await db.execute(sql`drop table ${users}`);
	});

	test('select iterator', async () => {
		const users = mysqlTable('users_iterator', {
			id: serial('id').primaryKey(),
		});

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`create table ${users} (id serial not null primary key)`);

		await db.insert(users).values([{}, {}, {}]);

		const iter = db.select().from(users).iterator();

		const result: typeof users.$inferSelect[] = [];

		for await (const row of iter) {
			result.push(row);
		}

		expect(result).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
	});

	test('select iterator w/ prepared statement', async () => {
		const users = mysqlTable('users_iterator', {
			id: serial('id').primaryKey(),
		});

		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`create table ${users} (id serial not null primary key)`);

		await db.insert(users).values([{}, {}, {}]);

		const prepared = db.select().from(users).prepare();
		const iter = prepared.iterator();
		const result: typeof users.$inferSelect[] = [];

		for await (const row of iter) {
			result.push(row);
		}

		expect(result).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
	});

	test('insert undefined', async () => {
		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table ${users} (id serial not null primary key, name text)`,
		);

		await expect((async () => {
			await db.insert(users).values({ name: undefined });
		})()).resolves.toStrictEqual(undefined);

		await db.execute(sql`drop table ${users}`);
	});

	test('update undefined', async () => {
		const users = mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		});

		await db.execute(sql`drop table if exists ${users}`);

		await db.execute(
			sql`create table ${users} (id serial not null primary key, name text)`,
		);

		await expect((async () => {
			await db.update(users).set({ name: undefined });
		})()).rejects.toThrowError();

		await expect((async () => {
			await db.update(users).set({ id: 1, name: undefined });
		})()).resolves.toStrictEqual(undefined);

		await db.execute(sql`drop table ${users}`);
	});

	test('utc config for datetime', async () => {
		await db.execute(sql`drop table if exists \`datestable\``);
		await db.execute(
			sql`
				create table \`datestable\` (
					\`datetime_utc\` datetime(3),
					\`datetime\` datetime(3),
					\`datetime_as_string\` datetime
				)
			`,
		);
		const datesTable = mysqlTable('datestable', {
			datetimeUTC: datetime('datetime_utc', { fsp: 3, mode: 'date' }),
			datetime: datetime('datetime', { fsp: 3 }),
			datetimeAsString: datetime('datetime_as_string', { mode: 'string' }),
		});

		const dateObj = new Date('2022-11-11');
		const dateUtc = new Date('2022-11-11T12:12:12.122Z');

		await db.insert(datesTable).values({
			datetimeUTC: dateUtc,
			datetime: dateObj,
			datetimeAsString: '2022-11-11 12:12:12',
		});

		const res = await db.select().from(datesTable);

		const rawSelect = await db.execute(sql`select \`datetime_utc\` from \`datestable\``);
		const selectedRow = (rawSelect as unknown as [{ datetime_utc: Date }])[0];

		expect(selectedRow.datetime_utc).toStrictEqual(new Date('2022-11-11 12:12:12.122'));
		expect(new Date(selectedRow.datetime_utc.toISOString())).toStrictEqual(dateUtc);

		expect(res[0]?.datetime).toBeInstanceOf(Date);
		expect(res[0]?.datetimeUTC).toBeInstanceOf(Date);
		expect(typeof res[0]?.datetimeAsString).toStrictEqual('string');

		expect(res).toStrictEqual([{
			datetimeUTC: dateUtc,
			datetime: new Date('2022-11-11'),
			datetimeAsString: '2022-11-11 12:12:12',
		}]);

		await db.execute(sql`drop table if exists \`datestable\``);
	});

	test('set operations (union) from query builder with subquery', async () => {
		await setupSetOperationTest(db);
		const sq = db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).as('sq');

		const result = await db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).union(
				db.select().from(sq),
			).limit(8);

		expect(result).toHaveLength(8);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
			{ id: 1, name: 'John' },
			{ id: 2, name: 'Jane' },
			{ id: 3, name: 'Jack' },
			{ id: 4, name: 'Peter' },
			{ id: 5, name: 'Ben' },
		]);

		// union should throw if selected fields are not in the same order
		await expect((async () => {
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).union(
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(users2Table),
				);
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
		);

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 1, name: 'John' },
		]);

		await expect((async () => {
			union(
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

	test('set operations (union all) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).limit(2).unionAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).limit(2),
			).orderBy(asc(sql`id`)).limit(3);

		expect(result).toHaveLength(3);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
		]);

		await expect((async () => {
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).limit(2).unionAll(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable).limit(2),
				).orderBy(asc(sql`id`));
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
		).limit(1);

		expect(result).toHaveLength(1);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
		]);

		await expect((async () => {
			unionAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
			).limit(1);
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
			);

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
				);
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
		).limit(1);

		expect(result).toHaveLength(0);

		expect(result).toStrictEqual([]);

		await expect((async () => {
			intersect(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
			).limit(1);
		})()).rejects.toThrowError();
	});

	test('set operations (intersect all) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable).limit(2).intersectAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).limit(2),
			).orderBy(asc(sql`id`));

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 2, name: 'London' },
		]);

		await expect((async () => {
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable).limit(2).intersectAll(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable).limit(2),
				).orderBy(asc(sql`id`));
		})()).rejects.toThrowError();
	});

	test('set operations (intersect all) as function', async () => {
		await setupSetOperationTest(db);

		const result = await intersectAll(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		);

		expect(result).toHaveLength(1);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
		]);

		await expect((async () => {
			intersectAll(
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table).where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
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
		).limit(3);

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
			).limit(3);
		})()).rejects.toThrowError();
	});

	test('set operations (except all) from query builder', async () => {
		await setupSetOperationTest(db);

		const result = await db
			.select()
			.from(citiesTable).exceptAll(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable).where(eq(citiesTable.id, 1)),
			).orderBy(asc(sql`id`));

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
		]);

		await expect((async () => {
			db
				.select()
				.from(citiesTable).exceptAll(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable).where(eq(citiesTable.id, 1)),
				).orderBy(asc(sql`id`));
		})()).rejects.toThrowError();
	});

	test('set operations (except all) as function', async () => {
		await setupSetOperationTest(db);

		const result = await exceptAll(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(gt(users2Table.id, 7)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		).limit(6).orderBy(asc(sql.identifier('id')));

		expect(result).toHaveLength(6);

		expect(result).toStrictEqual([
			{ id: 2, name: 'Jane' },
			{ id: 3, name: 'Jack' },
			{ id: 4, name: 'Peter' },
			{ id: 5, name: 'Ben' },
			{ id: 6, name: 'Jill' },
			{ id: 7, name: 'Mary' },
		]);

		await expect((async () => {
			exceptAll(
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(users2Table),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(gt(users2Table.id, 7)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table).where(eq(users2Table.id, 1)),
			).limit(6);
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
					).orderBy(asc(citiesTable.id)).limit(1).offset(1),
			);

		expect(result).toHaveLength(2);

		expect(result).toStrictEqual([
			{ id: 1, name: 'New York' },
			{ id: 3, name: 'Tampa' },
		]);

		await expect((async () => {
			db
				.select()
				.from(citiesTable).except(
					({ unionAll }) =>
						unionAll(
							db
								.select({ name: citiesTable.name, id: citiesTable.id })
								.from(citiesTable).where(gt(citiesTable.id, 1)),
							db.select().from(citiesTable).where(eq(citiesTable.id, 2)),
						),
				);
		})()).rejects.toThrowError();
	});

	test('set operations (mixed all) as function with subquery', async () => {
		await setupSetOperationTest(db);

		const sq = except(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(gte(users2Table.id, 5)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 7)),
		).orderBy(asc(sql.identifier('id'))).as('sq');

		const result = await union(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db.select().from(sq).limit(1),
			db
				.select().from(citiesTable).where(gt(citiesTable.id, 1)),
		);

		expect(result).toHaveLength(4);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John' },
			{ id: 5, name: 'Ben' },
			{ id: 2, name: 'London' },
			{ id: 3, name: 'Tampa' },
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
						.select({ name: users2Table.name, id: users2Table.id })
						.from(users2Table).where(eq(users2Table.id, 7)),
				).limit(1),
				db
					.select().from(citiesTable).where(gt(citiesTable.id, 1)),
			);
		})()).rejects.toThrowError();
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

		const result1 = await db.select({ value: avg(table.b) }).from(table);
		const result2 = await db.select({ value: avg(table.nullOnly) }).from(table);
		const result3 = await db.select({ value: avgDistinct(table.b) }).from(table);

		expect(result1[0]?.value).toStrictEqual('33.3333');
		expect(result2[0]?.value).toStrictEqual(null);
		expect(result3[0]?.value).toStrictEqual('42.5000');
	});

	test('aggregate function: sum', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: sum(table.b) }).from(table);
		const result2 = await db.select({ value: sum(table.nullOnly) }).from(table);
		const result3 = await db.select({ value: sumDistinct(table.b) }).from(table);

		expect(result1[0]?.value).toStrictEqual('200');
		expect(result2[0]?.value).toStrictEqual(null);
		expect(result3[0]?.value).toStrictEqual('170');
	});

	test('aggregate function: max', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: max(table.b) }).from(table);
		const result2 = await db.select({ value: max(table.nullOnly) }).from(table);

		expect(result1[0]?.value).toStrictEqual(90);
		expect(result2[0]?.value).toStrictEqual(null);
	});

	test('aggregate function: min', async () => {
		const table = aggregateTable;
		await setupAggregateFunctionsTest(db);

		const result1 = await db.select({ value: min(table.b) }).from(table);
		const result2 = await db.select({ value: min(table.nullOnly) }).from(table);

		expect(result1[0]?.value).toStrictEqual(10);
		expect(result2[0]?.value).toStrictEqual(null);
	});

	test('test $onUpdateFn and $onUpdate works as $default', async () => {
		await db.execute(sql`drop table if exists ${usersOnUpdate}`);

		await db.execute(
			sql`
				create table ${usersOnUpdate} (
				id serial not null primary key,
				name text not null,
				update_counter integer default 1 not null,
				updated_at datetime(3),
				uppercase_name text,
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

		const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

		const response = await db.select({ ...rest }).from(usersOnUpdate);

		expect(response).toStrictEqual([
			{ name: 'John', id: 1, updateCounter: 1, uppercaseName: 'JOHN', alwaysNull: null },
			{ name: 'Jane', id: 2, updateCounter: 1, uppercaseName: 'JANE', alwaysNull: null },
			{ name: 'Jack', id: 3, updateCounter: 1, uppercaseName: 'JACK', alwaysNull: null },
			{ name: 'Jill', id: 4, updateCounter: 1, uppercaseName: 'JILL', alwaysNull: null },
		]);
		const msDelay = 750;

		for (const eachUser of justDates) {
			expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
		}
	});

	test('test $onUpdateFn and $onUpdate works updating', async () => {
		await db.execute(sql`drop table if exists ${usersOnUpdate}`);

		await db.execute(
			sql`
				create table ${usersOnUpdate} (
				id serial not null primary key,
				name text not null,
				update_counter integer default 1 not null,
				updated_at datetime(3),
				uppercase_name text,
				always_null text
				)
			`,
		);

		await db.insert(usersOnUpdate).values([
			{ name: 'John', alwaysNull: 'this will will be null after updating' },
			{ name: 'Jane' },
			{ name: 'Jack' },
			{ name: 'Jill' },
		]);
		const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);
		const initial = await db.select({ updatedAt }).from(usersOnUpdate);

		// The timestamps have millisecond precision: insert and update in the same millisecond look unchanged.
		await new Promise((resolve) => setTimeout(resolve, 10));
		await db.update(usersOnUpdate).set({ name: 'Angel', uppercaseName: null }).where(eq(usersOnUpdate.id, 1));

		const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

		const response = await db.select({ ...rest }).from(usersOnUpdate);

		expect(response).toStrictEqual([
			{ name: 'Angel', id: 1, updateCounter: 2, uppercaseName: null, alwaysNull: null },
			{ name: 'Jane', id: 2, updateCounter: 1, uppercaseName: 'JANE', alwaysNull: null },
			{ name: 'Jack', id: 3, updateCounter: 1, uppercaseName: 'JACK', alwaysNull: null },
			{ name: 'Jill', id: 4, updateCounter: 1, uppercaseName: 'JILL', alwaysNull: null },
		]);
		const msDelay = 750;

		expect(initial[0]?.updatedAt?.valueOf()).not.toStrictEqual(justDates[0]?.updatedAt?.valueOf());

		for (const eachUser of justDates) {
			expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
		}
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5780
	test('$onUpdateFn called only when needed', async () => {
		let counter = 0;
		const table = mysqlTable('on_update_call_test', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			inc: int('inc').$onUpdateFn(() => counter++),
		});

		await db.execute(sql`drop table if exists ${table}`);
		await db.execute(sql`create table ${table} (
			id int not null primary key,
			name text not null,
			inc int
		)`);

		await db.insert(table).values({ id: 1, name: 'First', inc: 0 });
		expect(counter).toStrictEqual(0);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([{ id: 1, name: 'First', inc: 0 }]);

		await db.update(table).set({ name: 'Second', inc: null });
		expect(counter).toStrictEqual(0);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([{ id: 1, name: 'Second', inc: null }]);

		await db.update(table).set({ name: 'Third', inc: 10 });
		expect(counter).toStrictEqual(0);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([{ id: 1, name: 'Third', inc: 10 }]);

		await db.update(table).set({ name: 'Fourth' });
		expect(counter).toStrictEqual(1);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([{ id: 1, name: 'Fourth', inc: 0 }]);

		await db.update(table).set({ name: 'Fifth' });
		expect(counter).toStrictEqual(2);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([{ id: 1, name: 'Fifth', inc: 1 }]);

		await db.insert(table).values({ id: 2, name: 'Second' });
		expect(counter).toStrictEqual(3);
		expect(await db.select().from(table).orderBy(asc(table.id))).toStrictEqual([
			{ id: 1, name: 'Fifth', inc: 1 },
			{ id: 2, name: 'Second', inc: 2 },
		]);
	});

	// mySchema tests
	test('mySchema :: select all fields', async () => {
		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const result = await db.select().from(usersMySchemaTable);

		expect(result[0]!.createdAt).toBeInstanceOf(Date);
		// not timezone based timestamp, thats why it should not work here
		// t.assert(Math.abs(result[0]!.createdAt.getTime() - now) < 2000);
		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	test('mySchema :: select sql', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const users = await db.select({
			name: sql`upper(${usersMySchemaTable.name})`,
		}).from(usersMySchemaTable);

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('mySchema :: select typed sql', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const users = await db.select({
			name: sql<string>`upper(${usersMySchemaTable.name})`,
		}).from(usersMySchemaTable);

		expect(users).toStrictEqual([{ name: 'JOHN' }]);
	});

	test('mySchema :: select distinct', async () => {
		const usersDistinctTable = mysqlTable('users_distinct', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${usersDistinctTable}`);
		await db.execute(sql`create table ${usersDistinctTable} (id int, name text)`);

		await db.insert(usersDistinctTable).values([
			{ id: 1, name: 'John' },
			{ id: 1, name: 'John' },
			{ id: 2, name: 'John' },
			{ id: 1, name: 'Jane' },
		]);
		const users = await db.selectDistinct().from(usersDistinctTable).orderBy(
			usersDistinctTable.id,
			usersDistinctTable.name,
		);

		await db.execute(sql`drop table ${usersDistinctTable}`);

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }, { id: 1, name: 'John' }, { id: 2, name: 'John' }]);
	});

	test('mySchema :: insert returning sql', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		const result = await db.insert(usersMySchemaTable).values({ name: 'John' });

		expect(result['lastInsertRowid']).toStrictEqual(1);
	});

	test('mySchema :: delete returning sql', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const users = await db.delete(usersMySchemaTable).where(eq(usersMySchemaTable.name, 'John'));

		expect(users['affectedRows']).toStrictEqual(1);
	});

	test('mySchema :: update with returning partial', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const updatedUsers = await db.update(usersMySchemaTable).set({ name: 'Jane' }).where(
			eq(usersMySchemaTable.name, 'John'),
		);

		const users = await db.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name }).from(
			usersMySchemaTable,
		)
			.where(
				eq(usersMySchemaTable.id, 1),
			);

		expect(updatedUsers['affectedRows']).toStrictEqual(1);

		expect(users).toStrictEqual([{ id: 1, name: 'Jane' }]);
	});

	test('mySchema :: delete with returning all fields', async () => {
		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const deletedUser = await db.delete(usersMySchemaTable).where(eq(usersMySchemaTable.name, 'John'));

		expect(deletedUser['affectedRows']).toStrictEqual(1);
	});

	test('mySchema :: insert + select', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const result = await db.select().from(usersMySchemaTable);
		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);

		await db.insert(usersMySchemaTable).values({ name: 'Jane' });
		const result2 = await db.select().from(usersMySchemaTable);
		expect(result2).toStrictEqual([
			{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result2[0]!.createdAt },
			{ id: 2, name: 'Jane', verified: false, jsonb: null, createdAt: result2[1]!.createdAt },
		]);
	});

	test('mySchema :: insert with overridden default values', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John', verified: true });
		const result = await db.select().from(usersMySchemaTable);

		expect(result).toStrictEqual([{
			id: 1,
			name: 'John',
			verified: true,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		}]);
	});

	test('mySchema :: insert many', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);
		const result = await db.select({
			id: usersMySchemaTable.id,
			name: usersMySchemaTable.name,
			jsonb: usersMySchemaTable.jsonb,
			verified: usersMySchemaTable.verified,
		}).from(usersMySchemaTable);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', jsonb: null, verified: false },
			{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
			{ id: 3, name: 'Jane', jsonb: null, verified: false },
			{ id: 4, name: 'Austin', jsonb: null, verified: true },
		]);
	});

	test('mySchema :: select with group by as field', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersMySchemaTable.name }).from(usersMySchemaTable)
			.groupBy(usersMySchemaTable.name);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }]);
	});

	test('mySchema :: select with group by as column + sql', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

		const result = await db.select({ name: usersMySchemaTable.name }).from(usersMySchemaTable)
			.groupBy(usersMySchemaTable.id, sql`${usersMySchemaTable.name}`);

		expect(result).toStrictEqual([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	});

	test('mySchema :: build query', async () => {
		const query = db.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name }).from(usersMySchemaTable)
			.groupBy(usersMySchemaTable.id, usersMySchemaTable.name)
			.toSQL();

		expect(query).toStrictEqual({
			sql:
				`select \`id\`, \`name\` from \`mySchema\`.\`userstest\` group by \`mySchema\`.\`userstest\`.\`id\`, \`mySchema\`.\`userstest\`.\`name\``,
			params: [],
		});
	});

	test('mySchema :: insert with spaces', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: sql`'Jo   h     n'` });
		const result = await db.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name }).from(
			usersMySchemaTable,
		);

		expect(result).toStrictEqual([{ id: 1, name: 'Jo   h     n' }]);
	});

	test('mySchema :: prepared statement with placeholder in .where', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.insert(usersMySchemaTable).values({ name: 'John' });
		const stmt = db.select({
			id: usersMySchemaTable.id,
			name: usersMySchemaTable.name,
		}).from(usersMySchemaTable)
			.where(eq(usersMySchemaTable.id, sql.placeholder('id')))
			.prepare();
		const result = await stmt.execute({ id: 1 });

		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test('mySchema :: select from tables with same name from different schema using alias', async () => {
		await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

		await db.execute(sql`drop table if exists \`userstest\``);
		await db.execute(
			sql`
				create table \`userstest\` (
					\`id\` serial primary key,
					\`name\` text not null,
					\`verified\` boolean not null default false,
					\`jsonb\` json,
					\`created_at\` timestamp not null default now()
				)
			`,
		);

		await db.insert(usersMySchemaTable).values({ id: 10, name: 'Ivan' });
		await db.insert(usersTable).values({ id: 11, name: 'Hans' });

		const customerAlias = alias(usersTable, 'customer');

		const result = await db
			.select().from(usersMySchemaTable)
			.leftJoin(customerAlias, eq(customerAlias.id, 11))
			.where(eq(usersMySchemaTable.id, 10));

		expect(result).toStrictEqual([{
			userstest: {
				id: 10,
				name: 'Ivan',
				verified: false,
				jsonb: null,
				createdAt: result[0]!.userstest.createdAt,
			},
			customer: {
				id: 11,
				name: 'Hans',
				verified: false,
				jsonb: null,
				createdAt: result[0]!.customer!.createdAt,
			},
		}]);
	});

	test('insert $returningId: serial as id', async () => {
		const result = await db.insert(usersTable).values({ name: 'John' }).$returningId();

		expectTypeOf(result).toEqualTypeOf<{
			id: number;
		}[]>();

		expect(result).toStrictEqual([{ id: 1 }]);
	});

	test('insert $returningId: serial as id, not first column', async () => {
		const usersTableDefNotFirstColumn = mysqlTable('users2', {
			name: text('name').notNull(),
			id: serial('id').primaryKey(),
		});

		const result = await db.insert(usersTableDefNotFirstColumn).values({ name: 'John' }).$returningId();

		expectTypeOf(result).toEqualTypeOf<{
			id: number;
		}[]>();

		expect(result).toStrictEqual([{ id: 1 }]);
	});

	test('insert $returningId: serial as id, batch insert', async () => {
		const result = await db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]).$returningId();

		expectTypeOf(result).toEqualTypeOf<{
			id: number;
		}[]>();

		expect(result).toStrictEqual([{ id: 1 }, { id: 2 }]);
	});

	test('insert $returningId: $default as primary key', async () => {
		const uniqueKeys = ['ao865jf3mcmkfkk8o5ri495z', 'dyqs529eom0iczo2efxzbcut'];
		let iterator = 0;

		const usersTableDefFn = mysqlTable('users_default_fn', {
			customId: varchar('id', { length: 256 }).primaryKey().$defaultFn(() => {
				const value = uniqueKeys[iterator]!;
				iterator++;
				return value;
			}),
			name: text('name').notNull(),
		});

		await setupReturningFunctionsTest(db);

		const result = await db.insert(usersTableDefFn).values([{ name: 'John' }, { name: 'John1' }])
			.$returningId();

		expectTypeOf(result).toEqualTypeOf<{
			customId: string;
		}[]>();

		expect(result).toStrictEqual([{ customId: 'ao865jf3mcmkfkk8o5ri495z' }, {
			customId: 'dyqs529eom0iczo2efxzbcut',
		}]);
	});

	test('insert $returningId: $default as primary key with value', async () => {
		const uniqueKeys = ['ao865jf3mcmkfkk8o5ri495z', 'dyqs529eom0iczo2efxzbcut'];
		let iterator = 0;

		const usersTableDefFn = mysqlTable('users_default_fn', {
			customId: varchar('id', { length: 256 }).primaryKey().$defaultFn(() => {
				const value = uniqueKeys[iterator]!;
				iterator++;
				return value;
			}),
			name: text('name').notNull(),
		});

		await setupReturningFunctionsTest(db);

		const result = await db.insert(usersTableDefFn).values([{ name: 'John', customId: 'test' }, { name: 'John1' }])
			//    ^?
			.$returningId();

		expectTypeOf(result).toEqualTypeOf<{
			customId: string;
		}[]>();

		expect(result).toStrictEqual([{ customId: 'test' }, { customId: 'ao865jf3mcmkfkk8o5ri495z' }]);
	});

	test('mySchema :: view', async () => {
		const newYorkers1 = mySchema.view('new_yorkers')
			.as((qb) => qb.select().from(users2MySchemaTable).where(eq(users2MySchemaTable.cityId, 1)));

		const newYorkers2 = mySchema.view('new_yorkers', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		}).as(sql`select * from ${users2MySchemaTable} where ${eq(users2MySchemaTable.cityId, 1)}`);

		const newYorkers3 = mySchema.view('new_yorkers', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		}).existing();

		await db.execute(sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`);

		await db.insert(citiesMySchemaTable).values([{ name: 'New York' }, { name: 'Paris' }]);

		await db.insert(users2MySchemaTable).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 1 },
			{ name: 'Jack', cityId: 2 },
		]);

		{
			const result = await db.select().from(newYorkers1);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers2);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select().from(newYorkers3);
			expect(result).toStrictEqual([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
			]);
		}

		{
			const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
			expect(result).toStrictEqual([
				{ name: 'John' },
				{ name: 'Jane' },
			]);
		}

		await db.execute(sql`drop view ${newYorkers1}`);
	});

	test('$count separate', async () => {
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable);

		await db.execute(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual(4);
	});

	test('$count embedded', async () => {
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.select({
			count: db.$count(countTestTable),
		}).from(countTestTable);

		await db.execute(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual([
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
		]);
	});

	test('$count separate reuse', async () => {
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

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

		await db.execute(sql`drop table ${countTestTable}`);

		expect(count1).toStrictEqual(4);
		expect(count2).toStrictEqual(5);
		expect(count3).toStrictEqual(6);
	});

	test('$count embedded reuse', async () => {
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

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

		await db.execute(sql`drop table ${countTestTable}`);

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
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable, gt(countTestTable.id, 1));

		await db.execute(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual(3);
	});

	test('$count embedded with filters', async () => {
		const countTestTable = mysqlTable('count_test', {
			id: int('id').notNull(),
			name: text('name').notNull(),
		});

		await db.execute(sql`drop table if exists ${countTestTable}`);
		await db.execute(sql`create table ${countTestTable} (id int, name text)`);

		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.select({
			count: db.$count(countTestTable, gt(countTestTable.id, 1)),
		}).from(countTestTable);

		await db.execute(sql`drop table ${countTestTable}`);

		expect(count).toStrictEqual([
			{ count: 3 },
			{ count: 3 },
			{ count: 3 },
			{ count: 3 },
		]);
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
		// A negative limit isn't dropped: it reaches the database, which rejects it
		const query = db.select().from(usersTable).limit(-1);
		expect(query.toSQL().params).toStrictEqual([-1]);
		await expect(query.execute()).rejects.toThrow();
	});

	test('define constraints as array', async () => {
		const table = mysqlTable('name', {
			id: int(),
		}, (t) => [
			index('name').on(t.id),
			primaryKey({ columns: [t.id] }),
		]);

		const { indexes, primaryKeys } = getTableConfig(table);

		expect(indexes.length).toStrictEqual(1);
		expect(primaryKeys.length).toStrictEqual(1);
	});

	test('define constraints as array inside third param', async () => {
		const table = mysqlTable('name', {
			id: int(),
		}, (t) => [
			[index('name').on(t.id), primaryKey({ columns: [t.id] })],
		]);

		const { indexes, primaryKeys } = getTableConfig(table);

		expect(indexes.length).toStrictEqual(1);
		expect(primaryKeys.length).toStrictEqual(1);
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

	test('Object keys as column names', async () => {
		// Tests the following:
		// Column with required config
		// Column with optional config without providing a value
		// Column with optional config providing a value
		// Column without config
		const users = mysqlTable('users', {
			id: bigint({ mode: 'number' }).autoincrement().primaryKey(),
			createdAt: timestamp(),
			updatedAt: timestamp({ fsp: 3 }),
			admin: boolean(),
		});

		await db.execute(sql`drop table if exists users`);
		await db.execute(
			sql`
				create table users (
					\`id\` bigint auto_increment primary key,
					\`createdAt\` timestamp,
					\`updatedAt\` timestamp(3),
					\`admin\` boolean
				)
			`,
		);

		await db.insert(users).values([
			{ createdAt: sql`now() - interval 30 day`, updatedAt: sql`now() - interval 1 day`, admin: true },
			{ createdAt: sql`now() - interval 1 day`, updatedAt: sql`now() - interval 30 day`, admin: true },
			{ createdAt: sql`now() - interval 1 day`, updatedAt: sql`now() - interval 1 day`, admin: false },
		]);
		const result = await db
			.select({ id: users.id, admin: users.admin })
			.from(users)
			.where(
				and(
					gt(users.createdAt, sql`now() - interval 7 day`),
					gt(users.updatedAt, sql`now() - interval 7 day`),
				),
			);

		expect(result).toStrictEqual([
			{ id: 3, admin: false },
		]);

		await db.execute(sql`drop table users`);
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

	test('left join (lateral)', async () => {
		await db
			.insert(citiesTable)
			.values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

		const sq = db
			.select({
				userId: users2Table.id,
				userName: users2Table.name,
				cityId: users2Table.cityId,
			})
			.from(users2Table)
			.where(eq(users2Table.cityId, citiesTable.id))
			.as('sq');

		const res = await db
			.select({
				cityId: citiesTable.id,
				cityName: citiesTable.name,
				userId: sq.userId,
				userName: sq.userName,
			})
			.from(citiesTable)
			.leftJoinLateral(sq, sql`true`);

		expect(res).toStrictEqual([
			{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
			{ cityId: 2, cityName: 'London', userId: null, userName: null },
		]);
	});

	test('inner join (lateral)', async () => {
		await db
			.insert(citiesTable)
			.values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

		const sq = db
			.select({
				userId: users2Table.id,
				userName: users2Table.name,
				cityId: users2Table.cityId,
			})
			.from(users2Table)
			.where(eq(users2Table.cityId, citiesTable.id))
			.as('sq');

		const res = await db
			.select({
				cityId: citiesTable.id,
				cityName: citiesTable.name,
				userId: sq.userId,
				userName: sq.userName,
			})
			.from(citiesTable)
			.innerJoinLateral(sq, sql`true`);

		expect(res).toStrictEqual([
			{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
		]);
	});

	test('cross join (lateral)', async () => {
		await db
			.insert(citiesTable)
			.values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }, { id: 3, name: 'Berlin' }]);

		await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }, {
			name: 'Patrick',
			cityId: 2,
		}]);

		const sq = db
			.select({
				userId: users2Table.id,
				userName: users2Table.name,
				cityId: users2Table.cityId,
			})
			.from(users2Table)
			.where(not(like(citiesTable.name, 'L%')))
			.as('sq');

		const res = await db
			.select({
				cityId: citiesTable.id,
				cityName: citiesTable.name,
				userId: sq.userId,
				userName: sq.userName,
			})
			.from(citiesTable)
			.crossJoinLateral(sq)
			.orderBy(citiesTable.id, sq.userId);

		expect(res).toStrictEqual([
			{
				cityId: 1,
				cityName: 'Paris',
				userId: 1,
				userName: 'John',
			},
			{
				cityId: 1,
				cityName: 'Paris',
				userId: 2,
				userName: 'Jane',
			},
			{
				cityId: 1,
				cityName: 'Paris',
				userId: 3,
				userName: 'Patrick',
			},
			{
				cityId: 3,
				cityName: 'Berlin',
				userId: 1,
				userName: 'John',
			},
			{
				cityId: 3,
				cityName: 'Berlin',
				userId: 2,
				userName: 'Jane',
			},
			{
				cityId: 3,
				cityName: 'Berlin',
				userId: 3,
				userName: 'Patrick',
			},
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

	test('all types', async () => {
		const table = makeAllTypes('all_types');
		await createTable(table);

		await db.insert(table).values(allTypesData);

		const rawRes = await db.select().from(table);

		expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
		expect(rawRes).toStrictEqual([allTypesData]);
	});
});

test('insert into ... select', async () => {
	const notifications = mysqlTable('notifications', {
		id: serial('id').primaryKey(),
		sentAt: timestamp('sent_at').notNull().defaultNow(),
		message: text('message').notNull(),
	});
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});
	const userNotications = mysqlTable('user_notifications', {
		userId: int('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
		notificationId: int('notification_id').notNull().references(() => notifications.id, { onDelete: 'cascade' }),
	}, (t) => ({
		pk: primaryKey({ columns: [t.userId, t.notificationId] }),
	}));

	await db.execute(sql`drop table if exists ${userNotications} cascade`);
	await db.execute(sql`drop table if exists ${users} cascade`);
	await db.execute(sql`drop table if exists ${notifications} cascade`);
	await db.execute(sql`
		create table ${notifications} (
			\`id\` serial primary key,
			\`sent_at\` timestamp not null default now(),
			\`message\` text not null
		)
	`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` text not null
		)
	`);
	await db.execute(sql`
		create table ${userNotications} (
			\`user_id\` int references users(id) on delete cascade,
			\`notification_id\` int references notifications(id) on delete cascade,
			primary key (user_id, notification_id)
		)
	`);

	await db
		.insert(notifications)
		.values({ message: 'You are one of the 3 lucky winners!' });
	const newNotification = await db
		.select({ id: notifications.id })
		.from(notifications)
		.then((result) => result[0]);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await db
		.insert(userNotications)
		.select(
			db
				.select({
					userId: users.id,
					notificationId: sql`(${newNotification!.id})`.as('notification_id'),
				})
				.from(users)
				.where(inArray(users.name, ['Alice', 'Charlie', 'Eve']))
				.orderBy(asc(users.id)),
		);
	const sentNotifications = await db.select().from(userNotications);

	expect(sentNotifications).toStrictEqual([
		{ userId: 1, notificationId: newNotification!.id },
		{ userId: 3, notificationId: newNotification!.id },
		{ userId: 5, notificationId: newNotification!.id },
	]);
});

test('insert into ... select with keys in different order', async () => {
	const users1 = mysqlTable('users1', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});
	const users2 = mysqlTable('users2', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users1}`);
	await db.execute(sql`drop table if exists ${users2}`);
	await db.execute(sql`
		create table ${users1} (
			\`id\` serial primary key,
			\`name\` text not null
		)
	`);
	await db.execute(sql`
		create table ${users2} (
			\`id\` serial primary key,
			\`name\` text not null
		)
	`);

	await db.insert(users2).values({ id: 1, name: 'First' });
	await db.insert(users1).select(
		db
			.select({
				name: users2.name,
				id: users2.id,
			})
			.from(users2),
	);
	const res = await db.select().from(users1);

	expect(res).toStrictEqual([{
		id: 1,
		name: 'First',
	}]);
});

test('MySqlTable :: select with `use index` hint', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	}, () => [usersTableNameIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	const result = await db.select()
		.from(users, {
			useIndex: [usersTableNameIndex],
		})
		.where(eq(users.name, 'David'));

	expect(result).toHaveLength(1);
	expect(result).toStrictEqual([{ id: 4, name: 'David' }]);
});

test('MySqlTable :: select with `use index` hint on 1 index', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	}, () => [usersTableNameIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);

	const query = db.select()
		.from(users, {
			useIndex: usersTableNameIndex,
		})
		.where(eq(users.name, 'David'))
		.toSQL();

	expect(query.sql).toInclude('USE INDEX (`users_name_index`)');
});

test('MySqlTable :: select with `use index` hint on multiple indexes', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
		age: int('age').notNull(),
	}, () => [usersTableNameIndex, usersTableAgeIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);
	const usersTableAgeIndex = index('users_age_index').on(users.age);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null,
			\`age\` int not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);
	await db.execute(sql`create index users_age_index ON users(age)`);

	const query = db.select()
		.from(users, {
			useIndex: [usersTableNameIndex, usersTableAgeIndex],
		})
		.where(eq(users.name, 'David'))
		.toSQL();

	expect(query.sql).toInclude('USE INDEX (`users_name_index`, `users_age_index`)');
});

test('MySqlTable :: select with `use index` hint on not existed index', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	}, () => [usersTableNameIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await expect((async () => {
		return await db.select()
			.from(users, {
				useIndex: ['some_other_index'],
			})
			.where(eq(users.name, 'David'));
	})()).rejects.toThrowError();
});

test('MySqlTable :: select with `use index` + `force index` incompatible hints', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
		age: int('age').notNull(),
	}, () => [usersTableNameIndex, usersTableAgeIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);
	const usersTableAgeIndex = index('users_age_index').on(users.age);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null,
			\`age\` int not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);
	await db.execute(sql`create index users_age_index ON users(age)`);

	await db.insert(users).values([
		{ name: 'Alice', age: 18 },
		{ name: 'Bob', age: 19 },
		{ name: 'Charlie', age: 20 },
		{ name: 'David', age: 21 },
		{ name: 'Eve', age: 22 },
	]);

	await expect((async () => {
		return await db.select()
			.from(users, {
				useIndex: [usersTableNameIndex],
				forceIndex: [usersTableAgeIndex],
			})
			.where(eq(users.name, 'David'));
	})()).rejects.toThrowError();
});

test('MySqlTable :: select with join `use index` hint', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await db.insert(posts).values([
		{ text: 'Alice post', userId: 1 },
		{ text: 'Bob post', userId: 2 },
		{ text: 'Charlie post', userId: 3 },
		{ text: 'David post', userId: 4 },
		{ text: 'Eve post', userId: 5 },
	]);

	const result = await db.select({
		userId: users.id,
		name: users.name,
		postId: posts.id,
		text: posts.text,
	})
		.from(users)
		.leftJoin(posts, eq(users.id, posts.userId), {
			useIndex: [postsTableUserIdIndex],
		})
		.where(and(
			eq(users.name, 'David'),
			eq(posts.text, 'David post'),
		));

	expect(result).toHaveLength(1);
	expect(result).toStrictEqual([{ userId: 4, name: 'David', postId: 4, text: 'David post' }]);
});

test('MySqlTable :: select with join `use index` hint on 1 index', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	const query = db.select({
		userId: users.id,
		name: users.name,
		postId: posts.id,
		text: posts.text,
	})
		.from(users)
		.leftJoin(posts, eq(users.id, posts.userId), {
			useIndex: postsTableUserIdIndex,
		})
		.where(and(
			eq(users.name, 'David'),
			eq(posts.text, 'David post'),
		)).toSQL();

	expect(query.sql).toInclude('USE INDEX (`posts_user_id_index`)');
});

test('MySqlTable :: select with cross join `use index` hint', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	await db.insert(users).values([
		{ id: 1, name: 'Alice' },
		{ id: 2, name: 'Bob' },
	]);

	await db.insert(posts).values([
		{ id: 1, text: 'Alice post', userId: 1 },
		{ id: 2, text: 'Bob post', userId: 2 },
	]);

	const result = await db.select()
		.from(users)
		.crossJoin(posts, {
			useIndex: [postsTableUserIdIndex],
		})
		.orderBy(users.id, posts.id);

	expect(result).toStrictEqual([{
		users: { id: 1, name: 'Alice' },
		posts: { id: 1, text: 'Alice post', userId: 1 },
	}, {
		users: { id: 1, name: 'Alice' },
		posts: { id: 2, text: 'Bob post', userId: 2 },
	}, {
		users: { id: 2, name: 'Bob' },
		posts: { id: 1, text: 'Alice post', userId: 1 },
	}, {
		users: { id: 2, name: 'Bob' },
		posts: { id: 2, text: 'Bob post', userId: 2 },
	}]);
});

test('MySqlTable :: select with cross join `use index` hint on 1 index', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	const query = db.select({
		userId: users.id,
		name: users.name,
		postId: posts.id,
		text: posts.text,
	})
		.from(users)
		.crossJoin(posts, {
			useIndex: postsTableUserIdIndex,
		})
		.where(and(
			eq(users.name, 'David'),
			eq(posts.text, 'David post'),
		)).toSQL();

	expect(query.sql).toInclude('USE INDEX (`posts_user_id_index`)');
});

test('MySqlTable :: select with join `use index` hint on multiple indexes', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex, postsTableTextIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);
	const postsTableTextIndex = index('posts_text_index').on(posts.text);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);
	await db.execute(sql`create index posts_text_index ON posts(text)`);

	const query = db.select({
		userId: users.id,
		name: users.name,
		postId: posts.id,
		text: posts.text,
	})
		.from(users)
		.leftJoin(posts, eq(users.id, posts.userId), {
			useIndex: [postsTableUserIdIndex, postsTableTextIndex],
		})
		.where(and(
			eq(users.name, 'David'),
			eq(posts.text, 'David post'),
		)).toSQL();

	expect(query.sql).toInclude('USE INDEX (`posts_user_id_index`, `posts_text_index`)');
});

test('MySqlTable :: select with join `use index` hint on not existed index', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await db.insert(posts).values([
		{ text: 'Alice post', userId: 1 },
		{ text: 'Bob post', userId: 2 },
		{ text: 'Charlie post', userId: 3 },
		{ text: 'David post', userId: 4 },
		{ text: 'Eve post', userId: 5 },
	]);

	await expect((async () => {
		return await db.select({
			userId: users.id,
			name: users.name,
			postId: posts.id,
			text: posts.text,
		})
			.from(users)
			.leftJoin(posts, eq(users.id, posts.userId), {
				useIndex: ['some_other_index'],
			})
			.where(and(
				eq(users.name, 'David'),
				eq(posts.text, 'David post'),
			));
	})()).rejects.toThrowError();
});

test('MySqlTable :: select with join `use index` + `force index` incompatible hints', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex, postsTableTextIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);
	const postsTableTextIndex = index('posts_text_index').on(posts.text);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);
	await db.execute(sql`create index posts_text_index ON posts(text)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await db.insert(posts).values([
		{ text: 'Alice post', userId: 1 },
		{ text: 'Bob post', userId: 2 },
		{ text: 'Charlie post', userId: 3 },
		{ text: 'David post', userId: 4 },
		{ text: 'Eve post', userId: 5 },
	]);

	await expect((async () => {
		return await db.select({
			userId: users.id,
			name: users.name,
			postId: posts.id,
			text: posts.text,
		})
			.from(users)
			.leftJoin(posts, eq(users.id, posts.userId), {
				useIndex: [postsTableUserIdIndex],
				forceIndex: [postsTableTextIndex],
			})
			.where(and(
				eq(users.name, 'David'),
				eq(posts.text, 'David post'),
			));
	})()).rejects.toThrowError();
});

test('MySqlTable :: select with Subquery join `use index`', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	await db.insert(users).values([
		{ name: 'Alice' },
		{ name: 'Bob' },
		{ name: 'Charlie' },
		{ name: 'David' },
		{ name: 'Eve' },
	]);

	await db.insert(posts).values([
		{ text: 'Alice post', userId: 1 },
		{ text: 'Bob post', userId: 2 },
		{ text: 'Charlie post', userId: 3 },
		{ text: 'David post', userId: 4 },
		{ text: 'Eve post', userId: 5 },
	]);

	const sq = db.select().from(posts, { useIndex: [postsTableUserIdIndex] }).where(eq(posts.userId, 1)).as('sq');

	const result = await db.select({
		userId: users.id,
		name: users.name,
		postId: sq.id,
		text: sq.text,
	})
		.from(users)
		.leftJoin(sq, eq(users.id, sq.userId))
		.where(eq(users.name, 'Alice'));

	expect(result).toHaveLength(1);
	expect(result).toStrictEqual([{ userId: 1, name: 'Alice', postId: 1, text: 'Alice post' }]);
});

test('MySqlTable :: select with Subquery join with `use index` in join', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	});

	const posts = mysqlTable('posts', {
		id: serial('id').primaryKey(),
		text: varchar('text', { length: 100 }).notNull(),
		userId: int('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
	}, () => [postsTableUserIdIndex]);
	const postsTableUserIdIndex = index('posts_user_id_index').on(posts.userId);

	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`
		create table ${posts} (
			\`id\` serial primary key,
			\`text\` varchar(100) not null,
			\`user_id\` int not null references users(id) on delete cascade
		)
	`);
	await db.execute(sql`create index posts_user_id_index ON posts(user_id)`);

	const sq = db.select().from(posts).where(eq(posts.userId, 1)).as('sq');

	const query = db.select({
		userId: users.id,
		name: users.name,
		postId: sq.id,
		text: sq.text,
	})
		.from(users)
		// @ts-expect-error
		.leftJoin(sq, eq(users.id, sq.userId, { useIndex: [postsTableUserIdIndex] }))
		.where(eq(users.name, 'Alice'))
		.toSQL();

	expect(query.sql).not.toInclude('USE INDEX');
});

test('View :: select with `use index` hint', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	}, () => [usersTableNameIndex]);

	const usersTableNameIndex = index('users_name_index').on(users.name);

	const usersView = mysqlView('users_view').as((qb) => qb.select().from(users));

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);
	await db.execute(sql`create view ${usersView} as select * from ${users}`);

	// @ts-expect-error
	const query = db.select().from(usersView, {
		useIndex: [usersTableNameIndex],
	}).toSQL();

	expect(query.sql).not.toInclude('USE INDEX');

	await db.execute(sql`drop view ${usersView}`);
});

test('Subquery :: select with `use index` hint', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: varchar('name', { length: 100 }).notNull(),
	}, () => [usersTableNameIndex]);
	const usersTableNameIndex = index('users_name_index').on(users.name);

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`
		create table ${users} (
			\`id\` serial primary key,
			\`name\` varchar(100) not null
		)
	`);
	await db.execute(sql`create index users_name_index ON users(name)`);

	const sq = db.select().from(users).as('sq');

	// @ts-expect-error
	const query = db.select().from(sq, {
		useIndex: [usersTableNameIndex],
	}).toSQL();

	expect(query.sql).not.toInclude('USE INDEX');
});

test('sql operator as cte', async () => {
	const users = mysqlTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (id serial not null primary key, name text not null)`);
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

test('all types ~codecs~', async () => {
	const db = drizzle({
		client,
		relations: defineRelations({ allTypesTable, ...boundsSchema }, (r) => ({
			allTypesTable: {
				self: r.many.allTypesTable({
					from: r.allTypesTable.serial,
					to: r.allTypesTable.serial,
				}),
			},
			...boundsRelations(r),
		})),
	});

	await db.execute(sql`DROP TABLE IF EXISTS ${allTypesTable} CASCADE;`);
	await db.execute(
		sql`CREATE TABLE ${allTypesTable} (${
			sql.join(
				Object.values(getTableColumns(allTypesTable)).map((c) =>
					sql`${sql.identifier(c.name)} ${sql.raw(c.getSQLType())}`
				),
				sql`, `,
			)
		})`,
	);

	await db.insert(allTypesTable).values(allTypesData);

	const session = (<any> db).session as MySqlAsyncSession;

	const queryRes = await session.objects<AllTypes>(
		db.select(
			Object.fromEntries(Object.entries(getTableColumns(allTypesTable)).map(([k, v]) => [k, v.as(v.name)])),
		).from(allTypesTable).getSQL(),
	).then((e) =>
		normalizeDataWithDbCodecs({
			db,
			columns: getColumns(allTypesTable),
			data: e,
			mode: 'query',
		})[0]
	);

	expect(queryRes).toStrictEqual(allTypesData);

	const { relationRes, rootRes } = await session.objects(
		db.query.allTypesTable.findFirst({
			with: {
				self: true,
			},
		}).getSQL(),
	).then((e) => {
		const [{ self: relationRaw, ...rootRaw }] = e as [Record<string, any>];

		return {
			relationRes: normalizeDataWithDbCodecs({
				db,
				columns: getColumns(allTypesTable),
				data: relationRaw,
				mode: 'json',
			})[0]!,
			rootRes: normalizeDataWithDbCodecs({
				db,
				columns: getColumns(allTypesTable),
				data: [rootRaw],
				mode: 'query',
			})[0]!,
		};
	});

	expect(relationRes).toStrictEqual(allTypesData);
	expect(rootRes).toStrictEqual(allTypesData);

	await assertAllTypesBounds(db, { rqb: true });
	await assertAllTypesTemporalBounds(db, { data: temporalBoundsDataNoStrings, rqb: true });
});

test('all types ~json~', async () => {
	const table = mysqlTable('all_types_json', {
		id: int('id').primaryKey(),
		json: json('json'),
	});
	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (id int primary key, json json)`);

	const { input, output } = jsonRows(['json']);

	await db.insert(table).values(input);

	// json text as the database stores it, read without decoding
	const stored = await db.select({
		id: table.id,
		json: sql<string>`cast(${table.json} as char)`,
	}).from(table).orderBy(table.id);

	expect(await db.select().from(table).orderBy(table.id)).toStrictEqual(output);
	expect(parseStoredJson(stored)).toStrictEqual(output);
});

const createTable = async (table: MySqlTable) => {
	await db.execute(sql`DROP TABLE IF EXISTS ${table} CASCADE;`);
	await db.execute(
		sql`CREATE TABLE ${table} (${
			sql.join(
				Object.values(getTableColumns(table)).map((c) => sql`${sql.identifier(c.name)} ${sql.raw(c.getSQLType())}`),
				sql`, `,
			)
		})`,
	);
};

test('Mappers: correct mappers enabled', async () => {
	const jitDb = drizzle({ client, jit: true });

	const dialect: MySqlDialect = (db as any).dialect;
	const jitDialect: MySqlDialect = (jitDb as any).dialect;

	expect(dialect.mapperGenerators.relationalRows === makeDefaultRqbMapper).toStrictEqual(true);
	expect(dialect.mapperGenerators.rows === makeDefaultQueryMapper).toStrictEqual(true);
	expect(jitDialect.mapperGenerators.relationalRows === makeJitRqbMapper).toStrictEqual(true);
	expect(jitDialect.mapperGenerators.rows === makeJitQueryMapper).toStrictEqual(true);
});

const dnStaff = mysqlTable('dn_staff', (t) => ({ userId: t.int('user_id').primaryKey() }));
const dnPeople = mysqlTable('dn_people', (t) => ({
	id: t.int('id').primaryKey(),
	name: t.text('name').notNull(),
	nick: t.text('nick'),
}));
const dnTicket = mysqlTable('dn_ticket', (t) => ({
	id: t.int('id').primaryKey(),
	staffId: t.int('staff_id'),
}));
const dnVStaff = mysqlTable('dn_vstaff', (t) => ({
	id: t.int('id').primaryKey(),
	deptId: t.int('dept_id'),
}));
const dnDept = mysqlTable('dn_dept', (t) => ({
	id: t.int('id').primaryKey(),
	name: t.text('name').notNull(),
}));
const dnEmp = mysqlTable('dn_emp', (t) => ({
	id: t.int('id').primaryKey(),
	staffId: t.int('staff_id'),
}));
const dnStaffView = mysqlView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

const dnSchema = { dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp, dnStaffView };

async function runDeepNullification(db: BunMySqlDatabase<any>) {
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
	test(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_1', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users });

		const result = await db.select().from(users);

		expect(result).toStrictEqual([]);
	});

	test(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_2', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users });

		const insertedIds = await db.insert(users).values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}]).$returningId();

		expect(insertedIds).toStrictEqual([]);

		const selected = await db.select({ name: users.name }).from(users);

		expect(selected).toStrictEqual([{ name: 'First' }]);
	});

	test(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_3', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users });

		const insertedIds = await db.insert(users).values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}]).$returningId();

		expect(insertedIds).toStrictEqual([]);

		const selected = await db.select({ isBanned: users.isBanned }).from(users);

		expect(selected).toStrictEqual([{ isBanned: null }]);
	});

	test(`Mappers: insert $returningId + select${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_4', (t) => ({
			id: t.bigint('id', { mode: 'number' }).autoincrement().primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users });

		const insertedIds = await db.insert(users).values([{
			name: 'First',
			createdAt: mappersDate,
		}, {
			name: 'Second',
			createdAt: mappersDate,
			isBanned: true,
		}, {
			name: 'Third',
			createdAt: mappersDate,
		}]).$returningId();

		expect(insertedIds).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

		const selected = await db.select().from(users);

		expect(selected).toStrictEqual([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
			isBanned: null,
		}, {
			id: 2,
			name: 'Second',
			createdAt: mappersDate,
			isBanned: true,
		}, {
			id: 3,
			name: 'Third',
			createdAt: mappersDate,
			isBanned: null,
		}]);
	});

	test(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_5', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const posts = mysqlTable('mappers_posts_1', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
			content: t.text('content'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });

		const insertedIds = await db.insert(users).values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}, {
			id: 2,
			name: 'Second',
			createdAt: mappersDate,
			isBanned: true,
		}, {
			id: 3,
			name: 'Third',
			createdAt: mappersDate,
		}]).$returningId();

		expect(insertedIds).toStrictEqual([]);

		await db.insert(posts).values({
			id: 1,
			authorId: 1,
			content: 'p1',
		});

		const selected1 = await db.select({ user: users, post: posts }).from(users).leftJoin(
			posts,
			eq(users.id, posts.authorId),
		);
		const selected2 = await db.select({ user: users, post: posts }).from(users).innerJoin(
			posts,
			eq(users.id, posts.authorId),
		);
		const selected3 = await db.select({
			userId: users.id,
			postId: posts.id,
			name: users.name,
			isBanned: users.isBanned,
			content: posts.content,
			createdAt: users.createdAt,
		}).from(users).leftJoin(
			posts,
			eq(users.id, posts.authorId),
		);
		const selected4 = await db.select({
			userId: users.id,
			postId: posts.id,
			name: users.name,
			isBanned: users.isBanned,
			content: posts.content,
			createdAt: users.createdAt,
		}).from(users).innerJoin(
			posts,
			eq(users.id, posts.authorId),
		);

		expect(selected1).toStrictEqual([{
			user: {
				id: 1,
				name: 'First',
				createdAt: mappersDate,
				isBanned: null,
			},
			post: {
				id: 1,
				authorId: 1,
				content: 'p1',
			},
		}, {
			user: {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			},
			post: null,
		}, {
			user: {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
				isBanned: null,
			},
			post: null,
		}]);
		expect(selected2).toStrictEqual([{
			user: {
				id: 1,
				name: 'First',
				createdAt: mappersDate,
				isBanned: null,
			},
			post: {
				id: 1,
				authorId: 1,
				content: 'p1',
			},
		}]);
		expect(selected3).toStrictEqual([
			{
				content: 'p1',
				createdAt: mappersDate,
				isBanned: null,
				name: 'First',
				postId: 1,
				userId: 1,
			},
			{
				content: null,
				createdAt: mappersDate,
				isBanned: true,
				name: 'Second',
				postId: null,
				userId: 2,
			},
			{
				content: null,
				createdAt: mappersDate,
				isBanned: null,
				name: 'Third',
				postId: null,
				userId: 3,
			},
		]);
		expect(selected4).toStrictEqual([
			{
				content: 'p1',
				createdAt: mappersDate,
				isBanned: null,
				name: 'First',
				postId: 1,
				userId: 1,
			},
		]);
	});

	test(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('mappers_users_6', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.text('name').notNull(),
			createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
			isBanned: t.boolean('is_banned'),
		}));

		const posts = mysqlTable('mappers_posts_2', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
			content: t.text('content'),
		}));

		await push({ users, posts });
		const db = drizzle({
			client,
			jit,
			relations: defineRelations({ users, posts }, (r) => ({
				users: {
					post: r.one.posts({
						from: r.users.id,
						to: r.posts.authorId,
					}),
					posts: r.one.posts({
						from: r.users.id,
						to: r.posts.authorId,
					}),
				},
				posts: {
					author: r.one.users({
						from: r.posts.authorId,
						to: r.users.id,
					}),
					authors: r.many.users({
						from: r.posts.authorId,
						to: r.users.id,
					}),
				},
			})),
		});

		const empty1 = await db.query.users.findFirst();
		const empty2 = await db.query.users.findMany();

		expect(empty1).toStrictEqual(undefined);
		expect(empty2).toStrictEqual([]);

		const insertedIds = await db.insert(users).values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}, {
			id: 2,
			name: 'Second',
			createdAt: mappersDate,
			isBanned: true,
		}, {
			id: 3,
			name: 'Third',
			createdAt: mappersDate,
		}]).$returningId();

		expect(insertedIds).toStrictEqual([]);

		await db.insert(posts).values({
			id: 1,
			authorId: 1,
			content: 'p1',
		});

		const simple1 = await db.query.users.findFirst();
		const simple2 = await db.query.users.findMany();

		expect(simple1).toStrictEqual(
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
			},
		);
		expect(simple2).toStrictEqual([
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
			},
			{
				createdAt: mappersDate,
				id: 2,
				isBanned: true,
				name: 'Second',
			},
			{
				createdAt: mappersDate,
				id: 3,
				isBanned: null,
				name: 'Third',
			},
		]);

		const extra1 = await db.query.users.findFirst({
			extras: {
				sql: sql`SELECT 1`.mapWith(Number),
				sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
			},
		});
		const extra2 = await db.query.users.findMany({
			extras: {
				sql: sql`SELECT 1`.mapWith(Number),
				sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
			},
		});

		expect(extra1).toStrictEqual(
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
				sql: 1,
				sqlWrapper: 2,
			},
		);
		expect(extra2).toStrictEqual([
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
				sql: 1,
				sqlWrapper: 2,
			},
			{
				createdAt: mappersDate,
				id: 2,
				isBanned: true,
				name: 'Second',
				sql: 1,
				sqlWrapper: 2,
			},
			{
				createdAt: mappersDate,
				id: 3,
				isBanned: null,
				name: 'Third',
				sql: 1,
				sqlWrapper: 2,
			},
		]);

		const nested1 = await db.query.users.findFirst({
			with: {
				post: {
					with: {
						author: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`false`,
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`false`,
							},
						},
					},
					extras: {
						sql: sql`SELECT 1`.mapWith(Number),
						sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
					},
				},
				posts: {
					with: {
						author: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
					},
					extras: {
						sql: sql`SELECT 1`.mapWith(Number),
						sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
					},
				},
			},
			extras: {
				sql: sql`SELECT 1`.mapWith(Number),
				sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
			},
		});
		const nested2 = await db.query.users.findMany({
			with: {
				post: {
					with: {
						author: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`false`,
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`false`,
							},
						},
					},
					extras: {
						sql: sql`SELECT 1`.mapWith(Number),
						sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
					},
				},
				posts: {
					with: {
						author: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
					},
					extras: {
						sql: sql`SELECT 1`.mapWith(Number),
						sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
					},
				},
			},
			extras: {
				sql: sql`SELECT 1`.mapWith(Number),
				sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
			},
		});

		expect(nested1).toStrictEqual(
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
				post: {
					author: null,
					authorId: 1,
					authors: [],
					content: 'p1',
					id: 1,
					sql: 1,
					sqlWrapper: 2,
				},
				posts: {
					author: {
						createdAt: mappersDate,
						id: 1,
						isBanned: null,
						name: 'First',
						sql: 1,
						sqlWrapper: 2,
					},
					authorId: 1,
					authors: [
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
					],
					content: 'p1',
					id: 1,
					sql: 1,
					sqlWrapper: 2,
				},
				sql: 1,
				sqlWrapper: 2,
			},
		);
		expect(nested2).toStrictEqual([
			{
				createdAt: mappersDate,
				id: 1,
				isBanned: null,
				name: 'First',
				post: {
					author: null,
					authorId: 1,
					authors: [],
					content: 'p1',
					id: 1,
					sql: 1,
					sqlWrapper: 2,
				},
				posts: {
					author: {
						createdAt: mappersDate,
						id: 1,
						isBanned: null,
						name: 'First',
						sql: 1,
						sqlWrapper: 2,
					},
					authorId: 1,
					authors: [
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
					],
					content: 'p1',
					id: 1,
					sql: 1,
					sqlWrapper: 2,
				},
				sql: 1,
				sqlWrapper: 2,
			},
			{
				createdAt: mappersDate,
				id: 2,
				isBanned: true,
				name: 'Second',
				post: null,
				posts: null,
				sql: 1,
				sqlWrapper: 2,
			},
			{
				createdAt: mappersDate,
				id: 3,
				isBanned: null,
				name: 'Third',
				post: null,
				posts: null,
				sql: 1,
				sqlWrapper: 2,
			},
		]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5724
	test(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async () => {
		let customCast = false;
		let customMap = false;

		const codecBypass = customType<{
			data: Date;
			driverData: string;
			jsonData: string;
		}>({
			codec: 'timestamp',
			dataType: () => 'timestamp(3)',
			forJsonSelect: (identifier, sql) => {
				customCast = true;
				return sql`cast(${identifier} as char)`;
			},
			fromJson: (v) => {
				customMap = true;
				return new Date(v + '+0000');
			},
			toDriver: (v) => v.toISOString().replace('T', ' ').replace('Z', ''),
		});

		const users = mysqlTable('users_823', (t) => ({
			id: t.int().primaryKey(),
			name: t.text().notNull(),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			createdAtStr: t.timestamp('created_at_str', { fsp: 3, mode: 'string' }).notNull(),
			cus: codecBypass('custom').notNull(),
		}));

		const usersView = mysqlView('users_823_v').as((qb) =>
			qb.select({
				...getColumns(users),
				max: max(users.createdAt).as('max'),
				maxStr: max(users.createdAtStr).as('max_str'),
				sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
				sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
				sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
					.as('sq_tag'),
			}).from(users).groupBy(users.id)
		);

		await push({ users, usersView });

		const db = drizzle({
			client,
			jit,
			relations: defineRelations({ users, usersView }, (r) => ({
				users: {
					self: r.one.users({
						from: r.users.id,
						to: r.users.id,
					}),
				},
				usersView: {
					self: r.one.usersView({
						from: r.usersView.id,
						to: r.usersView.id,
					}),
				},
			})),
		});

		const exDateStr = '1970-01-16 16:45:46.351';
		const exDate = new Date(exDateStr);

		await db.insert(users).values({
			id: 1,
			name: 'First',
			createdAt: exDate,
			createdAtStr: exDateStr,
			cus: exDate,
		});

		const res = await db.select({
			...getColumns(users),
			max: max(users.createdAt).as('max'),
			maxStr: max(users.createdAtStr).as('max_str'),
			sq: db.select({ createdAt: users.createdAt }).from(users).as('sq'),
			sqAliased: db.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
			sqTag: db.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
				.as('sq_tag'),
		}).from(users).groupBy(users.id);

		const viewRes = await db.select().from(usersView);

		const nested = await db.query.users.findFirst({
			with: {
				self: {
					extras: {
						max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
						maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
					},
				},
			},
			extras: {
				max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
				maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
			},
		});

		const viewNested = await db.query.usersView.findFirst({
			with: {
				self: true,
			},
		});

		expect(res).toStrictEqual([
			{
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				max: exDate,
				maxStr: exDateStr,
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				cus: exDate,
			},
		]);
		expect(viewRes).toStrictEqual([
			{
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				max: exDate,
				maxStr: exDateStr,
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				cus: exDate,
			},
		]);

		expect(customCast).toBeTruthy();
		expect(customMap).toBeTruthy();

		expect(nested).toStrictEqual(
			{
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				max: exDate,
				maxStr: exDateStr,
				cus: exDate,
				self: {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					cus: exDate,
				},
			},
		);

		type ViewRow = typeof usersView.$inferSelect;
		type ViewNestedRow = {
			[K in keyof (ViewRow & { self: ViewRow | null })]: (ViewRow & { self: ViewRow | null })[K];
		};

		expectTypeOf(viewNested).toEqualTypeOf<ViewNestedRow | undefined>();

		expect(viewNested).toStrictEqual(
			{
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				max: exDate,
				maxStr: exDateStr,
				cus: exDate,
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				self: {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					cus: exDate,
					sq: exDate,
					sqAliased: exDate,
					sqTag: 'tag-1',
				},
			},
		);
	});

	test(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('nullify1_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			city: t.text('city'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify1_users`);
		await db.execute(sql`CREATE TABLE nullify1_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, bio TEXT, city TEXT)`);

		await db.insert(users).values({ name: 'John' });

		const res = await db.select({ id: users.id, meta: { bio: users.bio, city: users.city } }).from(users);

		expect(res).toEqual([{ id: 1, meta: { bio: null, city: null } }]);

		await db.execute(sql`DROP TABLE nullify1_users`);
	});

	test(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = mysqlTable('nullify2_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = mysqlTable('nullify2_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			cityId: t.int('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify2_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify2_cities`);
		await db.execute(sql`CREATE TABLE nullify2_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL)`);
		await db.execute(
			sql`CREATE TABLE nullify2_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, bio TEXT, city_id INT)`,
		);

		await db.insert(cities).values([{ name: 'Paris' }]);
		await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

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

		await db.execute(sql`DROP TABLE nullify2_users`);
		await db.execute(sql`DROP TABLE nullify2_cities`);
	});

	test(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = mysqlTable('nullify3_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = mysqlTable('nullify3_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.int('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify3_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify3_cities`);
		await db.execute(sql`CREATE TABLE nullify3_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL)`);
		await db.execute(sql`CREATE TABLE nullify3_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INT)`);

		await db.insert(cities).values([{ name: 'Paris' }]);
		await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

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

		await db.execute(sql`DROP TABLE nullify3_users`);
		await db.execute(sql`DROP TABLE nullify3_cities`);
	});

	test(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = mysqlTable('nullify4_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
			zip: t.text('zip'),
		}));
		const users = mysqlTable('nullify4_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.int('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify4_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify4_cities`);
		await db.execute(
			sql`CREATE TABLE nullify4_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL, state TEXT, zip TEXT)`,
		);
		await db.execute(sql`CREATE TABLE nullify4_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INT)`);

		await db.insert(cities).values([
			{ name: 'Paris', state: 'IDF', zip: '75' },
			{ name: 'London' },
		]);
		await db.insert(users).values([
			{ name: 'John', cityId: 1 },
			{ name: 'Jane', cityId: 2 },
			{ name: 'Jack' },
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

		await db.execute(sql`DROP TABLE nullify4_users`);
		await db.execute(sql`DROP TABLE nullify4_cities`);
	});

	test(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, async () => {
		const cities = mysqlTable('nullify5_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
		}));
		const users = mysqlTable('nullify5_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.int('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify5_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify5_cities`);
		await db.execute(sql`CREATE TABLE nullify5_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL, state TEXT)`);
		await db.execute(sql`CREATE TABLE nullify5_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INT)`);

		await db.insert(cities).values([{ name: 'Paris', state: 'IDF' }, { name: 'London' }]);
		await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 2 }]);

		const res = await db
			.select({ name: users.name, c: { state: cities.state, cityUpper: sql<string | null>`upper(${cities.name})` } })
			.from(users)
			.leftJoin(cities, eq(users.cityId, cities.id))
			.orderBy(users.id);

		expect(res).toEqual([
			{ name: 'John', c: { state: 'IDF', cityUpper: 'PARIS' } },
			{ name: 'Jane', c: { state: null, cityUpper: 'LONDON' } },
		]);

		await db.execute(sql`DROP TABLE nullify5_users`);
		await db.execute(sql`DROP TABLE nullify5_cities`);
	});

	test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async () => {
		await push(dnSchema);
		await runDeepNullification(jit ? drizzle({ client, jit: true }) : db);
	});

	test(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('jo_kinds_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_kinds_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
		const customs = mysqlTable('jo_kinds_custom', { value: customText('value').notNull() });

		await push({ customs });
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
		const users = mysqlTable('jo_joins_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_joins_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
	});

	test(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('jo_auto_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_auto_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
		const users = mysqlTable('sql_null_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('sql_null_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = mysqlView('sql_null_view').as((qb) =>
			qb.select({
				id: users.id,
				upper: sql<string>`upper(${users.name})`.as('upper'),
				group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
				object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
			}).from(users)
		);

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts, view });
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
		const users = mysqlTable('nest_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('nest_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = mysqlView('nest_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const jsonView = mysqlView('nest_json_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const deepView = mysqlView('nest_deep_view').as((qb) => {
			const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as('base');
			const sq = qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

			return qb.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.baseId} + 1`));
		});

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts, view, jsonView, deepView });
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
		// MySQL misorders rows when the outer query's table is also selected from in its derived tables - an alias avoids it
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
		const users = mysqlTable('jo_sq_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
		const users = mysqlTable('jo_with_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_with_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
		const users = mysqlTable('jo_joined_sq_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('jo_joined_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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

		const lateralSq = db.select({
			author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
		}).from(users).where(eq(users.id, posts.authorId)).as('lateral_sq');

		const lateral = await db.select().from(posts).leftJoinLateral(lateralSq, sql`true`).orderBy(posts.id);

		expectTypeOf(lateral).toEqualTypeOf<{
			jo_joined_sq_posts: { id: number; authorId: number | null; title: string };
			lateral_sq: { author: { id: number; name: string; createdAt: Date } } | null;
		}[]>();

		expect(lateral).toStrictEqual([
			{ jo_joined_sq_posts: jsonObjectPosts[0]!, lateral_sq: { author: first } },
			{ jo_joined_sq_posts: jsonObjectPosts[1]!, lateral_sq: { author: first } },
			{ jo_joined_sq_posts: jsonObjectPosts[2]!, lateral_sq: null },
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
		const users = mysqlTable('ja_kinds_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('ja_kinds_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
		const customs = mysqlTable('ja_kinds_custom', { value: customText('value').notNull() });

		await push({ customs });
		await db.insert(customs).values({ value: 'nick' });

		const customRes = await db.select({
			direct: sql.jsonArray(customs.value),
			mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
		}).from(customs);

		expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
		expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
	});

	test(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = mysqlTable('ja_sq_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			meta: t.json('meta').$type<{ tags: string[] }>(),
		}));
		const posts = mysqlTable('ja_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await push({ users, posts });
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
	const exTbl = mysqlTable('no_default_override', (t) => ({
		id: t.int('id').primaryKey(),
		defSql: t.int('def_sql').default(sql`1`),
		defNum: t.int('def_num').default(1),
		defFn: t.int('def_fn').$defaultFn(() => 1),
		defUpdFn: t.int('def_upd_fn').$onUpdateFn(() => 1),
		defMix1: t.int('def_mix1').default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
		defMix2: t.int('def_mix2').$defaultFn(() => 2).$onUpdateFn(() => 3),
		defMix3: t.int('def_mix3').default(1).$defaultFn(() => 2),
		defMix4: t.int('def_mix4').default(sql`1`).$onUpdateFn(() => 3),
	}));

	await db.execute(sql`DROP TABLE IF EXISTS no_default_override`);
	await db.execute(sql`CREATE TABLE no_default_override (
		id int primary key,
		def_sql int default 1,
		def_num int default 1,
		def_fn int,
		def_upd_fn int,
		def_mix1 int default 1,
		def_mix2 int,
		def_mix3 int default 1,
		def_mix4 int default 1
	)`);

	await db.insert(exTbl).values({ id: 1 });

	const res = await db.select().from(exTbl);

	expect(res).toStrictEqual([{
		id: 1,
		defSql: 1,
		defNum: 1,
		defFn: 1,
		defUpdFn: 1,
		defMix1: 2,
		defMix2: 2,
		defMix3: 2,
		defMix4: 1,
	}]);

	await db.execute(sql`DROP TABLE no_default_override`);
});

describe('raw execute', () => {
	// https://github.com/drizzle-team/drizzle-orm/issues/661
	test('raw db.execute type matches returned data', async () => {
		const table = sql.identifier('raw_execute_types');

		await db.execute<never>(sql`drop table if exists ${table}`);

		// DDL
		const created = await db.execute<never>(
			sql`create table ${table} (\`id\` int primary key, \`name\` text not null)`,
		);
		expectTypeOf(created).toEqualTypeOf<[] & Record<string, unknown>>();
		expect([...created]).toStrictEqual([]);
		expect(created).toMatchObject({ affectedRows: 0 });

		// `insert` without returning
		const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
		expectTypeOf(inserted).toEqualTypeOf<[] & Record<string, unknown>>();
		expect([...inserted]).toStrictEqual([]);
		expect(inserted).toMatchObject({ affectedRows: 1 });

		// Simple select
		const selected = await db.execute<{ id: number; name: string }>(sql`select \`id\`, \`name\` from ${table}`);
		expectTypeOf(selected).toEqualTypeOf<{ id: number; name: string }[] & Record<string, unknown>>();
		expect([...selected]).toStrictEqual([{ id: 1, name: 'John' }]);

		// Multi-statement
		const multi = await db.execute(sql`insert into ${table} values (2, 'Jane'); select \`id\`, \`name\` from ${table}`);
		expectTypeOf(multi).toEqualTypeOf<BunMySqlRawExecuteResult>();
		expect(multi).toHaveLength(2);
		const [multiInserted, multiSelected] = multi as (Record<string, unknown>[] & Record<string, unknown>)[];
		expect([...multiInserted!]).toStrictEqual([]);
		expect(multiInserted).toMatchObject({ affectedRows: 1 });
		expect([...multiSelected!]).toStrictEqual([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

		await db.execute<never>(sql`drop table ${table}`);
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/5939
test('Query error params', async () => {
	for (const paramsInErrors of [undefined, false, true]) {
		const paramsDb = drizzle({ client, paramsInErrors });

		const error = await paramsDb.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`)
			.catch((e) => e);

		expect(error).toBeInstanceOf(DrizzleQueryError);
		expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
		expect(error.message).toBe(
			paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
		);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5939
test('Query error params - transaction', async () => {
	for (const paramsInErrors of [undefined, false, true]) {
		const paramsDb = drizzle({ client, paramsInErrors });

		const error = await paramsDb.transaction(async (tx) => {
			await tx.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`);
		}).catch((e) => e);

		expect(error).toBeInstanceOf(DrizzleQueryError);
		expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
		expect(error.message).toBe(
			paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
		);
	}
});
