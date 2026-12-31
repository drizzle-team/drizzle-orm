import { composeHint, requireEnv } from '@drizzle/test-utils';
import { SQL as BunSQL } from 'bun';
import { afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, test } from 'bun:test';
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import {
	and,
	arrayContained,
	arrayContains,
	arrayOverlaps,
	asc,
	avg,
	avgDistinct,
	count,
	countDistinct,
	defineRelations,
	DrizzleQueryError,
	eq,
	Equal,
	exists,
	getColumns,
	getTableColumns,
	gt,
	gte,
	ilike,
	inArray,
	is,
	lt,
	max,
	min,
	notInArray,
	or,
	SQL,
	sql,
	SQLWrapper,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';
import type { BunSQLDatabase, BunSQLRawExecuteResult } from 'drizzle-orm/bun-sql/postgres';
import { authenticatedRole, crudPolicy } from 'drizzle-orm/neon';
import { usersSync } from 'drizzle-orm/neon/neon-auth';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
	alias,
	bigint,
	bigserial,
	boolean,
	bytea,
	char,
	cidr,
	customType,
	date,
	doublePrecision,
	except,
	exceptAll,
	foreignKey,
	getMaterializedViewConfig,
	getTableConfig,
	getViewConfig,
	index,
	inet,
	integer,
	intersect,
	intersectAll,
	interval,
	json,
	jsonb,
	line,
	macaddr,
	macaddr8,
	numeric,
	PgDialect,
	pgEnum,
	pgMaterializedView,
	PgPolicy,
	pgPolicy,
	pgSchema,
	type PgTable,
	pgTable,
	pgTableCreator,
	pgView,
	point,
	primaryKey,
	real,
	serial,
	smallint,
	smallserial,
	text,
	time,
	timestamp,
	union,
	unionAll,
	unique,
	uniqueKeyName,
	uuid,
	uuid as pgUuid,
	varchar,
} from 'drizzle-orm/pg-core';
import { PgAsyncDatabase } from 'drizzle-orm/pg-core/async/db';
import { PgQueryResultHKT } from 'drizzle-orm/pg-core/session';
import { jsonRows, parseStoredJson } from '~/json-values';
import {
	allTypesDataWith,
	type AllTypesReplacements,
	makeAllTypes,
	temporalBoundsData,
	withEmptyArrays,
} from '~/pg/all-types';
import { clear, init, rqbPost, rqbUser } from '~/pg/schema';
import { normalizeDataWithDbCodecs } from '~/pg/utils';
import { Expect } from '~/utils';
import {
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesTemporalBoundsInSessions,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
} from '../pg/all-types';
import { relations } from '../pg/relations';
import {
	assertMalformedSnapshotRejected,
	assertSnapshotIdNotInjectable,
	assertSnapshotIsolatesTransaction,
} from '../pg/snapshot';

// `bun`'s `SQL` decodes timestamps to `Date`s: string-mode `timestamp`s lose microseconds (a driver quirk), string-mode
// `timestamptz`s lose the offset the server formats in the session's time zone and throw an unsupported column type
// error. All-types tests hold `null`s in their place (nullable columns, `null` never reaches a decoder) and leave out
// unions, temporal bounds hold `timestamp` values cut to milliseconds
const unsupportedReplacements = { timestampTzstr: null, arrtimestampTzstr: null } satisfies AllTypesReplacements;
const allTypesData = allTypesDataWith(unsupportedReplacements);
const cutToMilliseconds = (value: string | null) => value?.replace(/(\.\d{3})\d+/, '$1') ?? null;
const temporalBoundsDataMillis = temporalBoundsData.map((row) => ({
	...row,
	timestampStr: cutToMilliseconds(row.timestampStr),
	timestampTzStr: null,
}));

export const usersTable = pgTable('users', {
	id: serial('id' as string).primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: jsonb('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

const usersOnUpdate = pgTable('users_on_update', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	updateCounter: integer('update_counter').default(sql`1`).$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: timestamp('updated_at', { mode: 'date', precision: 3 }).$onUpdate(() => new Date()),
	alwaysNull: text('always_null').$type<string | null>().$onUpdate(() => null),
});

const citiesTable = pgTable('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	state: char('state', { length: 2 }),
});

const cities2Table = pgTable('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const users2Table = pgTable('users2', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	cityId: integer('city_id').references(() => citiesTable.id),
});

const coursesTable = pgTable('courses', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	categoryId: integer('category_id').references(() => courseCategoriesTable.id),
});

const courseCategoriesTable = pgTable('course_categories', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const orders = pgTable('orders', {
	id: serial('id').primaryKey(),
	region: text('region').notNull(),
	product: text('product').notNull().$default(() => 'random_string'),
	amount: integer('amount').notNull(),
	quantity: integer('quantity').notNull(),
});

const network = pgTable('network_table', {
	inet: inet('inet').notNull(),
	cidr: cidr('cidr').notNull(),
	macaddr: macaddr('macaddr').notNull(),
	macaddr8: macaddr8('macaddr8').notNull(),
});

const salEmp = pgTable('sal_emp', {
	name: text('name'),
	payByQuarter: integer('pay_by_quarter').array(),
	schedule: text('schedule').array('[][]'),
});

const _tictactoe = pgTable('tictactoe', {
	squares: integer('squares').array('[][]'),
});

export const usersMigratorTable = pgTable('users12', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull(),
});

// To test aggregate functions
const aggregateTable = pgTable('aggregate_table', {
	id: serial('id').notNull(),
	name: text('name').notNull(),
	a: integer('a'),
	b: integer('b'),
	c: integer('c'),
	nullOnly: integer('null_only'),
});

// To test another schema and multischema
export const mySchema = pgSchema('mySchema');

export const usersMySchemaTable = mySchema.table('users', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: jsonb('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

const citiesMySchemaTable = mySchema.table('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	state: char('state', { length: 2 }),
});

const users2MySchemaTable = mySchema.table('users2', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	cityId: integer('city_id').references(() => citiesTable.id),
});

const jsonTestTable = pgTable('jsontest', {
	id: serial('id').primaryKey(),
	json: json('json').$type<{ string: string; number: number }>(),
	jsonb: jsonb('jsonb').$type<{ string: string; number: number }>(),
});

const en = pgEnum('en', ['enVal1', 'enVal2']);

const { allTypesTable } = makeAllTypes('all_types', 'en');

let db: BunSQLDatabase<typeof relations> & { $client: BunSQL };

const defaultDb = () => db;
let client: BunSQL;

beforeAll(async () => {
	const connectionString = requireEnv('PG_CONNECTION_STRING', composeHint('postgres'));
	client = new BunSQL(connectionString, { max: 1 });
	await client.unsafe(`select 1`);

	db = drizzle({ client, logger: false, relations });
});

beforeEach(async () => {
	await db.execute(sql`drop schema if exists public cascade`);
	await db.execute(sql`drop schema if exists ${mySchema} cascade`);
	await db.execute(sql`create schema public`);
	await db.execute(sql`create schema if not exists custom_migrations`);
	await db.execute(sql`create schema ${mySchema}`);
	// public users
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
	// public cities
	await db.execute(
		sql`
			create table cities (
				id serial primary key,
				name text not null,
				state char(2)
			)
		`,
	);
	// public users2
	await db.execute(
		sql`
			create table users2 (
				id serial primary key,
				name text not null,
				city_id integer references cities(id)
			)
		`,
	);
	await db.execute(
		sql`
			create table course_categories (
				id serial primary key,
				name text not null
			)
		`,
	);
	await db.execute(
		sql`
			create table courses (
				id serial primary key,
				name text not null,
				category_id integer references course_categories(id)
			)
		`,
	);
	await db.execute(
		sql`
			create table orders (
				id serial primary key,
				region text not null,
				product text not null,
				amount integer not null,
				quantity integer not null
			)
		`,
	);
	await db.execute(
		sql`
			create table network_table (
				inet inet not null,
				cidr cidr not null,
				macaddr macaddr not null,
				macaddr8 macaddr8 not null
			)
		`,
	);
	await db.execute(
		sql`
			create table sal_emp (
				name text not null,
				pay_by_quarter integer[] not null,
				schedule text[][] not null
			)
		`,
	);
	await db.execute(
		sql`
			create table tictactoe (
				squares integer[3][3] not null
			)
		`,
	);
	// // mySchema users
	await db.execute(
		sql`
			create table ${usersMySchemaTable} (
				id serial primary key,
				name text not null,
				verified boolean not null default false,
				jsonb jsonb,
				created_at timestamptz not null default now()
			)
		`,
	);
	// mySchema cities
	await db.execute(
		sql`
			create table ${citiesMySchemaTable} (
				id serial primary key,
				name text not null,
				state char(2)
			)
		`,
	);
	// mySchema users2
	await db.execute(
		sql`
			create table ${users2MySchemaTable} (
				id serial primary key,
				name text not null,
				city_id integer references "mySchema".cities(id)
			)
		`,
	);

	await db.execute(
		sql`
			create table jsontest (
				id serial primary key,
				json json,
				jsonb jsonb
			)
		`,
	);
});

afterEach(async () => {
	await db.execute(sql`drop schema if exists custom_migrations cascade`);
});

async function setupSetOperationTest(db: PgAsyncDatabase<PgQueryResultHKT, any>) {
	await db.execute(sql`drop table if exists users2`);
	await db.execute(sql`drop table if exists cities`);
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
				city_id integer references cities(id)
			)
		`,
	);

	await db.insert(cities2Table).values([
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

async function setupAggregateFunctionsTest(db: PgAsyncDatabase<PgQueryResultHKT, any>) {
	await db.execute(sql`drop table if exists "aggregate_table"`);
	await db.execute(
		sql`
			create table "aggregate_table" (
				"id" serial not null,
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

test('table configs: unique third param', async () => {
	const cities1Table = pgTable('cities1', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		state: char('state', { length: 2 }),
	}, (t) => [unique('custom_name').on(t.name, t.state).nullsNotDistinct(), unique('custom_name1').on(t.name, t.state)]);

	const tableConfig = getTableConfig(cities1Table);

	expect(tableConfig.uniqueConstraints).toHaveLength(2);

	expect(tableConfig.uniqueConstraints[0]?.name).toBe('custom_name');
	expect(tableConfig.uniqueConstraints[0]?.nullsNotDistinct).toBe(true);
	expect(tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name)).toEqual(['name', 'state']);

	expect(tableConfig.uniqueConstraints[1]?.name).toBe('custom_name1');
	expect(tableConfig.uniqueConstraints[1]?.nullsNotDistinct).toBe(false);
	expect(tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name)).toEqual(['name', 'state']);
});

test('table configs: unique in column', async () => {
	const cities1Table = pgTable('cities1', {
		id: serial('id').primaryKey(),
		name: text('name').notNull().unique(),
		state: char('state', { length: 2 }).unique('custom'),
		field: char('field', { length: 2 }).unique('custom_field', { nulls: 'not distinct' }),
	});

	const tableConfig = getTableConfig(cities1Table);

	const columnName = tableConfig.columns.find((it) => it.name === 'name');

	expect(columnName?.uniqueName).toBe(undefined);
	expect(columnName?.isUnique).toBe(true);

	const columnState = tableConfig.columns.find((it) => it.name === 'state');
	expect(columnState?.uniqueName).toBe('custom');
	expect(columnState?.isUnique).toBe(true);

	const columnField = tableConfig.columns.find((it) => it.name === 'field');
	expect(columnField?.uniqueName).toBe('custom_field');
	expect(columnField?.isUnique).toBe(true);
	expect(columnField?.uniqueType).toBe('not distinct');
});

test('table config: foreign keys name', async () => {
	const table = pgTable('cities', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		state: text('state'),
	}, (t) => [foreignKey({ foreignColumns: [t.id], columns: [t.id], name: 'custom_fk' })]);

	const tableConfig = getTableConfig(table);

	expect(tableConfig.foreignKeys).toHaveLength(1);
	expect(tableConfig.foreignKeys[0]!.getName()).toBe('custom_fk');
});

test('table config: primary keys name', async () => {
	const table = pgTable('cities', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		state: text('state'),
	}, (t) => [
		primaryKey({ columns: [t.id, t.name], name: 'custom_pk' }),
	]);

	const tableConfig = getTableConfig(table);

	expect(tableConfig.primaryKeys).toHaveLength(1);
	expect(tableConfig.primaryKeys[0]!.getName()).toBe('custom_pk');
});

// https://github.com/drizzle-team/drizzle-orm/issues/5779
test('select all fields', async () => {
	const now = Date.now();

	await db.insert(usersTable).values({ name: 'John' });
	const result = await db.select().from(usersTable);

	expect(result[0]!.createdAt).toBeInstanceOf(Date);
	expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(100);
	expect(result).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt }]);
});

test('select sql', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.select({
			name: sql`upper(${usersTable.name})`,
		})
		.from(usersTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('select typed sql', async () => {
	await db.insert(usersTable).values({ name: 'John' });

	const users = await db.select({
		name: sql<string>`upper(${usersTable.name})`,
	}).from(usersTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('select with empty array in inArray', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	const result = await db
		.select({
			name: sql`upper(${usersTable.name})`,
		})
		.from(usersTable)
		.where(inArray(usersTable.id, []));

	expect(result).toEqual([]);
});

test('select with empty array in notInArray', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
	const result = await db
		.select({
			name: sql`upper(${usersTable.name})`,
		})
		.from(usersTable)
		.where(notInArray(usersTable.id, []));

	expect(result).toEqual([{ name: 'JOHN' }, { name: 'JANE' }, { name: 'JANE' }]);
});

test('$default function', async () => {
	const insertedOrder = await db.insert(orders).values({ id: 1, region: 'Ukraine', amount: 1, quantity: 1 })
		.returning();
	const selectedOrder = await db.select().from(orders);

	expect(insertedOrder).toEqual([{
		id: 1,
		amount: 1,
		quantity: 1,
		region: 'Ukraine',
		product: 'random_string',
	}]);

	expect(selectedOrder).toEqual([{
		id: 1,
		amount: 1,
		quantity: 1,
		region: 'Ukraine',
		product: 'random_string',
	}]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4464
test('db.execute modes', async () => {
	const users = pgTable('users_execute_modes_1', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (id integer primary key, name text not null)`);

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

	expect(rObj).toEqual([
		{
			id: 1,
			name: 'First',
		},
		{
			id: 2,
			name: 'Second',
		},
	]);
	expect(rArr).toEqual([[1, 'First'], [2, 'Second']]);

	await db.execute(sql`drop table ${users}`);
});

test('select distinct', async () => {
	const usersDistinctTable = pgTable('users_distinct', {
		id: integer('id').notNull(),
		name: text('name').notNull(),
		age: integer('age').notNull(),
	});

	await db.execute(sql`drop table if exists ${usersDistinctTable}`);
	await db.execute(sql`create table ${usersDistinctTable} (id integer, name text, age integer)`);

	await db.insert(usersDistinctTable).values([
		{ id: 1, name: 'John', age: 24 },
		{ id: 1, name: 'John', age: 24 },
		{ id: 2, name: 'John', age: 25 },
		{ id: 1, name: 'Jane', age: 24 },
		{ id: 1, name: 'Jane', age: 26 },
	]);
	const users1 = await db.selectDistinct().from(usersDistinctTable).orderBy(
		usersDistinctTable.id,
		usersDistinctTable.name,
	);
	const users2 = await db.selectDistinctOn([usersDistinctTable.id]).from(usersDistinctTable).orderBy(
		usersDistinctTable.id,
	);
	const users3 = await db.selectDistinctOn([usersDistinctTable.name], { name: usersDistinctTable.name }).from(
		usersDistinctTable,
	).orderBy(usersDistinctTable.name);
	const users4 = await db.selectDistinctOn([usersDistinctTable.id, usersDistinctTable.age]).from(
		usersDistinctTable,
	).orderBy(usersDistinctTable.id, usersDistinctTable.age);

	await db.execute(sql`drop table ${usersDistinctTable}`);

	expect(users1).toEqual([
		{ id: 1, name: 'Jane', age: 24 },
		{ id: 1, name: 'Jane', age: 26 },
		{ id: 1, name: 'John', age: 24 },
		{ id: 2, name: 'John', age: 25 },
	]);

	expect(users2).toHaveLength(2);
	expect(users2[0]?.id).toBe(1);
	expect(users2[1]?.id).toBe(2);

	expect(users3).toHaveLength(2);
	expect(users3[0]?.name).toBe('Jane');
	expect(users3[1]?.name).toBe('John');

	expect(users4).toEqual([
		{ id: 1, name: 'John', age: 24 },
		{ id: 1, name: 'Jane', age: 26 },
		{ id: 2, name: 'John', age: 25 },
	]);
});

test('insert returning sql', async () => {
	const users = await db
		.insert(usersTable)
		.values({ name: 'John' })
		.returning({
			name: sql`upper(${usersTable.name})`,
		});

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('delete returning sql', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.delete(usersTable)
		.where(eq(usersTable.name, 'John'))
		.returning({
			name: sql`upper(${usersTable.name})`,
		});

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('update returning sql', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'))
		.returning({
			name: sql`upper(${usersTable.name})`,
		});

	expect(users).toEqual([{ name: 'JANE' }]);
});

test('update with returning all fields', async () => {
	const now = Date.now();

	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'))
		.returning();

	expect(users[0]!.createdAt).toBeInstanceOf(Date);
	expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(100);
	expect(users).toEqual([
		{ id: 1, name: 'Jane', verified: false, jsonb: null, createdAt: users[0]!.createdAt },
	]);
});

test('update with returning partial', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'))
		.returning({
			id: usersTable.id,
			name: usersTable.name,
		});

	expect(users).toEqual([{ id: 1, name: 'Jane' }]);
});

test('delete with returning all fields', async () => {
	const now = Date.now();

	await db.insert(usersTable).values({ name: 'John' });
	const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning();

	expect(users[0]!.createdAt).toBeInstanceOf(Date);
	expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(100);
	expect(users).toEqual([
		{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: users[0]!.createdAt },
	]);
});

test('delete with returning partial', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db.delete(usersTable).where(eq(usersTable.name, 'John')).returning({
		id: usersTable.id,
		name: usersTable.name,
	});

	expect(users).toEqual([{ id: 1, name: 'John' }]);
});

test('insert + select', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const result = await db.select().from(usersTable);
	expect(result).toEqual([
		{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt },
	]);

	await db.insert(usersTable).values({ name: 'Jane' });
	const result2 = await db.select().from(usersTable);
	expect(result2).toEqual([
		{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result2[0]!.createdAt },
		{ id: 2, name: 'Jane', verified: false, jsonb: null, createdAt: result2[1]!.createdAt },
	]);
});

test('json insert', async () => {
	await db.insert(usersTable).values({ name: 'John', jsonb: ['foo', 'bar'] });
	const result = await db
		.select({
			id: usersTable.id,
			name: usersTable.name,
			jsonb: usersTable.jsonb,
		})
		.from(usersTable);

	expect(result).toEqual([{ id: 1, name: 'John', jsonb: ['foo', 'bar'] }]);
});

// A `json` column keeps the text it is given: the order of keys, and keys that repeat. `jsonb` sorts the keys.
// A value sent as a `jsonb` parameter is parsed as `jsonb` first and only then cast to `json`, so it reaches
// the `json` column with its keys already sorted
test('a json column keeps the order of keys', async () => {
	const jsonOrderTable = pgTable('jsontest', {
		id: serial('id').primaryKey(),
		json: json('json').notNull(),
		jsonb: jsonb('jsonb').notNull(),
	});

	const value = { b: 1, a: 2, nested: { z: 1, y: 2 } };
	await db.insert(jsonOrderTable).values({ json: value, jsonb: value });

	const [stored] = await db
		.select({ json: sql<string>`${jsonOrderTable.json}::text`, jsonb: sql<string>`${jsonOrderTable.jsonb}::text` })
		.from(jsonOrderTable);
	console.log('stored', stored);
	expect(stored).toStrictEqual({
		json: '{"b":1,"a":2,"nested":{"z":1,"y":2}}',
		jsonb: '{"a": 2, "b": 1, "nested": {"y": 2, "z": 1}}',
	});

	const [row] = await db.select({ json: jsonOrderTable.json }).from(jsonOrderTable);
	expect(Object.keys(row!.json as object)).toStrictEqual(['b', 'a', 'nested']);
});

test('char insert', async () => {
	await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
	const result = await db
		.select({ id: citiesTable.id, name: citiesTable.name, state: citiesTable.state })
		.from(citiesTable);

	expect(result).toEqual([{ id: 1, name: 'Austin', state: 'TX' }]);
});

test('char update', async () => {
	await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
	await db.update(citiesTable).set({ name: 'Atlanta', state: 'GA' }).where(eq(citiesTable.id, 1));
	const result = await db
		.select({ id: citiesTable.id, name: citiesTable.name, state: citiesTable.state })
		.from(citiesTable);

	expect(result).toEqual([{ id: 1, name: 'Atlanta', state: 'GA' }]);
});

test('char delete', async () => {
	await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
	await db.delete(citiesTable).where(eq(citiesTable.state, 'TX'));
	const result = await db
		.select({ id: citiesTable.id, name: citiesTable.name, state: citiesTable.state })
		.from(citiesTable);

	expect(result).toEqual([]);
});

test('insert with overridden default values', async () => {
	await db.insert(usersTable).values({ name: 'John', verified: true });
	const result = await db.select().from(usersTable);

	expect(result).toEqual([
		{ id: 1, name: 'John', verified: true, jsonb: null, createdAt: result[0]!.createdAt },
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5001
// https://github.com/drizzle-team/drizzle-orm/issues/5309
test('insert with explicit column list', async () => {
	const table = pgTable('column_selection', {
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
	expect(result).toEqual([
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
	const src = pgTable('column_selection_select_src', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
	});
	const dst = pgTable('column_selection_select_dst', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		verified: boolean('verified').notNull().default(false),
	});

	await db.execute(sql`drop table if exists ${src}`);
	await db.execute(sql`drop table if exists ${dst}`);
	await db.execute(sql`create table ${src} (id integer primary key, name text not null)`);
	await db.execute(
		sql`create table ${dst} (id serial primary key, name text not null, verified boolean not null default false)`,
	);

	await db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

	await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id));

	const result = await db.select().from(dst).orderBy(dst.id);
	expect(result).toEqual([
		{ id: 1, name: 'John', verified: false },
		{ id: 2, name: 'Jane', verified: false },
	]);

	await db.execute(sql`drop table ${src}`);
	await db.execute(sql`drop table ${dst}`);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5001
// https://github.com/drizzle-team/drizzle-orm/issues/5309
test('insert with explicit column list - on conflict', async () => {
	const table = pgTable('column_selection_conflict', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
		note: text('note'),
	});

	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (id integer primary key, name text not null, note text)`);

	await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' });
	await db
		.insert(table, 'id', 'name')
		.values({ id: 1, name: 'Jane' })
		.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' } });

	const result = await db.select().from(table);
	expect(result).toEqual([{ id: 1, name: 'Updated', note: null }]);

	await db.execute(sql`drop table ${table}`);
});

test('insert many', async () => {
	await db
		.insert(usersTable)
		.values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);
	const result = await db
		.select({
			id: usersTable.id,
			name: usersTable.name,
			jsonb: usersTable.jsonb,
			verified: usersTable.verified,
		})
		.from(usersTable);

	expect(result).toEqual([
		{ id: 1, name: 'John', jsonb: null, verified: false },
		{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
		{ id: 3, name: 'Jane', jsonb: null, verified: false },
		{ id: 4, name: 'Austin', jsonb: null, verified: true },
	]);
});

test('insert many with returning', async () => {
	const result = await db
		.insert(usersTable)
		.values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		])
		.returning({
			id: usersTable.id,
			name: usersTable.name,
			jsonb: usersTable.jsonb,
			verified: usersTable.verified,
		});

	expect(result).toEqual([
		{ id: 1, name: 'John', jsonb: null, verified: false },
		{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
		{ id: 3, name: 'Jane', jsonb: null, verified: false },
		{ id: 4, name: 'Austin', jsonb: null, verified: true },
	]);
});

test('select with group by as field', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.name);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('select with exists', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const user = alias(usersTable, 'user');
	const result = await db.select({ name: usersTable.name }).from(usersTable).where(
		exists(
			db.select({ one: sql`1` }).from(user).where(and(eq(usersTable.name, 'John'), eq(user.id, usersTable.id))),
		),
	);

	expect(result).toEqual([{ name: 'John' }]);
});

test('select with group by as sql', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(sql`${usersTable.name}`);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('select with group by as sql + column', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(sql`${usersTable.name}`, usersTable.id);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'Jane' }, { name: 'John' }]);
});

test('select with group by as column + sql', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.id, sql`${usersTable.name}`);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'Jane' }, { name: 'John' }]);
});

test('select with group by complex query', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.id, sql`${usersTable.name}`)
		.orderBy(asc(usersTable.name))
		.limit(1);

	expect(result).toEqual([{ name: 'Jane' }]);
});

test('build query', async () => {
	const query = db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.id, usersTable.name)
		.toSQL();

	expect(query).toEqual({
		sql: 'select "id", "name" from "users" group by "users"."id", "users"."name"',
		params: [],
	});
});

test('insert sql', async () => {
	await db.insert(usersTable).values({ name: sql`${'John'}` });
	const result = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable);
	expect(result).toEqual([{ id: 1, name: 'John' }]);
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
		})
		.from(usersTable)
		.leftJoin(customerAlias, eq(customerAlias.id, 11))
		.where(eq(usersTable.id, 10));

	expect(result).toEqual([
		{
			user: { id: 10, name: 'Ivan' },
			customer: { id: 11, name: 'Hans' },
		},
	]);
});

