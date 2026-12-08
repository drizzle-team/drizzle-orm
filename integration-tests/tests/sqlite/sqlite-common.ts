import { postponed } from '@drizzle/test-utils';
import {
	and,
	asc,
	avg,
	avgDistinct,
	count,
	countDistinct,
	desc,
	DrizzleQueryError,
	eq,
	exists,
	getColumns,
	getTableColumns,
	getTableName,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	makeDefaultQueryMapper,
	makeDefaultRqbMapper,
	makeJitQueryMapper,
	makeJitRqbMapper,
	max,
	min,
	Name,
	notInArray,
	sql,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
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
	type SQLiteAsyncDatabase,
	SQLiteDialect,
	sqliteTable,
	sqliteTableCreator,
	sqliteView,
	text,
	union,
	unionAll,
	unique,
	uniqueKeyName,
} from 'drizzle-orm/sqlite-core';
import { concat, rowId, substring } from 'drizzle-orm/sqlite-core/expressions';
import { describe, expect, expectTypeOf } from 'vitest';
import { assertJsonNodes } from '~/json-nodes';
import { jsonRows, parseStoredJson } from '~/json-values';
import type { Equal } from '~/utils';
import { Expect } from '~/utils';
import type { AllTypes } from './all-types';
import {
	allTypesData,
	allTypesInput,
	allTypesRelations,
	allTypesTable as allTypesCodecsTable,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
	dropAllTypes,
	makeAllTypes,
} from './all-types';
import { Test } from './instrumentation';
import { clear, init, rqbPost, rqbUser } from './schema';
import { fetchDecodedQueryRows, normalizeDataWithDbCodecs } from './utils';

const allTypesTable = makeAllTypes('all_types');

export const usersTable = sqliteTable('users', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
	json: blob('json', { mode: 'json' }).$type<string[]>(),
	createdAt: integer('created_at', { mode: 'timestamp' })
		.notNull()
		.default(sql`strftime('%s', 'now')`),
});

export const usersOnUpdate = sqliteTable('users_on_update', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull(),
	updateCounter: integer('update_counter')
		.default(sql`1`)
		.$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).$onUpdate(
		() => new Date(),
	),
	alwaysNull: text('always_null')
		.$type<string | null>()
		.$onUpdate(() => null),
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
	product: text('product')
		.notNull()
		.$default(() => 'random_string'),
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

const pkExampleTable = sqliteTable(
	'pk_example',
	{
		id: integer('id').notNull(),
		name: text('name').notNull(),
		email: text('email').notNull(),
	},
	(table) => [primaryKey({ columns: [table.id, table.name] })],
);

const conflictChainExampleTable = sqliteTable(
	'conflict_chain_example',
	{
		id: integer('id').notNull().unique(),
		name: text('name').notNull(),
		email: text('email').notNull(),
	},
	(table) => [primaryKey({ columns: [table.id, table.name] })],
);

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

const dnTables = { dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp };
const dnPushSchema = { ...dnTables, dnStaffView };

