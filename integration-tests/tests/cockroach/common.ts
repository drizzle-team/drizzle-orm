import { assertJsonNodes } from '~/json-nodes';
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
	desc,
	DrizzleQueryError,
	eq,
	Equal,
	exists,
	getColumns,
	getTableColumns,
	getTableName,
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
	notInArray,
	or,
	SQL,
	sql,
	SQLWrapper,
	sum,
	sumDistinct,
	TransactionRollbackError,
} from 'drizzle-orm';
import type {
	CockroachColumn,
	CockroachDatabase,
	CockroachQueryResultHKT,
	CockroachSession,
} from 'drizzle-orm/cockroach-core';
import {
	alias,
	bigint,
	bit,
	bool,
	boolean,
	char,
	CockroachDialect,
	cockroachEnum,
	cockroachMaterializedView,
	CockroachPolicy,
	cockroachPolicy,
	cockroachSchema,
	cockroachTable,
	cockroachTableCreator,
	type CockroachTableFn,
	cockroachView,
	type CockroachViewFn,
	customType,
	date,
	decimal,
	doublePrecision,
	except,
	exceptAll,
	float,
	foreignKey,
	getMaterializedViewConfig,
	getTableConfig,
	getViewConfig,
	inet,
	int4,
	intersect,
	intersectAll,
	interval,
	jsonb,
	numeric,
	primaryKey,
	real,
	smallint,
	string,
	text,
	time,
	timestamp,
	union,
	unionAll,
	unique,
	uuid,
	uuid as cockroachUuid,
	varbit,
	varchar,
} from 'drizzle-orm/cockroach-core';
import { concat, substring } from 'drizzle-orm/cockroach-core/expressions';
import { v4 as uuidV4 } from 'uuid';
import { afterAll, afterEach, beforeEach, describe, expect, expectTypeOf } from 'vitest';
import { jsonRows, parseStoredJson } from '~/json-values';
import { expectRecentTime } from '~/recent-time';
import { Expect } from '~/utils';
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
	sessionDateStyles,
} from './all-types';
import { requireCockroachConnectionString, test as base } from './instrumentation';
import { normalizeDataWithDbCodecs } from './utils';

export { requireCockroachConnectionString };

declare module 'vitest' {
	interface TestContext {
		cockroach: {
			db: CockroachDatabase<any>;
		};
	}
}

let getSharedDb: () => CockroachDatabase<any>;

const test = base.extend<{ cockroach: { db: CockroachDatabase<any> } }>({
	cockroach: [
		// oxlint-disable-next-line no-empty-pattern
		async ({}, use) => {
			await use({ db: getSharedDb() });
		},
		{ scope: 'test' },
	],
});

export const usersTable = cockroachTable('users', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	verified: bool('verified').notNull().default(false),
	jsonb: jsonb('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { withTimezone: true })
		.notNull()
		.defaultNow(),
});

const usersOnUpdate = cockroachTable('users_on_update', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	updateCounter: int4('update_counter')
		.default(sql`1`)
		.$onUpdateFn(() => sql`update_counter + 1`),
	updatedAt: timestamp('updated_at', { mode: 'date', precision: 3 }).$onUpdate(
		() => new Date(),
	),
	alwaysNull: text('always_null')
		.$type<string | null>()
		.$onUpdate(() => null),
	// uppercaseName: text('uppercase_name').$onUpdateFn(() => sql`upper("name")`),
});

const citiesTable = cockroachTable('cities', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	state: char('state', { length: 2 }),
});

const cities2Table = cockroachTable('cities', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
});

const users2Table = cockroachTable('users2', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	cityId: int4('city_id').references(() => citiesTable.id),
});

const coursesTable = cockroachTable('courses', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	categoryId: int4('category_id').references(() => courseCategoriesTable.id),
});

const courseCategoriesTable = cockroachTable('course_categories', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
});

const orders = cockroachTable('orders', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	region: text('region').notNull(),
	product: text('product')
		.notNull()
		.$default(() => 'random_string'),
	amount: int4('amount').notNull(),
	quantity: int4('quantity').notNull(),
});

const network = cockroachTable('network_table', {
	inet: inet('inet').notNull(),
});

const salEmp = cockroachTable('sal_emp', {
	name: text('name'),
	payByQuarter: int4('pay_by_quarter').array(),
});

export const usersMigratorTable = cockroachTable('users12', {
	id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
	name: text('name').notNull(),
	email: text('email').notNull(),
});

// To test aggregate functions
const aggregateTable = cockroachTable('aggregate_table', {
	id: int4('id').notNull().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	a: int4('a'),
	b: int4('b'),
	c: int4('c'),
	nullOnly: int4('null_only'),
});

// To test another schema and multischema
export const mySchema = cockroachSchema('mySchema');

/** Tables and views of jit mapper variants: same names in another schema keep selections' keys identical, without collisions */
const mappersTable = (jit: boolean): CockroachTableFn<string | undefined> => jit ? mySchema.table : cockroachTable;
const mappersView = (jit: boolean): CockroachViewFn<string | undefined> => jit ? mySchema.view : cockroachView;

export const usersMySchemaTable = mySchema.table('users', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	verified: bool('verified').notNull().default(false),
	jsonb: jsonb('jsonb').$type<string[]>(),
	createdAt: timestamp('created_at', { withTimezone: true })
		.notNull()
		.defaultNow(),
});

const citiesMySchemaTable = mySchema.table('cities', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	state: char('state', { length: 2 }),
});

const users2MySchemaTable = mySchema.table('users2', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	name: text('name').notNull(),
	cityId: int4('city_id').references(() => citiesTable.id),
});

const jsonTestTable = cockroachTable('jsontest', {
	id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
	jsonb: jsonb('jsonb').$type<{ string: string; number: number }>(),
});

const dnStaff = cockroachTable('dn_staff', { userId: int4('user_id').primaryKey() });
const dnPeople = cockroachTable('dn_people', {
	id: int4('id').primaryKey(),
	name: text('name').notNull(),
	nick: text('nick'),
});
const dnTicket = cockroachTable('dn_ticket', { id: int4('id').primaryKey(), staffId: int4('staff_id') });
const dnVStaff = cockroachTable('dn_vstaff', { id: int4('id').primaryKey(), deptId: int4('dept_id') });
const dnDept = cockroachTable('dn_dept', { id: int4('id').primaryKey(), name: text('name').notNull() });
const dnEmp = cockroachTable('dn_emp', { id: int4('id').primaryKey(), staffId: int4('staff_id') });
const dnStaffView = cockroachView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