test('full join with alias', async () => {
	const pgTable = pgTableCreator((name) => `prefixed_${name}`);

	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (id serial primary key, name text not null)`);

	const customers = alias(users, 'customer');

	await db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
	const result = await db
		.select()
		.from(users)
		.leftJoin(customers, eq(customers.id, 11))
		.where(eq(users.id, 10));

	expect(result).toEqual([{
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
	const pgTable = pgTableCreator((name) => `prefixed_${name}`);

	const users = pgTable('users', {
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

	expect(result).toEqual([{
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

	expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
});

test('prepared statement', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const statement = db
		.select({
			id: usersTable.id,
			name: usersTable.name,
		})
		.from(usersTable)
		.prepare('statement1');
	const result = await statement.execute();

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('insert: placeholders on columns with encoder', async () => {
	const statement = db.insert(usersTable).values({
		name: 'John',
		jsonb: sql.placeholder('jsonb'),
	}).prepare('encoder_statement');

	await statement.execute({ jsonb: ['foo', 'bar'] });

	const result = await db
		.select({
			id: usersTable.id,
			jsonb: usersTable.jsonb,
		})
		.from(usersTable);

	expect(result).toEqual([
		{ id: 1, jsonb: ['foo', 'bar'] },
	]);
});

test('prepared statement reuse', async () => {
	const stmt = db
		.insert(usersTable)
		.values({
			verified: true,
			name: sql.placeholder('name'),
		})
		.prepare('stmt2');

	for (let i = 0; i < 10; i++) {
		await stmt.execute({ name: `John ${i}` });
	}

	const result = await db
		.select({
			id: usersTable.id,
			name: usersTable.name,
			verified: usersTable.verified,
		})
		.from(usersTable);

	expect(result).toEqual([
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
	const stmt = db
		.select({
			id: usersTable.id,
			name: usersTable.name,
		})
		.from(usersTable)
		.where(eq(usersTable.id, sql.placeholder('id')))
		.prepare('stmt3');
	const result = await stmt.execute({ id: 1 });

	expect(result).toEqual([{ id: 1, name: 'John' }]);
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
		.prepare('stmt_limit');

	const result = await stmt.execute({ id: 1, limit: 1 });

	expect(result).toEqual([{ id: 1, name: 'John' }]);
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
		.offset(sql.placeholder('offset'))
		.prepare('stmt_offset');

	const result = await stmt.execute({ offset: 1 });

	expect(result).toEqual([{ id: 2, name: 'John1' }]);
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

	expect(result).toEqual([{ id: 2, name: 'John1' }]);
	expect(result).toHaveLength(1);
});

// TODO change tests to new structure
test('Query check: Insert all defaults in 1 row', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	const query = db
		.insert(users)
		.values({})
		.toSQL();

	expect(query).toEqual({
		sql: 'insert into "users" ("id", "name", "state") values (default, default, default)',
		params: [],
	});
});

test('Query check: Insert all defaults in multiple rows', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').default('Dan'),
		state: text('state').default('UA'),
	});

	const query = db
		.insert(users)
		.values([{}, {}])
		.toSQL();

	expect(query).toEqual({
		sql: 'insert into "users" ("id", "name", "state") values (default, default, default), (default, default, default)',
		params: [],
	});
});

test('Insert all defaults in 1 row', async () => {
	const users = pgTable('empty_insert_single', {
		id: serial('id').primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id serial primary key, name text default 'Dan', state text)`,
	);

	await db.insert(users).values({});

	const res = await db.select().from(users);

	expect(res).toEqual([{ id: 1, name: 'Dan', state: null }]);
});

test('Insert all defaults in multiple rows', async () => {
	const users = pgTable('empty_insert_multiple', {
		id: serial('id').primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id serial primary key, name text default 'Dan', state text)`,
	);

	await db.insert(users).values([{}, {}]);

	const res = await db.select().from(users);

	expect(res).toEqual([{ id: 1, name: 'Dan', state: null }, { id: 2, name: 'Dan', state: null }]);
});

const jsonParam = (value: unknown) =>
	typeof db.$client.json === 'function'
		? db.$client.json(value)
		: db.$client.options.prepare === false
		? JSON.stringify(value)
		: expect.objectContaining({ value });

test('build query insert with onConflict do update', async () => {
	const query = db
		.insert(usersTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoUpdate({ target: usersTable.id, set: { name: 'John1' } })
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do update set "name" = $3',
		params: ['John', jsonParam(['foo', 'bar']), 'John1'],
	});
});

test('build query insert with onConflict do update / multiple columns', async () => {
	const query = db
		.insert(usersTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoUpdate({ target: [usersTable.id, usersTable.name], set: { name: 'John1' } })
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id","name") do update set "name" = $3',
		params: ['John', jsonParam(['foo', 'bar']), 'John1'],
	});
});

test('build query insert with onConflict do nothing', async () => {
	const query = db
		.insert(usersTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoNothing()
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict do nothing',
		params: ['John', jsonParam(['foo', 'bar'])],
	});
});

test('build query insert with onConflict do nothing + target', async () => {
	const query = db
		.insert(usersTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoNothing({ target: usersTable.id })
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do nothing',
		params: ['John', jsonParam(['foo', 'bar'])],
	});
});

test('insert with onConflict do update', async () => {
	await db.insert(usersTable).values({ name: 'John' });

	await db
		.insert(usersTable)
		.values({ id: 1, name: 'John' })
		.onConflictDoUpdate({ target: usersTable.id, set: { name: 'John1' } });

	const res = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.where(eq(usersTable.id, 1));

	expect(res).toEqual([{ id: 1, name: 'John1' }]);
});

test('insert with onConflict do nothing', async () => {
	await db.insert(usersTable).values({ name: 'John' });

	await db.insert(usersTable).values({ id: 1, name: 'John' }).onConflictDoNothing();

	const res = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.where(eq(usersTable.id, 1));

	expect(res).toEqual([{ id: 1, name: 'John' }]);
});

test('insert with onConflict do nothing + target', async () => {
	await db.insert(usersTable).values({ name: 'John' });

	await db
		.insert(usersTable)
		.values({ id: 1, name: 'John' })
		.onConflictDoNothing({ target: usersTable.id });

	const res = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.where(eq(usersTable.id, 1));

	expect(res).toEqual([{ id: 1, name: 'John' }]);
});

test('left join (flat object fields)', async () => {
	const { id: cityId } = await db
		.insert(citiesTable)
		.values([{ name: 'Paris' }, { name: 'London' }])
		.returning({ id: citiesTable.id })
		.then((rows) => rows[0]!);

	await db.insert(users2Table).values([{ name: 'John', cityId }, { name: 'Jane' }]);

	const res = await db
		.select({
			userId: users2Table.id,
			userName: users2Table.name,
			cityId: citiesTable.id,
			cityName: citiesTable.name,
		})
		.from(users2Table)
		.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

	expect(res).toEqual([
		{ userId: 1, userName: 'John', cityId, cityName: 'Paris' },
		{ userId: 2, userName: 'Jane', cityId: null, cityName: null },
	]);
});

test('left join (grouped fields)', async () => {
	const { id: cityId } = await db
		.insert(citiesTable)
		.values([{ name: 'Paris' }, { name: 'London' }])
		.returning({ id: citiesTable.id })
		.then((rows) => rows[0]!);

	await db.insert(users2Table).values([{ name: 'John', cityId }, { name: 'Jane' }]);

	const res = await db
		.select({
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
		})
		.from(users2Table)
		.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

	expect(res).toEqual([
		{
			id: 1,
			user: { name: 'John', nameUpper: 'JOHN' },
			city: { id: cityId, name: 'Paris', nameUpper: 'PARIS' },
		},
		{
			id: 2,
			user: { name: 'Jane', nameUpper: 'JANE' },
			city: null,
		},
	]);
});

test('left join (all fields)', async () => {
	const { id: cityId } = await db
		.insert(citiesTable)
		.values([{ name: 'Paris' }, { name: 'London' }])
		.returning({ id: citiesTable.id })
		.then((rows) => rows[0]!);

	await db.insert(users2Table).values([{ name: 'John', cityId }, { name: 'Jane' }]);

	const res = await db
		.select()
		.from(users2Table)
		.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

	expect(res).toEqual([
		{
			users2: {
				id: 1,
				name: 'John',
				cityId,
			},
			cities: {
				id: cityId,
				name: 'Paris',
				state: null,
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
	await db
		.insert(courseCategoriesTable)
		.values([
			{ name: 'Category 1' },
			{ name: 'Category 2' },
			{ name: 'Category 3' },
			{ name: 'Category 4' },
		]);

	await db
		.insert(coursesTable)
		.values([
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

	expect(res).toEqual([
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

	const result1 = await db
		.with(regionalSales, topRegions)
		.select({
			region: orders.region,
			product: orders.product,
			productUnits: sql<number>`sum(${orders.quantity})::int`,
			productSales: sql<number>`sum(${orders.amount})::int`,
		})
		.from(orders)
		.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
		.groupBy(orders.region, orders.product)
		.orderBy(orders.region, orders.product);
	const result2 = await db
		.with(regionalSales, topRegions)
		.selectDistinct({
			region: orders.region,
			product: orders.product,
			productUnits: sql<number>`sum(${orders.quantity})::int`,
			productSales: sql<number>`sum(${orders.amount})::int`,
		})
		.from(orders)
		.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
		.groupBy(orders.region, orders.product)
		.orderBy(orders.region, orders.product);
	const result3 = await db
		.with(regionalSales, topRegions)
		.selectDistinctOn([orders.region], {
			region: orders.region,
			productUnits: sql<number>`sum(${orders.quantity})::int`,
			productSales: sql<number>`sum(${orders.amount})::int`,
		})
		.from(orders)
		.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
		.groupBy(orders.region)
		.orderBy(orders.region);

	expect(result1).toEqual([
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
	expect(result2).toEqual(result1);
	expect(result3).toEqual([
		{
			region: 'Europe',
			productUnits: 8,
			productSales: 80,
		},
		{
			region: 'US',
			productUnits: 16,
			productSales: 160,
		},
	]);
});

test('with ... update', async () => {
	const products = pgTable('products', {
		id: serial('id').primaryKey(),
		price: numeric('price').notNull(),
		cheap: boolean('cheap').notNull().default(false),
	});

	await db.execute(sql`drop table if exists ${products}`);
	await db.execute(sql`
		create table ${products} (
			id serial primary key,
			price numeric not null,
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

	expect(result).toEqual([
		{ id: 1 },
		{ id: 4 },
		{ id: 5 },
	]);
});

test('with ... insert', async () => {
	const users = pgTable('users', {
		username: text('username').notNull(),
		admin: boolean('admin').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (username text not null, admin boolean not null default false)`);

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

	expect(result).toEqual([{ admin: true }]);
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

	expect(result).toEqual([
		{ id: 6 },
		{ id: 7 },
		{ id: 8 },
	]);
});

test('select from subquery sql', async () => {
	await db.insert(users2Table).values([{ name: 'John' }, { name: 'Jane' }]);

	const sq = db
		.select({ name: sql<string>`${users2Table.name} || ' modified'`.as('name') })
		.from(users2Table)
		.as('sq');

	const res = await db.select({ name: sq.name }).from(sq);

	expect(res).toEqual([{ name: 'John modified' }, { name: 'Jane modified' }]);
});

test('select a field without joining its table', () => {
	expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare('query')).toThrowError();
});

test('select all fields from subquery without alias', () => {
	const sq = db.$with('sq').as(db.select({ name: sql<string>`upper(${users2Table.name})` }).from(users2Table));

	expect(() => db.select().from(sq).prepare('query')).toThrowError();
});

test('select count()', async () => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

	const res = await db.select({ count: sql<string>`count(*)`.mapWith(BigInt) }).from(usersTable);

	expect(res).toEqual([{ count: 2n }]);
});

test('select count w/ custom mapper', async () => {
	function count(value: PgColumn | SQLWrapper): SQL<number>;
	function count(value: PgColumn | SQLWrapper, alias: string): SQL.Aliased<number>;
	function count(value: PgColumn | SQLWrapper, alias?: string): SQL<number> | SQL.Aliased<number> {
		const result = sql`count(${value})`.mapWith(Number);
		if (!alias) {
			return result;
		}
		return result.as(alias);
	}

	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

	const res = await db.select({ count: count(sql`*`) }).from(usersTable);

	expect(res).toEqual([{ count: 2 }]);
});

test('network types', async () => {
	const value: typeof network.$inferSelect = {
		inet: '127.0.0.1',
		cidr: '192.168.100.128/25',
		macaddr: '08:00:2b:01:02:03',
		macaddr8: '08:00:2b:01:02:03:04:05',
	};

	await db.insert(network).values(value);

	const res = await db.select().from(network);

	expect(res).toEqual([value]);
});

test.skip('array types', async () => {
	const values: typeof salEmp.$inferSelect[] = [
		{
			name: 'John',
			payByQuarter: [10000, 10000, 10000, 10000],
			schedule: [['meeting', 'lunch'], ['training', 'presentation']],
		},
		{
			name: 'Carol',
			payByQuarter: [20000, 25000, 25000, 25000],
			schedule: [['breakfast', 'consulting'], ['meeting', 'lunch']],
		},
	];

	await db.insert(salEmp).values(values);

	const res = await db.select().from(salEmp);

	expect(res).toEqual(values);
});

test('select for ...', () => {
	{
		const query = db
			.select()
			.from(users2Table)
			.for('update')
			.toSQL();

		expect(query.sql).toMatch(/ for update$/);
	}

	{
		const query = db
			.select()
			.from(users2Table)
			.for('update', { of: [users2Table, coursesTable] })
			.toSQL();

		expect(query.sql).toMatch(/ for update of "users2", "courses"$/);
	}

	{
		const query = db
			.select()
			.from(users2Table)
			.for('no key update', { of: users2Table })
			.toSQL();

		expect(query.sql).toMatch(/for no key update of "users2"$/);
	}

	{
		const query = db
			.select()
			.from(users2Table)
			.for('no key update', { of: users2Table, skipLocked: true })
			.toSQL();

		expect(query.sql).toMatch(/ for no key update of "users2" skip locked$/);
	}

	{
		const query = db
			.select()
			.from(users2Table)
			.for('share', { of: users2Table, noWait: true })
			.toSQL();

		expect(query.sql).toMatch(/for share of "users2" nowait$/);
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
			usersCount: sql<number>`count(${users2Table.id})::int`.as('users_count'),
		})
		.from(citiesTable)
		.leftJoin(users2Table, eq(users2Table.cityId, citiesTable.id))
		.where(({ name }) => sql`length(${name}) >= 3`)
		.groupBy(citiesTable.id)
		.having(({ usersCount }) => sql`${usersCount} > 0`)
		.orderBy(({ name }) => name);

	expect(result).toEqual([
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
	const newYorkers1 = pgView('new_yorkers')
		.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

	const newYorkers2 = pgView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

	const newYorkers3 = pgView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).existing();

	await db.execute(sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`);

	await db.insert(citiesTable).values([{ name: 'New York' }, { name: 'Paris' }]);

	await db.insert(users2Table).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 1 },
		{ name: 'Jack', cityId: 2 },
	]);

	{
		const result = await db.select().from(newYorkers1);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers2);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers3);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
		expect(result).toEqual([
			{ name: 'John' },
			{ name: 'Jane' },
		]);
	}

	await db.execute(sql`drop view ${newYorkers1}`);
});

// NEXT
test('materialized view', async () => {
	const newYorkers1 = pgMaterializedView('new_yorkers')
		.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

	const newYorkers2 = pgMaterializedView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

	const newYorkers3 = pgMaterializedView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).existing();

	await db.execute(sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`);

	await db.insert(citiesTable).values([{ name: 'New York' }, { name: 'Paris' }]);

	await db.insert(users2Table).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 1 },
		{ name: 'Jack', cityId: 2 },
	]);

	{
		const result = await db.select().from(newYorkers1);
		expect(result).toEqual([]);
	}

	await db.refreshMaterializedView(newYorkers1);

	{
		const result = await db.select().from(newYorkers1);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers2);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers3);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
		expect(result).toEqual([
			{ name: 'John' },
			{ name: 'Jane' },
		]);
	}

	await db.execute(sql`drop materialized view ${newYorkers1}`);
});

test('select from existing view', async () => {
	const schema = pgSchema('test_schema');

	const newYorkers = schema.view('new_yorkers', {
		id: integer('id').notNull(),
	}).existing();

	await db.execute(sql`drop schema if exists ${schema} cascade`);
	await db.execute(sql`create schema ${schema}`);
	await db.execute(sql`create view ${newYorkers} as select id from ${usersTable}`);

	await db.insert(usersTable).values({ id: 100, name: 'John' });

	const result = await db.select({
		id: usersTable.id,
	}).from(usersTable).innerJoin(newYorkers, eq(newYorkers.id, usersTable.id));

	expect(result).toEqual([{ id: 100 }]);
});

// TODO: copy to SQLite and MySQL, add to docs
test('select from raw sql', async () => {
	const result = await db.select({
		id: sql<number>`id`,
		name: sql<string>`name`,
	}).from(sql`(select 1 as id, 'John' as name) as users`);

	// oxlint-disable-next-line no-unused-expressions
	Expect<Equal<{ id: number; name: string }[], typeof result>>;
	expect(result).toEqual([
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

	// oxlint-disable-next-line no-unused-expressions
	Expect<Equal<{ id: number; name: string; userCity: string; cityName: string }[], typeof result>>;

	expect(result).toEqual([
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

	// oxlint-disable-next-line no-unused-expressions
	Expect<
		Equal<{ userId: number; name: string; userCity: string; cityId: number; cityName: string }[], typeof result>
	>;

	expect(result).toEqual([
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

	// oxlint-disable-next-line no-unused-expressions
	Expect<
		Equal<
			{ userId: number; name: string; userCity: string; cityId: number | null; cityName: string | null }[],
			typeof result
		>
	>;

	expect(result).toEqual([
		{ userId: 1, name: 'John', userCity: 'New York', cityId: 1, cityName: 'Paris' },
	]);
});

test('prefixed table', async () => {
	const pgTable = pgTableCreator((name) => `myprefix_${name}`);

	const users = pgTable('test_prefixed_table_with_unique_name', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table myprefix_test_prefixed_table_with_unique_name (id integer not null primary key, name text not null)`,
	);

	await db.insert(users).values({ id: 1, name: 'John' });

	const result = await db.select().from(users);

	expect(result).toEqual([{ id: 1, name: 'John' }]);

	await db.execute(sql`drop table ${users}`);
});

test('select from enum', async () => {
	const muscleEnum = pgEnum('muscle', [
		'abdominals',
		'hamstrings',
		'adductors',
		'quadriceps',
		'biceps',
		'shoulders',
		'chest',
		'middle_back',
		'calves',
		'glutes',
		'lower_back',
		'lats',
		'triceps',
		'traps',
		'forearms',
		'neck',
		'abductors',
	]);

	const forceEnum = pgEnum('force', ['isometric', 'isotonic', 'isokinetic']);

	const levelEnum = pgEnum('level', ['beginner', 'intermediate', 'advanced']);

	const mechanicEnum = pgEnum('mechanic', ['compound', 'isolation']);

	const equipmentEnum = pgEnum('equipment', [
		'barbell',
		'dumbbell',
		'bodyweight',
		'machine',
		'cable',
		'kettlebell',
	]);

	const categoryEnum = pgEnum('category', ['upper_body', 'lower_body', 'full_body']);

	const exercises = pgTable('exercises', {
		id: serial('id').primaryKey(),
		name: varchar('name').notNull(),
		force: forceEnum('force'),
		level: levelEnum('level'),
		mechanic: mechanicEnum('mechanic'),
		equipment: equipmentEnum('equipment'),
		instructions: text('instructions'),
		category: categoryEnum('category'),
		primaryMuscles: muscleEnum('primary_muscles').array(),
		secondaryMuscles: muscleEnum('secondary_muscles').array(),
		createdAt: timestamp('created_at').notNull().default(sql`now()`),
		updatedAt: timestamp('updated_at').notNull().default(sql`now()`),
	});

	await db.execute(sql`drop table if exists ${exercises}`);
	await db.execute(sql`drop type if exists ${sql.identifier(muscleEnum.enumName)}`);
	await db.execute(sql`drop type if exists ${sql.identifier(forceEnum.enumName)}`);
	await db.execute(sql`drop type if exists ${sql.identifier(levelEnum.enumName)}`);
	await db.execute(sql`drop type if exists ${sql.identifier(mechanicEnum.enumName)}`);
	await db.execute(sql`drop type if exists ${sql.identifier(equipmentEnum.enumName)}`);
	await db.execute(sql`drop type if exists ${sql.identifier(categoryEnum.enumName)}`);

	await db.execute(
		sql`create type ${
			sql.identifier(muscleEnum.enumName)
		} as enum ('abdominals', 'hamstrings', 'adductors', 'quadriceps', 'biceps', 'shoulders', 'chest', 'middle_back', 'calves', 'glutes', 'lower_back', 'lats', 'triceps', 'traps', 'forearms', 'neck', 'abductors')`,
	);
	await db.execute(
		sql`create type ${sql.identifier(forceEnum.enumName)} as enum ('isometric', 'isotonic', 'isokinetic')`,
	);
	await db.execute(
		sql`create type ${sql.identifier(levelEnum.enumName)} as enum ('beginner', 'intermediate', 'advanced')`,
	);
	await db.execute(sql`create type ${sql.identifier(mechanicEnum.enumName)} as enum ('compound', 'isolation')`);
	await db.execute(
		sql`create type ${
			sql.identifier(equipmentEnum.enumName)
		} as enum ('barbell', 'dumbbell', 'bodyweight', 'machine', 'cable', 'kettlebell')`,
	);
	await db.execute(
		sql`create type ${sql.identifier(categoryEnum.enumName)} as enum ('upper_body', 'lower_body', 'full_body')`,
	);
	await db.execute(sql`
		create table ${exercises} (
			id serial primary key,
			name varchar not null,
			force force,
			level level,
			mechanic mechanic,
			equipment equipment,
			instructions text,
			category category,
			primary_muscles muscle[],
			secondary_muscles muscle[],
			created_at timestamp not null default now(),
			updated_at timestamp not null default now()
		)
	`);

	await db.insert(exercises).values({
		name: 'Bench Press',
		force: 'isotonic',
		level: 'beginner',
		mechanic: 'compound',
		equipment: 'barbell',
		instructions:
			'Lie on your back on a flat bench. Grasp the barbell with an overhand grip, slightly wider than shoulder width. Unrack the barbell and hold it over you with your arms locked. Lower the barbell to your chest. Press the barbell back to the starting position.',
		category: 'upper_body',
		primaryMuscles: ['chest', 'triceps'],
		secondaryMuscles: ['shoulders', 'traps'],
	});

	const result = await db.select().from(exercises);

	expect(result).toEqual([
		{
			id: 1,
			name: 'Bench Press',
			force: 'isotonic',
			level: 'beginner',
			mechanic: 'compound',
			equipment: 'barbell',
			instructions:
				'Lie on your back on a flat bench. Grasp the barbell with an overhand grip, slightly wider than shoulder width. Unrack the barbell and hold it over you with your arms locked. Lower the barbell to your chest. Press the barbell back to the starting position.',
			category: 'upper_body',
			primaryMuscles: ['chest', 'triceps'],
			secondaryMuscles: ['shoulders', 'traps'],
			createdAt: result[0]!.createdAt,
			updatedAt: result[0]!.updatedAt,
		},
	]);

	await db.execute(sql`drop table ${exercises}`);
	await db.execute(sql`drop type ${sql.identifier(muscleEnum.enumName)}`);
	await db.execute(sql`drop type ${sql.identifier(forceEnum.enumName)}`);
	await db.execute(sql`drop type ${sql.identifier(levelEnum.enumName)}`);
	await db.execute(sql`drop type ${sql.identifier(mechanicEnum.enumName)}`);
	await db.execute(sql`drop type ${sql.identifier(equipmentEnum.enumName)}`);
	await db.execute(sql`drop type ${sql.identifier(categoryEnum.enumName)}`);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4311
test('all date and time columns', async () => {
	const table = pgTable('all_columns', {
		id: serial('id').primaryKey(),
		dateString: date('date_string', { mode: 'string' }).notNull(),
		time: time('time', { precision: 3 }).notNull(),
		datetime: timestamp('datetime').notNull(),
		datetimeWTZ: timestamp('datetime_wtz', { withTimezone: true }).notNull(),
		datetimeString: timestamp('datetime_string', { mode: 'string' }).notNull(),
		datetimeFullPrecision: timestamp('datetime_full_precision', { precision: 6, mode: 'string' }).notNull(),
		datetimeWTZString: timestamp('datetime_wtz_string', { withTimezone: true, mode: 'string' }),
		interval: interval('interval').notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);

	await db.execute(sql`
		create table ${table} (
					id serial primary key,
					date_string date not null,
					time time(3) not null,
					datetime timestamp not null,
					datetime_wtz timestamp with time zone not null,
					datetime_string timestamp not null,
					datetime_full_precision timestamp(6) not null,
					datetime_wtz_string timestamp with time zone,
					interval interval not null
			)
	`);

	const someDatetime = new Date('2022-01-01T00:00:00.123Z');
	const fullPrecision = '2022-01-01T00:00:00.123456Z';
	const someTime = '23:23:12.432';

	await db.insert(table).values({
		dateString: '2022-01-01',
		time: someTime,
		datetime: someDatetime,
		datetimeWTZ: someDatetime,
		datetimeString: '2022-01-01T00:00:00.123Z',
		datetimeFullPrecision: fullPrecision,
		// string-mode `timestamptz` throws an unsupported column type error with `bun`'s `SQL`, `null` never reaches a decoder
		datetimeWTZString: null,
		interval: '1 day',
	});

	const result = await db.select().from(table);

	// oxlint-disable-next-line no-unused-expressions
	Expect<
		Equal<{
			id: number;
			dateString: string;
			time: string;
			datetime: Date;
			datetimeWTZ: Date;
			datetimeString: string;
			datetimeFullPrecision: string;
			datetimeWTZString: string | null;
			interval: string;
		}[], typeof result>
	>;

	// oxlint-disable-next-line no-unused-expressions
	Expect<
		Equal<{
			dateString: string;
			time: string;
			datetime: Date;
			datetimeWTZ: Date;
			datetimeString: string;
			datetimeFullPrecision: string;
			datetimeWTZString?: string | null | undefined;
			interval: string;
			id?: number | undefined;
		}, typeof table.$inferInsert>
	>;

	expect(result).toEqual([
		{
			id: 1,
			dateString: '2022-01-01',
			time: someTime,
			datetime: someDatetime,
			datetimeWTZ: someDatetime,
			datetimeString: '2022-01-01 00:00:00.123',
			// `bun` decodes timestamps to `Date`s, losing microseconds (driver quirk)
			datetimeFullPrecision: fullPrecision.replace('T', ' ').replace('Z', '').slice(0, 23),
			datetimeWTZString: null,
			interval: '1 day',
		},
	]);

	await db.execute(sql`drop table if exists ${table}`);
});

test('all date and time columns with timezone second case mode date', async () => {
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

	const insertedDate = new Date();

	// 1. Insert date as new date
	await db.insert(table).values([
		{ timestamp: insertedDate },
	]);

	// 2, Select as date and check that timezones are the same
	// There is no way to check timezone in Date object, as it is always represented internally in UTC
	const result = await db.select().from(table);

	expect(result).toEqual([{ id: 1, timestamp: insertedDate }]);

	// 3. Compare both dates
	expect(insertedDate.getTime()).toBe(result[0]!.timestamp.getTime());

	await db.execute(sql`drop table if exists ${table}`);
});

test('all date and time columns with timezone third case mode date', async () => {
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

	const insertedDate = new Date('2022-01-01 20:00:00.123-04'); // used different time zones, internally is still UTC
	const insertedDate2 = new Date('2022-01-02 04:00:00.123+04'); // They are both the same date in different time zones

	// 1. Insert date as new dates with different time zones
	await db.insert(table).values([
		{ timestamp: insertedDate },
		{ timestamp: insertedDate2 },
	]);

	// 2, Select and compare both dates
	const result = await db.select().from(table);

	expect(result[0]?.timestamp.getTime()).toBe(result[1]!.timestamp.getTime());

	await db.execute(sql`drop table if exists ${table}`);
});

test('orderBy with aliased column', () => {
	const query = db.select({
		test: sql`something`.as('test'),
	}).from(users2Table).orderBy((fields) => fields.test).toSQL();

	expect(query.sql).toBe('select something as "test" from "users2" order by "test"');
});

test('timestamp timezone', async () => {
	const usersTableWithAndWithoutTimezone = pgTable('users_test_with_and_without_timezone', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: false }).notNull().defaultNow(),
	});

	await db.execute(sql`drop table if exists ${usersTableWithAndWithoutTimezone}`);

	await db.execute(
		sql`
			create table users_test_with_and_without_timezone (
				id serial not null primary key,
				name text not null,
				created_at timestamptz not null default now(),
				updated_at timestamp not null default now()
			)
		`,
	);

	const date = new Date(Date.parse('2020-01-01T00:00:00+04:00'));

	await db.insert(usersTableWithAndWithoutTimezone).values({ name: 'With default times' });
	await db.insert(usersTableWithAndWithoutTimezone).values({
		name: 'Without default times',
		createdAt: date,
		updatedAt: date,
	});
	const users = await db.select().from(usersTableWithAndWithoutTimezone);

	// check that the timestamps are set correctly for default times
	expect(Math.abs(users[0]!.updatedAt.getTime() - Date.now())).toBeLessThan(2000);
	expect(Math.abs(users[0]!.createdAt.getTime() - Date.now())).toBeLessThan(2000);

	// check that the timestamps are set correctly for non default times
	expect(Math.abs(users[1]!.updatedAt.getTime() - date.getTime())).toBeLessThan(2000);
	expect(Math.abs(users[1]!.createdAt.getTime() - date.getTime())).toBeLessThan(2000);
});

