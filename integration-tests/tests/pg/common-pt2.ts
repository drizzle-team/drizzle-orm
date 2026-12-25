import { postponed } from '@drizzle/test-utils';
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
	DrizzleQueryError,
	eq,
	getColumns,
	getTableColumns,
	gt,
	gte,
	ilike,
	inArray,
	is,
	isNull,
	like,
	lt,
	makeDefaultQueryMapper,
	makeDefaultRqbMapper,
	makeJitQueryMapper,
	makeJitRqbMapper,
	max,
	min,
	not,
	or,
	sql,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import {
	alias,
	bigint,
	bigserial,
	boolean,
	char,
	customType,
	except,
	exceptAll,
	getMaterializedViewConfig,
	getViewConfig,
	integer,
	intersect,
	intersectAll,
	json,
	jsonb,
	numeric,
	parsePgArray,
	PgAsyncSession,
	PgDialect,
	pgEnum,
	pgMaterializedView,
	pgSchema,
	pgTable,
	pgTableCreator,
	type PgTableFn,
	pgView,
	type PgViewFn,
	primaryKey,
	serial,
	snakeCase,
	text,
	time,
	timestamp,
	union,
	unionAll,
	uuid as pgUuid,
	varchar,
} from 'drizzle-orm/pg-core';
import type { PgAsyncDatabase } from 'drizzle-orm/pg-core/async/db';
import { PgliteDatabase } from 'drizzle-orm/pglite';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { describe, expect, expectTypeOf } from 'vitest';
import { assertJsonNodes } from '~/json-nodes';
import { jsonRows, parseStoredJson } from '~/json-values';
import { expectRecentTime } from '~/recent-time';
import {
	type AllTypes,
	allTypesData,
	allTypesEnum,
	allTypesRelations,
	allTypesTable,
	assertAllTypesBounds,
	assertAllTypesEmptyArrays,
	assertAllTypesNullArrayElements,
	assertAllTypesTemporalBounds,
	assertAllTypesTemporalBoundsInSessions,
	assertAllTypesUnions,
	assertCustomTypeNullArrayElements,
	boundsRelations,
	boundsSchema,
	makeAllTypes,
} from './all-types';
import type { Test } from './instrumentation';
import { normalizeDataWithDbCodecs } from './utils';

