import { assertJsonNodes } from '~/json-nodes';
/* eslint-disable @typescript-eslint/no-unused-vars */
import 'dotenv/config';
import { postponed } from '@drizzle/test-utils';
import {
	and,
	asc,
	avg,
	avgDistinct,
	count,
	countDistinct,
	DrizzleQueryError,
	eq,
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
	sql,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import type { SingleStoreDatabase } from 'drizzle-orm/singlestore-core';
import {
	alias,
	bigint,
	binary,
	boolean,
	char,
	customType,
	date,
	datetime,
	decimal,
	double,
	except,
	float,
	getTableConfig,
	index,
	int,
	intersect,
	json,
	mediumint,
	primaryKey,
	real,
	serial,
	SingleStoreDialect,
	singlestoreEnum,
	singlestoreSchema,
	SingleStoreSession,
	singlestoreTable,
	singlestoreTableCreator,
	/* singlestoreView, */
	smallint,
	text,
	time,
	timestamp,
	tinyint,
	union,
	unionAll,
	varbinary,
	varchar,
	vector,
	year,
} from 'drizzle-orm/singlestore-core';
import { concat, dotProduct, euclideanDistance, substring } from 'drizzle-orm/singlestore-core/expressions';
import { describe, expect, expectTypeOf } from 'vitest';
import { jsonRows, parseStoredJson } from '~/json-values';
import { Expect } from '../utils';
import type { Equal } from '../utils';
import {
	type AllTypes,
	allTypesData,
	allTypesRelations,
	allTypesTable,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
	makeAllTypes,
} from './all-types';
import type { Test } from './instrumentation';
import type relations from './relations';
import { normalizeDataWithDbCodecs } from './utils';

type TestSingleStoreDB = SingleStoreDatabase<any, any, typeof relations>;

const usersTable = singlestoreTable('userstest', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: json('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at').notNull().defaultNow(),
});

const users2Table = singlestoreTable('users2', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	cityId: int('city_id'),
});

const citiesTable = singlestoreTable('cities', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
});

const usersOnUpdate = singlestoreTable('users_on_update', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	updateCounter: int('update_counter')
		.default(sql`1`)
		.$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: datetime('updated_at', { mode: 'date' }).$onUpdateFn(
		() => new Date(),
	),
	alwaysNull: text('always_null')
		.$type<string | null>()
		.$onUpdateFn(() => null), // need to add $type because $onUpdate add a default value
});

const orders = singlestoreTable('orders', {
	id: serial('id').primaryKey(),
	region: text('region').notNull(),
	product: text('product')
		.notNull()
		.$default(() => 'random_string'),
	amount: int('amount').notNull(),
	quantity: int('quantity').notNull(),
});

// To test aggregate functions
const aggregateTable = singlestoreTable('aggregate_table', {
	id: serial('id').notNull(),
	name: text('name').notNull(),
	a: int('a'),
	b: int('b'),
	c: int('c'),
	nullOnly: int('null_only'),
});

const vectorSearchTable = singlestoreTable('vector_search', {
	id: serial('id').notNull(),
	text: text('text').notNull(),
	embedding: vector('embedding', { dimensions: 10 }),
});

// To test another schema and multischema
const mySchema = singlestoreSchema(`mySchema`);

const usersMySchemaTable = mySchema.table('userstest', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: boolean('verified').notNull().default(false),
	jsonb: json('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at').notNull().defaultNow(),
});