test('transaction', async () => {
	const users = pgTable('users_transactions', {
		id: serial('id').primaryKey(),
		balance: integer('balance').notNull(),
	});
	const products = pgTable('products_transactions', {
		id: serial('id').primaryKey(),
		price: integer('price').notNull(),
		stock: integer('stock').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop table if exists ${products}`);

	await db.execute(sql`create table users_transactions (id serial not null primary key, balance integer not null)`);
	await db.execute(
		sql`create table products_transactions (id serial not null primary key, price integer not null, stock integer not null)`,
	);

	const user = await db.insert(users).values({ balance: 100 }).returning().then((rows) => rows[0]!);
	const product = await db.insert(products).values({ price: 10, stock: 10 }).returning().then((rows) => rows[0]!);

	await db.transaction(async (tx) => {
		await tx.update(users).set({ balance: user.balance - product.price }).where(eq(users.id, user.id));
		await tx.update(products).set({ stock: product.stock - 1 }).where(eq(products.id, product.id));
	});

	const result = await db.select().from(users);

	expect(result).toEqual([{ id: 1, balance: 90 }]);

	await db.execute(sql`drop table ${users}`);
	await db.execute(sql`drop table ${products}`);
});

test('transaction rollback', async () => {
	const users = pgTable('users_transactions_rollback', {
		id: serial('id').primaryKey(),
		balance: integer('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_transactions_rollback (id serial not null primary key, balance integer not null)`,
	);

	await expect((async () => {
		await db.transaction(async (tx) => {
			await tx.insert(users).values({ balance: 100 });
			tx.rollback();
		});
	})()).rejects.toThrowError(TransactionRollbackError);

	const result = await db.select().from(users);

	expect(result).toEqual([]);

	await db.execute(sql`drop table ${users}`);
});

test('nested transaction', async () => {
	const users = pgTable('users_nested_transactions', {
		id: serial('id').primaryKey(),
		balance: integer('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_nested_transactions (id serial not null primary key, balance integer not null)`,
	);

	await db.transaction(async (tx) => {
		await tx.insert(users).values({ balance: 100 });

		await tx.transaction(async (tx) => {
			await tx.update(users).set({ balance: 200 });
		});
	});

	const result = await db.select().from(users);

	expect(result).toEqual([{ id: 1, balance: 200 }]);

	await db.execute(sql`drop table ${users}`);
});

test('nested transaction rollback', async () => {
	const users = pgTable('users_nested_transactions_rollback', {
		id: serial('id').primaryKey(),
		balance: integer('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_nested_transactions_rollback (id serial not null primary key, balance integer not null)`,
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

	expect(result).toEqual([{ id: 1, balance: 100 }]);

	await db.execute(sql`drop table ${users}`);
});

test('join subquery with join', async () => {
	const internalStaff = pgTable('internal_staff', {
		userId: integer('user_id').notNull(),
	});

	const customUser = pgTable('custom_user', {
		id: integer('id').notNull(),
	});

	const ticket = pgTable('ticket', {
		staffId: integer('staff_id').notNull(),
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

	expect(mainQuery).toEqual([{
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
	const users = pgTable('users_subquery_view', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	});

	const newYorkers = pgView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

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

	expect(result).toEqual([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 3, name: 'Jack', cityId: 1 },
	]);

	await db.execute(sql`drop view ${newYorkers}`);
	await db.execute(sql`drop table ${users}`);
});

test('join view as subquery', async () => {
	const users = pgTable('users_join_view', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	});

	const newYorkers = pgView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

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

	expect(result).toEqual([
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

test('table selection with single table', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id serial not null primary key, name text not null, city_id integer not null)`,
	);

	await db.insert(users).values({ name: 'John', cityId: 1 });

	const result = await db.select({ users }).from(users);

	expect(result).toEqual([{ users: { id: 1, name: 'John', cityId: 1 } }]);

	await db.execute(sql`drop table ${users}`);
});

test('set null to jsonb field', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		jsonb: jsonb('jsonb'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id serial not null primary key, jsonb jsonb)`,
	);

	const result = await db.insert(users).values({ jsonb: null }).returning();

	expect(result).toEqual([{ id: 1, jsonb: null }]);

	await db.execute(sql`drop table ${users}`);
});

test.skip('insert undefined', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id serial not null primary key, name text)`,
	);

	await expect((async () => {
		await db.insert(users).values({ name: undefined });
	})()).resolves.not.toThrowError();

	await db.execute(sql`drop table ${users}`);
});

test('update undefined', async () => {
	const users = pgTable('users', {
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
		db.update(users).set({ name: undefined });
	})()).rejects.toThrowError();

	await db.execute(sql`drop table ${users}`);
});

test('array operators', async () => {
	const posts = pgTable('posts', {
		id: serial('id').primaryKey(),
		tags: text('tags').array(),
	});

	await db.execute(sql`drop table if exists ${posts}`);

	await db.execute(
		sql`create table ${posts} (id serial primary key, tags text[])`,
	);

	await db.insert(posts).values([{
		tags: ['ORM'],
	}, {
		tags: ['Typescript'],
	}, {
		tags: ['Typescript', 'ORM'],
	}, {
		tags: ['Typescript', 'Frontend', 'React'],
	}, {
		tags: ['Typescript', 'ORM', 'Database', 'Postgres'],
	}, {
		tags: ['Java', 'Spring', 'OOP'],
	}]);

	const contains = await db.select({ id: posts.id }).from(posts)
		.where(arrayContains(posts.tags, ['Typescript', 'ORM']));
	const contained = await db.select({ id: posts.id }).from(posts)
		.where(arrayContained(posts.tags, ['Typescript', 'ORM']));
	const overlaps = await db.select({ id: posts.id }).from(posts)
		.where(arrayOverlaps(posts.tags, ['Typescript', 'ORM']));
	const withSubQuery = await db.select({ id: posts.id }).from(posts)
		.where(arrayContains(
			posts.tags,
			db.select({ tags: posts.tags }).from(posts).where(eq(posts.id, 1)),
		));

	expect(contains).toEqual([{ id: 3 }, { id: 5 }]);
	expect(contained).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
	expect(overlaps).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
	expect(withSubQuery).toEqual([{ id: 1 }, { id: 3 }, { id: 5 }]);
});

test('set operations (union) from query builder with subquery', async () => {
	await setupSetOperationTest(db);

	const sq = db
		.select({ id: users2Table.id, name: users2Table.name })
		.from(users2Table).as('sq');

	const result = await db
		.select({ id: cities2Table.id, name: citiesTable.name })
		.from(cities2Table).union(
			db.select().from(sq),
		).orderBy(asc(sql`name`)).limit(2).offset(1);

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 3, name: 'Jack' },
		{ id: 2, name: 'Jane' },
	]);

	await expect((async () => {
		db
			.select({ id: cities2Table.id, name: citiesTable.name, name2: users2Table.name })
			.from(cities2Table).union(
				// @ts-expect-error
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
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).where(eq(citiesTable.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
	).orderBy(asc(sql`name`)).limit(1).offset(1);

	expect(result).toHaveLength(1);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
	]);

	await expect((async () => {
		union(
			db
				.select({ name: citiesTable.name, id: cities2Table.id })
				.from(cities2Table).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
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
		.select({ id: cities2Table.id, name: citiesTable.name })
		.from(cities2Table).limit(2).unionAll(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).limit(2),
		).orderBy(asc(sql`id`));

	expect(result).toHaveLength(4);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
		{ id: 1, name: 'New York' },
		{ id: 2, name: 'London' },
		{ id: 2, name: 'London' },
	]);

	await expect((async () => {
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).limit(2).unionAll(
				db
					.select({ name: citiesTable.name, id: cities2Table.id })
					.from(cities2Table).limit(2),
			).orderBy(asc(sql`id`));
	})()).rejects.toThrowError();
});

test('set operations (union all) as function', async () => {
	await setupSetOperationTest(db);

	const result = await unionAll(
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).where(eq(citiesTable.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
	);

	expect(result).toHaveLength(3);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
		{ id: 1, name: 'John' },
		{ id: 1, name: 'John' },
	]);

	await expect((async () => {
		unionAll(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).where(eq(citiesTable.id, 1)),
			db
				.select({ name: users2Table.name, id: users2Table.id })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		);
	})()).rejects.toThrowError();
});

test('set operations (intersect) from query builder', async () => {
	await setupSetOperationTest(db);

	const result = await db
		.select({ id: cities2Table.id, name: citiesTable.name })
		.from(cities2Table).intersect(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).where(gt(citiesTable.id, 1)),
		).orderBy(asc(sql`name`));

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
	]);

	await expect((async () => {
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).intersect(
				// @ts-expect-error
				db
					.select({ id: cities2Table.id, name: citiesTable.name, id2: cities2Table.id })
					.from(cities2Table).where(gt(citiesTable.id, 1)),
			).orderBy(asc(sql`name`));
	})()).rejects.toThrowError();
});

test('set operations (intersect) as function', async () => {
	await setupSetOperationTest(db);

	const result = await intersect(
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).where(eq(citiesTable.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
	);

	expect(result).toHaveLength(0);

	expect(result).toEqual([]);

	await expect((async () => {
		intersect(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
			db
				.select({ name: users2Table.name, id: users2Table.id })
				.from(users2Table).where(eq(users2Table.id, 1)),
		);
	})()).rejects.toThrowError();
});

test('set operations (intersect all) from query builder', async () => {
	await setupSetOperationTest(db);

	const result = await db
		.select({ id: cities2Table.id, name: citiesTable.name })
		.from(cities2Table).limit(2).intersectAll(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).limit(2),
		).orderBy(asc(sql`id`));

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
		{ id: 2, name: 'London' },
	]);

	await expect((async () => {
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).limit(2).intersectAll(
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(cities2Table).limit(2),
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

	expect(result).toEqual([
		{ id: 1, name: 'John' },
	]);

	await expect((async () => {
		intersectAll(
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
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
		.from(cities2Table).except(
			db
				.select()
				.from(cities2Table).where(gt(citiesTable.id, 1)),
		);

	expect(result).toHaveLength(1);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
	]);

	await expect((async () => {
		db
			.select()
			.from(cities2Table).except(
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(cities2Table).where(gt(citiesTable.id, 1)),
			);
	})()).rejects.toThrowError();
});

test('set operations (except) as function', async () => {
	await setupSetOperationTest(db);

	const result = await except(
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table),
		db
			.select({ id: cities2Table.id, name: citiesTable.name })
			.from(cities2Table).where(eq(citiesTable.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table).where(eq(users2Table.id, 1)),
	).orderBy(asc(sql`id`));

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
	]);

	await expect((async () => {
		except(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table),
			db
				.select({ name: users2Table.name, id: users2Table.id })
				.from(cities2Table).where(eq(citiesTable.id, 1)),
			db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).where(eq(users2Table.id, 1)),
		).orderBy(asc(sql`id`));
	})()).rejects.toThrowError();
});

test('set operations (except all) from query builder', async () => {
	await setupSetOperationTest(db);

	const result = await db
		.select()
		.from(cities2Table).exceptAll(
			db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table).where(eq(citiesTable.id, 1)),
		).orderBy(asc(sql`id`));

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
	]);

	await expect((async () => {
		db
			.select({ name: cities2Table.name, id: cities2Table.id })
			.from(cities2Table).exceptAll(
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table).where(eq(citiesTable.id, 1)),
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
	).orderBy(asc(sql`id`)).limit(5).offset(2);

	expect(result).toHaveLength(4);

	expect(result).toEqual([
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
		).orderBy(asc(sql`id`));
	})()).rejects.toThrowError();
});

test('set operations (mixed) from query builder with subquery', async () => {
	await setupSetOperationTest(db);
	const sq = db
		.select()
		.from(cities2Table).where(gt(citiesTable.id, 1)).as('sq');

	const result = await db
		.select()
		.from(cities2Table).except(
			({ unionAll }) =>
				unionAll(
					db.select().from(sq),
					db.select().from(cities2Table).where(eq(citiesTable.id, 2)),
				),
		);

	expect(result).toHaveLength(1);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
	]);

	await expect((async () => {
		db
			.select()
			.from(cities2Table).except(
				({ unionAll }) =>
					unionAll(
						db
							.select({ name: cities2Table.name, id: cities2Table.id })
							.from(cities2Table).where(gt(citiesTable.id, 1)),
						db.select().from(cities2Table).where(eq(citiesTable.id, 2)),
					),
			);
	})()).rejects.toThrowError();
});

test('set operations (mixed all) as function', async () => {
	await setupSetOperationTest(db);

	const result = await union(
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
			.select().from(cities2Table).where(gt(citiesTable.id, 1)),
	).orderBy(asc(sql`id`));

	expect(result).toHaveLength(6);

	expect(result).toEqual([
		{ id: 1, name: 'John' },
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
		{ id: 5, name: 'Ben' },
		{ id: 6, name: 'Jill' },
		{ id: 8, name: 'Sally' },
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
			),
			db
				.select().from(cities2Table).where(gt(citiesTable.id, 1)),
		).orderBy(asc(sql`id`));
	})()).rejects.toThrowError();
});

test('aggregate function: count', async () => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: count() }).from(table);
	const result2 = await db.select({ value: count(table.a) }).from(table);
	const result3 = await db.select({ value: countDistinct(table.name) }).from(table);

	expect(result1[0]?.value).toBe(7);
	expect(result2[0]?.value).toBe(5);
	expect(result3[0]?.value).toBe(6);
});

test('aggregate function: avg', async () => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: avg(table.b) }).from(table);
	const result2 = await db.select({ value: avg(table.nullOnly) }).from(table);
	const result3 = await db.select({ value: avgDistinct(table.b) }).from(table);

	expect(result1[0]?.value).toBe('33.3333333333333333');
	expect(result2[0]?.value).toBeNull();
	expect(result3[0]?.value).toBe('42.5000000000000000');
});

test('aggregate function: sum', async () => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: sum(table.b) }).from(table);
	const result2 = await db.select({ value: sum(table.nullOnly) }).from(table);
	const result3 = await db.select({ value: sumDistinct(table.b) }).from(table);

	expect(result1[0]?.value).toBe('200');
	expect(result2[0]?.value).toBeNull();
	expect(result3[0]?.value).toBe('170');
});

test('aggregate function: max', async () => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: max(table.b) }).from(table);
	const result2 = await db.select({ value: max(table.nullOnly) }).from(table);

	expect(result1[0]?.value).toBe(90);
	expect(result2[0]?.value).toBeNull();
});

test('aggregate function: min', async () => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: min(table.b) }).from(table);
	const result2 = await db.select({ value: min(table.nullOnly) }).from(table);

	expect(result1[0]?.value).toBe(10);
	expect(result2[0]?.value).toBeNull();
});

test.skip('array mapping and parsing', async () => {
	const arrays = pgTable('arrays_tests', {
		id: serial('id').primaryKey(),
		tags: text('tags').array(),
		nested: text('nested').array('[][]'),
		numbers: integer('numbers').notNull().array(),
	});

	await db.execute(sql`drop table if exists ${arrays}`);
	await db.execute(sql`
		 create table ${arrays} (
		 id serial primary key,
		 tags text[],
		 nested text[][],
		 numbers integer[]
		)
	`);

	await db.insert(arrays).values({
		tags: ['', 'b', 'c'],
		nested: [['1', ''], ['3', '\\a']],
		numbers: [1, 2, 3],
	});

	const result = await db.select().from(arrays);

	expect(result).toEqual([{
		id: 1,
		tags: ['', 'b', 'c'],
		nested: [['1', ''], ['3', '\\a']],
		numbers: [1, 2, 3],
	}]);

	await db.execute(sql`drop table ${arrays}`);
});

test('test $onUpdateFn and $onUpdate works as $default', async () => {
	await db.execute(sql`drop table if exists ${usersOnUpdate}`);

	await db.execute(
		sql`
			create table ${usersOnUpdate} (
			id serial primary key,
			name text not null,
			update_counter integer default 1 not null,
			updated_at timestamp(3),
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

	await db.select({ updatedAt }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

	const response = await db.select({ ...rest }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

	expect(response).toEqual([
		{ name: 'John', id: 1, updateCounter: 1, alwaysNull: null },
		{ name: 'Jane', id: 2, updateCounter: 1, alwaysNull: null },
		{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
		{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
	]);
});

test('test $onUpdateFn and $onUpdate works updating', async () => {
	await db.execute(sql`drop table if exists ${usersOnUpdate}`);

	await db.execute(
		sql`
			create table ${usersOnUpdate} (
			id serial primary key,
			name text not null,
			update_counter integer default 1,
			updated_at timestamp(3),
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
	await db.select({ updatedAt }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

	await db.update(usersOnUpdate).set({ name: 'Angel' }).where(eq(usersOnUpdate.id, 1));
	await db.update(usersOnUpdate).set({ updateCounter: null }).where(eq(usersOnUpdate.id, 2));

	const justDates = await db.select({ updatedAt }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

	const response = await db.select({ ...rest }).from(usersOnUpdate).orderBy(asc(usersOnUpdate.id));

	expect(response).toEqual([
		{ name: 'Angel', id: 1, updateCounter: 2, alwaysNull: null },
		{ name: 'Jane', id: 2, updateCounter: null, alwaysNull: null },
		{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
		{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
	]);
	const msDelay = 15000;

	// expect(initial[0]?.updatedAt?.valueOf()).not.toBe(justDates[0]?.updatedAt?.valueOf());

	for (const eachUser of justDates) {
		expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5780
test('$onUpdateFn called only when needed', async () => {
	let counter = 0;
	const table = pgTable('on_update_call_test', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
		inc: integer('inc').$onUpdateFn(() => counter++),
	});

	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (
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

test('test if method with sql operators', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		age: integer('age').notNull(),
		city: text('city').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(sql`
		create table ${users} (
		id serial primary key,
		name text not null,
		age integer not null,
		city text not null
		)
	`);

	await db.insert(users).values([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition1 = true;

	const [result1] = await db.select().from(users).where(eq(users.id, 1).if(condition1));

	expect(result1).toEqual({ id: 1, name: 'John', age: 20, city: 'New York' });

	const condition2 = 1;

	const [result2] = await db.select().from(users).where(sql`${users.id} = 1`.if(condition2));

	expect(result2).toEqual({ id: 1, name: 'John', age: 20, city: 'New York' });

	const condition3 = 'non-empty string';

	const result3 = await db.select().from(users).where(
		or(eq(users.id, 1).if(condition3), eq(users.id, 2).if(condition3)),
	);

	expect(result3).toEqual([{ id: 1, name: 'John', age: 20, city: 'New York' }, {
		id: 2,
		name: 'Alice',
		age: 21,
		city: 'New York',
	}]);

	const condtition4 = false;

	const result4 = await db.select().from(users).where(eq(users.id, 1).if(condtition4));

	expect(result4).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition5 = undefined;

	const result5 = await db.select().from(users).where(sql`${users.id} = 1`.if(condition5));

	expect(result5).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition6 = null;

	const result6 = await db.select().from(users).where(
		or(eq(users.id, 1).if(condition6), eq(users.id, 2).if(condition6)),
	);

	expect(result6).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition7 = {
		term1: 0,
		term2: 1,
	};

	const result7 = await db.select().from(users).where(
		and(gt(users.age, 20).if(condition7.term1), eq(users.city, 'New York').if(condition7.term2)),
	);

	expect(result7).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
	]);

	const condition8 = {
		term1: '',
		term2: 'non-empty string',
	};

	const result8 = await db.select().from(users).where(
		or(lt(users.age, 21).if(condition8.term1), eq(users.city, 'London').if(condition8.term2)),
	);

	expect(result8).toEqual([
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition9 = {
		term1: 1,
		term2: true,
	};

	const result9 = await db.select().from(users).where(
		and(
			inArray(users.city, ['New York', 'London']).if(condition9.term1),
			ilike(users.name, 'a%').if(condition9.term2),
		),
	);

	expect(result9).toEqual([
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
	]);

	const condition10 = {
		term1: 4,
		term2: 19,
	};

	const result10 = await db.select().from(users).where(
		and(
			sql`length(${users.name}) <= ${condition10.term1}`.if(condition10.term1),
			gt(users.age, condition10.term2).if(condition10.term2 > 20),
		),
	);

	expect(result10).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition11 = true;

	const result11 = await db.select().from(users).where(
		or(eq(users.city, 'New York'), gte(users.age, 22))!.if(condition11),
	);

	expect(result11).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition12 = false;

	const result12 = await db.select().from(users).where(
		and(eq(users.city, 'London'), gte(users.age, 23))!.if(condition12),
	);

	expect(result12).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition13 = true;

	const result13 = await db.select().from(users).where(sql`(city = 'New York' or age >= 22)`.if(condition13));

	expect(result13).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	const condition14 = false;

	const result14 = await db.select().from(users).where(sql`(city = 'London' and age >= 23)`.if(condition14));

	expect(result14).toEqual([
		{ id: 1, name: 'John', age: 20, city: 'New York' },
		{ id: 2, name: 'Alice', age: 21, city: 'New York' },
		{ id: 3, name: 'Nick', age: 22, city: 'London' },
		{ id: 4, name: 'Lina', age: 23, city: 'London' },
	]);

	await db.execute(sql`drop table ${users}`);
});

// MySchema tests
test('mySchema :: select all fields', async () => {
	const now = Date.now();

	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const result = await db.select().from(usersMySchemaTable);

	expect(result[0]!.createdAt).toBeInstanceOf(Date);
	expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(100);
	expect(result).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt }]);
});

test('mySchema :: select sql', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const users = await db.select({
		name: sql`upper(${usersMySchemaTable.name})`,
	}).from(usersMySchemaTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: select typed sql', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const users = await db.select({
		name: sql<string>`upper(${usersMySchemaTable.name})`,
	}).from(usersMySchemaTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: select distinct', async () => {
	const usersDistinctTable = pgTable('users_distinct', {
		id: integer('id').notNull(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${usersDistinctTable}`);
	await db.execute(sql`create table ${usersDistinctTable} (id integer, name text)`);

	await db.insert(usersDistinctTable).values([
		{ id: 1, name: 'John' },
		{ id: 1, name: 'John' },
		{ id: 2, name: 'John' },
		{ id: 1, name: 'Jane' },
	]);
	const users1 = await db.selectDistinct().from(usersDistinctTable).orderBy(
		usersDistinctTable.id,
		usersDistinctTable.name,
	);
	const users2 = await db.selectDistinctOn([usersDistinctTable.id]).from(usersDistinctTable).orderBy(
		usersDistinctTable.id,
	);
	const users3 = await db.selectDistinctOn([usersDistinctTable.name], { name: usersDistinctTable.name }).from(
		usersDistinctTable,
	).orderBy(usersDistinctTable.name);

	await db.execute(sql`drop table ${usersDistinctTable}`);

	expect(users1).toEqual([{ id: 1, name: 'Jane' }, { id: 1, name: 'John' }, { id: 2, name: 'John' }]);

	expect(users2).toHaveLength(2);
	expect(users2[0]?.id).toBe(1);
	expect(users2[1]?.id).toBe(2);

	expect(users3).toHaveLength(2);
	expect(users3[0]?.name).toBe('Jane');
	expect(users3[1]?.name).toBe('John');
});

test('mySchema :: insert returning sql', async () => {
	const users = await db.insert(usersMySchemaTable).values({ name: 'John' }).returning({
		name: sql`upper(${usersMySchemaTable.name})`,
	});

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: delete returning sql', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const users = await db.delete(usersMySchemaTable).where(eq(usersMySchemaTable.name, 'John')).returning({
		name: sql`upper(${usersMySchemaTable.name})`,
	});

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: update with returning partial', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const users = await db.update(usersMySchemaTable).set({ name: 'Jane' }).where(eq(usersMySchemaTable.name, 'John'))
		.returning({
			id: usersMySchemaTable.id,
			name: usersMySchemaTable.name,
		});

	expect(users).toEqual([{ id: 1, name: 'Jane' }]);
});

test('mySchema :: delete with returning all fields', async () => {
	const now = Date.now();

	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const users = await db.delete(usersMySchemaTable).where(eq(usersMySchemaTable.name, 'John')).returning();

	expect(users[0]!.createdAt).toBeInstanceOf(Date);
	expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(100);
	expect(users).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: users[0]!.createdAt }]);
});

test('mySchema :: insert + select', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const result = await db.select().from(usersMySchemaTable);
	expect(result).toEqual([{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result[0]!.createdAt }]);

	await db.insert(usersMySchemaTable).values({ name: 'Jane' });
	const result2 = await db.select().from(usersMySchemaTable);
	expect(result2).toEqual([
		{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: result2[0]!.createdAt },
		{ id: 2, name: 'Jane', verified: false, jsonb: null, createdAt: result2[1]!.createdAt },
	]);
});

test('mySchema :: insert with overridden default values', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John', verified: true });
	const result = await db.select().from(usersMySchemaTable);

	expect(result).toEqual([{ id: 1, name: 'John', verified: true, jsonb: null, createdAt: result[0]!.createdAt }]);
});

test('mySchema :: insert many', async () => {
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

	expect(result).toEqual([
		{ id: 1, name: 'John', jsonb: null, verified: false },
		{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
		{ id: 3, name: 'Jane', jsonb: null, verified: false },
		{ id: 4, name: 'Austin', jsonb: null, verified: true },
	]);
});

test('mySchema :: select with group by as field', async () => {
	await db.insert(usersMySchemaTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db.select({ name: usersMySchemaTable.name }).from(usersMySchemaTable)
		.groupBy(usersMySchemaTable.name);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('mySchema :: select with group by as column + sql', async () => {
	await db.insert(usersMySchemaTable).values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db.select({ name: usersMySchemaTable.name }).from(usersMySchemaTable)
		.groupBy(usersMySchemaTable.id, sql`${usersMySchemaTable.name}`);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'Jane' }, { name: 'John' }]);
});

test('mySchema :: build query', async () => {
	const query = db.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name }).from(usersMySchemaTable)
		.groupBy(usersMySchemaTable.id, usersMySchemaTable.name)
		.toSQL();

	expect(query).toEqual({
		sql: 'select "id", "name" from "mySchema"."users" group by "mySchema"."users"."id", "mySchema"."users"."name"',
		params: [],
	});
});

test('mySchema :: partial join with alias', async () => {
	const customerAlias = alias(usersMySchemaTable, 'customer');

	await db.insert(usersMySchemaTable).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
	const result = await db
		.select({
			user: {
				id: usersMySchemaTable.id,
				name: usersMySchemaTable.name,
			},
			customer: {
				id: customerAlias.id,
				name: customerAlias.name,
			},
		}).from(usersMySchemaTable)
		.leftJoin(customerAlias, eq(customerAlias.id, 11))
		.where(eq(usersMySchemaTable.id, 10));

	expect(result).toEqual([{
		user: { id: 10, name: 'Ivan' },
		customer: { id: 11, name: 'Hans' },
	}]);
});

test('mySchema :: insert with spaces', async () => {
	await db.insert(usersMySchemaTable).values({ name: sql`'Jo   h     n'` });
	const result = await db.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name }).from(
		usersMySchemaTable,
	);

	expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
});

test('mySchema :: prepared statement with placeholder in .limit', async () => {
	await db.insert(usersMySchemaTable).values({ name: 'John' });
	const stmt = db
		.select({
			id: usersMySchemaTable.id,
			name: usersMySchemaTable.name,
		})
		.from(usersMySchemaTable)
		.where(eq(usersMySchemaTable.id, sql.placeholder('id')))
		.limit(sql.placeholder('limit'))
		.prepare('mySchema_stmt_limit');

	const result = await stmt.execute({ id: 1, limit: 1 });

	expect(result).toEqual([{ id: 1, name: 'John' }]);
	expect(result).toHaveLength(1);
});

test('mySchema :: build query insert with onConflict do update / multiple columns', async () => {
	const query = db.insert(usersMySchemaTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoUpdate({ target: [usersMySchemaTable.id, usersMySchemaTable.name], set: { name: 'John1' } })
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "mySchema"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id","name") do update set "name" = $3',
		params: ['John', jsonParam(['foo', 'bar']), 'John1'],
	});
});

test('mySchema :: build query insert with onConflict do nothing + target', async () => {
	const query = db.insert(usersMySchemaTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] })
		.onConflictDoNothing({ target: usersMySchemaTable.id })
		.toSQL();

	expect(query).toEqual({
		sql:
			'insert into "mySchema"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do nothing',
		params: ['John', jsonParam(['foo', 'bar'])],
	});
});