async function resetDeepNullification(db: SQLiteAsyncDatabase<'async' | 'sync', any, any>) {
	await db.run(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
	for (const t of Object.values(dnTables)) await db.run(sql`DROP TABLE IF EXISTS ${t}`);
}

async function runDeepNullification(db: SQLiteAsyncDatabase<'async' | 'sync', any, any>) {
	await db.insert(dnStaff).values([{ userId: 1 }, { userId: 2 }]);
	await db.insert(dnPeople).values([{ id: 1, name: 'Ann', nick: null }, { id: 2, name: 'Bob', nick: 'b' }]);
	await db.insert(dnTicket).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer miss
	await db.insert(dnVStaff).values([{ id: 1, deptId: 1 }, { id: 2, deptId: 1 }]);
	await db.insert(dnDept).values([{ id: 1, name: 'Eng' }]);
	await db.insert(dnEmp).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer view miss

	const crew = db.select().from(dnStaff).leftJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew');

	const sqJoin = await db
		.select()
		.from(dnTicket)
		.leftJoin(crew, eq(crew.dn_staff.userId, dnTicket.staffId))
		.orderBy(dnTicket.id);
	expect(sqJoin).toStrictEqual([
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
	expect(viewJoin).toStrictEqual([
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
	expect(innerFold).toStrictEqual([
		{ ticketId: 1, person: { id: 1, name: 'Ann', nick: null } },
		{ ticketId: 2, person: { id: 2, name: 'Bob', nick: 'b' } },
		{ ticketId: 3, person: null },
	]);
}

export function tests(
	test: Test,
	exclude: string[] = [],
	/** How the client returns integers of rows that aren't decoded (no selection, no `.mapWith()`) */
	{ rawIntegers = 'number' }: { rawIntegers?: 'number' | 'bigint' } = {},
) {
	const rawInt = (value: number) => rawIntegers === 'bigint' ? BigInt(value) : value;
	test.beforeEach(({ task, skip }) => {
		if (exclude.includes(task.name)) skip();
	});

	describe('common', () => {
		test.beforeEach(async ({ db }) => {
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
			await db.run(sql`drop table if exists table1`);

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
		});

		async function setupSetOperationTest(
			db: SQLiteAsyncDatabase<any, any, any>,
		) {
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

		async function setupAggregateFunctionsTest(
			db: SQLiteAsyncDatabase<any, any, any>,
		) {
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

		test.concurrent('table config: foreign keys name', async () => {
			const table = sqliteTable(
				'cities',
				{
					id: int('id').primaryKey(),
					name: text('name').notNull(),
					state: text('state'),
				},
				(t) => [
					foreignKey({
						foreignColumns: [t.id],
						columns: [t.id],
						name: 'custom_fk',
					}),
					foreignKey({
						foreignColumns: [t.id],
						columns: [t.id],
						name: 'custom_fk_deprecated',
					}),
				],
			);

			const tableConfig = getTableConfig(table);

			expect(tableConfig.foreignKeys).toHaveLength(2);
			expect(tableConfig.foreignKeys[0]!.getName()).toBe('custom_fk');
			expect(tableConfig.foreignKeys[1]!.getName()).toBe(
				'custom_fk_deprecated',
			);
		});

		test.concurrent('table config: primary keys name', async () => {
			const table = sqliteTable(
				'cities',
				{
					id: int('id').primaryKey(),
					name: text('name').notNull(),
					state: text('state'),
				},
				(t) => [primaryKey({ columns: [t.id, t.name], name: 'custom_pk' })],
			);

			const tableConfig = getTableConfig(table);

			expect(tableConfig.primaryKeys).toHaveLength(1);
			expect(tableConfig.primaryKeys[0]!.getName()).toBe('custom_pk');
		});

		test.concurrent('insert bigint values', async ({ db }) => {
			await db
				.insert(bigIntExample)
				.values({ name: 'one', bigInt: BigInt('0') })
				.run();
			await db
				.insert(bigIntExample)
				.values({ name: 'two', bigInt: BigInt('127') })
				.run();
			await db
				.insert(bigIntExample)
				.values({ name: 'three', bigInt: BigInt('32767') })
				.run();
			await db
				.insert(bigIntExample)
				.values({ name: 'four', bigInt: BigInt('1234567890') })
				.run();
			await db
				.insert(bigIntExample)
				.values({ name: 'five', bigInt: BigInt('12345678900987654321') })
				.run();

			const result = await db.select().from(bigIntExample).all();
			expect(result).toEqual([
				{ id: 1, name: 'one', bigInt: BigInt('0') },
				{ id: 2, name: 'two', bigInt: BigInt('127') },
				{ id: 3, name: 'three', bigInt: BigInt('32767') },
				{ id: 4, name: 'four', bigInt: BigInt('1234567890') },
				{ id: 5, name: 'five', bigInt: BigInt('12345678900987654321') },
			]);
		});

		test.concurrent('select all fields', async ({ db }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' }).run();
			const result = await db.select().from(usersTable).all();
			expect(result[0]!.createdAt).toBeInstanceOf(Date);
			expect(Math.abs(result[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					json: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		});

		test.concurrent('select partial', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.all();

			expect(result).toEqual([{ name: 'John' }]);
		});

		test.concurrent('select sql', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.select({
					name: sql`upper(${usersTable.name})`,
				})
				.from(usersTable)
				.all();

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('select typed sql', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.select({
					name: sql<string>`upper(${usersTable.name})`,
				})
				.from(usersTable)
				.all();

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('select with empty array in inArray', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
			const result = await db
				.select({
					name: sql`upper(${usersTable.name})`,
				})
				.from(usersTable)
				.where(inArray(usersTable.id, []));

			expect(result).toEqual([]);
		});

		test.concurrent('select with empty array in notInArray', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);
			const result = await db
				.select({
					name: sql`upper(${usersTable.name})`,
				})
				.from(usersTable)
				.where(notInArray(usersTable.id, []));

			expect(result).toEqual([
				{ name: 'JOHN' },
				{ name: 'JANE' },
				{ name: 'JANE' },
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4878
		test.concurrent('.where with isNull in it', async ({ db, push }) => {
			const table = sqliteTable('table_where_is_null', {
				col1: int({ mode: 'boolean' }),
				col2: text(),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${table}`);
			await db.run(sql`CREATE TABLE ${table} (
				col1 int,
				col2 text
			);`);
			await db
				.insert(table)
				.values([{ col1: true }, { col1: false, col2: 'qwerty' }]);

			const query = db
				.select()
				.from(table)
				.where(eq(table.col1, isNull(table.col2)));
			expect(query.toSQL()).toStrictEqual({
				sql:
					'select "col1", "col2" from "table_where_is_null" where "table_where_is_null"."col1" = ("table_where_is_null"."col2" is null)',
				params: [],
			});
			const res = await query;
			expect(res).toStrictEqual([
				{ col1: true, col2: null },
				{ col1: false, col2: 'qwerty' },
			]);
		});

		test.concurrent('select distinct', async ({ db }) => {
			const usersDistinctTable = sqliteTable('users_distinct', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await db.run(sql`drop table if exists ${usersDistinctTable}`);
			await db.run(
				sql`create table ${usersDistinctTable} (id integer, name text)`,
			);

			await db
				.insert(usersDistinctTable)
				.values([
					{ id: 1, name: 'John' },
					{ id: 1, name: 'John' },
					{ id: 2, name: 'John' },
					{ id: 1, name: 'Jane' },
				])
				.run();
			const users = await db
				.selectDistinct()
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.id, usersDistinctTable.name)
				.all();

			await db.run(sql`drop table ${usersDistinctTable}`);

			expect(users).toEqual([
				{ id: 1, name: 'Jane' },
				{ id: 1, name: 'John' },
				{ id: 2, name: 'John' },
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		test.concurrent('select distinct ordered by cast columns', async ({ db }) => {
			const table = sqliteTable('distinct_cast_order', {
				id: integer('id').notNull(),
				amount: numeric('amount', { mode: 'bigint' }).notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer not null, amount numeric not null)`);

			await db.insert(table).values([
				{ id: 1, amount: 9n },
				{ id: 2, amount: 100n },
				{ id: 2, amount: 100n },
				{ id: 3, amount: 10n },
			]);

			const byAmount = await db
				.selectDistinct({ id: table.id, amount: table.amount })
				.from(table)
				.orderBy(desc(table.amount));

			expect(byAmount).toEqual([
				{ id: 2, amount: 100n },
				{ id: 3, amount: 10n },
				{ id: 1, amount: 9n },
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		test.concurrent('order by aliased cast columns', async ({ db }) => {
			const table = sqliteTable('alias_cast_order', {
				id: integer('id').notNull(),
				amount: numeric('amount', { mode: 'bigint' }).notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer not null, amount numeric not null)`);

			await db.insert(table).values([
				{ id: 1, amount: 9n },
				{ id: 2, amount: 100n },
				{ id: 3, amount: 10n },
			]);

			const amountAlias = table.amount.as('amount_alias');
			const amountSql = sql<bigint>`${table.amount}`.mapWith(table.amount).as('amount_sql');

			const byColumnAlias = await db.select({ id: table.id, amount: amountAlias }).from(table).orderBy(
				desc(amountAlias),
			);
			const bySqlAlias = await db.select({ id: table.id, amount: amountSql }).from(table).orderBy(desc(amountSql));
			const byDistinctAlias = await db
				.selectDistinct({ id: table.id, amount: amountAlias })
				.from(table)
				.orderBy(desc(amountAlias));

			const expected = [
				{ id: 2, amount: 100n },
				{ id: 3, amount: 10n },
				{ id: 1, amount: 9n },
			];
			expect(byColumnAlias).toEqual(expected);
			expect(bySqlAlias).toEqual(expected);
			expect(byDistinctAlias).toEqual(expected);
		});

		test.concurrent('insert returning sql', async ({ db }) => {
			const users = await db
				.insert(usersTable)
				.values({ name: 'John' })
				.returning({
					name: sql`upper(${usersTable.name})`,
				})
				.all();

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('$default function', async ({ db }) => {
			await db
				.insert(orders)
				.values({ id: 1, region: 'Ukraine', amount: 1, quantity: 1 });
			const selectedOrder = await db.select().from(orders);

			expect(selectedOrder).toEqual([
				{
					id: 1,
					amount: 1,
					quantity: 1,
					region: 'Ukraine',
					product: 'random_string',
				},
			]);
		});

		test.concurrent('delete returning sql', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning({
					name: sql`upper(${usersTable.name})`,
				})
				.all();

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('query check: insert single empty row', async ({ db }) => {
			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name').default('Dan'),
				state: text('state'),
			});

			const query = db.insert(users).values({}).toSQL();

			expect(query).toEqual({
				sql: 'insert into "users" ("id", "name", "state") values (null, ?, null)',
				params: ['Dan'],
			});
		});

		test.concurrent(
			'query check: insert multiple empty rows',
			async ({ db }) => {
				const users = sqliteTable('users', {
					id: integer('id').primaryKey(),
					name: text('name').default('Dan'),
					state: text('state'),
				});

				const query = db.insert(users).values([{}, {}]).toSQL();

				expect(query).toEqual({
					sql: 'insert into "users" ("id", "name", "state") values (null, ?, null), (null, ?, null)',
					params: ['Dan', 'Dan'],
				});
			},
		);

		test.concurrent('Insert all defaults in 1 row', async ({ db }) => {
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

			expect(res).toEqual([{ id: 1, name: 'Dan', state: null }]);
		});

		test.concurrent('Insert all defaults in multiple rows', async ({ db }) => {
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

			expect(res).toEqual([
				{ id: 1, name: 'Dan', state: null },
				{ id: 2, name: 'Dan', state: null },
			]);
		});

		test.concurrent('update returning sql', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.update(usersTable)
				.set({ name: 'Jane' })
				.where(eq(usersTable.name, 'John'))
				.returning({
					name: sql`upper(${usersTable.name})`,
				})
				.all();

			expect(users).toEqual([{ name: 'JANE' }]);
		});

		test.concurrent('update placeholder', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.update(usersTable)
				.set({ name: sql.placeholder('name') })
				.where(eq(usersTable.name, 'John'))
				.returning({
					name: sql`upper(${usersTable.name})`,
				})
				.all({
					name: 'Jane',
				});

			expect(users).toEqual([{ name: 'JANE' }]);
		});

		test.concurrent('insert with auto increment', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([
					{ name: 'John' },
					{ name: 'Jane' },
					{ name: 'George' },
					{ name: 'Austin' },
				])
				.run();
			const result = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.all();

			expect(result).toEqual([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Jane' },
				{ id: 3, name: 'George' },
				{ id: 4, name: 'Austin' },
			]);
		});

		test.concurrent('insert with default values', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const result = await db.select().from(usersTable).all();

			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					json: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		});

		test.concurrent('insert with overridden default values', async ({ db }) => {
			await db
				.insert(usersTable)
				.values({ name: 'John', verified: true })
				.run();
			const result = await db.select().from(usersTable).all();

			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: true,
					json: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test.concurrent(
			'insert with explicit column list',
			async ({ db }) => {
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

				await db
					.insert(table, 'name')
					.values([{ name: 'John' }, { name: 'Jane' }])
					.run();
				await db.insert(table, 'name', 'note').values({ name: 'Jack' }).run();
				await db.insert(table, 'note', 'name').values({ name: 'Jill', note: 'hi' }).run();

				const result = await db.select().from(table).orderBy(table.id).all();
				expect(result).toEqual([
					{ id: 1, name: 'John', verified: false, note: null },
					{ id: 2, name: 'Jane', verified: false, note: null },
					{ id: 3, name: 'Jack', verified: false, note: null },
					{ id: 4, name: 'Jill', verified: false, note: 'hi' },
				]);

				await db.run(sql`drop table ${table}`);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test.concurrent(
			'insert with explicit column list - select',
			async ({ db }) => {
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

				await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src)).run();

				const result = await db.select().from(dst).orderBy(dst.id).all();
				expect(result).toEqual([
					{ id: 1, name: 'John', verified: false },
					{ id: 2, name: 'Jane', verified: false },
				]);

				await db.run(sql`drop table ${src}`);
				await db.run(sql`drop table ${dst}`);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test.concurrent(
			'insert with explicit column list - on conflict',
			async ({ db }) => {
				const table = sqliteTable('column_selection_conflict', {
					id: integer('id').primaryKey(),
					name: text('name').notNull(),
					note: text('note'),
				});

				await db.run(sql`drop table if exists ${table}`);
				await db.run(
					sql`create table ${table} (id integer primary key, name text not null, note text)`,
				);

				await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' }).run();
				await db
					.insert(table, 'id', 'name')
					.values({ id: 1, name: 'Jane' })
					.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' } })
					.run();

				const result = await db.select().from(table).all();
				expect(result).toEqual([{ id: 1, name: 'Updated', note: null }]);

				await db.run(sql`drop table ${table}`);
			},
		);

		test.concurrent('update with returning all fields', async ({ db }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.update(usersTable)
				.set({ name: 'Jane' })
				.where(eq(usersTable.name, 'John'))
				.returning()
				.all();

			expect(users[0]!.createdAt).toBeInstanceOf(Date);
			expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
			expect(users).toEqual([
				{
					id: 1,
					name: 'Jane',
					verified: false,
					json: null,
					createdAt: users[0]!.createdAt,
				},
			]);
		});

		test.concurrent('update with returning partial', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.update(usersTable)
				.set({ name: 'Jane' })
				.where(eq(usersTable.name, 'John'))
				.returning({
					id: usersTable.id,
					name: usersTable.name,
				})
				.all();

			expect(users).toEqual([{ id: 1, name: 'Jane' }]);
		});

		test.concurrent('delete with returning all fields', async ({ db }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning()
				.all();

			expect(users[0]!.createdAt).toBeInstanceOf(Date);
			expect(Math.abs(users[0]!.createdAt.getTime() - now)).toBeLessThan(5000);
			expect(users).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					json: null,
					createdAt: users[0]!.createdAt,
				},
			]);
		});

		test.concurrent('delete with returning partial', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning({
					id: usersTable.id,
					name: usersTable.name,
				})
				.all();

			expect(users).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent('insert + select', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const result = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.all();

			expect(result).toEqual([{ id: 1, name: 'John' }]);

			await db.insert(usersTable).values({ name: 'Jane' }).run();
			const result2 = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.all();

			expect(result2).toEqual([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Jane' },
			]);
		});

		test.concurrent('json insert', async ({ db }) => {
			await db
				.insert(usersTable)
				.values({ name: 'John', json: ['foo', 'bar'] })
				.run();
			const result = await db
				.select({
					id: usersTable.id,
					name: usersTable.name,
					json: usersTable.json,
				})
				.from(usersTable)
				.all();

			expect(result).toEqual([{ id: 1, name: 'John', json: ['foo', 'bar'] }]);
		});

		test.concurrent('insert many', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([
					{ name: 'John' },
					{ name: 'Bruce', json: ['foo', 'bar'] },
					{ name: 'Jane' },
					{ name: 'Austin', verified: true },
				])
				.run();
			const result = await db
				.select({
					id: usersTable.id,
					name: usersTable.name,
					json: usersTable.json,
					verified: usersTable.verified,
				})
				.from(usersTable)
				.all();

			expect(result).toEqual([
				{ id: 1, name: 'John', json: null, verified: false },
				{ id: 2, name: 'Bruce', json: ['foo', 'bar'], verified: false },
				{ id: 3, name: 'Jane', json: null, verified: false },
				{ id: 4, name: 'Austin', json: null, verified: true },
			]);
		});

		test.concurrent('insert many with returning', async ({ db }) => {
			const result = await db
				.insert(usersTable)
				.values([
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

			expect(result).toEqual([
				{ id: 1, name: 'John', json: null, verified: false },
				{ id: 2, name: 'Bruce', json: ['foo', 'bar'], verified: false },
				{ id: 3, name: 'Jane', json: null, verified: false },
				{ id: 4, name: 'Austin', json: null, verified: true },
			]);
		});

		test.concurrent('partial join with alias', async ({ db }) => {
			const customerAlias = alias(usersTable, 'customer');

			await db.insert(usersTable).values([
				{ id: 10, name: 'Ivan' },
				{ id: 11, name: 'Hans' },
			]);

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

		test.concurrent('full join with alias', async ({ db }) => {
			const sqliteTable = sqliteTableCreator((name) => `prefixed_${name}`);

			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.run(sql`drop table if exists ${users}`);
			await db.run(
				sql`create table ${users} (id integer primary key, name text not null)`,
			);

			const customers = alias(users, 'customer');

			await db
				.insert(users)
				.values([
					{ id: 10, name: 'Ivan' },
					{ id: 11, name: 'Hans' },
				])
				.run();
			const result = await db
				.select()
				.from(users)
				.leftJoin(customers, eq(customers.id, 11))
				.where(eq(users.id, 10))
				.all();

			expect(result).toEqual([
				{
					users: {
						id: 10,
						name: 'Ivan',
					},
					customer: {
						id: 11,
						name: 'Hans',
					},
				},
			]);

			await db.run(sql`drop table ${users}`);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4389
		test('inner join', async ({ db }) => {
			const teams = sqliteTable('teams_1', {
				id: integer().primaryKey(),
			});
			const users = sqliteTable('users_1', {
				id: integer().primaryKey(),
				name: text().notNull(),
				teamId: integer('team_id').references(() => teams.id),
			});

			await db.run(sql`drop table if exists ${users}`);
			await db.run(
				sql`create table ${users} (id integer primary key, name text not null, team_id integer, FOREIGN KEY (team_id) REFERENCES ${teams}(id));`,
			);

			await db.run(sql`drop table if exists ${teams}`);
			await db.run(sql`create table ${teams} (id integer primary key);`);

			await db
				.insert(teams)
				.values([{ id: 1 }, { id: 2 }])
				.run();
			await db
				.insert(users)
				.values([
					{ id: 10, name: 'Ivan', teamId: 1 },
					{ id: 11, name: 'Hans', teamId: 2 },
				])
				.run();
			const query = db
				.select({ id: users.id, name: users.name, team_id: teams.id })
				.from(users)
				.innerJoin(teams, eq(teams.id, users.teamId));

			const result = await query.all();

			expect(result).toEqual([
				{
					id: 10,
					name: 'Ivan',
					team_id: 1,
				},
				{
					id: 11,
					name: 'Hans',
					team_id: 2,
				},
			]);

			await db.run(sql`drop table ${users}`);
			await db.run(sql`drop table ${teams}`);
		});

		test.concurrent('select from alias', async ({ db }) => {
			const sqliteTable = sqliteTableCreator((name) => `prefixed_${name}`);

			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.run(sql`drop table if exists ${users}`);
			await db.run(
				sql`create table ${users} (id integer primary key, name text not null)`,
			);

			const user = alias(users, 'user');
			const customers = alias(users, 'customer');

			await db
				.insert(users)
				.values([
					{ id: 10, name: 'Ivan' },
					{ id: 11, name: 'Hans' },
				])
				.run();
			const result = await db
				.select()
				.from(user)
				.leftJoin(customers, eq(customers.id, 11))
				.where(eq(user.id, 10))
				.all();

			expect(result).toEqual([
				{
					user: {
						id: 10,
						name: 'Ivan',
					},
					customer: {
						id: 11,
						name: 'Hans',
					},
				},
			]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('insert with spaces', async ({ db }) => {
			await db
				.insert(usersTable)
				.values({ name: sql`'Jo   h     n'` })
				.run();
			const result = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.all();

			expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
		});

		test.concurrent('prepared statement', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' }).run();
			const statement = db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.prepare();
			const result = await statement.all();

			expect(result).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent('prepared statement reuse', async ({ db }) => {
			const stmt = db
				.insert(usersTable)
				.values({ name: sql.placeholder('name') })
				.prepare();

			for (let i = 0; i < 10; i++) {
				await stmt.run({ name: `John ${i}` });
			}

			const result = await db
				.select({
					id: usersTable.id,
					name: usersTable.name,
				})
				.from(usersTable)
				.all();

			expect(result).toEqual([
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

		test.concurrent(
			'insert: placeholders on columns with encoder',
			async ({ db }) => {
				const stmt = db
					.insert(usersTable)
					.values({
						name: 'John',
						verified: sql.placeholder('verified'),
					})
					.prepare();

				await stmt.run({ verified: true });
				await stmt.run({ verified: false });

				const result = await db
					.select({
						id: usersTable.id,
						verified: usersTable.verified,
					})
					.from(usersTable)
					.all();

				expect(result).toEqual([
					{ id: 1, verified: true },
					{ id: 2, verified: false },
				]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/976
		test.concurrent(
			'insert; prepared statement with placeholder in .values',
			async ({ db, push }) => {
				const textArray = customType({
					dataType() {
						return 'text';
					},
					fromDriver(value) {
						return JSON.parse(value as string);
					},
					toDriver(value) {
						return JSON.stringify(value);
					},
				});

				const schema = {
					table1: sqliteTable('table1', {
						list: textArray('list'),
						col2: blob({ mode: 'json' }),
						col3: blob({ mode: 'bigint' }),
						col4: integer({ mode: 'timestamp' }),
						col5: integer({ mode: 'timestamp_ms' }),
					}),
				};

				await push(schema);

				const stmt = db
					.insert(schema.table1)
					.values({
						list: sql.placeholder('list'),
						col2: sql.placeholder('col2'),
						col3: sql.placeholder('col3'),
						col4: sql.placeholder('col4'),
						col5: sql.placeholder('col5'),
					})
					.prepare();

				const date1 = new Date('2026-02-06T18:42:21');
				const date2 = new Date('2026-02-06T18:42:21.123');
				await stmt.run({
					list: ['a', 'b'],
					col2: { a: 1 },
					col3: 123n,
					col4: date1,
					col5: date2,
				});
				const result = await db.select().from(schema.table1).get();
				expect(result).toStrictEqual({
					list: ['a', 'b'],
					col2: { a: 1 },
					col3: 123n,
					col4: date1,
					col5: date2,
				});
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/2872
		test
			.skipIf(postponed)
			.concurrent(
				'prepared statement with placeholder in .inArray',
				async ({ db, push }) => {
					const table1 = sqliteTable('table1', {
						name: text(),
					});

					await push({ table1 });

					await db.insert(table1).values([{ name: 'John' }, { name: 'John1' }]);

					const prepared = db
						.select()
						.from(table1)
						.where(inArray(table1.name, sql.placeholder('names')))
						.prepare();
					const result = await prepared.execute({ names: ['John', 'John1'] });
					expect(result).toStrictEqual([{ name: 'John' }, { name: 'John1' }]);
				},
			);

		test.concurrent(
			'prepared statement with placeholder in .where',
			async ({ db }) => {
				await db.insert(usersTable).values({ name: 'John' }).run();
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.where(eq(usersTable.id, sql.placeholder('id')))
					.prepare();
				const result = await stmt.all({ id: 1 });

				expect(result).toEqual([{ id: 1, name: 'John' }]);
			},
		);

		test.concurrent(
			'prepared statement with placeholder in .limit',
			async ({ db }) => {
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

				expect(result).toEqual([{ id: 1, name: 'John' }]);
				expect(result).toHaveLength(1);
			},
		);

		test.concurrent(
			'prepared statement with placeholder in .offset',
			async ({ db }) => {
				await db
					.insert(usersTable)
					.values([{ name: 'John' }, { name: 'John1' }])
					.run();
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

				expect(result).toEqual([{ id: 2, name: 'John1' }]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5084
		// it's needed to fix the type error below.
		test.concurrent(
			'prepared statement with placeholder in .onConflictDoUpdate',
			async ({ db }) => {
				await db
					.insert(usersTable)
					.values([{ id: 1, name: 'John' }])
					.run();
				const stmt = db
					.insert(usersTable)
					.values({
						id: sql.placeholder('id'),
						name: sql.placeholder('name'),
					})
					.onConflictDoUpdate({
						target: usersTable.id,
						set: {
							id: sql.placeholder('id'),
							name: sql.placeholder('name'),
						},
					})
					.prepare();

				await stmt.run({ id: 1, name: 'John1' });

				const result = await db
					.select({ id: usersTable.id, name: usersTable.name })
					.from(usersTable)
					.all();
				expect(result).toEqual([{ id: 1, name: 'John1' }]);
			},
		);

		test.concurrent(
			'prepared statement built using $dynamic',
			async ({ db }) => {
				function withLimitOffset(qb: any) {
					return qb
						.limit(sql.placeholder('limit'))
						.offset(sql.placeholder('offset'));
				}

				await db
					.insert(usersTable)
					.values([{ name: 'John' }, { name: 'John1' }])
					.run();
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.$dynamic();
				withLimitOffset(stmt).prepare('stmt_limit');

				const result = await stmt.all({ limit: 1, offset: 1 });

				expect(result).toEqual([{ id: 2, name: 'John1' }]);
				expect(result).toHaveLength(1);
			},
		);

		test.concurrent('select with group by as field', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.name)
				.all();

			expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
		});

		test.concurrent('select with exists', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const user = alias(usersTable, 'user');
			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.where(
					exists(
						db
							.select({ one: sql`1` })
							.from(user)
							.where(
								and(eq(usersTable.name, 'John'), eq(user.id, usersTable.id)),
							),
					),
				)
				.all();

			expect(result).toEqual([{ name: 'John' }]);
		});

		test.concurrent('select with group by as sql', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(sql`${usersTable.name}`)
				.all();

			expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
		});

		test.concurrent('select with group by as sql + column', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(sql`${usersTable.name}`, usersTable.id)
				.all();

			expect(result.length).toStrictEqual(3);
			expect(result).toStrictEqual(
				expect.arrayContaining([
					{ name: 'John' },
					{ name: 'Jane' },
					{ name: 'Jane' },
				]),
			);
		});

		test.concurrent('select with group by as column + sql', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.id, sql`${usersTable.name}`)
				.all();

			expect(result).toEqual([
				{ name: 'John' },
				{ name: 'Jane' },
				{ name: 'Jane' },
			]);
		});

		test.concurrent('select with group by complex query', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }])
				.run();

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.id, sql`${usersTable.name}`)
				.orderBy(asc(usersTable.name))
				.limit(1)
				.all();

			expect(result).toEqual([{ name: 'Jane' }]);
		});

		test.concurrent('build query', async ({ db }) => {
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

		test.concurrent('insert via db.run + select via db.all', async ({ db }) => {
			await db.run(
				sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`,
			);

			const query = sql`select id, name from "users"`;

			const result = await db.all<{ id: number; name: string }>(query);
			expect(result).toEqual([{ id: rawInt(1), name: 'John' }]);

			const objects = await db.all<{ id: number; name: string }>(query, 'objects');
			expect(objects).toEqual([{ id: rawInt(1), name: 'John' }]);

			const arrays = await db.all<[number, string]>(query, 'arrays');
			expect(arrays).toEqual([[rawInt(1), 'John']]);
		});

		test.concurrent('insert via db.get', async ({ db }) => {
			const inserted = await db.get<{ id: number; name: string }>(
				sql`insert into ${usersTable} (${new Name(
					usersTable.name.name,
				)}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
			);
			expect(inserted).toEqual({ id: rawInt(1), name: 'John' });
		});

		test.concurrent('insert via db.run + select via db.get', async ({ db }) => {
			await db.run(
				sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`,
			);

			const query = sql`select ${usersTable.id}, ${usersTable.name} from ${usersTable}`;

			const result = await db.get<{ id: number; name: string }>(query);
			expect(result).toEqual({ id: rawInt(1), name: 'John' });

			const object = await db.get<{ id: number; name: string }>(query, 'objects');
			expect(object).toEqual({ id: rawInt(1), name: 'John' });

			const array = await db.get<[number, string]>(query, 'arrays');
			expect(array).toEqual([rawInt(1), 'John']);
		});

		test.concurrent('insert via db.get w/ query builder', async ({ db }) => {
			const inserted = await db.get<
				Pick<typeof usersTable.$inferSelect, 'id' | 'name'>
			>(
				db
					.insert(usersTable)
					.values({ name: 'John' })
					.returning({ id: usersTable.id, name: usersTable.name }),
			);
			expect(inserted).toEqual({ id: rawInt(1), name: 'John' });
		});

		test.concurrent('select from a many subquery', async ({ db }) => {
			await db
				.insert(citiesTable)
				.values([{ name: 'Paris' }, { name: 'London' }]);

			await db.insert(users2Table).values([
				{ name: 'John', cityId: 1 },
				{ name: 'Jane', cityId: 2 },
				{ name: 'Jack', cityId: 2 },
			]);

			const res = await db
				.select({
					population: db
						.select({ count: count().as('count') })
						.from(users2Table)
						.where(eq(users2Table.cityId, citiesTable.id))
						.as('population'),
					name: citiesTable.name,
				})
				.from(citiesTable);

			expectTypeOf(res).toEqualTypeOf<
				{
					population: number | null;
					name: string;
				}[]
			>();

			expect(res).toStrictEqual([
				{
					population: 1,
					name: 'Paris',
				},
				{
					population: 2,
					name: 'London',
				},
			]);
		});

		test.concurrent('select from a one subquery', async ({ db }) => {
			await db
				.insert(citiesTable)
				.values([{ name: 'Paris' }, { name: 'London' }]);

			await db.insert(users2Table).values([
				{ name: 'John', cityId: 1 },
				{ name: 'Jane', cityId: 2 },
				{ name: 'Jack', cityId: 2 },
			]);

			const res = await db
				.select({
					cityName: db
						.select({ name: citiesTable.name })
						.from(citiesTable)
						.where(eq(users2Table.cityId, citiesTable.id))
						.as('cityName'),
					name: users2Table.name,
				})
				.from(users2Table);

			expectTypeOf(res).toEqualTypeOf<
				{
					cityName: string | null;
					name: string;
				}[]
			>();

			expect(res).toStrictEqual([
				{
					cityName: 'Paris',
					name: 'John',
				},
				{
					cityName: 'London',
					name: 'Jane',
				},
				{
					cityName: 'London',
					name: 'Jack',
				},
			]);
		});

		test.concurrent('join subquery', async ({ db }) => {
			await db
				.insert(courseCategoriesTable)
				.values([
					{ name: 'Category 1' },
					{ name: 'Category 2' },
					{ name: 'Category 3' },
					{ name: 'Category 4' },
				])
				.run();

			await db
				.insert(coursesTable)
				.values([
					{ name: 'Development', categoryId: 2 },
					{ name: 'IT & Software', categoryId: 3 },
					{ name: 'Marketing', categoryId: 4 },
					{ name: 'Design', categoryId: 1 },
				])
				.run();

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

			expect(res).toEqual([
				{ courseName: 'Design', categoryId: 1 },
				{ courseName: 'Development', categoryId: 2 },
				{ courseName: 'IT & Software', categoryId: 3 },
				{ courseName: 'Marketing', categoryId: 4 },
			]);
		});

		test.concurrent('with ... select', async ({ db }) => {
			await db
				.insert(orders)
				.values([
					{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
					{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 50, quantity: 5 },
				])
				.run();

			const regionalSales = await db.$with('regional_sales').as(
				db
					.select({
						region: orders.region,
						totalSales: sql<number>`sum(${orders.amount})`.mapWith(Number).as('total_sales'),
					})
					.from(orders)
					.groupBy(orders.region),
			);

			const topRegions = await db.$with('top_regions').as(
				db
					.select({
						region: regionalSales.region,
					})
					.from(regionalSales)
					.where(
						gt(
							regionalSales.totalSales,
							db
								.select({ sales: sql`sum(${regionalSales.totalSales})/10` })
								.from(regionalSales),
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
				.where(
					inArray(
						orders.region,
						db.select({ region: topRegions.region }).from(topRegions),
					),
				)
				.groupBy(orders.region, orders.product)
				.orderBy(orders.region, orders.product)
				.all();

			expect(result).toEqual([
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

		test.concurrent('with ... update', async ({ db }) => {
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

			await db
				.insert(products)
				.values([
					{ price: '10.99' },
					{ price: '25.85' },
					{ price: '32.99' },
					{ price: '2.50' },
					{ price: '4.59' },
				]);

			const averagePrice = db.$with('average_price').as(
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

			expect(result).toEqual([{ id: 1 }, { id: 4 }, { id: 5 }]);
		});

		test.concurrent('with ... insert', async ({ db }) => {
			const users = sqliteTable('users', {
				username: text('username').notNull(),
				admin: integer('admin', { mode: 'boolean' }).notNull(),
			});

			await db.run(sql`drop table if exists ${users}`);
			await db.run(
				sql`create table ${users} (username text not null, admin integer not null default 0)`,
			);

			const userCount = db.$with('user_count').as(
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

		test.concurrent('with ... delete', async ({ db }) => {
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

			const averageAmount = db.$with('average_amount').as(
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

			expect(result).toEqual([{ id: 6 }, { id: 7 }, { id: 8 }]);
		});

		test.concurrent('select from subquery sql', async ({ db }) => {
			await db
				.insert(users2Table)
				.values([{ name: 'John' }, { name: 'Jane' }])
				.run();

			const sq = db
				.select({
					name: sql<string>`${users2Table.name} || ' modified'`.as('name'),
				})
				.from(users2Table)
				.as('sq');

			const res = await db.select({ name: sq.name }).from(sq).all();

			expect(res).toEqual([
				{ name: 'John modified' },
				{ name: 'Jane modified' },
			]);
		});

		test.concurrent(
			'select a field without joining its table',
			async ({ db }) => {
				expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare()).toThrowError();
			},
		);

		test.concurrent(
			'select all fields from subquery without alias',
			async ({ db }) => {
				const sq = db
					.$with('sq')
					.as(
						db
							.select({ name: sql<string>`upper(${users2Table.name})` })
							.from(users2Table),
					);

				expect(() => db.select().from(sq).prepare()).toThrowError();
			},
		);

		test.concurrent('sql.Aliased in cte', async ({ db, push }) => {
			const users = sqliteTable('users_109_sqla', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });
			await db.insert(users).values([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Jane' },
			]);

			const sq1 = db.$with('sq1').as((qb) =>
				qb
					.select({
						aliased: sql`count(*)`.mapWith(Number).as('alias'),
					})
					.from(users)
			);
			const sq2 = db.$with('sq2').as((qb) =>
				qb
					.select({
						aliased: sql`sum(${users.id})`.mapWith(Number).as('alias'),
					})
					.from(users)
			);

			const result = await db
				.with(sq1, sq2)
				.select({
					count: sq1.aliased,
					sum: sq2.aliased,
				})
				.from(sq1)
				.crossJoin(sq2);

			expect(result).toEqual([{ count: 2, sum: 3 }]);

			const result2 = await db
				.with(sq1)
				.select({
					count: sq1.aliased,
				})
				.from(sq1)
				.groupBy(sq1.aliased)
				.orderBy(sq1.aliased);

			expect(result2).toEqual([{ count: 2 }]);
		});

		test.concurrent('select count()', async ({ db }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }])
				.run();

			const res = await db
				.select({ count: sql`count(*)`.mapWith(Number) })
				.from(usersTable)
				.all();

			expect(res).toEqual([{ count: 2 }]);
		});

		test.concurrent('having', async ({ db }) => {
			await db
				.insert(citiesTable)
				.values([{ name: 'London' }, { name: 'Paris' }, { name: 'New York' }])
				.run();

			await db
				.insert(users2Table)
				.values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 1 },
					{ name: 'Jack', cityId: 2 },
				])
				.run();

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

		test.concurrent('view', async ({ db }) => {
			const newYorkers1 = sqliteView('new_yorkers').as((qb) =>
				qb.select().from(users2Table).where(eq(users2Table.cityId, 1))
			);

			const newYorkers2 = sqliteView('new_yorkers', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			}).as(
				sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`,
			);

			const newYorkers3 = sqliteView('new_yorkers', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			}).existing();

			await db.run(
				sql`create view if not exists new_yorkers as ${getViewConfig(newYorkers1).query}`,
			);

			await db
				.insert(citiesTable)
				.values([{ name: 'New York' }, { name: 'Paris' }])
				.run();

			await db
				.insert(users2Table)
				.values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 1 },
					{ name: 'Jack', cityId: 2 },
				])
				.run();

			{
				const result = await db.select().from(newYorkers1).all();
				expect(result).toEqual([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 1 },
				]);
			}

			{
				const result = await db.select().from(newYorkers2).all();
				expect(result).toEqual([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 1 },
				]);
			}

			{
				const result = await db.select().from(newYorkers3).all();
				expect(result).toEqual([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 1 },
				]);
			}

			{
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1)
					.all();
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.run(sql`drop view ${newYorkers1}`);
		});

		test.concurrent('insert null timestamp', async ({ db }) => {
			const test = sqliteTable('test', {
				t: integer('t', { mode: 'timestamp' }),
			});

			await db.run(sql`create table ${test} (t timestamp)`);

			await db.insert(test).values({ t: null }).run();
			const res = await db.select().from(test).all();
			expect(res).toEqual([{ t: null }]);

			await db.run(sql`drop table ${test}`);
		});

		test.concurrent('select from raw sql', async ({ db }) => {
			const result = await db
				.select({
					id: sql<number>`id`.mapWith(Number),
					name: sql<string>`name`,
				})
				.from(sql`(select 1 as id, 'John' as name) as users`)
				.all();

			Expect<Equal<{ id: number; name: string }[], typeof result>>;

			expect(result).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent('select from raw sql with joins', async ({ db }) => {
			const result = await db
				.select({
					id: sql<number>`users.id`.mapWith(Number),
					name: sql<string>`users.name`.as('userName'),
					userCity: sql<string>`users.city`,
					cityName: sql<string>`cities.name`.as('cityName'),
				})
				.from(
					sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
				)
				.leftJoin(
					sql`(select 1 as id, 'Paris' as name) as cities`,
					sql`cities.id = users.id`,
				)
				.all();

			Expect<
				Equal<
					{ id: number; name: string; userCity: string; cityName: string }[],
					typeof result
				>
			>;

			expect(result).toEqual([
				{ id: 1, name: 'John', userCity: 'New York', cityName: 'Paris' },
			]);
		});

		test.concurrent('join on aliased sql from select', async ({ db }) => {
			const result = await db
				.select({
					userId: sql<number>`users.id`.mapWith(Number).as('userId'),
					name: sql<string>`users.name`.as('userName'),
					userCity: sql<string>`users.city`,
					cityId: sql<number>`cities.id`.mapWith(Number).as('cityId'),
					cityName: sql<string>`cities.name`.as('cityName'),
				})
				.from(
					sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
				)
				.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, (cols) => eq(cols.cityId, cols.userId))
				.all();

			Expect<
				Equal<
					{
						userId: number;
						name: string;
						userCity: string;
						cityId: number;
						cityName: string;
					}[],
					typeof result
				>
			>;

			expect(result).toEqual([
				{
					userId: 1,
					name: 'John',
					userCity: 'New York',
					cityId: 1,
					cityName: 'Paris',
				},
			]);
		});

		test.concurrent('join on aliased sql from with clause', async ({ db }) => {
			const users = db.$with('users').as(
				db
					.select({
						id: sql<number>`id`.mapWith(Number).as('userId'),
						name: sql<string>`name`.as('userName'),
						city: sql<string>`city`.as('city'),
					})
					.from(
						sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
					),
			);

			const cities = db.$with('cities').as(
				db
					.select({
						id: sql<number>`id`.mapWith(Number).as('cityId'),
						name: sql<string>`name`.as('cityName'),
					})
					.from(sql`(select 1 as id, 'Paris' as name) as cities`),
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
					{
						userId: number;
						name: string;
						userCity: string;
						cityId: number | null;
						cityName: string | null;
					}[],
					typeof result
				>
			>;

			expect(result).toEqual([
				{
					userId: 1,
					name: 'John',
					userCity: 'New York',
					cityId: 1,
					cityName: 'Paris',
				},
			]);
		});

		test.concurrent('prefixed table', async ({ db }) => {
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

			expect(result).toEqual([{ id: 1, name: 'John' }]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('orderBy with aliased column', async ({ db }) => {
			const query = db
				.select({
					test: sql`something`.as('test'),
				})
				.from(users2Table)
				.orderBy((fields) => fields.test)
				.toSQL();

			expect(query.sql).toBe(
				'select something as "test" from "users2" order by "test"',
			);
		});

		test.concurrent('transaction', async ({ db }) => {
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

			await db.run(
				sql`create table users_transactions (id integer not null primary key, balance integer not null)`,
			);
			await db.run(
				sql`create table products_transactions (id integer not null primary key, price integer not null, stock integer not null)`,
			);

			const user = await db
				.insert(users)
				.values({ balance: 100 })
				.returning()
				.get();
			const product = await db
				.insert(products)
				.values({ price: 10, stock: 10 })
				.returning()
				.get();

			await db.transaction(async (tx) => {
				await tx
					.update(users)
					.set({ balance: user.balance - product.price })
					.where(eq(users.id, user.id))
					.run();
				await tx
					.update(products)
					.set({ stock: product.stock - 1 })
					.where(eq(products.id, product.id))
					.run();
			});

			const result = await db.select().from(users).all();

			expect(result).toEqual([{ id: 1, balance: 90 }]);

			await db.run(sql`drop table ${users}`);
			await db.run(sql`drop table ${products}`);
		});

		test.concurrent('transaction rollback', async ({ db }) => {
			const users = sqliteTable('users_transactions_rollback', {
				id: integer('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await db.run(sql`drop table if exists ${users}`);

			await db.run(
				sql`create table users_transactions_rollback (id integer not null primary key, balance integer not null)`,
			);
			await expect(async () => {
				await db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 100 }).run();
					tx.rollback();
				});
			}).rejects.toThrowError(TransactionRollbackError);

			const result = await db.select().from(users).all();

			expect(result).toEqual([]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('sync transaction rollback', ({ db }) => {
			const users = sqliteTable('users_transactions_rollback', {
				id: integer('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			db.run(sql`drop table if exists ${users}`);

			db.run(
				sql`create table users_transactions_rollback (id integer not null primary key, balance integer not null)`,
			);
			expect(() => {
				db.transaction((tx) => {
					tx.insert(users).values({ balance: 100 }).run();
					tx.rollback();
				});
			}).toThrowError(TransactionRollbackError);

			const result = db.select().from(users).all();

			expect(result).toEqual([]);

			db.run(sql`drop table ${users}`);
		});

		test.concurrent('nested transaction', async ({ db }) => {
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

			expect(result).toEqual([{ id: 1, balance: 200 }]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('nested transaction rollback', async ({ db }) => {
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

				await expect(async () => {
					await tx.transaction(async (tx) => {
						await tx.update(users).set({ balance: 200 }).run();
						tx.rollback();
					});
				}).rejects.toThrowError(TransactionRollbackError);
			});

			const result = await db.select().from(users).all();

			expect(result).toEqual([{ id: 1, balance: 100 }]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('sync nested transaction rollback', ({ db }) => {
			const users = sqliteTable('users_nested_transactions_rollback', {
				id: integer('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			db.run(sql`drop table if exists ${users}`);

			db.run(
				sql`create table users_nested_transactions_rollback (id integer not null primary key, balance integer not null)`,
			);

			db.transaction((tx) => {
				tx.insert(users).values({ balance: 100 }).run();

				expect(() => {
					tx.transaction((tx) => {
						tx.update(users).set({ balance: 200 }).run();
						tx.rollback();
					});
				}).toThrowError(TransactionRollbackError);
			});

			const result = db.select().from(users).all();

			expect(result).toEqual([{ id: 1, balance: 100 }]);

			db.run(sql`drop table ${users}`);
		});

		const assertTransactionMode = async (
			db: SQLiteAsyncDatabase<any, any, any>,
			behavior: 'deferred' | 'immediate' | 'exclusive',
		) => {
			const table = sqliteTable(`tx_mode_${behavior}`, {
				id: integer('id').primaryKey(),
				v: integer('v').notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer primary key, v integer not null)`);

			try {
				await db.transaction(async (tx: any) => {
					await tx.insert(table).values({ id: 1, v: 1 });
				}, { behavior });

				expect(await db.select().from(table)).toEqual([{ id: 1, v: 1 }]);
			} finally {
				await db.run(sql`drop table ${table}`);
			}
		};

		// Ensures config's SQL isn't corrupted if present, behaviour isn't actually tested here
		test.concurrent('transaction mode: deferred', async ({ db }) => {
			await assertTransactionMode(db, 'deferred');
		});

		// Ensures config's SQL isn't corrupted if present, behaviour isn't actually tested here
		test.concurrent('transaction mode: immediate', async ({ db }) => {
			await assertTransactionMode(db, 'immediate');
		});

		// Ensures config's SQL isn't corrupted if present, behaviour isn't actually tested here
		test.concurrent('transaction mode: exclusive', async ({ db }) => {
			await assertTransactionMode(db, 'exclusive');
		});

		// Requires Turso database
		test.concurrent('transaction mode: concurrent is rejected', async ({ db }) => {
			const table = sqliteTable('tx_mode_concurrent', {
				id: integer('id').primaryKey(),
				v: integer('v').notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer primary key, v integer not null)`);

			try {
				let error: any;
				try {
					await db.transaction(async (tx: any) => {
						await tx.insert(table).values({ id: 1, v: 1 });
					}, { behavior: 'concurrent' });
				} catch (e) {
					error = e;
				}

				expect(String(error?.cause?.message ?? error?.message)).toContain(
					'Concurrent transactions are not supported by driver',
				);
				expect(await db.select().from(table)).toEqual([]);
			} finally {
				await db.run(sql`drop table ${table}`);
			}
		});

		test.concurrent('join subquery with join', async ({ db }) => {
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

			expect(mainQuery).toEqual([
				{
					ticket: { staffId: 1 },
					internal_staff: {
						internal_staff: { userId: 1 },
						custom_user: { id: 1 },
					},
				},
			]);

			await db.run(sql`drop table ${internalStaff}`);
			await db.run(sql`drop table ${customUser}`);
			await db.run(sql`drop table ${ticket}`);
		});

		test.concurrent('join view as subquery', async ({ db }) => {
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
			await db.run(
				sql`create view if not exists ${newYorkers} as ${getViewConfig(newYorkers).query}`,
			);

			await db.insert(users)
				.values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 2 },
					{ name: 'Jack', cityId: 1 },
					{ name: 'Jill', cityId: 2 },
				])
				.run();

			const sq = db.select().from(newYorkers).as('new_yorkers_sq');

			const result = await db
				.select()
				.from(users)
				.leftJoin(sq, eq(users.id, sq.id))
				.all();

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

			await db.run(sql`drop view ${newYorkers}`);
			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('insert with onConflict do nothing', async ({ db }) => {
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

			expect(res).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent(
			'insert with onConflict do nothing using composite pk',
			async ({ db }) => {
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
					.select({
						id: pkExampleTable.id,
						name: pkExampleTable.name,
						email: pkExampleTable.email,
					})
					.from(pkExampleTable)
					.where(eq(pkExampleTable.id, 1))
					.all();

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john@example.com' },
				]);
			},
		);

		test.concurrent(
			'insert with onConflict do nothing using target',
			async ({ db }) => {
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

				expect(res).toEqual([{ id: 1, name: 'John' }]);
			},
		);

		test.concurrent(
			'insert with onConflict do nothing using composite pk as target',
			async ({ db }) => {
				await db
					.insert(pkExampleTable)
					.values({ id: 1, name: 'John', email: 'john@example.com' })
					.run();

				await db
					.insert(pkExampleTable)
					.values({ id: 1, name: 'John', email: 'john1@example.com' })
					.onConflictDoNothing({
						target: [pkExampleTable.id, pkExampleTable.name],
					})
					.run();

				const res = await db
					.select({
						id: pkExampleTable.id,
						name: pkExampleTable.name,
						email: pkExampleTable.email,
					})
					.from(pkExampleTable)
					.where(eq(pkExampleTable.id, 1))
					.all();

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john@example.com' },
				]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/6531
		test.concurrent(
			'insert with onConflict do nothing using partial index as target',
			async ({ db }) => {
				const users = sqliteTable('users_on_conflict_do_nothing_where', {
					id: integer('id').primaryKey(),
					email: text('email').notNull(),
					deletedAt: integer('deleted_at'),
				});

				await db.run(sql`drop table if exists ${users}`);
				await db.run(sql`
					create table ${users} (
						id integer primary key,
						email text not null,
						deleted_at integer
					)
				`);
				await db.run(
					sql`create unique index users_on_conflict_do_nothing_where_email_idx on ${users} (email) where deleted_at is null`,
				);

				await db.insert(users).values({ id: 1, email: 'john@example.com', deletedAt: 1 }).run();
				await db.insert(users).values({ id: 2, email: 'john@example.com' }).run();

				await db
					.insert(users)
					.values({ id: 3, email: 'john@example.com' })
					.onConflictDoNothing({ target: users.email, where: isNull(users.deletedAt) })
					.run();

				const res = await db.select({ id: users.id }).from(users).orderBy(users.id).all();

				expect(res).toEqual([{ id: 1 }, { id: 2 }]);
			},
		);

		test.concurrent('insert with onConflict do update + targetWhere', async ({ db }) => {
			const table = sqliteTable('on_conflict_target_where', {
				id: integer('id').primaryKey(),
				email: text('email').notNull(),
				note: text('note'),
				deletedAt: integer('deleted_at'),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(
				sql`create table ${table} (id integer primary key, email text not null, note text, deleted_at integer)`,
			);
			await db.run(
				sql`create unique index ${
					sql.identifier(`${getTableName(table)}_email_idx`)
				} on ${table} (email) where deleted_at is null`,
			);

			await db.insert(table).values({ id: 1, email: 'john@example.com', deletedAt: 1 }).run();
			await db.insert(table).values({ id: 2, email: 'john@example.com' }).run();

			await db.insert(table).values({ id: 3, email: 'john@example.com' }).onConflictDoUpdate({
				target: table.email,
				targetWhere: isNull(table.deletedAt),
				set: { note: 'Updated' },
			}).run();

			expect(await db.select({ id: table.id, note: table.note }).from(table).orderBy(table.id).all()).toEqual([
				{ id: 1, note: null },
				{ id: 2, note: 'Updated' },
			]);
		});

		test.concurrent('insert with onConflict do update + setWhere', async ({ db }) => {
			const table = sqliteTable('on_conflict_set_where', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				version: integer('version').notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer primary key, name text not null, version integer not null)`);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]).run();

			await db.insert(table).values([{ id: 1, name: 'John1', version: 3 }, { id: 2, name: 'Jane1', version: 3 }])
				.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' }, setWhere: eq(table.version, 1) }).run();

			expect(await db.select().from(table).orderBy(table.id).all()).toEqual([
				{ id: 1, name: 'Updated', version: 1 },
				{ id: 2, name: 'Jane', version: 2 },
			]);
		});

		test.concurrent('insert with onConflict do update + where and targetWhere/setWhere throws', async ({ db }) => {
			const table = sqliteTable('on_conflict_throws', { id: integer('id').primaryKey(), name: text('name').notNull() });
			const message = 'You cannot use both "where" and "targetWhere"/"setWhere" at the same time';
			const insert = () => db.insert(table).values({ id: 1, name: 'John' });
			const where = eq(table.id, 1);

			expect(() => insert().onConflictDoUpdate({ target: table.id, set: { name: 'Jane' }, where, targetWhere: where }))
				.toThrowError(message);
			expect(() => insert().onConflictDoUpdate({ target: table.id, set: { name: 'Jane' }, where, setWhere: where }))
				.toThrowError(message);
		});

		test.concurrent('insert with onConflict returning', async ({ db }) => {
			const table = sqliteTable('on_conflict_returning', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				version: integer('version').notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer primary key, name text not null, version integer not null)`);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]).run();

			expect(
				await db.insert(table).values({ id: 1, name: 'Skipped', version: 3 }).onConflictDoNothing().returning().all(),
			).toEqual([]);
			expect(
				await db.insert(table).values({ id: 1, name: 'Updated', version: 3 }).onConflictDoUpdate({
					target: table.id,
					set: { name: 'Updated' },
				}).returning({ id: table.id, name: table.name }).all(),
			).toEqual([{ id: 1, name: 'Updated' }]);
			expect(
				await db.insert(table).values({ id: 2, name: 'Filtered', version: 3 }).onConflictDoUpdate({
					target: table.id,
					set: { name: 'Filtered' },
					setWhere: eq(table.version, 1),
				}).returning().all(),
			).toEqual([]);
			expect(
				await db.insert(table).values({ id: 3, name: 'Inserted', version: 3 }).onConflictDoNothing().returning({
					id: table.id,
				}).all(),
			).toEqual([{ id: 3 }]);
		});

		test.concurrent('insert with onConflict do update + excluded', async ({ db }) => {
			const table = sqliteTable('on_conflict_excluded', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				version: integer('version').notNull(),
			});

			await db.run(sql`drop table if exists ${table}`);
			await db.run(sql`create table ${table} (id integer primary key, name text not null, version integer not null)`);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]).run();

			await db.insert(table).values([{ id: 1, name: 'John1', version: 3 }, { id: 3, name: 'Bruce', version: 3 }])
				.onConflictDoUpdate({ target: table.id, set: { name: sql`excluded.${sql.identifier(table.name.name)}` } })
				.run();

			expect(await db.select().from(table).orderBy(table.id).all()).toEqual([
				{ id: 1, name: 'John1', version: 1 },
				{ id: 2, name: 'Jane', version: 2 },
				{ id: 3, name: 'Bruce', version: 3 },
			]);
		});

		test.concurrent('insert with onConflict do update', async ({ db }) => {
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

			expect(res).toEqual([{ id: 1, name: 'John1' }]);
		});

		test.concurrent(
			'insert with onConflict do update where',
			async ({ db }) => {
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
					.select({
						id: usersTable.id,
						name: usersTable.name,
						verified: usersTable.verified,
					})
					.from(usersTable)
					.where(eq(usersTable.id, 1))
					.all();

				expect(res).toEqual([{ id: 1, name: 'John1', verified: true }]);
			},
		);

		test.concurrent(
			'insert with onConflict do update using composite pk',
			async ({ db }) => {
				await db
					.insert(pkExampleTable)
					.values({ id: 1, name: 'John', email: 'john@example.com' })
					.run();

				await db
					.insert(pkExampleTable)
					.values({ id: 1, name: 'John', email: 'john@example.com' })
					.onConflictDoUpdate({
						target: [pkExampleTable.id, pkExampleTable.name],
						set: { email: 'john1@example.com' },
					})
					.run();

				const res = await db
					.select({
						id: pkExampleTable.id,
						name: pkExampleTable.name,
						email: pkExampleTable.email,
					})
					.from(pkExampleTable)
					.where(eq(pkExampleTable.id, 1))
					.all();

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john1@example.com' },
				]);
			},
		);

		test.concurrent(
			'insert with onConflict chained (.update -> .nothing)',
			async ({ db }) => {
				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'John Second',
							email: '2john@example.com',
						},
					])
					.run();

				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'Anthony',
							email: 'idthief@example.com',
						},
					])
					.onConflictDoUpdate({
						target: [
							conflictChainExampleTable.id,
							conflictChainExampleTable.name,
						],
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

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john1@example.com' },
					{
						id: 2,
						name: 'John Second',
						email: '2john@example.com',
					},
				]);
			},
		);

		test.concurrent(
			'insert with onConflict chained (.nothing -> .update)',
			async ({ db }) => {
				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'John Second',
							email: '2john@example.com',
						},
					])
					.run();

				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'Anthony',
							email: 'idthief@example.com',
						},
					])
					.onConflictDoUpdate({
						target: [
							conflictChainExampleTable.id,
							conflictChainExampleTable.name,
						],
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

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john1@example.com' },
					{
						id: 2,
						name: 'John Second',
						email: '2john@example.com',
					},
				]);
			},
		);

		test.concurrent(
			'insert with onConflict chained (.update -> .update)',
			async ({ db }) => {
				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'John Second',
							email: '2john@example.com',
						},
					])
					.run();

				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'Anthony',
							email: 'idthief@example.com',
						},
					])
					.onConflictDoUpdate({
						target: [
							conflictChainExampleTable.id,
							conflictChainExampleTable.name,
						],
						set: { email: 'john1@example.com' },
					})
					.onConflictDoUpdate({
						target: conflictChainExampleTable.id,
						set: { email: 'john2@example.com' },
					})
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

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john1@example.com' },
					{
						id: 2,
						name: 'John Second',
						email: 'john2@example.com',
					},
				]);
			},
		);

		test.concurrent(
			'insert with onConflict chained (.nothing -> .nothing)',
			async ({ db }) => {
				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'John Second',
							email: '2john@example.com',
						},
					])
					.run();

				await db
					.insert(conflictChainExampleTable)
					.values([
						{ id: 1, name: 'John', email: 'john@example.com' },
						{
							id: 2,
							name: 'Anthony',
							email: 'idthief@example.com',
						},
					])
					.onConflictDoNothing({
						target: [
							conflictChainExampleTable.id,
							conflictChainExampleTable.name,
						],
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

				expect(res).toEqual([
					{ id: 1, name: 'John', email: 'john@example.com' },
					{
						id: 2,
						name: 'John Second',
						email: '2john@example.com',
					},
				]);
			},
		);

		test.concurrent('insert undefined', async ({ db }) => {
			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name'),
			});

			await db.run(sql`drop table if exists ${users}`);

			await db.run(
				sql`create table ${users} (id integer primary key, name text)`,
			);

			await expect(
				(async () => {
					await db.insert(users).values({ name: undefined }).run();
				})(),
			).resolves.not.toThrowError();

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('update undefined', async ({ db }) => {
			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name'),
			});

			await db.run(sql`drop table if exists ${users}`);

			await db.run(
				sql`create table ${users} (id integer primary key, name text)`,
			);

			await expect(
				(async () => {
					await db.update(users).set({ name: undefined }).run();
				})(),
			).rejects.toThrowError();
			await expect(
				(async () => {
					await db.update(users).set({ id: 1, name: undefined }).run();
				})(),
			).resolves.not.toThrowError();

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent('async api - CRUD', async ({ db }) => {
			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name'),
			});

			await db.run(sql`drop table if exists ${users}`);

			await db.run(sql`create table ${users} (id integer primary key, name text)`);

			await db.insert(users).values({ id: 1, name: 'John' });

			const res = await db.select().from(users);

			expect(res).toEqual([{ id: 1, name: 'John' }]);

			await db.update(users).set({ name: 'John1' }).where(eq(users.id, 1));

			const res1 = await db.select().from(users);

			expect(res1).toEqual([{ id: 1, name: 'John1' }]);

			await db.delete(users).where(eq(users.id, 1));

			const res2 = await db.select().from(users);

			expect(res2).toEqual([]);

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent(
			'async api - insert + select w/ prepare + async execute',
			async ({ db }) => {
				const users = sqliteTable('users', {
					id: integer('id').primaryKey(),
					name: text('name'),
				});

				await db.run(sql`drop table if exists ${users}`);

				await db.run(sql`create table ${users} (id integer primary key, name text)`);

				const insertStmt = db
					.insert(users)
					.values({ id: 1, name: 'John' })
					.prepare();
				await insertStmt.execute();

				const selectStmt = db.select().from(users).prepare();
				const res = await selectStmt.execute();

				expect(res).toEqual([{ id: 1, name: 'John' }]);

				const updateStmt = db
					.update(users)
					.set({ name: 'John1' })
					.where(eq(users.id, 1))
					.prepare();
				await updateStmt.execute();

				const res1 = await selectStmt.execute();

				expect(res1).toEqual([{ id: 1, name: 'John1' }]);

				const deleteStmt = db.delete(users).where(eq(users.id, 1)).prepare();
				await deleteStmt.execute();

				const res2 = await selectStmt.execute();

				expect(res2).toEqual([]);

				await db.run(sql`drop table ${users}`);
			},
		);

		test.concurrent(
			'async api - insert + select w/ prepare + sync execute',
			async ({ db }) => {
				const users = sqliteTable('users', {
					id: integer('id').primaryKey(),
					name: text('name'),
				});

				await db.run(sql`drop table if exists ${users}`);

				await db.run(sql`create table ${users} (id integer primary key, name text)`);

				const insertStmt = db
					.insert(users)
					.values({ id: 1, name: 'John' })
					.prepare();
				await insertStmt.execute();

				const selectStmt = db.select().from(users).prepare();
				const res = await selectStmt.execute();

				expect(res).toEqual([{ id: 1, name: 'John' }]);

				const updateStmt = db
					.update(users)
					.set({ name: 'John1' })
					.where(eq(users.id, 1))
					.prepare();
				await updateStmt.execute();

				const res1 = await selectStmt.execute();

				expect(res1).toEqual([{ id: 1, name: 'John1' }]);

				const deleteStmt = db.delete(users).where(eq(users.id, 1)).prepare();
				await deleteStmt.execute();

				const res2 = await selectStmt.execute();

				expect(res2).toEqual([]);

				await db.run(sql`drop table ${users}`);
			},
		);

		test.concurrent('select + .get() for empty result', async ({ db }) => {
			const users = sqliteTable('users', {
				id: integer('id').primaryKey(),
				name: text('name'),
			});

			await db.run(sql`drop table if exists ${users}`);

			await db.run(sql`create table ${users} (id integer primary key, name text)`);

			const res = await db.select().from(users).where(eq(users.id, 1)).get();

			expect(res).toBeUndefined();

			await db.run(sql`drop table ${users}`);
		});

		test.concurrent(
			'set operations (union) from query builder with subquery',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.union(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table),
					)
					.orderBy(asc(sql`name`))
					.as('sq');

				const result = await db.select().from(sq).limit(5).offset(5);

				expect(result).toHaveLength(5);

				expect(result).toEqual([
					{ id: 2, name: 'London' },
					{ id: 7, name: 'Mary' },
					{ id: 1, name: 'New York' },
					{ id: 4, name: 'Peter' },
					{ id: 8, name: 'Sally' },
				]);

				await expect(async () => {
					await db.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable)
						.union(
							db
								.select({ id: users2Table.id, name: users2Table.name })
								.from(users2Table),
						)
						.orderBy(asc(sql`name`));
				}).rejects.toThrowError();
			},
		);

		test.concurrent('set operations (union) as function', async ({ db }) => {
			await setupSetOperationTest(db);

			const result = await union(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
			).orderBy(asc(sql`name`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 1, name: 'John' },
				{ id: 1, name: 'New York' },
			]);

			await expect(async () => {
				union(
					db
						.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable)
						.where(eq(citiesTable.id, 1)),
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
				).orderBy(asc(sql`name`));
			}).rejects.toThrowError();
		});

		test.concurrent(
			'set operations (union all) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.unionAll(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable),
					)
					.orderBy(asc(citiesTable.id))
					.limit(5)
					.offset(1);

				expect(result).toHaveLength(5);

				expect(result).toEqual([
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
					{ id: 3, name: 'Tampa' },
				]);

				await expect(async () => {
					await db.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable)
						.unionAll(
							db
								.select({ name: citiesTable.name, id: citiesTable.id })
								.from(citiesTable),
						)
						.orderBy(asc(citiesTable.id))
						.limit(5)
						.offset(1);
				}).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (union all) as function',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await unionAll(
					db
						.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable)
						.where(eq(citiesTable.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
				);

				expect(result).toHaveLength(3);

				expect(result).toEqual([
					{ id: 1, name: 'New York' },
					{ id: 1, name: 'John' },
					{ id: 1, name: 'John' },
				]);

				await expect(async () => {
					unionAll(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.where(eq(citiesTable.id, 1)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
					);
				}).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (intersect) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.intersect(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.where(gt(citiesTable.id, 1)),
					)
					.orderBy(asc(sql`name`));

				expect(result).toHaveLength(2);

				expect(result).toEqual([
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
				]);

				await expect(async () => {
					await db.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable)
						.intersect(
							db
								.select({ id: citiesTable.id, name: citiesTable.name })
								.from(citiesTable)
								.where(gt(citiesTable.id, 1)),
						)
						.orderBy(asc(sql`name`));
				}).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (intersect) as function',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await intersect(
					db
						.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable)
						.where(eq(citiesTable.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
				);

				expect(result).toHaveLength(0);

				expect(result).toEqual([]);

				await expect(async () => {
					intersect(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.where(eq(citiesTable.id, 1)),
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
					);
				}).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (except) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await db
					.select()
					.from(citiesTable)
					.except(db.select().from(citiesTable).where(gt(citiesTable.id, 1)));

				expect(result).toHaveLength(1);

				expect(result).toEqual([{ id: 1, name: 'New York' }]);

				await expect(async () => {
					await db.select()
						.from(citiesTable)
						.except(
							db
								.select({ name: users2Table.name, id: users2Table.id })
								.from(citiesTable)
								.where(gt(citiesTable.id, 1)),
						);
				}).rejects.toThrowError();
			},
		);

		test.concurrent('set operations (except) as function', async ({ db }) => {
			await setupSetOperationTest(db);

			const result = await except(
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable),
				db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
			).orderBy(asc(sql`id`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 2, name: 'London' },
				{ id: 3, name: 'Tampa' },
			]);

			await expect(async () => {
				except(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable),
					db
						.select({ id: citiesTable.id, name: citiesTable.name })
						.from(citiesTable)
						.where(eq(citiesTable.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
				).orderBy(asc(sql`id`));
			}).rejects.toThrowError();
		});

		test.concurrent(
			'set operations (mixed) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const result = await db
					.select()
					.from(citiesTable)
					.except(({ unionAll }) =>
						unionAll(
							db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
							db.select().from(citiesTable).where(eq(citiesTable.id, 2)),
						)
					);

				expect(result).toHaveLength(2);

				expect(result).toEqual([
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
				]);

				await expect(async () => {
					await db.select()
						.from(citiesTable)
						.except(({ unionAll }) =>
							unionAll(
								db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
								db
									.select({ name: citiesTable.name, id: citiesTable.id })
									.from(citiesTable)
									.where(eq(citiesTable.id, 2)),
							)
						);
				}).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (mixed all) as function with subquery',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = union(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
					except(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(gte(users2Table.id, 5)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 7)),
					),
					db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
				)
					.orderBy(asc(sql`id`))
					.as('sq');

				const result = await db.select().from(sq).limit(4).offset(1);

				expect(result).toHaveLength(4);

				expect(result).toEqual([
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
					{ id: 5, name: 'Ben' },
					{ id: 6, name: 'Jill' },
				]);

				await expect(async () => {
					union(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
						except(
							db
								.select({ id: users2Table.id, name: users2Table.name })
								.from(users2Table)
								.where(gte(users2Table.id, 5)),
							db
								.select({ id: users2Table.id, name: users2Table.name })
								.from(users2Table)
								.where(eq(users2Table.id, 7)),
						),
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(citiesTable)
							.where(gt(citiesTable.id, 1)),
					).orderBy(asc(sql`id`));
				}).rejects.toThrowError();
			},
		);

		test.concurrent('define constraints as array', async () => {
			const table = sqliteTable(
				'name',
				{
					id: int(),
				},
				(t) => [
					index('name').on(t.id),
					primaryKey({ columns: [t.id], name: 'custom' }),
				],
			);

			const { indexes, primaryKeys } = getTableConfig(table);

			expect(indexes.length).toBe(1);
			expect(primaryKeys.length).toBe(1);
		});

		test.concurrent(
			'define constraints as array inside third param',
			async () => {
				const table = sqliteTable(
					'name',
					{
						id: int(),
					},
					(t) => [
						index('name').on(t.id),
						primaryKey({ columns: [t.id], name: 'custom' }),
					],
				);

				const { indexes, primaryKeys } = getTableConfig(table);

				expect(indexes.length).toBe(1);
				expect(primaryKeys.length).toBe(1);
			},
		);

		test.concurrent('aggregate function: count', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: count() }).from(table);
			const result2 = await db.select({ value: count(table.a) }).from(table);
			const result3 = await db
				.select({ value: countDistinct(table.name) })
				.from(table);

			expect(result1[0]?.value).toBe(7);
			expect(result2[0]?.value).toBe(5);
			expect(result3[0]?.value).toBe(6);
		});

		test.concurrent('aggregate function: avg', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: avg(table.a) }).from(table);
			const result2 = await db
				.select({ value: avg(table.nullOnly) })
				.from(table);
			const result3 = await db
				.select({ value: avgDistinct(table.b) })
				.from(table);

			expect(result1[0]?.value).toBe('24');
			expect(result2[0]?.value).toBeNull();
			expect(result3[0]?.value).toBe('42.5');
		});

		test.concurrent('aggregate function: sum', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: sum(table.b) }).from(table);
			const result2 = await db
				.select({ value: sum(table.nullOnly) })
				.from(table);
			const result3 = await db
				.select({ value: sumDistinct(table.b) })
				.from(table);

			expect(result1[0]?.value).toBe('200');
			expect(result2[0]?.value).toBeNull();
			expect(result3[0]?.value).toBe('170');
		});

		test.concurrent('aggregate function: max', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: max(table.b) }).from(table);
			const result2 = await db
				.select({ value: max(table.nullOnly) })
				.from(table);

			expect(result1[0]?.value).toBe(90);
			expect(result2[0]?.value).toBeNull();
		});

		test.concurrent('aggregate function: min', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: min(table.b) }).from(table);
			const result2 = await db
				.select({ value: min(table.nullOnly) })
				.from(table);

			expect(result1[0]?.value).toBe(10);
			expect(result2[0]?.value).toBeNull();
		});

		test.concurrent(
			'test $onUpdateFn and $onUpdate works as $default',
			async ({ db }) => {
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

				await db
					.insert(usersOnUpdate)
					.values([
						{ name: 'John' },
						{ name: 'Jane' },
						{ name: 'Jack' },
						{ name: 'Jill' },
					]);
				const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

				const justDates = await db
					.select({ updatedAt })
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

				const response = await db
					.select({ ...rest })
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

				expect(response).toEqual([
					{ name: 'John', id: 1, updateCounter: 1, alwaysNull: null },
					{ name: 'Jane', id: 2, updateCounter: 1, alwaysNull: null },
					{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
					{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
				]);
				const msDelay = 1000;

				for (const eachUser of justDates) {
					expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
						Date.now() - msDelay,
					);
				}
			},
		);

		test.concurrent(
			'test $onUpdateFn and $onUpdate works updating',
			async ({ db }) => {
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

				await db
					.insert(usersOnUpdate)
					.values([
						{ name: 'John', alwaysNull: 'this will be null after updating' },
						{ name: 'Jane' },
						{ name: 'Jack' },
						{ name: 'Jill' },
					]);
				const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

				await db
					.update(usersOnUpdate)
					.set({ name: 'Angel' })
					.where(eq(usersOnUpdate.id, 1));
				await db
					.update(usersOnUpdate)
					.set({ updateCounter: null })
					.where(eq(usersOnUpdate.id, 2));

				const justDates = await db
					.select({ updatedAt })
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

				const response = await db
					.select({ ...rest })
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

				expect(response).toEqual([
					{ name: 'Angel', id: 1, updateCounter: 2, alwaysNull: null },
					{ name: 'Jane', id: 2, updateCounter: null, alwaysNull: null },
					{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
					{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
				]);
				const msDelay = 1000;

				for (const eachUser of justDates) {
					expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
						Date.now() - msDelay,
					);
				}
			},
		);

		test.concurrent(
			'test $onUpdateFn and $onUpdate works with sql value',
			async ({ db }) => {
				const users = sqliteTable('users_on_update', {
					id: integer('id').primaryKey({ autoIncrement: true }),
					name: text('name').notNull(),
					updatedAt: integer('updated_at')
						.notNull()
						.$onUpdate(
							() => sql`(strftime('%s', 'now') * 1000) + (strftime('%f', 'now') - strftime('%S', 'now')) * 1000`,
						),
				});

				await db.run(sql`drop table if exists ${users}`);
				await db.run(
					sql`
					create table ${users} (
						\`id\` integer primary key autoincrement,
						\`name\` text not null,
						\`updated_at\` integer not null
					)
				`,
				);

				const insertResp = await db
					.insert(users)
					.values({
						name: 'John',
					})
					.returning({
						updatedAt: users.updatedAt,
					});
				// The SQL value has millisecond precision. 100 ms rather than less leaves room for a database server whose
				// clock is a few milliseconds off this process's (Docker on macOS runs it in a VM).
				await new Promise((resolve) => setTimeout(resolve, 100));

				const now = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 100));
				const updateResp = await db
					.update(users)
					.set({
						name: 'John',
					})
					.returning({
						updatedAt: users.updatedAt,
					});

				expect(insertResp[0]?.updatedAt ?? 0).lessThan(now);
				expect(updateResp[0]?.updatedAt ?? 0).greaterThan(now);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5780
		test.concurrent('$onUpdateFn called only when needed', async ({ db, push }) => {
			let counter = 0;
			const table = sqliteTable('on_update_call_test', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				inc: integer('inc').$onUpdateFn(() => counter++),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${table}`);
			await push({ table });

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

		test.concurrent('$count separate', async ({ db }) => {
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

		test.concurrent('$count embedded', async ({ db }) => {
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

			const count = await db
				.select({
					count: db.$count(countTestTable),
				})
				.from(countTestTable);

			await db.run(sql`drop table ${countTestTable}`);

			expect(count).toStrictEqual([
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
			]);
		});

		test.concurrent('$count separate reuse', async ({ db }) => {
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

		test.concurrent('$count embedded reuse', async ({ db }) => {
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

			const count = db
				.select({
					count: db.$count(countTestTable),
				})
				.from(countTestTable);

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

		test.concurrent('$count separate with filters', async ({ db }) => {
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

		test.concurrent('$count embedded with filters', async ({ db }) => {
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

			const count = await db
				.select({
					count: db.$count(countTestTable, gt(countTestTable.id, 1)),
				})
				.from(countTestTable);

			await db.run(sql`drop table ${countTestTable}`);

			expect(count).toStrictEqual([
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
			]);
		});

		test.concurrent('update with limit and order by', async ({ db }) => {
			await db.insert(usersTable).values([
				{ name: 'Barry', verified: false },
				{ name: 'Alan', verified: false },
				{ name: 'Carl', verified: false },
			]);

			await db
				.update(usersTable)
				.set({ verified: true })
				.limit(2)
				.orderBy(asc(usersTable.name));

			const result = await db
				.select({ name: usersTable.name, verified: usersTable.verified })
				.from(usersTable)
				.orderBy(asc(usersTable.name));

			expect(result).toStrictEqual([
				{ name: 'Alan', verified: true },
				{ name: 'Barry', verified: true },
				{ name: 'Carl', verified: false },
			]);
		});

		test.concurrent('delete with limit and order by', async ({ db }) => {
			await db.insert(usersTable).values([
				{ name: 'Barry', verified: false },
				{ name: 'Alan', verified: false },
				{ name: 'Carl', verified: false },
			]);

			await db
				.delete(usersTable)
				.where(eq(usersTable.verified, false))
				.limit(1)
				.orderBy(asc(usersTable.name));

			const result = await db
				.select({ name: usersTable.name, verified: usersTable.verified })
				.from(usersTable)
				.orderBy(asc(usersTable.name));
			expect(result).toStrictEqual([
				{ name: 'Barry', verified: false },
				{ name: 'Carl', verified: false },
			]);
		});

		test.concurrent('cross join', async ({ db }) => {
			await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

			await db
				.insert(citiesTable)
				.values([{ name: 'Seattle' }, { name: 'New York City' }]);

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

		test.concurrent('RQB v2 simple find first - no rows', async ({ db }) => {
			try {
				await init(db);

				const result = await db.query.rqbUser.findFirst();

				expect(result).toStrictEqual(undefined);
			} finally {
				await clear(db);
			}
		});

		test.concurrent(
			'RQB v2 simple find first - multiple rows',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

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
			},
		);

		test.concurrent(
			'RQB v2 simple find first - with relation',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.insert(rqbPost).values([
						{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
						},
						{
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
						},
					]);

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
						posts: [
							{
								id: 1,
								userId: 1,
								createdAt: date,
								content: null,
							},
							{
								id: 2,
								userId: 1,
								createdAt: date,
								content: 'Has message this time',
							},
						],
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 simple find first - placeholders',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					const query = db.query.rqbUser
						.findFirst({
							where: {
								id: {
									eq: sql.placeholder('filter'),
								},
							},
							orderBy: {
								id: 'asc',
							},
						})
						.prepare();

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
			},
		);

		test.concurrent('RQB v2 simple find many - no rows', async ({ db }) => {
			try {
				await init(db);

				const result = await db.query.rqbUser.findMany();

				expect(result).toStrictEqual([]);
			} finally {
				await clear(db);
			}
		});

		test.concurrent(
			'RQB v2 simple find many - multiple rows',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					const result = await db.query.rqbUser.findMany({
						orderBy: {
							id: 'desc',
						},
					});

					expect(result).toStrictEqual([
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
					]);
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 simple find many - with relation',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.insert(rqbPost).values([
						{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
						},
						{
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
						},
					]);

					const result = await db.query.rqbPost.findMany({
						with: {
							author: true,
						},
						orderBy: {
							id: 'asc',
						},
					});

					expect(result).toStrictEqual([
						{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
							author: {
								id: 1,
								createdAt: date,
								name: 'First',
							},
						},
						{
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
							author: {
								id: 1,
								createdAt: date,
								name: 'First',
							},
						},
					]);
				} finally {
					await clear(db);
				}
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5323
		test.concurrent(
			'RQB v2 simple find many - with text pks',
			async ({ createDB, push }) => {
				const dmsGroups = sqliteTable('dms_groups', {
					id: text()
						.primaryKey()
						.$defaultFn(() => crypto.randomUUID()),
					name: text().notNull(),
					sort: int().notNull().default(99),
				});

				const dmsDocuments = sqliteTable('dms_documents', {
					id: text()
						.primaryKey()
						.$defaultFn(() => crypto.randomUUID()),
					name: text().notNull(),
					groupId: text().references(() => dmsGroups.id, {
						onDelete: 'set null',
					}),
				});

				const schema = { dmsGroups, dmsDocuments };

				const db = createDB(schema, (r) => ({
					dmsGroups: {
						documents: r.many.dmsDocuments(),
					},
					dmsDocuments: {
						group: r.one.dmsGroups({
							from: r.dmsDocuments.groupId,
							to: r.dmsGroups.id,
						}),
					},
				}));

				try {
					await push(schema);
					const groupId = '230a2c2f-59b3-4b64-98f3-d521020bc99c';
					await db.insert(dmsGroups).values({ id: groupId, name: 'group1' });

					await db.insert(dmsDocuments).values({
						id: '6fba1c11-3342-411f-a5ef-e6faf2aa95ec',
						name: 'document1',
						groupId,
					});

					const query = db.query.dmsGroups.findMany({
						with: {
							documents: true,
						},
						orderBy: (group) => [asc(group.sort)],
					});

					const groups = await query;

					const expectedGroups = [
						{
							id: '230a2c2f-59b3-4b64-98f3-d521020bc99c',
							name: 'group1',
							sort: 99,
							documents: [
								{
									id: '6fba1c11-3342-411f-a5ef-e6faf2aa95ec',
									name: 'document1',
									groupId: '230a2c2f-59b3-4b64-98f3-d521020bc99c',
								},
							],
						},
					];
					expect(groups).toStrictEqual(expectedGroups);
				} finally {
					try {
						await db.run(sql`DROP TABLE IF EXISTS ${dmsDocuments};`);
					} catch {
						null;
					}
					try {
						await db.run(sql`DROP TABLE IF EXISTS ${dmsGroups};`);
					} catch {
						null;
					}
				}
			},
		);

		test.concurrent(
			'RQB v2 simple find many - placeholders',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					const query = db.query.rqbUser
						.findMany({
							where: {
								id: {
									eq: sql.placeholder('filter'),
								},
							},
							orderBy: {
								id: 'asc',
							},
						})
						.prepare();

					const result = await query.execute({
						filter: 2,
					});

					expect(result).toStrictEqual([
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find first - no rows',
			async ({ db }) => {
				try {
					await init(db);

					await db.transaction(async (db) => {
						const result = await db.query.rqbUser.findFirst();

						expect(result).toStrictEqual(undefined);
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find first - multiple rows',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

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
			},
		);

		test.concurrent(
			'RQB v2 transaction find first - with relation',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.insert(rqbPost).values([
						{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
						},
						{
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
						},
					]);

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
							posts: [
								{
									id: 1,
									userId: 1,
									createdAt: date,
									content: null,
								},
								{
									id: 2,
									userId: 1,
									createdAt: date,
									content: 'Has message this time',
								},
							],
						});
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find first - placeholders',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.transaction(async (db) => {
						const query = db.query.rqbUser
							.findFirst({
								where: {
									id: {
										eq: sql.placeholder('filter'),
									},
								},
								orderBy: {
									id: 'asc',
								},
							})
							.prepare();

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
			},
		);

		test.concurrent(
			'RQB v2 transaction find many - no rows',
			async ({ db }) => {
				try {
					await init(db);

					await db.transaction(async (db) => {
						const result = await db.query.rqbUser.findMany();

						expect(result).toStrictEqual([]);
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find many - multiple rows',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.transaction(async (db) => {
						const result = await db.query.rqbUser.findMany({
							orderBy: {
								id: 'desc',
							},
						});

						expect(result).toStrictEqual([
							{
								id: 2,
								createdAt: date,
								name: 'Second',
							},
							{
								id: 1,
								createdAt: date,
								name: 'First',
							},
						]);
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find many - with relation',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.insert(rqbPost).values([
						{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
						},
						{
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
						},
					]);

					await db.transaction(async (db) => {
						const result = await db.query.rqbPost.findMany({
							with: {
								author: true,
							},
							orderBy: {
								id: 'asc',
							},
						});

						expect(result).toStrictEqual([
							{
								id: 1,
								userId: 1,
								createdAt: date,
								content: null,
								author: {
									id: 1,
									createdAt: date,
									name: 'First',
								},
							},
							{
								id: 2,
								userId: 1,
								createdAt: date,
								content: 'Has message this time',
								author: {
									id: 1,
									createdAt: date,
									name: 'First',
								},
							},
						]);
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent(
			'RQB v2 transaction find many - placeholders',
			async ({ db }) => {
				try {
					await init(db);

					const date = new Date(120000);

					await db.insert(rqbUser).values([
						{
							id: 1,
							createdAt: date,
							name: 'First',
						},
						{
							id: 2,
							createdAt: date,
							name: 'Second',
						},
					]);

					await db.transaction(async (db) => {
						const query = db.query.rqbUser
							.findMany({
								where: {
									id: {
										eq: sql.placeholder('filter'),
									},
								},
								orderBy: {
									id: 'asc',
								},
							})
							.prepare();

						const result = await query.execute({
							filter: 2,
						});

						expect(result).toStrictEqual([
							{
								id: 2,
								createdAt: date,
								name: 'Second',
							},
						]);
					});
				} finally {
					await clear(db);
				}
			},
		);

		test.concurrent('limit 0', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db.select().from(usersTable).limit(0);

			expect(users).toEqual([]);
		});

		test.concurrent('limit -1', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db.select().from(usersTable).limit(-1);

			expect(users.length).toBeGreaterThan(0);
		});

		// SQLite only accepts `offset` after `limit`, so every offset here comes with a limit
		test.concurrent('pagination: limit', async ({ db, push }) => {
			const items = sqliteTable('pagination_1', { id: integer('id').primaryKey() });
			await db.run(sql`DROP TABLE IF EXISTS ${items}`);
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(0).toSQL()).toStrictEqual({
				sql: 'select "id" from "pagination_1" order by "pagination_1"."id" limit ?',
				params: [0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(5)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().limit(10)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: limit with offset', async ({ db, push }) => {
			const items = sqliteTable('pagination_2', { id: integer('id').primaryKey() });
			await db.run(sql`DROP TABLE IF EXISTS ${items}`);
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(2).offset(0).toSQL()).toStrictEqual({
				sql: 'select "id" from "pagination_2" order by "pagination_2"."id" limit ? offset ?',
				params: [2, 0],
			});
			expect(await query().limit(0).offset(0)).toStrictEqual([]);
			expect(await query().limit(0).offset(2)).toStrictEqual([]);
			expect(await query().limit(2).offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(2).offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);
			expect(await query().limit(2).offset(4)).toStrictEqual([{ id: 5 }]);
			expect(await query().limit(2).offset(5)).toStrictEqual([]);
			expect(await query().limit(10).offset(3)).toStrictEqual([{ id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		// SQLite accepts `offset` only after `limit`, so an offset alone has to reach the database with a limit
		test.skipIf(postponed).concurrent(
			'pagination: offset without limit',
			async ({ db, push }) => {
				const items = sqliteTable('pagination_5', { id: integer('id').primaryKey() });
				await db.run(sql`DROP TABLE IF EXISTS ${items}`);
				await push({ items });
				await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
				const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

				expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
				expect(await query().offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
				expect(await query().offset(5)).toStrictEqual([]);
			},
		);

		test.concurrent('rowId: a number, rowId.big: a bigint', async ({ db, push }) => {
			const items = sqliteTable('row_id_1', { name: text('name').notNull() });
			await db.run(sql`DROP TABLE IF EXISTS ${items}`);
			await push({ items });
			await db.insert(items).values([{ name: 'a' }, { name: 'b' }]);

			const rows = await db.select({ id: rowId(), big: rowId.big(), name: items.name }).from(items).orderBy(rowId());
			expect(rows).toStrictEqual([{ id: 1, big: 1n, name: 'a' }, { id: 2, big: 2n, name: 'b' }]);
			expectTypeOf(rows).toEqualTypeOf<{ id: number; big: bigint; name: string }[]>();
			// what a `number` is for: both of these throw on a bigint
			expect(JSON.stringify(rows.map((row) => row.id + 1))).toBe('[2,3]');

			expect(await db.select({ name: items.name }).from(items).where(eq(rowId(), 2))).toStrictEqual([{ name: 'b' }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: placeholders', async ({ db, push }) => {
			const items = sqliteTable('pagination_3', { id: integer('id').primaryKey() });
			await db.run(sql`DROP TABLE IF EXISTS ${items}`);
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			const limitStmt = query().limit(sql.placeholder('limit')).prepare();
			expect(await limitStmt.all({ limit: 0 })).toStrictEqual([]);
			expect(await limitStmt.all({ limit: 2 })).toStrictEqual([{ id: 1 }, { id: 2 }]);

			const stmt = query().limit(sql.placeholder('limit')).offset(sql.placeholder('offset')).prepare();
			expect(await stmt.all({ limit: 0, offset: 0 })).toStrictEqual([]);
			expect(await stmt.all({ limit: 0, offset: 2 })).toStrictEqual([]);
			expect(await stmt.all({ limit: 2, offset: 0 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await stmt.all({ limit: 2, offset: 2 })).toStrictEqual([{ id: 3 }, { id: 4 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: set operations', async ({ db, push }) => {
			const items = sqliteTable('pagination_4', { id: integer('id').primaryKey() });
			await db.run(sql`DROP TABLE IF EXISTS ${items}`);
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () =>
				db.select({ id: items.id }).from(items).where(lt(items.id, 4)).union(
					db.select({ id: items.id }).from(items).where(gte(items.id, 3)),
				).orderBy(items.id);

			expect(query().limit(2).offset(0).toSQL()).toStrictEqual({
				sql:
					'select "id" from "pagination_4" where "pagination_4"."id" < ? union select "id" from "pagination_4" where "pagination_4"."id" >= ? order by "id" limit ? offset ?',
				params: [4, 3, 2, 0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(0).offset(0)).toStrictEqual([]);
			expect(await query().limit(2).offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(2).offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);

			const stmt = query().limit(sql.placeholder('limit')).offset(sql.placeholder('offset')).prepare();
			expect(await stmt.all({ limit: 0, offset: 0 })).toStrictEqual([]);
			expect(await stmt.all({ limit: 2, offset: 0 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await stmt.all({ limit: 2, offset: 3 })).toStrictEqual([{ id: 4 }, { id: 5 }]);
		});

		test.concurrent('column.as', async ({ db }) => {
			const users = sqliteTable('users_column_as', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities.id),
			});

			const cities = sqliteTable('cities_column_as', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			const ucView = sqliteView('cities_users_column_as_view').as((qb) =>
				qb
					.select({
						userId: users.id.as('user_id'),
						cityId: cities.id.as('city_id'),
						userName: users.name.as('user_name'),
						cityName: cities.name.as('city_name'),
					})
					.from(users)
					.leftJoin(cities, eq(cities.id, users.cityId))
			);

			try {
				await db.run(sql`CREATE TABLE IF NOT EXISTS ${cities} (
				\`id\` INTEGER PRIMARY KEY,
				\`name\` TEXT NOT NULL
			);`);

				await db.run(sql`CREATE TABLE IF NOT EXISTS ${users} (
				\`id\` INTEGER PRIMARY KEY,
				\`name\` TEXT NOT NULL,
				\`city_id\`  INTEGER REFERENCES ${cities}(\`id\`) 
			);`);

				await db.run(
					sql`CREATE VIEW IF NOT EXISTS ${ucView} AS SELECT ${users.id} as \`user_id\`, ${cities.id} as \`city_id\`, ${users.name} as \`user_name\`, ${cities.name} as \`city_name\` FROM ${users} LEFT JOIN ${cities} ON ${
						eq(
							cities.id,
							users.cityId,
						)
					};`,
				);

				const citiesInsRet = await db
					.insert(cities)
					.values([
						{
							id: 1,
							name: 'Firstistan',
						},
						{
							id: 2,
							name: 'Secondaria',
						},
					])
					.returning({
						cityId: cities.id.as('city_id'),
						cityName: cities.name.as('city_name'),
					});

				expect(citiesInsRet).toStrictEqual(
					expect.arrayContaining([
						{
							cityId: 1,
							cityName: 'Firstistan',
						},
						{
							cityId: 2,
							cityName: 'Secondaria',
						},
					]),
				);

				const usersInsRet = await db
					.insert(users)
					.values([
						{ id: 1, name: 'First', cityId: 1 },
						{
							id: 2,
							name: 'Second',
							cityId: 2,
						},
						{
							id: 3,
							name: 'Third',
						},
					])
					.returning({
						userId: users.id.as('user_id'),
						userName: users.name.as('users_name'),
						userCityId: users.cityId,
					});

				expect(usersInsRet).toStrictEqual(
					expect.arrayContaining([
						{ userId: 1, userName: 'First', userCityId: 1 },
						{
							userId: 2,
							userName: 'Second',
							userCityId: 2,
						},
						{
							userId: 3,
							userName: 'Third',
							userCityId: null,
						},
					]),
				);

				const joinSelectReturn = await db
					.select({
						userId: users.id.as('user_id'),
						cityId: cities.id.as('city_id'),
						userName: users.name.as('user_name'),
						cityName: cities.name.as('city_name'),
					})
					.from(users)
					.leftJoin(cities, eq(cities.id, users.cityId));

				expect(joinSelectReturn).toStrictEqual(
					expect.arrayContaining([
						{
							userId: 1,
							userName: 'First',
							cityId: 1,
							cityName: 'Firstistan',
						},
						{
							userId: 2,
							userName: 'Second',
							cityId: 2,
							cityName: 'Secondaria',
						},
						{
							userId: 3,
							userName: 'Third',
							cityId: null,
							cityName: null,
						},
					]),
				);

				const viewSelectReturn = await db.select().from(ucView);

				expect(viewSelectReturn).toStrictEqual(
					expect.arrayContaining([
						{
							userId: 1,
							userName: 'First',
							cityId: 1,
							cityName: 'Firstistan',
						},
						{
							userId: 2,
							userName: 'Second',
							cityId: 2,
							cityName: 'Secondaria',
						},
						{
							userId: 3,
							userName: 'Third',
							cityId: null,
							cityName: null,
						},
					]),
				);

				const viewJoinReturn = await db
					.select({
						userId: ucView.userId.as('user_id_ucv'),
						cityId: cities.id.as('city_id'),
						userName: ucView.userName.as('user_name_ucv'),
						cityName: cities.name.as('city_name'),
					})
					.from(ucView)
					.leftJoin(cities, eq(cities.id, ucView.cityId));

				expect(viewJoinReturn).toStrictEqual(
					expect.arrayContaining([
						{
							userId: 1,
							userName: 'First',
							cityId: 1,
							cityName: 'Firstistan',
						},
						{
							userId: 2,
							userName: 'Second',
							cityId: 2,
							cityName: 'Secondaria',
						},
						{
							userId: 3,
							userName: 'Third',
							cityId: null,
							cityName: null,
						},
					]),
				);
			} finally {
				await db.run(sql`DROP TABLE IF EXISTS ${users};`);
				await db.run(sql`DROP TABLE IF EXISTS ${cities};`);
				await db.run(sql`DROP VIEW IF EXISTS ${ucView};`);
			}
		});

		test.concurrent('all types', async ({ db, push }) => {
			await db.run(sql.raw(dropAllTypes('all_types')));
			await push({ allTypesTable });

			await db.insert(allTypesTable).values(allTypesInput);

			const rawRes = await db.select().from(allTypesTable);

			expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
			expect(rawRes).toStrictEqual([allTypesData]);
			await assertJsonNodes(db, allTypesTable, [allTypesData]);

			await assertAllTypesUnions(db, allTypesTable);
			await assertAllTypesBounds(db);
			await assertAllTypesTemporalBounds(db);
		});

		test.concurrent('all types ~codecs~', async ({ createDB, push }) => {
			const allTypesTable = allTypesCodecsTable;
			const db = createDB({ allTypesTable, ...boundsSchema }, (r) => ({
				...allTypesRelations(r),
				...boundsRelations(r),
			}));

			await db.run(sql.raw(dropAllTypes('all_types_cdcs')));
			await push({ allTypesTable });

			await db.insert(allTypesTable).values(allTypesInput);

			const columns = getColumns(allTypesTable);

			const queryRaw = await fetchDecodedQueryRows<Record<string, unknown>>(
				db as any,
				db.select(
					Object.fromEntries(Object.entries(getTableColumns(allTypesTable)).map(([k, v]) => [k, v.as(v.name)])),
				).from(allTypesTable).getSQL(),
			);
			const queryRes = normalizeDataWithDbCodecs({ db, columns, data: queryRaw, mode: 'query' })[0];

			const rqbRaw = await fetchDecodedQueryRows<Record<string, unknown> & { self: string }>(
				db as any,
				db.query.allTypesTable.findFirst({
					with: {
						self: true,
					},
				}).getSQL(),
			);
			const { self: relationRaw, ...rootRaw } = rqbRaw[0]!;

			const relationRes = normalizeDataWithDbCodecs({ db, columns, data: relationRaw, mode: 'json' })[0]!;
			const rootRes = normalizeDataWithDbCodecs({ db, columns, data: [rootRaw], mode: 'query' })[0]!;

			expect(queryRes).toStrictEqual(allTypesData);
			expect(relationRes).toStrictEqual(allTypesData);
			expect(rootRes).toStrictEqual(allTypesData);

			await assertAllTypesUnions(db as any);
			await assertAllTypesBounds(db as any, { rqb: true });
			await assertAllTypesTemporalBounds(db as any, { rqb: true });
		});

		test.concurrent('all types ~json~', async ({ db, push }) => {
			const table = sqliteTable('all_types_json', {
				id: integer('id').primaryKey(),
				jsonText: text('jsonText', { mode: 'json' }),
				jsonBlob: blob('jsonBlob', { mode: 'json' }),
			});
			await db.run(sql`drop table if exists ${table}`);
			await push({ table });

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

		test.concurrent('concat, substring expressions', async ({ db, push }) => {
			const users = sqliteTable('expr_concat_substring', {
				id: integer('id').primaryKey(),
				first: text('first').notNull(),
				last: text('last').notNull(),
			});

			await db.run(sql`drop table if exists ${users}`);
			await push({ users });

			await db.insert(users).values([{ id: 1, first: 'Johnathan', last: 'Doe' }, {
				id: 2,
				first: 'Jane',
				last: 'Roe',
			}]);

			const res = await db.select({
				withString: concat(users.first, '!'),
				withColumn: concat(users.first, users.last),
				withSql: concat(users.first, sql`'.'`),
				from: substring(users.first, 3),
				for: substring(users.first, 1, 2),
				fromFor: substring(users.first, 2, 3),
				fromSql: substring(users.first, sql`${users.id} + 1`),
				fromForSql: substring(users.first, sql`${users.id} + 1`, users.id),
				bigFrom: substring(users.first, 9223372036854775807n),
				bigFor: substring(users.first, 2, 9223372036854775807n),
			}).from(users).orderBy(users.id);

			expect(res).toStrictEqual([
				{
					withString: 'Johnathan!',
					withColumn: 'JohnathanDoe',
					withSql: 'Johnathan.',
					from: 'hnathan',
					for: 'Jo',
					fromFor: 'ohn',
					fromSql: 'ohnathan',
					fromForSql: 'o',
					bigFrom: '',
					bigFor: 'ohnathan',
				},
				{
					withString: 'Jane!',
					withColumn: 'JaneRoe',
					withSql: 'Jane.',
					from: 'ne',
					for: 'Ja',
					fromFor: 'ane',
					fromSql: 'ne',
					fromForSql: 'ne',
					bigFrom: '',
					bigFor: 'ane',
				},
			]);

			const filtered = await db.select({ id: users.id }).from(users).where(
				and(eq(concat(users.first, ' Doe'), 'Johnathan Doe'), eq(substring(users.first, 1, 4), 'John')),
			);

			expect(filtered).toStrictEqual([{ id: 1 }]);

			const prepared = db.select({
				withString: concat(users.first, sql.placeholder('suffix')),
				from: substring(users.first, sql.placeholder('from')),
				fromFor: substring(users.first, sql.placeholder('from'), sql.placeholder('for')),
				bigFrom: substring(users.first, sql.placeholder('bigFrom')),
				bigFor: substring(users.first, sql.placeholder('from'), sql.placeholder('bigFor')),
			}).from(users).where(eq(users.id, 1)).prepare();

			expect(
				await prepared.execute({
					suffix: '!',
					from: 2,
					for: 3,
					bigFrom: 9223372036854775807n,
					bigFor: 9223372036854775807n,
				}),
			).toStrictEqual([{
				withString: 'Johnathan!',
				from: 'ohnathan',
				fromFor: 'ohn',
				bigFrom: '',
				bigFor: 'ohnathan',
			}]);
		});
	});

	test.concurrent('sql.identifier escape', async () => {
		const dialect = new SQLiteDialect();
		const userInput = 'id" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
		const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
		const str = dialect.sqlToQuery(query);
		expect(str.sql).toBe(
			'SELECT * FROM "users" ORDER BY "id"" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--" ASC',
		);
	});

	test.concurrent('table configs: unique third param', () => {
		const cities1Table = sqliteTable(
			'cities1',
			{
				id: int('id').primaryKey(),
				name: text('name').notNull(),
				state: text('state'),
			},
			(t) => [
				unique().on(t.name, t.state),
				unique('custom').on(t.name, t.state),
			],
		);

		const tableConfig = getTableConfig(cities1Table);

		expect(tableConfig.uniqueConstraints).toHaveLength(2);

		expect(
			tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name),
		).toEqual(['name', 'state']);
		expect(tableConfig.uniqueConstraints[0]?.name).toEqual(
			uniqueKeyName(
				cities1Table,
				tableConfig.uniqueConstraints[0]?.columns?.map(
					(column) => column.name,
				) ?? [],
			),
		);

		expect(
			tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name),
		).toEqual(['name', 'state']);
		expect(tableConfig.uniqueConstraints[1]?.name).toBe('custom');
	});

	test.concurrent('table configs: unique in column', () => {
		const cities1Table = sqliteTable('cities1', {
			id: int('id').primaryKey(),
			name: text('name').notNull().unique(),
			state: text('state').unique('custom'),
			field: text('field').unique(),
		});

		const tableConfig = getTableConfig(cities1Table);

		const columnName = tableConfig.columns.find((it) => it.name === 'name');
		expect(columnName?.isUnique).toBeTruthy();
		expect(columnName?.uniqueName).toBe(undefined);

		const columnState = tableConfig.columns.find((it) => it.name === 'state');
		expect(columnState?.isUnique).toBeTruthy();
		expect(columnState?.uniqueName).toBe('custom');

		const columnField = tableConfig.columns.find((it) => it.name === 'field');
		expect(columnField?.isUnique).toBeTruthy();
		expect(columnField?.uniqueName).toBe(undefined);
	});

	test.concurrent('update ... from', async ({ db }) => {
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

		await db
			.insert(citiesTable)
			.values([{ name: 'New York City' }, { name: 'Seattle' }]);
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

		expect(result).toStrictEqual([
			{
				id: 1,
				name: 'John',
				cityId: 2,
			},
		]);
	});

	test.concurrent('update ... from with alias', async ({ db }) => {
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

		await db
			.insert(citiesTable)
			.values([{ name: 'New York City' }, { name: 'Seattle' }]);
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

		expect(result).toStrictEqual([
			{
				id: 1,
				name: 'John',
				cityId: 2,
			},
		]);

		await db.run(sql`drop table if exists \`users2\``);
	});

	test.concurrent('update ... from with join', async ({ db }) => {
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
			cityId: integer('city_id')
				.notNull()
				.references(() => cities.id),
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

		await db
			.insert(states)
			.values([{ name: 'New York' }, { name: 'Washington' }]);
		await db
			.insert(cities)
			.values([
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

		expect(result1).toStrictEqual([
			{
				id: 1,
				name: 'John',
				cityId: 2,
			},
		]);
		expect(result2).toStrictEqual([
			{
				id: 3,
				name: 'Jack',
				cityId: 3,
			},
		]);
	});

	test.concurrent('insert into ... select', async ({ db }) => {
		const notifications = sqliteTable('notifications_insert_into', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			sentAt: integer('sent_at', { mode: 'timestamp' })
				.notNull()
				.default(sql`current_timestamp`),
			message: text('message').notNull(),
		});
		const users = sqliteTable('users_insert_into', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
		});
		const userNotications = sqliteTable(
			'user_notifications_insert_into',
			{
				userId: integer('user_id')
					.notNull()
					.references(() => users.id, { onDelete: 'cascade' }),
				notificationId: integer('notification_id')
					.notNull()
					.references(() => notifications.id, { onDelete: 'cascade' }),
			},
			(t) => [primaryKey({ columns: [t.userId, t.notificationId] })],
		);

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
		await db
			.insert(users)
			.values([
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

	test.concurrent(
		'insert into ... select with keys in different order',
		async ({ db }) => {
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
		},
	);

	// https://github.com/drizzle-team/drizzle-orm/issues/3608
	test.concurrent('insert into ... select with generated column', async ({ db }) => {
		const users1 = sqliteTable('users1_iswgc', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
		});
		const users2 = sqliteTable('users2_iswgc', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists users1_iswgc`);
		await db.run(sql`drop table if exists users2_iswgc`);
		await db.run(sql`
			create table users1_iswgc (
				id integer primary key autoincrement,
				name text not null
			)
		`);
		await db.run(sql`
			create table users2_iswgc (
				id integer primary key autoincrement,
				name text not null
			)
		`);

		await db.insert(users1).values([
			{ name: 'Alice' },
			{ name: 'Bob' },
			{ name: 'Charlie' },
		]);

		const result1 = await db.insert(users2).select(db.select({ name: users1.name }).from(users1))
			.returning();

		expect(result1).toStrictEqual([
			{ id: 1, name: 'Alice' },
			{ id: 2, name: 'Bob' },
			{ id: 3, name: 'Charlie' },
		]);

		// @ts-expect-error
		expect(() => db.insert(users2).select(db.select({ name: users1.name, unknown: users1.id }).from(users1)))
			.toThrowError();
	});

	test.concurrent('Object keys as column names', async ({ db }) => {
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

		expect(result).toEqual([{ id: 2, name: 'Jane' }]);

		await db.run(sql`drop table users`);
	});

	test.concurrent('sql operator as cte', async ({ db }) => {
		const users = sqliteTable('users', {
			id: integer('id').primaryKey({ autoIncrement: true }),
			name: text('name').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await db.run(
			sql`create table ${users} (id integer not null primary key autoincrement, name text not null)`,
		);
		await db.insert(users).values([{ name: 'John' }, { name: 'Jane' }]);

		const sq1 = db
			.$with('sq', {
				userId: users.id,
				data: {
					name: users.name,
				},
			})
			.as(sql`select * from ${users} where ${users.name} = 'John'`);
		const result1 = await db.with(sq1).select().from(sq1);

		const sq2 = db
			.$with('sq', {
				userId: users.id,
				data: {
					name: users.name,
				},
			})
			.as(() => sql`select * from ${users} where ${users.name} = 'Jane'`);
		const result2 = await db.with(sq2).select().from(sq1);

		expect(result1).toEqual([{ userId: 1, data: { name: 'John' } }]);
		expect(result2).toEqual([{ userId: 2, data: { name: 'Jane' } }]);
	});

	test.concurrent('placeholder + sql dates', async ({ db }) => {
		const dateTable = sqliteTable('dates_placeholder_test', (t) => ({
			id: t.integer('id').primaryKey().notNull(),
			unix: t
				.integer('unix_date', {
					mode: 'timestamp',
				})
				.notNull(),
			ms: t
				.integer('ms_date', {
					mode: 'timestamp_ms',
				})
				.notNull(),
		}));

		await db.run(sql`DROP TABLE IF EXISTS ${dateTable};`);
		await db.run(sql`CREATE TABLE ${dateTable} (
			id INTEGER PRIMARY KEY NOT NULL,
			unix_date INTEGER NOT NULL,
			ms_date INTEGER NOT NULL
		);`);

		const msDate = new Date();
		const unixDate = new Date(Math.floor(msDate.getTime() / 1000) * 1000);

		const initial = await db
			.insert(dateTable)
			.values([
				{
					id: 1,
					unix: unixDate,
					ms: msDate,
				},
				{
					id: 2,
					unix: sql.placeholder('unixOne'),
					ms: sql.placeholder('msOne'),
				},
				{
					id: 3,
					unix: sql.placeholder('unixTwo'),
					ms: sql.placeholder('msTwo'),
				},
				{
					id: 4,
					unix: sql`${unixDate.getTime() / 1000}`,
					ms: sql`${msDate.getTime()}`,
				},
			])
			.returning()
			.all({
				unixOne: unixDate,
				unixTwo: unixDate.getTime() / 1000,
				msOne: msDate,
				msTwo: msDate.getTime(),
			});

		const updated = await db
			.update(dateTable)
			.set({
				unix: sql`${unixDate.getTime() / 1000}`,
				ms: sql`${msDate.getTime()}`,
			})
			.returning();

		expect(initial).toStrictEqual([
			{
				id: 1,
				unix: unixDate,
				ms: msDate,
			},
			{
				id: 2,
				unix: unixDate,
				ms: msDate,
			},
			{
				id: 3,
				unix: unixDate,
				ms: msDate,
			},
			{
				id: 4,
				unix: unixDate,
				ms: msDate,
			},
		]);

		expect(updated).toStrictEqual(initial);
	});

	test.concurrent(
		'integer default as string for timestamps',
		async ({ db }) => {
			const integerDefAsString = sqliteTable('integer_def_as_string', {
				id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
				timest: integer({ mode: 'timestamp' }).default(new Date('2023-12-12')),
				timest_ms: integer({ mode: 'timestamp_ms' }).default(
					new Date('2023-12-12'),
				),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${integerDefAsString};`);
			await db.run(sql`CREATE TABLE ${integerDefAsString} (
			timest integer DEFAULT '"2023-12-12T00:00:00.000Z"',
			timest_ms integer DEFAULT '"2023-12-12T00:00:00.000Z"',
			id integer PRIMARY KEY
		);`);

			await db.run(sql`INSERT INTO ${integerDefAsString} (\`id\`) VALUES (1);`);

			const res = await db.select().from(integerDefAsString);

			expect(res).toStrictEqual([
				{
					id: 1,
					timest: new Date('2023-12-12T00:00:00.000Z'),
					timest_ms: new Date('2023-12-12T00:00:00.000Z'),
				},
			]);
		},
	);

	// https://github.com/drizzle-team/drizzle-orm/issues/4875
	test.concurrent('select aliased view', async ({ db }) => {
		const productionJobTable = sqliteTable('production_job', {
			id: text('id').primaryKey(),
			name: text('name'),
		});

		const rfidTagTable = sqliteTable('rfid_tag', {
			createdAt: integer('created_at', {
				mode: 'timestamp',
			})
				.notNull()
				.default(sql`now()`),
			epc: text('epc').notNull(),
			locationId: text('location_id').notNull(),
			id: text('id')
				.notNull()
				.unique()
				.$default(() => 'abc'),
		});

		const productionJobWithLocationView = sqliteView(
			'production_job_with_location',
		).as((qb) => {
			const productionColumns = getColumns(productionJobTable);
			const sub = qb.selectDistinct().from(rfidTagTable).as('r');
			return qb
				.select({
					...productionColumns,
					locationId: sub.locationId,
					tagId: sub.id.as('tag_id'),
					tagCreatedAt: sub.createdAt.as('tag_created_at'),
				})
				.from(productionJobTable)
				.leftJoin(
					sub,
					and(
						eq(productionJobTable.id, sql`LTRIM(${sub.epc}, '0')`),
						sql`${sub.epc} ~ '^0?[0-9]+'`,
					),
				);
		});

		const sub = alias(productionJobWithLocationView, 'p'); // if select from "productionJobWithLocationView" (not from alias), it works as expected

		const query = db.select().from(sub);
		expect(query.toSQL().sql).toStrictEqual(
			(<{ dialect: SQLiteDialect }> (<any> db)).dialect.sqlToQuery(
				sql`select ${sql.identifier('id')}, ${sql.identifier('name')}, ${sql.identifier('location_id')}, ${
					sql.identifier(
						'tag_id',
					)
				}, ${sql.identifier('tag_created_at')} from ${sql.identifier('production_job_with_location')} ${
					sql.identifier(
						'p',
					)
				}`,
			).sql,
		);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/4612
	test.concurrent('select with inline params in sql', async ({ db }) => {
		const users = sqliteTable('users_115', {
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});

		const query = db.select({ sum: sql`sum(${3})`.inlineParams() }).from(users);

		expect(query.toSQL()).toStrictEqual({
			sql: 'select sum(3) from "users_115"',
			params: [],
		});
	});

	test.concurrent('Mappers: - correct mappers enabled', async ({ db, push, createDB }) => {
		const jitDb = createDB({}, () => ({}), true);

		const dialect: SQLiteDialect = (<any> db).dialect;
		const jitDialect: SQLiteDialect = (<any> jitDb).dialect;

		expect(dialect.mapperGenerators.relationalRows === makeDefaultRqbMapper).toStrictEqual(true);
		expect(dialect.mapperGenerators.rows === makeDefaultQueryMapper).toStrictEqual(true);
		expect(jitDialect.mapperGenerators.relationalRows === makeJitRqbMapper).toStrictEqual(true);
		expect(jitDialect.mapperGenerators.rows === makeJitQueryMapper).toStrictEqual(true);
	});

	const mappersDate = new Date('2026-04-02T00:00:00.000Z');

	test('Query error wrapping', async ({ db }) => {
		await expect(async () =>
			await db.insert(usersTable).values([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]).run()
		)
			.rejects.toBeInstanceOf(DrizzleQueryError);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5939
	test('Query error params', async ({ createDB }) => {
		const queries = [
			{ query: sql`select * from params_in_errors_missing where id = ${'S3CRET'}`, params: ['S3CRET'] },
			{
				query: sql`insert into ${usersTable} (id, name) values (${1}, ${'First'}), (${1}, ${'Second'}) returning id`,
				params: [1, 'First', 1, 'Second'],
			},
		];

		for (const paramsInErrors of [undefined, false, true]) {
			const db = createDB({}, () => ({}), undefined, paramsInErrors);

			for (const { query, params } of queries) {
				for (
					const run of [
						() => db.get(query),
						() => db.all(query),
						() => db.run(query),
						() => db.values(query),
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
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5939
	test('Query error params - transaction', async ({ createDB }) => {
		const queries = [
			{ query: sql`select * from params_in_errors_missing where id = ${'S3CRET'}`, params: ['S3CRET'] },
			{
				query: sql`insert into ${usersTable} (id, name) values (${1}, ${'First'}), (${1}, ${'Second'}) returning id`,
				params: [1, 'First', 1, 'Second'],
			},
		];

		for (const paramsInErrors of [undefined, false, true]) {
			const db = createDB({}, () => ({}), undefined, paramsInErrors);

			for (const { query, params } of queries) {
				for (
					const run of [
						() =>
							db.transaction(async (tx) => {
								await tx.get(query);
							}),
						() =>
							db.transaction(async (tx) => {
								await tx.all(query);
							}),
						() =>
							db.transaction(async (tx) => {
								await tx.run(query);
							}),
						() =>
							db.transaction(async (tx) => {
								await tx.values(query);
							}),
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
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5939
	test('Query error params - sync transaction', async ({ createDB }) => {
		const queries = [
			{ query: sql`select * from params_in_errors_missing where id = ${'S3CRET'}`, params: ['S3CRET'] },
			{
				query: sql`insert into ${usersTable} (id, name) values (${1}, ${'First'}), (${1}, ${'Second'}) returning id`,
				params: [1, 'First', 1, 'Second'],
			},
		];

		for (const paramsInErrors of [undefined, false, true]) {
			const db = createDB({}, () => ({}), undefined, paramsInErrors);

			for (const { query, params } of queries) {
				for (
					const run of [
						() =>
							db.transaction((tx) => {
								tx.get(query);
							}),
						() =>
							db.transaction((tx) => {
								tx.all(query);
							}),
						() =>
							db.transaction((tx) => {
								tx.run(query);
							}),
						() =>
							db.transaction((tx) => {
								tx.values(query);
							}),
					]
				) {
					let error: any;
					try {
						run();
					} catch (e) {
						error = e;
					}

					expect(error).toBeInstanceOf(DrizzleQueryError);
					expect(error.params).toStrictEqual(paramsInErrors ? params : undefined);
					expect(error.message).toBe(
						paramsInErrors ? `Failed query: ${error.query}\nparams: ${params}` : `Failed query: ${error.query}`,
					);
				}
			}
		}
	});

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
		// https://github.com/drizzle-team/drizzle-orm/issues/1603
		test.concurrent(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const orgs = sqliteTable((jit ? 'issue1603_orgs_jit' : 'issue1603_orgs') as 'issue1603_orgs', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
			}));
			const branding = sqliteTable(
				(jit ? 'issue1603_branding_jit' : 'issue1603_branding') as 'issue1603_branding',
				(t) => ({
					id: t.integer('id').primaryKey(),
					orgId: t.integer('org_id').references(() => orgs.id),
					logo: t.text('logo'),
					panelBackground: t.text('panel_background'),
				}),
			);

			const db = jit ? createDB({ orgs, branding }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${branding};`);
			await db.run(sql`DROP TABLE IF EXISTS ${orgs};`);
			await push({ orgs, branding });

			await db.insert(orgs).values([{ id: 1, name: 'Acme' }, { id: 2, name: 'NoBranding' }]);
			await db.insert(branding).values({ id: 1, orgId: 1, logo: null, panelBackground: '#1a8cff' });

			const withBranding = await db.select({
				name: orgs.name,
				branding: { logo: branding.logo, panelBackground: branding.panelBackground },
			}).from(orgs).leftJoin(branding, eq(orgs.id, branding.orgId)).where(eq(orgs.id, 1));

			expect(withBranding).toStrictEqual([{
				name: 'Acme',
				branding: { logo: null, panelBackground: '#1a8cff' },
			}]);

			const withoutBranding = await db.select({
				name: orgs.name,
				branding: { logo: branding.logo, panelBackground: branding.panelBackground },
			}).from(orgs).leftJoin(branding, eq(orgs.id, branding.orgId)).where(eq(orgs.id, 2));

			expect(withoutBranding).toStrictEqual([{ name: 'NoBranding', branding: null }]);
		});

		test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async ({ db, push, createDB }) => {
			await resetDeepNullification(db);
			await push(dnPushSchema);
			await runDeepNullification(jit ? createDB(dnTables, () => ({}), true) : db);
		});

		test.concurrent(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_1' : 'mappers_users_1') as 'mappers_users_1', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const db = jit ? createDB({}, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });

			const result = await db.select().from(users);

			expect(result).toStrictEqual([]);
		});

		test.concurrent(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_2' : 'mappers_users_2') as 'mappers_users_2', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const db = jit ? createDB({}, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });

			await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}]).returning();

			const selected = await db.select({ name: users.name }).from(users);

			expect(selected).toStrictEqual([{ name: 'First' }]);
		});

		test.concurrent(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_3' : 'mappers_users_3') as 'mappers_users_3', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const db = jit ? createDB({}, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });

			await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}]).returning();

			const selected = await db.select({ isBanned: users.isBanned }).from(users);

			expect(selected).toStrictEqual([{ isBanned: null }]);
		});

		test.concurrent(`Mappers: insert returning all + select + update returning + delete returning${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_4' : 'mappers_users_4') as 'mappers_users_4', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const db = jit ? createDB({}, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });

			const inserted = await db.insert(users).values([{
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
			}]).returning();

			const selected = await db.select().from(users);

			const updated = await db.update(users).set({
				isBanned: false,
			}).where(eq(users.id, 2)).returning();

			// Driver bug bypass for `sqlite-cloud` driver
			const deleted = await db.delete(users).where(sql`true`).returning();

			expect(inserted).toStrictEqual([{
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
			expect(updated).toStrictEqual([{
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: false,
			}]);
			expect(deleted).toStrictEqual(expect.arrayContaining([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
				isBanned: null,
			}, {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: false,
			}, {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
				isBanned: null,
			}]));
		});

		test.concurrent(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_5' : 'mappers_users_5') as 'mappers_users_5', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const posts = sqliteTable((jit ? 'jit_mappers_posts_1' : 'mappers_posts_1') as 'mappers_posts_1', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.numeric('author_id', { mode: 'number' }).references(() => users.id),
				content: t.text('content'),
			}));

			const db = jit ? createDB({}, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users, posts });

			await db.insert(users).values([{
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
			}]).returning();
			await db.insert(posts).values({
				id: 1,
				authorId: 1,
				content: 'p1',
			});

			const selected1 = await db.select({ user: users, post: posts }).from(users).leftJoin(
				posts,
				eq(users.id, posts.authorId),
			).orderBy(users.id);
			const selected2 = await db.select({ user: users, post: posts }).from(users).innerJoin(
				posts,
				eq(users.id, posts.authorId),
			).orderBy(users.id);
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
			).orderBy(users.id);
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
			).orderBy(users.id);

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

		test.concurrent(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async ({ push, createDB }) => {
			const users = sqliteTable((jit ? 'jit_mappers_users_6' : 'mappers_users_6') as 'mappers_users_6', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', {
					mode: 'timestamp_ms',
				}).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const posts = sqliteTable((jit ? 'jit_mappers_posts_2' : 'mappers_posts_2') as 'mappers_posts_2', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.numeric('author_id', { mode: 'number' }).references(() => users.id),
				content: t.text('content'),
			}));

			const db = createDB(
				{ users, posts },
				(r) => ({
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
				}),
				jit,
			);

			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users, posts });

			const empty1 = await db.query.users.findFirst();
			const empty2 = await db.query.users.findMany();

			expect(empty1).toStrictEqual(undefined);
			expect(empty2).toStrictEqual([]);

			await db.insert(users).values([{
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
			}]).returning();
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
		test.concurrent(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			let customCast = false;
			let customMap = false;

			const codecBypass = customType<{
				data: bigint;
				driverData: string;
				driverOutput: bigint;
				jsonData: string;
			}>({
				codec: 'numeric:bigint',
				dataType: () => 'numeric',
				forJsonSelect: (identifier, sql) => {
					customCast = true;
					return sql`cast(${identifier} as text)`;
				},
				fromJson: (v) => {
					customMap = true;
					return BigInt(v);
				},
				toDriver: (v) => v.toString(),
			});

			const users = sqliteTable((jit ? 'users_824' : 'users_823') as 'users_823', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				createdAt: integer('createdAt', { mode: 'timestamp' }).notNull(),
				num: numeric('num').notNull(),
				cus: codecBypass('cus').notNull(),
			});

			const usersView = sqliteView((jit ? 'users_824_v' : 'users_823_v') as 'users_823_v').as((qb) =>
				qb.select({
					...getColumns(users),
					max: max(users.createdAt).as('max'),
					maxNum: max(users.num).as('maxNum'),
					sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
					sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
					sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
						.as('sq_tag'),
				}).from(users).groupBy(users.id)
			);

			const db = createDB({ users, usersView }, (r) => ({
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
			}), jit);

			await db.run(sql.raw(jit ? 'drop view if exists users_824_v' : 'drop view if exists users_823_v'));
			await db.run(sql.raw(jit ? 'drop table if exists users_824' : 'drop table if exists users_823'));
			await push({ users, usersView });

			const createdAt = new Date('2025-03-12T01:32:41.000Z');
			const big = 5044565289845416380n;

			await db.insert(users).values({
				id: 1,
				name: 'First',
				createdAt,
				num: '475452353476',
				cus: big,
			});

			const res = await db.select({
				...getColumns(users),
				max: max(users.createdAt).as('max'),
				maxNum: max(users.num).as('maxNum'),
			}).from(users).groupBy(users.id);

			const nested = await db.query.users.findFirst({
				with: {
					self: true,
				},
			});

			const viewRes = await db.select().from(usersView);

			const viewNested = await db.query.usersView.findFirst({
				with: {
					self: true,
				},
			});

			const cols = {
				id: 1,
				name: 'First',
				createdAt,
				num: '475452353476',
				cus: big,
			};

			const aggregates = { max: createdAt, maxNum: '475452353476' };
			const subqueries = { sq: createdAt, sqAliased: createdAt, sqTag: 'tag-1' };

			expect(res).toStrictEqual([{ ...cols, ...aggregates }]);
			expect(viewRes).toStrictEqual([{ ...cols, ...aggregates, ...subqueries }]);

			expect(customCast).toBeTruthy();
			expect(customMap).toBeTruthy();

			expect(nested).toStrictEqual({ ...cols, self: cols });

			type ViewRow = typeof usersView.$inferSelect;
			type ViewNestedRow = {
				[K in keyof (ViewRow & { self: ViewRow | null })]: (ViewRow & { self: ViewRow | null })[K];
			};

			expectTypeOf(viewNested).toEqualTypeOf<ViewNestedRow | undefined>();

			expect(viewNested).toStrictEqual({
				...cols,
				...aggregates,
				...subqueries,
				self: { ...cols, ...aggregates, ...subqueries },
			});
		});

		test.concurrent(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'nullify1_users_jit' : 'nullify1_users') as 'nullify1_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				city: t.text('city'),
			}));

			const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users });

			await db.insert(users).values({ id: 1, name: 'John' });

			const res = await db.select({ id: users.id, meta: { bio: users.bio, city: users.city } }).from(users);

			expect(res).toEqual([{ id: 1, meta: { bio: null, city: null } }]);
		});

		test.concurrent(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = sqliteTable((jit ? 'nullify2_cities_jit' : 'nullify2_cities') as 'nullify2_cities', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
			}));
			const users = sqliteTable((jit ? 'nullify2_users_jit' : 'nullify2_users') as 'nullify2_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				cityId: t.integer('city_id').references(() => cities.id),
			}));

			const db = jit ? createDB({ cities, users }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await db.run(sql`DROP TABLE IF EXISTS ${cities};`);
			await push({ cities, users });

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
		});

		test.concurrent(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = sqliteTable((jit ? 'nullify3_cities_jit' : 'nullify3_cities') as 'nullify3_cities', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
			}));
			const users = sqliteTable((jit ? 'nullify3_users_jit' : 'nullify3_users') as 'nullify3_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				cityId: t.integer('city_id').references(() => cities.id),
			}));

			const db = jit ? createDB({ cities, users }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await db.run(sql`DROP TABLE IF EXISTS ${cities};`);
			await push({ cities, users });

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
		});

		test.concurrent(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = sqliteTable((jit ? 'nullify4_cities_jit' : 'nullify4_cities') as 'nullify4_cities', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				state: t.text('state'),
				zip: t.text('zip'),
			}));
			const users = sqliteTable((jit ? 'nullify4_users_jit' : 'nullify4_users') as 'nullify4_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				cityId: t.integer('city_id').references(() => cities.id),
			}));

			const db = jit ? createDB({ cities, users }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await db.run(sql`DROP TABLE IF EXISTS ${cities};`);
			await push({ cities, users });

			await db.insert(cities).values([{ id: 1, name: 'Paris', state: 'IDF', zip: '75' }, { id: 2, name: 'London' }]);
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
		});

		test.concurrent(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = sqliteTable((jit ? 'nullify5_cities_jit' : 'nullify5_cities') as 'nullify5_cities', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				state: t.text('state'),
			}));
			const users = sqliteTable((jit ? 'nullify5_users_jit' : 'nullify5_users') as 'nullify5_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				cityId: t.integer('city_id').references(() => cities.id),
			}));

			const db = jit ? createDB({ cities, users }, () => ({}), true) : defaultDb;
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await db.run(sql`DROP TABLE IF EXISTS ${cities};`);
			await push({ cities, users });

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
		});

		test.concurrent(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'jo_kinds_users_jit' : 'jo_kinds_users') as 'jo_kinds_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'jo_kinds_posts_jit' : 'jo_kinds_posts') as 'jo_kinds_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
			const customs = sqliteTable((jit ? 'jo_kinds_custom_jit' : 'jo_kinds_custom') as 'jo_kinds_custom', {
				value: customText('value').notNull(),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${customs};`);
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

		test.concurrent(`Mappers - JsonObject: join nullability${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'jo_joins_users_jit' : 'jo_joins_users') as 'jo_joins_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'jo_joins_posts_jit' : 'jo_joins_posts') as 'jo_joins_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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

		test.concurrent(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'jo_auto_users_jit' : 'jo_auto_users') as 'jo_auto_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'jo_auto_posts_jit' : 'jo_auto_posts') as 'jo_auto_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
				[getTableName(posts)]: jsonObjectPosts[0]!,
				sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
			}, {
				[getTableName(posts)]: jsonObjectPosts[1]!,
				sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
			}, {
				[getTableName(posts)]: jsonObjectPosts[2]!,
				sq: null,
			}]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/1421
		test.concurrent(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'sql_null_users_jit' : 'sql_null_users') as 'sql_null_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'sql_null_posts_jit' : 'sql_null_posts') as 'sql_null_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));
			const view = sqliteView((jit ? 'sql_null_view_jit' : 'sql_null_view') as 'sql_null_view').as((qb) =>
				qb.select({
					id: users.id,
					upper: sql<string>`upper(${users.name})`.as('upper'),
					group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
					object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
				}).from(users)
			);

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP VIEW IF EXISTS ${view};`);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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

		// Fields of a subquery, CTE or view are referenced by their names - tables are groups of their columns,
		// columns with clashing names are aliased with `.as()`, scalar subqueries are referenced by their alias
		test.concurrent(`Subqueries: tables, clashing columns and scalar subqueries are referenced through the source${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'sq_ref_users_jit' : 'sq_ref_users') as 'sq_ref_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
			}));
			const posts = sqliteTable((jit ? 'sq_ref_posts_jit' : 'sq_ref_posts') as 'sq_ref_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));
			// `user` repeats `id` & `createdAt` columns, aliased outside of it, `title` is a correlated scalar subquery
			const view = sqliteView((jit ? 'sq_ref_view_jit' : 'sq_ref_view') as 'sq_ref_view').as((qb) =>
				qb.select({
					id: users.id.as('user_id'),
					createdAt: users.createdAt.as('user_created_at'),
					user: users,
					title: qb.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('title'),
				}).from(users)
			);

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP VIEW IF EXISTS ${view};`);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users, posts, view });
			const createdAt = new Date('2024-01-01T00:00:00.000Z');
			await db.insert(users).values([{ id: 1, name: 'First', createdAt }]);
			await db.insert(posts).values([{ id: 1, authorId: 1, title: 'P1' }, { id: 2, authorId: null, title: 'P2' }]);

			const source = () =>
				db.select({
					id: users.id.as('user_id'),
					createdAt: users.createdAt.as('user_created_at'),
					user: users,
					title: db.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('title'),
				}).from(users);
			const sq = source().as('sq');
			const cte = db.$with('cte').as(source());

			type Row = {
				id: number;
				createdAt: Date;
				user: { id: number; name: string; createdAt: Date };
				title: string | null;
			};
			const row = { id: 1, createdAt, user: { id: 1, name: 'First', createdAt }, title: 'P1' };

			const fromSq = await db.select().from(sq);
			expectTypeOf(fromSq).toEqualTypeOf<Row[]>();
			expect(fromSq).toStrictEqual([row]);

			const fromCte = await db.with(cte).select().from(cte);
			expectTypeOf(fromCte).toEqualTypeOf<Row[]>();
			expect(fromCte).toStrictEqual([row]);

			const fromView = await db.select().from(view);
			expectTypeOf(fromView).toEqualTypeOf<Row[]>();
			expect(fromView).toStrictEqual([row]);

			// `id` is aliased due to D1 returning broken results for columns with the same name
			const joinedSq = await db.select({ id: posts.id.as('post_id'), user: sq.user, title: sq.title }).from(posts)
				.leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);
			expectTypeOf(joinedSq).toEqualTypeOf<{ id: number; user: Row['user'] | null; title: string | null }[]>();
			expect(joinedSq).toStrictEqual([{ id: 1, user: row.user, title: 'P1' }, { id: 2, user: null, title: null }]);

			const joinedView = await db.select({ id: posts.id.as('post_id'), user: view.user, title: view.title }).from(posts)
				.leftJoin(view, eq(view.id, posts.authorId)).orderBy(posts.id);
			expectTypeOf(joinedView).toEqualTypeOf<typeof joinedSq>();
			expect(joinedView).toStrictEqual(joinedSq);
		});

		test.concurrent(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'nest_users_jit' : 'nest_users') as 'nest_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'nest_posts_jit' : 'nest_posts') as 'nest_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));
			const view = sqliteView((jit ? 'nest_view_jit' : 'nest_view') as 'nest_view').as((qb) =>
				qb.select({
					id: posts.id,
					post: { title: posts.title },
					author: { name: users.name, bio: users.bio },
					computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
			);
			const jsonView = sqliteView((jit ? 'nest_json_view_jit' : 'nest_json_view') as 'nest_json_view').as((qb) =>
				qb.select({
					id: posts.id,
					post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
					author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
			);
			const deepView = sqliteView((jit ? 'nest_deep_view_jit' : 'nest_deep_view') as 'nest_deep_view').as((qb) => {
				const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
					'base',
				);
				const sq = qb.select({
					id: posts.id,
					post: { title: posts.title },
					author: { name: users.name, bio: users.bio },
					computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

				return qb.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.baseId} + 1`));
			});

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP VIEW IF EXISTS ${view};`);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
			expect(plain).toStrictEqual([{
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

			const inner = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
				.innerJoin(
					users,
					eq(users.id, posts.authorId),
				).orderBy(posts.id);

			expectTypeOf(inner).toEqualTypeOf<{ post: { title: string }; author: { name: string } }[]>();
			expect(inner).toStrictEqual([
				{ post: { title: 'P1' }, author: { name: 'First' } },
				{ post: { title: 'P2' }, author: { name: 'First' } },
			]);

			const right = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
				.rightJoin(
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
			expect(sqGroups).toStrictEqual([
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

			expectTypeOf(joinedOuter).toEqualTypeOf<
				{ outer_posts: typeof posts.$inferSelect; outer: DeepOuterRow | null }[]
			>();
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
			}).from(outerPosts).leftJoin(deepView, eq(deepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
				outerPosts.id,
			);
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

		test.concurrent(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'jo_sq_users_jit' : 'jo_sq_users') as 'jo_sq_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'jo_sq_posts_jit' : 'jo_sq_posts') as 'jo_sq_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
			expectTypeOf(nested).toEqualTypeOf<
				{ title: string; author: NestedAuthor; wrapped: { author: NestedAuthor } }[]
			>();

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

		test.concurrent(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'jo_with_users_jit' : 'jo_with_users') as 'jo_with_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'jo_with_posts_jit' : 'jo_with_posts') as 'jo_with_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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

		test.concurrent(`Mappers - JsonObject: joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable(
				(jit ? 'jo_joined_sq_users_jit' : 'jo_joined_sq_users') as 'jo_joined_sq_users',
				(t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
					meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
				}),
			);
			const posts = sqliteTable(
				(jit ? 'jo_joined_sq_posts_jit' : 'jo_joined_sq_posts') as 'jo_joined_sq_posts',
				(t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}),
			);

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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

		test.concurrent(`Mappers - JsonObject: returning${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable(
				(jit ? 'jo_returning_users_jit' : 'jo_returning_users') as 'jo_returning_users',
				(t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
					meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
				}),
			);
			const posts = sqliteTable(
				(jit ? 'jo_returning_posts_jit' : 'jo_returning_posts') as 'jo_returning_posts',
				(t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}),
			);

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
			await push({ users, posts });
			await db.insert(posts).values(jsonObjectPosts);

			// Aggregates are only allowed in scalar subqueries in `returning`
			const postCount = db.select({ count: count().as('count') }).from(posts).where(eq(posts.authorId, users.id)).as(
				'post_count',
			);
			const titles = db.select({ titles: sql.jsonArray(posts.title).as('titles') }).from(posts).where(
				eq(posts.authorId, users.id),
			).as('titles');
			const fields = {
				id: users.id,
				postCount,
				object: sql.jsonObject({
					id: users.id,
					name: users.name,
					bio: users.bio,
					createdAt: users.createdAt,
					meta: users.meta,
					postCount,
					titles,
					nested: sql.jsonObject({ createdAt: users.createdAt }),
				}),
				aliased: sql.jsonObject({ name: users.name }).as('aliased'),
			};

			type Returned = {
				id: number;
				postCount: number | null;
				object: {
					id: number;
					name: string;
					bio: string | null;
					createdAt: Date;
					meta: { tags: string[] } | null;
					postCount: number | null;
					titles: string[] | null;
					nested: { createdAt: Date };
				};
				aliased: { name: string };
			};
			const expected = (
				user: Omit<Returned['object'], 'postCount' | 'titles' | 'nested'>,
				titles: string[],
			): Returned => ({
				id: user.id,
				postCount: titles.length,
				object: { ...user, postCount: titles.length, titles, nested: { createdAt: user.createdAt } },
				aliased: { name: user.name },
			});
			// Order of aggregated elements and of returned rows is up to the database
			const sorted = (rows: Returned[]) =>
				rows.map((row) => ({ ...row, object: { ...row.object, titles: [...row.object.titles!].sort() } })).sort((
					a,
					b,
				) => a.id - b.id);

			const inserted = await db.insert(users).values(jsonObjectUsers).returning(fields);
			expectTypeOf(inserted).toEqualTypeOf<Returned[]>();
			expect(sorted(inserted)).toStrictEqual([
				expected(jsonObjectUsers[0]!, ['P1', 'P2']),
				expected(jsonObjectUsers[1]!, []),
			]);

			// `update` also accepts tables and nested selections
			const updated = await db.update(users).set({ bio: 'Updated' }).where(eq(users.id, 2)).returning({
				user: users,
				nested: {
					postCount,
					object: sql.jsonObject({ name: users.name, titles }),
					aliased: sql.jsonObject({ bio: users.bio }).as('aliased'),
				},
			});
			expectTypeOf(updated).toEqualTypeOf<{
				user: {
					id: number;
					name: string;
					bio: string | null;
					createdAt: Date;
					meta: { tags: string[] } | null;
				};
				nested: {
					postCount: number | null;
					object: { name: string; titles: string[] | null };
					aliased: { bio: string | null };
				};
			}[]>();
			expect(updated).toStrictEqual([{
				user: { ...jsonObjectUsers[1]!, bio: 'Updated' },
				nested: {
					postCount: 0,
					object: { name: 'Second', titles: [] },
					aliased: { bio: 'Updated' },
				},
			}]);

			const deleted = await db.delete(users).where(eq(users.id, 1)).returning(fields);
			expectTypeOf(deleted).toEqualTypeOf<Returned[]>();
			expect(sorted(deleted)).toStrictEqual([expected(jsonObjectUsers[0]!, ['P1', 'P2'])]);
		});

		test.concurrent(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'ja_kinds_users_jit' : 'ja_kinds_users') as 'ja_kinds_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'ja_kinds_posts_jit' : 'ja_kinds_posts') as 'ja_kinds_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
			const customs = sqliteTable((jit ? 'ja_kinds_custom_jit' : 'ja_kinds_custom') as 'ja_kinds_custom', {
				value: customText('value').notNull(),
			});

			await db.run(sql`DROP TABLE IF EXISTS ${customs};`);
			await push({ customs });
			await db.insert(customs).values({ value: 'nick' });

			const customRes = await db.select({
				direct: sql.jsonArray(customs.value),
				mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
			}).from(customs);

			expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
			expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
		});

		test.concurrent(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = sqliteTable((jit ? 'ja_sq_users_jit' : 'ja_sq_users') as 'ja_sq_users', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				meta: t.text('meta', { mode: 'json' }).$type<{ tags: string[] }>(),
			}));
			const posts = sqliteTable((jit ? 'ja_sq_posts_jit' : 'ja_sq_posts') as 'ja_sq_posts', (t) => ({
				id: t.integer('id').primaryKey(),
				authorId: t.integer('author_id'),
				title: t.text('title').notNull(),
			}));

			const db = createDB({ users, posts }, () => ({}), jit);
			await db.run(sql`DROP TABLE IF EXISTS ${posts};`);
			await db.run(sql`DROP TABLE IF EXISTS ${users};`);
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
			expect(reselectedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() })))
				.toStrictEqual([
					{ id: 1, titles: ['P1', 'P2'] },
					{ id: 2, titles: null },
				]);

			const unaliased = db.select({ titles: sql.jsonArray(users.name) }).from(users).as('unaliased');
			expect(() => unaliased.titles).toThrowError(
				'You tried to reference "titles" field from a subquery, which is an un-aliased JSON array field. Please add an alias to the field using ".as(\'alias\')" method.',
			);
		});

		test.concurrent(`Mappers: deep nullification of joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = sqliteTable((jit ? 'mappers_users_jdn' : 'mappers_users_dn') as 'mappers_users_dn', (t) => ({
				id: t.numeric('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.integer('created_at', { mode: 'timestamp_ms' }).notNull(),
				isBanned: t.integer('is_banned', { mode: 'boolean' }),
			}));

			const internalStaff = sqliteTable(
				(jit ? 'internal_staff_qm_jdn' : 'internal_staff_qm_dn') as 'internal_staff_qm_dn',
				(t) => ({
					userId: t.integer('user_id').notNull().primaryKey(),
				}),
			);

			const ticket = sqliteTable((jit ? 'ticket_qm_jdn' : 'ticket_qm_dn') as 'ticket_qm_dn', (t) => ({
				staffId: t.integer('staff_id').notNull(),
			}));

			await defaultDb.run(sql`DROP TABLE IF EXISTS ${users};`);
			await defaultDb.run(sql`DROP TABLE IF EXISTS ${internalStaff};`);
			await defaultDb.run(sql`DROP TABLE IF EXISTS ${ticket};`);
			await push({ users, internalStaff, ticket });
			const db = jit ? createDB({ users, internalStaff, ticket }, () => ({}), true) : defaultDb;

			await db.insert(users).values([{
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
			}]);
			await db.insert(internalStaff).values([{ userId: 1 }, { userId: 2 }]);
			await db.insert(ticket).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]);

			const subq = db
				.select()
				.from(internalStaff)
				.leftJoin(users, eq(internalStaff.userId, users.id))
				.as('internal_staff');
			const selected = await db
				.select()
				.from(ticket)
				.leftJoin(subq, eq(subq[getTableName(internalStaff) as 'internal_staff_qm_dn'].userId, ticket.staffId))
				.orderBy(ticket.staffId);

			expect(selected).toStrictEqual([
				{
					internal_staff: {
						[getTableName(internalStaff)]: { userId: 1 },
						[getTableName(users)]: {
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
						},
					},
					[getTableName(ticket)]: { staffId: 1 },
				},
				{
					internal_staff: {
						[getTableName(internalStaff)]: { userId: 2 },
						[getTableName(users)]: {
							createdAt: mappersDate,
							id: 2,
							isBanned: true,
							name: 'Second',
						},
					},
					[getTableName(ticket)]: { staffId: 2 },
				},
				{
					internal_staff: null,
					[getTableName(ticket)]: { staffId: 3 },
				},
			]);
		});
	}

	test.concurrent('Default value priority', async ({ db, push }) => {
		const exTbl = sqliteTable('no_default_override', (t) => ({
			id: t.integer().primaryKey(),
			defSql: t.integer().default(sql`1`),
			defNum: t.integer().default(1),
			defFn: t.integer().$defaultFn(() => 1),
			defUpdFn: t.integer().$onUpdateFn(() => 1),
			defMix1: t.integer().default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
			defMix2: t.integer().$defaultFn(() => 2).$onUpdateFn(() => 3),
			defMix3: t.integer().default(1).$defaultFn(() => 2),
			defMix4: t.integer().default(sql`1`).$onUpdateFn(() => 3),
		}));

		await db.run(sql`DROP TABLE IF EXISTS ${exTbl};`);
		await push({ exTbl });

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
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/2992
	test.concurrent('Issue No2992', async ({ createDB }) => {
		const log = sqliteTable('log', {
			id: text('id').primaryKey(),
			message: text('message'),
			createdAt: integer('created_at')
				.default(sql`(cast(unixepoch('subsec') * 1000 as integer))`)
				.notNull(),
		});

		const db = createDB({ log });

		const query1 = db
			.select({ id: log.id })
			.from(log)
			.orderBy(desc(log.createdAt))
			.limit(-1)
			.offset(50);

		const query2 = db.query.log.findMany({ limit: -1, offset: 50 });

		expect(query1.toSQL()).toStrictEqual({
			params: [-1, 50],
			sql: 'select "id" from "log" order by "log"."created_at" desc limit ? offset ?',
		});
		expect(query2.toSQL()).toStrictEqual({
			params: [-1, 50],
			sql:
				'select "d0"."id" as "id", "d0"."message" as "message", "d0"."created_at" as "createdAt" from "log" as "d0" limit ? offset ?',
		});
	});
}

// libsql's SQLite 3.45.1 truncates `substr` arguments to 32 bits, so int64-range cases are commented out
export function libsqlConcatSubstringTest(test: Test) {
	test.concurrent('concat, substring expressions - libsql', async ({ db, push }) => {
		const users = sqliteTable('expr_concat_substring_libsql', {
			id: integer('id').primaryKey(),
			first: text('first').notNull(),
			last: text('last').notNull(),
		});

		await db.run(sql`drop table if exists ${users}`);
		await push({ users });

		await db.insert(users).values([{ id: 1, first: 'Johnathan', last: 'Doe' }, {
			id: 2,
			first: 'Jane',
			last: 'Roe',
		}]);

		const res = await db.select({
			withString: concat(users.first, '!'),
			withColumn: concat(users.first, users.last),
			withSql: concat(users.first, sql`'.'`),
			from: substring(users.first, 3),
			for: substring(users.first, 1, 2),
			fromFor: substring(users.first, 2, 3),
			fromSql: substring(users.first, sql`${users.id} + 1`),
			fromForSql: substring(users.first, sql`${users.id} + 1`, users.id),
			// bigFrom: substring(users.first, 9223372036854775807n),
			// bigFor: substring(users.first, 2, 9223372036854775807n),
		}).from(users).orderBy(users.id);

		expect(res).toStrictEqual([
			{
				withString: 'Johnathan!',
				withColumn: 'JohnathanDoe',
				withSql: 'Johnathan.',
				from: 'hnathan',
				for: 'Jo',
				fromFor: 'ohn',
				fromSql: 'ohnathan',
				fromForSql: 'o',
				// bigFrom: '',
				// bigFor: 'ohnathan',
			},
			{
				withString: 'Jane!',
				withColumn: 'JaneRoe',
				withSql: 'Jane.',
				from: 'ne',
				for: 'Ja',
				fromFor: 'ane',
				fromSql: 'ne',
				fromForSql: 'ne',
				// bigFrom: '',
				// bigFor: 'ane',
			},
		]);

		const filtered = await db.select({ id: users.id }).from(users).where(
			and(eq(concat(users.first, ' Doe'), 'Johnathan Doe'), eq(substring(users.first, 1, 4), 'John')),
		);

		expect(filtered).toStrictEqual([{ id: 1 }]);

		const prepared = db.select({
			withString: concat(users.first, sql.placeholder('suffix')),
			from: substring(users.first, sql.placeholder('from')),
			fromFor: substring(users.first, sql.placeholder('from'), sql.placeholder('for')),
			// bigFrom: substring(users.first, sql.placeholder('bigFrom')),
			// bigFor: substring(users.first, sql.placeholder('from'), sql.placeholder('bigFor')),
		}).from(users).where(eq(users.id, 1)).prepare();

		expect(
			await prepared.execute({
				suffix: '!',
				from: 2,
				for: 3,
				// bigFrom: 9223372036854775807n,
				// bigFor: 9223372036854775807n,
			}),
		).toStrictEqual([{
			withString: 'Johnathan!',
			from: 'ohnathan',
			fromFor: 'ohn',
			// bigFrom: '',
			// bigFor: 'ohnathan',
		}]);
	});
}