async function runDeepNullification(db: CockroachDatabase<any>) {
	await db.execute(sql`create table ${dnStaff} (user_id int4 primary key)`);
	await db.execute(sql`create table ${dnPeople} (id int4 primary key, name text not null, nick text)`);
	await db.execute(sql`create table ${dnTicket} (id int4 primary key, staff_id int4)`);
	await db.execute(sql`create table ${dnVStaff} (id int4 primary key, dept_id int4)`);
	await db.execute(sql`create table ${dnDept} (id int4 primary key, name text not null)`);
	await db.execute(sql`create table ${dnEmp} (id int4 primary key, staff_id int4)`);
	await db.execute(sql`create view ${dnStaffView} as ${getViewConfig(dnStaffView).query}`);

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

export function tests(getDb: () => CockroachDatabase<any>) {
	getSharedDb = getDb;

	describe('common', () => {
		// Rebuilding this fixture before every test cost ~0.5 s of the test's ~0.6 s: on CockroachDB each DDL statement
		// is a schema change job. Most tests leave it as it was, so between tests only its rows are deleted and its
		// identity sequences restarted, after dropping whatever a test added (tables, views, sequences, types,
		// schemas). A test that changed a fixture table itself (an index, a column, a foreign key to it) bumps that
		// table's descriptor version (or, dropped and created again, its id), and the next test rebuilds the fixture from
		// scratch.
		let fixture: { objects: Map<string, string>; schemas: string[]; sequences: string[] } | undefined;

		// The fixture's tables, in creation order: a table comes after those it references.
		const fixtureTables: { name: string; references: string[]; create: SQL }[] = [
			{
				name: 'public.users',
				references: [],
				create: sql`
					create table users (
						id int4 primary key generated by default as identity,
						name text not null,
						verified bool not null default false,
						jsonb jsonb,
						created_at timestamptz not null default now()
					)
				`,
			},
			{
				name: 'public.cities',
				references: [],
				create: sql`
					create table cities (
						id int4 primary key generated by default as identity,
						name text not null,
						state char(2)
					)
				`,
			},
			{
				name: 'public.users2',
				references: ['public.cities'],
				create: sql`
					create table users2 (
						id int4 primary key generated by default as identity,
						name text not null,
						city_id int4 references cities(id)
					)
				`,
			},
			{
				name: 'public.course_categories',
				references: [],
				create: sql`
					create table course_categories (
						id int4 primary key generated by default as identity,
						name text not null
					)
				`,
			},
			{
				name: 'public.courses',
				references: ['public.course_categories'],
				create: sql`
					create table courses (
						id int4 primary key generated by default as identity,
						name text not null,
						category_id int4 references course_categories(id)
					)
				`,
			},
			{
				name: 'public.orders',
				references: [],
				create: sql`
					create table orders (
						id int4 primary key generated by default as identity,
						region text not null,
						product text not null,
						amount int4 not null,
						quantity int4 not null
					)
				`,
			},
			{
				name: 'public.network_table',
				references: [],
				create: sql`
					create table network_table (
						inet inet not null
					)
				`,
			},
			{
				name: 'public.sal_emp',
				references: [],
				create: sql`
					create table sal_emp (
						name text not null,
						pay_by_quarter int4[] not null
					)
				`,
			},
			{
				name: '"mySchema".users',
				references: [],
				create: sql`
					create table ${usersMySchemaTable} (
						id int4 primary key generated by default as identity,
						name text not null,
						verified bool not null default false,
						jsonb jsonb,
						created_at timestamptz not null default now()
					)
				`,
			},
			{
				name: '"mySchema".cities',
				references: [],
				create: sql`
					create table ${citiesMySchemaTable} (
						id int4 primary key generated by default as identity,
						name text not null,
						state char(2)
					)
				`,
			},
			{
				name: '"mySchema".users2',
				references: ['"mySchema".cities'],
				create: sql`
					create table ${users2MySchemaTable} (
						id int4 primary key generated by default as identity,
						name text not null,
						city_id int4 references "mySchema".cities(id)
					)
				`,
			},
			{
				name: 'public.jsontest',
				references: [],
				create: sql`
					create table jsontest (
						id int4 primary key generated by default as identity,
						json json,
						jsonb jsonb
					)
				`,
			},
		];

		/** 'public.users' or '"mySchema".users' as descriptors() keys it: '"public"."users"'. */
		const descriptorKey = (name: string) => name.split('.').map((part) => `"${part.replaceAll('"', '')}"`).join('.');

		const descriptors = async (db: CockroachDatabase<any>) => {
			const rows = await db.execute<{ schema_name: string; name: string; table_id: string; version: string }>(
				sql`select schema_name, name, table_id, version from crdb_internal.tables where database_name = current_database() and drop_time is null`,
				'objects',
			);
			// The id as well: a table a test dropped and created again under the same name starts again at version 1.
			return new Map(rows.map((r) => [`"${r.schema_name}"."${r.name}"`, `${r.table_id}:${r.version}`]));
		};
		const userSchemas = async (db: CockroachDatabase<any>) =>
			(await db.execute<{ schema_name: string }>(sql`select schema_name from [show schemas]`, 'objects'))
				.map((r) => r.schema_name)
				.filter((name) => !['crdb_internal', 'pg_extension', 'pg_catalog', 'information_schema'].includes(name));

		const snapshot = async (db: CockroachDatabase<any>) => {
			const sequences = await db.execute<{ schema_name: string; table_name: string }>(
				sql`select schema_name, table_name from [show tables] where type = 'sequence'`,
				'objects',
			);
			fixture = {
				objects: await descriptors(db),
				schemas: await userSchemas(db),
				sequences: sequences.map((r) => `"${r.schema_name}"."${r.table_name}"`),
			};
		};

		const createFixture = async (db: CockroachDatabase<any>) => {
			await db.execute(sql`drop database defaultdb;`);
			await db.execute(sql`create database defaultdb;`);
			await db.execute(sql`create schema if not exists custom_migrations`);
			await db.execute(sql`create schema ${mySchema}`);
			for (const table of fixtureTables) await db.execute(table.create);
			await snapshot(db);
		};

		/** Puts the fixture back as it was created; false when only rebuilding it can. */
		const resetFixture = async (db: CockroachDatabase<any>) => {
			if (!fixture) return false;
			const { objects, schemas } = fixture;

			const currentSchemas = await userSchemas(db);
			if (!schemas.every((schema) => currentSchemas.includes(schema))) return false; // a test dropped one
			for (const schema of currentSchemas) {
				if (!schemas.includes(schema)) await db.execute(sql.raw(`drop schema "${schema}" cascade`));
			}
			let current = await descriptors(db);
			const added = [...current.keys()].filter((name) => !objects.has(name));
			if (added.length) {
				const kinds = await db.execute<{ schema_name: string; table_name: string; type: string }>(
					sql`select schema_name, table_name, type from [show tables]`,
					'objects',
				);
				const kindOf = new Map(kinds.map((r) => [`"${r.schema_name}"."${r.table_name}"`, r.type]));
				// Views first, as they depend on tables; sequences last, as columns may use them.
				const order = ['materialized view', 'view', 'table', 'sequence'];
				added.sort((a, b) => order.indexOf(kindOf.get(a) ?? 'table') - order.indexOf(kindOf.get(b) ?? 'table'));
				for (const name of added) {
					const kind = kindOf.get(name);
					if (!kind) continue; // already gone with something dropped before it
					await db.execute(sql.raw(`drop ${kind} if exists ${name} cascade`));
				}
				current = await descriptors(db);
			}
			// A fixture table a test changed (or dropped, or that a view it added referenced) is created again, with
			// the tables that reference it.
			const changed = new Set(
				fixtureTables.filter((t) => current.get(descriptorKey(t.name)) !== objects.get(descriptorKey(t.name)))
					.map((t) => t.name),
			);
			for (const table of fixtureTables) {
				if (table.references.some((name) => changed.has(name))) changed.add(table.name);
			}
			if (changed.size) {
				const affected = fixtureTables.filter((t) => changed.has(t.name));
				for (const table of [...affected].reverse()) {
					await db.execute(sql.raw(`drop table if exists ${table.name} cascade`));
				}
				for (const table of affected) await db.execute(table.create);
				await snapshot(db);
			}
			const types = await db.execute<{ schema: string; name: string }>(
				sql`select schema, name from [show types]`,
				'objects',
			);
			for (const type of types) await db.execute(sql.raw(`drop type "${type.schema}"."${type.name}"`));

			// One round trip: the statements take no parameters, so they go as one simple query.
			await db.execute(sql.raw([
				...[...fixtureTables].reverse().map((table) => `delete from ${table.name}`),
				...fixture.sequences.map((sequence) => `select setval('${sequence}', 1, false)`),
			].join(';\n')));
			return true;
		};

		beforeEach(async ({ cockroach: { db } }) => {
			if (!(await resetFixture(db))) await createFixture(db);
		});

		async function setupSetOperationTest(
			db: CockroachDatabase<CockroachQueryResultHKT>,
		) {
			await db.execute(sql`drop table if exists users2`);
			await db.execute(sql`drop table if exists cities`);
			await db.execute(
				sql`
					create table cities (
						id int4 primary key generated by default as identity,
						name text not null
					)
				`,
			);
			await db.execute(
				sql`
					create table users2 (
						id int4 primary key generated by default as identity,
						name text not null,
						city_id int4 references cities(id)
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

		async function setupAggregateFunctionsTest(
			db: CockroachDatabase<CockroachQueryResultHKT>,
		) {
			await db.execute(sql`drop table if exists "aggregate_table"`);
			await db.execute(
				sql`
					create table "aggregate_table" (
						"id" int4 not null generated by default as identity,
						"name" text not null,
						"a" int4,
						"b" int4,
						"c" int4,
						"null_only" int4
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
			const cities1Table = cockroachTable(
				'cities1',
				{
					id: int4('id').primaryKey(),
					name: text('name').notNull(),
					state: char('state', { length: 2 }),
				},
				(t) => [
					unique('custom_name').on(t.name, t.state),
					unique('custom_name1').on(t.name, t.state),
				],
			);

			const tableConfig = getTableConfig(cities1Table);

			expect(tableConfig.uniqueConstraints).toHaveLength(2);

			expect(tableConfig.uniqueConstraints[0]?.name).toBe('custom_name');
			expect(
				tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name),
			).toEqual(['name', 'state']);

			expect(tableConfig.uniqueConstraints[1]?.name).toBe('custom_name1');
			expect(
				tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name),
			).toEqual(['name', 'state']);
		});

		test('table configs: unique in column', async () => {
			const cities1Table = cockroachTable('cities1', {
				id: int4('id').primaryKey(),
				name: text('name').notNull().unique(),
				state: char('state', { length: 2 }).unique('custom'),
				field: char('field', { length: 2 }).unique('custom_field'),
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
			expect(columnField?.uniqueType).toBe(undefined);
		});

		test('table config: foreign keys name', async () => {
			const table = cockroachTable(
				'cities',
				{
					id: int4('id'),
					name: text('name').notNull(),
					state: text('state'),
				},
				(t) => [
					foreignKey({
						foreignColumns: [t.id],
						columns: [t.id],
						name: 'custom_fk',
					}),
				],
			);

			const tableConfig = getTableConfig(table);

			expect(tableConfig.foreignKeys).toHaveLength(1);
			expect(tableConfig.foreignKeys[0]!.getName()).toBe('custom_fk');
		});

		test('table config: primary keys name', async () => {
			const table = cockroachTable(
				'cities',
				{
					id: int4('id'),
					name: text('name').notNull(),
					state: text('state'),
				},
				(t) => [primaryKey({ columns: [t.id, t.name], name: 'custom_pk' })],
			);

			const tableConfig = getTableConfig(table);

			expect(tableConfig.primaryKeys).toHaveLength(1);
			expect(tableConfig.primaryKeys[0]!.getName()).toBe('custom_pk');
		});

		test('select all fields', async ({ cockroach: { db } }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' });
			const result = await db.select().from(usersTable);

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

		test('select sql', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db
				.select({
					name: sql`upper(${usersTable.name})`,
				})
				.from(usersTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('select typed sql', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });

			const users = await db
				.select({
					name: sql<string>`upper(${usersTable.name})`,
				})
				.from(usersTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('select with empty array in inArray', async ({ cockroach: { db } }) => {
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

		test('select with empty array in notInArray', async ({ cockroach: { db } }) => {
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
		test.concurrent('.where with isNull in it', async ({ cockroach: { db } }) => {
			const table = cockroachTable('table_where_is_null', {
				col1: boolean(),
				col2: text(),
			});

			await db.execute(sql`drop table if exists table_where_is_null;`);
			await db.execute(
				sql`create table table_where_is_null (col1 boolean, col2 text);`,
			);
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

		test('$default function', async ({ cockroach: { db } }) => {
			const insertedOrder = await db
				.insert(orders)
				.values({ id: 1, region: 'Ukraine', amount: 1, quantity: 1 })
				.returning();
			const selectedOrder = await db.select().from(orders);

			expect(insertedOrder).toEqual([
				{
					id: 1,
					amount: 1,
					quantity: 1,
					region: 'Ukraine',
					product: 'random_string',
				},
			]);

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

		test('select distinct', async ({ cockroach: { db } }) => {
			const usersDistinctTable = cockroachTable('users_distinct', {
				id: int4('id').notNull(),
				name: text('name').notNull(),
				age: int4('age').notNull(),
			});

			await db.execute(sql`drop table if exists ${usersDistinctTable}`);
			await db.execute(
				sql`create table ${usersDistinctTable} (id int4, name text, age int4)`,
			);

			await db.insert(usersDistinctTable).values([
				{ id: 1, name: 'John', age: 24 },
				{ id: 1, name: 'John', age: 24 },
				{ id: 2, name: 'John', age: 25 },
				{ id: 1, name: 'Jane', age: 24 },
				{ id: 1, name: 'Jane', age: 26 },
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
			const users4 = await db
				.selectDistinctOn([usersDistinctTable.id, usersDistinctTable.age])
				.from(usersDistinctTable)
				.orderBy(usersDistinctTable.id, usersDistinctTable.age);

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

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		test('select distinct ordered by cast columns', async ({ cockroach: { db } }) => {
			const table = cockroachTable('distinct_cast_order', {
				id: int4('id').notNull(),
				createdAt: timestamp('created_at', { mode: 'date', precision: 3 }).notNull(),
				amount: decimal('amount', { mode: 'number' }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id int4 not null, created_at timestamp(3) not null, amount decimal not null)`,
			);

			await db.insert(table).values([
				{ id: 1, createdAt: new Date('2026-10-01T12:00:00.000Z'), amount: 9 },
				{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
				{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
				{ id: 3, createdAt: new Date('2026-10-03T12:00:00.000Z'), amount: 10 },
			]);

			const byDate = await db
				.selectDistinct({ id: table.id, createdAt: table.createdAt, amount: table.amount })
				.from(table)
				.orderBy(desc(table.createdAt));
			const byAmount = await db
				.selectDistinct({ id: table.id, amount: table.amount })
				.from(table)
				.orderBy(desc(table.amount));

			expect(byDate).toEqual([
				{ id: 3, createdAt: new Date('2026-10-03T12:00:00.000Z'), amount: 10 },
				{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
				{ id: 1, createdAt: new Date('2026-10-01T12:00:00.000Z'), amount: 9 },
			]);
			expect(byAmount).toEqual([
				{ id: 2, amount: 100 },
				{ id: 3, amount: 10 },
				{ id: 1, amount: 9 },
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		test('order by aliased cast columns', async ({ cockroach: { db } }) => {
			const table = cockroachTable('alias_cast_order', {
				id: int4('id').notNull(),
				amount: decimal('amount', { mode: 'number' }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(sql`create table ${table} (id int4 not null, amount decimal not null)`);

			await db.insert(table).values([
				{ id: 1, amount: 9 },
				{ id: 2, amount: 100 },
				{ id: 3, amount: 10 },
			]);

			const amountAlias = table.amount.as('amount_alias');
			const amountSql = sql<number>`${table.amount}`.mapWith(table.amount).as('amount_sql');

			const byColumnAlias = await db.select({ id: table.id, amount: amountAlias }).from(table).orderBy(
				desc(amountAlias),
			);
			const bySqlAlias = await db.select({ id: table.id, amount: amountSql }).from(table).orderBy(desc(amountSql));
			const byDistinctAlias = await db
				.selectDistinct({ id: table.id, amount: amountAlias })
				.from(table)
				.orderBy(desc(amountAlias));

			const expected = [
				{ id: 2, amount: 100 },
				{ id: 3, amount: 10 },
				{ id: 1, amount: 9 },
			];
			expect(byColumnAlias).toEqual(expected);
			expect(bySqlAlias).toEqual(expected);
			expect(byDistinctAlias).toEqual(expected);
		});

		test('insert returning sql', async ({ cockroach: { db } }) => {
			const users = await db
				.insert(usersTable)
				.values({ name: 'John' })
				.returning({
					name: sql`upper(${usersTable.name})`,
				});

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('delete returning sql', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning({
					name: sql`upper(${usersTable.name})`,
				});

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('update returning sql', async ({ cockroach: { db } }) => {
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

		test('update with returning all fields', async ({ cockroach: { db } }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' });
			const users = await db
				.update(usersTable)
				.set({ name: 'Jane' })
				.where(eq(usersTable.name, 'John'))
				.returning();

			expect(users[0]!.createdAt).toBeInstanceOf(Date);
			expectRecentTime(users[0]!.createdAt, now);
			expect(users).toEqual([
				{
					id: 1,
					name: 'Jane',
					verified: false,
					jsonb: null,
					createdAt: users[0]!.createdAt,
				},
			]);
		});

		test('update with returning partial', async ({ cockroach: { db } }) => {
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

		test('delete with returning all fields', async ({ cockroach: { db } }) => {
			const now = Date.now();

			await db.insert(usersTable).values({ name: 'John' });
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning();

			expect(users[0]!.createdAt).toBeInstanceOf(Date);
			expectRecentTime(users[0]!.createdAt, now);
			expect(users).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: users[0]!.createdAt,
				},
			]);
		});

		test('delete with returning partial', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db
				.delete(usersTable)
				.where(eq(usersTable.name, 'John'))
				.returning({
					id: usersTable.id,
					name: usersTable.name,
				});

			expect(users).toEqual([{ id: 1, name: 'John' }]);
		});

		test('insert + select', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const result = await db.select().from(usersTable);
			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);

			await db.insert(usersTable).values({ name: 'Jane' });
			const result2 = await db.select().from(usersTable);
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

		test('json insert', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] });
			const result = await db
				.select({
					id: usersTable.id,
					name: usersTable.name,
					jsonb: usersTable.jsonb,
				})
				.from(usersTable);

			expect(result).toEqual([{ id: 1, name: 'John', jsonb: ['foo', 'bar'] }]);
		});

		test('char insert', async ({ cockroach: { db } }) => {
			await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
			const result = await db
				.select({
					id: citiesTable.id,
					name: citiesTable.name,
					state: citiesTable.state,
				})
				.from(citiesTable);

			expect(result).toEqual([{ id: 1, name: 'Austin', state: 'TX' }]);
		});

		test('char update', async ({ cockroach: { db } }) => {
			await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
			await db
				.update(citiesTable)
				.set({ name: 'Atlanta', state: 'GA' })
				.where(eq(citiesTable.id, 1));
			const result = await db
				.select({
					id: citiesTable.id,
					name: citiesTable.name,
					state: citiesTable.state,
				})
				.from(citiesTable);

			expect(result).toEqual([{ id: 1, name: 'Atlanta', state: 'GA' }]);
		});

		test('char delete', async ({ cockroach: { db } }) => {
			await db.insert(citiesTable).values({ name: 'Austin', state: 'TX' });
			await db.delete(citiesTable).where(eq(citiesTable.state, 'TX'));
			const result = await db
				.select({
					id: citiesTable.id,
					name: citiesTable.name,
					state: citiesTable.state,
				})
				.from(citiesTable);

			expect(result).toEqual([]);
		});

		test('insert with overridden default values', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John', verified: true });
			const result = await db.select().from(usersTable);

			expect(result).toEqual([
				{
					id: 1,
					name: 'John',
					verified: true,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test('insert with explicit column list', async ({ cockroach: { db } }) => {
			const table = cockroachTable('column_selection', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				verified: bool('verified').notNull().default(false),
				note: text('note'),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id int4 primary key generated by default as identity, name text not null, verified bool not null default false, note text)`,
			);

			try {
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
			} finally {
				await db.execute(sql`drop table if exists ${table}`);
			}
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test('insert with explicit column list - select', async ({ cockroach: { db } }) => {
			const src = cockroachTable('column_selection_select_src', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});
			const dst = cockroachTable('column_selection_select_dst', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				verified: bool('verified').notNull().default(false),
			});

			await db.execute(sql`drop table if exists ${src}`);
			await db.execute(sql`drop table if exists ${dst}`);
			await db.execute(sql`create table ${src} (id int4 primary key, name text not null)`);
			await db.execute(
				sql`create table ${dst} (id int4 primary key generated by default as identity, name text not null, verified bool not null default false)`,
			);

			try {
				await db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

				await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id));

				const result = await db.select().from(dst).orderBy(dst.id);
				expect(result).toEqual([
					{ id: 1, name: 'John', verified: false },
					{ id: 2, name: 'Jane', verified: false },
				]);
			} finally {
				await db.execute(sql`drop table if exists ${src}`);
				await db.execute(sql`drop table if exists ${dst}`);
			}
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		test('insert with explicit column list - on conflict', async ({ cockroach: { db } }) => {
			const table = cockroachTable('column_selection_conflict', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				note: text('note'),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(sql`create table ${table} (id int4 primary key, name text not null, note text)`);

			try {
				await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' });
				await db
					.insert(table, 'id', 'name')
					.values({ id: 1, name: 'Jane' })
					.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' } });

				const result = await db.select().from(table);
				expect(result).toEqual([{ id: 1, name: 'Updated', note: null }]);
			} finally {
				await db.execute(sql`drop table if exists ${table}`);
			}
		});

		test('insert many', async ({ cockroach: { db } }) => {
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

		test('insert many with returning', async ({ cockroach: { db } }) => {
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

		test('select with group by as field', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.name);

			expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
		});

		test('select with exists', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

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
				);

			expect(result).toEqual([{ name: 'John' }]);
		});

		test('select with group by as sql', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(sql`${usersTable.name}`);

			expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
		});

		test('select with group by as sql + column', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(sql`${usersTable.name}`, usersTable.id);

			expect(result).toEqual([
				{ name: 'John' },
				{ name: 'Jane' },
				{ name: 'Jane' },
			]);
		});

		test('select with group by as column + sql', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.id, sql`${usersTable.name}`);

			expect(result).toEqual([
				{ name: 'John' },
				{ name: 'Jane' },
				{ name: 'Jane' },
			]);
		});

		test('select with group by complex query', async ({ cockroach: { db } }) => {
			await db
				.insert(usersTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersTable.name })
				.from(usersTable)
				.groupBy(usersTable.id, sql`${usersTable.name}`)
				.orderBy(asc(usersTable.name))
				.limit(1);

			expect(result).toEqual([{ name: 'Jane' }]);
		});

		test('build query', async ({ cockroach: { db } }) => {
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

		test('insert sql', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: sql`${'John'}` });
			const result = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable);
			expect(result).toEqual([{ id: 1, name: 'John' }]);
		});

		test('partial join with alias', async ({ cockroach: { db } }) => {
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

		test('full join with alias', async ({ cockroach: { db } }) => {
			const cockroachTable = cockroachTableCreator(
				(name) => `prefixed_${name}`,
			);

			const users = cockroachTable('users', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 primary key, name text not null)`,
			);

			try {
				const customers = alias(users, 'customer');

				await db.insert(users).values([
					{ id: 10, name: 'Ivan' },
					{ id: 11, name: 'Hans' },
				]);
				const result = await db
					.select()
					.from(users)
					.leftJoin(customers, eq(customers.id, 11))
					.where(eq(users.id, 10));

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
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('select from alias', async ({ cockroach: { db } }) => {
			const cockroachTable = cockroachTableCreator(
				(name) => `prefixed_${name}`,
			);

			const users = cockroachTable('users', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 primary key, name text not null)`,
			);

			try {
				const user = alias(users, 'user');
				const customers = alias(users, 'customer');

				await db.insert(users).values([
					{ id: 10, name: 'Ivan' },
					{ id: 11, name: 'Hans' },
				]);
				const result = await db
					.select()
					.from(user)
					.leftJoin(customers, eq(customers.id, 11))
					.where(eq(user.id, 10));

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
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('insert with spaces', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: sql`'Jo   h     n'` });
			const result = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable);

			expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
		});

		test('prepared statement', async ({ cockroach: { db } }) => {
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

		test('nameless prepared statement', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const statement = db
				.select({
					id: usersTable.id,
					name: usersTable.name,
				})
				.from(usersTable)
				.prepare();
			const result1 = await statement.execute();
			const result2 = await statement.execute();

			expect(result1).toEqual([{ id: 1, name: 'John' }]);
			expect(result2).toEqual([{ id: 1, name: 'John' }]);
		});

		test('insert: placeholders on columns with encoder', async ({ cockroach: { db } }) => {
			const statement = db
				.insert(usersTable)
				.values({
					name: 'John',
					jsonb: sql.placeholder('jsonb'),
				})
				.prepare('encoder_statement');

			await statement.execute({ jsonb: ['foo', 'bar'] });

			const result = await db
				.select({
					id: usersTable.id,
					jsonb: usersTable.jsonb,
				})
				.from(usersTable);

			expect(result).toEqual([{ id: 1, jsonb: ['foo', 'bar'] }]);
		});

		test('prepared statement reuse', async ({ cockroach: { db } }) => {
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

		test('prepared statement with placeholder in .where', async ({ cockroach: { db } }) => {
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

		test('prepared statement with placeholder in .limit', async ({ cockroach: { db } }) => {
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

		test('prepared statement with placeholder in .offset', async ({ cockroach: { db } }) => {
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

		test('prepared statement built using $dynamic', async ({ cockroach: { db } }) => {
			function withLimitOffset(qb: any) {
				return qb
					.limit(sql.placeholder('limit'))
					.offset(sql.placeholder('offset'));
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

		test('Query check: Insert all defaults in 1 row', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').default('Dan'),
				state: text('state'),
			});

			const query = db.insert(users).values({}).toSQL();

			expect(query).toEqual({
				sql: 'insert into "users" ("id", "name", "state") values (default, default, default)',
				params: [],
			});
		});

		test('Query check: Insert all defaults in multiple rows', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').default('Dan'),
				state: text('state').default('UA'),
			});

			const query = db.insert(users).values([{}, {}]).toSQL();

			expect(query).toEqual({
				sql:
					'insert into "users" ("id", "name", "state") values (default, default, default), (default, default, default)',
				params: [],
			});
		});

		test('Insert all defaults in 1 row', async ({ cockroach: { db } }) => {
			const users = cockroachTable('empty_insert_single', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').default('Dan'),
				state: text('state'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 primary key generated by default as identity, name text default 'Dan', state text)`,
			);

			await db.insert(users).values({});

			const res = await db.select().from(users);

			expect(res).toEqual([{ id: 1, name: 'Dan', state: null }]);
		});

		test('Insert all defaults in multiple rows', async ({ cockroach: { db } }) => {
			const users = cockroachTable('empty_insert_multiple', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').default('Dan'),
				state: text('state'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 primary key generated by default as identity, name text default 'Dan', state text)`,
			);

			await db.insert(users).values([{}, {}]);

			const res = await db.select().from(users);

			expect(res).toEqual([
				{ id: 1, name: 'Dan', state: null },
				{ id: 2, name: 'Dan', state: null },
			]);
		});

		test('build query insert with onConflict do update', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoUpdate({ target: usersTable.id, set: { name: 'John1' } })
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do update set "name" = $3',
				params: ['John', '["foo","bar"]', 'John1'],
			});
		});

		test('build query insert with onConflict do update / multiple columns', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoUpdate({
					target: [usersTable.id, usersTable.name],
					set: { name: 'John1' },
				})
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id","name") do update set "name" = $3',
				params: ['John', '["foo","bar"]', 'John1'],
			});
		});

		test('build query insert with onConflict do nothing', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoNothing()
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict do nothing',
				params: ['John', '["foo","bar"]'],
			});
		});

		test('build query insert with onConflict do nothing + target', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoNothing({ target: usersTable.id })
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do nothing',
				params: ['John', '["foo","bar"]'],
			});
		});

		test('insert with onConflict do update', async ({ cockroach: { db } }) => {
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

		test('insert with onConflict do nothing', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });

			await db
				.insert(usersTable)
				.values({ id: 1, name: 'John' })
				.onConflictDoNothing();

			const res = await db
				.select({ id: usersTable.id, name: usersTable.name })
				.from(usersTable)
				.where(eq(usersTable.id, 1));

			expect(res).toEqual([{ id: 1, name: 'John' }]);
		});

		test('insert with onConflict do nothing + target', async ({ cockroach: { db } }) => {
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

		test('insert with onConflict do nothing + composite target', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_nothing_composite', {
				a: int4('a').notNull(),
				b: int4('b').notNull(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (a integer not null, b integer not null, name text not null, primary key (a, b))`,
			);

			await db.insert(table).values({ a: 1, b: 1, name: 'John' });

			await db.insert(table).values([{ a: 1, b: 1, name: 'Jane' }, { a: 1, b: 2, name: 'Jane' }]).onConflictDoNothing({
				target: [table.a, table.b],
			});

			expect(await db.select().from(table).orderBy(table.b)).toEqual([
				{ a: 1, b: 1, name: 'John' },
				{ a: 1, b: 2, name: 'Jane' },
			]);
		});

		test('insert with onConflict do nothing + target + where', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_nothing_where', {
				id: int4('id').primaryKey(),
				email: text('email').notNull(),
				note: text('note'),
				deletedAt: int4('deleted_at'),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, email text not null, note text, deleted_at integer)`,
			);
			await db.execute(
				sql`create unique index ${
					sql.identifier(`${getTableName(table)}_email_idx`)
				} on ${table} (email) where deleted_at is null`,
			);

			await db.insert(table).values({ id: 1, email: 'john@example.com', deletedAt: 1 });
			await db.insert(table).values({ id: 2, email: 'john@example.com' });

			await db.insert(table).values({ id: 3, email: 'john@example.com' }).onConflictDoNothing({
				target: table.email,
				where: isNull(table.deletedAt),
			});

			expect(await db.select({ id: table.id }).from(table).orderBy(table.id)).toEqual([{ id: 1 }, { id: 2 }]);
		});

		test('insert with onConflict do update + composite target', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_update_composite', {
				a: int4('a').notNull(),
				b: int4('b').notNull(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (a integer not null, b integer not null, name text not null, primary key (a, b))`,
			);

			await db.insert(table).values({ a: 1, b: 1, name: 'John' });

			await db.insert(table).values({ a: 1, b: 1, name: 'Jane' }).onConflictDoUpdate({
				target: [table.a, table.b],
				set: { name: 'Updated' },
			});

			expect(await db.select().from(table)).toEqual([{ a: 1, b: 1, name: 'Updated' }]);
		});

		test('insert with onConflict do update + targetWhere', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_target_where', {
				id: int4('id').primaryKey(),
				email: text('email').notNull(),
				note: text('note'),
				deletedAt: int4('deleted_at'),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, email text not null, note text, deleted_at integer)`,
			);
			await db.execute(
				sql`create unique index ${
					sql.identifier(`${getTableName(table)}_email_idx`)
				} on ${table} (email) where deleted_at is null`,
			);

			await db.insert(table).values({ id: 1, email: 'john@example.com', deletedAt: 1 });
			await db.insert(table).values({ id: 2, email: 'john@example.com' });

			await db.insert(table).values({ id: 3, email: 'john@example.com' }).onConflictDoUpdate({
				target: table.email,
				targetWhere: isNull(table.deletedAt),
				set: { note: 'Updated' },
			});

			expect(await db.select({ id: table.id, note: table.note }).from(table).orderBy(table.id)).toEqual([
				{ id: 1, note: null },
				{ id: 2, note: 'Updated' },
			]);
		});

		test('insert with onConflict do update + setWhere', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_set_where', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				version: int4('version').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, name text not null, version integer not null)`,
			);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]);

			await db.insert(table).values([{ id: 1, name: 'John1', version: 3 }, { id: 2, name: 'Jane1', version: 3 }])
				.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' }, setWhere: eq(table.version, 1) });

			expect(await db.select().from(table).orderBy(table.id)).toEqual([
				{ id: 1, name: 'Updated', version: 1 },
				{ id: 2, name: 'Jane', version: 2 },
			]);
		});

		test('insert with onConflict do update + where', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_where', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				version: int4('version').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, name text not null, version integer not null)`,
			);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]);

			await db.insert(table).values([{ id: 1, name: 'John1', version: 3 }, { id: 2, name: 'Jane1', version: 3 }])
				.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' }, where: eq(table.version, 1) });

			expect(await db.select().from(table).orderBy(table.id)).toEqual([
				{ id: 1, name: 'Updated', version: 1 },
				{ id: 2, name: 'Jane', version: 2 },
			]);
		});

		test('insert with onConflict do update + where and targetWhere/setWhere throws', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_throws', { id: int4('id').primaryKey(), name: text('name').notNull() });
			const message = 'You cannot use both "where" and "targetWhere"/"setWhere" at the same time';
			const insert = () => db.insert(table).values({ id: 1, name: 'John' });
			const where = eq(table.id, 1);

			expect(() => insert().onConflictDoUpdate({ target: table.id, set: { name: 'Jane' }, where, targetWhere: where }))
				.toThrowError(message);
			expect(() => insert().onConflictDoUpdate({ target: table.id, set: { name: 'Jane' }, where, setWhere: where }))
				.toThrowError(message);
		});

		test('insert with onConflict returning', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_returning', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				version: int4('version').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, name text not null, version integer not null)`,
			);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]);

			expect(await db.insert(table).values({ id: 1, name: 'Skipped', version: 3 }).onConflictDoNothing().returning())
				.toEqual([]);
			expect(
				await db.insert(table).values({ id: 1, name: 'Updated', version: 3 }).onConflictDoUpdate({
					target: table.id,
					set: { name: 'Updated' },
				}).returning({ id: table.id, name: table.name }),
			).toEqual([{ id: 1, name: 'Updated' }]);
			expect(
				await db.insert(table).values({ id: 2, name: 'Filtered', version: 3 }).onConflictDoUpdate({
					target: table.id,
					set: { name: 'Filtered' },
					setWhere: eq(table.version, 1),
				}).returning(),
			).toEqual([]);
			expect(
				await db.insert(table).values({ id: 3, name: 'Inserted', version: 3 }).onConflictDoNothing().returning({
					id: table.id,
				}),
			).toEqual([{ id: 3 }]);
		});

		test('insert with onConflict do update + excluded', async ({ cockroach: { db } }) => {
			const table = cockroachTable('on_conflict_excluded', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				version: int4('version').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(
				sql`create table ${table} (id integer primary key, name text not null, version integer not null)`,
			);

			await db.insert(table).values([{ id: 1, name: 'John', version: 1 }, { id: 2, name: 'Jane', version: 2 }]);

			await db.insert(table).values([{ id: 1, name: 'John1', version: 3 }, { id: 3, name: 'Bruce', version: 3 }])
				.onConflictDoUpdate({ target: table.id, set: { name: sql`excluded.${sql.identifier(table.name.name)}` } });

			expect(await db.select().from(table).orderBy(table.id)).toEqual([
				{ id: 1, name: 'John1', version: 1 },
				{ id: 2, name: 'Jane', version: 2 },
				{ id: 3, name: 'Bruce', version: 3 },
			]);
		});

		test('left join (flat object fields)', async ({ cockroach: { db } }) => {
			const { id: cityId } = await db
				.insert(citiesTable)
				.values([{ name: 'Paris' }, { name: 'London' }])
				.returning({ id: citiesTable.id })
				.then((rows) => rows[0]!);

			await db
				.insert(users2Table)
				.values([{ name: 'John', cityId }, { name: 'Jane' }]);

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

		test('left join (grouped fields)', async ({ cockroach: { db } }) => {
			const { id: cityId } = await db
				.insert(citiesTable)
				.values([{ name: 'Paris' }, { name: 'London' }])
				.returning({ id: citiesTable.id })
				.then((rows) => rows[0]!);

			await db
				.insert(users2Table)
				.values([{ name: 'John', cityId }, { name: 'Jane' }]);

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

		test('left join (all fields)', async ({ cockroach: { db } }) => {
			const { id: cityId } = await db
				.insert(citiesTable)
				.values([{ name: 'Paris' }, { name: 'London' }])
				.returning({ id: citiesTable.id })
				.then((rows) => rows[0]!);

			await db
				.insert(users2Table)
				.values([{ name: 'John', cityId }, { name: 'Jane' }]);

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

		test('join subquery', async ({ cockroach: { db } }) => {
			await db
				.insert(courseCategoriesTable)
				.values([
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

			expect(res).toEqual([
				{ courseName: 'Design', categoryId: 1 },
				{ courseName: 'Development', categoryId: 2 },
				{ courseName: 'IT & Software', categoryId: 3 },
				{ courseName: 'Marketing', categoryId: 4 },
			]);
		});

		test('with ... select', async ({ cockroach: { db } }) => {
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
						totalSales: sql<string>`sum(${orders.amount})`.as('total_sales'),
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

			const result1 = await db
				.with(regionalSales, topRegions)
				.select({
					region: orders.region,
					product: orders.product,
					productUnits: sql<number>`sum(${orders.quantity})::int4`,
					productSales: sql<number>`sum(${orders.amount})::int4`,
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
			const result2 = await db
				.with(regionalSales, topRegions)
				.selectDistinct({
					region: orders.region,
					product: orders.product,
					productUnits: sql<number>`sum(${orders.quantity})::int4`,
					productSales: sql<number>`sum(${orders.amount})::int4`,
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
			const result3 = await db
				.with(regionalSales, topRegions)
				.selectDistinctOn([orders.region], {
					region: orders.region,
					productUnits: sql<string>`sum(${orders.quantity})::int4`,
					productSales: sql<string>`sum(${orders.amount})::int4`.mapWith(
						Number,
					),
				})
				.from(orders)
				.where(
					inArray(
						orders.region,
						db.select({ region: topRegions.region }).from(topRegions),
					),
				)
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

		test('with ... update', async ({ cockroach: { db } }) => {
			const products = cockroachTable('products', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				price: numeric('price').notNull(),
				cheap: bool('cheap').notNull().default(false),
			});

			await db.execute(sql`drop table if exists ${products}`);
			await db.execute(sql`
				create table ${products} (
					id int4 primary key generated by default as identity,
					price numeric not null,
					cheap bool not null default false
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

		test('with ... insert', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				username: text('username').notNull(),
				admin: bool('admin').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (username text not null, admin bool not null default false)`,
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

		test('with ... delete', async ({ cockroach: { db } }) => {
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

		test('select from subquery sql', async ({ cockroach: { db } }) => {
			await db.insert(users2Table).values([{ name: 'John' }, { name: 'Jane' }]);

			const sq = db
				.select({
					name: sql<string>`${users2Table.name} || ' modified'`.as('name'),
				})
				.from(users2Table)
				.as('sq');

			const res = await db.select({ name: sq.name }).from(sq);

			expect(res).toEqual([
				{ name: 'John modified' },
				{ name: 'Jane modified' },
			]);
		});

		test('select a field without joining its table', ({ cockroach: { db } }) => {
			expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare('query')).toThrowError();
		});

		test('select all fields from subquery without alias', ({ cockroach: { db } }) => {
			const sq = db
				.$with('sq')
				.as(
					db
						.select({ name: sql<string>`upper(${users2Table.name})` })
						.from(users2Table),
				);

			expect(() => db.select().from(sq).prepare('query')).toThrowError();
		});

		test('sql.Aliased in cte', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_109_sqla', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`DROP TABLE IF EXISTS ${users}`);
			await db.execute(sql`CREATE TABLE ${users} (
				id INT4 PRIMARY KEY,
				name TEXT NOT NULL
			)`);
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

		test('select count()', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

			const res = await db.select({ count: sql`count(*)` }).from(usersTable);

			expect(res).toEqual([{ count: '2' }]);
		});

		test('select count w/ custom mapper', async ({ cockroach: { db } }) => {
			function count(value: CockroachColumn | SQLWrapper): SQL<number>;
			function count(
				value: CockroachColumn | SQLWrapper,
				alias: string,
			): SQL.Aliased<number>;
			function count(
				value: CockroachColumn | SQLWrapper,
				alias?: string,
			): SQL<number> | SQL.Aliased<number> {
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

		test('network types', async ({ cockroach: { db } }) => {
			const value: typeof network.$inferSelect = {
				inet: '127.0.0.1',
			};

			await db.insert(network).values(value);

			const res = await db.select().from(network);

			expect(res).toEqual([value]);
		});

		test('array types', async ({ cockroach: { db } }) => {
			const values: (typeof salEmp.$inferSelect)[] = [
				{
					name: 'John',
					payByQuarter: [10000, 10000, 10000, 10000],
				},
				{
					name: 'Carol',
					payByQuarter: [20000, 25000, 25000, 25000],
				},
			];

			await db.insert(salEmp).values(values);

			const res = await db.select().from(salEmp);

			expect(res).toEqual(values);
		});

		test('select for ...', ({ cockroach: { db } }) => {
			{
				const query = db.select().from(users2Table).for('update').toSQL();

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

				expect(query.sql).toMatch(
					/ for no key update of "users2" skip locked$/,
				);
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

		test('having', async ({ cockroach: { db } }) => {
			await db
				.insert(citiesTable)
				.values([{ name: 'London' }, { name: 'Paris' }, { name: 'New York' }]);

			await db.insert(users2Table).values([
				{ name: 'John', cityId: 1 },
				{ name: 'Jane', cityId: 1 },
				{
					name: 'Jack',
					cityId: 2,
				},
			]);

			const result = await db
				.select({
					id: citiesTable.id,
					name: sql<string>`upper(${citiesTable.name})`.as('upper_name'),
					usersCount: sql<number>`count(${users2Table.id})::int4`.as(
						'users_count',
					),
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

		test('view', async ({ cockroach: { db } }) => {
			const newYorkers1 = cockroachView('new_yorkers').as((qb) =>
				qb.select().from(users2Table).where(eq(users2Table.cityId, 1))
			);

			const newYorkers2 = cockroachView('new_yorkers', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			}).as(
				sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`,
			);

			const newYorkers3 = cockroachView('new_yorkers', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			}).existing();

			await db.execute(
				sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`,
			);

			await db
				.insert(citiesTable)
				.values([{ name: 'New York' }, { name: 'Paris' }]);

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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop view ${newYorkers1}`);
		});

		// NEXT
		test('materialized view', async ({ cockroach: { db } }) => {
			const newYorkers1 = cockroachMaterializedView('new_yorkers').as((qb) =>
				qb.select().from(users2Table).where(eq(users2Table.cityId, 1))
			);

			const newYorkers2 = cockroachMaterializedView('new_yorkers', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			}).as(
				sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`,
			);

			const newYorkers3 = cockroachMaterializedView('new_yorkers', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			}).existing();

			await db.execute(
				sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`,
			);

			await db
				.insert(citiesTable)
				.values([{ name: 'New York' }, { name: 'Paris' }]);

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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop materialized view ${newYorkers1}`);
		});

		test('select from existing view', async ({ cockroach: { db } }) => {
			const schema = cockroachSchema('test_schema');

			const newYorkers = schema
				.view('new_yorkers', {
					id: int4('id').notNull(),
				})
				.existing();

			await db.execute(sql`drop schema if exists ${schema} cascade`);
			await db.execute(sql`create schema ${schema}`);
			await db.execute(
				sql`create view ${newYorkers} as select id from ${usersTable}`,
			);

			await db.insert(usersTable).values({ id: 100, name: 'John' });

			const result = await db
				.select({
					id: usersTable.id,
				})
				.from(usersTable)
				.innerJoin(newYorkers, eq(newYorkers.id, usersTable.id));

			expect(result).toEqual([{ id: 100 }]);
		});

		test('select from raw sql', async ({ cockroach: { db } }) => {
			const result = await db
				.select({
					id: sql<string>`id`,
					name: sql<string>`name`,
				})
				.from(sql`(select 1 as id, 'John' as name) as users`);

			Expect<Equal<{ id: string; name: string }[], typeof result>>;
			expect(result).toEqual([{ id: '1', name: 'John' }]);
		});

		test('select from raw sql with joins', async ({ cockroach: { db } }) => {
			const result = await db
				.select({
					id: sql<string>`users.id`,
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
					{ id: string; name: string; userCity: string; cityName: string }[],
					typeof result
				>
			>;

			expect(result).toEqual([
				{ id: '1', name: 'John', userCity: 'New York', cityName: 'Paris' },
			]);
		});

		test('join on aliased sql from select', async ({ cockroach: { db } }) => {
			const result = await db
				.select({
					userId: sql<string>`users.id`.as('userId'),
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
						userId: string;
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
					userId: '1',
					name: 'John',
					userCity: 'New York',
					cityId: '1',
					cityName: 'Paris',
				},
			]);
		});

		test('join on aliased sql from with clause', async ({ cockroach: { db } }) => {
			const users = db.$with('users').as(
				db
					.select({
						id: sql<string>`id`.as('userId'),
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
						id: sql<string>`id`.as('cityId'),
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
						userId: string;
						name: string;
						userCity: string;
						cityId: string | null;
						cityName: string | null;
					}[],
					typeof result
				>
			>;

			expect(result).toEqual([
				{
					userId: '1',
					name: 'John',
					userCity: 'New York',
					cityId: '1',
					cityName: 'Paris',
				},
			]);
		});

		test('prefixed table', async ({ cockroach: { db } }) => {
			const cockroachTable = cockroachTableCreator(
				(name) => `myprefix_${name}`,
			);

			const users = cockroachTable('test_prefixed_table_with_unique_name', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table myprefix_test_prefixed_table_with_unique_name (id int4 not null primary key, name text not null)`,
			);

			try {
				await db.insert(users).values({ id: 1, name: 'John' });

				const result = await db.select().from(users);

				expect(result).toEqual([{ id: 1, name: 'John' }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('select from enum as ts enum', async ({ cockroach: { db } }) => {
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

			const muscleEnum = cockroachEnum('muscle', Muscle);

			const forceEnum = cockroachEnum('force', Force);

			const levelEnum = cockroachEnum('level', Level);

			const mechanicEnum = cockroachEnum('mechanic', Mechanic);

			const equipmentEnum = cockroachEnum('equipment', Equipment);

			const categoryEnum = cockroachEnum('category', Category);

			const exercises = cockroachTable('exercises', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: varchar('name').notNull(),
				force: forceEnum('force'),
				level: levelEnum('level'),
				mechanic: mechanicEnum('mechanic'),
				equipment: equipmentEnum('equipment'),
				instructions: text('instructions'),
				category: categoryEnum('category'),
				primaryMuscles: muscleEnum('primary_muscles').array(),
				secondaryMuscles: muscleEnum('secondary_muscles').array(),
				createdAt: timestamp('created_at')
					.notNull()
					.default(sql`now()`),
				updatedAt: timestamp('updated_at')
					.notNull()
					.default(sql`now()`),
			});

			await db.execute(sql`drop table if exists ${exercises}`);
			await db.execute(
				sql`drop type if exists ${sql.identifier(muscleEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(forceEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(levelEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(mechanicEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(equipmentEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(categoryEnum.enumName)}`,
			);

			await db.execute(
				sql`create type ${
					sql.identifier(
						muscleEnum.enumName,
					)
				} as enum ('abdominals', 'hamstrings', 'adductors', 'quadriceps', 'biceps', 'shoulders', 'chest', 'middle_back', 'calves', 'glutes', 'lower_back', 'lats', 'triceps', 'traps', 'forearms', 'neck', 'abductors')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(forceEnum.enumName)} as enum ('isometric', 'isotonic', 'isokinetic')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(levelEnum.enumName)} as enum ('beginner', 'intermediate', 'advanced')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(mechanicEnum.enumName)} as enum ('compound', 'isolation')`,
			);
			await db.execute(
				sql`create type ${
					sql.identifier(
						equipmentEnum.enumName,
					)
				} as enum ('barbell', 'dumbbell', 'bodyweight', 'machine', 'cable', 'kettlebell')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(categoryEnum.enumName)} as enum ('upper_body', 'lower_body', 'full_body')`,
			);
			await db.execute(sql`
				create table ${exercises} (
					id int4 primary key generated by default as identity,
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

			await db.execute(sql`drop table ${exercises}`);
			await db.execute(sql`drop type ${sql.identifier(muscleEnum.enumName)}`);
			await db.execute(sql`drop type ${sql.identifier(forceEnum.enumName)}`);
			await db.execute(sql`drop type ${sql.identifier(levelEnum.enumName)}`);
			await db.execute(sql`drop type ${sql.identifier(mechanicEnum.enumName)}`);
			await db.execute(
				sql`drop type ${sql.identifier(equipmentEnum.enumName)}`,
			);
			await db.execute(sql`drop type ${sql.identifier(categoryEnum.enumName)}`);
		});

		test('select from enum', async ({ cockroach: { db } }) => {
			const muscleEnum = cockroachEnum('muscle', [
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

			const forceEnum = cockroachEnum('force', [
				'isometric',
				'isotonic',
				'isokinetic',
			]);

			const levelEnum = cockroachEnum('level', [
				'beginner',
				'intermediate',
				'advanced',
			]);

			const mechanicEnum = cockroachEnum('mechanic', ['compound', 'isolation']);

			const equipmentEnum = cockroachEnum('equipment', [
				'barbell',
				'dumbbell',
				'bodyweight',
				'machine',
				'cable',
				'kettlebell',
			]);

			const categoryEnum = cockroachEnum('category', [
				'upper_body',
				'lower_body',
				'full_body',
			]);

			const exercises = cockroachTable('exercises', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: varchar('name').notNull(),
				force: forceEnum('force'),
				level: levelEnum('level'),
				mechanic: mechanicEnum('mechanic'),
				equipment: equipmentEnum('equipment'),
				instructions: text('instructions'),
				category: categoryEnum('category'),
				primaryMuscles: muscleEnum('primary_muscles').array(),
				secondaryMuscles: muscleEnum('secondary_muscles').array(),
				createdAt: timestamp('created_at')
					.notNull()
					.default(sql`now()`),
				updatedAt: timestamp('updated_at')
					.notNull()
					.default(sql`now()`),
			});

			await db.execute(sql`drop table if exists ${exercises}`);
			await db.execute(
				sql`drop type if exists ${sql.identifier(muscleEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(forceEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(levelEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(mechanicEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(equipmentEnum.enumName)}`,
			);
			await db.execute(
				sql`drop type if exists ${sql.identifier(categoryEnum.enumName)}`,
			);

			await db.execute(
				sql`create type ${
					sql.identifier(
						muscleEnum.enumName,
					)
				} as enum ('abdominals', 'hamstrings', 'adductors', 'quadriceps', 'biceps', 'shoulders', 'chest', 'middle_back', 'calves', 'glutes', 'lower_back', 'lats', 'triceps', 'traps', 'forearms', 'neck', 'abductors')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(forceEnum.enumName)} as enum ('isometric', 'isotonic', 'isokinetic')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(levelEnum.enumName)} as enum ('beginner', 'intermediate', 'advanced')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(mechanicEnum.enumName)} as enum ('compound', 'isolation')`,
			);
			await db.execute(
				sql`create type ${
					sql.identifier(
						equipmentEnum.enumName,
					)
				} as enum ('barbell', 'dumbbell', 'bodyweight', 'machine', 'cable', 'kettlebell')`,
			);
			await db.execute(
				sql`create type ${sql.identifier(categoryEnum.enumName)} as enum ('upper_body', 'lower_body', 'full_body')`,
			);
			await db.execute(sql`
				create table ${exercises} (
					id int4 primary key generated by default as identity,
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
			await db.execute(
				sql`drop type ${sql.identifier(equipmentEnum.enumName)}`,
			);
			await db.execute(sql`drop type ${sql.identifier(categoryEnum.enumName)}`);
		});

		test('all date and time columns', async ({ cockroach: { db } }) => {
			const table = cockroachTable('all_columns', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				dateString: date('date_string', { mode: 'string' }).notNull(),
				time: time('time', { precision: 3 }).notNull(),
				datetime: timestamp('datetime').notNull(),
				datetimeWTZ: timestamp('datetime_wtz', {
					withTimezone: true,
				}).notNull(),
				datetimeString: timestamp('datetime_string', {
					mode: 'string',
				}).notNull(),
				datetimeFullPrecision: timestamp('datetime_full_precision', {
					precision: 6,
					mode: 'string',
				}).notNull(),
				datetimeWTZString: timestamp('datetime_wtz_string', {
					withTimezone: true,
					mode: 'string',
				}).notNull(),
				interval: interval('interval').notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
				create table ${table} (
							id int4 primary key generated by default as identity,
							date_string date not null,
							time time(3) not null,
							datetime timestamp not null,
							datetime_wtz timestamp with time zone not null,
							datetime_string timestamp not null,
							datetime_full_precision timestamp(6) not null,
							datetime_wtz_string timestamp with time zone not null,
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
				datetimeWTZString: '2022-01-01T00:00:00.123Z',
				interval: '1 day',
			});

			const result = await db.select().from(table);

			Expect<
				Equal<
					{
						id: number;
						dateString: string;
						time: string;
						datetime: Date;
						datetimeWTZ: Date;
						datetimeString: string;
						datetimeFullPrecision: string;
						datetimeWTZString: string;
						interval: string;
					}[],
					typeof result
				>
			>;

			Expect<
				Equal<
					{
						dateString: string;
						time: string;
						datetime: Date;
						datetimeWTZ: Date;
						datetimeString: string;
						datetimeFullPrecision: string;
						datetimeWTZString: string;
						interval: string;
						id?: number | undefined;
					},
					typeof table.$inferInsert
				>
			>;

			expect(result).toEqual([
				{
					id: 1,
					dateString: '2022-01-01',
					time: someTime,
					datetime: someDatetime,
					datetimeWTZ: someDatetime,
					datetimeString: '2022-01-01 00:00:00.123',
					datetimeFullPrecision: fullPrecision
						.replace('T', ' ')
						.replace('Z', ''),
					datetimeWTZString: '2022-01-01 00:00:00.123+00',
					interval: '1 day',
				},
			]);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('all date and time columns with timezone second case mode date', async ({ cockroach: { db } }) => {
			const table = cockroachTable('all_columns', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				timestamp: timestamp('timestamp_string', {
					mode: 'date',
					withTimezone: true,
					precision: 3,
				}).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
				create table ${table} (
							id int4 primary key generated by default as identity,
							timestamp_string timestamp(3) with time zone not null
					)
			`);

			const insertedDate = new Date();

			// 1. Insert date as new date
			await db.insert(table).values([{ timestamp: insertedDate }]);

			// 2, Select as date and check that timezones are the same
			// There is no way to check timezone in Date object, as it is always represented internally in UTC
			const result = await db.select().from(table);

			expect(result).toEqual([{ id: 1, timestamp: insertedDate }]);

			// 3. Compare both dates
			expect(insertedDate.getTime()).toBe(result[0]?.timestamp.getTime());

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('all date and time columns with timezone third case mode date', async ({ cockroach: { db } }) => {
			const table = cockroachTable('all_columns', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				timestamp: timestamp('timestamp_string', {
					mode: 'date',
					withTimezone: true,
					precision: 3,
				}).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
				create table ${table} (
							id int4 primary key generated by default as identity,
							timestamp_string timestamp(3) with time zone not null
					)
			`);

			const insertedDate = new Date('2022-01-01 20:00:00.123-04'); // used different time zones, internally is still UTC
			const insertedDate2 = new Date('2022-01-02 04:00:00.123+04'); // They are both the same date in different time zones

			// 1. Insert date as new dates with different time zones
			await db
				.insert(table)
				.values([{ timestamp: insertedDate }, { timestamp: insertedDate2 }]);

			// 2, Select and compare both dates
			const result = await db.select().from(table);

			expect(result[0]?.timestamp.getTime()).toBe(
				result[1]?.timestamp.getTime(),
			);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('orderBy with aliased column', ({ cockroach: { db } }) => {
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

		test('select from sql', async ({ cockroach: { db } }) => {
			const metricEntry = cockroachTable('metric_entry', {
				id: cockroachUuid('id').notNull(),
				createdAt: timestamp('created_at').notNull(),
			});

			await db.execute(sql`drop table if exists ${metricEntry}`);
			await db.execute(
				sql`create table ${metricEntry} (id uuid not null, created_at timestamp not null)`,
			);

			const metricId = uuidV4();

			const intervals = db.$with('intervals').as(
				db
					.select({
						startTime: sql<string>`(date'2023-03-01'+ x * '1 day'::interval)`.as(
							'start_time',
						),
						endTime: sql<string>`(date'2023-03-01'+ (x+1) *'1 day'::interval)`.as(
							'end_time',
						),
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

			await expect(
				(async () => {
					func();
				})(),
			).resolves.not.toThrowError();
		});

		test('timestamp timezone', async ({ cockroach: { db } }) => {
			const usersTableWithAndWithoutTimezone = cockroachTable(
				'users_test_with_and_without_timezone',
				{
					id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
					name: text('name').notNull(),
					createdAt: timestamp('created_at', { withTimezone: true })
						.notNull()
						.defaultNow(),
					updatedAt: timestamp('updated_at', { withTimezone: false })
						.notNull()
						.defaultNow(),
				},
			);

			await db.execute(
				sql`drop table if exists ${usersTableWithAndWithoutTimezone}`,
			);

			await db.execute(
				sql`
					create table users_test_with_and_without_timezone (
						id int4 not null primary key generated by default as identity,
						name text not null,
						created_at timestamptz not null default now(),
						updated_at timestamp not null default now()
					)
				`,
			);

			const date = new Date(Date.parse('2020-01-01T00:00:00+04:00'));

			await db
				.insert(usersTableWithAndWithoutTimezone)
				.values({ name: 'With default times' });
			await db.insert(usersTableWithAndWithoutTimezone).values({
				name: 'Without default times',
				createdAt: date,
				updatedAt: date,
			});
			const users = await db.select().from(usersTableWithAndWithoutTimezone);

			// check that the timestamps are set correctly for default times
			expect(Math.abs(users[0]!.updatedAt.getTime() - Date.now())).toBeLessThan(
				2000,
			);
			expect(Math.abs(users[0]!.createdAt.getTime() - Date.now())).toBeLessThan(
				2000,
			);

			// check that the timestamps are set correctly for non default times
			expect(
				Math.abs(users[1]!.updatedAt.getTime() - date.getTime()),
			).toBeLessThan(2000);
			expect(
				Math.abs(users[1]!.createdAt.getTime() - date.getTime()),
			).toBeLessThan(2000);
		});

		test('transaction', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_transactions', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				balance: int4('balance').notNull(),
			});
			const products = cockroachTable('products_transactions', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				price: int4('price').notNull(),
				stock: int4('stock').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop table if exists ${products}`);

			await db.execute(
				sql`create table users_transactions (id int4 not null primary key generated by default as identity, balance int4 not null)`,
			);
			await db.execute(
				sql`create table products_transactions (id int4 not null primary key generated by default as identity, price int4 not null, stock int4 not null)`,
			);

			try {
				const user = await db
					.insert(users)
					.values({ balance: 100 })
					.returning()
					.then((rows) => rows[0]!);
				const product = await db
					.insert(products)
					.values({ price: 10, stock: 10 })
					.returning()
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

		test('transaction rollback', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_transactions_rollback', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				balance: int4('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table users_transactions_rollback (id int4 not null primary key generated by default as identity, balance int4 not null)`,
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

		test('nested transaction', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_nested_transactions', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				balance: int4('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table users_nested_transactions (id int4 not null primary key generated by default as identity, balance int4 not null)`,
			);

			try {
				await db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 100 });

					await tx.transaction(async (tx) => {
						await tx.update(users).set({ balance: 200 });
					});
				});

				const result = await db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 200 }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('nested transaction rollback', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_nested_transactions_rollback', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				balance: int4('balance').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table users_nested_transactions_rollback (id int4 not null primary key generated by default as identity, balance int4 not null)`,
			);

			try {
				await db.transaction(async (tx) => {
					await tx.insert(users).values({ balance: 100 });

					await expect(
						(async () => {
							await tx.transaction(async (tx) => {
								await tx.update(users).set({ balance: 200 });
								tx.rollback();
							});
						})(),
					).rejects.toThrowError(TransactionRollbackError);
				});

				const result = await db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 100 }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('join subquery with join', async ({ cockroach: { db } }) => {
			const internalStaff = cockroachTable('internal_staff', {
				userId: int4('user_id').notNull(),
			});

			const customUser = cockroachTable('custom_user', {
				id: int4('id').notNull(),
			});

			const ticket = cockroachTable('ticket', {
				staffId: int4('staff_id').notNull(),
			});

			await db.execute(sql`drop table if exists ${internalStaff}`);
			await db.execute(sql`drop table if exists ${customUser}`);
			await db.execute(sql`drop table if exists ${ticket}`);

			await db.execute(
				sql`create table internal_staff (user_id int4 not null)`,
			);
			await db.execute(sql`create table custom_user (id int4 not null)`);
			await db.execute(sql`create table ticket (staff_id int4 not null)`);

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

		test('subquery with view', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_subquery_view', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			});

			const newYorkers = cockroachView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop view if exists ${newYorkers}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null, city_id int4 not null)`,
			);

			try {
				await db.execute(
					sql`create view ${newYorkers} as select * from ${users} where city_id = 1`,
				);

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
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('join view as subquery', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_join_view', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			});

			const newYorkers = cockroachView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop view if exists ${newYorkers}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null, city_id int4 not null)`,
			);

			try {
				await db.execute(
					sql`create view ${newYorkers} as select * from ${users} where city_id = 1`,
				);

				await db.insert(users).values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 2 },
					{ name: 'Jack', cityId: 1 },
					{ name: 'Jill', cityId: 2 },
				]);

				const sq = db.select().from(newYorkers).as('new_yorkers_sq');

				const result = await db
					.select()
					.from(users)
					.leftJoin(sq, eq(users.id, sq.id));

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
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('table selection with single table', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				cityId: int4('city_id').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null, city_id int4 not null)`,
			);

			try {
				await db.insert(users).values({ name: 'John', cityId: 1 });

				const result = await db.select({ users }).from(users);

				expect(result).toEqual([{ users: { id: 1, name: 'John', cityId: 1 } }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('set null to jsonb field', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				jsonb: jsonb('jsonb'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, jsonb jsonb)`,
			);

			try {
				const result = await db.insert(users).values({ jsonb: null }).returning();

				expect(result).toEqual([{ id: 1, jsonb: null }]);
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('insert undefined', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text)`,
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

		test('update undefined', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name'),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text)`,
			);

			try {
				await expect(
					(async () => {
						await db.update(users).set({ name: undefined });
					})(),
				).rejects.toThrowError();
				await expect(
					(async () => {
						db.update(users).set({ name: undefined });
					})(),
				).rejects.toThrowError();
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		test('array operators', async ({ cockroach: { db } }) => {
			const posts = cockroachTable('posts', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				tags: text('tags').array(),
			});

			await db.execute(sql`drop table if exists ${posts}`);

			await db.execute(
				sql`create table ${posts} (id int4 primary key generated by default as identity, tags text[])`,
			);

			await db.insert(posts).values([
				{
					tags: ['ORM'],
				},
				{
					tags: ['Typescript'],
				},
				{
					tags: ['Typescript', 'ORM'],
				},
				{
					tags: ['Typescript', 'Frontend', 'React'],
				},
				{
					tags: ['Typescript', 'ORM', 'Database', 'Postgres'],
				},
				{
					tags: ['Java', 'Spring', 'OOP'],
				},
			]);

			const contains = await db
				.select({ id: posts.id })
				.from(posts)
				.where(arrayContains(posts.tags, ['Typescript', 'ORM']));
			const contained = await db
				.select({ id: posts.id })
				.from(posts)
				.where(arrayContained(posts.tags, ['Typescript', 'ORM']));
			const overlaps = await db
				.select({ id: posts.id })
				.from(posts)
				.where(arrayOverlaps(posts.tags, ['Typescript', 'ORM']));
			const withSubQuery = await db
				.select({ id: posts.id })
				.from(posts)
				.where(
					arrayContains(
						posts.tags,
						db.select({ tags: posts.tags }).from(posts).where(eq(posts.id, 1)),
					),
				);

			expect(contains).toEqual([{ id: 3 }, { id: 5 }]);
			expect(contained).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
			expect(overlaps).toEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 3 },
				{ id: 4 },
				{ id: 5 },
			]);
			expect(withSubQuery).toEqual([{ id: 1 }, { id: 3 }, { id: 5 }]);
		});

		test('set operations (union) from query builder with subquery', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const sq = db
				.select({ id: users2Table.id, name: users2Table.name })
				.from(users2Table)
				.as('sq');

			const result = await db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table)
				.union(db.select().from(sq))
				.orderBy(asc(sql`name`))
				.limit(2)
				.offset(1);

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 3, name: 'Jack' },
				{ id: 2, name: 'Jane' },
			]);

			await expect(
				(async () => {
					db.select({
						id: cities2Table.id,
						name: citiesTable.name,
						name2: users2Table.name,
					})
						.from(cities2Table)
						.union(
							// @ts-expect-error
							db
								.select({ id: users2Table.id, name: users2Table.name })
								.from(users2Table),
						)
						.orderBy(asc(sql`name`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (union) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await union(
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table)
					.where(eq(citiesTable.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
			)
				.orderBy(asc(sql`name`))
				.limit(1)
				.offset(1);

			expect(result).toHaveLength(1);

			expect(result).toEqual([{ id: 1, name: 'New York' }]);

			await expect(
				(async () => {
					union(
						db
							.select({ name: citiesTable.name, id: cities2Table.id })
							.from(cities2Table)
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
				})(),
			).rejects.toThrowError();
		});

		test('set operations (union all) from query builder', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table)
				.limit(2)
				.unionAll(
					db
						.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.limit(2),
				)
				.orderBy(asc(sql`id`));

			expect(result).toHaveLength(4);

			expect(result).toEqual([
				{ id: 1, name: 'New York' },
				{ id: 1, name: 'New York' },
				{ id: 2, name: 'London' },
				{ id: 2, name: 'London' },
			]);

			await expect(
				(async () => {
					db.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.limit(2)
						.unionAll(
							db
								.select({ name: citiesTable.name, id: cities2Table.id })
								.from(cities2Table)
								.limit(2),
						)
						.orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (union all) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await unionAll(
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table)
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

			await expect(
				(async () => {
					unionAll(
						db
							.select({ id: cities2Table.id, name: citiesTable.name })
							.from(cities2Table)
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
				})(),
			).rejects.toThrowError();
		});

		test('set operations (intersect) from query builder', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table)
				.intersect(
					db
						.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.where(gt(citiesTable.id, 1)),
				)
				.orderBy(asc(sql`name`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 2, name: 'London' },
				{ id: 3, name: 'Tampa' },
			]);

			await expect(
				(async () => {
					db.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.intersect(
							// @ts-expect-error
							db
								.select({
									id: cities2Table.id,
									name: citiesTable.name,
									id2: cities2Table.id,
								})
								.from(cities2Table)
								.where(gt(citiesTable.id, 1)),
						)
						.orderBy(asc(sql`name`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (intersect) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await intersect(
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table)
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

			await expect(
				(async () => {
					intersect(
						db
							.select({ id: cities2Table.id, name: citiesTable.name })
							.from(cities2Table)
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

		test('set operations (intersect all) from query builder', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await db
				.select({ id: cities2Table.id, name: citiesTable.name })
				.from(cities2Table)
				.limit(2)
				.intersectAll(
					db
						.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.limit(2),
				)
				.orderBy(asc(sql`id`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 1, name: 'New York' },
				{ id: 2, name: 'London' },
			]);

			await expect(
				(async () => {
					db.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.limit(2)
						.intersectAll(
							db
								.select({ name: users2Table.name, id: users2Table.id })
								.from(cities2Table)
								.limit(2),
						)
						.orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (intersect all) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await intersectAll(
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
			);

			expect(result).toHaveLength(1);

			expect(result).toEqual([{ id: 1, name: 'John' }]);

			await expect(
				(async () => {
					intersectAll(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
					);
				})(),
			).rejects.toThrowError();
		});

		test('set operations (except) from query builder', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await db
				.select()
				.from(cities2Table)
				.except(db.select().from(cities2Table).where(gt(citiesTable.id, 1)));

			expect(result).toHaveLength(1);

			expect(result).toEqual([{ id: 1, name: 'New York' }]);

			await expect(
				(async () => {
					db.select()
						.from(cities2Table)
						.except(
							db
								.select({ name: users2Table.name, id: users2Table.id })
								.from(cities2Table)
								.where(gt(citiesTable.id, 1)),
						);
				})(),
			).rejects.toThrowError();
		});

		test('set operations (except) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await except(
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table),
				db
					.select({ id: cities2Table.id, name: citiesTable.name })
					.from(cities2Table)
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

			await expect(
				(async () => {
					except(
						db
							.select({ id: cities2Table.id, name: citiesTable.name })
							.from(cities2Table),
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(cities2Table)
							.where(eq(citiesTable.id, 1)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
					).orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (except all) from query builder', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await db
				.select()
				.from(cities2Table)
				.exceptAll(
					db
						.select({ id: cities2Table.id, name: citiesTable.name })
						.from(cities2Table)
						.where(eq(citiesTable.id, 1)),
				)
				.orderBy(asc(sql`id`));

			expect(result).toHaveLength(2);

			expect(result).toEqual([
				{ id: 2, name: 'London' },
				{ id: 3, name: 'Tampa' },
			]);

			await expect(
				(async () => {
					db.select({ name: cities2Table.name, id: cities2Table.id })
						.from(cities2Table)
						.exceptAll(
							db
								.select({ id: cities2Table.id, name: citiesTable.name })
								.from(cities2Table)
								.where(eq(citiesTable.id, 1)),
						)
						.orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (except all) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

			const result = await exceptAll(
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(gt(users2Table.id, 7)),
				db
					.select({ id: users2Table.id, name: users2Table.name })
					.from(users2Table)
					.where(eq(users2Table.id, 1)),
			)
				.orderBy(asc(sql`id`))
				.limit(5)
				.offset(2);

			expect(result).toHaveLength(4);

			expect(result).toEqual([
				{ id: 4, name: 'Peter' },
				{ id: 5, name: 'Ben' },
				{ id: 6, name: 'Jill' },
				{ id: 7, name: 'Mary' },
			]);

			await expect(
				(async () => {
					exceptAll(
						db
							.select({ name: users2Table.name, id: users2Table.id })
							.from(users2Table),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(gt(users2Table.id, 7)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table)
							.where(eq(users2Table.id, 1)),
					).orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('set operations (mixed) from query builder with subquery', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);
			const sq = db
				.select()
				.from(cities2Table)
				.where(gt(citiesTable.id, 1))
				.as('sq');

			const result = await db
				.select()
				.from(cities2Table)
				.except(({ unionAll }) =>
					unionAll(
						db.select().from(sq),
						db.select().from(cities2Table).where(eq(citiesTable.id, 2)),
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
									.where(gt(citiesTable.id, 1)),
								db.select().from(cities2Table).where(eq(citiesTable.id, 2)),
							)
						);
				})(),
			).rejects.toThrowError();
		});

		test('set operations (mixed all) as function', async ({ cockroach: { db } }) => {
			await setupSetOperationTest(db);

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
				db.select().from(cities2Table).where(gt(citiesTable.id, 1)),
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
						db.select().from(cities2Table).where(gt(citiesTable.id, 1)),
					).orderBy(asc(sql`id`));
				})(),
			).rejects.toThrowError();
		});

		test('aggregate function: count', async ({ cockroach: { db } }) => {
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

		test('aggregate function: avg', async ({ cockroach: { db } }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: avg(table.b) }).from(table);
			const result2 = await db
				.select({ value: avg(table.nullOnly) })
				.from(table);
			const result3 = await db
				.select({ value: avgDistinct(table.b) })
				.from(table);

			expect(result1[0]?.value).toBe('33.333333333333333333');
			expect(result2[0]?.value).toBeNull();
			expect(result3[0]?.value).toBe('42.500000000000000000');
		});

		test('aggregate function: sum', async ({ cockroach: { db } }) => {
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

		test('aggregate function: max', async ({ cockroach: { db } }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: max(table.b) }).from(table);
			const result2 = await db
				.select({ value: max(table.nullOnly) })
				.from(table);

			expect(result1[0]?.value).toBe(90);
			expect(result2[0]?.value).toBeNull();
		});

		test('aggregate function: min', async ({ cockroach: { db } }) => {
			const table = aggregateTable;
			await setupAggregateFunctionsTest(db);

			const result1 = await db.select({ value: min(table.b) }).from(table);
			const result2 = await db
				.select({ value: min(table.nullOnly) })
				.from(table);

			expect(result1[0]?.value).toBe(10);
			expect(result2[0]?.value).toBeNull();
		});

		test('array mapping and parsing', async ({ cockroach: { db } }) => {
			const arrays = cockroachTable('arrays_tests', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				tags: text('tags').array(),
				numbers: int4('numbers').notNull().array(),
			});

			await db.execute(sql`drop table if exists ${arrays}`);
			await db.execute(sql`
				 create table ${arrays} (
				 id int4 primary key generated by default as identity,
				 tags text[],
				 numbers int4[]
				)
			`);

			try {
				await db.insert(arrays).values({
					tags: ['', 'b', 'c'],
					numbers: [1, 2, 3],
				});

				const result = await db.select().from(arrays);

				expect(result).toEqual([
					{
						id: 1,
						tags: ['', 'b', 'c'],
						numbers: [1, 2, 3],
					},
				]);
			} finally {
				await db.execute(sql`drop table if exists ${arrays}`);
			}
		});

		test('test $onUpdateFn and $onUpdate works as $default', async ({ cockroach: { db } }) => {
			await db.execute(sql`drop table if exists ${usersOnUpdate}`);

			await db.execute(
				sql`
					create table ${usersOnUpdate} (
					id int4 primary key generated by default as identity,
					name text not null,
					update_counter int4 default 1 not null,
					updated_at timestamp(3),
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
			const msDelay = 250;

			for (const eachUser of justDates) {
				expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
					Date.now() - msDelay,
				);
			}
		});

		test('test $onUpdateFn and $onUpdate works updating', async ({ cockroach: { db } }) => {
			await db.execute(sql`drop table if exists ${usersOnUpdate}`);

			await db.execute(
				sql`
					create table ${usersOnUpdate} (
					id int4 primary key generated by default as identity,
					name text not null,
					update_counter int4 default 1,
					updated_at timestamp(3),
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
			const msDelay = 15000;

			// expect(initial[0]?.updatedAt?.valueOf()).not.toBe(justDates[0]?.updatedAt?.valueOf());

			for (const eachUser of justDates) {
				expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
					Date.now() - msDelay,
				);
			}
		});

		test('test if method with sql operators', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				age: int4('age').notNull(),
				city: text('city').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);

			await db.execute(sql`
				create table ${users} (
				id int4 primary key,
				name text not null,
				age int4 not null,
				city text not null
				)
			`);

			try {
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
			} finally {
				await db.execute(sql`drop table if exists ${users}`);
			}
		});

		// MySchema tests
		test('mySchema :: select all fields', async ({ cockroach: { db } }) => {
			const now = Date.now();

			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const result = await db.select().from(usersMySchemaTable);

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

		test('mySchema :: select sql', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.select({
					name: sql`upper(${usersMySchemaTable.name})`,
				})
				.from(usersMySchemaTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('mySchema :: select typed sql', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.select({
					name: sql<string>`upper(${usersMySchemaTable.name})`,
				})
				.from(usersMySchemaTable);

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('mySchema :: select distinct', async ({ cockroach: { db } }) => {
			const usersDistinctTable = cockroachTable('users_distinct', {
				id: int4('id').notNull(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${usersDistinctTable}`);
			await db.execute(
				sql`create table ${usersDistinctTable} (id int4, name text)`,
			);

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

			await db.execute(sql`drop table ${usersDistinctTable}`);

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

		test('mySchema :: insert returning sql', async ({ cockroach: { db } }) => {
			const users = await db
				.insert(usersMySchemaTable)
				.values({ name: 'John' })
				.returning({
					name: sql`upper(${usersMySchemaTable.name})`,
				});

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('mySchema :: delete returning sql', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.delete(usersMySchemaTable)
				.where(eq(usersMySchemaTable.name, 'John'))
				.returning({
					name: sql`upper(${usersMySchemaTable.name})`,
				});

			expect(users).toEqual([{ name: 'JOHN' }]);
		});

		test('mySchema :: update with returning partial', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.update(usersMySchemaTable)
				.set({ name: 'Jane' })
				.where(eq(usersMySchemaTable.name, 'John'))
				.returning({
					id: usersMySchemaTable.id,
					name: usersMySchemaTable.name,
				});

			expect(users).toEqual([{ id: 1, name: 'Jane' }]);
		});

		test('mySchema :: delete with returning all fields', async ({ cockroach: { db } }) => {
			const now = Date.now();

			await db.insert(usersMySchemaTable).values({ name: 'John' });
			const users = await db
				.delete(usersMySchemaTable)
				.where(eq(usersMySchemaTable.name, 'John'))
				.returning();

			expect(users[0]!.createdAt).toBeInstanceOf(Date);
			expectRecentTime(users[0]!.createdAt, now);
			expect(users).toEqual([
				{
					id: 1,
					name: 'John',
					verified: false,
					jsonb: null,
					createdAt: users[0]!.createdAt,
				},
			]);
		});

		test('mySchema :: insert + select', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: 'John' });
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

			await db.insert(usersMySchemaTable).values({ name: 'Jane' });
			const result2 = await db.select().from(usersMySchemaTable);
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

		test('mySchema :: insert with overridden default values', async ({ cockroach: { db } }) => {
			await db
				.insert(usersMySchemaTable)
				.values({ name: 'John', verified: true });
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
		});

		test('mySchema :: insert many', async ({ cockroach: { db } }) => {
			await db
				.insert(usersMySchemaTable)
				.values([
					{ name: 'John' },
					{ name: 'Bruce', jsonb: ['foo', 'bar'] },
					{ name: 'Jane' },
					{ name: 'Austin', verified: true },
				]);
			const result = await db
				.select({
					id: usersMySchemaTable.id,
					name: usersMySchemaTable.name,
					jsonb: usersMySchemaTable.jsonb,
					verified: usersMySchemaTable.verified,
				})
				.from(usersMySchemaTable);

			expect(result).toEqual([
				{ id: 1, name: 'John', jsonb: null, verified: false },
				{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
				{ id: 3, name: 'Jane', jsonb: null, verified: false },
				{ id: 4, name: 'Austin', jsonb: null, verified: true },
			]);
		});

		test('mySchema :: select with group by as field', async ({ cockroach: { db } }) => {
			await db
				.insert(usersMySchemaTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersMySchemaTable.name })
				.from(usersMySchemaTable)
				.groupBy(usersMySchemaTable.name);

			expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
		});

		test('mySchema :: select with group by as column + sql', async ({ cockroach: { db } }) => {
			await db
				.insert(usersMySchemaTable)
				.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

			const result = await db
				.select({ name: usersMySchemaTable.name })
				.from(usersMySchemaTable)
				.groupBy(usersMySchemaTable.id, sql`${usersMySchemaTable.name}`);

			expect(result).toEqual([
				{ name: 'John' },
				{ name: 'Jane' },
				{ name: 'Jane' },
			]);
		});

		test('mySchema :: build query', async ({ cockroach: { db } }) => {
			const query = db
				.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name })
				.from(usersMySchemaTable)
				.groupBy(usersMySchemaTable.id, usersMySchemaTable.name)
				.toSQL();

			expect(query).toEqual({
				sql: 'select "id", "name" from "mySchema"."users" group by "mySchema"."users"."id", "mySchema"."users"."name"',
				params: [],
			});
		});

		test('mySchema :: partial join with alias', async ({ cockroach: { db } }) => {
			const customerAlias = alias(usersMySchemaTable, 'customer');

			await db.insert(usersMySchemaTable).values([
				{ id: 10, name: 'Ivan' },
				{ id: 11, name: 'Hans' },
			]);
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
				})
				.from(usersMySchemaTable)
				.leftJoin(customerAlias, eq(customerAlias.id, 11))
				.where(eq(usersMySchemaTable.id, 10));

			expect(result).toEqual([
				{
					user: { id: 10, name: 'Ivan' },
					customer: { id: 11, name: 'Hans' },
				},
			]);
		});

		test('mySchema :: insert with spaces', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ name: sql`'Jo   h     n'` });
			const result = await db
				.select({ id: usersMySchemaTable.id, name: usersMySchemaTable.name })
				.from(usersMySchemaTable);

			expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
		});

		test('mySchema :: prepared statement with placeholder in .limit', async ({ cockroach: { db } }) => {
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

		test('mySchema :: build query insert with onConflict do update / multiple columns', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersMySchemaTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoUpdate({
					target: [usersMySchemaTable.id, usersMySchemaTable.name],
					set: { name: 'John1' },
				})
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "mySchema"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id","name") do update set "name" = $3',
				params: ['John', '["foo","bar"]', 'John1'],
			});
		});

		test('mySchema :: build query insert with onConflict do nothing + target', async ({ cockroach: { db } }) => {
			const query = db
				.insert(usersMySchemaTable)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoNothing({ target: usersMySchemaTable.id })
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "mySchema"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, $1, default, $2, default) on conflict ("id") do nothing',
				params: ['John', '["foo","bar"]'],
			});
		});

		test('mySchema :: select from tables with same name from different schema using alias', async ({ cockroach: { db } }) => {
			await db.insert(usersMySchemaTable).values({ id: 10, name: 'Ivan' });
			await db.insert(usersTable).values({ id: 11, name: 'Hans' });

			const customerAlias = alias(usersTable, 'customer');

			const result = await db
				.select()
				.from(usersMySchemaTable)
				.leftJoin(customerAlias, eq(customerAlias.id, 11))
				.where(eq(customerAlias.id, 11));

			expect(result).toEqual([
				{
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
				},
			]);
		});

		test('mySchema :: view', async ({ cockroach: { db } }) => {
			const newYorkers1 = mySchema
				.view('new_yorkers')
				.as((qb) =>
					qb
						.select()
						.from(users2MySchemaTable)
						.where(eq(users2MySchemaTable.cityId, 1))
				);

			const newYorkers2 = mySchema
				.view('new_yorkers', {
					id: int4('id').primaryKey(),
					name: text('name').notNull(),
					cityId: int4('city_id').notNull(),
				})
				.as(
					sql`select * from ${users2MySchemaTable} where ${eq(users2MySchemaTable.cityId, 1)}`,
				);

			const newYorkers3 = mySchema
				.view('new_yorkers', {
					id: int4('id').primaryKey(),
					name: text('name').notNull(),
					cityId: int4('city_id').notNull(),
				})
				.existing();

			await db.execute(
				sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`,
			);

			await db
				.insert(citiesMySchemaTable)
				.values([{ name: 'New York' }, { name: 'Paris' }]);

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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop view ${newYorkers1}`);
		});

		test('mySchema :: materialized view', async ({ cockroach: { db } }) => {
			const newYorkers1 = mySchema
				.materializedView('new_yorkers')
				.as((qb) =>
					qb
						.select()
						.from(users2MySchemaTable)
						.where(eq(users2MySchemaTable.cityId, 1))
				);

			const newYorkers2 = mySchema
				.materializedView('new_yorkers', {
					id: int4('id').primaryKey(),
					name: text('name').notNull(),
					cityId: int4('city_id').notNull(),
				})
				.as(
					sql`select * from ${users2MySchemaTable} where ${eq(users2MySchemaTable.cityId, 1)}`,
				);

			const newYorkers3 = mySchema
				.materializedView('new_yorkers', {
					id: int4('id').primaryKey(),
					name: text('name').notNull(),
					cityId: int4('city_id').notNull(),
				})
				.existing();

			await db.execute(
				sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`,
			);

			await db
				.insert(citiesMySchemaTable)
				.values([{ name: 'New York' }, { name: 'Paris' }]);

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
				const result = await db
					.select({ name: newYorkers1.name })
					.from(newYorkers1);
				expect(result).toEqual([{ name: 'John' }, { name: 'Jane' }]);
			}

			await db.execute(sql`drop materialized view ${newYorkers1}`);
		});

		test('limit 0', async ({ cockroach: { db } }) => {
			await db.insert(usersTable).values({ name: 'John' });
			const users = await db.select().from(usersTable).limit(0);

			expect(users).toEqual([]);
		});

		test('limit -1', async ({ cockroach: { db } }) => {
			// A negative limit isn't dropped: it reaches the database, which rejects it
			const query = db.select().from(usersTable).limit(-1);
			expect(query.toSQL().params).toStrictEqual([-1]);
			await expect(query).rejects.toThrow();
		});

		test('pagination: limit', async ({ db, push }) => {
			const items = cockroachTable('pagination_1', { id: int4('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(0).toSQL()).toStrictEqual({
				sql: 'select "id" from "pagination_1" order by "pagination_1"."id" limit $1',
				params: [0],
			});
			expect(await query().limit(0)).toStrictEqual([]);
			expect(await query().limit(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(await query().limit(5)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().limit(10)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test('pagination: offset', async ({ db, push }) => {
			const items = cockroachTable('pagination_2', { id: int4('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().offset(0).toSQL()).toStrictEqual({
				sql: 'select "id" from "pagination_2" order by "pagination_2"."id" offset $1',
				params: [0],
			});
			expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
			expect(await query().offset(5)).toStrictEqual([]);
			expect(await query().offset(10)).toStrictEqual([]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6599
		test('pagination: limit with offset', async ({ db, push }) => {
			const items = cockroachTable('pagination_3', { id: int4('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () => db.select({ id: items.id }).from(items).orderBy(items.id);

			expect(query().limit(0).offset(0).toSQL()).toStrictEqual({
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
		test('pagination: placeholders', async ({ db, push }) => {
			const items = cockroachTable('pagination_4', { id: int4('id').primaryKey() });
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
		test('pagination: set operations', async ({ db, push }) => {
			const items = cockroachTable('pagination_5', { id: int4('id').primaryKey() });
			await push({ items });
			await db.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
			const query = () =>
				db.select({ id: items.id }).from(items).where(lt(items.id, 4)).union(
					db.select({ id: items.id }).from(items).where(gte(items.id, 3)),
				).orderBy(items.id);

			expect(query().offset(0).toSQL()).toStrictEqual({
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
		test('pagination: subquery fenced with offset 0', async ({ db, push }) => {
			const items = cockroachTable('pagination_6', { id: int4('id').primaryKey(), kind: text('kind').notNull() });
			await push({ items });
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

			expect(query.toSQL()).toStrictEqual({
				sql:
					'select "pagination_6"."id" from "pagination_6" inner join (select "id" from "pagination_6" where "pagination_6"."kind" = $1 offset $2) "candidates" on "candidates"."id" = "pagination_6"."id" order by "pagination_6"."id"',
				params: ['email', 0],
			});
			expect(await query).toStrictEqual([{ id: 1 }, { id: 3 }]);
		});

		test('Object keys as column names', async ({ cockroach: { db } }) => {
			// Tests the following:
			// Column with required config
			// Column with optional config without providing a value
			// Column with optional config providing a value
			// Column without config
			const users = cockroachTable('users', {
				id: bigint({ mode: 'number' })
					.primaryKey()
					.generatedByDefaultAsIdentity(),
				firstName: varchar(),
				lastName: varchar({ length: 50 }),
				admin: bool(),
			});

			await db.execute(sql`drop table if exists users`);
			await db.execute(
				sql`
					create table users (
						"id" bigint primary key generated by default as identity,
						"firstName" varchar,
						"lastName" varchar(50),
						"admin" bool
					)
				`,
			);

			try {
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
			} finally {
				await db.execute(sql`drop table if exists users`);
			}
		});

		test('proper json and jsonb handling', async ({ cockroach: { db } }) => {
			const jsonTable = cockroachTable('json_table', {
				jsonb: jsonb('jsonb').$type<{ name: string; age: number }>(),
			});

			await db.execute(sql`drop table if exists ${jsonTable}`);

			await db.execute(sql`create table ${jsonTable} (json json, jsonb jsonb)`);

			await db.insert(jsonTable).values({ jsonb: { name: 'Pete', age: 23 } });

			const result = await db.select().from(jsonTable);

			const justNames = await db
				.select({
					name2: sql<string>`${jsonTable.jsonb}->>'name'`.as('name2'),
				})
				.from(jsonTable);

			expect(result).toStrictEqual([
				{
					jsonb: { name: 'Pete', age: 23 },
				},
			]);

			expect(justNames).toStrictEqual([
				{
					name2: 'Pete',
				},
			]);
		});

		test('set json/jsonb fields with objects and retrieve with the ->> operator', async ({ cockroach: { db } }) => {
			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				jsonb: obj,
			});

			const result = await db
				.select({
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->>'string'`,
					jsonbNumberField: sql<string>`${jsonTestTable.jsonb}->>'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonbStringField: testString,
					jsonbNumberField: String(testNumber),
				},
			]);
		});

		test('set json/jsonb fields with strings and retrieve with the ->> operator', async ({ cockroach: { db } }) => {
			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				jsonb: sql`${JSON.stringify(obj)}`,
			});

			const result = await db
				.select({
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->>'string'`,
					jsonbNumberField: sql<string>`${jsonTestTable.jsonb}->>'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonbStringField: testString,
					jsonbNumberField: String(testNumber),
				},
			]);
		});

		test('set json/jsonb fields with objects and retrieve with the -> operator', async ({ cockroach: { db } }) => {
			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				jsonb: obj,
			});

			const result = await db
				.select({
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
					jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonbStringField: testString,
					jsonbNumberField: testNumber,
				},
			]);
		});

		test('set json/jsonb fields with strings and retrieve with the -> operator', async ({ cockroach: { db } }) => {
			const obj = { string: 'test', number: 123 };
			const { string: testString, number: testNumber } = obj;

			await db.insert(jsonTestTable).values({
				jsonb: sql`${JSON.stringify(obj)}`,
			});

			const result = await db
				.select({
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
					jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonbStringField: testString,
					jsonbNumberField: testNumber,
				},
			]);
		});

		test('update ... from', async ({ cockroach: { db } }) => {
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
					cities: {
						id: 2,
						name: 'Seattle',
					},
				},
			]);
		});

		test('update ... from with alias', async ({ cockroach: { db } }) => {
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

		test('update ... from with join', async ({ cockroach: { db } }) => {
			const states = cockroachTable('states', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
			});
			const cities = cockroachTable('cities', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				stateId: int4('state_id').references(() => states.id),
			});
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				cityId: int4('city_id')
					.notNull()
					.references(() => cities.id),
			});

			await db.execute(sql`drop table if exists "states" cascade`);
			await db.execute(sql`drop table if exists "cities" cascade`);
			await db.execute(sql`drop table if exists "users" cascade`);
			await db.execute(sql`
				create table "states" (
					"id" int4 primary key generated by default as identity,
					"name" text not null
				)
			`);
			await db.execute(sql`
				create table "cities" (
					"id" int4 primary key generated by default as identity,
					"name" text not null,
					"state_id" int4 references "states"("id")
				)
			`);
			await db.execute(sql`
				create table "users" (
					"id" int4 primary key generated by default as identity,
					"name" text not null,
					"city_id" int4 not null references "cities"("id")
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
					cities: {
						id: 2,
						name: 'Seattle',
						stateId: 2,
					},
					states: {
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
					cities: {
						id: 3,
						name: 'London',
						stateId: null,
					},
					states: null,
				},
			]);
		});

		test('insert into ... select', async ({ cockroach: { db } }) => {
			const notifications = cockroachTable('notifications', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				sentAt: timestamp('sent_at').notNull().defaultNow(),
				message: text('message').notNull(),
			});
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
			});
			const userNotications = cockroachTable(
				'user_notifications',
				{
					userId: int4('user_id')
						.notNull()
						.references(() => users.id, { onDelete: 'cascade' }),
					notificationId: int4('notification_id')
						.notNull()
						.references(() => notifications.id, {
							onDelete: 'cascade',
						}),
				},
				(t) => [primaryKey({ columns: [t.userId, t.notificationId] })],
			);

			await db.execute(sql`drop table if exists notifications`);
			await db.execute(sql`drop table if exists users`);
			await db.execute(sql`drop table if exists user_notifications`);
			await db.execute(sql`
				create table notifications (
					id int4 primary key generated by default as identity,
					sent_at timestamp not null default now(),
					message text not null
				)
			`);
			await db.execute(sql`
				create table users (
					id int4 primary key generated by default as identity,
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

		test('insert into ... select with keys in different order', async ({ cockroach: { db } }) => {
			const users1 = cockroachTable('users1', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users2 = cockroachTable('users2', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists users1`);
			await db.execute(sql`drop table if exists users2`);
			await db.execute(sql`
				create table users1 (
					id int4 primary key,
					name text not null
				)
			`);
			await db.execute(sql`
				create table users2 (
					id int4 primary key,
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

		// https://github.com/drizzle-team/drizzle-orm/issues/3608
		test('insert into ... select with generated column', async ({ cockroach: { db } }) => {
			const users1 = cockroachTable('users1_iswgc', {
				id: int4('id').generatedAlwaysAsIdentity().primaryKey(),
				name: text('name').notNull(),
			});
			const users2 = cockroachTable('users2_iswgc', {
				id: int4('id').generatedAlwaysAsIdentity().primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists users1_iswgc`);
			await db.execute(sql`drop table if exists users2_iswgc`);
			await db.execute(sql`
				create table users1_iswgc (
					id int4 primary key generated always as identity,
					name text not null
				)
			`);
			await db.execute(sql`
				create table users2_iswgc (
					id int4 primary key generated always as identity,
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
			db.insert(users2).select(db.select({ name: users1.name, id: users1.id }).from(users1));
			// @ts-expect-error
			expect(() => db.insert(users2).select(db.select({ name: users1.name, unknown: users1.id }).from(users1)))
				.toThrowError();
		});

		test('policy', () => {
			{
				const policy = cockroachPolicy('test policy');

				expect(is(policy, CockroachPolicy)).toBe(true);
				expect(policy.name).toBe('test policy');
			}

			{
				const policy = cockroachPolicy('test policy', {
					as: 'permissive',
					for: 'all',
					to: 'public',
					using: sql`1=1`,
					withCheck: sql`1=1`,
				});

				expect(is(policy, CockroachPolicy)).toBe(true);
				expect(policy.name).toBe('test policy');
				expect(policy.as).toBe('permissive');
				expect(policy.for).toBe('all');
				expect(policy.to).toBe('public');
				const dialect = new CockroachDialect();
				expect(is(policy.using, SQL)).toBe(true);
				expect(dialect.sqlToQuery(policy.using!).sql).toBe('1=1');
				expect(is(policy.withCheck, SQL)).toBe(true);
				expect(dialect.sqlToQuery(policy.withCheck!).sql).toBe('1=1');
			}

			{
				const policy = cockroachPolicy('test policy', {
					to: 'custom value',
				});

				expect(policy.to).toBe('custom value');
			}

			{
				const p1 = cockroachPolicy('test policy');
				const p2 = cockroachPolicy('test policy 2', {
					as: 'permissive',
					for: 'all',
					to: 'public',
					using: sql`1=1`,
					withCheck: sql`1=1`,
				});
				const table = cockroachTable(
					'table_with_policy',
					{
						id: int4('id').primaryKey(),
						name: text('name').notNull(),
					},
					() => [p1, p2],
				);
				const config = getTableConfig(table);
				expect(config.policies).toHaveLength(2);
				expect(config.policies[0]).toBe(p1);
				expect(config.policies[1]).toBe(p2);
			}
		});

		test('Enable RLS function', () => {
			const usersWithRLS = cockroachTable('users', {
				id: int4(),
			}).enableRLS();

			const config1 = getTableConfig(usersWithRLS);

			const usersNoRLS = cockroachTable('users', {
				id: int4(),
			});

			const config2 = getTableConfig(usersNoRLS);

			expect(config1.enableRLS).toBeTruthy();
			expect(config2.enableRLS).toBeFalsy();
		});

		test('$count separate', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

		test('$count embedded', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

			const count = await db
				.select({
					count: db.$count(countTestTable),
				})
				.from(countTestTable);

			await db.execute(sql`drop table ${countTestTable}`);

			expect(count).toStrictEqual([
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
				{ count: 4 },
			]);
		});

		test('$count separate reuse', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

		test('$count embedded reuse', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

		test('$count separate with filters', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

		test('$count embedded with filters', async ({ cockroach: { db } }) => {
			const countTestTable = cockroachTable('count_test', {
				id: int4('id').notNull(),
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

			const count = await db
				.select({
					count: db.$count(countTestTable, gt(countTestTable.id, 1)),
				})
				.from(countTestTable);

			await db.execute(sql`drop table ${countTestTable}`);

			expect(count).toStrictEqual([
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
				{ count: 3 },
			]);
		});

		test('insert multiple rows into table with generated identity column', async ({ cockroach: { db } }) => {
			const identityColumnsTable = cockroachTable('identity_columns_table', {
				id: int4('id').generatedAlwaysAsIdentity(),
				id1: int4('id1').generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
			});

			// not passing identity columns
			await db.execute(sql`drop table if exists ${identityColumnsTable}`);
			await db.execute(
				sql`create table ${identityColumnsTable} ("id" int4 generated always as identity, "id1" int4 generated by default as identity, "name" text)`,
			);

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
			await db.execute(
				sql`create table ${identityColumnsTable} ("id" int4 generated always as identity, "id1" int4 generated by default as identity, "name" text)`,
			);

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
		});

		test('insert as cte', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null)`,
			);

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

		test('update as cte', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				name: text('name').notNull(),
				age: int4('age').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null, age int4 not null)`,
			);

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

		test('delete as cte', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null)`,
			);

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

		test('sql operator as cte', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users', {
				id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(
				sql`create table ${users} (id int4 not null primary key generated by default as identity, name text not null)`,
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

		test('cross join', async ({ cockroach: { db } }) => {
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

		test('left join (lateral)', async ({ cockroach: { db } }) => {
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

		test('inner join (lateral)', async ({ cockroach: { db } }) => {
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

		test('cross join (lateral)', async ({ cockroach: { db } }) => {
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

		test('column.as', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_column_as', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				cityId: int4('city_id').references(() => cities.id),
			});

			const cities = cockroachTable('cities_column_as', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
			});

			const ucView = cockroachView('cities_users_column_as_view').as((qb) =>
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

			await db.execute(sql`CREATE TABLE ${cities} (
				"id" INT4 PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY,
				"name" TEXT NOT NULL
			);`);

			await db.execute(sql`CREATE TABLE ${users} (
				"id" INT4 GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
				"name" TEXT NOT NULL,
				"city_id"  INT4 REFERENCES ${cities}("id") 
			);`);

			await db.execute(
				sql`CREATE VIEW ${ucView} AS SELECT ${users.id} as "user_id", ${cities.id} as "city_id", ${users.name} as "user_name", ${cities.name} as "city_name" FROM ${users} LEFT JOIN ${cities} ON ${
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
		});

		test('select from a many subquery', async ({ cockroach: { db } }) => {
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

		test('select from a one subquery', async ({ cockroach: { db } }) => {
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

		test('test $onUpdateFn and $onUpdate works with sql value', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_on_update', {
				id: int4('id').primaryKey().generatedByDefaultAsIdentity(),
				name: text('name').notNull(),
				updatedAt: timestamp('updated_at', { mode: 'date' })
					.notNull()
					.$onUpdate(() => sql`now()`),
			});

			await db.execute(sql`DROP TABLE IF EXISTS ${users}`);
			await db.execute(sql`CREATE TABLE ${users} (
				id INT4 PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY,
				name TEXT NOT NULL,
				updated_at TIMESTAMPTZ NOT NULL
			);`);

			const insertResp = await db
				.insert(users)
				.values({
					name: 'John',
				})
				.returning({
					updatedAt: users.updatedAt,
				});
			// now() has microsecond precision. 100 ms rather than less leaves room for a database server whose clock is a
			// few milliseconds off this process's (Docker on macOS runs it in a VM).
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

			expect(insertResp[0]?.updatedAt.getTime() ?? 0).lessThan(now);
			expect(updateResp[0]?.updatedAt.getTime() ?? 0).greaterThan(now);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5780
		test('$onUpdateFn called only when needed', async ({ cockroach: { db } }) => {
			let counter = 0;
			const table = cockroachTable('on_update_call_test', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
				inc: int4('inc').$onUpdateFn(() => counter++),
			});

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(sql`create table ${table} (
				id int4 primary key,
				name text not null,
				inc int4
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

		test('placeholder + sql dates', async ({ cockroach: { db } }) => {
			const dateTable = cockroachTable('dates_placeholder_test', (t) => ({
				id: t.int4('id').primaryKey().notNull(),
				date: t.date('date', { mode: 'date' }).notNull(),
				dateStr: t.date('date_str', { mode: 'string' }).notNull(),
				timestamp: t.timestamp('timestamp', { mode: 'date' }).notNull(),
				timestampStr: t
					.timestamp('timestamp_str', { mode: 'string' })
					.notNull(),
			}));

			await db.execute(sql`DROP TABLE IF EXISTS ${dateTable};`);
			await db.execute(sql`CREATE TABLE ${dateTable} (
			${sql.identifier('id')} INT4 PRIMARY KEY NOT NULL,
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

		test('all types', async ({ db, push }) => {
			const { en, allTypesTable } = makeAllTypes('all_types_pg', 'en_pg');
			await push({ en, allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const rawRes = await db.select().from(allTypesTable);

			expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
			expect(rawRes).toStrictEqual([allTypesData]);
			await assertJsonNodes(db, allTypesTable, [allTypesData]);

			await assertAllTypesUnions(db, allTypesTable);
			await assertAllTypesBounds(db);
			await assertAllTypesNullArrayElements(db);
			await assertAllTypesTemporalBounds(db);
		});

		test('all types ~codecs~', async ({ createDB, push }) => {
			const db = createDB({ allTypesTable, ...boundsSchema }, (r) => ({
				...allTypesRelations(r),
				...boundsRelations(r),
			}));
			await push({ en: allTypesEnum, allTypesTable });

			await db.insert(allTypesTable).values(allTypesData);

			const session = (<any> db).session as CockroachSession;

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

		// https://github.com/drizzle-team/drizzle-orm/issues/6496
		test('all types ~codecs~ - DMY / MDY DateStyle session', async ({ createDB }) => {
			const db = createDB({ ...boundsSchema }, boundsRelations);

			await assertAllTypesTemporalBoundsInSessions(db, { rqb: true, sessions: sessionDateStyles });
		});

		test('all types ~json~', async ({ db, push }) => {
			const table = cockroachTable('all_types_json', {
				id: int4('id').primaryKey(),
				jsonb: jsonb('jsonb'),
			});
			await push({ table });

			const { input, output } = jsonRows(['jsonb']);

			await db.insert(table).values(input);

			// json text as the database stores it, read without decoding
			const stored = await db.select({
				id: table.id,
				jsonb: sql<string>`${table.jsonb}::text`,
			}).from(table).orderBy(table.id);

			expect(await db.select().from(table).orderBy(table.id)).toStrictEqual(output);
			expect(parseStoredJson(stored)).toStrictEqual(output);
		});

		test('generated always columns', async ({ cockroach: { db } }) => {
			await db.execute(sql`
				CREATE TABLE "gen_columns" (
					id int4,
					gen1 int4 generated always as (1) stored
				);
			`);

			const genColumns = cockroachTable('gen_columns', {
				id: int4(),
				gen1: int4().generatedAlwaysAs(sql`1`),
			});

			expect(db.insert(genColumns).values({ id: 1 })).resolves;
		});

		test('sql.identifier escape', async () => {
			const dialect = new CockroachDialect();
			const userInput = 'id" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
			const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
			const str = dialect.sqlToQuery(query);
			expect(str.sql).toBe(
				'SELECT * FROM "users" ORDER BY "id"" ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--" ASC',
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/4612
		test('select with inline params in sql', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_115', {
				id: int4('id').primaryKey(),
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

		// https://github.com/drizzle-team/drizzle-orm/issues/4464
		test('db.execute modes', async ({ cockroach: { db } }) => {
			const users = cockroachTable('users_execute_modes', {
				id: int4('id').primaryKey(),
				name: text('name').notNull(),
			});

			await db.execute(sql`drop table if exists "users_execute_modes"`);
			await db.execute(sql`create table "users_execute_modes" ("id" int4 primary key, "name" text not null)`);

			try {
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

				const rRaw = await db.execute(sql`select ${users.id} from ${users} order by ${users.id}`);
				expect(rRaw.rows).toStrictEqual([{ id: 1 }, { id: 2 }]);
			} finally {
				await db.execute(sql`drop table if exists "users_execute_modes"`);
			}
		});

		test('Query error wrapping', async ({ cockroach: { db } }) => {
			await expect(db.insert(users2Table).values([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]))
				.rejects.toBeInstanceOf(DrizzleQueryError);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5939
		test('Query error params', async ({ createDB }) => {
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
		test('Query error params - transaction', async ({ createDB }) => {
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

		test('Mappers: correct mappers enabled', async ({ db, createDB }) => {
			const dialect: CockroachDialect = (<any> db).dialect;
			const jitDialect: CockroachDialect = (<any> createDB({}, () => ({}), true)).dialect;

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
			test(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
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
					id: t.int4().primaryKey(),
					name: t.text().notNull(),
					createdAt: t.timestamp('createdAt', { withTimezone: true }).notNull(),
					createdAtStr: t.timestamp('createdAtStr', { mode: 'string', withTimezone: true }).notNull(),
					arrCreatedAt: t.timestamp('arrCreatedAt', { withTimezone: true }).notNull().array(),
					arrCreatedAtStr: t.timestamp('arrCreatedAtStr', { mode: 'string', withTimezone: true }).notNull().array(),
					cus: codecBypass('cus').notNull(),
					arrCus: codecBypass('arrCus').notNull().array(),
				}));

				const usersView = mappersView(jit)('users_823_v').as((qb) =>
					qb.select({
						...getColumns(users),
						max: max(users.createdAt).as('max'),
						maxStr: max(users.createdAtStr).as('maxStr'),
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

				const exDateStr = '1970-01-16 16:45:46.351+00';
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
					maxStr: max(users.createdAtStr).as('maxStr'),
					sq: db.select({ createdAt: users.createdAt }).from(users).as('sq'),
					sqAliased: db.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
					sqTag: db.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
						.as('sq_tag'),
				}).from(users).groupBy(users.id);

				const viewRes = await db.select().from(usersView);

				// no `arrMax`/`arrMaxStr` in the extras either: cockroach has no aggregate over array types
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

				const cols = {
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					arrCreatedAt: [exDate],
					arrCreatedAtStr: [exDateStr],
					cus: exDate,
					arrCus: [exDate],
				};
				// no `arrMax`/`arrMaxStr`: cockroach has no aggregate over array types
				// ("unknown signature: max(timestamptz[])"), unlike postgres
				const aggregates = { max: exDate, maxStr: exDateStr };
				const subqueries = { sq: exDate, sqAliased: exDate, sqTag: 'tag-1' };

				expect(res).toStrictEqual([{ ...cols, ...aggregates, ...subqueries }]);
				expect(viewRes).toStrictEqual([{ ...cols, ...aggregates, ...subqueries }]);

				// the custom type's own hooks are what ran for the json-shaped read
				expect(customCast).toBeTruthy();
				expect(customMap).toBeTruthy();

				expect(nested).toStrictEqual({ ...cols, ...aggregates, self: { ...cols, ...aggregates } });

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

			// https://github.com/drizzle-team/drizzle-orm/issues/1603
			test(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ cockroach: { db: defaultDb }, push, createDB }) => {
				const orgs = mappersTable(jit)('issue1603_orgs', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
				}));
				const branding = mappersTable(jit)('issue1603_branding', (t) => ({
					id: t.int4('id').primaryKey(),
					orgId: t.int4('org_id').references(() => orgs.id),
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

			test(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_1', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				const result = await db.select().from(users);

				expect(result).toStrictEqual([]);
			});

			test(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_2', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]).returning();

				const selected = await db.select({ name: users.name }).from(users);

				expect(selected).toStrictEqual([{ name: 'First' }]);
			});

			test(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_3', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

				await db.insert(users).values([{
					id: 1,
					name: 'First',
					createdAt: mappersDate,
				}]).returning();

				const selected = await db.select({ isBanned: users.isBanned }).from(users);

				expect(selected).toStrictEqual([{ isBanned: null }]);
			});

			test(`Mappers: insert returning all + select + update returning + delete returning${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_4', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				await push({ users });
				const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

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

				const selected = await db.select().from(users).orderBy(users.id);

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

			test(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_5', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				const posts = mappersTable(jit)('mappers_posts_1', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
					content: t.text('content'),
				}));

				const internalStaff = mappersTable(jit)('internal_staff_qm1', {
					userId: int4('user_id').notNull().primaryKey(),
				});

				const ticket = mappersTable(jit)('ticket_qm1', {
					staffId: int4('staff_id').notNull(),
				});

				const notes = mappersTable(jit)('mappers_notes_1', (t) => ({
					id: t.int4('id').primaryKey(),
					ownerId: t.bigint('owner_id', { mode: 'number' }).references(() => users.id),
					body: t.text('body'),
				}));

				await push({ users, posts, internalStaff, ticket, notes });
				const db = jit ? createDB({ users, posts, internalStaff, ticket, notes }, () => ({}), true) : defaultDb;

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
				).orderBy(users.id);
				const subq = db
					.select()
					.from(internalStaff)
					.leftJoin(users, eq(internalStaff.userId, users.id))
					.as('internal_staff');
				const selected6 = await db
					.select()
					.from(ticket)
					.leftJoin(subq, eq(subq.internal_staff_qm1.userId, ticket.staffId))
					.orderBy(ticket.staffId);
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

			test(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('mappers_users_6', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				const posts = mappersTable(jit)('mappers_posts_2', (t) => ({
					id: t.int4('id').primaryKey(),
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
					orderBy: { id: 'asc' },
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

			test(`Mappers: deep nullification of joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
				const users = mappersTable(jit)('mappers_users_dn', (t) => ({
					id: t.bigint('id', { mode: 'number' }).primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', {
						withTimezone: true,
						mode: 'date',
					}).notNull(),
					isBanned: t.bool('is_banned'),
				}));

				const internalStaff = mappersTable(jit)('internal_staff_qm_dn', {
					userId: int4('user_id').notNull().primaryKey(),
				});

				const ticket = mappersTable(jit)('ticket_qm_dn', {
					staffId: int4('staff_id').notNull(),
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
					.leftJoin(subq, eq(subq.internal_staff_qm_dn.userId, ticket.staffId))
					.orderBy(ticket.staffId);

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

			test(`Mappers: deep nullification through views and inner folds${jit ? ' - Jit mappers' : ''}`, async ({ cockroach: { db }, createDB }) => {
				await runDeepNullification(jit ? createDB({}, () => ({}), true) : db);
			});

			test(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_kinds_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_kinds_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonObject: join nullability${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_joins_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_joins_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_auto_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_auto_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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
			test(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('sql_null_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('sql_null_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
					title: t.text('title').notNull(),
				}));
				const view = cockroachView('sql_null_view').as((qb) =>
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
			test(`Subqueries: tables, clashing columns and scalar subqueries are referenced through the source${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('sq_ref_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
				}));
				const posts = mappersTable(jit)('sq_ref_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
					title: t.text('title').notNull(),
				}));
				// `user` repeats `id` & `createdAt` columns, aliased outside of it, `title` is a correlated scalar subquery
				const view = cockroachView((jit ? 'sq_ref_view_jit' : 'sq_ref_view') as 'sq_ref_view').as((qb) =>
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

			test(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('nest_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('nest_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
					title: t.text('title').notNull(),
				}));
				const view = cockroachView('nest_view').as((qb) =>
					qb.select({
						id: posts.id,
						post: { title: posts.title },
						author: { name: users.name, bio: users.bio },
						computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
				);
				const jsonView = cockroachView('nest_json_view').as((qb) =>
					qb.select({
						id: posts.id,
						post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
						author: {
							name: users.name,
							profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile'),
						},
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
				);
				const deepView = cockroachView('nest_deep_view').as((qb) => {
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

			test(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_sq_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_sq_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_with_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_with_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonObject: joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_joined_sq_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_joined_sq_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonObject: returning${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('jo_returning_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('jo_returning_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('ja_kinds_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('ja_kinds_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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

			test(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
				const users = mappersTable(jit)('ja_sq_users', (t) => ({
					id: t.int4('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
					meta: t.jsonb('meta').$type<{ tags: string[] }>(),
				}));
				const posts = mappersTable(jit)('ja_sq_posts', (t) => ({
					id: t.int4('id').primaryKey(),
					authorId: t.int4('author_id'),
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
		}

		test('Default value priority', async ({ cockroach: { db } }) => {
			const exTbl = cockroachTable('no_default_override', {
				id: int4('id').primaryKey(),
				defSql: int4('def_sql').default(sql`1`),
				defNum: int4('def_num').default(1),
				defFn: int4('def_fn').$defaultFn(() => 1),
				defUpdFn: int4('def_upd_fn').$onUpdateFn(() => 1),
				defMix1: int4('def_mix1').default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
				defMix2: int4('def_mix2').$defaultFn(() => 2).$onUpdateFn(() => 3),
				defMix3: int4('def_mix3').default(1).$defaultFn(() => 2),
				defMix4: int4('def_mix4').default(sql`1`).$onUpdateFn(() => 3),
			});

			await db.execute(sql`drop table if exists ${exTbl}`);
			await db.execute(sql`
				create table ${exTbl} (
					id int4 primary key,
					def_sql int4 default 1,
					def_num int4 default 1,
					def_fn int4,
					def_upd_fn int4,
					def_mix1 int4 default 1,
					def_mix2 int4,
					def_mix3 int4 default 1,
					def_mix4 int4 default 1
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

		test('concat, substring expressions', async ({ db, push }) => {
			const users = cockroachTable('expr_concat_substring', {
				id: int4('id').primaryKey(),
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
				from: substring(users.first, { from: 3 }),
				for: substring(users.first, { for: 2 }),
				fromFor: substring(users.first, { from: 2, for: 3 }),
				fromSql: substring(users.first, { from: sql`${users.id} * 1.5` }),
				forSql: substring(users.first, { for: users.id }),
				fromForSql: substring(users.first, { from: sql`${users.id} * 1.5`, for: users.id }),
				bigFrom: substring(users.first, { from: 9223372036854775807n }),
				bigFor: substring(users.first, { from: 2, for: 9223372036854775807n }),
				regexp: substring(users.first, { fromPattern: 'a(.)' }),
				escaped: substring(users.first, { fromPattern: 'a#w', escape: '#' }),
				regexpSql: substring(users.first, { fromPattern: sql`'a' || '(.)'` }),
				escapedSql: substring(users.first, { fromPattern: sql`'a' || '#w'`, escape: sql`'#'` }),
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
					forSql: 'J',
					fromForSql: 'o',
					bigFrom: '',
					bigFor: 'ohnathan',
					regexp: 't',
					escaped: 'at',
					regexpSql: 't',
					escapedSql: 'at',
				},
				{
					withString: 'Jane!',
					withColumn: 'JaneRoe',
					withSql: 'Jane.',
					from: 'ne',
					for: 'Ja',
					fromFor: 'ane',
					fromSql: 'ne',
					forSql: 'Ja',
					fromForSql: 'ne',
					bigFrom: '',
					bigFor: 'ane',
					regexp: 'n',
					escaped: 'an',
					regexpSql: 'n',
					escapedSql: 'an',
				},
			]);

			const filtered = await db.select({ id: users.id }).from(users).where(
				and(eq(concat(users.first, ' Doe'), 'Johnathan Doe'), eq(substring(users.first, { from: 1, for: 4 }), 'John')),
			);

			expect(filtered).toStrictEqual([{ id: 1 }]);

			const prepared = db.select({
				withString: concat(users.first, sql.placeholder('suffix')),
				from: substring(users.first, { from: sql.placeholder('from') }),
				for: substring(users.first, { for: sql.placeholder('for') }),
				fromFor: substring(users.first, { from: sql.placeholder('from'), for: sql.placeholder('for') }),
				bigFrom: substring(users.first, { from: sql.placeholder('bigFrom') }),
				bigFor: substring(users.first, { from: sql.placeholder('from'), for: sql.placeholder('bigFor') }),
				regexp: substring(users.first, { fromPattern: sql.placeholder('pattern') }),
				escaped: substring(users.first, {
					fromPattern: sql.placeholder('escapedPattern'),
					escape: sql.placeholder('escape'),
				}),
			}).from(users).where(eq(users.id, 1)).prepare('expr_concat_substring_prepared');

			expect(
				await prepared.execute({
					suffix: '!',
					from: 2,
					for: 3,
					bigFrom: 9223372036854775807n,
					bigFor: 9223372036854775807n,
					pattern: 'a(.)',
					escapedPattern: 'a#w',
					escape: '#',
				}),
			).toStrictEqual([{
				withString: 'Johnathan!',
				from: 'ohnathan',
				for: 'Joh',
				fromFor: 'ohn',
				bigFrom: '',
				bigFor: 'ohnathan',
				regexp: 't',
				escaped: 'at',
			}]);
		});
	});
}