test('mySchema :: select from tables with same name from different schema using alias', async () => {
	await db.insert(usersMySchemaTable).values({ id: 10, name: 'Ivan' });
	await db.insert(usersTable).values({ id: 11, name: 'Hans' });

	const customerAlias = alias(usersTable, 'customer');

	const result = await db
		.select().from(usersMySchemaTable)
		.leftJoin(customerAlias, eq(customerAlias.id, 11))
		.where(eq(customerAlias.id, 11));

	expect(result).toEqual([{
		users: {
			id: 10,
			name: 'Ivan',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.users.createdAt,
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

test('mySchema :: view', async () => {
	const newYorkers1 = mySchema.view('new_yorkers')
		.as((qb) => qb.select().from(users2MySchemaTable).where(eq(users2MySchemaTable.cityId, 1)));

	const newYorkers2 = mySchema.view('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).as(sql`select * from ${users2MySchemaTable} where ${eq(users2MySchemaTable.cityId, 1)}`);

	const newYorkers3 = mySchema.view('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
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
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers2);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers3);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
		expect(result).toEqual([
			{ name: 'John' },
			{ name: 'Jane' },
		]);
	}

	await db.execute(sql`drop view ${newYorkers1}`);
});

test('mySchema :: materialized view', async () => {
	const newYorkers1 = mySchema.materializedView('new_yorkers')
		.as((qb) => qb.select().from(users2MySchemaTable).where(eq(users2MySchemaTable.cityId, 1)));

	const newYorkers2 = mySchema.materializedView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).as(sql`select * from ${users2MySchemaTable} where ${eq(users2MySchemaTable.cityId, 1)}`);

	const newYorkers3 = mySchema.materializedView('new_yorkers', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull(),
	}).existing();

	await db.execute(sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`);

	await db.insert(citiesMySchemaTable).values([{ name: 'New York' }, { name: 'Paris' }]);

	await db.insert(users2MySchemaTable).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 1 },
		{ name: 'Jack', cityId: 2 },
	]);

	{
		const result = await db.select().from(newYorkers1);
		expect(result).toEqual([]);
	}

	await db.refreshMaterializedView(newYorkers1);

	{
		const result = await db.select().from(newYorkers1);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers2);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select().from(newYorkers3);
		expect(result).toEqual([
			{ id: 1, name: 'John', cityId: 1 },
			{ id: 2, name: 'Jane', cityId: 1 },
		]);
	}

	{
		const result = await db.select({ name: newYorkers1.name }).from(newYorkers1);
		expect(result).toEqual([
			{ name: 'John' },
			{ name: 'Jane' },
		]);
	}

	await db.execute(sql`drop materialized view ${newYorkers1}`);
});

test('limit 0', async () => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.select()
		.from(usersTable)
		.limit(0);

	expect(users).toEqual([]);
});

test('limit -1', async () => {
	// A negative limit isn't dropped: it reaches the database, which rejects it
	const query = db.select().from(usersTable).limit(-1);
	expect(query.toSQL().params).toStrictEqual([-1]);
	await expect(query.execute()).rejects.toThrow();
});

test('Object keys as column names', async () => {
	// Tests the following:
	// Column with required config
	// Column with optional config without providing a value
	// Column with optional config providing a value
	// Column without config
	const users = pgTable('users', {
		id: bigserial({ mode: 'number' }).primaryKey(),
		firstName: varchar(),
		lastName: varchar({ length: 50 }),
		admin: boolean(),
	});

	await db.execute(sql`drop table if exists users`);
	await db.execute(
		sql`
			create table users (
				"id" bigserial primary key,
				"firstName" varchar,
				"lastName" varchar(50),
				"admin" boolean
			)
		`,
	);

	await db.insert(users).values([
		{ firstName: 'John', lastName: 'Doe', admin: true },
		{ firstName: 'Jane', lastName: 'Smith', admin: false },
	]);
	const result = await db
		.select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
		.from(users)
		.where(eq(users.admin, true));

	expect(result).toEqual([
		{ id: 1, firstName: 'John', lastName: 'Doe' },
	]);

	await db.execute(sql`drop table users`);
});

test.skip('proper json and jsonb handling', async () => {
	const jsonTable = pgTable('json_table', {
		json: json('json').$type<{ name: string; age: number }>(),
		jsonb: jsonb('jsonb').$type<{ name: string; age: number }>(),
	});

	await db.execute(sql`drop table if exists ${jsonTable}`);

	await db.execute(sql`create table ${jsonTable} (json json, jsonb jsonb)`);

	await db.insert(jsonTable).values({ json: { name: 'Tom', age: 75 }, jsonb: { name: 'Pete', age: 23 } });

	const result = await db.select().from(jsonTable);

	const justNames = await db.select({
		name1: sql<string>`${jsonTable.json}->>'name'`.as('name1'),
		name2: sql<string>`${jsonTable.jsonb}->>'name'`.as('name2'),
	}).from(jsonTable);

	expect(result).toStrictEqual([
		{
			json: { name: 'Tom', age: 75 },
			jsonb: { name: 'Pete', age: 23 },
		},
	]);

	expect(justNames).toStrictEqual([
		{
			name1: 'Tom',
			name2: 'Pete',
		},
	]);
});

test.skip('set json/jsonb fields with objects and retrieve with the ->> operator', async () => {
	const obj = { string: 'test', number: 123 };
	const { string: testString, number: testNumber } = obj;

	await db.insert(jsonTestTable).values({
		json: obj,
		jsonb: obj,
	});

	const result = await db.select({
		jsonStringField: sql<string>`${jsonTestTable.json}->>'string'`,
		jsonNumberField: sql<string>`${jsonTestTable.json}->>'number'`,
		jsonbStringField: sql<string>`${jsonTestTable.jsonb}->>'string'`,
		jsonbNumberField: sql<string>`${jsonTestTable.jsonb}->>'number'`,
	}).from(jsonTestTable);

	expect(result).toStrictEqual([{
		jsonStringField: testString,
		jsonNumberField: String(testNumber),
		jsonbStringField: testString,
		jsonbNumberField: String(testNumber),
	}]);
});

test.skip('set json/jsonb fields with strings and retrieve with the ->> operator', async () => {
	const obj = { string: 'test', number: 123 };
	const { string: testString, number: testNumber } = obj;

	await db.insert(jsonTestTable).values({
		json: sql`${JSON.stringify(obj)}`,
		jsonb: sql`${JSON.stringify(obj)}`,
	});

	const result = await db.select({
		jsonStringField: sql<string>`${jsonTestTable.json}->>'string'`,
		jsonNumberField: sql<string>`${jsonTestTable.json}->>'number'`,
		jsonbStringField: sql<string>`${jsonTestTable.jsonb}->>'string'`,
		jsonbNumberField: sql<string>`${jsonTestTable.jsonb}->>'number'`,
	}).from(jsonTestTable);

	expect(result).toStrictEqual([{
		jsonStringField: testString,
		jsonNumberField: String(testNumber),
		jsonbStringField: testString,
		jsonbNumberField: String(testNumber),
	}]);
});

test.skip('set json/jsonb fields with objects and retrieve with the -> operator', async () => {
	const obj = { string: 'test', number: 123 };
	const { string: testString, number: testNumber } = obj;

	await db.insert(jsonTestTable).values({
		json: obj,
		jsonb: obj,
	});

	const result = await db.select({
		jsonStringField: sql<string>`${jsonTestTable.json}->'string'`,
		jsonNumberField: sql<number>`${jsonTestTable.json}->'number'`,
		jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
		jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
	}).from(jsonTestTable);

	expect(result).toStrictEqual([{
		jsonStringField: testString,
		jsonNumberField: testNumber,
		jsonbStringField: testString,
		jsonbNumberField: testNumber,
	}]);
});

test.skip('set json/jsonb fields with strings and retrieve with the -> operator', async () => {
	const obj = { string: 'test', number: 123 };
	const { string: testString, number: testNumber } = obj;

	await db.insert(jsonTestTable).values({
		json: sql`${JSON.stringify(obj)}`,
		jsonb: sql`${JSON.stringify(obj)}`,
	});

	const result = await db.select({
		jsonStringField: sql<string>`${jsonTestTable.json}->'string'`,
		jsonNumberField: sql<number>`${jsonTestTable.json}->'number'`,
		jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
		jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
	}).from(jsonTestTable);

	expect(result).toStrictEqual([{
		jsonStringField: testString,
		jsonNumberField: testNumber,
		jsonbStringField: testString,
		jsonbNumberField: testNumber,
	}]);
});

test('update ... from', async () => {
	await db.insert(cities2Table).values([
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
			cityId: cities2Table.id,
		})
		.from(cities2Table)
		.where(and(eq(cities2Table.name, 'Seattle'), eq(users2Table.name, 'John')))
		.returning();

	expect(result).toStrictEqual([{
		id: 1,
		name: 'John',
		cityId: 2,
		cities: {
			id: 2,
			name: 'Seattle',
		},
	}]);
});

test('update ... from with alias', async () => {
	await db.insert(cities2Table).values([
		{ name: 'New York City' },
		{ name: 'Seattle' },
	]);
	await db.insert(users2Table).values([
		{ name: 'John', cityId: 1 },
		{ name: 'Jane', cityId: 2 },
	]);

	const users = alias(users2Table, 'u');
	const cities = alias(cities2Table, 'c');
	const result = await db
		.update(users)
		.set({
			cityId: cities.id,
		})
		.from(cities)
		.where(and(eq(cities.name, 'Seattle'), eq(users.name, 'John')))
		.returning();

	expect(result).toStrictEqual([{
		id: 1,
		name: 'John',
		cityId: 2,
		c: {
			id: 2,
			name: 'Seattle',
		},
	}]);
});

test('update ... from with join', async () => {
	const states = pgTable('states', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});
	const cities = pgTable('cities', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		stateId: integer('state_id').references(() => states.id),
	});
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		cityId: integer('city_id').notNull().references(() => cities.id),
	});

	await db.execute(sql`drop table if exists "states" cascade`);
	await db.execute(sql`drop table if exists "cities" cascade`);
	await db.execute(sql`drop table if exists "users" cascade`);
	await db.execute(sql`
		create table "states" (
			"id" serial primary key,
			"name" text not null
		)
	`);
	await db.execute(sql`
		create table "cities" (
			"id" serial primary key,
			"name" text not null,
			"state_id" integer references "states"("id")
		)
	`);
	await db.execute(sql`
		create table "users" (
			"id" serial primary key,
			"name" text not null,
			"city_id" integer not null references "cities"("id")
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
		cities: {
			id: 2,
			name: 'Seattle',
			stateId: 2,
		},
		states: {
			id: 2,
			name: 'Washington',
		},
	}]);
	expect(result2).toStrictEqual([{
		id: 3,
		name: 'Jack',
		cityId: 3,
		cities: {
			id: 3,
			name: 'London',
			stateId: null,
		},
		states: null,
	}]);
});

test('insert into ... select', async () => {
	const notifications = pgTable('notifications', {
		id: serial('id').primaryKey(),
		sentAt: timestamp('sent_at').notNull().defaultNow(),
		message: text('message').notNull(),
	});
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});
	const userNotications = pgTable('user_notifications', {
		userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
		notificationId: integer('notification_id').notNull().references(() => notifications.id, {
			onDelete: 'cascade',
		}),
	}, (t) => ({
		pk: primaryKey({ columns: [t.userId, t.notificationId] }),
	}));

	await db.execute(sql`drop table if exists notifications`);
	await db.execute(sql`drop table if exists users`);
	await db.execute(sql`drop table if exists user_notifications`);
	await db.execute(sql`
		create table notifications (
			id serial primary key,
			sent_at timestamp not null default now(),
			message text not null
		)
	`);
	await db.execute(sql`
		create table users (
			id serial primary key,
			name text not null
		)
	`);
	await db.execute(sql`
		create table user_notifications (
			user_id int references users(id) on delete cascade,
			notification_id int references notifications(id) on delete cascade,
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
	const users1 = pgTable('users1', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});
	const users2 = pgTable('users2', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists users1`);
	await db.execute(sql`drop table if exists users2`);
	await db.execute(sql`
		create table users1 (
			id serial primary key,
			name text not null
		)
	`);
	await db.execute(sql`
		create table users2 (
			id serial primary key,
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

test('policy', () => {
	{
		const policy = pgPolicy('test policy');

		expect(is(policy, PgPolicy)).toBe(true);
		expect(policy.name).toBe('test policy');
	}

	{
		const policy = pgPolicy('test policy', {
			as: 'permissive',
			for: 'all',
			to: 'public',
			using: sql`1=1`,
			withCheck: sql`1=1`,
		});

		expect(is(policy, PgPolicy)).toBe(true);
		expect(policy.name).toBe('test policy');
		expect(policy.as).toBe('permissive');
		expect(policy.for).toBe('all');
		expect(policy.to).toBe('public');
		const dialect = new PgDialect();
		expect(is(policy.using, SQL)).toBe(true);
		expect(dialect.sqlToQuery(policy.using!).sql).toBe('1=1');
		expect(is(policy.withCheck, SQL)).toBe(true);
		expect(dialect.sqlToQuery(policy.withCheck!).sql).toBe('1=1');
	}

	{
		const policy = pgPolicy('test policy', {
			to: 'custom value',
		});

		expect(policy.to).toBe('custom value');
	}

	{
		const p1 = pgPolicy('test policy');
		const p2 = pgPolicy('test policy 2', {
			as: 'permissive',
			for: 'all',
			to: 'public',
			using: sql`1=1`,
			withCheck: sql`1=1`,
		});
		const table = pgTable('table_with_policy', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		}, () => [
			p1,
			p2,
		]);
		const config = getTableConfig(table);
		expect(config.policies).toHaveLength(2);
		expect(config.policies[0]).toBe(p1);
		expect(config.policies[1]).toBe(p2);
	}
});

test('neon: policy', () => {
	{
		const policy = crudPolicy({
			read: true,
			modify: true,
			role: authenticatedRole,
		});

		for (const it of Object.values(policy)) {
			expect(is(it, PgPolicy)).toBe(true);
			expect(it?.to).toStrictEqual(authenticatedRole);

			if (it?.using) {
				expect(it.using).toStrictEqual(sql`true`);
			}
			if (it?.withCheck) {
				expect(it.withCheck).toStrictEqual(sql`true`);
			}
		}
	}

	{
		const table = pgTable('name', {
			id: integer('id'),
		}, (t) => [
			index('name').on(t.id),
			crudPolicy({
				read: true,
				modify: true,
				role: authenticatedRole,
			}),
			primaryKey({ columns: [t.id], name: 'custom' }),
		]);

		const { policies, indexes, primaryKeys } = getTableConfig(table);

		expect(policies.length).toBe(4);
		expect(indexes.length).toBe(1);
		expect(primaryKeys.length).toBe(1);

		expect(policies[0]?.name === 'crud-custom-policy-modify');
		expect(policies[1]?.name === 'crud-custom-policy-read');
	}
});

test('neon: neon_auth', () => {
	const usersSyncTable = usersSync;

	const { columns, schema, name } = getTableConfig(usersSyncTable);

	expect(name).toBe('users_sync');
	expect(schema).toBe('neon_auth');
	expect(columns).toHaveLength(7);
});

test('Enable RLS function', () => {
	const usersWithRLS = pgTable.withRLS('users', {
		id: integer(),
	});

	const config1 = getTableConfig(usersWithRLS);

	const usersNoRLS = pgTable('users', {
		id: integer(),
	});

	const config2 = getTableConfig(usersNoRLS);

	expect(config1.enableRLS).toBeTruthy();
	expect(config2.enableRLS).toBeFalsy();
});

test('$count separate', async () => {
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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
	const countTestTable = pgTable('count_test', {
		id: integer('id').notNull(),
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

test('insert multiple rows into table with generated identity column', async () => {
	const identityColumnsTable = pgTable('identity_columns_table', {
		id: integer('id').generatedAlwaysAsIdentity(),
		id1: integer('id1').generatedByDefaultAsIdentity(),
		name: text('name').notNull(),
	});

	// not passing identity columns
	await db.execute(sql`drop table if exists ${identityColumnsTable}`);
	await db.execute(
		sql`create table ${identityColumnsTable} ("id" integer generated always as identity, "id1" integer generated by default as identity, "name" text)`,
	);

	let result = await db.insert(identityColumnsTable).values([
		{ name: 'John' },
		{ name: 'Jane' },
		{ name: 'Bob' },
	]).returning();

	expect(result).toEqual([
		{ id: 1, id1: 1, name: 'John' },
		{ id: 2, id1: 2, name: 'Jane' },
		{ id: 3, id1: 3, name: 'Bob' },
	]);

	// passing generated by default as identity column
	await db.execute(sql`drop table if exists ${identityColumnsTable}`);
	await db.execute(
		sql`create table ${identityColumnsTable} ("id" integer generated always as identity, "id1" integer generated by default as identity, "name" text)`,
	);

	result = await db.insert(identityColumnsTable).values([
		{ name: 'John', id1: 3 },
		{ name: 'Jane', id1: 5 },
		{ name: 'Bob', id1: 5 },
	]).returning();

	expect(result).toEqual([
		{ id: 1, id1: 3, name: 'John' },
		{ id: 2, id1: 5, name: 'Jane' },
		{ id: 3, id1: 5, name: 'Bob' },
	]);

	// passing all identity columns
	await db.execute(sql`drop table if exists ${identityColumnsTable}`);
	await db.execute(
		sql`create table ${identityColumnsTable} ("id" integer generated always as identity, "id1" integer generated by default as identity, "name" text)`,
	);

	result = await db.insert(identityColumnsTable).overridingSystemValue().values([
		{ name: 'John', id: 2, id1: 3 },
		{ name: 'Jane', id: 4, id1: 5 },
		{ name: 'Bob', id: 4, id1: 5 },
	]).returning();

	expect(result).toEqual([
		{ id: 2, id1: 3, name: 'John' },
		{ id: 4, id1: 5, name: 'Jane' },
		{ id: 4, id1: 5, name: 'Bob' },
	]);
});

test('insert as cte', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (id serial not null primary key, name text not null)`);

	const sq1 = db.$with('sq').as(
		db.insert(users).values({ name: 'John' }).returning(),
	);
	const result1 = await db.with(sq1).select().from(sq1);
	const result2 = await db.with(sq1).select({ id: sq1.id }).from(sq1);

	const sq2 = db.$with('sq').as(
		db.insert(users).values({ name: 'Jane' }).returning({ id: users.id, name: users.name }),
	);
	const result3 = await db.with(sq2).select().from(sq2);
	const result4 = await db.with(sq2).select({ name: sq2.name }).from(sq2);

	expect(result1).toEqual([{ id: 1, name: 'John' }]);
	expect(result2).toEqual([{ id: 2 }]);
	expect(result3).toEqual([{ id: 3, name: 'Jane' }]);
	expect(result4).toEqual([{ name: 'Jane' }]);
});