const dnStaff = pgTable('dn_staff', {
	userId: integer('user_id').primaryKey(),
});
const dnPeople = pgTable('dn_people', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
	nick: text('nick'),
});
const dnTicket = pgTable('dn_ticket', {
	id: serial('id').primaryKey(),
	staffId: integer('staff_id'),
});
const dnVStaff = pgTable('dn_vstaff', {
	id: integer('id').primaryKey(),
	deptId: integer('dept_id'),
});
const dnDept = pgTable('dn_dept', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});
const dnEmp = pgTable('dn_emp', {
	id: serial('id').primaryKey(),
	staffId: integer('staff_id'),
});
const dnStaffView = pgView('dn_staff_view').as((qb) =>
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

async function resetDeepNullification(db: PgAsyncDatabase<any, any>) {
	await db.execute(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
	for (const t of Object.values(dnTables)) await db.execute(sql`DROP TABLE IF EXISTS ${t} CASCADE`);
}

async function runDeepNullification(db: PgAsyncDatabase<any, any>) {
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

const msDelay = 15000;

/** Tables and views of jit mapper variants: same names in another schema keep selections' keys identical, without collisions */
const mappersTable = (jit: boolean): PgTableFn<string | undefined> => jit ? pgSchema('mySchema').table : pgTable;
const mappersView = (jit: boolean): PgViewFn<string | undefined> => jit ? pgSchema('mySchema').view : pgView;

export function tests(test: Test) {
	describe('common', () => {
		test.concurrent(
			'set operations (mixed) from query builder with subquery',
			async ({ db, push }) => {
				const cities2Table = pgTable('cities_1', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = pgTable('users2_1', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => cities2Table.id),
				});

				await push({ cities2Table, users2Table });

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

				const sq = db
					.select()
					.from(cities2Table)
					.where(gt(cities2Table.id, 1))
					.as('sq');

				const result = await db
					.select()
					.from(cities2Table)
					.except(({ unionAll }) =>
						unionAll(
							db.select().from(sq),
							db.select().from(cities2Table).where(eq(cities2Table.id, 2)),
						)
					);

				expect(result).toHaveLength(1);

				expect(result).toEqual([{ id: 1, name: 'New York' }]);

				await expect(
					(async () => {
						db.select()
							.from(cities2Table)
							.except(({ unionAll }) =>
								unionAll(
									db
										.select({ name: cities2Table.name, id: cities2Table.id })
										.from(cities2Table)
										.where(gt(cities2Table.id, 1)),
									db.select().from(cities2Table).where(eq(cities2Table.id, 2)),
								)
							);
					})(),
				).rejects.toThrowError();
			},
		);

		test.concurrent(
			'set operations (mixed all) as function',
			async ({ db, push }) => {
				const cities2Table = pgTable('cities_2', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = pgTable('users2_2', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => cities2Table.id),
				});

				await push({ cities2Table, users2Table });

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

				const result = await union(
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
					db.select().from(cities2Table).where(gt(cities2Table.id, 1)),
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
							),
							db.select().from(cities2Table).where(gt(cities2Table.id, 1)),
						).orderBy(asc(sql`id`));
					})(),
				).rejects.toThrowError();
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/4189
		test.concurrent(
			'set operations; union; date mode',
			async ({ db, push }) => {
				const recipes = pgTable('recipes', {
					id: serial().primaryKey(),
					publishedAt: timestamp({ mode: 'date' }).defaultNow(),
				});

				const recipesQuery = db
					.select({
						id: recipes.id,
						publishedAt: recipes.publishedAt,
					})
					.from(recipes);

				const creators = pgTable('creators', {
					id: serial().primaryKey(),
					publishedAt: timestamp({ mode: 'date' }).defaultNow(),
				});

				const creatorsQuery = db
					.select({
						id: creators.id,
						publishedAt: creators.publishedAt,
					})
					.from(creators);

				await push({ recipes, creators });
				await db.insert(recipes).values({});
				await db.insert(creators).values({});

				const unionQuery = union(creatorsQuery, recipesQuery);
				const result = await unionQuery;

				for (const val of result) {
					expect(val.publishedAt).toBeInstanceOf(Date);
				}
			},
		);

		test.concurrent('aggregate function: count', async ({ db, push }) => {
			const aggregateTable = pgTable('aggregate_table_3', {
				id: serial('id').notNull(),
				name: text('name').notNull(),
				value: integer('value'),
				nullOnly: integer('null_only'),
			});

			await push({ aggregateTable });

			await db.insert(aggregateTable).values([
				{ name: 'value 1', value: 10 },
				{ name: 'value 1', value: 20 },
				{ name: 'value 2', value: 50 },
				{ name: 'value 3', value: 20 },
				{ name: 'value 4', value: 90 },
				{ name: 'value 5', value: 10 },
				{ name: 'value 6', nullOnly: null },
			]);

			const result1 = await db.select({ value: count() }).from(aggregateTable);
			const result2 = await db
				.select({ value: count(aggregateTable.value) })
				.from(aggregateTable);
			const result3 = await db
				.select({ value: countDistinct(aggregateTable.name) })
				.from(aggregateTable);

			expect(result1[0]?.value).toBe(7);
			expect(result2[0]?.value).toBe(6);
			expect(result3[0]?.value).toBe(6);
		});

		test.concurrent('aggregate function: avg', async ({ db, push }) => {
			const aggregateTable = pgTable('aggregate_table_4', {
				id: serial('id').notNull(),
				name: text('name').notNull(),
				value: integer('value'),
				nullOnly: integer('null_only'),
			});

			await push({ aggregateTable });

			await db.insert(aggregateTable).values([
				{ name: 'value 1', value: 10 },
				{ name: 'value 1', value: 20 },
				{ name: 'value 2', value: 50 },
				{ name: 'value 3', value: 20 },
				{ name: 'value 4', value: 90 },
				{ name: 'value 5', value: 10 },
				{ name: 'value 6', nullOnly: null },
			]);

			const result1 = await db
				.select({ value: avg(aggregateTable.value) })
				.from(aggregateTable);
			const result2 = await db
				.select({ value: avg(aggregateTable.nullOnly) })
				.from(aggregateTable);
			const result3 = await db
				.select({ value: avgDistinct(aggregateTable.value) })
				.from(aggregateTable);

			expect(result1[0]?.value).toBe('33.3333333333333333');
			expect(result2[0]?.value).toBeNull();
			expect(result3[0]?.value).toBe('42.5000000000000000');
		});

		test.concurrent('aggregate function: sum', async ({ db, push }) => {
			const aggregateTable = pgTable('aggregate_table_5', {
				id: serial('id').notNull(),
				name: text('name').notNull(),
				value: integer('value'),
				nullOnly: integer('null_only'),
			});

			await push({ aggregateTable });

			await db.insert(aggregateTable).values([
				{ name: 'value 1', value: 10 },
				{ name: 'value 1', value: 20 },
				{ name: 'value 2', value: 50 },
				{ name: 'value 3', value: 20 },
				{ name: 'value 4', value: 90 },
				{ name: 'value 5', value: 10 },
				{ name: 'value 6', nullOnly: null },
			]);

			const result1 = await db
				.select({ value: sum(aggregateTable.value) })
				.from(aggregateTable);
			const result2 = await db
				.select({ value: sum(aggregateTable.nullOnly) })
				.from(aggregateTable);
			const result3 = await db
				.select({ value: sumDistinct(aggregateTable.value) })
				.from(aggregateTable);

			expect(result1[0]?.value).toBe('200');
			expect(result2[0]?.value).toBeNull();
			expect(result3[0]?.value).toBe('170');
		});

		test.concurrent('aggregate function: max', async ({ db, push }) => {
			const aggregateTable = pgTable('aggregate_table_6', {
				id: serial('id').notNull(),
				name: text('name').notNull(),
				value: integer('value'),
				nullOnly: integer('null_only'),
			});

			await push({ aggregateTable });

			await db.insert(aggregateTable).values([
				{ name: 'value 1', value: 10 },
				{ name: 'value 1', value: 20 },
				{ name: 'value 2', value: 50 },
				{ name: 'value 3', value: 20 },
				{ name: 'value 4', value: 90 },
				{ name: 'value 5', value: 10 },
				{ name: 'value 6', nullOnly: null },
			]);

			const result1 = await db
				.select({ value: max(aggregateTable.value) })
				.from(aggregateTable);
			const result2 = await db
				.select({ value: max(aggregateTable.nullOnly) })
				.from(aggregateTable);

			expect(result1[0]?.value).toBe(90);
			expect(result2[0]?.value).toBeNull();
		});

		test.concurrent('aggregate function: min', async ({ db, push }) => {
			const aggregateTable = pgTable('aggregate_table_7', {
				id: serial('id').notNull(),
				name: text('name').notNull(),
				value: integer('value'),
				nullOnly: integer('null_only'),
			});

			await push({ aggregateTable });

			await db.insert(aggregateTable).values([
				{ name: 'value 1', value: 10 },
				{ name: 'value 1', value: 20 },
				{ name: 'value 2', value: 50 },
				{ name: 'value 3', value: 20 },
				{ name: 'value 4', value: 90 },
				{ name: 'value 5', value: 10 },
				{ name: 'value 6', nullOnly: null },
			]);

			const result1 = await db
				.select({ value: min(aggregateTable.value) })
				.from(aggregateTable);
			const result2 = await db
				.select({ value: min(aggregateTable.nullOnly) })
				.from(aggregateTable);

			expect(result1[0]?.value).toBe(10);
			expect(result2[0]?.value).toBeNull();
		});

		test.concurrent('array mapping and parsing', async ({ db, push }) => {
			const arrays = pgTable('arrays_tests_7', {
				id: serial('id').primaryKey(),
				tags: text('tags').array(),
				nested: text('nested').array('[][]'),
				numbers: integer('numbers').notNull().array(),
			});

			await push({ arrays });

			await db.insert(arrays).values({
				tags: ['', 'b', 'c'],
				nested: [
					['1', ''],
					['3', '\\a'],
				],
				numbers: [1, 2, 3],
			});

			const result = await db.select().from(arrays);

			expect(result).toEqual([
				{
					id: 1,
					tags: ['', 'b', 'c'],
					nested: [
						['1', ''],
						['3', '\\a'],
					],
					numbers: [1, 2, 3],
				},
			]);
		});

		test.concurrent(
			'test $onUpdateFn and $onUpdate works as $default',
			async ({ db, push }) => {
				const usersOnUpdate = pgTable('users_on_update_8', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					updateCounter: integer('update_counter')
						.default(sql`1`)
						.$onUpdateFn(() => sql`update_counter + 1`),
					updatedAt: timestamp('updated_at', {
						mode: 'date',
						precision: 3,
					}).$onUpdate(() => new Date()),
					alwaysNull: text('always_null')
						.$type<string | null>()
						.$onUpdate(() => null),
				});

				await push({ usersOnUpdate });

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

				for (const eachUser of justDates) {
					expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
						Date.now() - msDelay,
					);
				}
			},
		);

		test.concurrent(
			'test $onUpdateFn and $onUpdate works updating',
			async ({ db, push }) => {
				const usersOnUpdate = pgTable('users_on_update_9', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					updateCounter: integer('update_counter')
						.default(sql`1`)
						.$onUpdateFn(() => sql`update_counter + 1`),
					updatedAt: timestamp('updated_at', {
						mode: 'date',
						precision: 3,
					}).$onUpdate(() => new Date()),
					alwaysNull: text('always_null')
						.$type<string | null>()
						.$onUpdate(() => null),
				});

				await push({ usersOnUpdate });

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
					.select({ updatedAt })
					.from(usersOnUpdate)
					.orderBy(asc(usersOnUpdate.id));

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

				// expect(initial[0]?.updatedAt?.valueOf()).not.toBe(justDates[0]?.updatedAt?.valueOf());

				for (const eachUser of justDates) {
					expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
						Date.now() - msDelay,
					);
				}
			},
		);

		test.concurrent(
			'test if method with sql operators',
			async ({ db, push }) => {
				const users = pgTable('users_106', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					age: integer('age').notNull(),
					city: text('city').notNull(),
				});

				await push({ users });

				await db.insert(users).values([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition1 = true;

				const [result1] = await db
					.select()
					.from(users)
					.where(eq(users.id, 1).if(condition1));

				expect(result1).toEqual({
					id: 1,
					name: 'John',
					age: 20,
					city: 'New York',
				});

				const condition2 = 1;

				const [result2] = await db
					.select()
					.from(users)
					.where(sql`${users.id} = 1`.if(condition2));

				expect(result2).toEqual({
					id: 1,
					name: 'John',
					age: 20,
					city: 'New York',
				});

				const condition3 = 'non-empty string';

				const result3 = await db
					.select()
					.from(users)
					.where(
						or(eq(users.id, 1).if(condition3), eq(users.id, 2).if(condition3)),
					);

				expect(result3).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{
						id: 2,
						name: 'Alice',
						age: 21,
						city: 'New York',
					},
				]);

				const condtition4 = false;

				const result4 = await db
					.select()
					.from(users)
					.where(eq(users.id, 1).if(condtition4));

				expect(result4).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition5 = undefined;

				const result5 = await db
					.select()
					.from(users)
					.where(sql`${users.id} = 1`.if(condition5));

				expect(result5).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition6 = null;

				const result6 = await db
					.select()
					.from(users)
					.where(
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

				const result7 = await db
					.select()
					.from(users)
					.where(
						and(
							gt(users.age, 20).if(condition7.term1),
							eq(users.city, 'New York').if(condition7.term2),
						),
					);

				expect(result7).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
				]);

				const condition8 = {
					term1: '',
					term2: 'non-empty string',
				};

				const result8 = await db
					.select()
					.from(users)
					.where(
						or(
							lt(users.age, 21).if(condition8.term1),
							eq(users.city, 'London').if(condition8.term2),
						),
					);

				expect(result8).toEqual([
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition9 = {
					term1: 1,
					term2: true,
				};

				const result9 = await db
					.select()
					.from(users)
					.where(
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

				const result10 = await db
					.select()
					.from(users)
					.where(
						and(
							sql`length(${users.name}) <= ${condition10.term1}`.if(
								condition10.term1,
							),
							gt(users.age, condition10.term2).if(condition10.term2 > 20),
						),
					);

				expect(result10).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition11 = true;

				const result11 = await db
					.select()
					.from(users)
					.where(
						or(eq(users.city, 'New York'), gte(users.age, 22))!.if(condition11),
					);

				expect(result11).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition12 = false;

				const result12 = await db
					.select()
					.from(users)
					.where(
						and(eq(users.city, 'London'), gte(users.age, 23))!.if(condition12),
					);

				expect(result12).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition13 = true;

				const result13 = await db
					.select()
					.from(users)
					.where(sql`(city = 'New York' or age >= 22)`.if(condition13));

				expect(result13).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);

				const condition14 = false;

				const result14 = await db
					.select()
					.from(users)
					.where(sql`(city = 'London' and age >= 23)`.if(condition14));

				expect(result14).toEqual([
					{ id: 1, name: 'John', age: 20, city: 'New York' },
					{ id: 2, name: 'Alice', age: 21, city: 'New York' },
					{ id: 3, name: 'Nick', age: 22, city: 'London' },
					{ id: 4, name: 'Lina', age: 23, city: 'London' },
				]);
			},
		);

		// MySchema tests
		test.concurrent('mySchema :: select all fields', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
				jsonb: jsonb('jsonb').$type<string[]>(),
				createdAt: timestamp('created_at', { withTimezone: true })
					.notNull()
					.defaultNow(),
			});

			await push({ users });

			const now = Date.now();

			await db.insert(users).values({ name: 'John' });
			const result = await db.select().from(users);

			expect(result[0]!.createdAt).toBeInstanceOf(Date);
			expectRecentTime(result[0]!.createdAt, now);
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

		test.concurrent('mySchema :: select sql', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_10', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ name: 'John' });
			const usersResult = await db
				.select({
					name: sql`upper(${users.name})`,
				})
				.from(users);

			expect(usersResult).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('mySchema :: select typed sql', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_111', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ name: 'John' });
			const usersResult = await db
				.select({
					name: sql<string>`upper(${users.name})`,
				})
				.from(users);

			expect(usersResult).toEqual([{ name: 'JOHN' }]);
		});

		test.concurrent('mySchema :: select distinct', async ({ db, push }) => {
			const usersDistinctTable = pgTable('users_distinct_1', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ usersDistinctTable });

			await db.insert(usersDistinctTable).values([
				{ id: 1, name: 'John' },
				{ id: 1, name: 'John' },
				{ id: 2, name: 'John' },
				{ id: 1, name: 'Jane' },
			]);
			const users1 = await db
				.selectDistinct()
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.id, usersDistinctTable.name);
			const users2 = await db
				.selectDistinctOn([usersDistinctTable.id])
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.id);
			const users3 = await db
				.selectDistinctOn([usersDistinctTable.name], {
					name: usersDistinctTable.name,
				})
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.name);

			expect(users1).toEqual([
				{ id: 1, name: 'Jane' },
				{ id: 1, name: 'John' },
				{ id: 2, name: 'John' },
			]);

			expect(users2).toHaveLength(2);
			expect(users2[0]?.id).toBe(1);
			expect(users2[1]?.id).toBe(2);

			expect(users3).toHaveLength(2);
			expect(users3[0]?.name).toBe('Jane');
			expect(users3[1]?.name).toBe('John');
		});

		test.concurrent(
			'mySchema :: insert returning sql',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_2', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				const result = await db
					.insert(users)
					.values({ name: 'John' })
					.returning({
						name: sql`upper(${users.name})`,
					});

				expect(result).toEqual([{ name: 'JOHN' }]);
			},
		);

		test.concurrent(
			'mySchema :: delete returning sql',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_3', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db.insert(users).values({ name: 'John' });
				const result = await db
					.delete(users)
					.where(eq(users.name, 'John'))
					.returning({
						name: sql`upper(${users.name})`,
					});

				expect(result).toEqual([{ name: 'JOHN' }]);
			},
		);

		test.concurrent(
			'mySchema :: update with returning partial',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_4', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db.insert(users).values({ name: 'John' });
				const result = await db
					.update(users)
					.set({ name: 'Jane' })
					.where(eq(users.name, 'John'))
					.returning({
						id: users.id,
						name: users.name,
					});

				expect(result).toEqual([{ id: 1, name: 'Jane' }]);
			},
		);

		test.concurrent(
			'mySchema :: delete with returning all fields',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_5', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				await push({ users });

				const before = Date.now();
				await db.insert(users).values({ name: 'John' });
				const result = await db
					.delete(users)
					.where(eq(users.name, 'John'))
					.returning();
				const after = Date.now();

				expect(result[0]!.createdAt).toBeInstanceOf(Date);
				// The database sets created_at during the insert: between the client's clock before it and after the
				// returning query, give or take 300 ms of clock skew. Comparing with `before` alone fails on slow drivers.
				expect(result[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 300);
				expect(result[0]!.createdAt.getTime()).toBeLessThanOrEqual(after + 300);
				expect(result).toEqual([
					{
						id: 1,
						name: 'John',
						verified: false,
						jsonb: null,
						createdAt: result[0]!.createdAt,
					},
				]);
			},
		);

		test.concurrent('mySchema :: insert + select', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_6', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
				jsonb: jsonb('jsonb').$type<string[]>(),
				createdAt: timestamp('created_at', { withTimezone: true })
					.notNull()
					.defaultNow(),
			});

			await push({ users });

			await db.insert(users).values({ name: 'John' });
			const result = await db.select().from(users);
			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);

			await db.insert(users).values({ name: 'Jane' });
			const result2 = await db.select().from(users);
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
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_7', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				await push({ users });

				await db.insert(users).values({ name: 'John', verified: true });
				const result = await db.select().from(users);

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

		test.concurrent('mySchema :: insert many', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_8', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
				jsonb: jsonb('jsonb').$type<string[]>(),
				createdAt: timestamp('created_at', { withTimezone: true })
					.notNull()
					.defaultNow(),
			});

			await push({ users });

			await db
				.insert(users)
				.values([
					{ name: 'John' },
					{ name: 'Bruce', jsonb: ['foo', 'bar'] },
					{ name: 'Jane' },
					{ name: 'Austin', verified: true },
				]);
			const result = await db
				.select({
					id: users.id,
					name: users.name,
					jsonb: users.jsonb,
					verified: users.verified,
				})
				.from(users);

			expect(result).toEqual([
				{ id: 1, name: 'John', jsonb: null, verified: false },
				{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
				{ id: 3, name: 'Jane', jsonb: null, verified: false },
				{ id: 4, name: 'Austin', jsonb: null, verified: true },
			]);
		});

		test.concurrent(
			'mySchema :: select with group by as field',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_9', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db
					.insert(users)
					.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

				const result = await db
					.select({ name: users.name })
					.from(users)
					.groupBy(users.name);

				expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
			},
		);

		test.concurrent(
			'mySchema :: select with group by as column + sql',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_101', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db
					.insert(users)
					.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

				const result = await db
					.select({ name: users.name })
					.from(users)
					.groupBy(users.id, sql`${users.name}`)
					.orderBy(users.name);

				expect(result).toEqual([
					{ name: 'Jane' },
					{ name: 'Jane' },
					{ name: 'John' },
				]);
			},
		);

		test.concurrent('mySchema :: build query', async ({ db }) => {
			const mySchema = pgSchema('mySchema_11');
			const users = mySchema.table('users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const query = db
				.select({ id: users.id, name: users.name })
				.from(users)
				.groupBy(users.id, users.name)
				.toSQL();

			expect(query).toEqual({
				sql:
					'select "id", "name" from "mySchema_11"."users" group by "mySchema_11"."users"."id", "mySchema_11"."users"."name"',
				params: [],
			});
		});

		test.concurrent(
			'mySchema :: partial join with alias',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_105', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				const customerAlias = alias(users, 'customer');

				await db.insert(users).values([
					{ id: 10, name: 'Ivan' },
					{ id: 11, name: 'Hans' },
				]);
				const result = await db
					.select({
						user: {
							id: users.id,
							name: users.name,
						},
						customer: {
							id: customerAlias.id,
							name: customerAlias.name,
						},
					})
					.from(users)
					.leftJoin(customerAlias, eq(customerAlias.id, 11))
					.where(eq(users.id, 10));

				expect(result).toEqual([
					{
						user: { id: 10, name: 'Ivan' },
						customer: { id: 11, name: 'Hans' },
					},
				]);
			},
		);

		test.concurrent('mySchema :: insert with spaces', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_104', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ name: sql`'Jo   h     n'` });
			const result = await db
				.select({ id: users.id, name: users.name })
				.from(users);

			expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
		});

		test.concurrent(
			'mySchema :: prepared statement with placeholder in .limit',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_103', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db.insert(users).values({ name: 'John' });
				const stmt = db
					.select({
						id: users.id,
						name: users.name,
					})
					.from(users)
					.where(eq(users.id, sql.placeholder('id')))
					.limit(sql.placeholder('limit'))
					.prepare('mySchema_stmt_limit');

				const result = await stmt.execute({ id: 1, limit: 1 });

				expect(result).toEqual([{ id: 1, name: 'John' }]);
				expect(result).toHaveLength(1);
			},
		);

		test.concurrent(
			'mySchema :: build query insert with onConflict do update / multiple columns',
			async ({ db }) => {
				const mySchema = pgSchema('mySchema_15');
				const users = mySchema.table('users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				const query = db
					.insert(users)
					.values({ name: 'John', jsonb: ['foo', 'bar'] })
					.onConflictDoUpdate({
						target: [users.id, users.name],
						set: { name: 'John1' },
					})
					.toSQL();

				expect(query).toEqual({
					sql:
						'insert into "mySchema_15"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id","name") do update set "name" = $3',
					params: [
						'John',
						// `postgres-js` json params are wrapped with client's `json(value)`
						is(db, PostgresJsDatabase)
							? postgres('').json(['foo', 'bar'])
							: is(db, PgliteDatabase)
							? ['foo', 'bar']
							: JSON.stringify(['foo', 'bar']),
						'John1',
					],
				});
			},
		);

		test.concurrent(
			'mySchema :: build query insert with onConflict do nothing + target',
			async ({ db }) => {
				const mySchema = pgSchema('mySchema_16');
				const users = mySchema.table('users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				const query = db
					.insert(users)
					.values({ name: 'John', jsonb: ['foo', 'bar'] })
					.onConflictDoNothing({ target: users.id })
					.toSQL();

				expect(query).toEqual({
					sql:
						'insert into "mySchema_16"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do nothing',
					params: [
						'John',
						// `postgres-js` json params are wrapped with client's `json(value)`
						is(db, PostgresJsDatabase)
							? postgres('').json(['foo', 'bar'])
							: is(db, PgliteDatabase)
							? ['foo', 'bar']
							: JSON.stringify(['foo', 'bar']),
					],
				});
			},
		);

		test.concurrent(
			'mySchema :: select from tables with same name from different schema using alias',
			async ({ db, push }) => {
				const mySchema = pgSchema('mySchema');
				const users = mySchema.table('users_99', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				const usersDefault = pgTable('users_17', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
				});

				await push({ users, usersDefault });

				await db.insert(users).values({ id: 10, name: 'Ivan' });
				await db.insert(usersDefault).values({ id: 11, name: 'Hans' });

				const customerAlias = alias(usersDefault, 'customer');

				const result = await db
					.select()
					.from(users)
					.leftJoin(customerAlias, eq(customerAlias.id, 11))
					.where(eq(customerAlias.id, 11));

				expect(result).toEqual([
					{
						users_99: {
							id: 10,
							name: 'Ivan',
							verified: false,
							jsonb: null,
							createdAt: result[0]!.users_99.createdAt,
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

		test.concurrent('mySchema :: view', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');

			const users = mySchema.table('users_102', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			const cities = mySchema.table('cities_101', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users, cities });

			const newYorkers1 = mySchema
				.view('new_yorkers')
				.as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			const newYorkers2 = mySchema
				.view('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				})
				.as(sql`select * from ${users} where ${eq(users.cityId, 1)}`);

			const newYorkers3 = mySchema
				.view('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				})
				.existing();

			await db.execute(
				sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`,
			);

			await db.insert(cities).values([{ name: 'New York' }, { name: 'Paris' }]);

			await db.insert(users).values([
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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop view ${newYorkers1}`);
		});

		test.concurrent('mySchema :: materialized view', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');

			const users = mySchema.table('users_100', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			const cities = mySchema.table('cities_100', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users, cities });

			const newYorkers1 = mySchema
				.materializedView('new_yorkers')
				.as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			const newYorkers2 = mySchema
				.materializedView('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				})
				.as(sql`select * from ${users} where ${eq(users.cityId, 1)}`);

			const newYorkers3 = mySchema
				.materializedView('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				})
				.existing();

			await db.execute(
				sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`,
			);

			await db.insert(cities).values([{ name: 'New York' }, { name: 'Paris' }]);

			await db.insert(users).values([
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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop materialized view ${newYorkers1}`);
		});

		test.concurrent('limit 0', async ({ db, push }) => {
			const users = pgTable('users_120', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ name: 'John' });
			const result = await db.select().from(users).limit(0);

			expect(result).toEqual([]);
		});

		test.concurrent('limit -1', async ({ db, push }) => {
			const users = pgTable('users_21', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			// A negative limit isn't dropped: it reaches the database, which rejects it
			const query = db.select().from(users).limit(-1);
			expect(query.toSQL().params).toStrictEqual([-1]);
			await expect(query).rejects.toThrow();
		});

		test.concurrent('pagination: limit', async ({ db, push }) => {
			const items = pgTable('pagination_1', { id: integer('id').primaryKey() });
			await push({ items });
			// Data API drivers render their own placeholders, the base dialect keeps `$N`
			const dialect = new PgDialect();
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(dialect.sqlToQuery(query().limit(0).getSQL())).toStrictEqual({
				sql: 'select "id" from "pagination_1" order by "pagination_1"."id" limit $1',
				params: [0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(5)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().limit(10)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: offset', async ({ db, push }) => {
			const items = pgTable('pagination_2', { id: integer('id').primaryKey() });
			await push({ items });
			const dialect = new PgDialect();
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(dialect.sqlToQuery(query().offset(0).getSQL())).toStrictEqual({
				sql: 'select "id" from "pagination_2" order by "pagination_2"."id" offset $1',
				params: [0],
			});
			expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(5)).toStrictEqual([]);
			expect(await query().offset(10)).toStrictEqual([]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: limit with offset', async ({ db, push }) => {
			const items = pgTable('pagination_3', { id: integer('id').primaryKey() });
			await push({ items });
			const dialect = new PgDialect();
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(dialect.sqlToQuery(query().limit(0).offset(0).getSQL())).toStrictEqual({
				sql: 'select "id" from "pagination_3" order by "pagination_3"."id" limit $1 offset $2',
				params: [0, 0],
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
		test.concurrent('pagination: placeholders', async ({ db, push }) => {
			const items = pgTable('pagination_4', { id: integer('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			const limitStmt = query().limit(sql.placeholder('limit')).prepare('pagination_4_limit');
			expect(await limitStmt.execute({ limit: 0 })).toStrictEqual([]);
			expect(await limitStmt.execute({ limit: 2 })).toStrictEqual([{ id: 1 }, { id: 2 }]);

			const offsetStmt = query().offset(sql.placeholder('offset')).prepare('pagination_4_offset');
			expect(await offsetStmt.execute({ offset: 0 })).toStrictEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 3 },
				{ id: 4 },
				{ id: 5 },
			]);
			expect(await offsetStmt.execute({ offset: 3 })).toStrictEqual([{ id: 4 }, { id: 5 }]);

			const stmt = query().limit(sql.placeholder('limit')).offset(sql.placeholder('offset')).prepare(
				'pagination_4_limit_offset',
			);
			expect(await stmt.execute({ limit: 0, offset: 0 })).toStrictEqual([]);
			expect(await stmt.execute({ limit: 0, offset: 2 })).toStrictEqual([]);
			expect(await stmt.execute({ limit: 2, offset: 0 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await stmt.execute({ limit: 2, offset: 2 })).toStrictEqual([{ id: 3 }, { id: 4 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: set operations', async ({ db, push }) => {
			const items = pgTable('pagination_5', { id: integer('id').primaryKey() });
			await push({ items });
			const dialect = new PgDialect();
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () =>
				db.select({ id: items.id }).from(items).where(lt(items.id, 4)).union(
					db.select({ id: items.id }).from(items).where(gte(items.id, 3)),
				).orderBy(items.id);

			expect(dialect.sqlToQuery(query().offset(0).getSQL())).toStrictEqual({
				sql:
					'(select "id" from "pagination_5" where "pagination_5"."id" < $1) union (select "id" from "pagination_5" where "pagination_5"."id" >= $2) order by "id" offset $3',
				params: [4, 3, 0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(3)).toStrictEqual([{ id: 4 }, { id: 5 }]);
			expect(await query().limit(0).offset(0)).toStrictEqual([]);
			expect(await query().limit(2).offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(2).offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);

			const stmt = query().limit(sql.placeholder('limit')).offset(sql.placeholder('offset')).prepare(
				'pagination_5_limit_offset',
			);
			expect(await stmt.execute({ limit: 0, offset: 0 })).toStrictEqual([]);
			expect(await stmt.execute({ limit: 2, offset: 0 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await stmt.execute({ limit: 2, offset: 3 })).toStrictEqual([{ id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test.concurrent('pagination: subquery fenced with offset 0', async ({ db, push }) => {
			const items = pgTable('pagination_6', { id: integer('id').primaryKey(), kind: text('kind').notNull() });
			await push({ items });
			const dialect = new PgDialect();
			await db.insert(items).values([
				{ id: 1, kind: 'email' },
				{ id: 2, kind: 'sms' },
				{ id: 3, kind: 'email' },
			]);

			const candidates = db.select({ id: items.id }).from(items).where(eq(items.kind, 'email')).offset(0).as(
				'candidates',
			);
			const query = db.select({ id: items.id }).from(items).innerJoin(candidates, eq(candidates.id, items.id))
				.orderBy(items.id);

			expect(dialect.sqlToQuery(query.getSQL())).toStrictEqual({
				sql:
					'select "pagination_6"."id" from "pagination_6" inner join (select "id" from "pagination_6" where "pagination_6"."kind" = $1 offset $2) "candidates" on "candidates"."id" = "pagination_6"."id" order by "pagination_6"."id"',
				params: ['email', 0],
			});
			expect(await query).toStrictEqual([{ id: 1 }, { id: 3 }]);
		});

		test.concurrent('Object keys as column names', async ({ db, push }) => {
			// Tests the following:
			// Column with required config
			// Column with optional config without providing a value
			// Column with optional config providing a value
			// Column without config
			const users = pgTable('users_22', {
				id: bigserial({ mode: 'number' }).primaryKey(),
				firstName: varchar(),
				lastName: varchar({ length: 50 }),
				admin: boolean(),
			});

			await push({ users });

			await db.insert(users).values([
				{ firstName: 'John', lastName: 'Doe', admin: true },
				{ firstName: 'Jane', lastName: 'Smith', admin: false },
			]);
			const result = await db
				.select({
					id: users.id,
					firstName: users.firstName,
					lastName: users.lastName,
				})
				.from(users)
				.where(eq(users.admin, true));

			expect(result).toEqual([{ id: 1, firstName: 'John', lastName: 'Doe' }]);
		});

		test.concurrent('proper json and jsonb handling', async ({ db, push }) => {
			const jsonTable = pgTable('json_table_23', {
				json: json('json').$type<{ name: string; age: number }>(),
				jsonb: jsonb('jsonb').$type<{ name: string; age: number }>(),
			});

			await push({ jsonTable });

			await db.insert(jsonTable).values({
				json: { name: 'Tom', age: 75 },
				jsonb: { name: 'Pete', age: 23 },
			});

			const result = await db.select().from(jsonTable);

			const justNames = await db
				.select({
					name1: sql<string>`${jsonTable.json}->>'name'`.as('name1'),
					name2: sql<string>`${jsonTable.jsonb}->>'name'`.as('name2'),
				})
				.from(jsonTable);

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

		// https://github.com/drizzle-team/drizzle-orm/issues/3171
		test.concurrent(
			'proper json and jsonb handling - sql operator',
			async ({ db, push }) => {
				const jsonTable = pgTable('json_table_sql_3', {
					json: json('json').$type<{ name: string; age: number }>(),
					jsonb: jsonb('jsonb').$type<{ name: string; age: number }>(),
				});

				await push({ jsonTable });

				await db.execute(
					sql`insert into ${jsonTable} ("json", "jsonb") values (${{ name: 'Tom', age: 75 }}, ${{
						name: 'Pete',
						age: 23,
					}})`,
				);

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
			},
		);

		test.concurrent(
			'set json/jsonb fields with objects and retrieve with the ->> operator',
			async ({ db, push }) => {
				const jsonTestTable_13 = pgTable('json_test_24', {
					id: serial('id').primaryKey(),
					json: json('json').notNull(),
					jsonb: jsonb('jsonb').notNull(),
				});

				await push({ jsonTestTable_13 });

				const obj = { string: 'test', number: 123 };
				const { string: testString, number: testNumber } = obj;

				await db.insert(jsonTestTable_13).values({
					json: obj,
					jsonb: obj,
				});

				const result = await db
					.select({
						jsonStringField: sql<string>`${jsonTestTable_13.json}->>'string'`,
						jsonNumberField: sql<string>`${jsonTestTable_13.json}->>'number'`,
						jsonbStringField: sql<string>`${jsonTestTable_13.jsonb}->>'string'`,
						jsonbNumberField: sql<string>`${jsonTestTable_13.jsonb}->>'number'`,
					})
					.from(jsonTestTable_13);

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
			'set json/jsonb fields with strings and retrieve with the ->> operator',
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
					json: sql`${JSON.stringify(obj)}`,
					jsonb: sql`${JSON.stringify(obj)}`,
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
			'set json/jsonb fields with objects and retrieve with the -> operator',
			async ({ db, push }) => {
				const jsonTestTable = pgTable('json_test_26', {
					id: serial('id').primaryKey(),
					json: json('json').notNull(),
					jsonb: jsonb('jsonb').notNull(),
				});

				await push({ jsonTestTable });

				const obj = { string: 'test', number: 123 };
				const { string: testString, number: testNumber } = obj;

				await db.insert(jsonTestTable).values({
					json: obj,
					jsonb: obj,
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

		test.concurrent(
			'set json/jsonb fields with strings and retrieve with the -> operator',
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
					json: sql`${JSON.stringify(obj)}`,
					jsonb: sql`${JSON.stringify(obj)}`,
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

		test.concurrent('update ... from', async ({ db, push }) => {
			const cities2Table = pgTable('cities_28', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2Table = pgTable('users_28', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			await push({ cities2Table, users2Table });

			await db
				.insert(cities2Table)
				.values([{ name: 'New York City' }, { name: 'Seattle' }]);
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
				.where(
					and(eq(cities2Table.name, 'Seattle'), eq(users2Table.name, 'John')),
				)
				.returning();

			expect(result).toStrictEqual([
				{
					id: 1,
					name: 'John',
					cityId: 2,
					cities_28: {
						id: 2,
						name: 'Seattle',
					},
				},
			]);
		});

		test.concurrent('update ... from with alias', async ({ db, push }) => {
			const cities2Table = pgTable('cities_29', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2Table = pgTable('users_108', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			await push({ cities2Table, users2Table });

			await db
				.insert(cities2Table)
				.values([{ name: 'New York City' }, { name: 'Seattle' }]);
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

			expect(result).toStrictEqual([
				{
					id: 1,
					name: 'John',
					cityId: 2,
					c: {
						id: 2,
						name: 'Seattle',
					},
				},
			]);
		});

		test.concurrent('update ... from with join', async ({ db, push }) => {
			const states = pgTable('states_30', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const cities = pgTable('cities_30', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				stateId: integer('state_id').references(() => states.id),
			});
			const users = pgTable('users_30', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id')
					.notNull()
					.references(() => cities.id),
			});

			await push({ states, cities, users });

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
					cities_30: {
						id: 2,
						name: 'Seattle',
						stateId: 2,
					},
					states_30: {
						id: 2,
						name: 'Washington',
					},
				},
			]);
			expect(result2).toStrictEqual([
				{
					id: 3,
					name: 'Jack',
					cityId: 3,
					cities_30: {
						id: 3,
						name: 'London',
						stateId: null,
					},
					states_30: null,
				},
			]);
		});

		test.concurrent('insert into ... select', async ({ db, push }) => {
			const notifications = pgTable('notifications_31', {
				id: serial('id').primaryKey(),
				sentAt: timestamp('sent_at').notNull().defaultNow(),
				message: text('message').notNull(),
			});
			const users = pgTable('users_31', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const userNotications = pgTable(
				'user_notifications_31',
				{
					userId: integer('user_id')
						.notNull()
						.references(() => users.id, { onDelete: 'cascade' }),
					notificationId: integer('notification_id')
						.notNull()
						.references(() => notifications.id, {
							onDelete: 'cascade',
						}),
				},
				(t) => [primaryKey({ columns: [t.userId, t.notificationId] })],
			);

			await push({ notifications, users, userNotications });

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
			async ({ db, push }) => {
				const users1 = pgTable('users1_32', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});
				const users2 = pgTable('users2_32', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users1, users2 });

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
		test.concurrent('insert into ... select with generated column', async ({ db, push }) => {
			const users1 = pgTable('users1_iswgc', {
				id: integer().generatedAlwaysAsIdentity().primaryKey(),
				name: text('name').notNull(),
			});
			const users2 = pgTable('users2_iswgc', {
				id: integer().generatedAlwaysAsIdentity().primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users1, users2 });

			await db.insert(users1).values([
				{ name: 'Alice' },
				{ name: 'Bob' },
				{ name: 'Charlie' },
			]);

			const result1 = await db.insert(users2).select(db.select({ name: users1.name }).from(users1))
				.returning();
			const result2 = await db.insert(users2).overridingSystemValue().select((db) =>
				db.select({ id: sql`${users1.id} + 3`.as('id'), name: users1.name }).from(users1)
			).returning();

			expect(result1).toStrictEqual([
				{ id: 1, name: 'Alice' },
				{ id: 2, name: 'Bob' },
				{ id: 3, name: 'Charlie' },
			]);
			expect(result2).toStrictEqual([
				{ id: 4, name: 'Alice' },
				{ id: 5, name: 'Bob' },
				{ id: 6, name: 'Charlie' },
			]);

			// @ts-expect-error
			db.insert(users2).select(db.select({ name: users1.name, id: users1.id }).from(users1));
			// @ts-expect-error
			expect(() => db.insert(users2).select(db.select({ name: users1.name, unknown: users1.id }).from(users1)))
				.toThrowError();
		});

		test.concurrent('ignore generated columns in insert', async ({ db, push }) => {
			const users = pgTable('users_ignore_generated_columns_in_insert', {
				id: integer().generatedAlwaysAsIdentity(),
				otherId: integer('other_id').generatedByDefaultAsIdentity(),
				firstName: text('first_name').notNull(),
				lastName: text('last_name').notNull(),
				name: text().generatedAlwaysAs((): any => sql`${users.firstName} || ' ' || ${users.lastName}`),
			});

			await push({ users });

			const values = {
				id: 5,
				otherId: 10,
				firstName: 'John',
				lastName: 'Doe',
				name: 'N/A',
			};
			const result = await db.insert(users).values(values).returning();

			expect(result).toEqual([
				{ id: 1, otherId: 10, firstName: 'John', lastName: 'Doe', name: 'John Doe' },
			]);
		});

		test.concurrent('$count separate', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_33', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

			await db.insert(countTestTable).values([
				{ id: 1, name: 'First' },
				{ id: 2, name: 'Second' },
				{ id: 3, name: 'Third' },
				{ id: 4, name: 'Fourth' },
			]);

			const count = await db.$count(countTestTable);

			expect(count).toStrictEqual(4);
		});

		test.concurrent('$count embedded', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_34', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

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

			expect(count).toStrictEqual([
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
			]);
		});

		test.concurrent('$count separate reuse', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_35', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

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

			expect(count1).toStrictEqual(4);
			expect(count2).toStrictEqual(5);
			expect(count3).toStrictEqual(6);
		});

		test.concurrent('$count embedded reuse', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_36', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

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

		test.concurrent('$count separate with filters', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_37', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

			await db.insert(countTestTable).values([
				{ id: 1, name: 'First' },
				{ id: 2, name: 'Second' },
				{ id: 3, name: 'Third' },
				{ id: 4, name: 'Fourth' },
			]);

			const count = await db.$count(countTestTable, gt(countTestTable.id, 1));
			expect(count).toStrictEqual(3);
		});

		test.concurrent('$count embedded with filters', async ({ db, push }) => {
			const countTestTable = pgTable('count_test_38', {
				id: integer('id').notNull(),
				name: text('name').notNull(),
			});

			await push({ countTestTable });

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

			expect(count).toStrictEqual([
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
			]);
		});

		test.concurrent(
			'insert multiple rows into table with generated identity column',
			async ({ db, push }) => {
				const identityColumnsTable = pgTable('identity_columns_table_39', {
					id: integer('id').generatedAlwaysAsIdentity(),
					id1: integer('id1').generatedByDefaultAsIdentity(),
					name: text('name').notNull(),
				});

				// not passing identity columns
				await db.execute(sql`drop table if exists ${identityColumnsTable}`);
				await push({ identityColumnsTable });

				let result = await db
					.insert(identityColumnsTable)
					.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Bob' }])
					.returning();

				expect(result).toEqual([
					{ id: 1, id1: 1, name: 'John' },
					{ id: 2, id1: 2, name: 'Jane' },
					{ id: 3, id1: 3, name: 'Bob' },
				]);

				// passing generated by default as identity column
				await db.execute(sql`drop table if exists ${identityColumnsTable}`);
				await push({ identityColumnsTable });

				result = await db
					.insert(identityColumnsTable)
					.values([
						{ name: 'John', id1: 3 },
						{ name: 'Jane', id1: 5 },
						{ name: 'Bob', id1: 5 },
					])
					.returning();

				expect(result).toEqual([
					{ id: 1, id1: 3, name: 'John' },
					{ id: 2, id1: 5, name: 'Jane' },
					{ id: 3, id1: 5, name: 'Bob' },
				]);

				// passing all identity columns
				await db.execute(sql`drop table if exists ${identityColumnsTable}`);
				await push({ identityColumnsTable });

				result = await db
					.insert(identityColumnsTable)
					.overridingSystemValue()
					.values([
						{ name: 'John', id: 2, id1: 3 },
						{ name: 'Jane', id: 4, id1: 5 },
						{ name: 'Bob', id: 4, id1: 5 },
					])
					.returning();

				expect(result).toEqual([
					{ id: 2, id1: 3, name: 'John' },
					{ id: 4, id1: 5, name: 'Jane' },
					{ id: 4, id1: 5, name: 'Bob' },
				]);
			},
		);

		test.concurrent('insert as cte', async ({ db, push }) => {
			const users = pgTable('users_40', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			const sq1 = db
				.$with('sq')
				.as(db.insert(users).values({ name: 'John' }).returning());
			const result1 = await db.with(sq1).select().from(sq1);
			const result2 = await db.with(sq1).select({ id: sq1.id }).from(sq1);

			const sq2 = db
				.$with('sq')
				.as(
					db
						.insert(users)
						.values({ name: 'Jane' })
						.returning({ id: users.id, name: users.name }),
				);
			const result3 = await db.with(sq2).select().from(sq2);
			const result4 = await db.with(sq2).select({ name: sq2.name }).from(sq2);

			expect(result1).toEqual([{ id: 1, name: 'John' }]);
			expect(result2).toEqual([{ id: 2 }]);
			expect(result3).toEqual([{ id: 3, name: 'Jane' }]);
			expect(result4).toEqual([{ name: 'Jane' }]);
		});

		test.concurrent('update as cte', async ({ db, push }) => {
			const users = pgTable('users_41', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				age: integer('age').notNull(),
			});

			await push({ users });

			await db.insert(users).values([
				{ name: 'John', age: 30 },
				{ name: 'Jane', age: 30 },
			]);

			const sq1 = db
				.$with('sq')
				.as(
					db
						.update(users)
						.set({ age: 25 })
						.where(eq(users.name, 'John'))
						.returning(),
				);
			const result1 = await db.with(sq1).select().from(sq1);
			await db.update(users).set({ age: 30 });
			const result2 = await db.with(sq1).select({ age: sq1.age }).from(sq1);

			const sq2 = db
				.$with('sq')
				.as(
					db
						.update(users)
						.set({ age: 20 })
						.where(eq(users.name, 'Jane'))
						.returning({ name: users.name, age: users.age }),
				);
			const result3 = await db.with(sq2).select().from(sq2);
			await db.update(users).set({ age: 30 });
			const result4 = await db.with(sq2).select({ age: sq2.age }).from(sq2);

			expect(result1).toEqual([{ id: 1, name: 'John', age: 25 }]);
			expect(result2).toEqual([{ age: 25 }]);
			expect(result3).toEqual([{ name: 'Jane', age: 20 }]);
			expect(result4).toEqual([{ age: 20 }]);
		});

		test.concurrent('delete as cte', async ({ db, push }) => {
			const users = pgTable('users_107', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values([{ name: 'John' }, { name: 'Jane' }]);

			const sq1 = db
				.$with('sq')
				.as(db.delete(users).where(eq(users.name, 'John')).returning());
			const result1 = await db.with(sq1).select().from(sq1);
			await db.insert(users).values({ name: 'John' });
			const result2 = await db.with(sq1).select({ name: sq1.name }).from(sq1);

			const sq2 = db
				.$with('sq')
				.as(
					db
						.delete(users)
						.where(eq(users.name, 'Jane'))
						.returning({ id: users.id, name: users.name }),
				);
			const result3 = await db.with(sq2).select().from(sq2);
			await db.insert(users).values({ name: 'Jane' });
			const result4 = await db.with(sq2).select({ name: sq2.name }).from(sq2);

			expect(result1).toEqual([{ id: 1, name: 'John' }]);
			expect(result2).toEqual([{ name: 'John' }]);
			expect(result3).toEqual([{ id: 2, name: 'Jane' }]);
			expect(result4).toEqual([{ name: 'Jane' }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4160
		test.concurrent(
			'delete; composition of `not` and `or`/`and`',
			async ({ db, push }) => {
				const users = pgTable('users_1070', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const sessions = pgTable('sessions_0', {
					id: serial('id').primaryKey(),
					userId: integer('userId')
						.references(() => users.id, { onDelete: 'cascade' })
						.notNull(),
					name: text('name').notNull().default(''),
				});

				await push({ users, sessions });

				const DEFAULT_SESSION_NAME = 'Default Session';
				const BASE_SESSION_NAME = 'Base Scramble';
				const sessionId = 1;
				const userId = 1;

				await db.insert(users).values([{ id: userId, name: 'John' }]);

				await db
					.insert(sessions)
					.values([{ id: sessionId, userId: 1, name: 'some session' }]);

				const query = db.delete(sessions).where(
					and(
						eq(sessions.id, sessionId),
						eq(sessions.userId, userId),
						not(
							or(
								eq(sessions.name, DEFAULT_SESSION_NAME),
								eq(sessions.name, BASE_SESSION_NAME),
							),
						),
					),
				);

				await query;
				const result = await db.select().from(sessions);
				expect(result).toStrictEqual([]);
			},
		);

		test.concurrent('sql operator as cte', async ({ db, push }) => {
			const users = pgTable('users_109', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });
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

		test.concurrent('sql.Aliased in cte', async ({ db, push }) => {
			const users = pgTable('users_109_sqla', {
				id: serial('id').primaryKey(),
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

		test.concurrent('cross join', async ({ db, push }) => {
			const usersTable = pgTable('users_44', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const citiesTable = pgTable('cities_44', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ usersTable, citiesTable });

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

		test.concurrent('left join (lateral)', async ({ db, push }) => {
			const citiesTable = pgTable('cities_45', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2Table = pgTable('users2_45', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id'),
			});

			await push({ citiesTable, users2Table });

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
				.leftJoinLateral(sq, sql`true`);

			expect(res).toStrictEqual([
				{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
				{ cityId: 2, cityName: 'London', userId: null, userName: null },
			]);
		});

		test.concurrent('inner join (lateral)', async ({ db, push }) => {
			const citiesTable = pgTable('cities_46', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2Table = pgTable('users2_46', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
			});

			await push({ citiesTable, users2Table });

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

		test.concurrent('cross join (lateral)', async ({ db, push }) => {
			const citiesTable = pgTable('cities_47', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2Table = pgTable('users2_47', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
			});

			await push({ citiesTable, users2Table });

			await db.insert(citiesTable).values([
				{ id: 1, name: 'Paris' },
				{ id: 2, name: 'London' },
				{ id: 3, name: 'Berlin' },
			]);

			await db.insert(users2Table).values([
				{ name: 'John', cityId: 1 },
				{ name: 'Jane' },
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

		test.concurrent('column.as', async ({ db, push }) => {
			const users = pgTable('users_column_as', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities.id),
			});

			const cities = pgTable('cities_column_as', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const ucView = pgView('cities_users_column_as_view').as((qb) =>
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

			await push({ users, cities, ucView });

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
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5112
		// looks like casing issue
		// ^ and so it was
		test.concurrent('view #1', async ({ push, createDB }) => {
			const animal = pgTable('animal', (t) => ({
				id: t.text().primaryKey(),
				name: t.text().notNull(),
				caretakerId: t.text().notNull(),
			}));
			const caretaker = pgTable('caretaker', (t) => ({
				id: t.text().primaryKey(),
				caretakerName: t.text().notNull(),
			}));
			const animalWithCaretakerView = pgView('animal_with_caretaker_view').as(
				(qb) =>
					qb
						.select({
							id: animal.id,
							animalName: animal.name,
							caretakerName: caretaker.caretakerName,
						})
						.from(animal)
						.innerJoin(caretaker, eq(animal.caretakerId, caretaker.id)),
			);

			const schema = { animal, caretaker, animalWithCaretakerView };
			const db = createDB(schema);

			const sql = db.select().from(animalWithCaretakerView).toSQL().sql;
			expect(sql).toEqual(
				'select "id", "name", "caretakerName" from "animal_with_caretaker_view"',
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4875
		test.concurrent('select aliased view', async ({ db }) => {
			const productionJobTable = pgTable('production_job', {
				id: text('id').primaryKey(),
				name: text('name'),
			});

			const rfidTagTable = pgTable('rfid_tag', {
				createdAt: timestamp('created_at')
					.notNull()
					.default(sql`now()`),
				epc: text('epc').notNull(),
				locationId: text('location_id').notNull(),
				id: text('id')
					.notNull()
					.unique()
					.$default(() => 'abc'),
			});

			const productionJobWithLocationView = pgView(
				'production_job_with_location',
			).as((qb) => {
				const productionColumns = getColumns(productionJobTable);
				const sub = qb
					.selectDistinctOn([rfidTagTable.epc])
					.from(rfidTagTable)
					.as('r');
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
				'select "id", "name", "location_id", "tag_id", "tag_created_at" from "production_job_with_location" "p"',
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4326
		test.concurrent('mutation of getColumns(table)', async ({ db, push }) => {
			const cities2Table = pgTable('cities_48', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_48', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

			await db.insert(cities2Table).values([
				{ id: 1, name: 'New York' },
				{ id: 2, name: 'London' },
			]);

			await db.insert(users2Table).values([
				{ id: 1, name: 'John', cityId: 1 },
				{ id: 2, name: 'Jane', cityId: 2 },
			]);

			const joinSelection = Object.assign(
				{ ...getColumns(users2Table) },
				{ cityName: cities2Table.name },
			);
			const result = await db
				.select({ ...joinSelection })
				.from(users2Table)
				.innerJoin(cities2Table, eq(users2Table.cityId, cities2Table.id))
				.where(eq(users2Table.id, 1));
			expect(result).toStrictEqual([
				{ cityId: 1, cityName: 'New York', id: 1, name: 'John' },
			]);

			const userSelection = getColumns(users2Table);
			expect(Object.keys(userSelection)).toStrictEqual([
				'id',
				'name',
				'cityId',
			]);
			const result1 = await db
				.select({ ...userSelection })
				.from(users2Table)
				.where(eq(users2Table.id, 2));
			expect(result1).toStrictEqual([{ id: 2, name: 'Jane', cityId: 2 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5049
		test('view #3', async ({ db }) => {
			const table1 = pgTable('table1', {
				id: integer(),
				name: text(),
			});

			const view1 = pgView('view1').as((qb) => qb.select().from(table1));

			const query = db
				.select({
					id: view1.id,
					name: view1.name,
				})
				.from(view1)
				.innerJoin(table1, eq(view1.id, table1.id));
			expect(query.toSQL().sql).toEqual(
				'select "view1"."id", "view1"."name" from "view1" inner join "table1" on "view1"."id" = "table1"."id"',
			);
		});

		test.concurrent('select from a many subquery', async ({ db, push }) => {
			const citiesTable = pgTable('cities_many_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				state: char('state', { length: 2 }),
			});

			const users2Table = pgTable('users2_many_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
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

		test.concurrent('select from a one subquery', async ({ db, push }) => {
			const citiesTable = pgTable('cities_one_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				state: char('state', { length: 2 }),
			});

			const users2Table = pgTable('users2_one_subquery', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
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

		// https://github.com/drizzle-team/drizzle-orm/issues/4878
		test.concurrent('.where with isNull in it', async ({ db, push }) => {
			const table = pgTable('table_where_is_null', {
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
					'select "col1", "col2" from "table_where_is_null" where "table_where_is_null"."col1" = ("table_where_is_null"."col2" is null)',
				params: [],
			});
			const res = await query;
			expect(res).toStrictEqual([
				{ col1: true, col2: null },
				{ col1: false, col2: 'qwerty' },
			]);
		});

		test.concurrent(
			'test $onUpdateFn and $onUpdate works with sql value',
			async ({ db, push }) => {
				const users = pgTable('users_on_update', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					updatedAt: timestamp('updated_at', { mode: 'date' })
						.notNull()
						.$onUpdate(() => sql`now()`),
				});

				await push({ users });

				const insertResp = await db
					.insert(users)
					.values({
						name: 'John',
					})
					.returning({
						updatedAt: users.updatedAt,
					});
				await new Promise((resolve) => setTimeout(resolve, 1000));

				const now = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 1000));
				const updateResp = await db
					.update(users)
					.set({
						name: 'John',
					})
					.returning({
						updatedAt: users.updatedAt,
					});

				expect(insertResp[0]?.updatedAt.getTime() ?? 0).lessThan(now);
				expect(updateResp[0]?.updatedAt.getTime() ?? 0).greaterThan(now);
			},
		);

		test.concurrent('placeholder + sql dates', async ({ db }) => {
			const dateTable = pgTable('dates_placeholder_test', (t) => ({
				id: t.integer('id').primaryKey().notNull(),
				date: t.date('date', { mode: 'date' }).notNull(),
				dateStr: t.date('date_str', { mode: 'string' }).notNull(),
				timestamp: t.timestamp('timestamp', { mode: 'date' }).notNull(),
				timestampStr: t
					.timestamp('timestamp_str', { mode: 'string' })
					.notNull(),
			}));

			await db.execute(sql`DROP TABLE IF EXISTS ${dateTable};`);
			await db.execute(sql`CREATE TABLE ${dateTable} (
			${sql.identifier('id')} INTEGER PRIMARY KEY NOT NULL,
			${sql.identifier('date')} DATE NOT NULL,
			${sql.identifier('date_str')} DATE NOT NULL,
			${sql.identifier('timestamp')} TIMESTAMP NOT NULL,
			${sql.identifier('timestamp_str')} TIMESTAMP NOT NULL
		);`);

			const date = new Date('2025-12-10T00:00:00.000Z');
			const timestamp = new Date('2025-12-10T01:01:01.111Z');
			const dateStr = date.toISOString().slice(0, -14);
			const timestampStr = timestamp
				.toISOString()
				.slice(0, -1)
				.replace('T', ' ');

			const initial = await db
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
				.returning()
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

			const updated = await db
				.update(dateTable)
				.set({
					date: sql`${dateStr}`,
					dateStr: sql`${dateStr}`,
					timestamp: sql`${timestampStr}`,
					timestampStr: sql`${timestampStr}`,
				})
				.returning();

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
			const { en, allTypesTable } = makeAllTypes('all_types_48', 'en_48');
			await push({ en, allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const rawRes = await db.select().from(allTypesTable);

			expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
			expect(rawRes).toStrictEqual([allTypesData]);
			await assertJsonNodes(db, allTypesTable, [allTypesData], { maxFields: 45 });
		});

		test('time zones are preserved', async ({ createDB, push }) => {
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

			await push({ tzTypes });
			const db = createDB({ tzTypes }, (r) => ({
				tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
			}));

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

			expect(await db.select().from(tzTypes)).toStrictEqual([expected]);
			expect(await db.query.tzTypes.findFirst({ with: { self: true } })).toStrictEqual({
				...expected,
				self: [expected],
			});
		});

		test('time zones are preserved - non-UTC session', async ({ createDB, push }) => {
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

			await push({ tzTypes });
			const db = createDB({ tzTypes }, (r) => ({
				tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
			}));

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

			// `set local` keeps the setting within transaction, which also holds the session for pooled & stateless drivers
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

				expect(await tx.select().from(tzTypes)).toStrictEqual([expected]);
				expect(await tx.query.tzTypes.findFirst({ with: { self: true } })).toStrictEqual({
					...expected,
					self: [expected],
				});
			});
		});

		test('raw jsons', async ({ db, push }) => {
			const allTypesTable = pgTable('all_types_raw_jsons', {
				json: json('json'),
				jsonb: jsonb('jsonb'),
				arrjson: json('arrjson').array(),
				arrjsonb: jsonb('arrjsonb').array(),
			});

			await push({ allTypesTable });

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
			const rawData1 = [(queryRes1.rows ?? queryRes1)[0]];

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
			const rawData2 = [(queryRes2.rows ?? queryRes2)[0]];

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

		test.concurrent('all types ~codecs~', async ({ createDB, push }) => {
			const db = createDB({ allTypesTable, ...boundsSchema }, (r) => ({
				...allTypesRelations(r),
				...boundsRelations(r),
			}));
			await push({ en: allTypesEnum, allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const session = (<any> db).session as PgAsyncSession;

			// query-path raw values come from a mapped prepared query, so that per-query parser overrides apply as for regular selects
			const queryRes = await session.prepareQuery<any>(
				(<any> db).dialect.sqlToQuery(db.select().from(allTypesTable).getSQL()),
				'arrays',
				false,
				(rows: unknown[][]) => rows,
			).execute().then((
				e,
			) =>
				normalizeDataWithDbCodecs({
					db,
					columns: getColumns(allTypesTable),
					data: e,
					mode: 'query',
				})[0]
			);

			const columnCount = Object.keys(getColumns(allTypesTable)).length;
			const { relationRes, rootRes } = await session.prepareQuery<any>(
				(<any> db).dialect.sqlToQuery(
					db.query.allTypesTable.findFirst({
						with: {
							self: true,
						},
					}).getSQL(),
				),
				'arrays',
				false,
				(rows: unknown[][]) => rows,
			).execute().then((e: unknown[][]) => {
				// root columns come first in table order, followed by the relation
				const rootRaw = e[0]!.slice(0, columnCount);
				const relationRaw = e[0]![columnCount] as Record<string, unknown>[];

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

			await assertAllTypesEmptyArrays(db, allTypesTable, { rqb: true });
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6460
		test('all types ~codecs~ - null array elements', async ({ createDB }) => {
			const db = createDB({ ...boundsSchema }, boundsRelations);

			await assertAllTypesNullArrayElements(db, { rqb: true });
		});

		test('all types ~codecs~ - custom type null array elements', async ({ createDB }) => {
			await assertCustomTypeNullArrayElements(createDB({ ...boundsSchema }, boundsRelations), { rqb: true });
			await assertCustomTypeNullArrayElements(createDB({ ...boundsSchema }, boundsRelations, true), { rqb: true });
		});

		test('all types ~codecs~ - non-UTC session', async ({ createDB }) => {
			const db = createDB({ ...boundsSchema }, boundsRelations);

			await assertAllTypesTemporalBoundsInSessions(db, { rqb: true });
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6582
		test.concurrent('all types ~json~', async ({ db, push }) => {
			const table = pgTable('all_types_json', {
				id: integer('id').primaryKey(),
				json: json('json'),
				jsonb: jsonb('jsonb'),
				arrjson: json('arrjson').array(),
				arrjsonb: jsonb('arrjsonb').array(),
			});
			await push({ table });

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

		// https://github.com/drizzle-team/drizzle-orm/issues/3018
		test.concurrent(
			'select string from jsonb/json column',
			async ({ db, push }) => {
				const table = pgTable('table_jsonb', { col1: jsonb(), col2: json() });
				await push({ table });

				await db.insert(table).values({ col1: '10.5', col2: '10.6' });
				const res = await db.select().from(table);
				expect(res).toStrictEqual([{ col1: '10.5', col2: '10.6' }]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5227
		test.concurrent(
			'select with bigint array in inArray',
			async ({ db, push }) => {
				const users = pgTable('users_112', {
					id: bigint('id', { mode: 'bigint' }).primaryKey(),
					name: text('name').notNull(),
				});

				await push({ users });

				await db.insert(users).values([
					{ id: 1n, name: 'John' },
					{ id: 2n, name: 'Jane' },
					{
						id: 9223372036854775807n,
						name: 'Jane',
					},
				]);
				const result = await db
					.select({ name: users.name })
					.from(users)
					.where(inArray(users.id, [9223372036854775807n, 2n]));
				expect(result).toEqual([{ name: 'Jane' }, { name: 'Jane' }]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/4950
		test.concurrent('mySchema :: select with for', async ({ db, push }) => {
			const mySchema = pgSchema('mySchema');
			const users = mySchema.table('users_113', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values([
				{ id: 1, name: 'John' },
				{ id: 2, name: 'Jane' },
			]);
			const query = db
				.select({ name: users.name })
				.from(users)
				.for('update', { of: users });

			expect(query.toSQL().sql).toEqual(
				'select "name" from "mySchema"."users_113" for update of "users_113"',
			);
			const result = await query;
			expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
		});

		// test.concurrent('mySchema :: select with for #2', async ({ db, push }) => {
		// 	const schemaA = pgSchema('schema_a');
		// 	const schemaB = pgSchema('schema_b');
		// 	const usersA = schemaA.table('users', {
		// 		id: integer('id').primaryKey(),
		// 		name: text('name').notNull(),
		// 	});
		// 	const usersB = schemaB.table('users', {
		// 		id: integer('id').primaryKey(),
		// 		name: text('name').notNull(),
		// 	});

		// 	await push({ usersA, usersB, schemaA, schemaB });

		// 	await db.insert(usersA).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);
		// 	await db.insert(usersB).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

		// 	const query = db
		// 		.select({ nameA: usersA.name, nameB: usersB.name })
		// 		.from(usersA)
		// 		.leftJoin(usersB, eq(usersA.id, usersB.id))
		// 		.for('update', { of: usersA });

		// 	expect(query.toSQL().sql).toEqual(
		// 		'select "schema_a"."users"."name", "schema_b"."users"."name" from "schema_a"."users" left join "schema_b"."users" on "schema_a"."users"."id" = "schema_b"."users"."id" for update of "users"',
		// 	);
		// 	const result = await query;
		// 	expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
		// });

		// https://github.com/drizzle-team/drizzle-orm/issues/5253
		// enhancement
		// allow select which columns to insert in insert...select
		test.skipIf(postponed).concurrent('insert into ... select #2', async ({ db, push }) => {
			const users = pgTable('users_114', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
				role: text().notNull(),
			});
			const employees = pgTable('employees_114', {
				id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
			});

			await push({ users, employees });

			await db.insert(users).values([
				{ id: 1, name: 'John', role: 'employee' },
				{
					id: 2,
					name: 'Jane',
					role: 'admin',
				},
			]);

			await db
				.insert(employees)
				.select(
					db
						.select({ name: users.name })
						.from(users)
						.where(eq(users.role, 'employee')),
				)
				.returning({
					id: employees.id,
					name: employees.name,
				});

			const employeesList = await db.select().from(employees);
			expect(employeesList).toStrictEqual([{ id: 1, name: 'John' }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4612
		test('select with inline params in sql', async ({ db }) => {
			const users = pgTable('users_115', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
			});

			const query = db
				.select({ sum: sql`sum(${3})`.inlineParams() })
				.from(users);

			expect(query.toSQL()).toStrictEqual({
				sql: 'select sum(3) from "users_115"',
				params: [],
			});
		});

		// TODO: Need to implement per-column inliner
		test.skipIf(postponed)('insert with inline params in sql', async ({ db }) => {
			const arrays = pgTable('arrays', {
				id: integer('id').primaryKey(),
				names: text('names').array().notNull(),
			});

			const query = db.insert(arrays).values({
				id: 1,
				names: ['a', 'b'],
			});

			const dialect = new PgDialect();
			expect(dialect.sqlToQuery(query.getSQL().inlineParams())).toStrictEqual({
				sql: 'insert into "arrays" ("id", "names") values (1, \'{a,b}\')',
				params: [],
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4578
		test('arrayContains', async ({ db, push }) => {
			const myTable = pgTable('my_table', {
				id: integer().primaryKey(),
				movieId: integer(),
				tag: text(),
			});

			await push({ myTable });
			await db.insert(myTable).values([
				{ id: 1, movieId: 1, tag: 'abc' },
				{ id: 2, movieId: 1, tag: 'def' },
			]);

			const subquery = db
				.select({
					tags_array: sql<string[] | string | null>`array_agg(${myTable.tag})`.mapWith((v) =>
						typeof v === 'string' ? parsePgArray(v) as string[] : v
					).as(
						'selectedIds',
					),
				})
				.from(myTable)
				.groupBy(myTable.movieId)
				.as('subquery');

			const result = await db
				.select()
				.from(subquery)
				.where(arrayContains(subquery.tags_array, ['abc', 'def']));

			expect(result).toStrictEqual([{ tags_array: ['abc', 'def'] }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4596
		test.skipIf(postponed)(
			'functional index; onConflict do update',
			async ({ db, push }) => {
				throw new Error('SKIP. commented below because of type error');
				// const lower = (email: AnyPgColumn): SQL => {
				// 	return sql`lower(${email})`;
				// };
				// const users = pgTable('users_116', {
				// 	id: integer().primaryKey(),
				// 	name: varchar(),
				// 	email: text().notNull(),
				// 	deletedAt: timestamp(),
				// }, (table) => [
				// 	uniqueIndex('email_idx').on(lower(table.email)).where(isNull(table.deletedAt)),
				// ]);

				// await push({ users });

				// await db.insert(users).values([{ id: 1, email: 'a', name: 'aName' }])
				// 	.onConflictDoUpdate({
				// 		target: lower(users.email),
				// 		targetWhere: isNull(users.deletedAt),
				// 		set: { name: sql`excluded.name` },
				// 	});

				// await db.insert(users).values([{ id: 2, email: 'A', name: 'bName' }])
				// 	.onConflictDoUpdate({
				// 		target: lower(users.email),
				// 		targetWhere: isNull(users.deletedAt),
				// 		set: { name: sql`excluded.name` },
				// 	});

				// const result = await db.select({ name: users.name }).from(users);
				// expect(result).toStrictEqual([{ name: 'bName' }]);
			},
		);

		// https://github.com/drizzle-team/drizzle-orm/issues/5282
		test('casing in sql``', async ({ db, push }) => {
			const payments = snakeCase.table('payments', {
				id: integer().primaryKey(),
				amount: numeric(),
				completedAt: timestamp(),
			});
			const schema = { payments };
			await push(schema);
			await db.insert(payments).values({
				id: 1,
				amount: '10.12',
				completedAt: new Date(),
			});

			const query = db
				.insert(payments)
				.values({ id: 1, amount: '12.14', completedAt: new Date() })
				.onConflictDoUpdate({
					target: [payments.id],
					set: {
						completedAt: sql`excluded.${sql.identifier(payments.completedAt.name)}`,
						amount: sql`excluded.${sql.identifier(payments.amount.name)}`,
					},
				});

			expect(query.toSQL().sql).toEqual(
				'insert into "payments" ("id", "amount", "completed_at") values ($1, $2, $3) on conflict ("id") do update set "amount" = excluded."amount", "completed_at" = excluded."completed_at"',
			);
			await query;

			const result = await db
				.select({ amount: payments.amount })
				.from(payments)
				.where(eq(payments.id, 1));

			expect(result).toStrictEqual([{ amount: '12.14' }]);
		});

		test.concurrent('sql.identifier escape', async () => {
			const dialect = new PgDialect();
			const userInput = 'id" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
			const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
			const str = dialect.sqlToQuery(query);
			expect(str.sql).toBe(
				'SELECT * FROM "users" ORDER BY "id"" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--" ASC',
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4419
		test.skipIf(postponed)('db/js timestamp comparison', async ({ db, push }) => {
			const table1 = pgTable('table1', {
				id: integer(),
				// default config equal to: { mode: 'date' }
				// config to make it work: { mode: 'date', precision: 3 }
				rowCreatedAt: timestamp('row_created_at').notNull().defaultNow(),
			});

			await push({ table1 });

			await db.insert(table1).values({ id: 1 });
			const result1 = await db.select().from(table1);
			const rowCreatedAt = result1[0]!.rowCreatedAt;

			const result2 = await db
				.select({ id: table1.id })
				.from(table1)
				.where(eq(table1.rowCreatedAt, rowCreatedAt));
			expect(result2).toStrictEqual([{ id: 1 }]);
		});

		test.concurrent('comments', async ({ createDB, push }) => {
			const ctbl = pgTable('comments_test', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
			}));

			await push({ ctbl });
			const db = createDB({ ctbl });

			const insertQ = db
				.insert(ctbl)
				.values([
					{
						id: 1,
						name: 'First',
					},
					{
						id: 2,
						name: 'Second',
					},
				])
				.comment({ insert: '*/ comment /*', '/* n': 1 });

			expect(insertQ.toSQL().sql).toStrictEqual(
				`insert into "comments_test" ("id", "name") values ($1, $2), ($3, $4) /*%2F*%20n='1',insert='*%2F%20comment%20%2F*'*/`,
			);

			const deleteQ = db
				.delete(ctbl)
				.where(eq(ctbl.id, 2))
				.comment({ "del ' ete": '*/ comment /*' });
			expect(deleteQ.toSQL().sql).toStrictEqual(
				`delete from "comments_test" where "comments_test"."id" = $1 /*del%20\\'%20ete='*%2F%20comment%20%2F*'*/`,
			);

			const updateQ = db
				.update(ctbl)
				.set({ name: 'Updated' })
				.where(eq(ctbl.id, 1))
				.comment({
					update: 'here /**',
				});
			expect(updateQ.toSQL().sql).toStrictEqual(
				`update "comments_test" set "name" = $1 where "comments_test"."id" = $2 /*update='here%20%2F**'*/`,
			);

			const selectQ = db
				.select()
				.from(ctbl)
				.comment({ select: 'co\'m"m`/* ent*/ "' });
			expect(selectQ.toSQL().sql).toStrictEqual(
				`select "id", "name" from "comments_test" /*select='co\\'m%22m%60%2F*%20ent*%2F%20%22'*/`,
			);

			const rqbQ = db.query.ctbl.findFirst({
				columns: {
					id: true,
				},
				comment: {
					fieldOne: '_valueOne',
					_fieldTwo: 'value two',
				},
			});
			expect(rqbQ.toSQL().sql).toStrictEqual(
				`select "d0"."id" as "id" from "comments_test" as "d0" limit $1 /*_fieldTwo='value%20two',fieldOne='_valueOne'*/`,
			);

			const selectQPrepared = db
				.select()
				.from(ctbl)
				.comment({
					select: `com'ment`,
				})
				.prepare();
			expect(selectQPrepared.getQuery().sql).toStrictEqual(
				`select "id", "name" from "comments_test" /*select='com\\'ment'*/`,
			);

			await insertQ;
			await updateQ;
			await deleteQ;

			const [res1, res2, res3] = [
				await selectQ,
				await rqbQ,
				await selectQPrepared.execute(),
			];

			expectTypeOf(res2).toEqualTypeOf<
				| {
					id: number;
				}
				| undefined
			>();

			expect(res1).toStrictEqual([{ id: 1, name: 'Updated' }]);
			expect(res2).toStrictEqual({ id: 1 });
			expect(res3).toStrictEqual([{ id: 1, name: 'Updated' }]);
		});

		test.concurrent('Mappers: correct mappers enabled', async ({ createDB, db }) => {
			const dialect: PgDialect = (<any> db).dialect;
			const jitDialect: PgDialect = (<any> createDB({}, () => ({}), true)).dialect;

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

		test.concurrent('Query error wrapping', async ({ db, push }) => {
			const table = pgTable('users_error_wrap', (t) => ({
				id: t.integer().primaryKey(),
				name: t.text().notNull(),
			}));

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

		for (const jit of [false, true]) {
			test.concurrent(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('nullify1_users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					bio: text('bio'),
					city: text('city'),
				});

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				await db.insert(users).values({ name: 'John' });

				const res = await db
					.select({ id: users.id, meta: { bio: users.bio, city: users.city } })
					.from(users);

				expect(res).toEqual([{ id: 1, meta: { bio: null, city: null } }]);
			});

			test.concurrent(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const citiesTable = mappersTable(jit)('nullify2_cities', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = mappersTable(jit)('nullify2_users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					bio: text('bio'),
					cityId: integer('city_id').references(() => citiesTable.id),
				});

				await push({ citiesTable, users2Table });
				const db = jit ? createDB({ citiesTable, users2Table }, () => ({}), true) : defaultDb;

				await db.insert(citiesTable).values([{ name: 'Paris' }]);
				await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

				const res = await db
					.select({
						id: users2Table.id,
						g: { user: users2Table.name, cityId: citiesTable.id, cityName: citiesTable.name },
					})
					.from(users2Table)
					.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id))
					.orderBy(users2Table.id);

				expect(res).toEqual([
					{ id: 1, g: { user: 'John', cityId: 1, cityName: 'Paris' } },
					{ id: 2, g: { user: 'Jane', cityId: null, cityName: null } },
				]);

				const onlyJoinedSideNotNull = await db
					.select({ id: users2Table.id, g: { bio: users2Table.bio, cityId: citiesTable.id } })
					.from(users2Table)
					.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id))
					.orderBy(users2Table.id);

				expect(onlyJoinedSideNotNull).toEqual([
					{ id: 1, g: { bio: null, cityId: 1 } },
					{ id: 2, g: { bio: null, cityId: null } },
				]);
			});

			test.concurrent(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const citiesTable = mappersTable(jit)('nullify3_cities', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = mappersTable(jit)('nullify3_users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => citiesTable.id),
				});

				await push({ citiesTable, users2Table });
				const db = jit ? createDB({ citiesTable, users2Table }, () => ({}), true) : defaultDb;

				await db.insert(citiesTable).values([{ name: 'Paris' }]);
				await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

				const res = await db
					.select({
						id: users2Table.id,
						calc: {
							user: sql<string>`upper(${users2Table.name})`,
							city: sql<string | null>`upper(${citiesTable.name})`,
						},
					})
					.from(users2Table)
					.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id))
					.orderBy(users2Table.id);

				expect(res).toEqual([
					{ id: 1, calc: { user: 'JOHN', city: 'PARIS' } },
					{ id: 2, calc: { user: 'JANE', city: null } },
				]);
			});

			test.concurrent(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const citiesTable = mappersTable(jit)('nullify4_cities', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					state: text('state'),
					zip: text('zip'),
				});

				const users2Table = mappersTable(jit)('nullify4_users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => citiesTable.id),
				});

				await push({ citiesTable, users2Table });
				const db = jit ? createDB({ citiesTable, users2Table }, () => ({}), true) : defaultDb;

				await db.insert(citiesTable).values([{ name: 'Paris', state: 'IDF', zip: '75' }, { name: 'London' }]);
				await db.insert(users2Table).values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 2 },
					{ name: 'Jack' },
				]);

				const res = await db
					.select({ name: users2Table.name, c: { state: citiesTable.state, zip: citiesTable.zip } })
					.from(users2Table)
					.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id))
					.orderBy(users2Table.id);

				expect(res).toEqual([
					{ name: 'John', c: { state: 'IDF', zip: '75' } },
					{ name: 'Jane', c: null },
					{ name: 'Jack', c: null },
				]);
			});

			test.concurrent(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const citiesTable = mappersTable(jit)('nullify5_cities', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					state: text('state'),
				});

				const users2Table = mappersTable(jit)('nullify5_users', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => citiesTable.id),
				});

				await push({ citiesTable, users2Table });
				const db = jit ? createDB({ citiesTable, users2Table }, () => ({}), true) : defaultDb;

				await db.insert(citiesTable).values([{ name: 'Paris', state: 'IDF' }, { name: 'London' }]);
				await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 2 }]);

				const res = await db
					.select({
						name: users2Table.name,
						c: { state: citiesTable.state, cityUpper: sql<string | null>`upper(${citiesTable.name})` },
					})
					.from(users2Table)
					.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id))
					.orderBy(users2Table.id);

				expect(res).toEqual([
					{ name: 'John', c: { state: 'IDF', cityUpper: 'PARIS' } },
					{ name: 'Jane', c: { state: null, cityUpper: 'LONDON' } },
				]);
			});

			// Shared schema, thus ran sequentially
			// TODO: fix ^
			test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async ({ db, push, createDB }) => {
				await resetDeepNullification(db);
				await push(dnPushSchema);
				await runDeepNullification(jit ? createDB(dnTables, () => ({}), true) : db);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/1603
			test.concurrent(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const orgs = mappersTable(jit)('issue1603_orgs', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
				}));
				const branding = mappersTable(jit)('issue1603_branding', (t) => ({
					id: t.integer('id').primaryKey(),
					orgId: t.integer('org_id').references(() => orgs.id),
					logo: t.text('logo'),
					panelBackground: t.text('panel_background'),
				}));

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
				const users = mappersTable(jit)('mappers_users_1', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

				const result = await db.select().from(users);

				expect(result).toStrictEqual([]);
			});

			test.concurrent(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_2', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]).returning();

				const selected = await db.select({ name: users.name }).from(users);

				expect(selected).toStrictEqual([{ name: 'First' }]);
			});

			test.concurrent(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_3', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]).returning();

				const selected = await db.select({ isBanned: users.isBanned }).from(users);

				expect(selected).toStrictEqual([{ isBanned: null }]);
			});

			test.concurrent(`Mappers: insert returning all + select + update returning + delete returning${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_4', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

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

				const deleted = await db.delete(users).returning();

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
				const users = mappersTable(jit)('mappers_users_5', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const posts = mappersTable(jit)('mappers_posts_1', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
					content: t.text('content'),
				}));

				const internalStaff = mappersTable(jit)('internal_staff_qm1', {
					userId: integer('user_id').notNull().primaryKey(),
				});

				const ticket = mappersTable(jit)('ticket_qm1', {
					staffId: integer('staff_id').notNull(),
				});

				const notes = mappersTable(jit)('mappers_notes_1', (t) => ({
					id: t.integer('id').primaryKey(),
					ownerId: t.bigint('owner_id', { mode: 'number' }).references(() => users.id),
					body: t.text('body'),
				}));

				await push({ users, posts, internalStaff, ticket, notes });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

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
				await db.insert(internalStaff).values([{
					userId: 1,
				}, {
					userId: 2,
				}]);
				await db.insert(ticket).values([{ staffId: 1 }, { staffId: 2 }]);
				await db.insert(notes).values([{ id: 1, ownerId: 1, body: null }, { id: 2, ownerId: 2, body: 'n2' }]);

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
				const selected5 = await db.select({
					user: {
						...getTableColumns(users),
						extra: sql`1`.mapWith(Number).as('extra_1'),
					},
					post: {
						...getTableColumns(posts),
						extra: sql`1`.mapWith(Number).as('extra_1'),
					},
				}).from(users).leftJoin(
					posts,
					eq(users.id, posts.authorId),
				);
				const subq = db
					.select()
					.from(internalStaff)
					.leftJoin(users, eq(internalStaff.userId, users.id))
					.as('internal_staff');
				const selected6 = await db
					.select()
					.from(ticket)
					.leftJoin(subq, eq(subq.internal_staff_qm1.userId, ticket.staffId));
				const selected7 = await db.select({
					user: { id: users.id },
					note: { ownerId: notes.ownerId, body: notes.body },
				}).from(users).leftJoin(notes, eq(users.id, notes.ownerId)).orderBy(users.id);
				const selected8 = await db.select({
					user: { id: users.id },
					post: { ...getTableColumns(posts), nothing: sql`null`.as('nothing_1') },
				}).from(users).leftJoin(posts, eq(users.id, posts.authorId)).orderBy(users.id);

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
				expect(selected5).toStrictEqual([
					{
						post: {
							authorId: 1,
							content: 'p1',
							extra: 1,
							id: 1,
						},
						user: {
							createdAt: mappersDate,
							extra: 1,
							id: 1,
							isBanned: null,
							name: 'First',
						},
					},
					{
						post: {
							authorId: null,
							content: null,
							extra: 1,
							id: null,
						},
						user: {
							createdAt: mappersDate,
							extra: 1,
							id: 2,
							isBanned: true,
							name: 'Second',
						},
					},
					{
						post: {
							authorId: null,
							content: null,
							extra: 1,
							id: null,
						},
						user: {
							createdAt: mappersDate,
							extra: 1,
							id: 3,
							isBanned: null,
							name: 'Third',
						},
					},
				]);
				expect(selected6).toStrictEqual(
					[
						{
							internal_staff: {
								internal_staff_qm1: {
									userId: 1,
								},
								mappers_users_5: {
									createdAt: mappersDate,
									id: 1,
									isBanned: null,
									name: 'First',
								},
							},
							ticket_qm1: {
								staffId: 1,
							},
						},
						{
							internal_staff: {
								internal_staff_qm1: {
									userId: 2,
								},
								mappers_users_5: {
									createdAt: mappersDate,
									id: 2,
									isBanned: true,
									name: 'Second',
								},
							},
							ticket_qm1: {
								staffId: 2,
							},
						},
					],
				);
				expect(selected7).toStrictEqual([
					{ user: { id: 1 }, note: { ownerId: 1, body: null } },
					{ user: { id: 2 }, note: { ownerId: 2, body: 'n2' } },
					{ user: { id: 3 }, note: null },
				]);
				expect(selected8).toStrictEqual([
					{ user: { id: 1 }, post: { id: 1, authorId: 1, content: 'p1', nothing: null } },
					{ user: { id: 2 }, post: null },
					{ user: { id: 3 }, post: null },
				]);
			});

			test.concurrent(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('mappers_users_6', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const posts = mappersTable(jit)('mappers_posts_2', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
					content: t.text('content'),
				}));

				await push({ users, posts });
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

			test.concurrent(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_kinds_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_kinds_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
				const customs = mappersTable(jit)('jo_kinds_custom', { value: customText('value').notNull() });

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
				const users = mappersTable(jit)('jo_joins_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_joins_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
					{ post: { title: 'P1' }, author: { name: 'First' } },
					{ post: { title: 'P2' }, author: { name: 'First' } },
					{ post: { title: 'Orphan' }, author: { name: null } },
					{ post: { title: null }, author: { name: 'Second' } },
				]);
			});

			test.concurrent(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_auto_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_auto_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
			test.concurrent(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('sql_null_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('sql_null_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}));
				const view = pgView((jit ? 'sql_null_view_jit' : 'sql_null_view') as 'sql_null_view').as((qb) =>
					qb.select({
						id: users.id,
						upper: sql<string>`upper(${users.name})`.as('upper'),
						group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
						object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
					}).from(users)
				);

				await push({ users, posts, view });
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
				const users = mappersTable(jit)('sq_ref_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
				}));
				const posts = mappersTable(jit)('sq_ref_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}));
				// `user` repeats `id` & `createdAt` columns, aliased outside of it, `title` is a correlated scalar subquery
				const view = pgView((jit ? 'sq_ref_view_jit' : 'sq_ref_view') as 'sq_ref_view').as((qb) =>
					qb.select({
						id: users.id.as('user_id'),
						createdAt: users.createdAt.as('user_created_at'),
						user: users,
						title: qb.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('title'),
					}).from(users)
				);

				await push({ users, posts, view });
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

				const fromView = await db.select().from(view);
				expectTypeOf(fromView).toEqualTypeOf<Row[]>();
				expect(fromView).toStrictEqual([row]);

				const joinedSq = await db.select({ id: posts.id, user: sq.user, title: sq.title }).from(posts)
					.leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);
				expectTypeOf(joinedSq).toEqualTypeOf<{ id: number; user: Row['user'] | null; title: string | null }[]>();
				expect(joinedSq).toStrictEqual([{ id: 1, user: row.user, title: 'P1' }, { id: 2, user: null, title: null }]);

				const joinedView = await db.select({ id: posts.id, user: view.user, title: view.title }).from(posts)
					.leftJoin(view, eq(view.id, posts.authorId)).orderBy(posts.id);
				expectTypeOf(joinedView).toEqualTypeOf<typeof joinedSq>();
				expect(joinedView).toStrictEqual(joinedSq);
			});

			test.concurrent(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('nest_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('nest_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}));
				const view = pgView((jit ? 'nest_view_jit' : 'nest_view') as 'nest_view').as((qb) =>
					qb.select({
						id: posts.id,
						post: { title: posts.title },
						author: { name: users.name, bio: users.bio },
						computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
				);
				const jsonView = pgView((jit ? 'nest_json_view_jit' : 'nest_json_view') as 'nest_json_view').as((qb) =>
					qb.select({
						id: posts.id,
						post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
						author: {
							name: users.name,
							profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile'),
						},
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
				);
				const deepView = pgView((jit ? 'nest_deep_view_jit' : 'nest_deep_view') as 'nest_deep_view').as((qb) => {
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

				await push({ users, posts, view, jsonView, deepView });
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
					{
						outer_posts: { id: 2, authorId: 1, title: 'P2' },
						nested_deep_view: { base: { baseId: 3 }, sq: deepMissed },
					},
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
				}).from(outerPosts).leftJoin(aliasedDeepView, eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`))
					.orderBy(outerPosts.id);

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
				const users = mappersTable(jit)('jo_sq_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_sq_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
				const users = mappersTable(jit)('jo_with_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_with_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
				const users = mappersTable(jit)('jo_joined_sq_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_joined_sq_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}));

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

			test.concurrent(`Mappers - JsonObject: returning${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_returning_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_returning_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
					title: t.text('title').notNull(),
				}));

				await push({ users, posts });
				const db = createDB({ users, posts }, () => ({}), jit);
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
				const users = mappersTable(jit)('ja_kinds_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('ja_kinds_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
				const customs = mappersTable(jit)('ja_kinds_custom', { value: customText('value').notNull() });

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
				const users = mappersTable(jit)('ja_sq_users', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('ja_sq_posts', (t) => ({
					id: t.integer('id').primaryKey(),
					authorId: t.integer('author_id'),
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
				const users = mappersTable(jit)('mappers_users_dn', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.boolean('is_banned'),
				}));

				const internalStaff = mappersTable(jit)('internal_staff_qm_dn', {
					userId: integer('user_id').notNull().primaryKey(),
				});

				const ticket = mappersTable(jit)('ticket_qm_dn', {
					staffId: integer('staff_id').notNull(),
				});

				await push({ users, internalStaff, ticket });
				const db = jit ? createDB({}, () => ({}), true) : defaultDb;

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
					.leftJoin(subq, eq(subq.internal_staff_qm_dn.userId, ticket.staffId));

				expect(selected).toStrictEqual(
					[
						{
							internal_staff: {
								internal_staff_qm_dn: {
									userId: 1,
								},
								mappers_users_dn: {
									createdAt: mappersDate,
									id: 1,
									isBanned: null,
									name: 'First',
								},
							},
							ticket_qm_dn: {
								staffId: 1,
							},
						},
						{
							internal_staff: {
								internal_staff_qm_dn: {
									userId: 2,
								},
								mappers_users_dn: {
									createdAt: mappersDate,
									id: 2,
									isBanned: true,
									name: 'Second',
								},
							},
							ticket_qm_dn: {
								staffId: 2,
							},
						},
						{
							internal_staff: null,
							ticket_qm_dn: {
								staffId: 3,
							},
						},
					],
				);
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/5724
			test.concurrent(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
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

				const users = mappersTable(jit)('users_823', (t) => ({
					id: t.integer().primaryKey(),
					name: t.text().notNull(),
					createdAt: t.timestamp('created_at').notNull(),
					createdAtStr: t.timestamp('created_at_str', { mode: 'string' }).notNull(),
					arrCreatedAt: t.timestamp('arr_created_at').notNull().array(),
					arrCreatedAtStr: t.timestamp('arr_created_at_str', { mode: 'string' }).notNull().array(),
					cus: codecBypass('custom').notNull(),
					arrCus: codecBypass('arr_custom').notNull().array(),
				}));

				const usersView = mappersView(jit)('users_823_v').as((qb) =>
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

				await push({ users, usersView });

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
		}

		// https://github.com/drizzle-team/drizzle-orm/issues/5780
		test.concurrent('$onUpdateFn called only when needed', async ({ db, push }) => {
			let counter = 0;
			const table = pgTable('on_update_call_test', (t) => ({
				id: t.integer().primaryKey(),
				name: t.text().notNull(),
				inc: t.integer().$onUpdateFn(() => counter++),
			}));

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

		// https://github.com/drizzle-team/drizzle-orm/issues/4464
		test.concurrent('db.execute modes', async ({ db, push }) => {
			const users = pgTable('users_execute_modes_1', (t) => ({
				id: t.integer().primaryKey(),
				name: t.text().notNull(),
			}));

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

			expectTypeOf(rObj).toEqualTypeOf<{ id: number; name: string }[]>();
			expectTypeOf(rArr).toEqualTypeOf<[number, string][]>();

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

		test.skipIf(postponed).concurrent(
			'Same table name joined between schemas',
			async ({ db }) => {
				const users1 = pgTable('users_cs_join_1', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
				}));
				const schema = pgSchema('cs_join_1');
				const users2 = schema.table('users_cs_join_1', (t) => ({
					id: t.integer('id').primaryKey(),
					name: t.text('name').notNull(),
				}));

				await db.insert(users1).values([{
					id: 1,
					name: 'First',
				}, {
					id: 2,
					name: 'Second',
				}]);
				await db.insert(users2).values([{
					id: 1,
					name: 'First',
				}]);

				const res = await db.select({
					u1: users1,
					u2: users2,
				}).from(users1).leftJoin(users2, eq(users1.id, users2.id));

				// @ts-ignore postponed (see @drizzle/test-utils) - just to make it searchable
				expectTypeOf(res).toEqualTypeOf<{
					u1: {
						id: number;
						name: string;
					};
					u2: {
						id: number;
						name: string;
					} | null;
				}[]>();
				expect(res).toStrictEqual([
					{
						u1: {
							id: 1,
							name: 'First',
						},
						u2: {
							id: 1,
							name: 'First',
						},
					},
					{
						u1: {
							id: 2,
							name: 'Second',
						},
						u2: null,
					},
				]);
			},
		);

		test.concurrent('view', async ({ db, push }) => {
			const citiesTable = pgTable('cities_restored_view', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_restored_view', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
			});

			const newYorkers1 = pgView('new_yorkers_restored_1')
				.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

			const newYorkers2 = pgView('new_yorkers_restored_2', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

			const newYorkers3 = pgView('new_yorkers_restored_3', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			}).existing();

			await push({ citiesTable, users2Table, newYorkers1, newYorkers2, newYorkers3 });
			await db.execute(sql`create view ${newYorkers3} as ${getViewConfig(newYorkers2).query}`);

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
		});

		test.concurrent('materialized view', async ({ db, push }) => {
			const citiesTable = pgTable('cities_restored_mview', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_restored_mview', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => citiesTable.id),
			});

			await push({ citiesTable, users2Table });

			const newYorkers1 = pgMaterializedView('new_yorkers_restored_mview')
				.as((qb) => qb.select().from(users2Table).where(eq(users2Table.cityId, 1)));

			const newYorkers2 = pgMaterializedView('new_yorkers_restored_mview', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

			const newYorkers3 = pgMaterializedView('new_yorkers_restored_mview', {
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
		});

		test.concurrent('select from existing view', async ({ db, push }) => {
			const usersTable = pgTable('users_existing_view', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const schema = pgSchema('existing_view_schema');

			await push({ schema, usersTable });

			const newYorkers = schema.view('new_yorkers', {
				id: integer('id').notNull(),
			}).existing();

			await db.execute(sql`create view ${newYorkers} as select id from ${usersTable}`);

			await db.insert(usersTable).values({ id: 100, name: 'John' });

			const result = await db.select({
				id: usersTable.id,
			}).from(usersTable).innerJoin(newYorkers, eq(newYorkers.id, usersTable.id));

			expect(result).toEqual([{ id: 100 }]);
		});

		test.concurrent('select from raw sql with joins', async ({ db }) => {
			const result = await db
				.select({
					id: sql<number>`users.id`,
					name: sql<string>`users.name`,
					userCity: sql<string>`users.city`,
					cityName: sql<string>`cities.name`,
				})
				.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
				.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, sql`cities.id = users.id`);

			expectTypeOf(result).toEqualTypeOf<{ id: number; name: string; userCity: string; cityName: string }[]>();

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
				.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
				.leftJoin(sql`(select 1 as id, 'Paris' as name) as cities`, (cols) => eq(cols.cityId, cols.userId));

			expectTypeOf(result).toEqualTypeOf<
				{ userId: number; name: string; userCity: string; cityId: number; cityName: string }[]
			>();

			expect(result).toEqual([
				{ userId: 1, name: 'John', userCity: 'New York', cityId: 1, cityName: 'Paris' },
			]);
		});

		test.concurrent('join on aliased sql from with clause', async ({ db }) => {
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

			expectTypeOf(result).toEqualTypeOf<
				{ userId: number; name: string; userCity: string; cityId: number | null; cityName: string | null }[]
			>();

			expect(result).toEqual([
				{ userId: 1, name: 'John', userCity: 'New York', cityId: 1, cityName: 'Paris' },
			]);
		});

		test.concurrent('prefixed table', async ({ db, push }) => {
			const pgTable = pgTableCreator((name) => `myprefix_${name}`);

			const users = pgTable('test_prefixed_table_with_unique_name_86', {
				id: integer('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ id: 1, name: 'John' });

			const result = await db.select().from(users);

			expect(result).toEqual([{ id: 1, name: 'John' }]);
		});

		test.concurrent('select from enum as ts enum', async ({ db, push }) => {
			enum Muscle {
				abdominals = 'abdominals',
				hamstrings = 'hamstrings',
				adductors = 'adductors',
				quadriceps = 'quadriceps',
				biceps = 'biceps',
				shoulders = 'shoulders',
				chest = 'chest',
				middle_back = 'middle_back',
				calves = 'calves',
				glutes = 'glutes',
				lower_back = 'lower_back',
				lats = 'lats',
				triceps = 'triceps',
				traps = 'traps',
				forearms = 'forearms',
				neck = 'neck',
				abductors = 'abductors',
			}

			enum Force {
				isometric = 'isometric',
				isotonic = 'isotonic',
				isokinetic = 'isokinetic',
			}

			enum Level {
				beginner = 'beginner',
				intermediate = 'intermediate',
				advanced = 'advanced',
			}

			enum Mechanic {
				compound = 'compound',
				isolation = 'isolation',
			}

			enum Equipment {
				barbell = 'barbell',
				dumbbell = 'dumbbell',
				bodyweight = 'bodyweight',
				machine = 'machine',
				cable = 'cable',
				kettlebell = 'kettlebell',
			}

			enum Category {
				upper_body = 'upper_body',
				lower_body = 'lower_body',
				full_body = 'full_body',
			}

			const muscleEnum = pgEnum('muscle_1', Muscle);
			const forceEnum = pgEnum('force_1', Force);
			const levelEnum = pgEnum('level_1', Level);
			const mechanicEnum = pgEnum('mechanic_1', Mechanic);
			const equipmentEnum = pgEnum('equipment_1', Equipment);
			const categoryEnum = pgEnum('category_1', Category);

			const exercises = pgTable('exercises_1', {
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

			await push({ muscleEnum, forceEnum, levelEnum, mechanicEnum, equipmentEnum, categoryEnum, exercises });

			await db.insert(exercises).values({
				name: 'Bench Press',
				force: Force.isotonic,
				level: Level.beginner,
				mechanic: Mechanic.compound,
				equipment: Equipment.barbell,
				instructions:
					'Lie on your back on a flat bench. Grasp the barbell with an overhand grip, slightly wider than shoulder width. Unrack the barbell and hold it over you with your arms locked. Lower the barbell to your chest. Press the barbell back to the starting position.',
				category: Category.upper_body,
				primaryMuscles: [Muscle.chest, Muscle.triceps],
				secondaryMuscles: [Muscle.shoulders, Muscle.traps],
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
		});

		test.concurrent('select from enum', async ({ db, push }) => {
			const muscleEnum = pgEnum('muscle_66', [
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

			const forceEnum = pgEnum('force_66', ['isometric', 'isotonic', 'isokinetic']);
			const levelEnum = pgEnum('level_66', ['beginner', 'intermediate', 'advanced']);
			const mechanicEnum = pgEnum('mechanic_66', ['compound', 'isolation']);
			const equipmentEnum = pgEnum('equipment_66', [
				'barbell',
				'dumbbell',
				'bodyweight',
				'machine',
				'cable',
				'kettlebell',
			]);
			const categoryEnum = pgEnum('category_66', ['upper_body', 'lower_body', 'full_body']);

			const exercises = pgTable('exercises_66', {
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

			await push({ muscleEnum, forceEnum, levelEnum, mechanicEnum, equipmentEnum, categoryEnum, exercises });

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
		});

		test.concurrent('all date and time columns with timezone second case mode date', async ({ db, push }) => {
			const table = pgTable('all_columns_68', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'date', withTimezone: true, precision: 3 }).notNull(),
			});

			await push({ table });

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
			expect(insertedDate.getTime()).toBe(result[0]?.timestamp.getTime());
		});

		test.concurrent('all date and time columns with timezone third case mode date', async ({ db, push }) => {
			const table = pgTable('all_columns_69', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'date', withTimezone: true, precision: 3 }).notNull(),
			});

			await push({ table });

			const insertedDate = new Date('2022-01-01 20:00:00.123-04'); // used different time zones, internally is still UTC
			const insertedDate2 = new Date('2022-01-02 04:00:00.123+04'); // They are both the same date in different time zones

			// 1. Insert date as new dates with different time zones
			await db.insert(table).values([
				{ timestamp: insertedDate },
				{ timestamp: insertedDate2 },
			]);

			// 2, Select and compare both dates
			const result = await db.select().from(table);

			expect(result[0]?.timestamp.getTime()).toBe(result[1]?.timestamp.getTime());
		});

		test.concurrent('select from sql', async ({ db, push }) => {
			const metricEntry = pgTable('metric_entry_71', {
				id: pgUuid('id').notNull(),
				createdAt: timestamp('created_at').notNull(),
			});

			await push({ metricEntry });

			const metricId = randomUUID();

			const intervals = db.$with('intervals').as(
				db
					.select({
						startTime: sql<string>`(date'2023-03-01'+ x * '1 day'::interval)`.as('start_time'),
						endTime: sql<string>`(date'2023-03-01'+ (x+1) *'1 day'::interval)`.as('end_time'),
					})
					.from(sql`generate_series(0, 29, 1) as t(x)`),
			);

			const func = () =>
				db
					.with(intervals)
					.select({
						startTime: intervals.startTime,
						endTime: intervals.endTime,
						count: sql<number>`count(${metricEntry})`,
					})
					.from(metricEntry)
					.rightJoin(
						intervals,
						and(
							eq(metricEntry.id, metricId),
							gte(metricEntry.createdAt, intervals.startTime),
							lt(metricEntry.createdAt, intervals.endTime),
						),
					)
					.groupBy(intervals.startTime, intervals.endTime)
					.orderBy(asc(intervals.startTime));

			await expect((async () => {
				func();
			})()).resolves.not.toThrowError();
		});

		test.concurrent('timestamp timezone', async ({ db, push }) => {
			const usersTableWithAndWithoutTimezone = pgTable('users_test_with_and_without_timezone_72', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
				updatedAt: timestamp('updated_at', { withTimezone: false }).notNull().defaultNow(),
			});

			await push({ usersTableWithAndWithoutTimezone });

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

		test.concurrent('join subquery with join', async ({ db, push }) => {
			const internalStaff = pgTable('internal_staff_77', {
				userId: integer('user_id').notNull(),
			});

			const customUser = pgTable('custom_user_77', {
				id: integer('id').notNull(),
			});

			const ticket = pgTable('ticket_77', {
				staffId: integer('staff_id').notNull(),
			});

			await push({ internalStaff, customUser, ticket });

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
				.leftJoin(subq, eq(subq.internal_staff_77.userId, ticket.staffId));

			expect(mainQuery).toEqual([{
				ticket_77: { staffId: 1 },
				internal_staff: {
					internal_staff_77: { userId: 1 },
					custom_user_77: { id: 1 },
				},
			}]);
		});

		test.concurrent('subquery with view', async ({ db, push }) => {
			const users = pgTable('users_subquery_view_78', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			const newYorkers = pgView('new_yorkers_78').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			await push({ users, newYorkers });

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

		test.concurrent('join view as subquery', async ({ db, push }) => {
			const users = pgTable('users_join_view_79', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			const newYorkers = pgView('new_yorkers_79').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			await push({ users, newYorkers });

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
					users_join_view_79: { id: 1, name: 'John', cityId: 1 },
					new_yorkers_sq: { id: 1, name: 'John', cityId: 1 },
				},
				{
					users_join_view_79: { id: 2, name: 'Jane', cityId: 2 },
					new_yorkers_sq: null,
				},
				{
					users_join_view_79: { id: 3, name: 'Jack', cityId: 1 },
					new_yorkers_sq: { id: 3, name: 'Jack', cityId: 1 },
				},
				{
					users_join_view_79: { id: 4, name: 'Jill', cityId: 2 },
					new_yorkers_sq: null,
				},
			]);
		});

		test.concurrent('table selection with single table', async ({ db, push }) => {
			const users = pgTable('users_80', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			await push({ users });

			await db.insert(users).values({ name: 'John', cityId: 1 });

			const result = await db.select({ users }).from(users);

			expect(result).toEqual([{ users: { id: 1, name: 'John', cityId: 1 } }]);
		});

		test.concurrent('set null to jsonb field', async ({ db, push }) => {
			const users = pgTable('users_81', {
				id: serial('id').primaryKey(),
				jsonb: jsonb('jsonb'),
			});

			await push({ users });

			const result = await db.insert(users).values({ jsonb: null }).returning();

			expect(result).toEqual([{ id: 1, jsonb: null }]);
		});

		test.concurrent('insert undefined', async ({ db, push }) => {
			const users = pgTable('users_82', {
				id: serial('id').primaryKey(),
				name: text('name'),
			});

			await push({ users });

			await expect((async () => {
				await db.insert(users).values({ name: undefined });
			})()).resolves.not.toThrowError();
		});

		test.concurrent('update undefined', async ({ db, push }) => {
			const users = pgTable('users_83', {
				id: serial('id').primaryKey(),
				name: text('name'),
			});

			await push({ users });

			await expect((async () => {
				await db.update(users).set({ name: undefined });
			})()).rejects.toThrowError();
			await expect((async () => {
				db.update(users).set({ name: undefined });
			})()).rejects.toThrowError();
		});

		test.concurrent('array operators', async ({ db, push }) => {
			const posts = pgTable('posts_84', {
				id: serial('id').primaryKey(),
				tags: text('tags').array(),
			});

			await push({ posts });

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

		test.concurrent('set operations (union) from query builder with subquery', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_1', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_1', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const sq = db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table).as('sq');

			const result = await db
				.select({ id: cities2Table.id, name: cities2Table.name })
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
					.select({ id: cities2Table.id, name: cities2Table.name, name2: users2Table.name })
					.from(cities2Table).union(
						// @ts-expect-error
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table),
					).orderBy(asc(sql`name`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (union) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_2', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_2', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await union(
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).where(eq(cities2Table.id, 1)),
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
						.select({ name: cities2Table.name, id: cities2Table.id })
						.from(cities2Table).where(eq(cities2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
				);
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (union all) from query builder', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_3', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_3', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await db
				.select({ id: cities2Table.id, name: cities2Table.name })
				.from(cities2Table).limit(2).unionAll(
					db
						.select({ id: cities2Table.id, name: cities2Table.name })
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
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).limit(2).unionAll(
						db
							.select({ name: cities2Table.name, id: cities2Table.id })
							.from(cities2Table).limit(2),
					).orderBy(asc(sql`id`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (union all) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_4', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_4', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await unionAll(
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).where(eq(cities2Table.id, 1)),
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
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table).where(eq(cities2Table.id, 1)),
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(users2Table).where(eq(users2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
				);
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (intersect) from query builder', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_5', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_5', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await db
				.select({ id: cities2Table.id, name: cities2Table.name })
				.from(cities2Table).intersect(
					db
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table).where(gt(cities2Table.id, 1)),
				).orderBy(asc(sql`name`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 2, name: 'London' },
				{ id: 3, name: 'Tampa' },
			]);

			await expect((async () => {
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).intersect(
						// @ts-expect-error
						db
							.select({ id: cities2Table.id, name: cities2Table.name, id2: cities2Table.id })
							.from(cities2Table).where(gt(cities2Table.id, 1)),
					).orderBy(asc(sql`name`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (intersect) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_6', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_6', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await intersect(
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).where(eq(cities2Table.id, 1)),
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
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table).where(eq(cities2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(users2Table).where(eq(users2Table.id, 1)),
				);
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (intersect all) from query builder', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_7', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_7', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await db
				.select({ id: cities2Table.id, name: cities2Table.name })
				.from(cities2Table).limit(2).intersectAll(
					db
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table).limit(2),
				).orderBy(asc(sql`id`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 1, name: 'New York' },
				{ id: 2, name: 'London' },
			]);

			await expect((async () => {
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).limit(2).intersectAll(
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(cities2Table).limit(2),
					).orderBy(asc(sql`id`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (intersect all) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_8', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_8', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

		test.concurrent('set operations (except) from query builder', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_9', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_9', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await db
				.select()
				.from(cities2Table).except(
					db
						.select()
						.from(cities2Table).where(gt(cities2Table.id, 1)),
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
							.from(cities2Table).where(gt(cities2Table.id, 1)),
					);
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (except) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_10', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_10', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await except(
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table),
				db
					.select({ id: cities2Table.id, name: cities2Table.name })
					.from(cities2Table).where(eq(cities2Table.id, 1)),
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
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table),
					db
						.select({ name: users2Table.name, id: users2Table.id })
						.from(cities2Table).where(eq(cities2Table.id, 1)),
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
				).orderBy(asc(sql`id`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (except all) from query builder', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_11', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_11', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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

			const result = await db
				.select()
				.from(cities2Table).exceptAll(
					db
						.select({ id: cities2Table.id, name: cities2Table.name })
						.from(cities2Table).where(eq(cities2Table.id, 1)),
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
							.select({ id: cities2Table.id, name: cities2Table.name })
							.from(cities2Table).where(eq(cities2Table.id, 1)),
					).orderBy(asc(sql`id`));
			})()).rejects.toThrowError();
		});

		test.concurrent('set operations (except all) as function', async ({ db, push }) => {
			const cities2Table = pgTable('cities2_setop_12', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_setop_12', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').references(() => cities2Table.id),
			});

			await push({ cities2Table, users2Table });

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
	});

	describe('transactions', () => {
		test('transaction', async ({ db, push }) => {
			const users = pgTable('users_transactions', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});
			const products = pgTable('products_transactions', {
				id: serial('id').primaryKey(),
				price: integer('price').notNull(),
				stock: integer('stock').notNull(),
			});

			await push({ users, products });

			const [user] = await db.insert(users).values({ balance: 100 }).returning();
			const [product] = await db.insert(products).values({ price: 10, stock: 10 }).returning();

			await db.transaction(async (tx) => {
				await tx.update(users).set({ balance: user!.balance - product!.price }).where(eq(users.id, user!.id));
				await tx.update(products).set({ stock: product!.stock - 1 }).where(eq(products.id, product!.id));
			});

			expect(await db.select().from(users)).toEqual([{ id: 1, balance: 90 }]);
			expect(await db.select().from(products)).toEqual([{ id: 1, price: 10, stock: 9 }]);
		});

		test('transaction rollback', async ({ db, push }) => {
			const users = pgTable('users_transactions_rollback', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });

			await expect(db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 100 });
				tx.rollback();
			})).rejects.toThrowError(TransactionRollbackError);

			expect(await db.select().from(users)).toEqual([]);
		});

		test('nested transaction', async ({ db, push }) => {
			const users = pgTable('users_nested_transactions', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });

			await db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 100 });

				await tx.transaction(async (tx) => {
					await tx.update(users).set({ balance: 200 });
				});
			});

			expect(await db.select().from(users)).toEqual([{ id: 1, balance: 200 }]);
		});

		test('nested transaction rollback', async ({ db, push }) => {
			const users = pgTable('users_nested_transactions_rollback', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });

			await db.transaction(async (tx) => {
				await tx.insert(users).values({ balance: 100 });

				await expect(tx.transaction(async (tx) => {
					await tx.update(users).set({ balance: 200 });
					tx.rollback();
				})).rejects.toThrowError(TransactionRollbackError);
			});

			expect(await db.select().from(users)).toEqual([{ id: 1, balance: 100 }]);
		});
	});

	describe('transaction config', () => {
		test('transaction with options (set isolationLevel)', async ({ db, push }) => {
			const users = pgTable('users_tx_cfg_iso', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});
			const products = pgTable('products_tx_cfg_iso', {
				id: serial('id').primaryKey(),
				price: integer('price').notNull(),
				stock: integer('stock').notNull(),
			});

			await push({ users, products });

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
		});

		test('transaction with options (accessMode read only)', async ({ db, push }) => {
			const users = pgTable('users_tx_cfg_ro', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });
			await db.insert(users).values({ balance: 100 });

			await expect(
				db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 200 });
				}, { accessMode: 'read only' }),
			).rejects.toSatisfy((e: any) => /read-only transaction/i.test(String(e?.cause?.message ?? e?.message)));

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
		});

		test('transaction with options (deferrable)', async ({ db, push }) => {
			const users = pgTable('users_tx_cfg_deferrable', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });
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
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/1772
		test('transaction with an empty options object', async ({ db, push }) => {
			const users = pgTable('users_tx_cfg_empty', {
				id: serial('id').primaryKey(),
				balance: integer('balance').notNull(),
			});

			await push({ users });
			await db.insert(users).values({ balance: 100 });

			const read = await db.transaction(async (tx) => tx.select().from(users), {});
			expect(read).toEqual([{ id: 1, balance: 100 }]);
		});
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5699
	test('Issue No 5699', async ({ createDB, push }) => {
		const firstTable = pgTable('first_table', {
			id: serial().primaryKey(),
			name: text().notNull(),
			createdAt: text().notNull(),
			updatedAt: text().notNull(),
			deletedAt: text().notNull(),
		});
		const secondTable = pgTable('second_table', {
			id: serial().primaryKey(),
			sn: text().notNull(),
			otherDate: text().notNull(),
			myKey: text().notNull(),
			fk_first_table: integer().references(() => firstTable.id),
		});

		const myView = pgView('my_view').as((qb) =>
			qb
				.select({
					id: firstTable.id,
					name: firstTable.name,
					someName: secondTable.sn,
					myKey: secondTable.myKey,
					otherDate: secondTable.otherDate,
					createdAt: firstTable.createdAt,
					updatedAt: firstTable.updatedAt,
				})
				.from(firstTable)
				.innerJoin(secondTable, ({ id }) => eq(secondTable.fk_first_table, id))
				.where(isNull(firstTable.deletedAt))
		);

		await push({ firstTable, secondTable, myView });

		const db = createDB({ firstTable, secondTable, myView }, (r) => ({
			secondTable: {
				firstTable: r.one.firstTable({
					from: r.secondTable.fk_first_table,
					to: r.firstTable.id,
				}),
			},
		}));

		const res = await db.query.firstTable.findFirst({
			where: { id: { eq: 1 } },
		});

		const res2 = await db.query.secondTable.findFirst({
			where: { id: { eq: 1 } },
		});

		const res3 = await db.query.myView.findFirst({
			where: { id: { eq: 1 } },
		});

		expect(res).toStrictEqual(undefined);
		expect(res2).toStrictEqual(undefined);
		expect(res3).toStrictEqual(undefined);
	});

	test.concurrent('Default value priority', async ({ db, push }) => {
		const exTbl = pgTable('no_default_override', (t) => ({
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

		await db.execute(sql`DROP TABLE IF EXISTS ${exTbl};`);
		await push({ exTbl });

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
}