export function tests(test: Test) {
	const connDict: Record<string, any> = {};

	describe('common', () => {
		test.beforeEach(async ({ db, client }) => {
			const connKey = `${client.config.user}:${client.config.password}@${client.config.host}:${client.config.port}`;

			if (connDict[connKey] === undefined) {
				connDict[connKey] = false;

				await Promise.all([
					db.execute(sql`drop schema if exists \`mySchema\`;`),
					db.execute(sql`drop table if exists userstest;`),
					db.execute(sql`drop table if exists users2;`),
					db.execute(sql`drop table if exists cities;`),
					db.execute(sql`drop table if exists aggregate_table;`),
					db.execute(sql`drop table if exists vector_search;`),
					db.execute(sql`drop table if exists users_default_fn;`),
				]);
				await db.execute(sql`create schema \`mySchema\`;`);
				await Promise.all([
					db.execute(sql`create table userstest (
                        id serial primary key,
                        name text not null,
                        verified boolean not null default false,
                        jsonb json,
                        created_at timestamp not null default now()
                    );`),
					db.execute(sql`create table users2 (
                        id serial primary key,
                        name text not null,
                        city_id int
                	);`),
					db.execute(sql`create table cities (
                	    id serial primary key,
                	    name text not null
                	);`),
					db.execute(sql`create table \`mySchema\`.\`userstest\` (
                	    id serial primary key,
                	    name text not null,
                	    verified boolean not null default false,
                	    jsonb json,
                	    created_at timestamp not null default now()
                	);`),
					db.execute(sql`create table \`mySchema\`.\`cities\` (
                	    \`id\` serial primary key,
                	    \`name\` text not null
                	);`),
					db.execute(sql`create table \`mySchema\`.\`users2\` (
                	    \`id\` serial primary key,
                	    \`name\` text not null,
                	    \`city_id\` int 
                	);`),
					db.execute(sql`create table aggregate_table (
                	    id integer primary key auto_increment not null,
                	    name text not null,
                	    a integer,
                	    b integer,
                	    c integer,
                	    null_only integer
                	);`),
					db.execute(sql`create table vector_search (
                	    id integer primary key auto_increment not null,
                	    text text not null,
                	    embedding vector(10) not null
                	);`),
					db.execute(sql`create table users_default_fn (
                	    id varchar(256) primary key,
                	    name text not null
                	);`),
				]);
			}

			await Promise.all([
				db.execute(sql`truncate table userstest;`),
				db.execute(sql`truncate table users2;`),
				db.execute(sql`truncate table cities;`),
				db.execute(sql`truncate table aggregate_table;`),
				db.execute(sql`truncate table vector_search;`),
				db.execute(sql`truncate table users_default_fn;`),

				db.execute(sql`truncate table \`mySchema\`.\`userstest\`;`),
				db.execute(sql`truncate table \`mySchema\`.\`cities\`;`),
				db.execute(sql`truncate table \`mySchema\`.\`users2\`;`),
			]);
		});

		async function setupReturningFunctionsTest(
			db: SingleStoreDatabase<any, any>,
		) {
			await db.execute(sql`truncate table users_default_fn`);
		}

		async function setupSetOperationTest(db: TestSingleStoreDB) {
			await Promise.all([
				db.execute(sql`truncate table \`users2\`;`),
				db.execute(sql`truncate table \`cities\``),
			]);
			await Promise.all([
				db.insert(citiesTable).values([
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
				]),
				db.insert(users2Table).values([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 2 },
					{ id: 3, name: 'Jack', cityId: 3 },
					{ id: 4, name: 'Peter', cityId: 3 },
					{ id: 5, name: 'Ben', cityId: 2 },
					{ id: 6, name: 'Jill', cityId: 1 },
					{ id: 7, name: 'Mary', cityId: 2 },
					{ id: 8, name: 'Sally', cityId: 1 },
				]),
			]);
		}

		async function setupAggregateFunctionsTest(db: TestSingleStoreDB) {
			await db.execute(sql`truncate table aggregate_table`);
			await db.insert(aggregateTable).values([
				{ id: 1, name: 'value 1', a: 5, b: 10, c: 20 },
				{ id: 2, name: 'value 1', a: 5, b: 20, c: 30 },
				{ id: 3, name: 'value 2', a: 10, b: 50, c: 60 },
				{ id: 4, name: 'value 3', a: 20, b: 20, c: null },
				{ id: 5, name: 'value 4', a: null, b: 90, c: 120 },
				{ id: 6, name: 'value 5', a: 80, b: 10, c: null },
				{ id: 7, name: 'value 6', a: null, b: null, c: 150 },
			]);
		}

		async function setupVectorSearchTest(db: TestSingleStoreDB) {
			await db.execute(sql`truncate table vector_search`);
			await db.insert(vectorSearchTable).values([
				{
					id: 1,
					text: 'I like dogs',
					embedding: [
						0.6119,
						0.1395,
						0.2921,
						0.3664,
						0.4561,
						0.7852,
						0.1997,
						0.5142,
						0.5924,
						0.0465,
					],
				},
				{
					id: 2,
					text: 'I like cats',
					embedding: [
						0.6075,
						0.1705,
						0.0651,
						0.9489,
						0.9656,
						0.8084,
						0.3046,
						0.0977,
						0.6842,
						0.4402,
					],
				},
			]);
		}

		test.concurrent('with ... select', async ({ db }) => {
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

			const regionalSales = db.$with('regional_sales').as(
				db
					.select({
						region: orders.region,
						totalSales: sql<number>`sum(${orders.amount})`.as('total_sales'),
					})
					.from(orders)
					.groupBy(orders.region),
			);

			const topRegions = db.$with('top_regions').as(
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
					productUnits: sql<number>`cast(sum(${orders.quantity}) as unsigned)`,
					productSales: sql<number>`cast(sum(${orders.amount}) as unsigned)`,
				})
				.from(orders)
				.where(
					inArray(
						orders.region,
						db.select({ region: topRegions.region }).from(topRegions),
					),
				)
				.groupBy(orders.region, orders.product)
				.orderBy(orders.region, orders.product);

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
			const products = singlestoreTable('products', {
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
				{ id: 1, price: '10.99' },
				{ id: 2, price: '25.85' },
				{ id: 3, price: '32.99' },
				{ id: 4, price: '2.50' },
				{ id: 5, price: '4.59' },
			]);

			const averagePrice = db.$with('average_price').as(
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
				.where(eq(products.cheap, true))
				.orderBy(asc(products.id));

			expect(result).toEqual([{ id: 1 }, { id: 4 }, { id: 5 }]);
		});

		test.concurrent('with ... delete', async ({ db }) => {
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
				{ id: 1, region: 'Europe', product: 'A', amount: 10, quantity: 1 },
				{ id: 2, region: 'Europe', product: 'A', amount: 20, quantity: 2 },
				{ id: 3, region: 'Europe', product: 'B', amount: 20, quantity: 2 },
				{ id: 4, region: 'Europe', product: 'B', amount: 30, quantity: 3 },
				{ id: 5, region: 'US', product: 'A', amount: 30, quantity: 3 },
				{ id: 6, region: 'US', product: 'A', amount: 40, quantity: 4 },
				{ id: 7, region: 'US', product: 'B', amount: 40, quantity: 4 },
				{ id: 8, region: 'US', product: 'B', amount: 50, quantity: 5 },
			]);

			const averageAmount = db.$with('average_amount').as(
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
				.from(orders)
				.orderBy(asc(orders.id));

			expect(result).toEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 3 },
				{ id: 4 },
				{ id: 5 },
			]);
		});

		test.concurrent('select from subquery sql', async ({ db }) => {
			await db.insert(users2Table).values([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Jane' },
			]);

			const sq = db
				.select({
					name: sql<string>`concat(${users2Table.name}, " modified")`.as(
						'name',
					),
				})
				.from(users2Table)
				.orderBy(asc(users2Table.id))
				.as('sq');

			const res = await db.select({ name: sq.name }).from(sq);

			expect(res).toEqual([
				{ name: 'John modified' },
				{ name: 'Jane modified' },
			]);
		});

		test.concurrent('select a field without joining its table', ({ db }) => {
			expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare()).toThrowError();
		});

		test.concurrent(
			'select all fields from subquery without alias',
			({ db }) => {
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

		test.concurrent('select count()', async ({ db }) => {
			await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

			const res = await db.select({ count: sql`count(*)` }).from(usersTable);

			expect(res).toEqual([{ count: 2 }]);
		});

		test.concurrent('select for ...', ({ db }) => {
			{
				const query = db.select().from(users2Table).for('update').toSQL();
				expect(query.sql).toMatch(/ for update$/);
			}
			{
				const query = db
					.select()
					.from(users2Table)
					.for('share', { skipLocked: true })
					.toSQL();
				expect(query.sql).toMatch(/ for share skip locked$/);
			}
			{
				const query = db
					.select()
					.from(users2Table)
					.for('update', { noWait: true })
					.toSQL();
				expect(query.sql).toMatch(/ for update nowait$/);
			}
		});

		test.concurrent('having', async ({ db }) => {
			await db.insert(citiesTable).values([
				{ id: 1, name: 'London' },
				{ id: 2, name: 'Paris' },
				{
					id: 3,
					name: 'New York',
				},
			]);

			await db.insert(users2Table).values([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 1 },
				{
					id: 3,
					name: 'Jack',
					cityId: 2,
				},
			]);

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

		// TODO: Unskip when views are supported
		/* test.skip('view', async ({ db }) => {


            const newYorkers1 = singlestoreView('new_yorkers')
                .as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

            const newYorkers2 = singlestoreView('new_yorkers', {
                id: serial('id').primaryKey(),
                name: text('name').notNull(),
                cityId: int('city_id').notNull(),
            }).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

            const newYorkers3 = singlestoreView('new_yorkers', {
                id: serial('id').primaryKey(),
                name: text('name').notNull(),
                cityId: int('city_id').notNull(),
            }).existing();

            await db.execute(sql`create view new_yorkers as ${getViewConfig(newYorkers1).query}`);

            await db.insert(citiesTable).values([{ id: 1, name: 'New York' }, { id: 2, name: 'Paris' }]);

            await db.insert(users2Table).values([
                { id: 1, name: 'John', cityId: 1 },
                { id: 2, name: 'Jane', cityId: 1 },
                { id: 3, name: 'Jack', cityId: 2 },
            ]);

            {
                const result = await db.select().from(newYorkers1).orderBy(asc(newYorkers1.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select().from(newYorkers2).orderBy(asc(newYorkers2.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select().from(newYorkers3).orderBy(asc(newYorkers3.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select({ name: newYorkers1.name }).from(newYorkers1).orderBy(asc(newYorkers1.id));
                expect(result).toEqual([
                    { name: 'John' },
                    { name: 'Jane' },
                ]);
            }

            await db.execute(sql`drop view ${newYorkers1}`);
        }); */

		test.concurrent('select from raw sql', async ({ db }) => {
			const result = await db
				.select({
					id: sql<number>`id`,
					name: sql<string>`name`,
				})
				.from(sql`(select 1 as id, 'John' as name) as users`);

			Expect<Equal<{ id: number; name: string }[], typeof result>>;

			expect(result).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent('select from raw sql with joins', async ({ db }) => {
			const result = await db
				.select({
					id: sql<number>`users.id`,
					name: sql<string>`users.name`,
					userCity: sql<string>`users.city`,
					cityName: sql<string>`cities.name`,
				})
				.from(
					sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
				)
				.leftJoin(
					sql`(select 1 as id, 'Paris' as name) as cities`,
					sql`cities.id = users.id`,
				);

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
					userId: sql<number>`users.id`.as('userId'),
					name: sql<string>`users.name`,
					userCity: sql<string>`users.city`,
					cityId: sql<number>`cities.id`.as('cityId'),
					cityName: sql<string>`cities.name`,
				})
				.from(
					sql`(select 1 as id, 'John' as name, 'New York' as city) as users`,
				)
				.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, (cols) => eq(cols.cityId, cols.userId));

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
						id: sql<number>`id`.as('userId'),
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
						id: sql<number>`id`.as('cityId'),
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
				.leftJoin(cities, (cols) => eq(cols.cityId, cols.userId));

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
			const singlestoreTable = singlestoreTableCreator(
				(name) => `myprefix_${name}`,
			);

			const users = singlestoreTable('test_prefixed_table_with_unique_name', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table myprefix_test_prefixed_table_with_unique_name (id int not null primary key, name text not null)`,
			);

			try {
				await db.insert(users).values({ id: 1, name: 'John' });

				const result = await db.select().from(users);

				expect(result).toEqual([{ id: 1, name: 'John' }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test.concurrent('orderBy with aliased column', ({ db }) => {
			const query = db
				.select({
					test: sql`something`.as('test'),
				})
				.from(users2Table)
				.orderBy((fields) => fields.test)
				.toSQL();

			expect(query.sql).toBe(
				'select something as `test` from `users2` order by `test`',
			);
		});

		test.concurrent('timestamp timezone', async ({ db }) => {
			const date = new Date(Date.parse('2020-01-01T12:34:56+07:00'));

			await db.insert(usersTable).values({ id: 1, name: 'With default times' });
			await db.insert(usersTable).values({
				id: 2,
				name: 'Without default times',
				createdAt: date,
			});
			const users = await db
				.select()
				.from(usersTable)
				.orderBy(asc(usersTable.id));

			// check that the timestamps are set correctly for default times
			expect(Math.abs(users[0]!.createdAt.getTime() - Date.now())).toBeLessThan(
				5000,
			);

			// check that the timestamps are set correctly for non default times
			expect(
				Math.abs(users[1]!.createdAt.getTime() - date.getTime()),
			).toBeLessThan(2000);
		});

		test.concurrent('transaction', async ({ db }) => {
			const users = singlestoreTable('users_transactions', {
				id: serial('id').primaryKey(),
				balance: int('balance').notNull(),
			});
			const products = singlestoreTable('products_transactions', {
				id: serial('id').primaryKey(),
				price: int('price').notNull(),
				stock: int('stock').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop table if exists ${products}`);

			await db.execute(
				sql`create table users_transactions (id serial not null primary key, balance int not null)`,
			);
			await db.execute(
				sql`create table products_transactions (id serial not null primary key, price int not null, stock int not null)`,
			);

			try {
				const [{ insertId: userId }] = await db
					.insert(users)
					.values({ id: 1, balance: 100 });
				const user = await db
					.select()
					.from(users)
					.where(eq(users.id, userId))
					.then((rows) => rows[0]!);
				const [{ insertId: productId }] = await db
					.insert(products)
					.values({ id: 1, price: 10, stock: 10 });
				const product = await db
					.select()
					.from(products)
					.where(eq(products.id, productId))
					.then((rows) => rows[0]!);

				await db.transaction(async (tx) => {
					await tx
						.update(users)
						.set({ balance: user.balance - product.price })
						.where(eq(users.id, user.id));
					await tx
						.update(products)
						.set({ stock: product.stock - 1 })
						.where(eq(products.id, product.id));
				});

				const result = await db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 90 }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
				await db.execute(sql`drop table if exists ${products}`);
			}
		});

		test.concurrent('transaction rollback', async ({ db }) => {
			const users = singlestoreTable('users_transactions_rollback', {
				id: serial('id').primaryKey(),
				balance: int('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table users_transactions_rollback (id serial not null primary key, balance int not null)`,
			);

			try {
				await expect(
					(async () => {
						await db.transaction(async (tx) => {
							await tx.insert(users).values({ balance: 100 });
							tx.rollback();
						});
					})(),
				).rejects.toThrowError(TransactionRollbackError);

				const result = await db.select().from(users);

				expect(result).toEqual([]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		// Savepoints are parsed, but not functional
		test.skip('nested transaction', async ({ db }) => {
			const users = singlestoreTable('users_nested_transactions', {
				id: serial('id').primaryKey(),
				balance: int('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table users_nested_transactions (id serial not null primary key, balance int not null)`,
			);

			try {
				await db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 100 });

					await tx.transaction(async (tx) => {
						await tx.update(users).set({ balance: 200 });
					});
				});

				expect(await db.select().from(users)).toEqual([{ id: 1, balance: 200 }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		// Savepoints are parsed, but not functional
		test.skip('nested transaction rollback', async ({ db }) => {
			const users = singlestoreTable('users_nested_transactions_rollback', {
				id: serial('id').primaryKey(),
				balance: int('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table users_nested_transactions_rollback (id serial not null primary key, balance int not null)`,
			);

			try {
				await db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 100 });

					await expect(tx.transaction(async (tx) => {
						await tx.update(users).set({ balance: 200 });
						tx.rollback();
					})).rejects.toThrowError(TransactionRollbackError);
				});

				expect(await db.select().from(users)).toEqual([{ id: 1, balance: 100 }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test.concurrent('join subquery with join', async ({ db }) => {
			const internalStaff = singlestoreTable('internal_staff', {
				userId: int('user_id').notNull(),
			});

			const customUser = singlestoreTable('custom_user', {
				id: int('id').notNull(),
			});

			const ticket = singlestoreTable('ticket', {
				staffId: int('staff_id').notNull(),
			});

			await db.execute(sql`drop table if exists ${internalStaff}`);
			await db.execute(sql`drop table if exists ${customUser}`);
			await db.execute(sql`drop table if exists ${ticket}`);

			await db.execute(
				sql`create table internal_staff (user_id integer not null)`,
			);
			await db.execute(sql`create table custom_user (id integer not null)`);
			await db.execute(sql`create table ticket (staff_id integer not null)`);

			try {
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

				expect(mainQuery).toEqual([
					{
						ticket: { staffId: 1 },
						internal_staff: {
							internal_staff: { userId: 1 },
							custom_user: { id: 1 },
						},
					},
				]);
			} finally {
				await db.execute(sql`drop table if exists ${internalStaff}`);
				await db.execute(sql`drop table if exists ${customUser}`);
				await db.execute(sql`drop table if exists ${ticket}`);
			}
		});

		// TODO: Unskip when views are supported
		/* test.skip('subquery with view', async ({ db }) => {


            const users = singlestoreTable('users_subquery_view', {
                id: serial('id').primaryKey(),
                name: text('name').notNull(),
                cityId: int('city_id').notNull(),
            });

            const newYorkers = singlestoreView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

            await db.execute(sql`drop table if exists ${users}`);
            await db.execute(sql`drop view if exists ${newYorkers}`);

            await db.execute(
                sql`create table ${users} (id serial not null primary key, name text not null, city_id integer not null)`,
            );
            await db.execute(sql`create view ${newYorkers} as select * from ${users} where city_id = 1`);

            await db.insert(users).values([
                { id: 1, name: 'John', cityId: 1 },
                { id: 2, name: 'Jane', cityId: 2 },
                { id: 3, name: 'Jack', cityId: 1 },
                { id: 4, name: 'Jill', cityId: 2 },
            ]);

            const sq = db.$with('sq').as(db.select().from(newYorkers));
            const result = await db.with(sq).select().from(sq).orderBy(asc(sq.id));

            expect(result).toEqual([
                { id: 1, name: 'John', cityId: 1 },
                { id: 3, name: 'Jack', cityId: 1 },
            ]);

            await db.execute(sql`drop view ${newYorkers}`);
            await db.execute(sql`drop table ${users}`);
        }); */

		// TODO: Unskip when views are supported
		/* test.skip('join view as subquery', async ({ db }) => {


            const users = singlestoreTable('users_join_view', {
                id: serial('id').primaryKey(),
                name: text('name').notNull(),
                cityId: int('city_id').notNull(),
            });

            const newYorkers = singlestoreView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

            await db.execute(sql`drop table if exists ${users}`);
            await db.execute(sql`drop view if exists ${newYorkers}`);

            await db.execute(
                sql`create table ${users} (id serial not null primary key, name text not null, city_id integer not null)`,
            );
            await db.execute(sql`create view ${newYorkers} as select * from ${users} where city_id = 1`);

            await db.insert(users).values([
                { id: 1, name: 'John', cityId: 1 },
                { id: 2, name: 'Jane', cityId: 2 },
                { id: 3, name: 'Jack', cityId: 1 },
                { id: 4, name: 'Jill', cityId: 2 },
            ]);

            const sq = db.select().from(newYorkers).as('new_yorkers_sq');

            const result = await db.select().from(users).leftJoin(sq, eq(users.id, sq.id)).orderBy(asc(users.id));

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
        }); */

		test.concurrent('select iterator', async ({ db }) => {
			const users = singlestoreTable('users_iterator', {
				id: serial('id').primaryKey(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id serial not null primary key)`,
			);

			await db.insert(users).values([{ id: 1 }, { id: 2 }, { id: 3 }]);

			const iter = db.select().from(users).orderBy(asc(users.id)).iterator();

			const result: (typeof users.$inferSelect)[] = [];

			for await (const row of iter) {
				result.push(row);
			}

			expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		});

		test.concurrent('select iterator w/ prepared statement', async ({ db }) => {
			const users = singlestoreTable('users_iterator', {
				id: serial('id').primaryKey(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id serial not null primary key)`,
			);

			await db.insert(users).values([{ id: 1 }, { id: 2 }, { id: 3 }]);

			const prepared = db.select().from(users).orderBy(asc(users.id)).prepare();
			const iter = prepared.iterator();
			const result: (typeof users.$inferSelect)[] = [];

			for await (const row of iter) {
				result.push(row);
			}

			expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		});

		test.concurrent('insert undefined', async ({ db }) => {
			const users = singlestoreTable('users', {
				id: serial('id').primaryKey(),
				name: text('name'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id serial not null primary key, name text)`,
			);

			try {
				await expect(
					(async () => {
						await db.insert(users).values({ name: undefined });
					})(),
				).resolves.not.toThrowError();
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test.concurrent('update undefined', async ({ db }) => {
			const users = singlestoreTable('users', {
				id: serial('id').primaryKey(),
				name: text('name'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id serial not null primary key, name text)`,
			);

			try {
				await expect(
					(async () => {
						await db.update(users).set({ name: undefined });
					})(),
				).rejects.toThrowError();

				await expect(
					(async () => {
						await db.update(users).set({ id: 1, name: undefined });
					})(),
				).resolves.not.toThrowError();
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test.concurrent('update with placeholder', async ({ db }) => {
			const users = singlestoreTable('userstest_update_p', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
			});

			await db.execute(sql`drop table if exists ${users};`);
			await db.execute(sql`create table ${users} (
				\`id\` serial primary key,
				\`name\` text not null,
				\`verified\` boolean not null default false
			);`);

			await db.insert(users).values([
				{ name: 'Barry', verified: false },
				{ name: 'Alan', verified: false },
				{ name: 'Carl', verified: false },
			]);

			await db
				.update(users)
				.set({ verified: sql.placeholder('verified') })
				.execute({
					verified: true,
				});

			const result = await db
				.select({ name: users.name, verified: users.verified })
				.from(users)
				.orderBy(asc(users.name));
			expect(result).toStrictEqual([
				{ name: 'Alan', verified: true },
				{ name: 'Barry', verified: true },
				{ name: 'Carl', verified: true },
			]);
		});

		test.concurrent('utc config for datetime', async ({ db }) => {
			await db.execute(sql`drop table if exists \`datestable\``);
			await db.execute(
				sql`
                    create table \`datestable\` (
                        \`datetime_utc\` datetime(6),
                        \`datetime\` datetime(6)
                    )
                `,
			);
			const datesTable = singlestoreTable('datestable', {
				datetimeUTC: datetime('datetime_utc', { mode: 'date' }),
				datetime: datetime('datetime'),
			});

			const dateObj = new Date('2022-11-11');
			const dateUtc = new Date('2022-11-11T12:12:12.122Z');

			await db.insert(datesTable).values({
				datetimeUTC: dateUtc,
				datetime: dateObj,
			});

			const res = await db.select().from(datesTable);

			const [rawSelect] = await db.execute(
				sql`select cast(\`datetime_utc\` as char) as \`datetime_utc\` from \`datestable\``,
			);
			const selectedRow = (
				rawSelect as unknown as [{ datetime_utc: string }]
			)[0];

			expect(selectedRow.datetime_utc).toBe('2022-11-11 12:12:12.122000');
			expect(
				new Date(selectedRow.datetime_utc.replace(' ', 'T') + 'Z'),
			).toEqual(dateUtc);

			expect(res[0]?.datetime).toBeInstanceOf(Date);
			expect(res[0]?.datetimeUTC).toBeInstanceOf(Date);

			expect(res).toEqual([
				{
					datetimeUTC: dateUtc,
					datetime: new Date('2022-11-11'),
				},
			]);

			await db.execute(sql`drop table if exists \`datestable\``);
		});

		// TODO (https://memsql.atlassian.net/browse/MCDB-63261) allow chaining limit and orderby in subquery
		test.concurrent(
			'set operations (union) from query builder with subquery',
			async ({ db }) => {
				await setupSetOperationTest(db);
				const citiesQuery = db
					.select({
						id: citiesTable.id,
						name: citiesTable.name,
						orderCol: sql`0`.as('orderCol'),
					})
					.from(citiesTable);

				const usersQuery = db
					.select({
						id: users2Table.id,
						name: users2Table.name,
						orderCol: sql`1`.as('orderCol'),
					})
					.from(users2Table);

				const unionQuery = db
					.select({
						id: sql`id`,
						name: sql`name`,
					})
					.from(citiesQuery.union(usersQuery).as('combined'))
					.orderBy(sql`orderCol`, sql`id`)
					.limit(8);

				const result = await unionQuery;

				expect(result).toHaveLength(8);

				expect(result).toEqual([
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
				await expect(
					(async () => {
						db.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.union(
								db
									.select({ name: users2Table.name, id: users2Table.id })
									.from(users2Table),
							);
					})(),
				).rejects.toThrowError();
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
			);

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 1, name: 'New York' },
				{ id: 1, name: 'John' },
			]);

			await expect(
				(async () => {
					union(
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
				})(),
			).rejects.toThrowError();
		});

		test.concurrent(
			'set operations (union all) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.orderBy(asc(sql`id`))
					.limit(2)
					.unionAll(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.orderBy(asc(sql`id`))
							.limit(2),
					)
					.as('sq');

				const result = await db
					.select()
					.from(sq)
					.orderBy(asc(sql`id`))
					.limit(3);

				expect(result).toHaveLength(3);

				expect(result).toEqual([
					{ id: 1, name: 'New York' },
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
				]);

				await expect(
					(async () => {
						db.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.limit(2)
							.unionAll(
								db
									.select({ name: citiesTable.name, id: citiesTable.id })
									.from(citiesTable)
									.limit(2),
							)
							.orderBy(asc(sql`id`));
					})(),
				).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (union all) as function',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = unionAll(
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
				).as('sq');

				const result = await db.select().from(sq).limit(1);

				expect(result).toHaveLength(1);

				expect(result).toEqual([{ id: 1, name: 'New York' }]);

				await expect(
					(async () => {
						unionAll(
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
						).limit(1);
					})(),
				).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (intersect) from query builder',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = db
					.select({ id: citiesTable.id, name: citiesTable.name })
					.from(citiesTable)
					.intersect(
						db
							.select({ id: citiesTable.id, name: citiesTable.name })
							.from(citiesTable)
							.where(gt(citiesTable.id, 1)),
					)
					.as('sq');

				const result = await db
					.select()
					.from(sq)
					.orderBy(asc(sql`id`));

				expect(result).toHaveLength(2);

				expect(result).toEqual([
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
				]);

				await expect(
					(async () => {
						db.select({ name: citiesTable.name, id: citiesTable.id })
							.from(citiesTable)
							.intersect(
								db
									.select({ id: citiesTable.id, name: citiesTable.name })
									.from(citiesTable)
									.where(gt(citiesTable.id, 1)),
							);
					})(),
				).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (intersect) as function',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq = await intersect(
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
				).as('sq');

				const result = await db.select().from(sq).limit(1);

				expect(result).toHaveLength(0);

				expect(result).toEqual([]);

				await expect(
					(async () => {
						intersect(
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
						).limit(1);
					})(),
				).rejects.toThrowError();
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
			},
		);

		test.concurrent('set operations (except) as function', async ({ db }) => {
			await setupSetOperationTest(db);

			const sq = except(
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
			).as('sq');

			const result = await db.select().from(sq).limit(3);

			expect(result).toHaveLength(2);

			expect(result).toContainEqual({ id: 2, name: 'London' });
			expect(result).toContainEqual({ id: 3, name: 'Tampa' });

			await expect(
				(async () => {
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
					).limit(3);
				})(),
			).rejects.toThrowError();
		});

		test.concurrent('define constraints as array', async ({ db }) => {
			const table = singlestoreTable(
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
			async ({ db }) => {
				const table = singlestoreTable(
					'name',
					{
						id: int(),
					},
					(t) => [
						[
							index('name').on(t.id),
							primaryKey({ columns: [t.id], name: 'custom' }),
						],
					],
				);

				const { indexes, primaryKeys } = getTableConfig(table);

				expect(indexes.length).toBe(1);
				expect(primaryKeys.length).toBe(1);
			},
		);

		test.skip('set operations (mixed) from query builder', async ({ db }) => {
			await setupSetOperationTest(db);

			const sq1 = unionAll(
				db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
				db.select().from(citiesTable).where(eq(citiesTable.id, 2)),
			).as('sq1');

			const sq2 = await db
				.select()
				.from(sq1)
				.orderBy(asc(sql`id`))
				.as('sq2');

			const sq3 = await db.select().from(sq2).limit(1).offset(1).as('sq3');

			const result = await db
				.select()
				.from(citiesTable)
				.except(db.select().from(sq3));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 3, name: 'Tampa' },
				{ id: 1, name: 'New York' },
			]);

			await expect(
				(async () => {
					db.select()
						.from(citiesTable)
						.except(({ unionAll }) =>
							unionAll(
								db
									.select({ name: citiesTable.name, id: citiesTable.id })
									.from(citiesTable)
									.where(gt(citiesTable.id, 1)),
								db.select().from(citiesTable).where(eq(citiesTable.id, 2)),
							)
						);
				})(),
			).rejects.toThrowError();
		});

		test.concurrent(
			'set operations (mixed all) as function with subquery',
			async ({ db }) => {
				await setupSetOperationTest(db);

				const sq1 = except(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(gte(users2Table.id, 5)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 7)),
				).as('sq1');

				const sq2 = await db
					.select()
					.from(sq1)
					.orderBy(asc(sql`id`))
					.as('sq2');

				const sq3 = await db.select().from(sq2).limit(1).as('sq3');

				const result = await union(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 1)),
					db.select().from(sq3),
					db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
				);

				expect(result).toHaveLength(4);

				// multiple results possible as a result of the filters >= 5 and ==7 because singlestore doesn't guarantee order
				// dynamically validate results
				const hasValidEntry = (entry: { id: number; name: string }) => {
					if (entry.id === 1) return entry.name === 'John';
					if (entry.id > 1 && entry.id < 5) {
						return entry.name === 'Tampa' || entry.name === 'London';
					}
					if (entry.id >= 5 && entry.id !== 7) return true; // Accept any entry with id >= 5 and not 7
					return false;
				};

				for (const entry of result) {
					expect(hasValidEntry(entry)).toBe(true);
				}

				await expect(
					(async () => {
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
									.select({ name: users2Table.name, id: users2Table.id })
									.from(users2Table)
									.where(eq(users2Table.id, 7)),
							).limit(1),
							db.select().from(citiesTable).where(gt(citiesTable.id, 1)),
						);
					})(),
				).rejects.toThrowError();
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

			const result1 = await db.select({ value: avg(table.b) }).from(table);
			const result2 = await db
				.select({ value: avg(table.nullOnly) })
				.from(table);
			const result3 = await db
				.select({ value: avgDistinct(table.b) })
				.from(table);

			expect(result1[0]?.value).toBe('33.3333');
			expect(result2[0]?.value).toBe(null);
			expect(result3[0]?.value).toBe('42.5000');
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
			expect(result2[0]?.value).toBe(null);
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
			expect(result2[0]?.value).toBe(null);
		});

		test.concurrent('aggregate function: min', async ({ db }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: min(table.b) }).from(table);
			const result2 = await db
				.select({ value: min(table.nullOnly) })
				.from(table);

			expect(result1[0]?.value).toBe(10);
			expect(result2[0]?.value).toBe(null);
		});

		test.concurrent('simple vector search', async ({ db }) => {
			const table = vectorSearchTable;
			const embedding = [
				0.42,
				0.93,
				0.88,
				0.57,
				0.32,
				0.64,
				0.76,
				0.52,
				0.19,
				0.81,
			]; // ChatGPT's 10 dimension embedding for "dogs are cool" not sure how accurate but it works
			await setupVectorSearchTest(db);

			const withRankEuclidean = db
				.select({
					id: table.id,
					text: table.text,
					rank: sql`row_number() over (order by ${euclideanDistance(table.embedding, embedding)})`.as(
						'rank',
					),
				})
				.from(table)
				.as('with_rank');
			const withRankDotProduct = db
				.select({
					id: table.id,
					text: table.text,
					rank: sql`row_number() over (order by ${dotProduct(table.embedding, embedding)})`.as(
						'rank',
					),
				})
				.from(table)
				.as('with_rank');
			const result1 = await db
				.select({ id: withRankEuclidean.id, text: withRankEuclidean.text })
				.from(withRankEuclidean)
				.where(eq(withRankEuclidean.rank, 1));
			const result2 = await db
				.select({ id: withRankDotProduct.id, text: withRankDotProduct.text })
				.from(withRankDotProduct)
				.where(eq(withRankDotProduct.rank, 1));

			expect(result1.length).toEqual(1);
			expect(result1[0]).toEqual({ id: 1, text: 'I like dogs' });

			expect(result2.length).toEqual(1);
			expect(result2[0]).toEqual({ id: 1, text: 'I like dogs' });
		});

		test.concurrent(
			'test $onUpdateFn and $onUpdate works as $default',
			async ({ db }) => {
				await db.execute(sql`drop table if exists ${usersOnUpdate}`);

				await db.execute(
					sql`
                    create table ${usersOnUpdate} (
                    id serial not null primary key,
                    name text not null,
                    update_counter integer default 1 not null,
                    updated_at datetime(6),
                    always_null text
                    )
                `,
				);

				await db.insert(usersOnUpdate).values([
					{ id: 1, name: 'John' },
					{ id: 2, name: 'Jane' },
					{ id: 3, name: 'Jack' },
					{ id: 4, name: 'Jill' },
				]);
				const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

				const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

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
				const msDelay = 5000;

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
				await db.execute(sql`drop table if exists ${usersOnUpdate}`);

				await db.execute(
					sql`
                    create table ${usersOnUpdate} (
                    id serial not null primary key,
                    name text not null,
                    update_counter integer default 1 not null,
                    updated_at datetime(6),
                    always_null text
                    )
                `,
				);

				await db.insert(usersOnUpdate).values([
					{
						id: 1,
						name: 'John',
						alwaysNull: 'this will will be null after updating',
					},
					{ id: 2, name: 'Jane' },
					{ id: 3, name: 'Jack' },
					{ id: 4, name: 'Jill' },
				]);
				const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);
				const initial = await db
					.select({ id: usersOnUpdate.id, updatedAt: usersOnUpdate.updatedAt })
					.from(usersOnUpdate);

				await db
					.update(usersOnUpdate)
					.set({ name: 'Angel' })
					.where(eq(usersOnUpdate.id, 1));

				const justDates = await db
					.select({ id: usersOnUpdate.id, updatedAt: usersOnUpdate.updatedAt })
					.from(usersOnUpdate);

				const response = await db
					.select()
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

				expect(response).toEqual([
					{
						id: 1,
						name: 'Angel',
						updateCounter: 2,
						updatedAt: expect.any(Date),
						alwaysNull: null,
					},
					{
						id: 2,
						name: 'Jane',
						updateCounter: 1,
						updatedAt: expect.any(Date),
						alwaysNull: null,
					},
					{
						id: 3,
						name: 'Jack',
						updateCounter: 1,
						updatedAt: expect.any(Date),
						alwaysNull: null,
					},
					{
						id: 4,
						name: 'Jill',
						updateCounter: 1,
						updatedAt: expect.any(Date),
						alwaysNull: null,
					},
				]);

				const initialRecord = initial.find((record) => record.id === 1);
				const updatedRecord = justDates.find((record) => record.id === 1);

				expect(initialRecord?.updatedAt?.valueOf()).not.toBe(
					updatedRecord?.updatedAt?.valueOf(),
				);

				const msDelay = 5000;

				for (const eachUser of justDates) {
					expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
						Date.now() - msDelay,
					);
				}
			},
		);

		// mySchema tests
		test.concurrent('mySchema :: select all fields', async ({ db }) => {
			await db.insert(usersMySchemaTable).values({ id: 1, name: 'John' });
			const result = await db.select().from(usersMySchemaTable);

			expect(result[0]!.createdAt).toBeInstanceOf(Date);
			// not timezone based timestamp, thats why it should not work here
			// t.assert(Math.abs(result[0]!.createdAt.getTime() - now) < 2000);
			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		});

		test.concurrent('mySchema :: select sql', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.select({
					name: sql`upper(${usersMySchemaTable.name})`,
				})
				.from(usersMySchemaTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('mySchema :: select typed sql', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.select({
					name: sql<string>`upper(${usersMySchemaTable.name})`,
				})
				.from(usersMySchemaTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('mySchema :: select distinct', async ({ db }) => {
			const usersDistinctTable = singlestoreTable('users_distinct', {
				id: int('id').notNull(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${usersDistinctTable}`);
			await db.execute(
				sql`create table ${usersDistinctTable} (id int, name text)`,
			);

			await db.insert(usersDistinctTable).values([
				{ id: 1, name: 'John' },
				{ id: 1, name: 'John' },
				{ id: 2, name: 'John' },
				{ id: 1, name: 'Jane' },
			]);
			const users = await db
				.selectDistinct()
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.id, usersDistinctTable.name);

			await db.execute(sql`drop table ${usersDistinctTable}`);

			expect(users).toEqual([
				{ id: 1, name: 'Jane' },
				{ id: 1, name: 'John' },
				{ id: 2, name: 'John' },
			]);
		});

		test.concurrent('mySchema :: insert returning sql', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			const [result, _] = await db
				.insert(usersMySchemaTable)
				.values({ id: 1, name: 'John' });

			expect(result.insertId).toBe(1);
		});

		test.concurrent('mySchema :: delete returning sql', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.delete(usersMySchemaTable)
				.where(eq(usersMySchemaTable.name, 'John'));

			expect(users[0].affectedRows).toBe(1);
		});

		test.concurrent(
			'mySchema :: update with returning partial',
			async ({ db }) => {
				await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

				await db.insert(usersMySchemaTable).values({ id: 1, name: 'John' });
				const updatedUsers = await db
					.update(usersMySchemaTable)
					.set({ name: 'Jane' })
					.where(eq(usersMySchemaTable.name, 'John'));

				const users = await db
					.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name })
					.from(usersMySchemaTable)
					.where(eq(usersMySchemaTable.id, 1));

				expect(updatedUsers[0].changedRows).toBe(1);

				expect(users).toEqual([{ id: 1, name: 'Jane' }]);
			},
		);

		test.concurrent(
			'mySchema :: delete with returning all fields',
			async ({ db }) => {
				await db.insert(usersMySchemaTable).values({ name: 'John' });
				const deletedUser = await db
					.delete(usersMySchemaTable)
					.where(eq(usersMySchemaTable.name, 'John'));

				expect(deletedUser[0].affectedRows).toBe(1);
			},
		);

		test.concurrent('mySchema :: insert + select', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db.insert(usersMySchemaTable).values({ id: 1, name: 'John' });
			const result = await db.select().from(usersMySchemaTable);
			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);

			await db.insert(usersMySchemaTable).values({ id: 2, name: 'Jane' });
			const result2 = await db
				.select()
				.from(usersMySchemaTable)
				.orderBy(asc(usersMySchemaTable.id));
			expect(result2).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: result2[0]!.createdAt,
				},
				{
					id: 2,
					name: 'Jane',
					verified: false,
					jsonb: null,
					createdAt: result2[1]!.createdAt,
				},
			]);
		});

		test.concurrent(
			'mySchema :: insert with overridden default values',
			async ({ db }) => {
				await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

				await db
					.insert(usersMySchemaTable)
					.values({ id: 1, name: 'John', verified: true });
				const result = await db.select().from(usersMySchemaTable);

				expect(result).toEqual([
					{
						id: 1,
						name: 'John',
						verified: true,
						jsonb: null,
						createdAt: result[0]!.createdAt,
					},
				]);
			},
		);

		test.concurrent('mySchema :: insert many', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db.insert(usersMySchemaTable).values([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'] },
				{ id: 3, name: 'Jane' },
				{ id: 4, name: 'Austin', verified: true },
			]);
			const result = await db
				.select({
					id: usersMySchemaTable.id,
					name: usersMySchemaTable.name,
					jsonb: usersMySchemaTable.jsonb,
					verified: usersMySchemaTable.verified,
				})
				.from(usersMySchemaTable)
				.orderBy(asc(usersMySchemaTable.id));

			expect(result).toEqual([
				{ id: 1, name: 'John', jsonb: null, verified: false },
				{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
				{ id: 3, name: 'Jane', jsonb: null, verified: false },
				{ id: 4, name: 'Austin', jsonb: null, verified: true },
			]);
		});

		test.concurrent(
			'mySchema :: select with group by as field',
			async ({ db }) => {
				await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

				await db.insert(usersMySchemaTable).values([
					{ id: 1, name: 'John' },
					{ id: 2, name: 'Jane' },
					{
						id: 3,
						name: 'Jane',
					},
				]);

				const result = await db
					.select({ name: usersMySchemaTable.name })
					.from(usersMySchemaTable)
					.groupBy(usersMySchemaTable.name)
					.orderBy(asc(usersMySchemaTable.id));

				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			},
		);

		test.concurrent(
			'mySchema :: select with group by as column + sql',
			async ({ db }) => {
				await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

				await db.insert(usersMySchemaTable).values([
					{ id: 1, name: 'John' },
					{ id: 2, name: 'Jane' },
					{
						id: 3,
						name: 'Jane',
					},
				]);

				const result = await db
					.select({ name: usersMySchemaTable.name })
					.from(usersMySchemaTable)
					.groupBy(usersMySchemaTable.id, sql`${usersMySchemaTable.name}`)
					.orderBy(asc(usersMySchemaTable.id));

				expect(result).toEqual([
					{ name: 'John' },
					{ name: 'Jane' },
					{ name: 'Jane' },
				]);
			},
		);

		test.concurrent('mySchema :: build query', async ({ db }) => {
			const query = db
				.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name })
				.from(usersMySchemaTable)
				.groupBy(usersMySchemaTable.id, usersMySchemaTable.name)
				.toSQL();

			expect(query).toEqual({
				sql:
					`select \`id\`, \`name\` from \`mySchema\`.\`userstest\` group by \`mySchema\`.\`userstest\`.\`id\`, \`mySchema\`.\`userstest\`.\`name\``,
				params: [],
			});
		});

		test.concurrent('mySchema :: insert with spaces', async ({ db }) => {
			await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

			await db
				.insert(usersMySchemaTable)
				.values({ id: 1, name: sql`'Jo   h     n'` });
			const result = await db
				.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name })
				.from(usersMySchemaTable);

			expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
		});

		test.concurrent(
			'mySchema :: prepared statement with placeholder in .where',
			async ({ db }) => {
				await db.execute(sql`truncate table \`mySchema\`.\`userstest\``);

				await db.insert(usersMySchemaTable).values({ id: 1, name: 'John' });
				const stmt = db
					.select({
						id: usersMySchemaTable.id,
						name: usersMySchemaTable.name,
					})
					.from(usersMySchemaTable)
					.where(eq(usersMySchemaTable.id, sql.placeholder('id')))
					.prepare();
				const result = await stmt.execute({ id: 1 });

				expect(result).toEqual([{ id: 1, name: 'John' }]);
			},
		);

		test.concurrent(
			'mySchema :: select from tables with same name from different schema using alias',
			async ({ db }) => {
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
					.select()
					.from(usersMySchemaTable)
					.leftJoin(customerAlias, eq(customerAlias.id, 11))
					.where(eq(usersMySchemaTable.id, 10));

				expect(result).toEqual([
					{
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
					},
				]);
			},
		);

		test.concurrent('insert $returningId: serial as id', async ({ db }) => {
			const result = await db
				.insert(usersTable)
				.values({ id: 1, name: 'John' })
				.$returningId();

			expectTypeOf(result).toEqualTypeOf<
				{
					id: number;
				}[]
			>();

			expect(result).toStrictEqual([{ id: 1 }]);
		});

		test.concurrent('insert $returningId: serial as id, not first column', async ({ db }) => {
			const usersTableDefNotFirstColumn = singlestoreTable('users2_returning_id_not_first', {
				name: text('name').notNull(),
				id: serial('id').primaryKey(),
			});

			await db.execute(sql`drop table if exists ${usersTableDefNotFirstColumn}`);
			await db.execute(
				sql`create table ${usersTableDefNotFirstColumn} (\`name\` text not null, \`id\` serial primary key)`,
			);

			const result = await db.insert(usersTableDefNotFirstColumn).values({ name: 'John' }).$returningId();

			expectTypeOf(result).toEqualTypeOf<{
				id: number;
			}[]>();

			expect(result).toStrictEqual([{ id: 1 }]);
		});

		test.concurrent('insert $returningId: serial as id, not first column, $default on other column', async ({ db }) => {
			const usersTableDefFn = singlestoreTable('users2_returning_id_default_fn', {
				name: text('name').notNull().$defaultFn(() => 'John'),
				id: serial('id').primaryKey(),
			});

			await db.execute(sql`drop table if exists ${usersTableDefFn}`);
			await db.execute(sql`create table ${usersTableDefFn} (\`name\` text not null, \`id\` serial primary key)`);

			const result = await db.insert(usersTableDefFn).values({ name: 'Jane' }).$returningId();

			expect(result).toStrictEqual([{ id: 1 }]);
		});

		test.concurrent(
			'insert $returningId: serial as id, batch insert',
			async ({ db }) => {
				const result = await db
					.insert(usersTable)
					.values([
						{ id: 1, name: 'John' },
						{ id: 2, name: 'John1' },
					])
					.$returningId();

				expectTypeOf(result).toEqualTypeOf<
					{
						id: number;
					}[]
				>();

				// singlestore auto increments when batch inserting, so the ids increment by one
				expect(result).toStrictEqual([{ id: 2 }, { id: 3 }]);
			},
		);

		test.concurrent(
			'insert $returningId: $default as primary key',
			async ({ db }) => {
				const uniqueKeys = [
					'ao865jf3mcmkfkk8o5ri495z',
					'dyqs529eom0iczo2efxzbcut',
				];
				let iterator = 0;

				const usersTableDefFn = singlestoreTable('users_default_fn', {
					customId: varchar('id', { length: 256 })
						.primaryKey()
						.$defaultFn(() => {
							const value = uniqueKeys[iterator]!;
							iterator++;
							return value;
						}),
					name: text('name').notNull(),
				});

				await setupReturningFunctionsTest(db);

				const result = await db
					.insert(usersTableDefFn)
					.values([{ name: 'John' }, { name: 'John1' }])
					//    ^?
					.$returningId();

				expectTypeOf(result).toEqualTypeOf<
					{
						customId: string;
					}[]
				>();

				expect(result).toStrictEqual([
					{ customId: 'ao865jf3mcmkfkk8o5ri495z' },
					{
						customId: 'dyqs529eom0iczo2efxzbcut',
					},
				]);
			},
		);

		test.concurrent(
			'insert $returningId: $default as primary key with value',
			async ({ db }) => {
				const uniqueKeys = [
					'ao865jf3mcmkfkk8o5ri495z',
					'dyqs529eom0iczo2efxzbcut',
				];
				let iterator = 0;

				const usersTableDefFn = singlestoreTable('users_default_fn', {
					customId: varchar('id', { length: 256 })
						.primaryKey()
						.$defaultFn(() => {
							const value = uniqueKeys[iterator]!;
							iterator++;
							return value;
						}),
					name: text('name').notNull(),
				});

				await setupReturningFunctionsTest(db);

				const result = await db
					.insert(usersTableDefFn)
					.values([{ name: 'John', customId: 'test' }, { name: 'John1' }])
					//    ^?
					.$returningId();

				expectTypeOf(result).toEqualTypeOf<
					{
						customId: string;
					}[]
				>();

				expect(result).toStrictEqual([
					{ customId: 'test' },
					{ customId: 'ao865jf3mcmkfkk8o5ri495z' },
				]);
			},
		);

		// TODO: Unkip this test when views are supported
		/* test.skip('mySchema :: view', async ({ db }) => {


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

            await db.insert(citiesMySchemaTable).values([{ id: 1, name: 'New York' }, { id: 2, name: 'Paris' }]);

            await db.insert(users2MySchemaTable).values([
                { id: 1, name: 'John', cityId: 1 },
                { id: 2, name: 'Jane', cityId: 1 },
                { id: 3, name: 'Jack', cityId: 2 },
            ]);

            {
                const result = await db.select().from(newYorkers1).orderBy(asc(newYorkers1.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select().from(newYorkers2).orderBy(asc(newYorkers2.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select().from(newYorkers3).orderBy(asc(newYorkers3.id));
                expect(result).toEqual([
                    { id: 1, name: 'John', cityId: 1 },
                    { id: 2, name: 'Jane', cityId: 1 },
                ]);
            }

            {
                const result = await db.select({ name: newYorkers1.name }).from(newYorkers1).orderBy(asc(newYorkers1.id));
                expect(result).toEqual([
                    { name: 'John' },
                    { name: 'Jane' },
                ]);
            }

            await db.execute(sql`drop view ${newYorkers1}`);
        }); */

		test.concurrent('limit 0', async ({ db }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db.select().from(usersTable).limit(0);

			expect(users).toEqual([]);
		});

		test.concurrent('limit -1', async ({ db }) => {
			// A negative limit isn't dropped: it reaches the database, which rejects it
			const query = db.select().from(usersTable).limit(-1);
			expect(query.toSQL().params).toStrictEqual([-1]);
			await expect(query).rejects.toThrow();
		});

		// SingleStore only accepts `offset` after `limit`, so every offset here comes with a limit
		test.concurrent('pagination: limit', async ({ db, push }) => {
			const items = singlestoreTable('pagination_1', { id: int('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(0).toSQL()).toStrictEqual({
				sql: 'select `id` from `pagination_1` order by `pagination_1`.`id` limit ?',
				params: [0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(5)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().limit(10)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: limit with offset', async ({ db, push }) => {
			const items = singlestoreTable('pagination_2', { id: int('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(2).offset(0).toSQL()).toStrictEqual({
				sql: 'select `id` from `pagination_2` order by `pagination_2`.`id` limit ? offset ?',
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
		// SingleStore accepts `offset` only after `limit`, so an offset alone has to reach the database with a limit
		test.skipIf(postponed).concurrent('pagination: offset without limit', async ({ db, push }) => {
			const items = singlestoreTable('pagination_5', { id: int('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(5)).toStrictEqual([]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: set operations', async ({ db, push }) => {
			const items = singlestoreTable('pagination_4', { id: int('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () =>
				db.select({ id: items.id }).from(items).where(lt(items.id, 4)).union(
					db.select({ id: items.id }).from(items).where(gte(items.id, 3)),
				).orderBy(items.id);

			expect(query().limit(2).offset(0).toSQL()).toStrictEqual({
				sql:
					'select * from ((select `id` from `pagination_4` where `pagination_4`.`id` < ?) union (select `id` from `pagination_4` where `pagination_4`.`id` >= ?)) `drizzle_union` order by `id` limit ? offset ?',
				params: [4, 3, 2, 0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(0).offset(0)).toStrictEqual([]);
			expect(await query().limit(2).offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(2).offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);

			const chained = () =>
				union(
					db.select({ id: items.id }).from(items).where(lt(items.id, 2)),
					db.select({ id: items.id }).from(items).where(eq(items.id, 3)),
					db.select({ id: items.id }).from(items).where(gte(items.id, 4)),
				).orderBy(items.id);
			expect(await chained().limit(0).offset(0)).toStrictEqual([]);
			expect(await chained().limit(2).offset(0)).toStrictEqual([{ id: 1 }, { id: 3 }]);
			expect(await chained().limit(2).offset(2)).toStrictEqual([{ id: 4 }, { id: 5 }]);
		});

		test.concurrent('sql operator as cte', async ({ db }) => {
			const users = singlestoreTable('users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id serial not null primary key, name text not null)`,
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

		// https://github.com/drizzle-team/drizzle-orm/issues/4464
		test.concurrent('db.execute modes', async ({ db, push }) => {
			const users = singlestoreTable('users_execute_modes', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }]);

			const rObj = await db.execute<{ id: number; name: string }>(
				sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
				'objects',
			);
			const rArr = await db.execute<[number, string]>(
				sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
				'arrays',
			);

			expect(rObj).toStrictEqual([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }]);
			expect(rArr).toStrictEqual([[1, 'First'], [2, 'Second']]);
		});

		test.concurrent('Query error wrapping', async ({ db, push }) => {
			const table = singlestoreTable('users_error_wrap', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ table });
			await expect(db.insert(table).values([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]))
				.rejects.toBeInstanceOf(DrizzleQueryError);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5939
		test.concurrent('Query error params', async ({ createDB }) => {
			for (const paramsInErrors of [undefined, false, true]) {
				const db = createDB({}, () => ({}), undefined, paramsInErrors);

				const error = await db.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`)
					.catch((e) => e);

				expect(error).toBeInstanceOf(DrizzleQueryError);
				expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
				expect(error.message).toBe(
					paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
				);
			}
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5939
		test.concurrent('Query error params - transaction', async ({ createDB }) => {
			for (const paramsInErrors of [undefined, false, true]) {
				const db = createDB({}, () => ({}), undefined, paramsInErrors);

				const error = await db.transaction(async (tx) => {
					await tx.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`);
				}).catch((e) => e);

				expect(error).toBeInstanceOf(DrizzleQueryError);
				expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
				expect(error.message).toBe(
					paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
				);
			}
		});

		test.concurrent('sql.Aliased in cte', async ({ db, push }) => {
			const users = singlestoreTable('users_109_sqla', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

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

		test.concurrent('left join (lateral)', async ({ db }) => {
			await db.insert(citiesTable).values([
				{ id: 1, name: 'Paris' },
				{ id: 2, name: 'London' },
			]);

			await db
				.insert(users2Table)
				.values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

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
				.leftJoinLateral(sq, sql`true`)
				.orderBy(citiesTable.id);

			expect(res).toStrictEqual([
				{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
				{ cityId: 2, cityName: 'London', userId: null, userName: null },
			]);
		});

		test.concurrent('inner join (lateral)', async ({ db }) => {
			await db.insert(citiesTable).values([
				{ id: 1, name: 'Paris' },
				{ id: 2, name: 'London' },
			]);

			await db
				.insert(users2Table)
				.values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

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

		test.concurrent('cross join (lateral)', async ({ db }) => {
			await db.insert(citiesTable).values([
				{ id: 1, name: 'Paris' },
				{ id: 2, name: 'London' },
			]);

			await db.insert(users2Table).values([
				{ name: 'John', cityId: 1 },
				{ name: 'Jane', cityId: 2 },
				{
					name: 'Patrick',
					cityId: 2,
				},
			]);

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
				.crossJoinLateral(sq)
				.orderBy(sq.userId, citiesTable.id);

			expect(res).toStrictEqual([
				{
					cityId: 1,
					cityName: 'Paris',
					userId: 1,
					userName: 'John',
				},
				{
					cityId: 2,
					cityName: 'London',
					userId: 2,
					userName: 'Jane',
				},
				{
					cityId: 2,
					cityName: 'London',
					userId: 3,
					userName: 'Patrick',
				},
			]);
		});

		test.concurrent('column.as', async ({ db, push }) => {
			const users = singlestoreTable('users_column_as', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			const cities = singlestoreTable('cities_column_as', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users, cities });

			try {
				await db.insert(cities).values([
					{
						id: 1,
						name: 'Firstistan',
					},
					{
						id: 2,
						name: 'Secondaria',
					},
				]);

				await db.insert(users).values([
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
				]);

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
			} finally {
				await db.execute(sql`DROP TABLE ${users}`).catch(() => null);
				await db.execute(sql`DROP TABLE ${cities}`).catch(() => null);
			}
		});

		test.concurrent('select from a many subquery', async ({ db, push }) => {
			const users2Table = singlestoreTable('users_many_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			const citiesTable = singlestoreTable('cities_many_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ citiesTable, users2Table });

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

			expect(res).toStrictEqual(
				expect.arrayContaining([
					{
						population: 1,
						name: 'Paris',
					},
					{
						population: 2,
						name: 'London',
					},
				]),
			);
		});

		test.concurrent('select from a one subquery', async ({ db, push }) => {
			const users2Table = singlestoreTable('users_one_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			const citiesTable = singlestoreTable('cities_one_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ citiesTable, users2Table });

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

			expect(res).toStrictEqual(
				expect.arrayContaining([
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
				]),
			);
		});

		test.concurrent(
			'test $onUpdateFn and $onUpdate works with sql value',
			async ({ db, push }) => {
				const users = singlestoreTable('users_on_update_sql', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					updatedAt: timestamp('updated_at')
						.notNull()
						.$onUpdate(() => sql`current_timestamp`),
				});

				await push({ users });

				await db.insert(users).values({
					name: 'John',
				});
				const insertResp = await db
					.select({ updatedAt: users.updatedAt })
					.from(users);
				await new Promise((resolve) => setTimeout(resolve, 1000));

				const now = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 1000));
				await db.update(users).set({
					name: 'John',
				});
				const updateResp = await db
					.select({ updatedAt: users.updatedAt })
					.from(users);

				expect(insertResp[0]?.updatedAt.getTime() ?? 0).lessThan(now);
				expect(updateResp[0]?.updatedAt.getTime() ?? 0).greaterThan(now);
			},
		);

		test.concurrent('placeholder + sql dates', async ({ db, push }) => {
			const dateTable = singlestoreTable('dates_placeholder_test', (t) => ({
				id: t.int('id').primaryKey().notNull(),
				date: t.datetime('date', { mode: 'date' }).notNull(),
				dateStr: t.datetime('date_str', { mode: 'string' }).notNull(),
				timestamp: t.timestamp('timestamp', { mode: 'date' }).notNull(),
				timestampStr: t
					.timestamp('timestamp_str', { mode: 'string' })
					.notNull(),
			}));

			await db.execute(sql`DROP TABLE IF EXISTS ${dateTable};`);
			await push({ dateTable });

			const date = new Date('2025-12-10T01:01:01.000Z');
			const timestamp = new Date('2025-12-10T01:01:01.000Z');
			const dateStr = date.toISOString().slice(0, -5).replace('T', ' ');
			const timestampStr = timestamp
				.toISOString()
				.slice(0, -5)
				.replace('T', ' ');

			await db
				.insert(dateTable)
				.values([
					{
						id: 1,
						date: date,
						dateStr: dateStr,
						timestamp: timestamp,
						timestampStr: timestampStr,
					},
					{
						id: 2,
						date: sql.placeholder('dateAsDate'),
						dateStr: sql.placeholder('dateStrAsDate'),
						timestamp: sql.placeholder('timestampAsDate'),
						timestampStr: sql.placeholder('timestampStrAsDate'),
					},
					{
						id: 3,
						date: sql.placeholder('dateAsString'),
						dateStr: sql.placeholder('dateStrAsString'),
						timestamp: sql.placeholder('timestampAsString'),
						timestampStr: sql.placeholder('timestampStrAsString'),
					},
					{
						id: 4,
						date: sql`${dateStr}`,
						dateStr: sql`${dateStr}`,
						timestamp: sql`${timestampStr}`,
						timestampStr: sql`${timestampStr}`,
					},
				])
				.execute({
					dateAsDate: date,
					dateAsString: dateStr,
					dateStrAsDate: date,
					dateStrAsString: dateStr,
					timestampAsDate: timestamp,
					timestampAsString: timestampStr,
					timestampStrAsDate: timestamp,
					timestampStrAsString: timestampStr,
				});

			const initial = await db.select().from(dateTable).orderBy(dateTable.id);

			await db.update(dateTable).set({
				date: sql`${dateStr}`,
				dateStr: sql`${dateStr}`,
				timestamp: sql`${timestampStr}`,
				timestampStr: sql`${timestampStr}`,
			});

			const updated = await db.select().from(dateTable).orderBy(dateTable.id);

			expect(initial).toStrictEqual([
				{
					id: 1,
					date,
					dateStr,
					timestamp,
					timestampStr,
				},
				{
					id: 2,
					date,
					dateStr,
					timestamp,
					timestampStr,
				},
				{
					id: 3,
					date,
					dateStr,
					timestamp,
					timestampStr,
				},
				{
					id: 4,
					date,
					dateStr,
					timestamp,
					timestampStr,
				},
			]);

			expect(updated).toStrictEqual(initial);
		});

		test.concurrent('all types', async ({ db, push }) => {
			const allTypesTable = makeAllTypes('all_types');
			await push({ allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const rawRes = await db.select().from(allTypesTable);

			expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
			expect(rawRes).toStrictEqual([allTypesData]);
			await assertJsonNodes(db, allTypesTable, [allTypesData]);

			await assertAllTypesUnions(db, allTypesTable);
			await assertAllTypesBounds(db);
			await assertAllTypesTemporalBounds(db);
		});

		test.concurrent('all types ~codecs~', async ({ createDB, push }) => {
			const db = createDB({ allTypesTable, ...boundsSchema }, (r) => ({
				...allTypesRelations(r),
				...boundsRelations(r),
			}));
			await push({ allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const session = (<any> db).session as SingleStoreSession;
			// query-path raw values come from a mapped prepared query, so that per-query parser overrides apply as for regular selects
			const queryRes = await (<any> session).prepareQuery(
				(<any> db).dialect.sqlToQuery(db.select().from(allTypesTable).getSQL()),
				'arrays',
				(rows: unknown[][]) => rows,
			).execute().then((e: unknown[][]) =>
				normalizeDataWithDbCodecs({
					db,
					columns: getColumns(allTypesTable),
					data: e,
					mode: 'query',
				})[0]
			);

			const { relationRes, rootRes } = await (<any> session).prepareQuery(
				// with a mapper, as drizzle runs its queries: the driver returns raw text for codecs only then
				(<any> db).dialect.sqlToQuery(
					db.query.allTypesTable.findFirst({
						with: {
							self: true,
						},
					}).getSQL(),
				),
				'objects',
				(rows: unknown[]) => rows,
			).execute().then((e: (AllTypes & { self: string })[]) => {
				const { self: relationRaw, ...rootRaw } = e[0]!;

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

			expect(queryRes).toStrictEqual(allTypesData);
			expect(relationRes).toStrictEqual(allTypesData);
			expect(rootRes).toStrictEqual(allTypesData);

			await assertAllTypesUnions(db);
			await assertAllTypesBounds(db, { rqb: true });
			await assertAllTypesTemporalBounds(db, { rqb: true });
		});

		test.concurrent('all types ~json~', async ({ db, push }) => {
			const table = singlestoreTable('all_types_json', {
				id: int('id').primaryKey(),
				json: json('json'),
			});
			await push({ table });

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

		// https://github.com/drizzle-team/drizzle-orm/issues/4878
		test.concurrent('.where with isNull in it', async ({ db, push }) => {
			const table = singlestoreTable('table_where_is_null', {
				col1: boolean(),
				col2: text(),
			});

			await push({ table });
			await db
				.insert(table)
				.values([{ col1: true }, { col1: false, col2: 'qwerty' }]);

			const query = db
				.select()
				.from(table)
				.where(eq(table.col1, isNull(table.col2)));
			expect(query.toSQL()).toStrictEqual({
				sql:
					'select `col1`, `col2` from `table_where_is_null` where `table_where_is_null`.`col1` = (`table_where_is_null`.`col2` is null)',
				params: [],
			});
			const res = await query;

			expect(res.length).toBe(2);
			expect(
				res.find((it) => it.col1 === true && it.col2 === null),
			).toStrictEqual({ col1: true, col2: null });
			expect(
				res.find((it) => it.col1 === false && it.col2 === 'qwerty'),
			).toStrictEqual({
				col1: false,
				col2: 'qwerty',
			});
		});

		test.concurrent('sql.identifier escape', async () => {
			const dialect = new SingleStoreDialect();
			const userInput = 'id` ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
			const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
			const str = dialect.sqlToQuery(query);
			expect(str.sql).toBe(
				'SELECT * FROM `users` ORDER BY `id`` ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--` ASC',
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4612
		test.concurrent('select with inline params in sql', async ({ db }) => {
			const users = singlestoreTable('users_115', {
				id: int('id').primaryKey(),
				name: text('name').notNull(),
			});

			const query = db
				.select({ sum: sql`sum(${3})`.inlineParams() })
				.from(users);

			expect(query.toSQL()).toStrictEqual({
				sql: 'select sum(3) from `users_115`',
				params: [],
			});
		});

		test.concurrent('Default value priority', async ({ db }) => {
			const exTbl = singlestoreTable('no_default_override', {
				id: int('id').primaryKey(),
				defSql: int('def_sql').default(sql`1`),
				defNum: int('def_num').default(1),
				defFn: int('def_fn').$defaultFn(() => 1),
				defUpdFn: int('def_upd_fn').$onUpdateFn(() => 1),
				defMix1: int('def_mix1').default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
				defMix2: int('def_mix2').$defaultFn(() => 2).$onUpdateFn(() => 3),
				defMix3: int('def_mix3').default(1).$defaultFn(() => 2),
				defMix4: int('def_mix4').default(sql`1`).$onUpdateFn(() => 3),
			});

			await db.execute(sql`drop table if exists ${exTbl}`);
			await db.execute(sql`
				create table ${exTbl} (
					id int not null primary key,
					def_sql int default 1,
					def_num int default 1,
					def_fn int,
					def_upd_fn int,
					def_mix1 int default 1,
					def_mix2 int,
					def_mix3 int default 1,
					def_mix4 int default 1
				)
			`);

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
		});

		test.concurrent('Mappers: correct mappers enabled', async ({ db, createDB }) => {
			const dialect: SingleStoreDialect = (<any> db).dialect;
			const jitDialect: SingleStoreDialect = (<any> createDB({}, () => ({}), true)).dialect;

			expect(dialect.mapperGenerators.relationalRows === makeDefaultRqbMapper).toStrictEqual(true);
			expect(dialect.mapperGenerators.rows === makeDefaultQueryMapper).toStrictEqual(true);
			expect(jitDialect.mapperGenerators.relationalRows === makeJitRqbMapper).toStrictEqual(true);
			expect(jitDialect.mapperGenerators.rows === makeJitQueryMapper).toStrictEqual(true);
		});

		const mappersDate = new Date('2026-04-02T00:00:00.000Z');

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
			// https://github.com/drizzle-team/drizzle-orm/issues/5724
			test.concurrent(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				let customCast = false;
				let customMap = false;

				const codecBypass = customType<{
					data: Date;
					driverData: string;
					jsonData: string;
				}>({
					codec: 'datetime',
					dataType: () => 'datetime',
					forJsonSelect: (identifier, sql) => {
						customCast = true;
						return sql`cast(${identifier} as char)`;
					},
					fromJson: (v) => {
						customMap = true;
						return new Date(v.replace(' ', 'T') + 'Z');
					},
					toDriver: (v) => v.toISOString().replace('T', ' ').replace('Z', ''),
				});

				const users = singlestoreTable((jit ? 'users_824' : 'users_823') as 'users_823', {
					id: int('id').primaryKey(),
					name: text('name').notNull(),
					createdAt: datetime('createdAt', { mode: 'date' }).notNull(),
					createdAtStr: datetime('createdAtStr', { mode: 'string' }).notNull(),
					cus: codecBypass('cus').notNull(),
				});

				await push({ users });

				const db = createDB({ users }, (r) => ({
					users: {
						self: r.one.users({
							from: r.users.id,
							to: r.users.id,
						}),
					},
				}), jit);

				const exDateStr = '1970-01-16 16:45:46';
				const exDate = new Date(exDateStr.replace(' ', 'T') + 'Z');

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
					maxStr: max(users.createdAtStr).as('maxStr'),
				}).from(users).groupBy(users.id);

				const nested = await db.query.users.findFirst({
					with: {
						self: true,
					},
				});

				const cols = {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					cus: exDate,
				};

				expect(res).toStrictEqual([{ ...cols, max: exDate, maxStr: exDateStr }]);

				expect(customCast).toBeTruthy();
				expect(customMap).toBeTruthy();

				expect(nested).toStrictEqual({ ...cols, self: cols });
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/1603
			test.concurrent(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const orgs = singlestoreTable((jit ? 'issue1603_orgs_jit' : 'issue1603_orgs') as 'issue1603_orgs', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
				}));
				const branding = singlestoreTable(
					(jit ? 'issue1603_branding_jit' : 'issue1603_branding') as 'issue1603_branding',
					(t) => ({
						id: t.int('id').primaryKey(),
						orgId: t.int('org_id'),
						logo: t.text('logo'),
						panelBackground: t.text('panel_background'),
					}),
				);

				await push({ orgs, branding });
				const db = jit ? createDB({ orgs, branding }, () => ({}), true) : defaultDb;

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

			test.concurrent(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_1' : 'mappers_users_1') as 'mappers_users_1', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				const result = await db.select().from(users);

				expect(result).toStrictEqual([]);
			});

			test.concurrent(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_2' : 'mappers_users_2') as 'mappers_users_2', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]);

				const selected = await db.select({ name: users.name }).from(users);

				expect(selected).toStrictEqual([{ name: 'First' }]);
			});

			test.concurrent(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_3' : 'mappers_users_3') as 'mappers_users_3', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]);

				const selected = await db.select({ isBanned: users.isBanned }).from(users);

				expect(selected).toStrictEqual([{ isBanned: null }]);
			});

			test.concurrent(`Mappers: insert $returningId + select${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_4' : 'mappers_users_4') as 'mappers_users_4', (t) => ({
					id: t.serial('id').primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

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

				expectTypeOf(insertedIds).toEqualTypeOf<{ id: number }[]>();
				expect(insertedIds).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);

				const selected = await db.select().from(users).orderBy(users.id);

				await db.update(users).set({
					isBanned: false,
				}).where(eq(users.id, 2));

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

			test.concurrent(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_5' : 'mappers_users_5') as 'mappers_users_5', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const posts = singlestoreTable((jit ? 'jit_mappers_posts_1' : 'mappers_posts_1') as 'mappers_posts_1', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.bigint('author_id', { mode: 'number' }),
					content: t.text('content'),
				}));

				await push({ users, posts });
				const db = jit ? createDB({ users, posts }, () => ({}), true) : defaultDb;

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

			test.concurrent(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'jit_mappers_users_6' : 'mappers_users_6') as 'mappers_users_6', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const posts = singlestoreTable((jit ? 'jit_mappers_posts_2' : 'mappers_posts_2') as 'mappers_posts_2', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.bigint('author_id', { mode: 'number' }),
					content: t.text('content'),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, (r) => ({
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
				}), jit);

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
				}]);
				await db.insert(posts).values({
					id: 1,
					authorId: 1,
					content: 'p1',
				});

				const simple1 = await db.query.users.findFirst({ orderBy: { id: 'asc' } });
				const simple2 = await db.query.users.findMany({ orderBy: { id: 'asc' } });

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
					orderBy: { id: 'asc' },
					extras: {
						sql: sql`SELECT 1`.mapWith(Number),
						sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
					},
				});
				const extra2 = await db.query.users.findMany({
					orderBy: { id: 'asc' },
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
					orderBy: { id: 'asc' },
					with: {
						post: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
						posts: {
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
					orderBy: { id: 'asc' },
					with: {
						post: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
						},
						posts: {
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
							authorId: 1,
							content: 'p1',
							id: 1,
							sql: 1,
							sqlWrapper: 2,
						},
						posts: {
							authorId: 1,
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
							authorId: 1,
							content: 'p1',
							id: 1,
							sql: 1,
							sqlWrapper: 2,
						},
						posts: {
							authorId: 1,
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

			test.concurrent(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'jo_kinds_users_jit' : 'jo_kinds_users') as 'jo_kinds_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'jo_kinds_posts_jit' : 'jo_kinds_posts') as 'jo_kinds_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const customs = singlestoreTable((jit ? 'jo_kinds_custom_jit' : 'jo_kinds_custom') as 'jo_kinds_custom', {
					value: customText('value').notNull(),
				});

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
				const users = singlestoreTable((jit ? 'jo_joins_users_jit' : 'jo_joins_users') as 'jo_joins_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'jo_joins_posts_jit' : 'jo_joins_posts') as 'jo_joins_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const users = singlestoreTable((jit ? 'jo_auto_users_jit' : 'jo_auto_users') as 'jo_auto_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'jo_auto_posts_jit' : 'jo_auto_posts') as 'jo_auto_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const users = singlestoreTable((jit ? 'sql_null_users_jit' : 'sql_null_users') as 'sql_null_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'sql_null_posts_jit' : 'sql_null_posts') as 'sql_null_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
			});

			// Fields of a subquery, CTE or view are referenced by their names - tables are groups of their columns,
			// columns with clashing names are aliased with `.as()`, scalar subqueries are referenced by their alias
			test.concurrent(`Subqueries: tables, clashing columns and scalar subqueries are referenced through the source${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'sq_ref_users_jit' : 'sq_ref_users') as 'sq_ref_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				}));
				const posts = singlestoreTable((jit ? 'sq_ref_posts_jit' : 'sq_ref_posts') as 'sq_ref_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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

				const joinedSq = await db.select({ id: posts.id, user: sq.user, title: sq.title }).from(posts)
					.leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);
				expectTypeOf(joinedSq).toEqualTypeOf<{ id: number; user: Row['user'] | null; title: string | null }[]>();
				expect(joinedSq).toStrictEqual([{ id: 1, user: row.user, title: 'P1' }, { id: 2, user: null, title: null }]);
			});

			test.concurrent(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'nest_users_jit' : 'nest_users') as 'nest_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'nest_posts_jit' : 'nest_posts') as 'nest_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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

				const cteGroups = await db.with(cte).select({ author: cte.author, computed: cte.computed }).from(posts)
					.leftJoin(
						cte,
						eq(cte.id, sql`${posts.id} + 1`),
					).orderBy(posts.id);

				expectTypeOf(cteGroups).toEqualTypeOf<
					{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
				>();
				expect(cteGroups).toStrictEqual(projected);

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
				}).from(outerPosts).leftJoin(deepCte, eq(deepCte.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
					outerPosts.id,
				);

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
			});

			test.concurrent(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'jo_sq_users_jit' : 'jo_sq_users') as 'jo_sq_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'jo_sq_posts_jit' : 'jo_sq_posts') as 'jo_sq_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const users = singlestoreTable((jit ? 'jo_with_users_jit' : 'jo_with_users') as 'jo_with_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'jo_with_posts_jit' : 'jo_with_posts') as 'jo_with_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const users = singlestoreTable(
					(jit ? 'jo_joined_sq_users_jit' : 'jo_joined_sq_users') as 'jo_joined_sq_users',
					(t) => ({
						id: t.int('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
						meta: t.json('meta').$type<{ tags: string[] }>(),
					}),
				);
				const posts = singlestoreTable(
					(jit ? 'jo_joined_sq_posts_jit' : 'jo_joined_sq_posts') as 'jo_joined_sq_posts',
					(t) => ({
						id: t.int('id').primaryKey(),
						authorId: t.int('author_id'),
						title: t.text('title').notNull(),
					}),
				);

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
					{ [getTableName(posts)]: jsonObjectPosts[0]!, lateral_sq: { author: first } },
					{ [getTableName(posts)]: jsonObjectPosts[1]!, lateral_sq: { author: first } },
					{ [getTableName(posts)]: jsonObjectPosts[2]!, lateral_sq: null },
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

			test.concurrent(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = singlestoreTable((jit ? 'ja_kinds_users_jit' : 'ja_kinds_users') as 'ja_kinds_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'ja_kinds_posts_jit' : 'ja_kinds_posts') as 'ja_kinds_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const customs = singlestoreTable((jit ? 'ja_kinds_custom_jit' : 'ja_kinds_custom') as 'ja_kinds_custom', {
					value: customText('value').notNull(),
				});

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
				const users = singlestoreTable((jit ? 'ja_sq_users_jit' : 'ja_sq_users') as 'ja_sq_users', (t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}));
				const posts = singlestoreTable((jit ? 'ja_sq_posts_jit' : 'ja_sq_posts') as 'ja_sq_posts', (t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				expect(joinedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() }))).toStrictEqual(
					[
						{ id: 1, titles: ['P1', 'P2'] },
						{ id: 2, titles: null },
					],
				);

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
				const users = singlestoreTable((jit ? 'mappers_users_jdn' : 'mappers_users_dn') as 'mappers_users_dn', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const internalStaff = singlestoreTable(
					(jit ? 'internal_staff_qm_jdn' : 'internal_staff_qm_dn') as 'internal_staff_qm_dn',
					{
						userId: int('user_id').notNull().primaryKey(),
					},
				);

				const ticket = singlestoreTable((jit ? 'ticket_qm_jdn' : 'ticket_qm_dn') as 'ticket_qm_dn', {
					staffId: int('staff_id').notNull(),
				});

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
				await db.insert(internalStaff).values([{
					userId: 1,
				}, {
					userId: 2,
				}]);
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

				expect(selected).toStrictEqual(
					[
						{
							internal_staff: {
								[getTableName(internalStaff)]: {
									userId: 1,
								},
								[getTableName(users)]: {
									createdAt: mappersDate,
									id: 1,
									isBanned: null,
									name: 'First',
								},
							},
							[getTableName(ticket)]: {
								staffId: 1,
							},
						},
						{
							internal_staff: {
								[getTableName(internalStaff)]: {
									userId: 2,
								},
								[getTableName(users)]: {
									createdAt: mappersDate,
									id: 2,
									isBanned: true,
									name: 'Second',
								},
							},
							[getTableName(ticket)]: {
								staffId: 2,
							},
						},
						{
							internal_staff: null,
							[getTableName(ticket)]: {
								staffId: 3,
							},
						},
					],
				);
			});
		}

		test.concurrent('concat, substring expressions', async ({ db, push }) => {
			const users = singlestoreTable('expr_concat_substring', {
				id: int('id').primaryKey(),
				first: text('first').notNull(),
				last: text('last').notNull(),
			});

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
				withBigint: concat(users.first, 9223372036854775807n),
				variadic: concat(users.first, ' ', users.last, ' #', users.id),
				from: substring(users.first, { from: 3 }),
				for: substring(users.first, { from: 1, for: 2 }),
				fromFor: substring(users.first, { from: 2, for: 3 }),
				fromSql: substring(users.first, { from: sql`${users.id} + 1` }),
				fromForSql: substring(users.first, { from: sql`${users.id} + 1`, for: users.id }),
				bigFrom: substring(users.first, { from: 9223372036854775807n }),
				bigFor: substring(users.first, { from: 2, for: 9223372036854775807n }),
			}).from(users).orderBy(users.id);

			expect(res).toStrictEqual([
				{
					withString: 'Johnathan!',
					withColumn: 'JohnathanDoe',
					withSql: 'Johnathan.',
					withBigint: 'Johnathan9223372036854775807',
					variadic: 'Johnathan Doe #1',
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
					withBigint: 'Jane9223372036854775807',
					variadic: 'Jane Roe #2',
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
				and(eq(concat(users.first, ' Doe'), 'Johnathan Doe'), eq(substring(users.first, { from: 1, for: 4 }), 'John')),
			);

			expect(filtered).toStrictEqual([{ id: 1 }]);

			const prepared = db.select({
				withString: concat(users.first, sql.placeholder('suffix')),
				variadic: concat(sql.placeholder('prefix'), users.first, sql.placeholder('number'), sql.placeholder('bigint')),
				from: substring(users.first, { from: sql.placeholder('from') }),
				fromFor: substring(users.first, { from: sql.placeholder('from'), for: sql.placeholder('for') }),
				bigFrom: substring(users.first, { from: sql.placeholder('bigFrom') }),
				bigFor: substring(users.first, { from: sql.placeholder('from'), for: sql.placeholder('bigFor') }),
			}).from(users).where(eq(users.id, 1)).prepare();

			expect(
				await prepared.execute({
					suffix: '!',
					prefix: '#',
					number: 1,
					bigint: 9223372036854775807n,
					from: 2,
					for: 3,
					bigFrom: 9223372036854775807n,
					bigFor: 9223372036854775807n,
				}),
			).toStrictEqual([{
				withString: 'Johnathan!',
				variadic: '#Johnathan19223372036854775807',
				from: 'ohnathan',
				fromFor: 'ohn',
				bigFrom: '',
				bigFor: 'ohnathan',
			}]);
		});
	});
}