test('update as cte', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
		age: integer('age').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id serial not null primary key, name text not null, age integer not null)`,
	);

	await db.insert(users).values([
		{ name: 'John', age: 30 },
		{ name: 'Jane', age: 30 },
	]);

	const sq1 = db.$with('sq').as(
		db.update(users).set({ age: 25 }).where(eq(users.name, 'John')).returning(),
	);
	const result1 = await db.with(sq1).select().from(sq1);
	await db.update(users).set({ age: 30 });
	const result2 = await db.with(sq1).select({ age: sq1.age }).from(sq1);

	const sq2 = db.$with('sq').as(
		db.update(users).set({ age: 20 }).where(eq(users.name, 'Jane')).returning({ name: users.name, age: users.age }),
	);
	const result3 = await db.with(sq2).select().from(sq2);
	await db.update(users).set({ age: 30 });
	const result4 = await db.with(sq2).select({ age: sq2.age }).from(sq2);

	expect(result1).toEqual([{ id: 1, name: 'John', age: 25 }]);
	expect(result2).toEqual([{ age: 25 }]);
	expect(result3).toEqual([{ name: 'Jane', age: 20 }]);
	expect(result4).toEqual([{ age: 20 }]);
});

test('delete as cte', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`create table ${users} (id serial not null primary key, name text not null)`);

	await db.insert(users).values([
		{ name: 'John' },
		{ name: 'Jane' },
	]);

	const sq1 = db.$with('sq').as(
		db.delete(users).where(eq(users.name, 'John')).returning(),
	);
	const result1 = await db.with(sq1).select().from(sq1);
	await db.insert(users).values({ name: 'John' });
	const result2 = await db.with(sq1).select({ name: sq1.name }).from(sq1);

	const sq2 = db.$with('sq').as(
		db.delete(users).where(eq(users.name, 'Jane')).returning({ id: users.id, name: users.name }),
	);
	const result3 = await db.with(sq2).select().from(sq2);
	await db.insert(users).values({ name: 'Jane' });
	const result4 = await db.with(sq2).select({ name: sq2.name }).from(sq2);

	expect(result1).toEqual([{ id: 1, name: 'John' }]);
	expect(result2).toEqual([{ name: 'John' }]);
	expect(result3).toEqual([{ id: 2, name: 'Jane' }]);
	expect(result4).toEqual([{ name: 'Jane' }]);
});

test('sql operator as cte', async () => {
	const users = pgTable('users', {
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

	expect(result1).toEqual([{ userId: 1, data: { name: 'John' } }]);
	expect(result2).toEqual([{ userId: 2, data: { name: 'Jane' } }]);
});

test('RQB v2 simple find first - no rows', async () => {
	try {
		await init(db);

		const result = await db.query.rqbUser.findFirst();

		expect(result === undefined).toStrictEqual(true);
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find first - multiple rows', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find first - with relation', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find first - placeholders', async () => {
	try {
		await init(db);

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
		}).prepare('rqb_v2_find_first_placeholders');

		const result = await query.execute({
			filter: 2,
		});

		expect(result).toStrictEqual({
			id: 2,
			createdAt: date,
			name: 'Second',
		});
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find many - no rows', async () => {
	try {
		await init(db);

		const result = await db.query.rqbUser.findMany();

		expect(result).toStrictEqual([]);
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find many - multiple rows', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find many - with relation', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 simple find many - placeholders', async () => {
	try {
		await init(db);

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
		}).prepare('rqb_v2_find_many_placeholders');

		const result = await query.execute({
			filter: 2,
		});

		expect(result).toStrictEqual([{
			id: 2,
			createdAt: date,
			name: 'Second',
		}]);
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find first - no rows', async () => {
	try {
		await init(db);

		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findFirst();

			expect(result === undefined).toStrictEqual(true);
		});
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find first - multiple rows', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find first - with relation', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find first - placeholders', async () => {
	try {
		await init(db);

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
			}).prepare('rqb_v2_find_first_tx_placeholders');

			const result = await query.execute({
				filter: 2,
			});

			expect(result).toStrictEqual({
				id: 2,
				createdAt: date,
				name: 'Second',
			});
		});
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find many - no rows', async () => {
	try {
		await init(db);

		await db.transaction(async (db) => {
			const result = await db.query.rqbUser.findMany();

			expect(result).toStrictEqual([]);
		});
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find many - multiple rows', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find many - with relation', async () => {
	try {
		await init(db);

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
	} finally {
		await clear(db);
	}
});

test('RQB v2 transaction find many - placeholders', async () => {
	try {
		await init(db);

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
			}).prepare('rqb_v2_find_many_placeholders');

			const result = await query.execute({
				filter: 2,
			});

			expect(result).toStrictEqual([{
				id: 2,
				createdAt: date,
				name: 'Second',
			}]);
		});
	} finally {
		await clear(db);
	}
});

const createAllTypes = async (tableName: string, enumName: string) => {
	await db.execute(sql.raw(`CREATE TYPE "${enumName}" AS ENUM('enVal1', 'enVal2');`));
	await db.execute(sql.raw(`
		CREATE TABLE "${tableName}" (
			"serial" serial,
			"bigserial" bigserial,
			"bigserialnum" bigserial,
			"int" integer NOT NULL,
			"bigint" bigint NOT NULL,
			"bigintnum" bigint NOT NULL,
			"bigintstr" bigint NOT NULL,
			"bool" boolean NOT NULL,
			"bytea" bytea NOT NULL,
			"char" char NOT NULL,
			"cidr" cidr NOT NULL,
			"date" date NOT NULL,
			"datestr" date NOT NULL,
			"double" double precision NOT NULL,
			"enum" "${enumName}" NOT NULL,
			"inet" inet NOT NULL,
			"interval" interval NOT NULL,
			"json" json NOT NULL,
			"jsonb" jsonb NOT NULL,
			"json1" json NOT NULL,
			"json2" json,
			"jsonb1" jsonb NOT NULL,
			"jsonb2" jsonb,
			"json3" json NOT NULL,
			"jsonb3" jsonb NOT NULL,
			"line" line NOT NULL,
			"linetuple" line NOT NULL,
			"macaddr" macaddr NOT NULL,
			"macaddr8" macaddr8 NOT NULL,
			"numeric" numeric NOT NULL,
			"numericnum" numeric NOT NULL,
			"numericbig" numeric NOT NULL,
			"point" point NOT NULL,
			"pointtuple" point NOT NULL,
			"real" real NOT NULL,
			"smallint" smallint NOT NULL,
			"smallserial" smallserial,
			"text" text NOT NULL,
			"textbom" text NOT NULL,
			"textutf8" text NOT NULL,
			"time" time NOT NULL,
			"timestamp" timestamp NOT NULL,
			"timestampTz" timestamp with time zone NOT NULL,
			"timestampstr" timestamp NOT NULL,
			"timestampTzstr" timestamp with time zone,
			"uuid" uuid NOT NULL,
			"varchar" varchar NOT NULL,
			"arrint" integer[] NOT NULL,
			"arrbigint" bigint[] NOT NULL,
			"arrbigintnum" bigint[] NOT NULL,
			"arrbigintstr" bigint[] NOT NULL,
			"arrbool" boolean[] NOT NULL,
			"arrbytea" bytea[] NOT NULL,
			"mtxbytea" bytea[][] NOT NULL,
			"arrchar" char[] NOT NULL,
			"arrcidr" cidr[] NOT NULL,
			"arrdate" date[] NOT NULL,
			"arrdatestr" date[] NOT NULL,
			"arrdouble" double precision[] NOT NULL,
			"arrenum" "${enumName}"[] NOT NULL,
			"arrinet" inet[] NOT NULL,
			"arrinterval" interval[] NOT NULL,
			"arrjson" json[] NOT NULL,
			"arrjsonb" jsonb[] NOT NULL,
			"arrjson1" json[] NOT NULL,
			"arrjsonb1" jsonb[] NOT NULL,
			"arrjson2" json[] NOT NULL,
			"arrjsonb2" jsonb[] NOT NULL,
			"arrjson3" json[] NOT NULL,
			"arrjsonb3" jsonb[] NOT NULL,
			"arrline" line[] NOT NULL,
			"arrlinetuple" line[] NOT NULL,
			"arrmacaddr" macaddr[] NOT NULL,
			"arrmacaddr8" macaddr8[] NOT NULL,
			"arrnumeric" numeric[] NOT NULL,
			"arrnumericnum" numeric[] NOT NULL,
			"arrnumericbig" numeric[] NOT NULL,
			"arrpoint" point[] NOT NULL,
			"arrpointtuple" point[] NOT NULL,
			"arrreal" real[] NOT NULL,
			"arrsmallint" smallint[] NOT NULL,
			"arrtext" text[] NOT NULL,
			"arrtextbom" text[] NOT NULL,
			"arrtime" time[] NOT NULL,
			"arrtimestamp" timestamp[] NOT NULL,
			"arrtimestampTz" timestamp with time zone[] NOT NULL,
			"arrtimestampstr" timestamp[] NOT NULL,
			"arrtimestampTzstr" timestamp with time zone[],
			"arruuid" uuid[] NOT NULL,
			"arrvarchar" varchar[] NOT NULL
		);
	`));
};

test('all types', async () => {
	await createAllTypes('all_types', 'en');

	await db.insert(allTypesTable).values(allTypesData);

	const rawRes = await db.select().from(allTypesTable);

	expect(rawRes).toStrictEqual([allTypesData]);

	// The client's own decoding settings must not leak into what the ORM returns
	const bigintClient = new BunSQL(process.env['PG_CONNECTION_STRING']!, { max: 1, bigint: true });
	const bigintDb = drizzle({ client: bigintClient });
	const originalTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	try {
		for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati']) {
			process.env['TZ'] = tz;

			await bigintDb.delete(allTypesTable);
			await bigintDb.insert(allTypesTable).values(allTypesData);

			expect(await bigintDb.select().from(allTypesTable)).toStrictEqual([allTypesData]);
		}
	} finally {
		process.env['TZ'] = originalTz;
		await bigintClient.close();
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5287
test('raw jsons', async () => {
	const allTypesTable = pgTable('all_types', {
		json: json('json'),
		jsonb: jsonb('jsonb'),
		arrjson: json('arrjson').array(),
		arrjsonb: jsonb('arrjsonb').array(),
	});

	await db.execute(sql`
				CREATE TABLE "all_types" (
					"json" json,
					"jsonb" jsonb,
					"arrjson" json[],
					"arrjsonb" jsonb[]
				);
			`);

	await db.insert(allTypesTable).values({
		json: {
			str: 'strval',
			arr: ['str', 10],
		},
		jsonb: {
			str: 'strvalb',
			arr: ['strb', 11],
		},
		arrjson: [{
			str: 'strval',
			arr: ['str', 10],
		}],
		arrjsonb: [{
			str: 'strvalb',
			arr: ['strb', 11],
		}],
	});

	const queryRes1 = await db.execute(sql`select * from ${allTypesTable};`);
	const rawData1 = [queryRes1[0]];

	const expectedRes1 = [
		{
			json: { str: 'strval', arr: ['str', 10] },
			jsonb: { arr: ['strb', 11], str: 'strvalb' },

			arrjson: [{ str: 'strval', arr: ['str', 10] }],
			arrjsonb: [{ arr: ['strb', 11], str: 'strvalb' }],
		},
	];

	expect(rawData1).toStrictEqual(expectedRes1);

	await db.update(allTypesTable).set({
		json: {
			str: 'strval',
			arr: ['str', 100],
		},
		jsonb: {
			str: 'strvalb',
			arr: ['strb', 110],
		},
		arrjson: [{
			str: 'strval',
			arr: ['str', 100],
		}],
		arrjsonb: [{
			str: 'strvalb',
			arr: ['strb', 110],
		}],
	});

	const queryRes2 = await db.execute(sql`select * from ${allTypesTable};`);
	const rawData2 = [queryRes2[0]];

	const expectedRes2 = [
		{
			json: { str: 'strval', arr: ['str', 100] },
			jsonb: { arr: ['strb', 110], str: 'strvalb' },

			arrjson: [{ str: 'strval', arr: ['str', 100] }],
			arrjsonb: [{ arr: ['strb', 110], str: 'strvalb' }],
		},
	];

	expect(rawData2).toStrictEqual(expectedRes2);
});

test('all types ~codecs~', async () => {
	const en = pgEnum('en_48', ['enVal1', 'enVal2']);
	const allTypesTable = pgTable('all_types', {
		serial: serial('serial').notNull(),
		bigserial: bigserial('bigserial', {
			mode: 'bigint',
		}).notNull(),
		bigserialnum: bigserial('bigserialnum', {
			mode: 'number',
		}).notNull(),
		int: integer('int').notNull(),
		bigint: bigint('bigint', {
			mode: 'bigint',
		}).notNull(),
		bigintnum: bigint('bigintnum', {
			mode: 'number',
		}).notNull(),
		bigintstr: bigint('bigintstr', {
			mode: 'string',
		}).notNull(),
		bool: boolean('bool').notNull(),
		bytea: bytea('bytea').notNull(),
		char: char('char').notNull(),
		cidr: cidr('cidr').notNull(),
		date: date('date', {
			mode: 'date',
		}).notNull(),
		datestr: date('datestr', {
			mode: 'string',
		}).notNull(),
		double: doublePrecision('double').notNull(),
		enum: en('enum').notNull(),
		inet: inet('inet').notNull(),
		interval: interval('interval').notNull(),
		json: json('json').notNull(),
		jsonb: jsonb('jsonb').notNull(),
		json1: json('json1').notNull(),
		jsonb1: jsonb('jsonb1').notNull(),
		// Scenarios aren't supported by driver
		// json2: json('json2'),
		// jsonb2: jsonb('jsonb2'),
		json3: json('json3').notNull(),
		jsonb3: jsonb('jsonb3').notNull(),
		line: line('line', {
			mode: 'abc',
		}).notNull(),
		linetuple: line('linetuple', {
			mode: 'tuple',
		}).notNull(),
		macaddr: macaddr('macaddr').notNull(),
		macaddr8: macaddr8('macaddr8').notNull(),
		numeric: numeric('numeric').notNull(),
		numericnum: numeric('numericnum', {
			mode: 'number',
		}).notNull(),
		numericbig: numeric('numericbig', {
			mode: 'bigint',
		}).notNull(),
		point: point('point', {
			mode: 'xy',
		}).notNull(),
		pointtuple: point('pointtuple', {
			mode: 'tuple',
		}).notNull(),
		real: real('real').notNull(),
		smallint: smallint('smallint').notNull(),
		smallserial: smallserial('smallserial').notNull(),
		text: text('text').notNull(),
		time: time('time').notNull(),
		timestamp: timestamp('timestamp', {
			mode: 'date',
		}).notNull(),
		timestampTz: timestamp('timestampTz', {
			mode: 'date',
			withTimezone: true,
		}).notNull(),
		timestampstr: timestamp('timestampstr', {
			mode: 'string',
		}).notNull(),
		timestampTzstr: timestamp('timestampTzstr', {
			mode: 'string',
			withTimezone: true,
		}),
		uuid: uuid('uuid').notNull(),
		varchar: varchar('varchar').notNull(),
		arrint: integer('arrint').array().notNull(),
		mtxint: integer('mtxint').array('[][]').notNull(),
		arrbigint: bigint('arrbigint', {
			mode: 'bigint',
		}).array().notNull(),
		arrbigintnum: bigint('arrbigintnum', {
			mode: 'number',
		}).array().notNull(),
		arrbigintstr: bigint('arrbigintstr', {
			mode: 'string',
		}).array().notNull(),
		arrbool: boolean('arrbool').array().notNull(),
		arrbytea: bytea('arrbytea').array().notNull(),
		mtxbytea: bytea('mtxbytea').array('[][]').notNull(),
		arrchar: char('arrchar').array().notNull(),
		arrcidr: cidr('arrcidr').array().notNull(),
		arrdate: date('arrdate', {
			mode: 'date',
		}).array().notNull(),
		arrdatestr: date('arrdatestr', {
			mode: 'string',
		}).array().notNull(),
		arrdouble: doublePrecision('arrdouble').array().notNull(),
		arrenum: en('arrenum').array().notNull(),
		arrinet: inet('arrinet').array().notNull(),
		arrinterval: interval('arrinterval').array().notNull(),
		arrjson: json('arrjson').array().notNull(),
		arrjsonb: jsonb('arrjsonb').array().notNull(),
		arrjson1: json('arrjson1').array().notNull(),
		arrjsonb1: jsonb('arrjsonb1').array().notNull(),
		arrjson2: json('arrjson2').array().notNull(),
		arrjsonb2: jsonb('arrjsonb2').array().notNull(),
		arrjson3: json('arrjson3').array().notNull(),
		arrjsonb3: jsonb('arrjsonb3').array().notNull(),
		arrline: line('arrline', {
			mode: 'abc',
		}).array().notNull(),
		arrlinetuple: line('arrlinetuple', {
			mode: 'tuple',
		}).array().notNull(),
		arrmacaddr: macaddr('arrmacaddr').array().notNull(),
		arrmacaddr8: macaddr8('arrmacaddr8').array().notNull(),
		arrnumeric: numeric('arrnumeric').array().notNull(),
		arrnumericnum: numeric('arrnumericnum', { mode: 'number' }).array().notNull(),
		arrnumericbig: numeric('arrnumericbig', { mode: 'bigint' }).array().notNull(),
		arrpoint: point('arrpoint', {
			mode: 'xy',
		}).array().notNull(),
		arrpointtuple: point('arrpointtuple', {
			mode: 'tuple',
		}).array().notNull(),
		arrreal: real('arrreal').array().notNull(),
		mtxreal: real('mtxreal').array('[][]').notNull(),
		arrsmallint: smallint('arrsmallint').array().notNull(),
		arrtext: text('arrtext').array().notNull(),
		arrtime: time('arrtime').array().notNull(),
		arrtimestamp: timestamp('arrtimestamp', {
			mode: 'date',
		}).array().notNull(),
		arrtimestampTz: timestamp('arrtimestampTz', {
			mode: 'date',
			withTimezone: true,
		}).array().notNull(),
		arrtimestampstr: timestamp('arrtimestampstr', {
			mode: 'string',
		}).array().notNull(),
		arrtimestampTzstr: timestamp('arrtimestampTzstr', {
			mode: 'string',
			withTimezone: true,
		}).array(),
		arruuid: uuid('arruuid').array().notNull(),
		arrvarchar: varchar('arrvarchar').array().notNull(),
	});

	const db = drizzle(process.env['PG_CONNECTION_STRING']!, {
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

	await db.execute(sql`CREATE TYPE "public"."en" AS ENUM('enVal1', 'enVal2');`);
	await db.execute(sql`
				CREATE TABLE "all_types" (
					"serial" serial NOT NULL,
					"bigserial" bigserial,
					"bigserialnum" bigserial,
					"int" integer,
					"bigint" bigint,
					"bigintnum" bigint,
					"bigintstr" bigint,
					"bool" boolean,
					"bytea" bytea,
					"char" char,
					"cidr" "cidr",
					"date" date,
					"datestr" date,
					"double" double precision,
					"enum" "en",
					"inet" "inet",
					"interval" interval,
					"json" json,
					"jsonb" jsonb,
					"json1" json,
					"jsonb1" jsonb,
					"json2" json,
					"jsonb2" jsonb,
					"json3" json,
					"jsonb3" jsonb,
					"line" "line",
					"linetuple" "line",
					"macaddr" "macaddr",
					"macaddr8" "macaddr8",
					"numeric" numeric,
					"numericnum" numeric,
					"numericbig" numeric,
					"point" "point",
					"pointtuple" "point",
					"real" real,
					"smallint" smallint,
					"smallserial" "smallserial" NOT NULL,
					"text" text,
					"time" time,
					"timestamp" timestamp,
					"timestampTz" timestamp with time zone,
					"timestampstr" timestamp,
					"timestampTzstr" timestamp with time zone,
					"uuid" uuid,
					"varchar" varchar,
					"arrint" integer[],
					"mtxint" integer[][],
					"arrbigint" bigint[],
					"arrbigintnum" bigint[],
					"arrbigintstr" bigint[],
					"arrbool" boolean[],
					"arrbytea" bytea[],
					"mtxbytea" bytea[][],
					"arrchar" char[],
					"arrcidr" "cidr"[],
					"arrdate" date[],
					"arrdatestr" date[],
					"arrdouble" double precision[],
					"arrenum" "en"[],
					"arrinet" "inet"[],
					"arrinterval" interval[],
					"arrjson" json[],
					"arrjsonb" jsonb[],
					"arrjson1" json[],
					"arrjsonb1" jsonb[],
					"arrjson2" json[],
					"arrjsonb2" jsonb[],
					"arrjson3" json[],
					"arrjsonb3" jsonb[],
					"arrline" "line"[],
					"arrlinetuple" "line"[],
					"arrmacaddr" "macaddr"[],
					"arrmacaddr8" "macaddr8"[],
					"arrnumeric" numeric[],
					"arrnumericnum" numeric[],
					"arrnumericbig" numeric[],
					"arrpoint" "point"[],
					"arrpointtuple" "point"[],
					"mtxreal" real[][],
					"arrreal" real[],
					"arrsmallint" smallint[],
					"arrtext" text[],
					"arrtime" time[],
					"arrtimestamp" timestamp[],
					"arrtimestampTz" timestamp with time zone[],
					"arrtimestampstr" timestamp[],
					"arrtimestampTzstr" timestamp with time zone[],
					"arruuid" uuid[],
					"arrvarchar" varchar[]
				);
			`);

	type ExpectedType = {
		serial: number;
		bigserial: bigint;
		bigserialnum: number;
		int: number;
		bigint: bigint;
		bigintnum: number;
		bigintstr: string;
		bool: boolean;
		bytea: Buffer;
		char: string;
		cidr: string;
		date: Date;
		datestr: string;
		double: number;
		enum: 'enVal1' | 'enVal2';
		inet: string;
		interval: string;
		json: unknown;
		jsonb: unknown;
		json1: unknown;
		jsonb1: unknown;
		// json2: unknown;
		// jsonb2: unknown;
		json3: unknown;
		jsonb3: unknown;
		line: { a: number; b: number; c: number };
		linetuple: [number, number, number];
		macaddr: string;
		macaddr8: string;
		numeric: string;
		numericnum: number;
		numericbig: bigint;
		point: { x: number; y: number };
		pointtuple: [number, number];
		real: number;
		smallint: number;
		smallserial: number;
		text: string;
		time: string;
		timestamp: Date;
		timestampTz: Date;
		timestampstr: string;
		timestampTzstr: string | null;
		uuid: string;
		varchar: string;
		arrint: number[];
		mtxint: number[][];
		arrbigint: bigint[];
		arrbigintnum: number[];
		arrbigintstr: string[];
		arrbool: boolean[];
		arrbytea: (Buffer)[];
		mtxbytea: (Buffer)[][];
		arrchar: string[];
		arrcidr: string[];
		arrdate: Date[];
		arrdatestr: string[];
		arrdouble: number[];
		arrenum: ('enVal1' | 'enVal2')[];
		arrinet: string[];
		arrinterval: string[];
		arrjson: unknown[];
		arrjsonb: unknown[];
		arrjson1: unknown[];
		arrjsonb1: unknown[];
		arrjson2: unknown[];
		arrjsonb2: unknown[];
		arrjson3: unknown[];
		arrjsonb3: unknown[];
		arrline: { a: number; b: number; c: number }[];
		arrlinetuple: [number, number, number][];
		arrmacaddr: string[];
		arrmacaddr8: string[];
		arrnumeric: string[];
		arrnumericnum: number[];
		arrnumericbig: bigint[];
		arrpoint: { x: number; y: number }[];
		arrpointtuple: [number, number][];
		mtxreal: number[][];
		arrreal: number[];
		arrsmallint: number[];
		arrtext: string[];
		arrtime: string[];
		arrtimestamp: Date[];
		arrtimestampTz: Date[];
		arrtimestampstr: string[];
		arrtimestampTzstr: string[] | null;
		arruuid: string[];
		arrvarchar: string[];
	};

	const testData: ExpectedType = {
		serial: 1,
		bigserial: 5044565289845416380n,
		bigserialnum: 9007199254740991,
		int: 621,
		bigint: 5044565289845416380n,
		bigintnum: 9007199254740991,
		bigintstr: '5044565289845416380',
		bool: true,
		bytea: Buffer.from('BYTES'),
		char: 'c',
		cidr: '2001:4f8:3:ba:2e0:81ff:fe22:d1f1/128',
		date: new Date('2025-03-12'),
		datestr: '2025-03-12',
		double: 15.35325689124218,
		enum: 'enVal1',
		inet: '192.168.0.1/24',
		interval: '-2 mons',
		json: { str: 'strval', arr: ['str', 10] },
		jsonb: { arr: ['strb', 11], str: 'strvalb' },
		json1: [{ key: 'value', num: 7 }, 'v', '11', 5],
		jsonb1: [{ key: 'value', num: 8 }, 'x', '10', 3],
		json3: '5',
		jsonb3: '7',
		line: { a: 1, b: 2, c: 3 },
		linetuple: [1, 2, 3],
		macaddr: '08:00:2b:01:02:03',
		macaddr8: '08:00:2b:01:02:03:04:05',
		numeric: '5044565289845416380',
		numericnum: 9007199254740991,
		numericbig: 5044565289845416380n,
		point: { x: 24.5, y: 49.6 },
		pointtuple: [24.5, 49.6],
		real: 1.048596,
		smallint: 10,
		smallserial: 15,
		text: 'TEXT STRING',
		time: '13:59:28',
		timestamp: new Date('2025-03-12 01:32:41.623'),
		timestampTz: new Date('2025-03-12 01:32:41.623+00'),
		timestampstr: '2025-03-12 01:32:41.623',
		// string-mode `timestamptz` throws an unsupported column type error with `bun`'s `SQL`, `null` never reaches a decoder
		timestampTzstr: null,
		uuid: 'b77c9eef-8e28-4654-88a1-7221b46d2a1c',
		varchar: 'C4-',
		arrint: [621],
		mtxint: [[1, 2], [3, 4]],
		arrbigint: [5044565289845416380n],
		arrbigintnum: [9007199254740991],
		arrbigintstr: ['5044565289845416380'],
		arrbool: [true],
		arrbytea: [Buffer.from('BYTES')],
		mtxbytea: [[Buffer.from('BYTES'), Buffer.from('BYTES2')], [
			Buffer.from('OTHERBYTES'),
			Buffer.from('OTHERBYTES2'),
		]],
		arrchar: ['c'],
		arrcidr: ['2001:4f8:3:ba:2e0:81ff:fe22:d1f1/128'],
		arrdate: [new Date('2025-03-12')],
		arrdatestr: ['2025-03-12'],
		arrdouble: [15.35325689124218],
		arrenum: ['enVal1'],
		arrinet: ['192.168.0.1/24'],
		arrinterval: ['-2 mons'],
		arrjson: [{ str: 'strval', arr: ['str', 10] }],
		arrjsonb: [{ arr: ['strb', 11], str: 'strvalb' }],
		arrjson1: [[{ key: 'value', num: 7 }, 'v', '11', 5]],
		arrjsonb1: [[{ key: 'value', num: 8 }, 'x', '10', 3]],
		arrjson2: [5],
		arrjsonb2: [7],
		arrjson3: ['5'],
		arrjsonb3: ['7'],
		arrline: [{ a: 1, b: 2, c: 3 }],
		arrlinetuple: [[1, 2, 3]],
		arrmacaddr: ['08:00:2b:01:02:03'],
		arrmacaddr8: ['08:00:2b:01:02:03:04:05'],
		arrnumeric: ['5044565289845416380'],
		arrnumericnum: [9007199254740991],
		arrnumericbig: [5044565289845416380n],
		arrpoint: [{ x: 24.5, y: 49.6 }],
		arrpointtuple: [[24.5, 49.6]],
		mtxreal: [[1.048596, 2.5], [-3.25, 4]],
		arrreal: [1.048596],
		arrsmallint: [10],
		arrtext: ['TEXT STRING'],
		arrtime: ['13:59:28'],
		arrtimestamp: [new Date('2025-03-12 01:32:41.623')],
		arrtimestampTz: [new Date('2025-03-12 01:32:41.623+00')],
		arrtimestampstr: ['2025-03-12 01:32:41.623'],
		arrtimestampTzstr: null,
		arruuid: ['b77c9eef-8e28-4654-88a1-7221b46d2a1c'],
		arrvarchar: ['C4-'],
	};

	await db.insert(allTypesTable).values(testData);

	const queryRes = await (<any> db).session.arrays(db.select().from(allTypesTable).getSQL()).then((
		e: unknown[][],
	) =>
		normalizeDataWithDbCodecs({
			db,
			columns: getColumns(allTypesTable),
			data: e,
			mode: 'query',
		})[0]
	);

	const { relationRes, rootRes } = await db.execute<Record<string, unknown>>(db.query.allTypesTable.findFirst({
		with: {
			self: true,
		},
	})).then((e) => {
		const { self: relationRaw, ...rootRaw } = e[0]!;

		return {
			relationRes: normalizeDataWithDbCodecs({
				db,
				columns: getColumns(allTypesTable),
				data: relationRaw as any,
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

	expect(queryRes).toStrictEqual(testData);
	expect(relationRes).toStrictEqual(testData);
	expect(rootRes).toStrictEqual(testData);

	// ---- numbers ----
	expect(
		await unionAll(
			db.select({
				'int ∪ int': allTypesTable.int.as('int ∪ int'),
				'int ∪ smallint': allTypesTable.int.as('int ∪ smallint'),
				'int ∪ double': allTypesTable.int.as('int ∪ double'),
				'int ∪ real': allTypesTable.int.as('int ∪ real'),
				'int ∪ smallserial': allTypesTable.int.as('int ∪ smallserial'),
				'int ∪ serial': allTypesTable.int.as('int ∪ serial'),
				'int ∪ bigserialnum': allTypesTable.int.as('int ∪ bigserialnum'),
				'int ∪ bigintnum': allTypesTable.int.as('int ∪ bigintnum'),
				'int ∪ numericnum': allTypesTable.int.as('int ∪ numericnum'),
				'smallint ∪ int': allTypesTable.smallint.as('smallint ∪ int'),
				'smallint ∪ smallint': allTypesTable.smallint.as('smallint ∪ smallint'),
				'smallint ∪ double': allTypesTable.smallint.as('smallint ∪ double'),
				'smallint ∪ real': allTypesTable.smallint.as('smallint ∪ real'),
				'smallint ∪ smallserial': allTypesTable.smallint.as('smallint ∪ smallserial'),
				'smallint ∪ serial': allTypesTable.smallint.as('smallint ∪ serial'),
				'smallint ∪ bigserialnum': allTypesTable.smallint.as('smallint ∪ bigserialnum'),
				'smallint ∪ bigintnum': allTypesTable.smallint.as('smallint ∪ bigintnum'),
				'smallint ∪ numericnum': allTypesTable.smallint.as('smallint ∪ numericnum'),
				'double ∪ int': allTypesTable.double.as('double ∪ int'),
				'double ∪ smallint': allTypesTable.double.as('double ∪ smallint'),
				'double ∪ double': allTypesTable.double.as('double ∪ double'),
				'double ∪ real': allTypesTable.double.as('double ∪ real'),
				'double ∪ smallserial': allTypesTable.double.as('double ∪ smallserial'),
				'double ∪ serial': allTypesTable.double.as('double ∪ serial'),
				'double ∪ bigserialnum': allTypesTable.double.as('double ∪ bigserialnum'),
				'double ∪ bigintnum': allTypesTable.double.as('double ∪ bigintnum'),
				'double ∪ numericnum': allTypesTable.double.as('double ∪ numericnum'),
				'real ∪ int': allTypesTable.real.as('real ∪ int'),
				'real ∪ smallint': allTypesTable.real.as('real ∪ smallint'),
				'real ∪ double': allTypesTable.real.as('real ∪ double'),
				'real ∪ real': allTypesTable.real.as('real ∪ real'),
				'real ∪ smallserial': allTypesTable.real.as('real ∪ smallserial'),
				'real ∪ serial': allTypesTable.real.as('real ∪ serial'),
				'smallserial ∪ int': allTypesTable.smallserial.as('smallserial ∪ int'),
				'smallserial ∪ smallint': allTypesTable.smallserial.as('smallserial ∪ smallint'),
				'smallserial ∪ double': allTypesTable.smallserial.as('smallserial ∪ double'),
				'smallserial ∪ real': allTypesTable.smallserial.as('smallserial ∪ real'),
				'smallserial ∪ smallserial': allTypesTable.smallserial.as('smallserial ∪ smallserial'),
				'smallserial ∪ serial': allTypesTable.smallserial.as('smallserial ∪ serial'),
				'smallserial ∪ bigserialnum': allTypesTable.smallserial.as('smallserial ∪ bigserialnum'),
				'smallserial ∪ bigintnum': allTypesTable.smallserial.as('smallserial ∪ bigintnum'),
				'smallserial ∪ numericnum': allTypesTable.smallserial.as('smallserial ∪ numericnum'),
				'serial ∪ int': allTypesTable.serial.as('serial ∪ int'),
				'serial ∪ smallint': allTypesTable.serial.as('serial ∪ smallint'),
				'serial ∪ double': allTypesTable.serial.as('serial ∪ double'),
				'serial ∪ real': allTypesTable.serial.as('serial ∪ real'),
				'serial ∪ smallserial': allTypesTable.serial.as('serial ∪ smallserial'),
				'serial ∪ serial': allTypesTable.serial.as('serial ∪ serial'),
				'serial ∪ bigserialnum': allTypesTable.serial.as('serial ∪ bigserialnum'),
				'serial ∪ bigintnum': allTypesTable.serial.as('serial ∪ bigintnum'),
				'serial ∪ numericnum': allTypesTable.serial.as('serial ∪ numericnum'),
				'bigserialnum ∪ int': allTypesTable.bigserialnum.as('bigserialnum ∪ int'),
				'bigserialnum ∪ smallint': allTypesTable.bigserialnum.as('bigserialnum ∪ smallint'),
				'bigserialnum ∪ double': allTypesTable.bigserialnum.as('bigserialnum ∪ double'),
				'bigserialnum ∪ smallserial': allTypesTable.bigserialnum.as('bigserialnum ∪ smallserial'),
				'bigserialnum ∪ serial': allTypesTable.bigserialnum.as('bigserialnum ∪ serial'),
				'bigserialnum ∪ bigserialnum': allTypesTable.bigserialnum.as('bigserialnum ∪ bigserialnum'),
				'bigserialnum ∪ bigintnum': allTypesTable.bigserialnum.as('bigserialnum ∪ bigintnum'),
				'bigserialnum ∪ numericnum': allTypesTable.bigserialnum.as('bigserialnum ∪ numericnum'),
				'bigintnum ∪ int': allTypesTable.bigintnum.as('bigintnum ∪ int'),
				'bigintnum ∪ smallint': allTypesTable.bigintnum.as('bigintnum ∪ smallint'),
				'bigintnum ∪ double': allTypesTable.bigintnum.as('bigintnum ∪ double'),
				'bigintnum ∪ smallserial': allTypesTable.bigintnum.as('bigintnum ∪ smallserial'),
				'bigintnum ∪ serial': allTypesTable.bigintnum.as('bigintnum ∪ serial'),
				'bigintnum ∪ bigserialnum': allTypesTable.bigintnum.as('bigintnum ∪ bigserialnum'),
				'bigintnum ∪ bigintnum': allTypesTable.bigintnum.as('bigintnum ∪ bigintnum'),
				'bigintnum ∪ numericnum': allTypesTable.bigintnum.as('bigintnum ∪ numericnum'),
				'numericnum ∪ int': allTypesTable.numericnum.as('numericnum ∪ int'),
				'numericnum ∪ smallint': allTypesTable.numericnum.as('numericnum ∪ smallint'),
				'numericnum ∪ double': allTypesTable.numericnum.as('numericnum ∪ double'),
				'numericnum ∪ smallserial': allTypesTable.numericnum.as('numericnum ∪ smallserial'),
				'numericnum ∪ serial': allTypesTable.numericnum.as('numericnum ∪ serial'),
				'numericnum ∪ bigserialnum': allTypesTable.numericnum.as('numericnum ∪ bigserialnum'),
				'numericnum ∪ bigintnum': allTypesTable.numericnum.as('numericnum ∪ bigintnum'),
				'numericnum ∪ numericnum': allTypesTable.numericnum.as('numericnum ∪ numericnum'),
			}).from(allTypesTable),
			db.select({
				'int ∪ int': allTypesTable.int.as('int ∪ int'),
				'int ∪ smallint': allTypesTable.smallint.as('int ∪ smallint'),
				'int ∪ double': allTypesTable.double.as('int ∪ double'),
				'int ∪ real': allTypesTable.real.as('int ∪ real'),
				'int ∪ smallserial': allTypesTable.smallserial.as('int ∪ smallserial'),
				'int ∪ serial': allTypesTable.serial.as('int ∪ serial'),
				'int ∪ bigserialnum': allTypesTable.bigserialnum.as('int ∪ bigserialnum'),
				'int ∪ bigintnum': allTypesTable.bigintnum.as('int ∪ bigintnum'),
				'int ∪ numericnum': allTypesTable.numericnum.as('int ∪ numericnum'),
				'smallint ∪ int': allTypesTable.int.as('smallint ∪ int'),
				'smallint ∪ smallint': allTypesTable.smallint.as('smallint ∪ smallint'),
				'smallint ∪ double': allTypesTable.double.as('smallint ∪ double'),
				'smallint ∪ real': allTypesTable.real.as('smallint ∪ real'),
				'smallint ∪ smallserial': allTypesTable.smallserial.as('smallint ∪ smallserial'),
				'smallint ∪ serial': allTypesTable.serial.as('smallint ∪ serial'),
				'smallint ∪ bigserialnum': allTypesTable.bigserialnum.as('smallint ∪ bigserialnum'),
				'smallint ∪ bigintnum': allTypesTable.bigintnum.as('smallint ∪ bigintnum'),
				'smallint ∪ numericnum': allTypesTable.numericnum.as('smallint ∪ numericnum'),
				'double ∪ int': allTypesTable.int.as('double ∪ int'),
				'double ∪ smallint': allTypesTable.smallint.as('double ∪ smallint'),
				'double ∪ double': allTypesTable.double.as('double ∪ double'),
				'double ∪ real': allTypesTable.real.as('double ∪ real'),
				'double ∪ smallserial': allTypesTable.smallserial.as('double ∪ smallserial'),
				'double ∪ serial': allTypesTable.serial.as('double ∪ serial'),
				'double ∪ bigserialnum': allTypesTable.bigserialnum.as('double ∪ bigserialnum'),
				'double ∪ bigintnum': allTypesTable.bigintnum.as('double ∪ bigintnum'),
				'double ∪ numericnum': allTypesTable.numericnum.as('double ∪ numericnum'),
				'real ∪ int': allTypesTable.int.as('real ∪ int'),
				'real ∪ smallint': allTypesTable.smallint.as('real ∪ smallint'),
				'real ∪ double': allTypesTable.double.as('real ∪ double'),
				'real ∪ real': allTypesTable.real.as('real ∪ real'),
				'real ∪ smallserial': allTypesTable.smallserial.as('real ∪ smallserial'),
				'real ∪ serial': allTypesTable.serial.as('real ∪ serial'),
				'smallserial ∪ int': allTypesTable.int.as('smallserial ∪ int'),
				'smallserial ∪ smallint': allTypesTable.smallint.as('smallserial ∪ smallint'),
				'smallserial ∪ double': allTypesTable.double.as('smallserial ∪ double'),
				'smallserial ∪ real': allTypesTable.real.as('smallserial ∪ real'),
				'smallserial ∪ smallserial': allTypesTable.smallserial.as('smallserial ∪ smallserial'),
				'smallserial ∪ serial': allTypesTable.serial.as('smallserial ∪ serial'),
				'smallserial ∪ bigserialnum': allTypesTable.bigserialnum.as('smallserial ∪ bigserialnum'),
				'smallserial ∪ bigintnum': allTypesTable.bigintnum.as('smallserial ∪ bigintnum'),
				'smallserial ∪ numericnum': allTypesTable.numericnum.as('smallserial ∪ numericnum'),
				'serial ∪ int': allTypesTable.int.as('serial ∪ int'),
				'serial ∪ smallint': allTypesTable.smallint.as('serial ∪ smallint'),
				'serial ∪ double': allTypesTable.double.as('serial ∪ double'),
				'serial ∪ real': allTypesTable.real.as('serial ∪ real'),
				'serial ∪ smallserial': allTypesTable.smallserial.as('serial ∪ smallserial'),
				'serial ∪ serial': allTypesTable.serial.as('serial ∪ serial'),
				'serial ∪ bigserialnum': allTypesTable.bigserialnum.as('serial ∪ bigserialnum'),
				'serial ∪ bigintnum': allTypesTable.bigintnum.as('serial ∪ bigintnum'),
				'serial ∪ numericnum': allTypesTable.numericnum.as('serial ∪ numericnum'),
				'bigserialnum ∪ int': allTypesTable.int.as('bigserialnum ∪ int'),
				'bigserialnum ∪ smallint': allTypesTable.smallint.as('bigserialnum ∪ smallint'),
				'bigserialnum ∪ double': allTypesTable.double.as('bigserialnum ∪ double'),
				'bigserialnum ∪ smallserial': allTypesTable.smallserial.as('bigserialnum ∪ smallserial'),
				'bigserialnum ∪ serial': allTypesTable.serial.as('bigserialnum ∪ serial'),
				'bigserialnum ∪ bigserialnum': allTypesTable.bigserialnum.as('bigserialnum ∪ bigserialnum'),
				'bigserialnum ∪ bigintnum': allTypesTable.bigintnum.as('bigserialnum ∪ bigintnum'),
				'bigserialnum ∪ numericnum': allTypesTable.numericnum.as('bigserialnum ∪ numericnum'),
				'bigintnum ∪ int': allTypesTable.int.as('bigintnum ∪ int'),
				'bigintnum ∪ smallint': allTypesTable.smallint.as('bigintnum ∪ smallint'),
				'bigintnum ∪ double': allTypesTable.double.as('bigintnum ∪ double'),
				'bigintnum ∪ smallserial': allTypesTable.smallserial.as('bigintnum ∪ smallserial'),
				'bigintnum ∪ serial': allTypesTable.serial.as('bigintnum ∪ serial'),
				'bigintnum ∪ bigserialnum': allTypesTable.bigserialnum.as('bigintnum ∪ bigserialnum'),
				'bigintnum ∪ bigintnum': allTypesTable.bigintnum.as('bigintnum ∪ bigintnum'),
				'bigintnum ∪ numericnum': allTypesTable.numericnum.as('bigintnum ∪ numericnum'),
				'numericnum ∪ int': allTypesTable.int.as('numericnum ∪ int'),
				'numericnum ∪ smallint': allTypesTable.smallint.as('numericnum ∪ smallint'),
				'numericnum ∪ double': allTypesTable.double.as('numericnum ∪ double'),
				'numericnum ∪ smallserial': allTypesTable.smallserial.as('numericnum ∪ smallserial'),
				'numericnum ∪ serial': allTypesTable.serial.as('numericnum ∪ serial'),
				'numericnum ∪ bigserialnum': allTypesTable.bigserialnum.as('numericnum ∪ bigserialnum'),
				'numericnum ∪ bigintnum': allTypesTable.bigintnum.as('numericnum ∪ bigintnum'),
				'numericnum ∪ numericnum': allTypesTable.numericnum.as('numericnum ∪ numericnum'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'int ∪ int': 621,
			'int ∪ smallint': 621,
			'int ∪ double': 621,
			'int ∪ real': 621,
			'int ∪ smallserial': 621,
			'int ∪ serial': 621,
			'int ∪ bigserialnum': 621,
			'int ∪ bigintnum': 621,
			'int ∪ numericnum': 621,
			'smallint ∪ int': 10,
			'smallint ∪ smallint': 10,
			'smallint ∪ double': 10,
			'smallint ∪ real': 10,
			'smallint ∪ smallserial': 10,
			'smallint ∪ serial': 10,
			'smallint ∪ bigserialnum': 10,
			'smallint ∪ bigintnum': 10,
			'smallint ∪ numericnum': 10,
			'double ∪ int': 15.35325689124218,
			'double ∪ smallint': 15.35325689124218,
			'double ∪ double': 15.35325689124218,
			'double ∪ real': 15.35325689124218,
			'double ∪ smallserial': 15.35325689124218,
			'double ∪ serial': 15.35325689124218,
			'double ∪ bigserialnum': 15.35325689124218,
			'double ∪ bigintnum': 15.35325689124218,
			'double ∪ numericnum': 15.35325689124218,
			'real ∪ int': 1.048596,
			'real ∪ smallint': 1.048596,
			'real ∪ double': 1.0485960245132446,
			'real ∪ real': 1.048596,
			'real ∪ smallserial': 1.048596,
			'real ∪ serial': 1.048596,
			'smallserial ∪ int': 15,
			'smallserial ∪ smallint': 15,
			'smallserial ∪ double': 15,
			'smallserial ∪ real': 15,
			'smallserial ∪ smallserial': 15,
			'smallserial ∪ serial': 15,
			'smallserial ∪ bigserialnum': 15,
			'smallserial ∪ bigintnum': 15,
			'smallserial ∪ numericnum': 15,
			'serial ∪ int': 1,
			'serial ∪ smallint': 1,
			'serial ∪ double': 1,
			'serial ∪ real': 1,
			'serial ∪ smallserial': 1,
			'serial ∪ serial': 1,
			'serial ∪ bigserialnum': 1,
			'serial ∪ bigintnum': 1,
			'serial ∪ numericnum': 1,
			'bigserialnum ∪ int': 9007199254740991,
			'bigserialnum ∪ smallint': 9007199254740991,
			'bigserialnum ∪ double': 9007199254740991,
			'bigserialnum ∪ smallserial': 9007199254740991,
			'bigserialnum ∪ serial': 9007199254740991,
			'bigserialnum ∪ bigserialnum': 9007199254740991,
			'bigserialnum ∪ bigintnum': 9007199254740991,
			'bigserialnum ∪ numericnum': 9007199254740991,
			'bigintnum ∪ int': 9007199254740991,
			'bigintnum ∪ smallint': 9007199254740991,
			'bigintnum ∪ double': 9007199254740991,
			'bigintnum ∪ smallserial': 9007199254740991,
			'bigintnum ∪ serial': 9007199254740991,
			'bigintnum ∪ bigserialnum': 9007199254740991,
			'bigintnum ∪ bigintnum': 9007199254740991,
			'bigintnum ∪ numericnum': 9007199254740991,
			'numericnum ∪ int': 9007199254740991,
			'numericnum ∪ smallint': 9007199254740991,
			'numericnum ∪ double': 9007199254740991,
			'numericnum ∪ smallserial': 9007199254740991,
			'numericnum ∪ serial': 9007199254740991,
			'numericnum ∪ bigserialnum': 9007199254740991,
			'numericnum ∪ bigintnum': 9007199254740991,
			'numericnum ∪ numericnum': 9007199254740991,
		},
		{
			'int ∪ int': 621,
			'int ∪ smallint': 10,
			'int ∪ double': 15.35325689124218,
			'int ∪ real': 1.048596,
			'int ∪ smallserial': 15,
			'int ∪ serial': 1,
			'int ∪ bigserialnum': 9007199254740991,
			'int ∪ bigintnum': 9007199254740991,
			'int ∪ numericnum': 9007199254740991,
			'smallint ∪ int': 621,
			'smallint ∪ smallint': 10,
			'smallint ∪ double': 15.35325689124218,
			'smallint ∪ real': 1.048596,
			'smallint ∪ smallserial': 15,
			'smallint ∪ serial': 1,
			'smallint ∪ bigserialnum': 9007199254740991,
			'smallint ∪ bigintnum': 9007199254740991,
			'smallint ∪ numericnum': 9007199254740991,
			'double ∪ int': 621,
			'double ∪ smallint': 10,
			'double ∪ double': 15.35325689124218,
			'double ∪ real': 1.0485960245132446,
			'double ∪ smallserial': 15,
			'double ∪ serial': 1,
			'double ∪ bigserialnum': 9007199254740991,
			'double ∪ bigintnum': 9007199254740991,
			'double ∪ numericnum': 9007199254740991,
			'real ∪ int': 621,
			'real ∪ smallint': 10,
			'real ∪ double': 15.35325689124218,
			'real ∪ real': 1.048596,
			'real ∪ smallserial': 15,
			'real ∪ serial': 1,
			'smallserial ∪ int': 621,
			'smallserial ∪ smallint': 10,
			'smallserial ∪ double': 15.35325689124218,
			'smallserial ∪ real': 1.048596,
			'smallserial ∪ smallserial': 15,
			'smallserial ∪ serial': 1,
			'smallserial ∪ bigserialnum': 9007199254740991,
			'smallserial ∪ bigintnum': 9007199254740991,
			'smallserial ∪ numericnum': 9007199254740991,
			'serial ∪ int': 621,
			'serial ∪ smallint': 10,
			'serial ∪ double': 15.35325689124218,
			'serial ∪ real': 1.048596,
			'serial ∪ smallserial': 15,
			'serial ∪ serial': 1,
			'serial ∪ bigserialnum': 9007199254740991,
			'serial ∪ bigintnum': 9007199254740991,
			'serial ∪ numericnum': 9007199254740991,
			'bigserialnum ∪ int': 621,
			'bigserialnum ∪ smallint': 10,
			'bigserialnum ∪ double': 15.35325689124218,
			'bigserialnum ∪ smallserial': 15,
			'bigserialnum ∪ serial': 1,
			'bigserialnum ∪ bigserialnum': 9007199254740991,
			'bigserialnum ∪ bigintnum': 9007199254740991,
			'bigserialnum ∪ numericnum': 9007199254740991,
			'bigintnum ∪ int': 621,
			'bigintnum ∪ smallint': 10,
			'bigintnum ∪ double': 15.35325689124218,
			'bigintnum ∪ smallserial': 15,
			'bigintnum ∪ serial': 1,
			'bigintnum ∪ bigserialnum': 9007199254740991,
			'bigintnum ∪ bigintnum': 9007199254740991,
			'bigintnum ∪ numericnum': 9007199254740991,
			'numericnum ∪ int': 621,
			'numericnum ∪ smallint': 10,
			'numericnum ∪ double': 15.35325689124218,
			'numericnum ∪ smallserial': 15,
			'numericnum ∪ serial': 1,
			'numericnum ∪ bigserialnum': 9007199254740991,
			'numericnum ∪ bigintnum': 9007199254740991,
			'numericnum ∪ numericnum': 9007199254740991,
		},
	]));

	// ---- bigint ----
	expect(
		await unionAll(
			db.select({
				'bigint ∪ bigint': allTypesTable.bigint.as('bigint ∪ bigint'),
				'bigint ∪ bigserial': allTypesTable.bigint.as('bigint ∪ bigserial'),
				'bigint ∪ numericbig': allTypesTable.bigint.as('bigint ∪ numericbig'),
				'bigserial ∪ bigint': allTypesTable.bigserial.as('bigserial ∪ bigint'),
				'bigserial ∪ bigserial': allTypesTable.bigserial.as('bigserial ∪ bigserial'),
				'bigserial ∪ numericbig': allTypesTable.bigserial.as('bigserial ∪ numericbig'),
				'numericbig ∪ bigint': allTypesTable.numericbig.as('numericbig ∪ bigint'),
				'numericbig ∪ bigserial': allTypesTable.numericbig.as('numericbig ∪ bigserial'),
				'numericbig ∪ numericbig': allTypesTable.numericbig.as('numericbig ∪ numericbig'),
			}).from(allTypesTable),
			db.select({
				'bigint ∪ bigint': allTypesTable.bigint.as('bigint ∪ bigint'),
				'bigint ∪ bigserial': allTypesTable.bigserial.as('bigint ∪ bigserial'),
				'bigint ∪ numericbig': allTypesTable.numericbig.as('bigint ∪ numericbig'),
				'bigserial ∪ bigint': allTypesTable.bigint.as('bigserial ∪ bigint'),
				'bigserial ∪ bigserial': allTypesTable.bigserial.as('bigserial ∪ bigserial'),
				'bigserial ∪ numericbig': allTypesTable.numericbig.as('bigserial ∪ numericbig'),
				'numericbig ∪ bigint': allTypesTable.bigint.as('numericbig ∪ bigint'),
				'numericbig ∪ bigserial': allTypesTable.bigserial.as('numericbig ∪ bigserial'),
				'numericbig ∪ numericbig': allTypesTable.numericbig.as('numericbig ∪ numericbig'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'bigint ∪ bigint': 5044565289845416380n,
			'bigint ∪ bigserial': 5044565289845416380n,
			'bigint ∪ numericbig': 5044565289845416380n,
			'bigserial ∪ bigint': 5044565289845416380n,
			'bigserial ∪ bigserial': 5044565289845416380n,
			'bigserial ∪ numericbig': 5044565289845416380n,
			'numericbig ∪ bigint': 5044565289845416380n,
			'numericbig ∪ bigserial': 5044565289845416380n,
			'numericbig ∪ numericbig': 5044565289845416380n,
		},
		{
			'bigint ∪ bigint': 5044565289845416380n,
			'bigint ∪ bigserial': 5044565289845416380n,
			'bigint ∪ numericbig': 5044565289845416380n,
			'bigserial ∪ bigint': 5044565289845416380n,
			'bigserial ∪ bigserial': 5044565289845416380n,
			'bigserial ∪ numericbig': 5044565289845416380n,
			'numericbig ∪ bigint': 5044565289845416380n,
			'numericbig ∪ bigserial': 5044565289845416380n,
			'numericbig ∪ numericbig': 5044565289845416380n,
		},
	]));

	// ---- text ----
	expect(
		await unionAll(
			db.select({
				'varchar ∪ varchar': allTypesTable.varchar.as('varchar ∪ varchar'),
				'varchar ∪ text': allTypesTable.varchar.as('varchar ∪ text'),
				'text ∪ varchar': allTypesTable.text.as('text ∪ varchar'),
				'text ∪ text': allTypesTable.text.as('text ∪ text'),
			}).from(allTypesTable),
			db.select({
				'varchar ∪ varchar': allTypesTable.varchar.as('varchar ∪ varchar'),
				'varchar ∪ text': allTypesTable.text.as('varchar ∪ text'),
				'text ∪ varchar': allTypesTable.varchar.as('text ∪ varchar'),
				'text ∪ text': allTypesTable.text.as('text ∪ text'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'varchar ∪ varchar': 'C4-',
			'varchar ∪ text': 'C4-',
			'text ∪ varchar': 'TEXT STRING',
			'text ∪ text': 'TEXT STRING',
		},
		{
			'varchar ∪ varchar': 'C4-',
			'varchar ∪ text': 'TEXT STRING',
			'text ∪ varchar': 'C4-',
			'text ∪ text': 'TEXT STRING',
		},
	]));

	// ---- numstr ----
	expect(
		await unionAll(
			db.select({
				'bigintstr ∪ bigintstr': allTypesTable.bigintstr.as('bigintstr ∪ bigintstr'),
				'bigintstr ∪ numeric': allTypesTable.bigintstr.as('bigintstr ∪ numeric'),
				'numeric ∪ bigintstr': allTypesTable.numeric.as('numeric ∪ bigintstr'),
				'numeric ∪ numeric': allTypesTable.numeric.as('numeric ∪ numeric'),
			}).from(allTypesTable),
			db.select({
				'bigintstr ∪ bigintstr': allTypesTable.bigintstr.as('bigintstr ∪ bigintstr'),
				'bigintstr ∪ numeric': allTypesTable.numeric.as('bigintstr ∪ numeric'),
				'numeric ∪ bigintstr': allTypesTable.bigintstr.as('numeric ∪ bigintstr'),
				'numeric ∪ numeric': allTypesTable.numeric.as('numeric ∪ numeric'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'bigintstr ∪ bigintstr': '5044565289845416380',
			'bigintstr ∪ numeric': '5044565289845416380',
			'numeric ∪ bigintstr': '5044565289845416380',
			'numeric ∪ numeric': '5044565289845416380',
		},
		{
			'bigintstr ∪ bigintstr': '5044565289845416380',
			'bigintstr ∪ numeric': '5044565289845416380',
			'numeric ∪ bigintstr': '5044565289845416380',
			'numeric ∪ numeric': '5044565289845416380',
		},
	]));

	// ---- date ----
	expect(
		await unionAll(
			db.select({
				'date ∪ date': allTypesTable.date.as('date ∪ date'),
				'date ∪ timestamp': allTypesTable.date.as('date ∪ timestamp'),
				'date ∪ timestampTz': allTypesTable.date.as('date ∪ timestampTz'),
				'timestamp ∪ date': allTypesTable.timestamp.as('timestamp ∪ date'),
				'timestamp ∪ timestamp': allTypesTable.timestamp.as('timestamp ∪ timestamp'),
				'timestamp ∪ timestampTz': allTypesTable.timestamp.as('timestamp ∪ timestampTz'),
				'timestampTz ∪ date': allTypesTable.timestampTz.as('timestampTz ∪ date'),
				'timestampTz ∪ timestamp': allTypesTable.timestampTz.as('timestampTz ∪ timestamp'),
				'timestampTz ∪ timestampTz': allTypesTable.timestampTz.as('timestampTz ∪ timestampTz'),
			}).from(allTypesTable),
			db.select({
				'date ∪ date': allTypesTable.date.as('date ∪ date'),
				'date ∪ timestamp': allTypesTable.timestamp.as('date ∪ timestamp'),
				'date ∪ timestampTz': allTypesTable.timestampTz.as('date ∪ timestampTz'),
				'timestamp ∪ date': allTypesTable.date.as('timestamp ∪ date'),
				'timestamp ∪ timestamp': allTypesTable.timestamp.as('timestamp ∪ timestamp'),
				'timestamp ∪ timestampTz': allTypesTable.timestampTz.as('timestamp ∪ timestampTz'),
				'timestampTz ∪ date': allTypesTable.date.as('timestampTz ∪ date'),
				'timestampTz ∪ timestamp': allTypesTable.timestamp.as('timestampTz ∪ timestamp'),
				'timestampTz ∪ timestampTz': allTypesTable.timestampTz.as('timestampTz ∪ timestampTz'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'date ∪ date': new Date('2025-03-12'),
			'date ∪ timestamp': new Date('2025-03-12'),
			'date ∪ timestampTz': new Date('2025-03-12'),
			'timestamp ∪ date': new Date('2025-03-12 01:32:41.623'),
			'timestamp ∪ timestamp': new Date('2025-03-12 01:32:41.623'),
			'timestamp ∪ timestampTz': new Date('2025-03-12 01:32:41.623'),
			'timestampTz ∪ date': new Date('2025-03-12 01:32:41.623+00'),
			'timestampTz ∪ timestamp': new Date('2025-03-12 01:32:41.623+00'),
			'timestampTz ∪ timestampTz': new Date('2025-03-12 01:32:41.623+00'),
		},
		{
			'date ∪ date': new Date('2025-03-12'),
			'date ∪ timestamp': new Date('2025-03-12 01:32:41.623'),
			'date ∪ timestampTz': new Date('2025-03-12 01:32:41.623+00'),
			'timestamp ∪ date': new Date('2025-03-12'),
			'timestamp ∪ timestamp': new Date('2025-03-12 01:32:41.623'),
			'timestamp ∪ timestampTz': new Date('2025-03-12 01:32:41.623+00'),
			'timestampTz ∪ date': new Date('2025-03-12'),
			'timestampTz ∪ timestamp': new Date('2025-03-12 01:32:41.623'),
			'timestampTz ∪ timestampTz': new Date('2025-03-12 01:32:41.623+00'),
		},
	]));

	// ---- json ----
	expect(
		await unionAll(
			db.select({
				'json ∪ json': allTypesTable.json.as('json ∪ json'),
				'json ∪ json1': allTypesTable.json.as('json ∪ json1'),
				'json ∪ json3': allTypesTable.json.as('json ∪ json3'),
				'json1 ∪ json': allTypesTable.json1.as('json1 ∪ json'),
				'json1 ∪ json1': allTypesTable.json1.as('json1 ∪ json1'),
				'json1 ∪ json3': allTypesTable.json1.as('json1 ∪ json3'),
				'json3 ∪ json': allTypesTable.json3.as('json3 ∪ json'),
				'json3 ∪ json1': allTypesTable.json3.as('json3 ∪ json1'),
				'json3 ∪ json3': allTypesTable.json3.as('json3 ∪ json3'),
			}).from(allTypesTable),
			db.select({
				'json ∪ json': allTypesTable.json.as('json ∪ json'),
				'json ∪ json1': allTypesTable.json1.as('json ∪ json1'),
				'json ∪ json3': allTypesTable.json3.as('json ∪ json3'),
				'json1 ∪ json': allTypesTable.json.as('json1 ∪ json'),
				'json1 ∪ json1': allTypesTable.json1.as('json1 ∪ json1'),
				'json1 ∪ json3': allTypesTable.json3.as('json1 ∪ json3'),
				'json3 ∪ json': allTypesTable.json.as('json3 ∪ json'),
				'json3 ∪ json1': allTypesTable.json1.as('json3 ∪ json1'),
				'json3 ∪ json3': allTypesTable.json3.as('json3 ∪ json3'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'json ∪ json': { str: 'strval', arr: ['str', 10] },
			'json ∪ json1': { str: 'strval', arr: ['str', 10] },
			'json ∪ json3': { str: 'strval', arr: ['str', 10] },
			'json1 ∪ json': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json1 ∪ json1': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json1 ∪ json3': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json3 ∪ json': '5',
			'json3 ∪ json1': '5',
			'json3 ∪ json3': '5',
		},
		{
			'json ∪ json': { str: 'strval', arr: ['str', 10] },
			'json ∪ json1': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json ∪ json3': '5',
			'json1 ∪ json': { str: 'strval', arr: ['str', 10] },
			'json1 ∪ json1': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json1 ∪ json3': '5',
			'json3 ∪ json': { str: 'strval', arr: ['str', 10] },
			'json3 ∪ json1': [{ key: 'value', num: 7 }, 'v', '11', 5],
			'json3 ∪ json3': '5',
		},
	]));

	// ---- jsonb ----
	expect(
		await unionAll(
			db.select({
				'jsonb ∪ jsonb': allTypesTable.jsonb.as('jsonb ∪ jsonb'),
				'jsonb ∪ jsonb1': allTypesTable.jsonb.as('jsonb ∪ jsonb1'),
				'jsonb ∪ jsonb3': allTypesTable.jsonb.as('jsonb ∪ jsonb3'),
				'jsonb1 ∪ jsonb': allTypesTable.jsonb1.as('jsonb1 ∪ jsonb'),
				'jsonb1 ∪ jsonb1': allTypesTable.jsonb1.as('jsonb1 ∪ jsonb1'),
				'jsonb1 ∪ jsonb3': allTypesTable.jsonb1.as('jsonb1 ∪ jsonb3'),
				'jsonb3 ∪ jsonb': allTypesTable.jsonb3.as('jsonb3 ∪ jsonb'),
				'jsonb3 ∪ jsonb1': allTypesTable.jsonb3.as('jsonb3 ∪ jsonb1'),
				'jsonb3 ∪ jsonb3': allTypesTable.jsonb3.as('jsonb3 ∪ jsonb3'),
			}).from(allTypesTable),
			db.select({
				'jsonb ∪ jsonb': allTypesTable.jsonb.as('jsonb ∪ jsonb'),
				'jsonb ∪ jsonb1': allTypesTable.jsonb1.as('jsonb ∪ jsonb1'),
				'jsonb ∪ jsonb3': allTypesTable.jsonb3.as('jsonb ∪ jsonb3'),
				'jsonb1 ∪ jsonb': allTypesTable.jsonb.as('jsonb1 ∪ jsonb'),
				'jsonb1 ∪ jsonb1': allTypesTable.jsonb1.as('jsonb1 ∪ jsonb1'),
				'jsonb1 ∪ jsonb3': allTypesTable.jsonb3.as('jsonb1 ∪ jsonb3'),
				'jsonb3 ∪ jsonb': allTypesTable.jsonb.as('jsonb3 ∪ jsonb'),
				'jsonb3 ∪ jsonb1': allTypesTable.jsonb1.as('jsonb3 ∪ jsonb1'),
				'jsonb3 ∪ jsonb3': allTypesTable.jsonb3.as('jsonb3 ∪ jsonb3'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'jsonb ∪ jsonb': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb ∪ jsonb1': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb ∪ jsonb3': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb1 ∪ jsonb': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb1 ∪ jsonb1': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb1 ∪ jsonb3': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb3 ∪ jsonb': '7',
			'jsonb3 ∪ jsonb1': '7',
			'jsonb3 ∪ jsonb3': '7',
		},
		{
			'jsonb ∪ jsonb': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb ∪ jsonb1': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb ∪ jsonb3': '7',
			'jsonb1 ∪ jsonb': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb1 ∪ jsonb1': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb1 ∪ jsonb3': '7',
			'jsonb3 ∪ jsonb': { arr: ['strb', 11], str: 'strvalb' },
			'jsonb3 ∪ jsonb1': [{ key: 'value', num: 8 }, 'x', '10', 3],
			'jsonb3 ∪ jsonb3': '7',
		},
	]));

	// ---- self-only ----
	expect(
		await unionAll(
			db.select({
				'char ∪ char': allTypesTable.char.as('char ∪ char'),
				'cidr ∪ cidr': allTypesTable.cidr.as('cidr ∪ cidr'),
				'inet ∪ inet': allTypesTable.inet.as('inet ∪ inet'),
				'macaddr ∪ macaddr': allTypesTable.macaddr.as('macaddr ∪ macaddr'),
				'macaddr8 ∪ macaddr8': allTypesTable.macaddr8.as('macaddr8 ∪ macaddr8'),
				'uuid ∪ uuid': allTypesTable.uuid.as('uuid ∪ uuid'),
				'interval ∪ interval': allTypesTable.interval.as('interval ∪ interval'),
				'time ∪ time': allTypesTable.time.as('time ∪ time'),
				'datestr ∪ datestr': allTypesTable.datestr.as('datestr ∪ datestr'),
				'timestampstr ∪ timestampstr': allTypesTable.timestampstr.as('timestampstr ∪ timestampstr'),
				'timestampTzstr ∪ timestampTzstr': allTypesTable.timestampTzstr.as('timestampTzstr ∪ timestampTzstr'),
				'bool ∪ bool': allTypesTable.bool.as('bool ∪ bool'),
				'bytea ∪ bytea': allTypesTable.bytea.as('bytea ∪ bytea'),
				'enum ∪ enum': allTypesTable.enum.as('enum ∪ enum'),
				'line ∪ line': allTypesTable.line.as('line ∪ line'),
				'linetuple ∪ linetuple': allTypesTable.linetuple.as('linetuple ∪ linetuple'),
				'point ∪ point': allTypesTable.point.as('point ∪ point'),
				'pointtuple ∪ pointtuple': allTypesTable.pointtuple.as('pointtuple ∪ pointtuple'),
			}).from(allTypesTable),
			db.select({
				'char ∪ char': allTypesTable.char.as('char ∪ char'),
				'cidr ∪ cidr': allTypesTable.cidr.as('cidr ∪ cidr'),
				'inet ∪ inet': allTypesTable.inet.as('inet ∪ inet'),
				'macaddr ∪ macaddr': allTypesTable.macaddr.as('macaddr ∪ macaddr'),
				'macaddr8 ∪ macaddr8': allTypesTable.macaddr8.as('macaddr8 ∪ macaddr8'),
				'uuid ∪ uuid': allTypesTable.uuid.as('uuid ∪ uuid'),
				'interval ∪ interval': allTypesTable.interval.as('interval ∪ interval'),
				'time ∪ time': allTypesTable.time.as('time ∪ time'),
				'datestr ∪ datestr': allTypesTable.datestr.as('datestr ∪ datestr'),
				'timestampstr ∪ timestampstr': allTypesTable.timestampstr.as('timestampstr ∪ timestampstr'),
				'timestampTzstr ∪ timestampTzstr': allTypesTable.timestampTzstr.as('timestampTzstr ∪ timestampTzstr'),
				'bool ∪ bool': allTypesTable.bool.as('bool ∪ bool'),
				'bytea ∪ bytea': allTypesTable.bytea.as('bytea ∪ bytea'),
				'enum ∪ enum': allTypesTable.enum.as('enum ∪ enum'),
				'line ∪ line': allTypesTable.line.as('line ∪ line'),
				'linetuple ∪ linetuple': allTypesTable.linetuple.as('linetuple ∪ linetuple'),
				'point ∪ point': allTypesTable.point.as('point ∪ point'),
				'pointtuple ∪ pointtuple': allTypesTable.pointtuple.as('pointtuple ∪ pointtuple'),
			}).from(allTypesTable),
		),
	).toEqual(expect.arrayContaining([
		{
			'char ∪ char': 'c',
			'cidr ∪ cidr': '2001:4f8:3:ba:2e0:81ff:fe22:d1f1/128',
			'inet ∪ inet': '192.168.0.1/24',
			'macaddr ∪ macaddr': '08:00:2b:01:02:03',
			'macaddr8 ∪ macaddr8': '08:00:2b:01:02:03:04:05',
			'uuid ∪ uuid': 'b77c9eef-8e28-4654-88a1-7221b46d2a1c',
			'interval ∪ interval': '-2 mons',
			'time ∪ time': '13:59:28',
			'datestr ∪ datestr': '2025-03-12',
			'timestampstr ∪ timestampstr': '2025-03-12 01:32:41.623',
			'timestampTzstr ∪ timestampTzstr': null,
			'bool ∪ bool': true,
			'bytea ∪ bytea': Buffer.from('BYTES'),
			'enum ∪ enum': 'enVal1',
			'line ∪ line': { a: 1, b: 2, c: 3 },
			'linetuple ∪ linetuple': [1, 2, 3],
			'point ∪ point': { x: 24.5, y: 49.6 },
			'pointtuple ∪ pointtuple': [24.5, 49.6],
		},
		{
			'char ∪ char': 'c',
			'cidr ∪ cidr': '2001:4f8:3:ba:2e0:81ff:fe22:d1f1/128',
			'inet ∪ inet': '192.168.0.1/24',
			'macaddr ∪ macaddr': '08:00:2b:01:02:03',
			'macaddr8 ∪ macaddr8': '08:00:2b:01:02:03:04:05',
			'uuid ∪ uuid': 'b77c9eef-8e28-4654-88a1-7221b46d2a1c',
			'interval ∪ interval': '-2 mons',
			'time ∪ time': '13:59:28',
			'datestr ∪ datestr': '2025-03-12',
			'timestampstr ∪ timestampstr': '2025-03-12 01:32:41.623',
			'timestampTzstr ∪ timestampTzstr': null,
			'bool ∪ bool': true,
			'bytea ∪ bytea': Buffer.from('BYTES'),
			'enum ∪ enum': 'enVal1',
			'line ∪ line': { a: 1, b: 2, c: 3 },
			'linetuple ∪ linetuple': [1, 2, 3],
			'point ∪ point': { x: 24.5, y: 49.6 },
			'pointtuple ∪ pointtuple': [24.5, 49.6],
		},
	]));

	await assertAllTypesBounds(db, { rqb: true });
	await assertAllTypesTemporalBounds(db, { data: temporalBoundsDataMillis, rqb: true });

	// string-mode `timestamptz` arrays stay `null`s, empty arrays would reach their decoder too
	const emptyArrays = { ...withEmptyArrays(testData), arrtimestampTzstr: null };
	await db.delete(allTypesTable);
	await db.insert(allTypesTable).values(emptyArrays);
	expect(await db.select().from(allTypesTable)).toStrictEqual([emptyArrays]);
	expect(await db.query.allTypesTable.findFirst({ with: { self: true } })).toStrictEqual({
		...emptyArrays,
		self: [emptyArrays],
	});

	await db.$client.close();
});

// https://github.com/drizzle-team/drizzle-orm/issues/6132
// https://github.com/drizzle-team/drizzle-orm/issues/6591
test('all types ~json~', async () => {
	const table = pgTable('all_types_json', {
		id: integer('id').primaryKey(),
		json: json('json'),
		jsonb: jsonb('jsonb'),
		arrjson: json('arrjson').array(),
		arrjsonb: jsonb('arrjsonb').array(),
	});
	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(
		sql`create table ${table} (id integer primary key, json json, jsonb jsonb, arrjson json[], arrjsonb jsonb[])`,
	);

	const { input, output } = jsonRows(['json', 'jsonb'], ['arrjson', 'arrjsonb']);

	await db.insert(table).values(input);

	// json text as the database stores it, read without decoding
	const stored = await db.select({
		id: table.id,
		json: sql<string>`${table.json}::text`,
		jsonb: sql<string>`${table.jsonb}::text`,
		arrjson: sql<string>`array_to_json(${table.arrjson})::text`,
		arrjsonb: sql<string>`array_to_json(${table.arrjsonb})::text`,
	}).from(table).orderBy(table.id);

	expect(await db.select().from(table).orderBy(table.id)).toStrictEqual(output);
	expect(parseStoredJson(stored)).toStrictEqual(output);
});

test('Query error wrapping', async () => {
	let err: any;
	// expect(...).rejects is broken
	await (db.insert(usersTable).values([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]).catch((e) => err = e));
	expect(err).toBeInstanceOf(DrizzleQueryError);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5939
test('Query error params', async () => {
	for (const paramsInErrors of [undefined, false, true]) {
		const paramsDb = drizzle({ client: db.$client, paramsInErrors });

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
		const paramsDb = drizzle({ client: db.$client, paramsInErrors });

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

const dnStaff = pgTable('dn_staff', (t) => ({ userId: t.integer('user_id').primaryKey() }));
const dnPeople = pgTable('dn_people', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
	nick: t.text('nick'),
}));
const dnTicket = pgTable('dn_ticket', (t) => ({
	id: t.integer('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnVStaff = pgTable('dn_vstaff', (t) => ({
	id: t.integer('id').primaryKey(),
	deptId: t.integer('dept_id'),
}));
const dnDept = pgTable('dn_dept', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
}));
const dnEmp = pgTable('dn_emp', (t) => ({
	id: t.integer('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnStaffView = pgView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

const mappersDate = new Date('2026-04-02T00:00:00.000Z');

/** Tables of the `JsonObject` cases, recreated by each test from their definitions */
async function createJsonObjectTables(db: PgAsyncDatabase<any, any>, users: PgTable, posts: PgTable) {
	await db.execute(sql`drop table if exists ${posts}`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id integer primary key, name text not null, bio text, created_at timestamptz not null, meta jsonb)`,
	);
	await db.execute(sql`create table ${posts} (id integer primary key, author_id integer, title text not null)`);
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

async function setupDeepTables(db: PgAsyncDatabase<any, any>) {
	await db.execute(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
	for (const t of [dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp]) {
		await db.execute(sql`DROP TABLE IF EXISTS ${t}`);
	}
	await db.execute(sql`CREATE TABLE ${dnStaff} (user_id INTEGER PRIMARY KEY)`);
	await db.execute(sql`CREATE TABLE ${dnPeople} (id INTEGER PRIMARY KEY, name TEXT NOT NULL, nick TEXT)`);
	await db.execute(sql`CREATE TABLE ${dnTicket} (id INTEGER PRIMARY KEY, staff_id INTEGER)`);
	await db.execute(sql`CREATE TABLE ${dnVStaff} (id INTEGER PRIMARY KEY, dept_id INTEGER)`);
	await db.execute(sql`CREATE TABLE ${dnDept} (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`);
	await db.execute(sql`CREATE TABLE ${dnEmp} (id INTEGER PRIMARY KEY, staff_id INTEGER)`);
	await db.execute(sql`CREATE VIEW ${dnStaffView} AS ${getViewConfig(dnStaffView).query}`);
}

async function runDeepNullification(db: PgAsyncDatabase<any, any>) {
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

for (const jit of [false, true]) {
	// https://github.com/drizzle-team/drizzle-orm/issues/5724
	test(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async () => {
		let customCast = false;
		let customMap = false;

		const codecBypass = customType<{
			data: Date;
			driverData: string;
			jsonData: string;
		}>({
			codec: 'timestamptz',
			dataType: () => 'timestamptz(3)',
			forJsonSelect: (identifier, sql, arrayDimensions) => {
				customCast = true;
				return sql`${identifier}::text${arrayDimensions ? sql.raw('[]'.repeat(arrayDimensions)) : undefined}`;
			},
			fromJson: (v) => {
				customMap = true;
				return new Date(v);
			},
			toDriver: (v) => v.toISOString(),
		});

		const users = pgTable('users_823', (t) => ({
			id: t.integer().primaryKey(),
			name: t.text().notNull(),
			createdAt: t.timestamp('created_at').notNull(),
			createdAtStr: t.timestamp('created_at_str', { mode: 'string' }).notNull(),
			arrCreatedAt: t.timestamp('arr_created_at').notNull().array(),
			arrCreatedAtStr: t.timestamp('arr_created_at_str', { mode: 'string' }).notNull().array(),
			cus: codecBypass('custom').notNull(),
			arrCus: codecBypass('arr_custom').notNull().array(),
		}));

		const usersView = pgView('users_823_v').as((qb) =>
			qb.select({
				...getColumns(users),
				max: max(users.createdAt).as('max'),
				maxStr: max(users.createdAtStr).as('max_str'),
				arrMax: max(users.arrCreatedAt).as('arr_max'),
				arrMaxStr: max(users.arrCreatedAtStr).as('arr_max_str'),
				sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
				sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
				sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
					.as('sq_tag'),
			}).from(users).groupBy(users.id)
		);

		const db = drizzle({
			client,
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
			jit,
		});

		await db.execute(sql`CREATE TABLE ${users} (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			created_at TIMESTAMP NOT NULL,
			created_at_str TIMESTAMP NOT NULL,
			arr_created_at TIMESTAMP[] NOT NULL,
			arr_created_at_str TIMESTAMP[] NOT NULL,
			custom TIMESTAMPTZ NOT NULL,
			arr_custom TIMESTAMPTZ[] NOT NULL
		)`);

		await db.execute(
			sql`CREATE VIEW ${usersView} AS SELECT *, max(${users.createdAt}) as max, max(${users.createdAtStr}) as max_str, max(${users.arrCreatedAt}) as arr_max, max(${users.arrCreatedAtStr}) as arr_max_str, (select ${users.createdAt} from ${users}) as sq, (select ${users.createdAt} from ${users}) as sq_aliased, (select ${users.id} from ${users}) as sq_tag FROM ${users} GROUP BY ${users.id}`,
		);

		const exDateStr = '1970-01-16 16:45:46.351';
		const exDate = new Date(exDateStr);

		await db.insert(users).values({
			id: 1,
			name: 'First',
			createdAt: exDate,
			createdAtStr: exDateStr,
			arrCreatedAt: [exDate],
			arrCreatedAtStr: [exDateStr],
			cus: exDate,
			arrCus: [exDate],
		});

		const res = await db.select({
			...getColumns(users),
			max: max(users.createdAt).as('max'),
			maxStr: max(users.createdAtStr).as('max_str'),
			arrMax: max(users.arrCreatedAt).as('arr_max'),
			arrMaxStr: max(users.arrCreatedAtStr).as('arr_max_str'),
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
						arrMax: () => sql`select max(${users.arrCreatedAt}) from ${users}`.mapWith(users.arrCreatedAt),
						arrMaxStr: () => sql`select max(${users.arrCreatedAtStr}) from ${users}`.mapWith(users.arrCreatedAtStr),
					},
				},
			},
			extras: {
				max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
				maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
				arrMax: () => sql`select max(${users.arrCreatedAt}) from ${users}`.mapWith(users.arrCreatedAt),
				arrMaxStr: () => sql`select max(${users.arrCreatedAtStr}) from ${users}`.mapWith(users.arrCreatedAtStr),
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
				arrCreatedAt: [exDate],
				arrCreatedAtStr: [exDateStr],
				max: exDate,
				maxStr: exDateStr,
				arrMax: [exDate],
				arrMaxStr: [exDateStr],
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				cus: exDate,
				arrCus: [exDate],
			},
		]);
		expect(viewRes).toStrictEqual([
			{
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				arrCreatedAt: [exDate],
				arrCreatedAtStr: [exDateStr],
				max: exDate,
				maxStr: exDateStr,
				arrMax: [exDate],
				arrMaxStr: [exDateStr],
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				cus: exDate,
				arrCus: [exDate],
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
				arrCreatedAt: [exDate],
				arrCreatedAtStr: [exDateStr],
				max: exDate,
				maxStr: exDateStr,
				arrMax: [exDate],
				arrMaxStr: [exDateStr],
				cus: exDate,
				arrCus: [exDate],
				self: {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					arrCreatedAt: [exDate],
					arrCreatedAtStr: [exDateStr],
					max: exDate,
					maxStr: exDateStr,
					arrMax: [exDate],
					arrMaxStr: [exDateStr],
					cus: exDate,
					arrCus: [exDate],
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
				arrCreatedAt: [exDate],
				arrCreatedAtStr: [exDateStr],
				max: exDate,
				maxStr: exDateStr,
				arrMax: [exDate],
				arrMaxStr: [exDateStr],
				cus: exDate,
				sq: exDate,
				sqAliased: exDate,
				sqTag: 'tag-1',
				arrCus: [exDate],
				self: {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					arrCreatedAt: [exDate],
					arrCreatedAtStr: [exDateStr],
					max: exDate,
					maxStr: exDateStr,
					arrMax: [exDate],
					arrMaxStr: [exDateStr],
					cus: exDate,
					sq: exDate,
					sqAliased: exDate,
					sqTag: 'tag-1',
					arrCus: [exDate],
				},
			},
		);
	});

	test(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = pgTable('nullify1_users', (t) => ({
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
		const cities = pgTable('nullify2_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = pgTable('nullify2_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify2_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify2_cities`);
		await db.execute(sql`CREATE TABLE nullify2_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL)`);
		await db.execute(
			sql`CREATE TABLE nullify2_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, bio TEXT, city_id INTEGER)`,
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
		const cities = pgTable('nullify3_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
		}));
		const users = pgTable('nullify3_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify3_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify3_cities`);
		await db.execute(sql`CREATE TABLE nullify3_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL)`);
		await db.execute(sql`CREATE TABLE nullify3_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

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
		const cities = pgTable('nullify4_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
			zip: t.text('zip'),
		}));
		const users = pgTable('nullify4_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify4_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify4_cities`);
		await db.execute(
			sql`CREATE TABLE nullify4_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL, state TEXT, zip TEXT)`,
		);
		await db.execute(sql`CREATE TABLE nullify4_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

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
		const cities = pgTable('nullify5_cities', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			state: t.text('state'),
		}));
		const users = pgTable('nullify5_users', (t) => ({
			id: t.serial('id').primaryKey(),
			name: t.text('name').notNull(),
			cityId: t.integer('city_id'),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();

		await db.execute(sql`DROP TABLE IF EXISTS nullify5_users`);
		await db.execute(sql`DROP TABLE IF EXISTS nullify5_cities`);
		await db.execute(sql`CREATE TABLE nullify5_cities (id SERIAL PRIMARY KEY, name TEXT NOT NULL, state TEXT)`);
		await db.execute(sql`CREATE TABLE nullify5_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, city_id INTEGER)`);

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

	test(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = pgTable('jo_kinds_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_kinds_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const customs = pgTable('jo_kinds_custom', { value: customText('value').notNull() });

		await db.execute(sql`drop table if exists ${customs}`);
		await db.execute(sql`create table ${customs} (value text not null)`);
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
		const users = pgTable('jo_joins_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_joins_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
			{ post: { title: 'P1' }, author: { name: 'First' } },
			{ post: { title: 'P2' }, author: { name: 'First' } },
			{ post: { title: 'Orphan' }, author: { name: null } },
			{ post: { title: null }, author: { name: 'Second' } },
		]);
	});

	test(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = pgTable('jo_auto_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_auto_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const users = pgTable('sql_null_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('sql_null_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = pgView('sql_null_view').as((qb) =>
			qb.select({
				id: users.id,
				upper: sql<string>`upper(${users.name})`.as('upper'),
				group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
				object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
			}).from(users)
		);

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await db.execute(sql`drop view if exists ${view}`);
		await createJsonObjectTables(db, users, posts);
		await db.execute(sql`create view ${view} as ${getViewConfig(view).query}`);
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
		const users = pgTable('nest_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('nest_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));
		const view = pgView('nest_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const jsonView = pgView('nest_json_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const deepView = pgView('nest_deep_view').as((qb) => {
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
		await db.execute(sql`drop view if exists ${view}`);
		await db.execute(sql`drop view if exists ${jsonView}`);
		await db.execute(sql`drop view if exists ${deepView}`);
		await createJsonObjectTables(db, users, posts);
		await db.execute(sql`create view ${view} as ${getViewConfig(view).query}`);
		await db.execute(sql`create view ${jsonView} as ${getViewConfig(jsonView).query}`);
		await db.execute(sql`create view ${deepView} as ${getViewConfig(deepView).query}`);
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
		const users = pgTable('jo_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const users = pgTable('jo_with_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_with_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const users = pgTable('jo_joined_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('jo_joined_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const users = pgTable('ja_kinds_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('ja_kinds_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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
		const customs = pgTable('ja_kinds_custom', { value: customText('value').notNull() });

		await db.execute(sql`drop table if exists ${customs}`);
		await db.execute(sql`create table ${customs} (value text not null)`);
		await db.insert(customs).values({ value: 'nick' });

		const customRes = await db.select({
			direct: sql.jsonArray(customs.value),
			mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
		}).from(customs);

		expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
		expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
	});

	test(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async () => {
		const users = pgTable('ja_sq_users', (t) => ({
			id: t.integer('id').primaryKey(),
			name: t.text('name').notNull(),
			bio: t.text('bio'),
			createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
			meta: t.jsonb('meta').$type<{ tags: string[] }>(),
		}));
		const posts = pgTable('ja_sq_posts', (t) => ({
			id: t.integer('id').primaryKey(),
			authorId: t.integer('author_id'),
			title: t.text('title').notNull(),
		}));

		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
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

	test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async () => {
		const db = jit ? drizzle({ client, jit: true }) : defaultDb();
		await setupDeepTables(db);
		await runDeepNullification(db);
	});
}

test('time zones are preserved', async () => {
	const tzTypes = pgTable('tz_types', {
		id: integer('id').primaryKey(),
		timetz: time('timetz', { withTimezone: true }).notNull(),
		arrtimetz: time('arrtimetz', { withTimezone: true }).array().notNull(),
		mtxtimetz: time('mtxtimetz', { withTimezone: true }).array('[][]').notNull(),
		tstz: timestamp('tstz', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
		arrtstz: timestamp('arrtstz', { mode: 'string', withTimezone: true, precision: 6 }).array().notNull(),
		mtxtstz: timestamp('mtxtstz', { mode: 'string', withTimezone: true, precision: 6 }).array('[][]').notNull(),
		tstzdate: timestamp('tstzdate', { mode: 'date', withTimezone: true }).notNull(),
		arrtstzdate: timestamp('arrtstzdate', { mode: 'date', withTimezone: true }).array().notNull(),
	});

	const db = drizzle(process.env['PG_CONNECTION_STRING']!, {
		relations: defineRelations({ tzTypes }, (r) => ({
			tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
		})),
	});

	await db.execute(sql`
		create table "tz_types" (
			"id" integer primary key,
			"timetz" time with time zone not null,
			"arrtimetz" time with time zone[] not null,
			"mtxtimetz" time with time zone[][] not null,
			"tstz" timestamp(6) with time zone not null,
			"arrtstz" timestamp(6) with time zone[] not null,
			"mtxtstz" timestamp(6) with time zone[][] not null,
			"tstzdate" timestamp with time zone not null,
			"arrtstzdate" timestamp with time zone[] not null
		)
	`);

	await db.insert(tzTypes).values({
		id: 1,
		timetz: '12:00:00.5-02',
		arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
		mtxtimetz: [['12:00:00.5-02'], ['23:59:59+05:30']],
		tstz: '2022-01-01 12:00:00.123456+02',
		arrtstz: ['2022-01-01 12:00:00.123456+02', '2022-06-01 00:00:00-05'],
		mtxtstz: [['2022-01-01 12:00:00.123456+02'], ['2022-06-01 00:00:00-05']],
		tstzdate: new Date('2022-01-01T10:00:00.123Z'),
		arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
	});

	// `timestamptz` is stored as UTC and printed in the session time zone (documented behaviour: https://www.postgresql.org/docs/current/datatype-datetime.html#DATATYPE-DATETIME-INPUT-TIME-STAMPS),
	// `timetz` stores and prints the offset it was given (implementation behavior, the docs don't state it)
	const expected = {
		id: 1,
		timetz: '12:00:00.5-02',
		arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
		mtxtimetz: [['12:00:00.5-02'], ['23:59:59+05:30']],
		tstz: '2022-01-01 10:00:00.123456+00',
		arrtstz: ['2022-01-01 10:00:00.123456+00', '2022-06-01 05:00:00+00'],
		mtxtstz: [['2022-01-01 10:00:00.123456+00'], ['2022-06-01 05:00:00+00']],
		tstzdate: new Date('2022-01-01T10:00:00.123Z'),
		arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
	};

	// `bun` decodes `timestamptz` to `Date`s, dropping the offset the server formats in the session's time zone:
	// string-mode `timestamptz`s throw an unsupported column type error. Nested relations are decoded from JSON text,
	// which keeps it
	await expect(db.select().from(tzTypes).execute()).rejects.toThrow(
		'Column type "timestamp with time zone" is not supported with the bun-sql driver',
	);
	const { tstz: _tstz, arrtstz: _arrtstz, mtxtstz: _mtxtstz, ...columns } = getColumns(tzTypes);
	const { tstz: _, arrtstz: __, mtxtstz: ___, ...decodable } = expected;

	expect(await db.select(columns).from(tzTypes)).toStrictEqual([decodable]);
	expect(
		await db.query.tzTypes.findFirst({
			columns: { tstz: false, arrtstz: false, mtxtstz: false },
			with: { self: true },
		}),
	).toStrictEqual({ ...decodable, self: [expected] });
});

test('all types ~codecs~ - non-UTC session', async () => {
	const db = drizzle(process.env['PG_CONNECTION_STRING']!, {
		relations: defineRelations({ ...boundsSchema }, boundsRelations),
	});

	await assertAllTypesTemporalBoundsInSessions(db, { data: temporalBoundsDataMillis, rqb: true });
});

test('time zones are preserved - non-UTC session', async () => {
	const tzTypes = pgTable('tz_types_session', {
		id: integer('id').primaryKey(),
		timetz: time('timetz', { withTimezone: true }).notNull(),
		arrtimetz: time('arrtimetz', { withTimezone: true }).array().notNull(),
		mtxtimetz: time('mtxtimetz', { withTimezone: true }).array('[][]').notNull(),
		tstz: timestamp('tstz', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
		arrtstz: timestamp('arrtstz', { mode: 'string', withTimezone: true, precision: 6 }).array().notNull(),
		mtxtstz: timestamp('mtxtstz', { mode: 'string', withTimezone: true, precision: 6 }).array('[][]').notNull(),
		tstzdate: timestamp('tstzdate', { mode: 'date', withTimezone: true }).notNull(),
		arrtstzdate: timestamp('arrtstzdate', { mode: 'date', withTimezone: true }).array().notNull(),
	});

	const db = drizzle(process.env['PG_CONNECTION_STRING']!, {
		relations: defineRelations({ tzTypes }, (r) => ({
			tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
		})),
	});

	await db.execute(sql`
		create table "tz_types_session" (
			"id" integer primary key,
			"timetz" time with time zone not null,
			"arrtimetz" time with time zone[] not null,
			"mtxtimetz" time with time zone[][] not null,
			"tstz" timestamp(6) with time zone not null,
			"arrtstz" timestamp(6) with time zone[] not null,
			"mtxtstz" timestamp(6) with time zone[][] not null,
			"tstzdate" timestamp with time zone not null,
			"arrtstzdate" timestamp with time zone[] not null
		)
	`);

	// `timetz` output doesn't depend on session time zone, `timestamptz` output does
	const expected = {
		id: 1,
		timetz: '12:00:00.5-02',
		arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
		mtxtimetz: [['12:00:00.5-02'], ['23:59:59+05:30']],
		tstz: '2022-01-01 00:00:00.123456-10',
		arrtstz: ['2022-01-01 00:00:00.123456-10', '2022-05-31 19:00:00-10'],
		mtxtstz: [['2022-01-01 00:00:00.123456-10'], ['2022-05-31 19:00:00-10']],
		tstzdate: new Date('2022-01-01T10:00:00.123Z'),
		arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
	};

	// `set local` keeps the setting within transaction, which also holds the session for pooled drivers
	await db.transaction(async (tx) => {
		await tx.execute(sql`set local time zone '-10'`);

		await tx.insert(tzTypes).values({
			id: 1,
			timetz: '12:00:00.5-02',
			arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
			mtxtimetz: [['12:00:00.5-02'], ['23:59:59+05:30']],
			tstz: '2022-01-01 12:00:00.123456+02',
			arrtstz: ['2022-01-01 12:00:00.123456+02', '2022-06-01 00:00:00-05'],
			mtxtstz: [['2022-01-01 12:00:00.123456+02'], ['2022-06-01 00:00:00-05']],
			tstzdate: new Date('2022-01-01T10:00:00.123Z'),
			arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
		});

		// `bun` decodes `timestamptz` to `Date`s, dropping the offset the server formats in the session's time zone:
		// string-mode `timestamptz`s throw an unsupported column type error. Nested relations are decoded from JSON text,
		// which keeps it
		await expect(tx.select().from(tzTypes).execute()).rejects.toThrow(
			'Column type "timestamp with time zone" is not supported with the bun-sql driver',
		);
		const { tstz: _tstz, arrtstz: _arrtstz, mtxtstz: _mtxtstz, ...columns } = getColumns(tzTypes);
		const { tstz: _, arrtstz: __, mtxtstz: ___, ...decodable } = expected;

		expect(await tx.select(columns).from(tzTypes)).toStrictEqual([decodable]);
		expect(
			await tx.query.tzTypes.findFirst({
				columns: { tstz: false, arrtstz: false, mtxtstz: false },
				with: { self: true },
			}),
		).toStrictEqual({ ...decodable, self: [expected] });
	});
});

describe('transaction config', () => {
	test('transaction with options (set isolationLevel)', async () => {
		const users = pgTable('users_tx_cfg_iso_bun', {
			id: serial('id').primaryKey(),
			balance: integer('balance').notNull(),
		});
		const products = pgTable('products_tx_cfg_iso_bun', {
			id: serial('id').primaryKey(),
			price: integer('price').notNull(),
			stock: integer('stock').notNull(),
		});

		await db.execute(sql`drop table if exists users_tx_cfg_iso_bun, products_tx_cfg_iso_bun`);
		await db.execute(
			sql`create table users_tx_cfg_iso_bun (id serial not null primary key, balance integer not null)`,
		);
		await db.execute(
			sql`create table products_tx_cfg_iso_bun (id serial not null primary key, price integer not null, stock integer not null)`,
		);

		const [user] = await db.insert(users).values({ balance: 100 }).returning();
		const [product] = await db.insert(products).values({ price: 10, stock: 10 }).returning();

		await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_isolation`, 'objects');
			expect(row!['transaction_isolation']).toBe('serializable');

			await tx.update(users).set({ balance: user!.balance - product!.price }).where(eq(users.id, user!.id));
			await tx.update(products).set({ stock: product!.stock - 1 }).where(eq(products.id, product!.id));
		}, { isolationLevel: 'serializable' });

		expect(await db.select().from(users)).toEqual([{ id: 1, balance: 90 }]);

		await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_isolation`, 'objects');
			expect(row!['transaction_isolation']).toBe('repeatable read');
		}, { isolationLevel: 'repeatable read' });

		await db.execute(sql`drop table users_tx_cfg_iso_bun, products_tx_cfg_iso_bun`);
	});

	test('transaction with options (accessMode read only)', async () => {
		const users = pgTable('users_tx_cfg_ro_bun', {
			id: serial('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.execute(sql`drop table if exists users_tx_cfg_ro_bun`);
		await db.execute(sql`create table users_tx_cfg_ro_bun (id serial not null primary key, balance integer not null)`);
		await db.insert(users).values({ balance: 100 });

		let failure: any;
		try {
			await db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 200 });
			}, { accessMode: 'read only' });
		} catch (e) {
			failure = e;
		}
		expect(String(failure?.cause?.message ?? failure?.message)).toContain('read-only transaction');

		const read = await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_read_only`, 'objects');
			expect(row!['transaction_read_only']).toBe('on');
			return tx.select().from(users);
		}, { accessMode: 'read only' });
		expect(read).toEqual([{ id: 1, balance: 100 }]);

		await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_read_only`, 'objects');
			expect(row!['transaction_read_only']).toBe('off');
		}, { accessMode: 'read write' });

		await db.execute(sql`drop table users_tx_cfg_ro_bun`);
	});

	test('transaction with options (deferrable)', async () => {
		const users = pgTable('users_tx_cfg_deferrable_bun', {
			id: serial('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.execute(sql`drop table if exists users_tx_cfg_deferrable_bun`);
		await db.execute(
			sql`create table users_tx_cfg_deferrable_bun (id serial not null primary key, balance integer not null)`,
		);
		await db.insert(users).values({ balance: 100 });

		await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_deferrable`, 'objects');
			expect(row!['transaction_deferrable']).toBe('on');
		}, {
			isolationLevel: 'serializable',
			accessMode: 'read only',
			deferrable: true,
		});

		await db.transaction(async (tx) => {
			const [row] = await tx.execute(sql`show transaction_deferrable`, 'objects');
			expect(row!['transaction_deferrable']).toBe('off');
		}, {
			isolationLevel: 'serializable',
			accessMode: 'read only',
			deferrable: false,
		});

		await db.execute(sql`drop table users_tx_cfg_deferrable_bun`);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/1772
	test('transaction with an empty options object', async () => {
		const users = pgTable('users_tx_cfg_empty_bun', {
			id: serial('id').primaryKey(),
			balance: integer('balance').notNull(),
		});

		await db.execute(sql`drop table if exists users_tx_cfg_empty_bun`);
		await db.execute(
			sql`create table users_tx_cfg_empty_bun (id serial not null primary key, balance integer not null)`,
		);
		await db.insert(users).values({ balance: 100 });

		const read = await db.transaction(async (tx) => tx.select().from(users), {});
		expect(read).toEqual([{ id: 1, balance: 100 }]);

		await db.execute(sql`drop table users_tx_cfg_empty_bun`);
	});
});

describe('transaction snapshot', () => {
	test('isolates the transaction', async () => {
		const peerClient = new BunSQL(process.env['PG_CONNECTION_STRING']!, { max: 1 });
		const peer = { query: (sql: string) => peerClient.unsafe(sql) };
		try {
			await assertSnapshotIsolatesTransaction(db, peer, expect, 'bunsql');
		} finally {
			await peerClient.end();
		}
	});

	test('rejects a malformed id', async () => {
		await assertMalformedSnapshotRejected(db, expect);
	});

	test('does not let the id inject SQL', async () => {
		await assertSnapshotIdNotInjectable(db, expect, 'bunsql');
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/5451
test('issue #5451', async () => {
	try {
		const users = pgTable('users', {
			id: serial().primaryKey(),
			name: text().notNull(),
		});
		const posts = pgTable('posts', {
			id: serial().primaryKey(),
			userId: integer('user_id').notNull(),
			dateCreated: timestamp('date_created', { withTimezone: true }).defaultNow(),
		});

		await db.execute(sql`drop table if exists ${posts}`);
		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`create table ${users} (id serial primary key, name text not null)`);
		await db.execute(
			sql`create table ${posts} (id serial primary key, user_id integer not null references users(id), date_created timestamptz default now())`,
		);

		await db.execute(sql`INSERT INTO ${users}(name) VALUES ('Alex'), ('Andrew')`);
		await db.execute(sql`INSERT INTO ${posts}(user_id) VALUES (1), (2)`);

		// Example 1: Core Query Builder count
		const [userCount] = await db.select({ count: count() }).from(users);

		// Example 2: Core Query Builder select
		const postsList = await db.select({
			id: posts.id,
			userId: posts.userId,
		}).from(posts);

		expect(userCount).toStrictEqual({ count: 2 });
		expect(postsList).toStrictEqual(
			[
				{
					id: 1,
					userId: 1,
				},
				{
					id: 2,
					userId: 2,
				},
			],
		);
	} finally {
		await clear(db);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5062
test('Issue #5062', async () => {
	const workTable = pgTable('work', {
		workno: text('workno').unique().notNull(),
		name: text('name').notNull(),
		updatedAt: timestamp('updated_at', { precision: 3, mode: 'date' })
			.notNull(),
	});
	const workTable2 = pgTable('work2', {
		workno: text('workno').unique().notNull(),
		name: text('name').notNull(),
		updatedAt: timestamp('updated_at', { precision: 3, mode: 'string' })
			.notNull(),
	});

	const db = drizzle({
		connection: process.env['PG_CONNECTION_STRING']!,
		relations: defineRelations({ workTable, workTable2 }),
	});

	await db.execute(sql`CREATE TABLE work (
    workno text NOT NULL UNIQUE,
    name text NOT NULL,
    updated_at timestamp(3) without time zone NOT NULL
);`);
	await db.execute(sql`CREATE TABLE work2 (
    workno text NOT NULL UNIQUE,
    name text NOT NULL,
    updated_at timestamp(3) without time zone NOT NULL
);`);

	const date = '2026-07-01T11:38:42.236Z';
	await db.insert(workTable).values({ workno: '1', name: '1', updatedAt: new Date(date) });
	await db.insert(workTable2).values({ workno: '1', name: '1', updatedAt: date });

	const result = await db.query.workTable.findMany();
	const result2 = await db.query.workTable2.findMany();

	expect(result).toStrictEqual(
		[
			{
				name: '1',
				updatedAt: new Date(date),
				workno: '1',
			},
		],
	);
	expect(result2).toStrictEqual([
		{
			name: '1',
			updatedAt: '2026-07-01 11:38:42.236',
			workno: '1',
		},
	]);

	await db.$client.close();
});

// https://github.com/drizzle-team/drizzle-orm/issues/5090
test('Issue #5090', async () => {
	const table = pgTable('table', {
		id: integer(),
		updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
			.notNull(),
	});

	const db = drizzle({
		connection: process.env['PG_CONNECTION_STRING']!,
	});

	await db.execute(sql`CREATE TABLE "table" (id integer, updated_at timestamp with time zone);`);

	const date = '2025-12-31 04:17:26.222644+00';
	await db.execute(sql`INSERT INTO ${table} VALUES (1, ${date})`);

	// `bun` decodes `timestamptz` to `Date`s, dropping the offset the server formats in the session's time zone
	await expect(db.select().from(table).execute()).rejects.toThrow(
		'Column type "timestamp with time zone" is not supported with the bun-sql driver',
	);

	await db.$client.close();
});

test('Default value priority', async () => {
	const exTbl = pgTable('no_default_override', (t) => ({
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

	await db.execute(sql`DROP TABLE IF EXISTS no_default_override`);
	await db.execute(sql`CREATE TABLE no_default_override (
		id integer primary key,
		def_sql integer default 1,
		def_num integer default 1,
		def_fn integer,
		def_upd_fn integer,
		def_mix1 integer default 1,
		def_mix2 integer,
		def_mix3 integer default 1,
		def_mix4 integer default 1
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

// https://github.com/drizzle-team/drizzle-orm/issues/2279
test('Issue No2279', async () => {
	const corrupt_jsonb_demo = pgTable('corrupt_jsonb_demo', {
		id: serial('id').primaryKey(),
		data: jsonb('data').$type<{ [key: string]: any }>().notNull(),
	});

	await db.execute(sql`CREATE TABLE corrupt_jsonb_demo (id serial primary key, data jsonb not null)`);

	await db.execute(sql`INSERT INTO corrupt_jsonb_demo (data) VALUES ('{"a": 1}');`);

	const [res] = await db.select().from(corrupt_jsonb_demo);
	await db
		.update(corrupt_jsonb_demo)
		.set({
			data: res?.data,
		})
		.where(eq(corrupt_jsonb_demo.id, res!.id));

	const res2 = await db.select().from(corrupt_jsonb_demo);

	expect(res2).toStrictEqual([{ id: 1, data: { a: 1 } }]);
});

describe('raw execute', () => {
	// https://github.com/drizzle-team/drizzle-orm/issues/661
	test('raw db.execute type matches returned data', async () => {
		const table = sql.identifier('raw_execute_types');

		await db.execute<never>(sql`drop table if exists ${table}`);

		// DDL
		const created = await db.execute<never>(
			sql`create table ${table} ("id" integer primary key, "name" text not null)`,
		);
		expectTypeOf(created).toEqualTypeOf<[]>();
		expect([...created]).toStrictEqual([]);

		// `insert` without returning
		const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
		expectTypeOf(inserted).toEqualTypeOf<[]>();
		expect([...inserted]).toStrictEqual([]);

		// Simple select
		const selected = await db.execute<{ id: number; name: string }>(
			sql`select "id", "name" from ${table} order by "id"`,
		);
		expectTypeOf(selected).toEqualTypeOf<{ id: number; name: string }[]>();
		expect([...selected]).toStrictEqual([{ id: 1, name: 'John' }]);

		// Multi-statement
		const multi = await db.execute(
			sql`insert into ${table} values (2, 'Jane'); select "id", "name" from ${table} order by "id"`,
		);
		expectTypeOf(multi).toEqualTypeOf<BunSQLRawExecuteResult>();
		expect(multi).toHaveLength(2);
		const [multiInserted, multiSelected] = multi as Record<string, unknown>[][];
		expect([...multiInserted!]).toStrictEqual([]);
		expect([...multiSelected!]).toStrictEqual([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

		await db.execute<never>(sql`drop table ${table}`);
	});
});
