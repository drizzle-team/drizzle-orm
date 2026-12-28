import {
	and,
	asc,
	avg,
	avgDistinct,
	count,
	countDistinct,
	defineRelations,
	desc,
	DrizzleError,
	DrizzleQueryError,
	eq,
	getColumns,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNull,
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
import {
	alias,
	bit,
	customType,
	date,
	decimal,
	except,
	foreignKey,
	getTableConfig,
	getViewConfig,
	int,
	intersect,
	MsSqlDialect,
	mssqlTable,
	mssqlTableCreator,
	type MsSqlTableFn,
	mssqlView,
	type MsSqlViewFn,
	nvarchar,
	primaryKey,
	real,
	text,
	union,
	unionAll,
	unique,
	varchar,
} from 'drizzle-orm/mssql-core';
import { concat, substring } from 'drizzle-orm/mssql-core/expressions';
import { drizzle, type NodeMsSqlDatabase } from 'drizzle-orm/node-mssql';
import { migrate } from 'drizzle-orm/node-mssql/migrator';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import type { ConnectionPool, IResult } from 'mssql';
import { expect, expectTypeOf } from 'vitest';
import { assertJsonNodes } from '~/json-nodes';
import { type Equal, Expect } from '~/utils';
import {
	type AllTypes,
	allTypesData,
	allTypesTable as allTypesCodecsTable,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesTemporalBoundsInSessionDateFormats,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
	createAllTypes,
	makeAllTypes,
} from './all-types';
import { fixtureReset } from './fixture-reset';
import { test } from './instrumentation';
import {
	aggregateTable,
	allPossibleColumns,
	citiesSchemaTable,
	citiesTable,
	courseCategoriesTable,
	coursesTable,
	datesTable,
	departments,
	employees,
	mySchema,
	nvarcharWithJsonTable,
	orders,
	tableWithEnums,
	users2SchemaTable,
	users2Table,
	usersMigratorTable,
	usersOnUpdate,
	usersSchemaTable,
	usersTable,
} from './schema';

// const ENABLE_LOGGING = true;

/** Tables and views of jit mapper variants: same names in another schema keep selections' keys identical, without collisions */
const mappersTable = (jit: boolean): MsSqlTableFn<string | undefined> => jit ? mySchema.table : mssqlTable;
const mappersView = (jit: boolean): MsSqlViewFn<string | undefined> => jit ? mySchema.view : mssqlView;

// Built once and reset between tests (fixtureReset); built again only when a test changed it.
const createFixture = async (client: ConnectionPool) => {
	await client.query(`drop table if exists [userstest]`);
	await client.query(`drop table if exists [nvarchar_with_json]`);
	await client.query(`drop table if exists [users2]`);
	await client.query(`drop table if exists [cities]`);
	await client.query(`drop table if exists [mySchema].[userstest]`);
	await client.query(`drop table if exists [mySchema].[users2]`);
	await client.query(`drop table if exists [mySchema].[cities]`);
	await client.query(`drop schema if exists [mySchema]`);
	await client.query(`create schema [mySchema]`);
	await client.query(`drop table if exists [table_where_is_null];`);

	await client.query(`
		create table [userstest] (
			[id] int identity primary key,
			[name] varchar(30) not null,
			[verified] bit not null default 0,
			[jsonb] text,
			[created_at] datetime not null default current_timestamp
		)
`);

	await client.query(`
		create table [nvarchar_with_json] (
		[id] int identity primary key,
		[json] nvarchar(max)
		);`);

	await client.query(`
		create table [cities] (
			[id] int primary key,
			[name] varchar(30) not null
		)`);

	await client.query(`
		create table [users2] (
			[id] int primary key,
			[name] varchar(30) not null,
			[city_id] int null foreign key references [cities]([id])
		)`);

	await client.query(`
		create table [mySchema].[userstest] (
			[id] int identity primary key,
			[name] varchar(100) not null,
			[verified] bit not null default 0,
			[jsonb] nvarchar(100),
			[created_at] datetime2(2) not null default current_timestamp
		)`);

	await client.query(`
		create table [mySchema].[cities] (
			[id] int identity primary key,
			[name] varchar(100) not null
		)`);

	await client.query(`
		create table [mySchema].[users2] (
			[id] int identity primary key,
			[name] varchar(100) not null,
			[city_id] int references [mySchema].[cities]([id])
		)`);

	await client.query(`
		create table [table_where_is_null] (
			[col1] bit,
			[col2] varchar(6)
		)`);
};

let resetFixture: () => Promise<void>;

test.beforeEach(async ({ client }) => {
	resetFixture ??= fixtureReset(
		async (query) => (await client.query(query)).recordset ?? [],
		() => createFixture(client),
	);
	await resetFixture();
});

async function setupSetOperationTest(db: NodeMsSqlDatabase<any>) {
	await db.execute(sql`drop table if exists [users2]`);
	await db.execute(sql`drop table if exists [cities]`);
	await db.execute(sql`
		create table [cities] (
			[id] int primary key,
			[name] varchar(30) not null
		)
	`);

	await db.execute(sql`
		create table [users2] (
			[id] int primary key,
			[name] varchar(30) not null,
			[city_id] int foreign key references [cities]([id])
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

async function setupAggregateFunctionsTest(db: NodeMsSqlDatabase<any>) {
	await db.execute(sql`drop table if exists [aggregate_table]`);
	await db.execute(
		sql`
			create table [aggregate_table] (
				[id] int identity primary key not null,
				[name] varchar(30) not null,
				[a] int,
				[b] int,
				[c] int,
				[null_only] int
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

test('table config: columns', async () => {
	const table = mssqlTable(
		'cities',
		{
			id: int().primaryKey().identity(),
			id1: int().primaryKey().identity({ increment: 2, seed: 3 }),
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

	// @ts-ignore
	// Drizzle ORM gives this value in runtime, but not in types.
	// After sync with Andrew, we decided to fix this with Dan later
	// That's due to architecture problems we have in columns and complex abstraction we should avoid
	// for now we are sure this value is here
	// If it's undefined - than users didn't provide any identity
	// If it's an object with seed/increment and a) both are undefined - use default identity startegy
	// b) some of them have values - use them
	// Note: you can't have only one value. Either both are undefined or both are defined
	// console.log(tableConfig.identity);

	expect(tableConfig.foreignKeys).toHaveLength(1);
	expect(tableConfig.foreignKeys[0]!.getName()).toBe('custom_fk');
});

test('table config: foreign keys name', async () => {
	const table = mssqlTable(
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
		],
	);

	const tableConfig = getTableConfig(table);

	expect(tableConfig.foreignKeys).toHaveLength(1);
	expect(tableConfig.foreignKeys[0]!.getName()).toBe('custom_fk');
});

test('table config: primary keys name', async () => {
	const table = mssqlTable(
		'cities',
		{
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		},
		(t) => [primaryKey({ columns: [t.id, t.name] })],
	);

	const tableConfig = getTableConfig(table);

	expect(tableConfig.primaryKeys).toHaveLength(1);
	expect(tableConfig.primaryKeys[0]!.getName()).toBe(undefined);
});

test('table configs: unique third param', async () => {
	const cities1Table = mssqlTable(
		'cities1',
		{
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			state: text('state'),
		},
		(t) => [
			unique().on(t.name, t.state),
			unique('custom_name1').on(t.name, t.state),
		],
	);

	const tableConfig = getTableConfig(cities1Table);

	expect(tableConfig.uniqueConstraints).toHaveLength(2);

	expect(tableConfig.uniqueConstraints[0]?.name).toBe(undefined);
	expect(tableConfig.uniqueConstraints[0]?.columns.map((t) => t.name)).toEqual([
		'name',
		'state',
	]);

	expect(tableConfig.uniqueConstraints[1]?.name).toBe('custom_name1');
	expect(tableConfig.uniqueConstraints[1]?.columns.map((t) => t.name)).toEqual([
		'name',
		'state',
	]);
});

test('table configs: unique in column', async () => {
	const cities1Table = mssqlTable('cities1', {
		id: int('id').primaryKey(),
		name: text('name').notNull().unique('unique_name'),
		state: text('state').unique('custom'),
		field: text('field').unique('custom_field'),
	});

	const tableConfig = getTableConfig(cities1Table);

	const columnName = tableConfig.columns.find((it) => it.name === 'name');
	expect(columnName?.uniqueName).toBe('unique_name');
	expect(columnName?.isUnique).toBeTruthy();

	const columnState = tableConfig.columns.find((it) => it.name === 'state');
	expect(columnState?.uniqueName).toBe('custom');
	expect(columnState?.isUnique).toBeTruthy();

	const columnField = tableConfig.columns.find((it) => it.name === 'field');
	expect(columnField?.uniqueName).toBe('custom_field');
	expect(columnField?.isUnique).toBeTruthy();
});

// https://github.com/drizzle-team/drizzle-orm/issues/661
test('raw db.execute type matches returned data', async ({ db }) => {
	const table = sql.identifier('raw_execute_types');

	await db.execute<never>(sql`drop table if exists ${table}`);

	// DDL
	const created = await db.execute<never>(
		sql`create table ${table} ([id] int primary key, [name] nvarchar(max) not null)`,
	);
	expectTypeOf(created).toEqualTypeOf<IResult<never>>();
	expect(created).toEqual(expect.objectContaining({ recordsets: [], rowsAffected: [] }));

	// `insert` without returning
	const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
	expectTypeOf(inserted).toEqualTypeOf<IResult<never>>();
	expect(inserted).toEqual(expect.objectContaining({ recordsets: [], rowsAffected: [1] }));

	// Simple select
	const selected = await db.execute<{ id: number; name: string }>(sql`select [id], [name] from ${table} order by [id]`);
	expectTypeOf(selected).toEqualTypeOf<IResult<{ id: number; name: string }>>();
	expect(selected).toEqual(expect.objectContaining({
		recordset: [{ id: 1, name: 'John' }],
		recordsets: [[{ id: 1, name: 'John' }]],
		rowsAffected: [1],
	}));

	// Multi-statement
	const multi = await db.execute(
		sql`insert into ${table} values (2, 'Jane'); select [id], [name] from ${table} order by [id]`,
	);
	expectTypeOf(multi).toEqualTypeOf<IResult<Record<string, unknown>>>();
	expect(multi).toEqual(expect.objectContaining({
		recordset: [{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }],
		recordsets: [[{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]],
		rowsAffected: [1, 2],
	}));

	await db.execute<never>(sql`drop table ${table}`);
});

test('select all fields', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const result = await db.select().from(usersTable);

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

test('select sql', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.select({
			name: sql`upper(${usersTable.name})`,
		})
		.from(usersTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('select typed sql', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.select({
			name: sql<string>`upper(${usersTable.name})`,
		})
		.from(usersTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('select distinct', async ({ db }) => {
	const usersDistinctTable = mssqlTable('users_distinct', {
		id: int('id').notNull(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${usersDistinctTable}`);
	await db.execute(
		sql`create table ${usersDistinctTable} (id int, name varchar(30))`,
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

// https://github.com/drizzle-team/drizzle-orm/issues/6673
// https://github.com/drizzle-team/drizzle-orm/issues/1603
test('select distinct ordered by cast columns', async ({ db }) => {
	const table = mssqlTable('distinct_cast_order', {
		id: int('id').notNull(),
		amount: decimal('amount', { mode: 'number', precision: 10, scale: 2 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (id int not null, amount decimal(10, 2) not null)`);

	await db.insert(table).values([
		{ id: 1, amount: 9 },
		{ id: 2, amount: 100 },
		{ id: 2, amount: 100 },
		{ id: 3, amount: 10 },
	]);

	const byAmount = await db
		.selectDistinct({ id: table.id, amount: table.amount })
		.from(table)
		.orderBy(desc(table.amount));

	expect(byAmount).toEqual([
		{ id: 2, amount: 100 },
		{ id: 3, amount: 10 },
		{ id: 1, amount: 9 },
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6673
test('order by aliased cast columns', async ({ db }) => {
	const table = mssqlTable('alias_cast_order', {
		id: int('id').notNull(),
		amount: decimal('amount', { mode: 'number', precision: 10, scale: 2 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (id int not null, amount decimal(10, 2) not null)`);

	await db.insert(table).values([
		{ id: 1, amount: 9 },
		{ id: 2, amount: 100 },
		{ id: 3, amount: 10 },
	]);

	const amountAlias = table.amount.as('amount_alias');
	const amountSql = sql<number>`${table.amount}`.mapWith(table.amount).as('amount_sql');

	const byColumnAlias = await db.select({ id: table.id, amount: amountAlias }).from(table).orderBy(desc(amountAlias));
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

test('all types', async ({ db, push }) => {
	const allTypesTable = makeAllTypes('all_types');
	await push({ allTypesTable });

	try {
		await db.insert(allTypesTable).values(allTypesData);

		const rawRes = await db.select().from(allTypesTable);

		expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
		expect(rawRes).toStrictEqual([allTypesData]);

		await assertAllTypesUnions(db, allTypesTable);
		await assertJsonNodes(db, allTypesTable, [allTypesData]);
	} finally {
		await db.execute(sql`drop table if exists ${allTypesTable}`);
	}
});

test('all types ~codecs~', async ({ client }) => {
	const db = drizzle({ client: client as any, relations: defineRelations(boundsSchema, boundsRelations) });

	await db.execute(sql`drop table if exists [all_types_codecs]`);
	await db.execute(sql.raw(createAllTypes('all_types_codecs')));

	try {
		await db.insert(allTypesCodecsTable).values(allTypesData);

		const rawRes = await db.select().from(allTypesCodecsTable);

		expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
		expect(rawRes).toStrictEqual([allTypesData]);

		await assertAllTypesBounds(db, { rqb: true });
		await assertAllTypesTemporalBounds(db, { rqb: true });
	} finally {
		await db.execute(sql`drop table if exists [all_types_codecs]`);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/6496
test('all types ~codecs~ - non-default DATEFORMAT session', async ({ client }) => {
	const db = drizzle({ client: client as any, relations: defineRelations(boundsSchema, boundsRelations) });

	await assertAllTypesTemporalBoundsInSessionDateFormats(db, { rqb: true });
});

test('all types ~codecs~ set operations', async ({ client }) => {
	const db = drizzle({ client: client as any, relations: {} as any });

	await db.execute(sql`drop table if exists [all_types_codecs]`);
	await db.execute(sql.raw(createAllTypes('all_types_codecs')));

	try {
		await db.insert(allTypesCodecsTable).values(allTypesData);

		await assertAllTypesUnions(db);
	} finally {
		await db.execute(sql`drop table if exists [all_types_codecs]`);
	}
});

test('Mappers: correct mappers enabled', async ({ db, createDB }) => {
	const dialect: MsSqlDialect = (<any> db).dialect;
	const jitDialect: MsSqlDialect = (<any> createDB({}, () => ({}), true)).dialect;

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
	// https://github.com/drizzle-team/drizzle-orm/issues/1603
	test(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
		const orgs = mappersTable(jit)('issue1603_orgs', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 256 }).notNull(),
		}));
		const branding = mappersTable(jit)('issue1603_branding', (t) => ({
			id: t.int('id').primaryKey(),
			orgId: t.int('org_id').references(() => orgs.id),
			logo: t.varchar('logo', { length: 256 }),
			panelBackground: t.varchar('panel_background', { length: 256 }),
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

	// https://github.com/drizzle-team/drizzle-orm/issues/5724
	test(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		let customCast = false;
		let customMap = false;

		const codecBypass = customType<{
			data: Date;
			driverData: string;
			jsonData: string;
		}>({
			codec: 'datetime2',
			dataType: () => 'datetime2(3)',
			forJsonSelect: (identifier, sql) => {
				customCast = true;
				return sql`convert(varchar(33), ${identifier}, 126)`;
			},
			fromJson: (v) => {
				customMap = true;
				return new Date(v + 'Z');
			},
			toDriver: (v) => v.toISOString(),
		});

		const users = mappersTable(jit)('users_823', (t) => ({
			id: t.int().primaryKey(),
			name: t.varchar({ length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			createdAtStr: t.datetime2('created_at_str', { mode: 'string', precision: 3 }).notNull(),
			cus: codecBypass('custom').notNull(),
		}));

		const usersView = mappersView(jit)('users_823_v').as((qb) =>
			qb.select({
				...getColumns(users),
				max: max(users.createdAt).as('max'),
				maxStr: max(users.createdAtStr).as('max_str'),
				sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
				sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
				sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
					.as('sq_tag'),
			}).from(users).groupBy(users.id, users.name, users.createdAt, users.createdAtStr, users.cus)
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

		const exDateStr = '1970-01-16T16:45:46.351Z';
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
		}).from(users).groupBy(users.id, users.name, users.createdAt, users.createdAtStr, users.cus);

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

		const expectedCols = {
			id: 1,
			name: 'First',
			createdAt: exDate,
			createdAtStr: exDateStr,
			cus: exDate,
		};
		const expectedRow = { ...expectedCols, max: exDate, maxStr: exDateStr };
		const expectedViewRow = { ...expectedRow, sq: exDate, sqAliased: exDate, sqTag: 'tag-1' };

		expect(res).toStrictEqual([expectedViewRow]);
		expect(viewRes).toStrictEqual([expectedViewRow]);

		expect(customCast).toBeTruthy();
		expect(customMap).toBeTruthy();

		expect(nested).toStrictEqual({ ...expectedRow, self: expectedRow });

		type ViewRow = typeof usersView.$inferSelect;
		type ViewNestedRow = {
			[K in keyof (ViewRow & { self: ViewRow | null })]: (ViewRow & { self: ViewRow | null })[K];
		};

		expectTypeOf(viewNested).toEqualTypeOf<ViewNestedRow | undefined>();

		expect(viewNested).toStrictEqual({ ...expectedViewRow, self: expectedViewRow });
	});

	test(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
		const users = mappersTable(jit)('mappers_users_1', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		await push({ users });
		const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

		const result = await db.select().from(users);

		expect(result).toStrictEqual([]);
	});

	test(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
		const users = mappersTable(jit)('mappers_users_2', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		await push({ users });
		const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

		await db.insert(users).output().values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}]);

		const selected = await db.select({ name: users.name }).from(users);

		expect(selected).toStrictEqual([{ name: 'First' }]);
	});

	test(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
		const users = mappersTable(jit)('mappers_users_3', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		await push({ users });
		const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

		await db.insert(users).output().values([{
			id: 1,
			name: 'First',
			createdAt: mappersDate,
		}]);

		const selected = await db.select({ isBanned: users.isBanned }).from(users);

		expect(selected).toStrictEqual([{ isBanned: null }]);
	});

	test(`Mappers: insert returning all + select + update returning + delete returning${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
		const users = mappersTable(jit)('mappers_users_4', (t) => ({
			id: t.bigint('id', { mode: 'number' }).primaryKey(),
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		await push({ users });
		const db = jit ? createDB({ users }, () => ({}), true) : defaultDb;

		const inserted = await db.insert(users).output().values([{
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

		const selected = await db.select().from(users).orderBy(users.id);

		const updated = await db.update(users).set({
			isBanned: false,
		}).where(eq(users.id, 2)).output();

		const deleted = await db.delete(users).output();

		expect(inserted).toStrictEqual(expect.arrayContaining([{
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
		}]));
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
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		const posts = mappersTable(jit)('mappers_posts_1', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
			content: t.varchar('content', { length: 256 }),
		}));

		const internalStaff = mappersTable(jit)('internal_staff_qm1', {
			userId: int('user_id').notNull().primaryKey(),
		});

		const ticket = mappersTable(jit)('ticket_qm1', {
			staffId: int('staff_id').notNull(),
		});

		const notes = mappersTable(jit)('mappers_notes_1', (t) => ({
			id: t.int('id').primaryKey(),
			ownerId: t.bigint('owner_id', { mode: 'number' }).references(() => users.id),
			body: t.varchar('body', { length: 256 }),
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
		}]);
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
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		const posts = mappersTable(jit)('mappers_posts_2', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
			content: t.varchar('content', { length: 256 }),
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
					with: {
						author: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`1 = 0`,
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`1 = 0`,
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
								RAW: sql`1 = 0`,
							},
						},
						authors: {
							extras: {
								sql: sql`SELECT 1`.mapWith(Number),
								sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
							},
							where: {
								RAW: sql`1 = 0`,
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
			name: t.varchar('name', { length: 256 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date' }).notNull(),
			isBanned: t.bit('is_banned'),
		}));

		const internalStaff = mappersTable(jit)('internal_staff_qm_dn', {
			userId: int('user_id').notNull().primaryKey(),
		});

		const ticket = mappersTable(jit)('ticket_qm_dn', {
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

	test(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		const users = mappersTable(jit)('jo_kinds_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_kinds_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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
			dataType: () => 'nvarchar(256)',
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_joins_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_auto_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('sql_null_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
		}));
		const view = mssqlView('sql_null_view').as((qb) =>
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
		}));
		const posts = mappersTable(jit)('sq_ref_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
		}));
		// `user` repeats `id` & `createdAt` columns, aliased outside of it, `title` is a correlated scalar subquery
		const view = mssqlView((jit ? 'sq_ref_view_jit' : 'sq_ref_view') as 'sq_ref_view').as((qb) =>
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('nest_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
		}));
		const view = mssqlView('nest_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const jsonView = mssqlView('nest_json_view').as((qb) =>
			qb.select({
				id: posts.id,
				post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
		);
		const deepView = mssqlView('nest_deep_view').as((qb) => {
			const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as('base');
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

	test(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		const users = mappersTable(jit)('jo_sq_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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

	test(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		const users = mappersTable(jit)('jo_with_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_with_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('jo_joined_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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

		const lateral = await db.select().from(posts).outerApply(lateralSq).orderBy(posts.id);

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

	test(`Mappers - JsonObject: output${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		const users = mappersTable(jit)('jo_output_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));

		await push({ users });
		const db = createDB({ users }, () => ({}), jit);

		// Neither aggregates nor subqueries are allowed in `output`
		const fields = {
			id: users.id,
			object: sql.jsonObject({
				id: users.id,
				name: users.name,
				bio: users.bio,
				createdAt: users.createdAt,
				meta: users.meta,
				upperName: sql<string>`upper(${users.name})`,
				nested: sql.jsonObject({ createdAt: users.createdAt }),
			}),
			aliased: sql.jsonObject({ name: users.name }).as('aliased'),
		};

		type Output = {
			id: number;
			object: {
				id: number;
				name: string;
				bio: string | null;
				createdAt: Date;
				meta: { tags: string[] } | null;
				upperName: string;
				nested: { createdAt: Date };
			};
			aliased: { name: string };
		};
		const expected = (user: Omit<Output['object'], 'upperName' | 'nested'>): Output => ({
			id: user.id,
			object: { ...user, upperName: user.name.toUpperCase(), nested: { createdAt: user.createdAt } },
			aliased: { name: user.name },
		});
		// Order of output rows is up to the database
		const sorted = <T extends { id: number }>(rows: T[]) => [...rows].sort((a, b) => a.id - b.id);

		const inserted = await db.insert(users).output(fields).values(jsonObjectUsers);
		expectTypeOf(inserted).toEqualTypeOf<Output[]>();
		expect(sorted(inserted)).toStrictEqual(jsonObjectUsers.map(expected));

		const updated = await db.update(users).set({ bio: 'Updated' }).output({ inserted: fields, deleted: fields }).where(
			eq(users.id, 2),
		);
		expectTypeOf(updated).toEqualTypeOf<{ inserted: Output; deleted: Output }[]>();
		expect(updated).toStrictEqual([{
			inserted: expected({ ...jsonObjectUsers[1]!, bio: 'Updated' }),
			deleted: expected(jsonObjectUsers[1]!),
		}]);

		const deleted = await db.delete(users).output(fields).where(eq(users.id, 1));
		expectTypeOf(deleted).toEqualTypeOf<Output[]>();
		expect(deleted).toStrictEqual([expected(jsonObjectUsers[0]!)]);
	});

	test(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
		const users = mappersTable(jit)('ja_kinds_users', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('ja_kinds_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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
			dataType: () => 'nvarchar(256)',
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
			id: t.int('id').primaryKey(),
			name: t.varchar('name', { length: 100 }).notNull(),
			bio: t.varchar('bio', { length: 100 }),
			createdAt: t.datetime2('created_at', { mode: 'date', precision: 3 }).notNull(),
			meta: t.nvarchar('meta', { mode: 'json', length: 'max' }).$type<{ tags: string[] }>(),
		}));
		const posts = mappersTable(jit)('ja_sq_posts', (t) => ({
			id: t.int('id').primaryKey(),
			authorId: t.int('author_id'),
			title: t.varchar('title', { length: 100 }).notNull(),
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

test('insert returning sql', async ({ db }) => {
	const result = await db.insert(usersTable).values({ name: 'John' });

	expect(result.rowsAffected[0]).toEqual(1);
});

test('delete returning sql', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db.delete(usersTable).where(eq(usersTable.name, 'John'));

	expect(users.rowsAffected[0]).toBe(1);
});

test('update returning sql', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const users = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	expect(users.rowsAffected[0]).toBe(1);
});

test('update with returning all fields', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const updatedUsers = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	const users = await db.select().from(usersTable).where(eq(usersTable.id, 1));

	expect(updatedUsers.rowsAffected[0]).toBe(1);

	expect(users[0]!.createdAt).toBeInstanceOf(Date);
	// not timezone based timestamp, thats why it should not work here
	// t.assert(Math.abs(users[0]!.createdAt.getTime() - now) < 2000);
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

test('update with returning partial', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const updatedUsers = await db
		.update(usersTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	const users = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.where(eq(usersTable.id, 1));

	expect(updatedUsers.rowsAffected[0]).toEqual(1);

	expect(users).toEqual([{ id: 1, name: 'Jane' }]);
});

test('delete with returning all fields', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const deletedUser = await db
		.delete(usersTable)
		.where(eq(usersTable.name, 'John'));

	expect(deletedUser.rowsAffected[0]).toBe(1);
});

test('delete with returning partial', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const deletedUser = await db
		.delete(usersTable)
		.where(eq(usersTable.name, 'John'));

	expect(deletedUser.rowsAffected[0]).toBe(1);
});

test('insert + select', async ({ db }) => {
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

test('json insert', async ({ db }) => {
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

test('insert with overridden default values', async ({ db }) => {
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

test('insert many', async ({ db }) => {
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

test('insert many with returning', async ({ db }) => {
	const result = await db
		.insert(usersTable)
		.values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);

	expect(result.rowsAffected[0]).toBe(4);
});

test('select with group by as field', async ({ db }) => {
	await db
		.insert(usersTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.name)
		.orderBy(usersTable.name);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('select with group by as sql', async ({ db }) => {
	await db
		.insert(usersTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(sql`${usersTable.name}`)
		.orderBy(usersTable.name);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('$default function', async ({ db }) => {
	await db.execute(sql`drop table if exists [orders]`);
	await db.execute(
		sql`
			create table [orders] (
				[id] int primary key,
				[region] text not null,
				[product] text not null,
				[amount] int not null,
				[quantity] int not null
			)
		`,
	);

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

test('$default with empty array', async ({ db }) => {
	await db.execute(sql`drop table if exists [s_orders]`);
	await db.execute(
		sql`
			create table [s_orders] (
				[id] int identity primary key,
				[region] text default ('Ukraine'),
				[product] text not null
			)
		`,
	);

	const users = mssqlTable('s_orders', {
		id: int('id').identity().primaryKey(),
		region: text('region').default('Ukraine'),
		product: text('product').$defaultFn(() => 'random_string'),
	});

	await db.insert(users).values({});
	const selectedOrder = await db.select().from(users);

	expect(selectedOrder).toEqual([
		{
			id: 1,
			region: 'Ukraine',
			product: 'random_string',
		},
	]);
});

test('select with group by as sql + column', async ({ db }) => {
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

test('select with group by as column + sql', async ({ db }) => {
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

test('select with group by complex query', async ({ db }) => {
	await db
		.insert(usersTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.id, sql`${usersTable.name}`)
		.orderBy(asc(usersTable.name))
		.offset(0)
		.fetch(1);

	expect(result).toEqual([{ name: 'Jane' }]);
});

test('build query', async ({ db }) => {
	const query = db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable)
		.groupBy(usersTable.id, usersTable.name)
		.toSQL();

	expect(query).toEqual({
		sql: `select [id], [name] from [userstest] group by [userstest].[id], [userstest].[name]`,
		params: [],
	});
});

test('Query check: Insert all defaults in 1 row', async ({ db }) => {
	const users = mssqlTable('users', {
		id: int('id').identity().primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	const query = db.insert(users).values({}).toSQL();

	expect(query).toEqual({
		sql: 'insert into [users] ([name], [state]) values (default, default)',
		params: [],
	});
});

test('Query check: Insert all defaults in multiple rows', async ({ db }) => {
	const users = mssqlTable('users', {
		id: int('id').identity().primaryKey(),
		name: text('name').default('Dan'),
		state: text('state').default('UA'),
	});

	const query = db.insert(users).values([{}, {}]).toSQL();

	expect(query).toEqual({
		sql: 'insert into [users] ([name], [state]) values (default, default), (default, default)',
		params: [],
	});
});

test('Insert all defaults in 1 row', async ({ db }) => {
	const users = mssqlTable('empty_insert_single', {
		id: int('id').identity().primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id int identity primary key, name text default ('Dan'), state text)`,
	);

	await db.insert(users).values({});

	const res = await db.select().from(users);

	expect(res).toEqual([{ id: 1, name: 'Dan', state: null }]);
});

test('Insert all defaults in multiple rows', async ({ db }) => {
	const users = mssqlTable('empty_insert_multiple', {
		id: int('id').identity().primaryKey(),
		name: text('name').default('Dan'),
		state: text('state'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id int identity primary key, name text default ('Dan'), state text)`,
	);

	await db.insert(users).values([{}, {}]);

	const res = await db.select().from(users);

	expect(res).toEqual([
		{ id: 1, name: 'Dan', state: null },
		{ id: 2, name: 'Dan', state: null },
	]);
});

test('insert sql', async ({ db }) => {
	await db.insert(usersTable).values({ name: sql`${'John'}` });
	const result = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable);
	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('partial join with alias', async ({ db }) => {
	const users = mssqlTable('usersForTest', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int primary key, name text not null)`,
	);

	try {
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
	} finally {
		await db.execute(sql`drop table if exists ${users}`);
	}
});

test('full join with alias', async ({ db }) => {
	const mssqlTable = mssqlTableCreator((name) => `prefixed_${name}`);

	const users = mssqlTable('users', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int primary key, name text not null)`,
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

test('select from alias', async ({ db }) => {
	const mssqlTable = mssqlTableCreator((name) => `prefixed_${name}`);

	const users = mssqlTable('users', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int primary key, name text not null)`,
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

test('insert with spaces', async ({ db }) => {
	await db.insert(usersTable).values({ name: sql`'Jo   h     n'` });
	const result = await db
		.select({ id: usersTable.id, name: usersTable.name })
		.from(usersTable);

	expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
});

test('prepared statement', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const statement = db
		.select({
			id: usersTable.id,
			name: usersTable.name,
		})
		.from(usersTable)
		.orderBy()
		.prepare();
	const result = await statement.execute();

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('prepared statement reuse', async ({ db }) => {
	const stmt = db
		.insert(usersTable)
		.values({
			verified: true,
			name: sql.placeholder('name'),
		})
		.prepare();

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

test('prepared statement with placeholder in .where', async ({ db }) => {
	await db.insert(usersTable).values({ name: 'John' });
	const stmt = db
		.select({
			id: usersTable.id,
			name: usersTable.name,
		})
		.from(usersTable)
		.where(eq(usersTable.id, sql.placeholder('id')))
		.prepare();
	const result = await stmt.execute({ id: 1 });

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('migrator', async ({ db }) => {
	try {
		await db.execute(sql`drop table if exists cities_migration`);
		await db.execute(sql`drop table if exists users_migration`);
		await db.execute(sql`drop table if exists users12`);
		await db.execute(sql`drop table if exists [drizzle].[__drizzle_migrations]`);

		await migrate(db, { migrationsFolder: './drizzle2/mssql' });

		await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

		const result = await db.select().from(usersMigratorTable);

		expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

		await db.execute(sql`drop table if exists cities_migration`);
		await db.execute(sql`drop table if exists users_migration`);
		await db.execute(sql`drop table if exists users12`);
	} finally {
		await db.execute(sql`drop table if exists [drizzle].[__drizzle_migrations]`);
	}
});

test('migrator : --init', async ({ db }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(
		sql`drop table if exists ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)};`,
	);
	await db.execute(
		sql`drop schema if exists ${sql.identifier(migrationsSchema)};`,
	);
	await db.execute(sql`drop table if exists ${usersMigratorTable}`);
	await db.execute(
		sql`drop table if exists ${sql.identifier('cities_migration')}`,
	);
	await db.execute(
		sql`drop table if exists ${sql.identifier('users_migration')}`,
	);

	const migratorRes = await migrate(db, {
		migrationsFolder: './drizzle2/mssql',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db
		.select({
			hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
			createdAt: sql<number>`${sql.identifier('created_at')}`
				.mapWith(Number)
				.as('created_at'),
		})
		.from(
			sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`,
		);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT 
	CASE
		WHEN EXISTS (
			SELECT 1
			FROM INFORMATION_SCHEMA.TABLES
			WHERE TABLE_SCHEMA = ${getTableConfig(usersMigratorTable).schema ?? 'dbo'} AND TABLE_NAME = ${
		getTableConfig(usersMigratorTable).name
	}) 
		THEN 1 
		ELSE 0
	END AS ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual(undefined);
	expect(meta.length).toStrictEqual(1);
	expect(!!res.recordset[0]?.tableExists).toStrictEqual(false);
});

test('migrator : --init - local migrations error', async ({ db }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(
		sql`drop table if exists ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)};`,
	);
	await db.execute(
		sql`drop schema if exists ${sql.identifier(migrationsSchema)};`,
	);
	await db.execute(sql`drop table if exists ${usersMigratorTable}`);
	await db.execute(
		sql`drop table if exists ${sql.identifier('cities_migration')}`,
	);
	await db.execute(
		sql`drop table if exists ${sql.identifier('users_migration')}`,
	);

	const migratorRes = await migrate(db, {
		migrationsFolder: './drizzle2/mssql-init',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db
		.select({
			hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
			createdAt: sql<number>`${sql.identifier('created_at')}`
				.mapWith(Number)
				.as('created_at'),
		})
		.from(
			sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`,
		);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT 
	CASE
		WHEN EXISTS (
			SELECT 1
			FROM INFORMATION_SCHEMA.TABLES
			WHERE TABLE_SCHEMA = ${getTableConfig(usersMigratorTable).schema ?? 'dbo'} AND TABLE_NAME = ${
		getTableConfig(usersMigratorTable).name
	}) 
		THEN 1 
		ELSE 0
	END AS ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual({ exitCode: 'localMigrations' });
	expect(meta.length).toStrictEqual(0);
	expect(!!res.recordset[0]?.tableExists).toStrictEqual(false);
});

test('migrator : --init - db migrations error', async ({ db }) => {
	const migrationsSchema = 'drzl_migrations_init';
	const migrationsTable = 'drzl_init';

	await db.execute(
		sql`drop table if exists ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)};`,
	);
	await db.execute(
		sql`drop schema if exists ${sql.identifier(migrationsSchema)};`,
	);
	await db.execute(sql`drop table if exists ${usersMigratorTable}`);
	await db.execute(
		sql`drop table if exists ${sql.identifier('cities_migration')}`,
	);
	await db.execute(
		sql`drop table if exists ${sql.identifier('users_migration')}`,
	);

	await migrate(db, {
		migrationsFolder: './drizzle2/mssql-init',
		migrationsSchema,
		migrationsTable,
	});

	const migratorRes = await migrate(db, {
		migrationsFolder: './drizzle2/mssql',
		migrationsTable,
		migrationsSchema,
		// @ts-ignore - internal param
		init: true,
	});

	const meta = await db
		.select({
			hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
			createdAt: sql<number>`${sql.identifier('created_at')}`
				.mapWith(Number)
				.as('created_at'),
		})
		.from(
			sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`,
		);

	const res = await db.execute<{ tableExists: boolean }>(sql`SELECT 
	CASE
		WHEN EXISTS (
			SELECT 1
			FROM INFORMATION_SCHEMA.TABLES
			WHERE TABLE_SCHEMA = ${getTableConfig(usersMigratorTable).schema ?? 'dbo'} AND TABLE_NAME = ${
		getTableConfig(usersMigratorTable).name
	}) 
		THEN 1 
		ELSE 0
	END AS ${sql.identifier('tableExists')};`);

	expect(migratorRes).toStrictEqual({ exitCode: 'databaseMigrations' });
	expect(meta.length).toStrictEqual(2);
	expect(!!res.recordset[0]?.tableExists).toStrictEqual(true);
});

test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db }) => {
	const users = mssqlTable('migration_users', {
		id: int('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: int(),
	});

	const users2 = mssqlTable('migration_users2', {
		id: int('id').primaryKey(),
		name: text().notNull(),
		email: text().notNull(),
		age: int(),
	});

	await db.execute(sql`drop schema if exists "drizzle";`);
	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop table if exists ${users2}`);

	// create migration directory
	const migrationDir = './migrations/mssql';
	if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
	mkdirSync(migrationDir, { recursive: true });

	// first branch
	mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240101010101_initial/migration.sql`,
		`CREATE TABLE [migration_users] (\n[id] INT PRIMARY KEY,\n[name] text NOT NULL,\n[email] text NOT NULL\n);`,
	);
	mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240303030303_third/migration.sql`,
		`ALTER TABLE [migration_users] ADD [age] INT;`,
	);

	await migrate(db, { migrationsFolder: migrationDir });
	await db.insert(users).values({ id: 1, name: 'John', email: '', age: 30 });
	const res1 = await db.select().from(users);

	// second migration was not applied yet
	await expect(
		db.insert(users2).values({ id: 1, name: 'John', email: '', age: 30 }),
	).rejects.toThrowError();

	// insert migration with earlier timestamp
	mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
	writeFileSync(
		`${migrationDir}/20240202020202_second/migration.sql`,
		`CREATE TABLE [migration_users2] (\n[id] INT PRIMARY KEY,\n[name] text NOT NULL,\n[email] text NOT NULL\n,[age] INT\n);`,
	);
	await migrate(db, { migrationsFolder: migrationDir });

	await db.insert(users2).values({ id: 1, name: 'John', email: '', age: 30 });
	const res2 = await db.select().from(users2);

	const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
	expect(res1).toStrictEqual(expected);
	expect(res2).toStrictEqual(expected);

	rmSync(migrationDir, { recursive: true });
});

test('migrator : a failed migration rolls back all pending ones', async ({ db }) => {
	const migrationsSchema = 'drzl_migrations_rollback';
	const migrationsTable = 'drzl_rollback';
	const migrationsFolder = './migrations/mssql-rollback';

	rmSync(migrationsFolder, { recursive: true, force: true });
	const write = (name: string, statements: string[]) => {
		mkdirSync(`${migrationsFolder}/${name}`, { recursive: true });
		writeFileSync(`${migrationsFolder}/${name}/migration.sql`, statements.join('\n--> statement-breakpoint\n'));
	};
	const readTables = async () =>
		(await db.execute<{ name: string }>(
			sql`select table_name as name from information_schema.tables where table_name like 'rollback_%' order by table_name`,
		)).recordset;
	const readMigrations = async () =>
		(await db.execute<{ name: string }>(
			sql`select name from ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)} order by id`,
		)).recordset;

	const brokenStatement = 'insert into rollback_missing values (1);';
	write('20250101000000_first', ['create table rollback_first (id int);']);
	write('20250102000000_second', ['create table rollback_second (id int);', brokenStatement]);
	write('20250103000000_third', ['create table rollback_third (id int);']);

	try {
		const config = { migrationsFolder, migrationsSchema, migrationsTable };
		await expect(migrate(db, config)).rejects.toThrow(brokenStatement);

		// One transaction for all of them, so the first one is rolled back too
		expect(await readTables()).toEqual([]);
		expect(await readMigrations()).toEqual([]);

		// fix second migration
		write('20250102000000_second', [
			'create table rollback_second (id int);',
			'insert into rollback_second values (1);',
		]);
		await migrate(db, config);

		expect(await readTables()).toEqual([
			{ name: 'rollback_first' },
			{ name: 'rollback_second' },
			{ name: 'rollback_third' },
		]);
		expect(await readMigrations()).toEqual([
			{ name: '20250101000000_first' },
			{ name: '20250102000000_second' },
			{ name: '20250103000000_third' },
		]);
	} finally {
		rmSync(migrationsFolder, { recursive: true, force: true });
		await db.execute(sql`drop table if exists rollback_first, rollback_second, rollback_third`);
	}
});

test('insert via db.execute + select via db.execute', async ({ db }) => {
	await db.execute(
		sql`insert into ${usersTable} (${new Name(usersTable.name.name)}) values (${'John'})`,
	);

	const result = await db.execute<{ id: number; name: string }>(
		sql`select id, name from ${usersTable}`,
	);
	expect(result.recordset).toEqual([{ id: 1, name: 'John' }]);
});

test('insert via db.execute w/ query builder', async ({ db }) => {
	const inserted = await db.execute(
		db.insert(usersTable).values({ name: 'John' }),
	);
	expect(inserted.rowsAffected[0]).toBe(1);
});

test('insert + select all possible dates', async ({ db }) => {
	await db.execute(sql`drop table if exists [datestable]`);
	await db.execute(
		sql`
			create table [datestable] (
				[date] date,
				[date_as_string] date,
				[time] time,
				[time_as_string] time,
				[datetime] datetime,
				[datetime_as_string] datetime,
			)
		`,
	);

	const date = new Date('2022-11-11');

	await db.insert(datesTable).values({
		date: date,
		dateAsString: '2022-11-11',
		time: date,
		timeAsString: '12:12:12',
		datetime: date,
		datetimeAsString: '2022-11-11 12:12:12',
	});

	const res = await db.select().from(datesTable);

	expect(res[0]?.date).toBeInstanceOf(Date);
	expect(res[0]?.datetime).toBeInstanceOf(Date);
	expect(typeof res[0]?.dateAsString).toBe('string');
	expect(typeof res[0]?.datetimeAsString).toBe('string');

	expect(res).toEqual([
		{
			date: new Date('2022-11-11'),
			dateAsString: '2022-11-11',
			time: new Date('1970-01-01T00:00:00Z'),
			datetime: new Date('2022-11-11'),
			datetimeAsString: '2022-11-11T12:12:12.000Z',
			timeAsString: '12:12:12.000',
		},
	]);

	await db.execute(sql`drop table if exists [datestable]`);
});

test('Mssql enum test case #1', async ({ db }) => {
	await db.execute(sql`drop table if exists [enums_test_case]`);

	await db.execute(sql`
		create table [enums_test_case] (
			[id] int primary key,
			[enum1] text not null,
			[enum2] text default 'a',
			[enum3] text not null default 'b'
		)
	`);

	const tableWithEnums = mssqlTable('enums_test_case', {
		id: int('id').primaryKey(),
		enum1: varchar('enum1', { enum: ['a', 'b', 'c'] }).notNull(),
		enum2: varchar('enum2', { enum: ['a', 'b', 'c'] }).default('a'),
		enum3: varchar('enum3', { enum: ['a', 'b', 'c'] })
			.notNull()
			.default('b'),
	});

	await db.insert(tableWithEnums).values([
		{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
		{ id: 2, enum1: 'a', enum3: 'c' },
		{ id: 3, enum1: 'a' },
	]);

	const res = await db.select().from(tableWithEnums);

	await db.execute(sql`drop table [enums_test_case]`);

	expect(res).toEqual([
		{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
		{ id: 2, enum1: 'a', enum2: 'a', enum3: 'c' },
		{ id: 3, enum1: 'a', enum2: 'a', enum3: 'b' },
	]);
});

test('left join (flat object fields)', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'Paris' },
		{ id: 2, name: 'London' },
	]);

	await db.insert(users2Table).values([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 2, name: 'Jane' },
	]);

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
		{ userId: 1, userName: 'John', cityId: 1, cityName: 'Paris' },
		{ userId: 2, userName: 'Jane', cityId: null, cityName: null },
	]);
});

test('left join (grouped fields)', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'Paris' },
		{ id: 2, name: 'London' },
	]);

	await db.insert(users2Table).values([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 2, name: 'Jane' },
	]);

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
			city: { id: 1, name: 'Paris', nameUpper: 'PARIS' },
		},
		{
			id: 2,
			user: { name: 'Jane', nameUpper: 'JANE' },
			city: null,
		},
	]);
});

test('left join (all fields)', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'Paris' },
		{ id: 2, name: 'London' },
	]);

	await db.insert(users2Table).values([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 2, name: 'Jane' },
	]);

	const res = await db
		.select()
		.from(users2Table)
		.leftJoin(citiesTable, eq(users2Table.cityId, citiesTable.id));

	expect(res).toEqual([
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

test('join subquery', async ({ db }) => {
	await db.execute(sql`drop table if exists [courses]`);
	await db.execute(sql`drop table if exists [course_categories]`);

	await db.execute(
		sql`
			create table [course_categories] (
				[id] int identity primary key,
				[name] varchar(50) not null
			)
		`,
	);

	await db.execute(
		sql`
			create table [courses] (
				[id] int identity primary key,
				[name] varchar(50) not null,
				[category_id] int references [course_categories]([id])
			)
		`,
	);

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
			total: sql<number>`count(${courseCategoriesTable.id})`.as('count'),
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

	await db.execute(sql`drop table if exists [courses]`);
	await db.execute(sql`drop table if exists [course_categories]`);
});

test('with ... select', async ({ db }) => {
	await db.execute(sql`drop table if exists [orders]`);
	await db.execute(
		sql`
			create table [orders] (
				[id] int primary key,
				[region] varchar(50) not null,
				[product] varchar(50) not null,
				[amount] int not null,
				[quantity] int not null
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
			productUnits: sql<number>`cast(sum(${orders.quantity}) as int)`,
			productSales: sql<number>`cast(sum(${orders.amount}) as int)`,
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

test('select from subquery sql', async ({ db }) => {
	await db.insert(users2Table).values([
		{ id: 1, name: 'John' },
		{ id: 2, name: 'Jane' },
	]);

	const sq = db
		.select({
			name: sql<string>`concat(${users2Table.name}, ' modified')`.as('name'),
		})
		.from(users2Table)
		.as('sq');

	const res = await db.select({ name: sq.name }).from(sq);

	expect(res).toEqual([{ name: 'John modified' }, { name: 'Jane modified' }]);
});

test('select a field without joining its table', ({ db }) => {
	expect(() => db.select({ name: users2Table.name }).from(usersTable).prepare()).toThrowError();
});

test('select all fields from subquery without alias', ({ db }) => {
	const sq = db
		.$with('sq')
		.as(
			db
				.select({ name: sql<string>`upper(${users2Table.name})` })
				.from(users2Table),
		);

	expect(() => db.select().from(sq).prepare()).toThrowError();
});

test('sql.Aliased in cte', async ({ db }) => {
	const users = mssqlTable('users_109_sqla', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`DROP TABLE IF EXISTS ${users}`);
	await db.execute(sql`CREATE TABLE ${users} (
		id INT PRIMARY KEY,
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
		.innerJoin(sq2, sql`1 = 1`);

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

test('select count()', async ({ db }) => {
	await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

	const res = await db.select({ count: sql`count(*)` }).from(usersTable);

	expect(res).toEqual([{ count: 2 }]);
});

test('having', async ({ db }) => {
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
		{ id: 3, name: 'Jack', cityId: 2 },
	]);

	const result = await db
		.select({
			id: citiesTable.id,
			name: sql<string>`upper(${citiesTable.name})`.as('upper_name'),
			usersCount: sql<number>`count(${users2Table.id})`.as('users_count'),
		})
		.from(citiesTable)
		.leftJoin(users2Table, eq(users2Table.cityId, citiesTable.id))
		.where(({ name }) => sql`len(${name}) >= 3`)
		.groupBy(citiesTable.id, citiesTable.name)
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

test('view', async ({ db }) => {
	const newYorkers1 = mssqlView('new_yorkers').as((qb) =>
		qb.select().from(users2Table).where(eq(users2Table.cityId, 1))
	);

	const newYorkers2 = mssqlView('new_yorkers', {
		id: int('id').identity().primaryKey(),
		name: text('name').notNull(),
		cityId: int('city_id').notNull(),
	}).as(sql`select * from ${users2Table} where ${eq(users2Table.cityId, 1)}`);

	const newYorkers3 = mssqlView('new_yorkers', {
		id: int('id').identity().primaryKey(),
		name: text('name').notNull(),
		cityId: int('city_id').notNull(),
	}).existing();

	await db.execute(
		sql`create view new_yorkers as ${getViewConfig(newYorkers1).query}`,
	);

	await db.insert(citiesTable).values([
		{ id: 1, name: 'New York' },
		{ id: 2, name: 'Paris' },
	]);

	await db.insert(users2Table).values([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 2, name: 'Jane', cityId: 1 },
		{ id: 3, name: 'Jack', cityId: 2 },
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

test('select from raw sql', async ({ db }) => {
	const result = await db
		.select({
			id: sql<number>`id`,
			name: sql<string>`name`,
		})
		.from(sql`(select 1 as id, 'John' as name) as users`);

	Expect<Equal<{ id: number; name: string }[], typeof result>>;

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('select from raw sql with joins', async ({ db }) => {
	const result = await db
		.select({
			id: sql<number>`users.id`,
			name: sql<string>`users.name`,
			userCity: sql<string>`users.city`,
			cityName: sql<string>`cities.name`,
		})
		.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`)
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

test('join on aliased sql from select', async ({ db }) => {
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

test('join on aliased sql from with clause', async ({ db }) => {
	const users = db.$with('users').as(
		db
			.select({
				id: sql<number>`id`.as('userId'),
				name: sql<string>`name`.as('userName'),
				city: sql<string>`city`.as('city'),
			})
			.from(sql`(select 1 as id, 'John' as name, 'New York' as city) as users`),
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

test('prefixed table', async ({ db }) => {
	const mssqlTable = mssqlTableCreator((name) => `myprefix_${name}`);

	const users = mssqlTable('test_prefixed_table_with_unique_name', {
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

test('orderBy with aliased column', ({ db }) => {
	const query = db
		.select({
			test: sql`something`.as('test'),
		})
		.from(users2Table)
		.orderBy((fields) => fields.test)
		.toSQL();

	expect(query.sql).toEqual(
		'select something as [test] from [users2] order by [test]',
	);
});

test('timestamp timezone', async ({ db }) => {
	const date = new Date(Date.parse('2020-01-01T12:34:56+07:00'));

	await db.insert(usersTable).values({ name: 'With default times' });
	await db.insert(usersTable).values({
		name: 'Without default times',
		createdAt: date,
	});
	const users = await db.select().from(usersTable);

	// check that the timestamps are set correctly for default times
	expect(Math.abs(users[0]!.createdAt.getTime() - Date.now())).toBeLessThan(
		2000,
	);

	// check that the timestamps are set correctly for non default times
	expect(Math.abs(users[1]!.createdAt.getTime() - date.getTime())).toBeLessThan(
		2000,
	);
});

test('transaction', async ({ db }) => {
	const users = mssqlTable('users_transactions', {
		id: int('id').identity().primaryKey(),
		balance: int('balance').notNull(),
	});
	const products = mssqlTable('products_transactions', {
		id: int('id').identity().primaryKey(),
		price: int('price').notNull(),
		stock: int('stock').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop table if exists ${products}`);

	await db.execute(
		sql`create table users_transactions (id int identity not null primary key, balance int not null)`,
	);
	await db.execute(
		sql`create table products_transactions (id int identity not null primary key, price int not null, stock int not null)`,
	);

	try {
		await db.insert(users).values({ balance: 100 });
		const user = await db
			.select()
			.from(users)
			.where(eq(users.id, 1))
			.then((rows) => rows[0]!);
		await db.insert(products).values({ price: 10, stock: 10 });
		const product = await db
			.select()
			.from(products)
			.where(eq(products.id, 1))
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

test('transaction - set isolation level', async ({ db }) => {
	const users = mssqlTable('users_transactions', {
		id: int('id').identity().primaryKey(),
		balance: int('balance').notNull(),
	});
	const products = mssqlTable('products_transactions', {
		id: int('id').identity().primaryKey(),
		price: int('price').notNull(),
		stock: int('stock').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop table if exists ${products}`);

	await db.execute(
		sql`create table users_transactions (id int identity not null primary key, balance int not null)`,
	);
	await db.execute(
		sql`create table products_transactions (id int identity not null primary key, price int not null, stock int not null)`,
	);

	try {
		await db.insert(users).values({ balance: 100 });
		const user = await db
			.select()
			.from(users)
			.where(eq(users.id, 1))
			.then((rows) => rows[0]!);
		await db.insert(products).values({ price: 10, stock: 10 });
		const product = await db
			.select()
			.from(products)
			.where(eq(products.id, 1))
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
		}, {
			isolationLevel: 'read committed',
		});

		const result = await db.select().from(users);

		expect(result).toEqual([{ id: 1, balance: 90 }]);
	} finally {
		await db.execute(sql`drop table if exists ${users}`);
		await db.execute(sql`drop table if exists ${products}`);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5328
test('transaction #2', async ({ url2 }) => {
	const db = drizzle(url2);
	await db.transaction(async (tx) => {
		await tx.execute('select 1;');
	});
});

test('transaction rollback', async ({ db }) => {
	const users = mssqlTable('users_transactions_rollback', {
		id: int('id').identity().primaryKey(),
		balance: int('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_transactions_rollback (id int identity not null primary key, balance int not null)`,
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

test('nested transaction', async ({ db }) => {
	const users = mssqlTable('users_nested_transactions', {
		id: int('id').identity().primaryKey(),
		balance: int('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_nested_transactions (id int identity not null primary key, balance int not null)`,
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

test('nested transaction rollback', async ({ db }) => {
	const users = mssqlTable('users_nested_transactions_rollback', {
		id: int('id').identity().primaryKey(),
		balance: int('balance').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table users_nested_transactions_rollback (id int identity not null primary key, balance int not null)`,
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

test('join subquery with join', async ({ db }) => {
	const internalStaff = mssqlTable('internal_staff', {
		userId: int('user_id').notNull(),
	});

	const customUser = mssqlTable('custom_user', {
		id: int('id').notNull(),
	});

	const ticket = mssqlTable('ticket', {
		staffId: int('staff_id').notNull(),
	});

	await db.execute(sql`drop table if exists ${internalStaff}`);
	await db.execute(sql`drop table if exists ${customUser}`);
	await db.execute(sql`drop table if exists ${ticket}`);

	await db.execute(sql`create table internal_staff (user_id integer not null)`);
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

test('subquery with view', async ({ db }) => {
	const users = mssqlTable('users_subquery_view', {
		id: int('id').identity().primaryKey(),
		name: text('name').notNull(),
		cityId: int('city_id').notNull(),
	});

	const newYorkers = mssqlView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop view if exists ${newYorkers}`);

	await db.execute(
		sql`create table ${users} (id int identity not null primary key, name text not null, city_id integer not null)`,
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

test('join view as subquery', async ({ db }) => {
	const users = mssqlTable('users_join_view', {
		id: int('id').identity().primaryKey(),
		name: text('name').notNull(),
		cityId: int('city_id').notNull(),
	});

	const newYorkers = mssqlView('new_yorkers').as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(sql`drop view if exists ${newYorkers}`);

	await db.execute(
		sql`create table ${users} (id int identity not null primary key, name text not null, city_id integer not null)`,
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

test('select iterator', async ({ db }) => {
	const users = mssqlTable('users_iterator', {
		id: int('id').identity().primaryKey(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int identity not null primary key)`,
	);

	await db.insert(users).values({});
	await db.insert(users).values({});
	await db.insert(users).values({});

	const iter = db.select().from(users).iterator();
	const result: (typeof users.$inferSelect)[] = [];

	for await (const row of iter) {
		result.push(row);
	}

	expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test('select iterator w/ prepared statement', async ({ db }) => {
	const users = mssqlTable('users_iterator', {
		id: int('id').identity({ increment: 1, seed: 1 }).primaryKey(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int identity not null primary key)`,
	);

	await db.insert(users).values({});
	await db.insert(users).values({});
	await db.insert(users).values({});

	const prepared = db.select().from(users).prepare();
	const iter = prepared.iterator();
	const result: (typeof users.$inferSelect)[] = [];

	for await (const row of iter) {
		result.push(row);
	}

	expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test('insert undefined', async ({ db }) => {
	const users = mssqlTable('usersForTests', {
		id: int('id').identity().primaryKey(),
		name: text('name'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id int identity not null primary key, name text)`,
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

test('update undefined', async ({ db }) => {
	const users = mssqlTable('usersForTests', {
		id: int('id').primaryKey(),
		name: text('name'),
	});

	await db.execute(sql`drop table if exists ${users}`);

	await db.execute(
		sql`create table ${users} (id int not null primary key, name text)`,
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

test('update with placeholder', async ({ db }) => {
	const users = mssqlTable('userstest_update_p', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
		verified: bit('verified').notNull().default(false),
	});

	await db.execute(sql`drop table if exists ${users};`);
	await db.execute(sql`create table ${users} (
				[id] int primary key,
				[name] text not null,
				[verified] bit not null default 0
			);`);

	await db.insert(users).values([
		{ id: 1, name: 'Barry', verified: false },
		{ id: 2, name: 'Alan', verified: false },
		{ id: 3, name: 'Carl', verified: false },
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
		.orderBy(asc(users.id));
	expect(result).toStrictEqual([
		{ name: 'Barry', verified: true },
		{ name: 'Alan', verified: true },
		{ name: 'Carl', verified: true },
	]);
});

// test('utc config for datetime', async ({ db }) => {
//
//
// 	await db.execute(sql`drop table if exists [datestable]`);
// 	await db.execute(
// 		sql`
// 			create table [datestable] (
// 				[datetime_utc] datetime,
// 				[datetime] datetime,
// 				[datetime_as_string] datetime
// 			)
// 		`,
// 	);
// 	const datesTable = mssqlTable('datestable', {
// 		datetimeUTC: datetime('datetime_utc', { mode: 'date' }),
// 		datetime: datetime('datetime'),
// 		datetimeAsString: datetime('datetime_as_string', { mode: 'string' }),
// 	});
//
// 	const dateObj = new Date('2022-11-11');
// 	const dateUtc = new Date('2022-11-11T12:12:12.122Z');
//
// 	await db.insert(datesTable).values({
// 		datetimeUTC: dateUtc,
// 		datetime: dateObj,
// 		datetimeAsString: '2022-11-11 12:12:12',
// 	});
//
// 	const res = await db.select().from(datesTable);
//
// 	const rawSelect = await db.execute(sql`select [datetime_utc] from [datestable]`);
// 	const selectedRow = rawSelect.recordset[0];
//
// 	expect(selectedRow.datetime_utc).toBe('2022-11-11 12:12:12.122');
// 	expect(new Date(selectedRow.datetime_utc.replace(' ').toEqual('T') + 'Z'), dateUtc);
//
// 	t.assert(res[0]?.datetime instanceof Date);
// 	t.assert(res[0]?.datetimeUTC instanceof Date);
// 	t.assert(typeof res[0]?.datetimeAsString === 'string');
//
// 	expect(res).toEqual([{
// 		datetimeUTC: dateUtc,
// 		datetime: new Date('2022-11-11'),
// 		datetimeAsString: '2022-11-11 12:12:12',
// 	}]);
//
// 	await db.execute(sql`drop table if exists [datestable]`);
// });

test('set operations (union) from query builder with subquery', async ({ db }) => {
	await setupSetOperationTest(db);
	const sq = db
		.select({ id: users2Table.id, name: users2Table.name })
		.from(users2Table)
		.as('sq');

	const result = await db
		.select({ id: citiesTable.id, name: citiesTable.name })
		.from(citiesTable)
		.union(db.select().from(sq))
		.orderBy(asc(citiesTable.name))
		.offset(0)
		.fetch(8);

	expect(result).toHaveLength(8);

	expect(result).toEqual([
		{ id: 5, name: 'Ben' },
		{ id: 3, name: 'Jack' },
		{ id: 2, name: 'Jane' },
		{ id: 6, name: 'Jill' },
		{ id: 1, name: 'John' },
		{ id: 2, name: 'London' },
		{ id: 7, name: 'Mary' },
		{ id: 1, name: 'New York' },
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
});

test('set operations (union) as function', async ({ db }) => {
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
	).orderBy(sql`name`);

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 1, name: 'John' },
		{ id: 1, name: 'New York' },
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

test('set operations (union all) from query builder', async ({ db }) => {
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
		.offset(1)
		.fetch(5);

	expect(result).toHaveLength(5);

	expect(result).toEqual([
		{ id: 1, name: 'New York' },
		{ id: 2, name: 'London' },
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
		{ id: 3, name: 'Tampa' },
	]);

	await expect(
		(async () => {
			db.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable)
				.unionAll(
					db
						.select({ name: citiesTable.name, id: citiesTable.id })
						.from(citiesTable),
				)
				.orderBy(asc(sql`id`));
		})(),
	).rejects.toThrowError();
});

test('set operations (union all) as function', async ({ db }) => {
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
	)
		.orderBy(citiesTable.id)
		.offset(0)
		.fetch(1);

	expect(result).toHaveLength(1);

	expect(result).toEqual([{ id: 1, name: 'John' }]);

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
			)
				.orderBy(citiesTable.id)
				.offset(0)
				.fetch(1);
		})(),
	).rejects.toThrowError();
});

test('set operations (intersect) from query builder', async ({ db }) => {
	await setupSetOperationTest(db);

	const result = await db
		.select({ id: citiesTable.id, name: citiesTable.name })
		.from(citiesTable)
		.intersect(
			db
				.select({ id: citiesTable.id, name: citiesTable.name })
				.from(citiesTable)
				.where(gt(citiesTable.id, 1)),
		);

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
});

test('set operations (intersect) as function', async ({ db }) => {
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
	)
		.orderBy(citiesTable.id)
		.offset(0)
		.fetch(1);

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
			)
				.orderBy(citiesTable.id)
				.offset(0)
				.fetch(1);
		})(),
	).rejects.toThrowError();
});

test('set operations (except) from query builder', async ({ db }) => {
	await setupSetOperationTest(db);

	const result = await db
		.select()
		.from(citiesTable)
		.except(db.select().from(citiesTable).where(gt(citiesTable.id, 1)));

	expect(result).toHaveLength(1);

	expect(result).toEqual([{ id: 1, name: 'New York' }]);
});

test('set operations (except) as function', async ({ db }) => {
	await setupSetOperationTest(db);

	const result = await except(
		db.select({ id: citiesTable.id, name: citiesTable.name }).from(citiesTable),
		db
			.select({ id: citiesTable.id, name: citiesTable.name })
			.from(citiesTable)
			.where(eq(citiesTable.id, 1)),
		db
			.select({ id: users2Table.id, name: users2Table.name })
			.from(users2Table)
			.where(eq(users2Table.id, 1)),
	)
		.orderBy(citiesTable.id)
		.offset(0)
		.fetch(3);

	expect(result).toHaveLength(2);

	expect(result).toEqual([
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
	]);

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
			)
				.orderBy(citiesTable.id)
				.offset(0)
				.fetch(3);
		})(),
	).rejects.toThrowError();
});

test('set operations (mixed) from query builder', async ({ db }) => {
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

	expect(result).toHaveLength(1);

	expect(result).toEqual([{ id: 1, name: 'New York' }]);

	await expect(
		(async () => {
			db.select()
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
		})(),
	).rejects.toThrowError();
});

test('set operations (mixed all) as function with subquery', async ({ db }) => {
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
	).as('sq');

	const result = await db.select().from(sq).orderBy(sq.id).offset(1).fetch(4);

	expect(result).toHaveLength(4);

	expect(result).toEqual([
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Tampa' },
		{ id: 5, name: 'Ben' },
		{ id: 6, name: 'Jill' },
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
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table)
						.where(eq(users2Table.id, 7)),
				),
				db
					.select({ name: users2Table.name, id: users2Table.id })
					.from(citiesTable)
					.where(gt(citiesTable.id, 1)),
			).orderBy(asc(sql`id`));
		})(),
	).rejects.toThrowError();
});

test('test $onUpdateFn and $onUpdate works as $default', async ({ db }) => {
	await db.execute(sql`drop table if exists ${usersOnUpdate}`);

	await db.execute(
		sql`
			create table ${usersOnUpdate} (
			id int identity not null primary key,
			[name] text not null,
			update_counter integer default 1 not null,
			updated_at datetime,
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

	const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

	const response = await db.select({ ...rest }).from(usersOnUpdate);

	expect(response).toEqual([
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

test('test $onUpdateFn and $onUpdate works updating', async ({ db }) => {
	await db.execute(sql`drop table if exists ${usersOnUpdate}`);

	await db.execute(
		sql`
			create table ${usersOnUpdate} (
			id int identity not null primary key,
			[name] text not null,
			update_counter integer default 1 not null,
			updated_at datetime,
			always_null text
			)
		`,
	);

	await db
		.insert(usersOnUpdate)
		.values([
			{ name: 'John', alwaysNull: 'this will will be null after updating' },
			{ name: 'Jane' },
			{ name: 'Jack' },
			{ name: 'Jill' },
		]);

	const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);
	const initial = await db.select({ updatedAt }).from(usersOnUpdate);

	await db
		.update(usersOnUpdate)
		.set({ name: 'Angel' })
		.where(eq(usersOnUpdate.id, 1));

	const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

	const response = await db.select({ ...rest }).from(usersOnUpdate);

	expect(response).toEqual([
		{ name: 'Angel', id: 1, updateCounter: 2, alwaysNull: null },
		{ name: 'Jane', id: 2, updateCounter: 1, alwaysNull: null },
		{ name: 'Jack', id: 3, updateCounter: 1, alwaysNull: null },
		{ name: 'Jill', id: 4, updateCounter: 1, alwaysNull: null },
	]);
	const msDelay = 250;

	expect(initial[0]?.updatedAt?.valueOf()).not.toEqual(
		justDates[0]?.updatedAt?.valueOf(),
	);

	for (const eachUser of justDates) {
		expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(Date.now() - msDelay);
	}
});

// https://github.com/drizzle-team/drizzle-orm/issues/5780
test('$onUpdateFn called only when needed', async ({ db }) => {
	let counter = 0;
	const table = mssqlTable('on_update_call_test', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
		inc: int('inc').$onUpdateFn(() => counter++),
	});

	await db.execute(sql`drop table if exists ${table}`);
	await db.execute(sql`create table ${table} (
		id int not null primary key,
		[name] text not null,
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

test('aggregate function: count', async ({ db }) => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: count() }).from(table);
	const result2 = await db.select({ value: count(table.a) }).from(table);
	const result3 = await db
		.select({ value: countDistinct(table.name) })
		.from(table);

	expect(result1[0]?.value).toEqual(7);
	expect(result2[0]?.value).toEqual(5);
	expect(result3[0]?.value).toEqual(6);
});

test('aggregate function: avg', async ({ db }) => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: avg(table.b) }).from(table);
	const result2 = await db.select({ value: avg(table.nullOnly) }).from(table);
	const result3 = await db.select({ value: avgDistinct(table.b) }).from(table);

	expect(result1[0]?.value).toEqual('33');
	expect(result2[0]?.value).toEqual(null);
	expect(result3[0]?.value).toEqual('42');
});

test('aggregate function: sum', async ({ db }) => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: sum(table.b) }).from(table);
	const result2 = await db.select({ value: sum(table.nullOnly) }).from(table);
	const result3 = await db.select({ value: sumDistinct(table.b) }).from(table);

	expect(result1[0]?.value).toEqual('200');
	expect(result2[0]?.value).toEqual(null);
	expect(result3[0]?.value).toEqual('170');
});

test('aggregate function: max', async ({ db }) => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: max(table.b) }).from(table);
	const result2 = await db.select({ value: max(table.nullOnly) }).from(table);

	expect(result1[0]?.value).toEqual(90);
	expect(result2[0]?.value).toEqual(null);
});

test('aggregate function: min', async ({ db }) => {
	const table = aggregateTable;
	await setupAggregateFunctionsTest(db);

	const result1 = await db.select({ value: min(table.b) }).from(table);
	const result2 = await db.select({ value: min(table.nullOnly) }).from(table);

	expect(result1[0]?.value).toEqual(10);
	expect(result2[0]?.value).toEqual(null);
});

test('mySchema :: select all fields', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const result = await db.select().from(usersSchemaTable);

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

test('mySchema :: select sql', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const users = await db
		.select({
			name: sql`upper(${usersSchemaTable.name})`,
		})
		.from(usersSchemaTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: select typed sql', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const users = await db
		.select({
			name: sql<string>`upper(${usersSchemaTable.name})`,
		})
		.from(usersSchemaTable);

	expect(users).toEqual([{ name: 'JOHN' }]);
});

test('mySchema :: select distinct', async ({ db }) => {
	const usersDistinctTable = mssqlTable('users_distinct', {
		id: int('id').notNull(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists ${usersDistinctTable}`);
	await db.execute(
		sql`create table ${usersDistinctTable} (id int, name varchar(30))`,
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

test('mySchema :: insert returning sql', async ({ db }) => {
	const result = await db.insert(usersSchemaTable).values({ name: 'John' });

	expect(result.rowsAffected[0]).toEqual(1);
});

test('mySchema :: delete returning sql', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const result = await db
		.delete(usersSchemaTable)
		.where(eq(usersTable.name, 'John'));

	expect(result.rowsAffected[0]).toBe(1);
});

test('mySchema :: update returning sql', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const result = await db
		.update(usersSchemaTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	expect(result.rowsAffected[0]).toBe(1);
});

test('mySchema :: update with returning all fields', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const updatedUsers = await db
		.update(usersSchemaTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	const users = await db
		.select()
		.from(usersSchemaTable)
		.where(eq(usersTable.id, 1));

	expect(updatedUsers.rowsAffected[0]).toBe(1);

	expect(users[0]!.createdAt).toBeInstanceOf(Date);
	// not timezone based timestamp, thats why it should not work here
	// t.assert(Math.abs(users[0]!.createdAt.getTime() - now) < 2000);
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

test('mySchema :: update with returning partial', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const updatedUsers = await db
		.update(usersSchemaTable)
		.set({ name: 'Jane' })
		.where(eq(usersTable.name, 'John'));

	const users = await db
		.select({ id: usersSchemaTable.id, name: usersTable.name })
		.from(usersSchemaTable)
		.where(eq(usersSchemaTable.id, 1));

	expect(updatedUsers.rowsAffected[0]).toBe(1);

	expect(users).toEqual([{ id: 1, name: 'Jane' }]);
});

test('mySchema :: delete with returning all fields', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const deletedUser = await db
		.delete(usersSchemaTable)
		.where(eq(usersTable.name, 'John'));

	expect(deletedUser.rowsAffected[0]).toBe(1);
});

test('mySchema :: delete with returning partial', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const deletedUser = await db
		.delete(usersSchemaTable)
		.where(eq(usersTable.name, 'John'));

	expect(deletedUser.rowsAffected[0]).toBe(1);
});

test('mySchema :: insert + select', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const result = await db.select().from(usersSchemaTable);
	expect(result).toEqual([
		{
			id: 1,
			name: 'John',
			verified: false,
			jsonb: null,
			createdAt: result[0]!.createdAt,
		},
	]);

	await db.insert(usersSchemaTable).values({ name: 'Jane' });
	const result2 = await db.select().from(usersSchemaTable);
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

test('mySchema :: json insert', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values({ name: 'John', jsonb: ['foo', 'bar'] });
	const result = await db
		.select({
			id: usersSchemaTable.id,
			name: usersSchemaTable.name,
			jsonb: usersSchemaTable.jsonb,
		})
		.from(usersSchemaTable);

	expect(result).toEqual([{ id: 1, name: 'John', jsonb: ['foo', 'bar'] }]);
});

test('mySchema :: insert with overridden default values', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John', verified: true });
	const result = await db.select().from(usersSchemaTable);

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

test('mySchema :: insert many', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);
	const result = await db
		.select({
			id: usersSchemaTable.id,
			name: usersSchemaTable.name,
			jsonb: usersSchemaTable.jsonb,
			verified: usersSchemaTable.verified,
		})
		.from(usersSchemaTable);

	expect(result).toEqual([
		{ id: 1, name: 'John', jsonb: null, verified: false },
		{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
		{ id: 3, name: 'Jane', jsonb: null, verified: false },
		{ id: 4, name: 'Austin', jsonb: null, verified: true },
	]);
});

test('mySchema :: insert many with returning', async ({ db }) => {
	const result = await db
		.insert(usersSchemaTable)
		.values([
			{ name: 'John' },
			{ name: 'Bruce', jsonb: ['foo', 'bar'] },
			{ name: 'Jane' },
			{ name: 'Austin', verified: true },
		]);

	expect(result.rowsAffected[0]).toBe(4);
});

test('mySchema :: select with group by as field', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(usersSchemaTable.name);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('mySchema :: select with group by as sql', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(sql`${usersSchemaTable.name}`);

	expect(result).toEqual([{ name: 'Jane' }, { name: 'John' }]);
});

test('mySchema :: select with group by as sql + column', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(sql`${usersSchemaTable.name}`, usersSchemaTable.id);

	expect(result).toEqual([
		{ name: 'John' },
		{ name: 'Jane' },
		{ name: 'Jane' },
	]);
});

test('mySchema :: select with group by as column + sql', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(usersSchemaTable.id, sql`${usersSchemaTable.name}`);

	expect(result).toEqual([
		{ name: 'John' },
		{ name: 'Jane' },
		{ name: 'Jane' },
	]);
});

test('mySchema :: select with group by complex query', async ({ db }) => {
	await db
		.insert(usersSchemaTable)
		.values([{ name: 'John' }, { name: 'Jane' }, { name: 'Jane' }]);

	const result = await db
		.select({ name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(usersSchemaTable.id, sql`${usersSchemaTable.name}`)
		.orderBy(asc(usersSchemaTable.name))
		.offset(0)
		.fetch(1);

	expect(result).toEqual([{ name: 'Jane' }]);
});

test('mySchema :: build query', async ({ db }) => {
	const query = db
		.select({ id: usersSchemaTable.id, name: usersSchemaTable.name })
		.from(usersSchemaTable)
		.groupBy(usersSchemaTable.id, usersSchemaTable.name)
		.toSQL();

	expect(query).toEqual({
		sql:
			`select [id], [name] from [mySchema].[userstest] group by [mySchema].[userstest].[id], [mySchema].[userstest].[name]`,
		params: [],
	});
});

test('mySchema :: insert sql', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: sql`${'John'}` });
	const result = await db
		.select({ id: usersSchemaTable.id, name: usersSchemaTable.name })
		.from(usersSchemaTable);
	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('mySchema :: partial join with alias', async ({ db }) => {
	const customerAlias = alias(usersSchemaTable, 'customer');

	await db
		.insert(usersSchemaTable)
		.values([{ name: 'Ivan' }, { name: 'Hans' }]);
	const result = await db
		.select({
			user: {
				id: usersSchemaTable.id,
				name: usersSchemaTable.name,
			},
			customer: {
				id: customerAlias.id,
				name: customerAlias.name,
			},
		})
		.from(usersSchemaTable)
		.leftJoin(customerAlias, eq(customerAlias.id, 2))
		.where(eq(usersSchemaTable.id, 1));

	expect(result).toEqual([
		{
			user: { id: 1, name: 'Ivan' },
			customer: { id: 2, name: 'Hans' },
		},
	]);
});

test('mySchema :: full join with alias', async ({ db }) => {
	const mssqlTable = mssqlTableCreator((name) => `prefixed_${name}`);

	const users = mssqlTable('users', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int primary key, name text not null)`,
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

test('mySchema :: select from alias', async ({ db }) => {
	const mssqlTable = mssqlTableCreator((name) => `prefixed_${name}`);

	const users = mssqlTable('users', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	await db.execute(sql`drop table if exists ${users}`);
	await db.execute(
		sql`create table ${users} (id int primary key, name text not null)`,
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

test('mySchema :: insert with spaces', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: sql`'Jo   h     n'` });
	const result = await db
		.select({ id: usersSchemaTable.id, name: usersSchemaTable.name })
		.from(usersSchemaTable);

	expect(result).toEqual([{ id: 1, name: 'Jo   h     n' }]);
});

test('mySchema :: prepared statement', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const statement = db
		.select({
			id: usersSchemaTable.id,
			name: usersSchemaTable.name,
		})
		.from(usersSchemaTable)
		.prepare();
	const result = await statement.execute();

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('mySchema :: prepared statement reuse', async ({ db }) => {
	const stmt = db
		.insert(usersSchemaTable)
		.values({
			verified: true,
			name: sql.placeholder('name'),
		})
		.prepare();

	for (let i = 0; i < 10; i++) {
		await stmt.execute({ name: `John ${i}` });
	}

	const result = await db
		.select({
			id: usersSchemaTable.id,
			name: usersSchemaTable.name,
			verified: usersSchemaTable.verified,
		})
		.from(usersSchemaTable);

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

test('mySchema :: prepared statement with placeholder in .where', async ({ db }) => {
	await db.insert(usersSchemaTable).values({ name: 'John' });
	const stmt = db
		.select({
			id: usersSchemaTable.id,
			name: usersSchemaTable.name,
		})
		.from(usersSchemaTable)
		.where(eq(usersSchemaTable.id, sql.placeholder('id')))
		.prepare();
	const result = await stmt.execute({ id: 1 });

	expect(result).toEqual([{ id: 1, name: 'John' }]);
});

test('mySchema :: insert via db.execute + select via db.execute', async ({ db }) => {
	await db.execute(
		sql`insert into ${usersSchemaTable} (${new Name(usersTable.name.name)}) values (${'John'})`,
	);

	const result = await db.execute<{ id: number; name: string }>(
		sql`select id, name from ${usersSchemaTable}`,
	);
	expect(result.recordset).toEqual([{ id: 1, name: 'John' }]);
});

test('mySchema :: insert via db.execute w/ query builder', async ({ db }) => {
	const inserted = await db.execute(
		db.insert(usersSchemaTable).values({ name: 'John' }),
	);
	expect(inserted.rowsAffected[0]).toBe(1);
});

test('mySchema :: select from tables with same name from different schema using alias', async ({ db }) => {
	await db.execute(sql`drop table if exists [userstest]`);
	await db.execute(
		sql`
			create table [userstest] (
				[id] int identity primary key,
				[name] varchar(100) not null,
				[verified] bit not null default 0,
				[jsonb] nvarchar(100),
				[created_at] datetime2(2) not null default current_timestamp
			)
		`,
	);

	await db.insert(usersSchemaTable).values({ name: 'Ivan' });
	await db.insert(usersTable).values({ name: 'Hans' });

	const customerAlias = alias(usersTable, 'customer');

	const result = await db
		.select()
		.from(usersSchemaTable)
		.leftJoin(customerAlias, eq(customerAlias.id, 1))
		.where(eq(usersSchemaTable.id, 1));

	expect(result).toEqual([
		{
			userstest: {
				id: 1,
				name: 'Ivan',
				verified: false,
				jsonb: null,
				createdAt: result[0]?.userstest.createdAt,
			},
			customer: {
				id: 1,
				name: 'Hans',
				verified: false,
				jsonb: null,
				createdAt: result[0]?.customer!.createdAt,
			},
		},
	]);
});

test('mySchema :: Mssql enum test case #1', async ({ db }) => {
	await db.execute(sql`
		create table ${tableWithEnums} (
			[id] int primary key,
			[enum1] varchar not null,
			[enum2] varchar default 'a',
			[enum3] varchar not null default 'b'
		)
	`);

	await db.insert(tableWithEnums).values([
		{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
		{ id: 2, enum1: 'a', enum3: 'c' },
		{ id: 3, enum1: 'a' },
	]);

	const res = await db.select().from(tableWithEnums);

	await db.execute(sql`drop table ${tableWithEnums}`);

	expect(res).toEqual([
		{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
		{ id: 2, enum1: 'a', enum2: 'a', enum3: 'c' },
		{ id: 3, enum1: 'a', enum2: 'a', enum3: 'b' },
	]);
});

test('mySchema :: view', async ({ db }) => {
	const newYorkers1 = mySchema
		.view('new_yorkers')
		.as((qb) => qb.select().from(users2SchemaTable).where(eq(users2Table.cityId, 1)));

	const newYorkers2 = mySchema
		.view('new_yorkers', {
			id: int('id').identity().primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		})
		.as(
			sql`select * from ${users2SchemaTable} where ${eq(users2Table.cityId, 1)}`,
		);

	const newYorkers3 = mySchema
		.view('new_yorkers', {
			id: int('id').identity().primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').notNull(),
		})
		.existing();

	await db.execute(
		sql`create view ${newYorkers1} as ${getViewConfig(newYorkers1).query}`,
	);

	await db
		.insert(citiesSchemaTable)
		.values([{ name: 'New York' }, { name: 'Paris' }]);

	await db.insert(users2SchemaTable).values([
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

test('all possible columns', async ({ db }) => {
	await db.execute(sql`DROP TABLE IF EXISTS [all_possible_columns]`);
	// eslint-disable-next-line unicorn/template-indent
	await db.execute(sql`
				CREATE TABLE [all_possible_columns] (
		bigintBigint bigint,
		bigintString bigint,
		bigintNumber bigint,
		bigintBigintDefault bigint DEFAULT 123,
		bigintStringDefault bigint DEFAULT 123,
		bigintNumberDefault bigint DEFAULT 123,

		binary binary,
		binaryLength binary(1),
		binaryDefault binary DEFAULT 0x01,

		bit bit,
		bitDefault bit DEFAULT 0,

		char char,
		charWithConfig char(3),
		charDefault char DEFAULT '4',

		date date,
		dateModeDate date,
		dateModeString date,
		dateDefault date DEFAULT '2025-04-18T00:00:00.000Z',
		dateModeStringDefault date DEFAULT '2025-04-18T00:00:00.000Z',

		dateTime datetime,
		dateTimeModeDate datetime,
		dateTimeModeString datetime,
		dateTimeDefault datetime DEFAULT '2025-04-18T00:00:00.000Z',
		dateTimeModeStringDefault datetime DEFAULT '2025-04-18T00:00:00.000Z',

		dateTime2 datetime2,
		dateTime2ModeDate datetime2,
		dateTime2ModeString datetime2,
		dateTime2WithPrecision datetime2(5),
		dateTime2Default datetime2 DEFAULT '2025-04-18T00:00:00.000Z',
		dateTime2ModeStringDefault datetime2 DEFAULT '2025-04-18T00:00:00.000Z',
		dateTime2ModeStringWithPrecisionDefault datetime2(1) DEFAULT '2025-04-18T00:00:00.000Z', 

		datetimeOffset datetimeoffset,
		datetimeOffsetModeDate datetimeoffset,
		datetimeOffsetModeString datetimeoffset,
		datetimeOffsetDefault datetimeoffset DEFAULT '2025-04-18 03:00:00.000+3:00',
		datetimeOffsetModeStringDefault datetimeoffset DEFAULT '2025-04-18 03:00:00.000+3:00',
		datetimeOffsetModeStringWithPrecisionDefault datetimeoffset DEFAULT '2025-04-18 03:00:00.000+3:00', 

		decimal decimal,
		decimalWithPrecision decimal(3),
		decimalWithConfig decimal(10,8),
		decimalDefaultString decimal DEFAULT 1.312,
		decimalDefaultNumber decimal DEFAULT 1.312,

		float float,
		floatWithPrecision float(3),
		floatDefault float DEFAULT 32.412,

		int int,
		intDefault int DEFAULT 43,
		
		numeric decimal,
		numericWithPrecision numeric(3),
		numericWithConfig numeric(10,8),
		numericDefault numeric DEFAULT 1.312,
		numericDefaultNumber numeric DEFAULT 1.312,

		real real,
		realDefault real DEFAULT 5231.4123,

		text text,
		textEnum text,
		textDefault text DEFAULT 'hello, world',
		nText ntext,
		nTextEnum ntext,
		nTextDefault ntext DEFAULT 'hello, world',

		time time,
		timeModeDate time,
		timeModeString time,
		timeWithPrecision time(3),
		timeDefault time DEFAULT '2025-04-18T00:00:00.000Z',
		timeModeDateDefault time DEFAULT '2025-04-18T00:00:00.000Z',
		timeModeStringDefault time DEFAULT '00:00:00.000',

		smallint smallint,
		smallintDefault smallint DEFAULT 331,

		tinyint tinyint,
		tinyintDefault tinyint DEFAULT 23,

		varbinary varbinary,
		varbinaryWithLength varbinary(100),
		varbinaryDefault varbinary DEFAULT 0x01,

		varchar varchar,
		varcharWithEnum varchar(3),
		varcharWithLength varchar(3),
		varcharDefault varchar,
		varcharWithEnumDefault varchar DEFAULT '1',

		nchar nchar,
		ncharWithEnum nchar(12),
		ncharLength nchar(231),
		ncharDefault nchar DEFAULT 'h',

		nvarchar nvarchar,
		nvarcharWithEnum nvarchar(12),
		nvarcharLength nvarchar(231),
		nvarcharDefault nvarchar DEFAULT 'h',
		nvarcharJson nvarchar(max)
);`);

	const currentDate = new Date('2025-04-18T00:00:00.000Z');
	// insert
	// `mssql` decodes `decimal`, `numeric` to numbers: string modes throw an unsupported column type error, they're
	// inserted as `null`s, which never reach a decoder
	await db.insert(allPossibleColumns).values({
		bigintBigint: BigInt(100),
		bigintString: '100',
		bigintNumber: 100,
		bigintBigintDefault: undefined,
		bigintStringDefault: undefined,
		bigintNumberDefault: undefined,

		binary: Buffer.from('1'),
		binaryLength: Buffer.from([0x01]),
		binaryDefault: undefined,

		bit: true,
		bitDefault: undefined,

		char: 'a',
		charWithConfig: '342',
		charDefault: undefined,

		date: currentDate,
		dateModeDate: currentDate,
		dateModeString: currentDate.toISOString(),
		dateDefault: undefined,
		dateModeStringDefault: undefined,
		dateTime: currentDate,
		dateTimeModeDate: currentDate,
		dateTimeModeString: currentDate.toISOString(),
		dateTimeDefault: undefined,
		dateTimeModeStringDefault: undefined,
		dateTime2: currentDate,
		dateTime2ModeDate: currentDate,
		dateTime2ModeString: currentDate.toISOString(),
		dateTime2WithPrecision: currentDate,
		dateTime2Default: undefined,
		dateTime2ModeStringDefault: undefined,
		dateTime2ModeStringWithPrecisionDefault: undefined,
		datetimeOffset: currentDate,
		datetimeOffsetModeDate: currentDate,
		datetimeOffsetModeString: currentDate.toISOString(),
		datetimeOffsetDefault: undefined,
		datetimeOffsetModeStringDefault: undefined,
		datetimeOffsetModeStringWithPrecisionDefault: undefined,

		decimal: null,
		decimalWithPrecision: null,
		decimalWithConfig: null,
		decimalDefaultString: null,
		decimalDefaultNumber: undefined,

		float: 5234.132,
		floatWithPrecision: 1.23,
		floatDefault: undefined,

		int: 140,
		intDefault: undefined,

		numeric: null,
		numericWithPrecision: null,
		numericWithConfig: null,
		numericDefault: null,
		numericDefaultNumber: undefined,

		real: 421.4,
		realDefault: undefined,

		text: 'hello',
		textEnum: 'this',
		textDefault: undefined,
		nText: 'hello',
		nTextEnum: 'this',
		nTextDefault: undefined,

		time: currentDate,
		timeModeDate: currentDate,
		timeModeString: '00:00:00.000',
		timeWithPrecision: currentDate,
		timeDefault: undefined,
		timeModeDateDefault: undefined,
		timeModeStringDefault: undefined,

		smallint: 1312,
		smallintDefault: undefined,

		tinyint: 31,
		tinyintDefault: undefined,

		varbinary: Buffer.from('1'),
		varbinaryWithLength: Buffer.from([0x01]),
		varbinaryDefault: undefined,

		varchar: 'v',
		varcharWithEnum: '123',
		varcharWithLength: '301',
		varcharDefault: undefined,
		varcharWithEnumDefault: undefined,
		nvarcharJson: { hello: 'world' },
		nchar: 'n',
		ncharWithEnum: 'hello, world',
		ncharLength: 'some value',
		ncharDefault: undefined,

		nvarchar: 'n',
		nvarcharWithEnum: 'hello, world',
		nvarcharLength: 'some value',
		nvarcharDefault: undefined,
	});

	const res = await db.select().from(allPossibleColumns);

	expect(res.length).toBe(1);
	expect(Buffer.isBuffer(res[0]?.binary)).toBe(true);
	expect(Buffer.isBuffer(res[0]?.binaryLength)).toBe(true);
	expect(Buffer.isBuffer(res[0]?.binaryDefault)).toBe(true);
	expect(Buffer.isBuffer(res[0]?.varbinary)).toBe(true);
	expect(Buffer.isBuffer(res[0]?.varbinaryWithLength)).toBe(true);
	expect(Buffer.isBuffer(res[0]?.varbinaryDefault)).toBe(true);

	expect(
		res.map((it) => ({
			...it,
			binary: it.binary ? it.binary.toString() : null,
			binaryLength: it.binaryLength ? it.binaryLength.toString('hex') : null,
			binaryDefault: it.binaryDefault ? it.binaryDefault.toString('hex') : null,
			varbinary: it.varbinary ? it.varbinary.toString() : null,
			varbinaryDefault: it.varbinaryDefault
				? it.varbinaryDefault.toString('hex')
				: null,
			varbinaryWithLength: it.varbinaryWithLength
				? it.varbinaryWithLength.toString('hex')
				: null,
		})),
	).toStrictEqual([
		{
			bigintBigint: 100n,
			bigintString: '100',
			bigintNumber: 100,
			bigintBigintDefault: 123n,
			bigintStringDefault: '123',
			bigintNumberDefault: 123,

			binary: '1',
			binaryLength: '01',
			binaryDefault: '01',

			bit: true,
			bitDefault: false,
			char: 'a',
			charWithConfig: '342',
			charDefault: '4',
			date: currentDate,
			dateModeDate: currentDate,
			dateModeString: `${currentDate.getFullYear()}-${
				(
					currentDate.getMonth() + 1
				)
					.toString()
					.padStart(2, '0')
			}-${currentDate.getDate()}`,
			dateDefault: currentDate,
			dateModeStringDefault: `${currentDate.getFullYear()}-${
				(
					currentDate.getMonth() + 1
				)
					.toString()
					.padStart(2, '0')
			}-${currentDate.getDate()}`,
			dateTime: currentDate,
			dateTimeModeDate: currentDate,
			dateTimeModeString: currentDate.toISOString(),
			dateTimeDefault: currentDate,
			dateTimeModeStringDefault: currentDate.toISOString(),
			dateTime2: currentDate,
			dateTime2ModeDate: currentDate,
			dateTime2ModeString: currentDate.toISOString(),
			dateTime2WithPrecision: currentDate,
			dateTime2Default: currentDate,
			dateTime2ModeStringDefault: currentDate.toISOString(),
			dateTime2ModeStringWithPrecisionDefault: currentDate.toISOString(),
			datetimeOffset: currentDate,
			datetimeOffsetModeDate: currentDate,
			datetimeOffsetModeString: currentDate.toISOString(),
			datetimeOffsetDefault: currentDate,
			datetimeOffsetModeStringDefault: currentDate.toISOString(),
			datetimeOffsetModeStringWithPrecisionDefault: currentDate.toISOString(),
			decimal: null,
			decimalWithPrecision: null,
			decimalWithConfig: null,
			decimalDefaultNumber: 1,
			decimalDefaultString: null,
			float: 5234.132,
			floatWithPrecision: 1.2300000190734863,
			floatDefault: 32.412,
			int: 140,
			intDefault: 43,
			numeric: null,
			numericWithPrecision: null,
			numericWithConfig: null,
			numericDefault: null,
			numericDefaultNumber: 1,
			real: 421.4,
			realDefault: 5231.412,
			text: 'hello',
			textEnum: 'this',
			textDefault: 'hello, world',
			nText: 'hello',
			nTextEnum: 'this',
			nTextDefault: 'hello, world',
			time: new Date(`1970-01-01T00:00:00.000Z`), // mssql returns date, and sets only hours:mm:ss for 1970 year
			timeModeDate: new Date(`1970-01-01T00:00:00.000Z`),
			timeModeString: `00:00:00.000`,
			timeWithPrecision: new Date(`1970-01-01T00:00:00.000Z`),
			timeDefault: new Date(`1970-01-01T00:00:00.000Z`),
			timeModeDateDefault: new Date(`1970-01-01T00:00:00.000Z`),
			timeModeStringDefault: '00:00:00.000',
			smallint: 1312,
			smallintDefault: 331,
			tinyint: 31,
			tinyintDefault: 23,

			varbinary: '1',
			varbinaryWithLength: '01',
			varbinaryDefault: '01',

			varchar: 'v',
			varcharWithEnum: '123',
			varcharWithLength: '301',
			varcharDefault: null,
			varcharWithEnumDefault: '1',
			nchar: 'n',
			ncharWithEnum: 'hello, world',
			ncharLength:
				'some value                                                                                                                                                                                                                             ',
			ncharDefault: 'h',
			nvarchar: 'n',
			nvarcharWithEnum: 'hello, world',
			nvarcharLength: 'some value',
			nvarcharDefault: 'h',
			nvarcharJson: { hello: 'world' },
		},
	]);
});

test('inner join', async ({ db }) => {
	await db.execute(sql`DROP TABLE IF EXISTS ${employees};`);
	await db.execute(sql`DROP TABLE IF EXISTS ${departments};`);

	await db.execute(sql`
		CREATE TABLE employees (
						employeeID INT PRIMARY KEY IDENTITY(1,1),
						name NVARCHAR(100),
						departmentID INT
					);
	`);
	await db.execute(sql`
						CREATE TABLE departments (
		    departmentId INT PRIMARY KEY IDENTITY(1,1),
		    departmentName NVARCHAR(100)
		);
	`);

	await db.insert(departments).values({ departmentName: 'Drizzle1' });
	await db.insert(departments).values({ departmentName: 'Drizzle2' });
	await db.insert(departments).values({ departmentName: 'Drizzle3' });
	await db.insert(departments).values({ departmentName: 'Drizzle4' });
	await db.insert(employees).values({ departmentId: 1, name: 'Andrew1' });
	await db.insert(employees).values({ departmentId: 2, name: 'Andrew2' });
	await db.insert(employees).values({ departmentId: 5, name: 'Andrew3' });

	const res = await db
		.select({
			employeeName: employees.name,
			department: departments.departmentName,
		})
		.from(employees)
		.innerJoin(
			departments,
			eq(departments.departmentId, employees.departmentId),
		);

	expect(res).toStrictEqual([
		{ employeeName: 'Andrew1', department: 'Drizzle1' },
		{
			employeeName: 'Andrew2',
			department: 'Drizzle2',
		},
	]);
});

test('right join', async ({ db }) => {
	await db.execute(sql`DROP TABLE IF EXISTS ${employees};`);
	await db.execute(sql`DROP TABLE IF EXISTS ${departments};`);

	await db.execute(sql`
		CREATE TABLE employees (
						employeeID INT PRIMARY KEY IDENTITY(1,1),
						name NVARCHAR(100),
						departmentID INT
					);
	`);
	await db.execute(sql`
						CREATE TABLE departments (
		    departmentId INT PRIMARY KEY IDENTITY(1,1),
		    departmentName NVARCHAR(100)
		);
	`);

	await db.insert(departments).values({ departmentName: 'Drizzle1' });
	await db.insert(departments).values({ departmentName: 'Drizzle2' });
	await db.insert(departments).values({ departmentName: 'Drizzle3' });
	await db.insert(departments).values({ departmentName: 'Drizzle4' });
	await db.insert(employees).values({ departmentId: 1, name: 'Andrew1' });
	await db.insert(employees).values({ departmentId: 2, name: 'Andrew2' });
	await db.insert(employees).values({ departmentId: 5, name: 'Andrew3' });

	const res = await db
		.select({
			employeeName: employees.name,
			department: departments.departmentName,
		})
		.from(employees)
		.rightJoin(
			departments,
			eq(departments.departmentId, employees.departmentId),
		);

	expect(res).toStrictEqual([
		{ employeeName: 'Andrew1', department: 'Drizzle1' },
		{
			employeeName: 'Andrew2',
			department: 'Drizzle2',
		},
		{
			employeeName: null,
			department: 'Drizzle3',
		},
		{
			employeeName: null,
			department: 'Drizzle4',
		},
	]);
});

test('full join', async ({ db }) => {
	await db.execute(sql`DROP TABLE IF EXISTS ${employees};`);
	await db.execute(sql`DROP TABLE IF EXISTS ${departments};`);

	await db.execute(sql`
		CREATE TABLE employees (
						employeeID INT PRIMARY KEY IDENTITY(1,1),
						name NVARCHAR(100),
						departmentID INT
					);
	`);
	await db.execute(sql`
						CREATE TABLE departments (
		    departmentId INT PRIMARY KEY IDENTITY(1,1),
		    departmentName NVARCHAR(100)
		);
	`);

	await db.insert(departments).values({ departmentName: 'Drizzle1' });
	await db.insert(departments).values({ departmentName: 'Drizzle2' });
	await db.insert(departments).values({ departmentName: 'Drizzle3' });
	await db.insert(departments).values({ departmentName: 'Drizzle4' });
	await db.insert(employees).values({ departmentId: 1, name: 'Andrew1' });
	await db.insert(employees).values({ departmentId: 2, name: 'Andrew2' });
	await db.insert(employees).values({ departmentId: 5, name: 'Andrew3' });

	const res = await db
		.select({
			employeeName: employees.name,
			department: departments.departmentName,
		})
		.from(employees)
		.fullJoin(
			departments,
			eq(departments.departmentId, employees.departmentId),
		);

	expect(res).toStrictEqual([
		{ employeeName: 'Andrew1', department: 'Drizzle1' },
		{ employeeName: 'Andrew2', department: 'Drizzle2' },
		{ employeeName: 'Andrew3', department: null },
		{ employeeName: null, department: 'Drizzle3' },
		{ employeeName: null, department: 'Drizzle4' },
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4464
test('db.execute modes', async ({ db }) => {
	const users = mssqlTable('users_execute_modes', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [users_execute_modes]`);
	await db.execute(sql`create table [users_execute_modes] ([id] int primary key, [name] varchar(30) not null)`);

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

		expectTypeOf(rObj).toEqualTypeOf<{ id: number; name: string }[]>();
		expectTypeOf(rArr).toEqualTypeOf<[number, string][]>();

		expect(rObj).toStrictEqual([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }]);
		expect(rArr).toStrictEqual([[1, 'First'], [2, 'Second']]);

		const rRaw = await db.execute(sql`select ${users.id} from ${users} order by ${users.id}`);
		expect(rRaw.recordset).toStrictEqual([{ id: 1 }, { id: 2 }]);
	} finally {
		await db.execute(sql`drop table if exists [users_execute_modes]`);
	}
});

test('Explicit error on multiple default-only values in insert', async ({ db }) => {
	const autoOnly = mssqlTable('auto_only_multi', {
		id: int('id').identity().primaryKey(),
	});

	await db.execute(sql`drop table if exists [auto_only_multi]`);
	await db.execute(sql`create table [auto_only_multi] ([id] int identity primary key)`);

	try {
		expect(() => db.insert(autoOnly).values([{}, {}]).toSQL()).toThrowError(DrizzleError);
		expect(() => db.insert(autoOnly).values([{}, {}]).toSQL()).toThrowError(/no insertable columns/);

		await db.insert(autoOnly).values({});
		expect(await db.select().from(autoOnly)).toStrictEqual([{ id: 1 }]);
	} finally {
		await db.execute(sql`drop table if exists [auto_only_multi]`);
	}
});

test('insert default values', async ({ db }) => {
	const autoOnly = mssqlTable('auto_only', {
		id: int('id').identity().primaryKey(),
	});

	await db.execute(sql`drop table if exists [auto_only]`);
	await db.execute(sql`create table [auto_only] ([id] int identity primary key)`);

	try {
		expect(db.insert(autoOnly).values({}).toSQL().sql).toStrictEqual(
			'insert into [auto_only] default values',
		);
		expect(db.insert(autoOnly).output().values({}).toSQL().sql).toStrictEqual(
			'insert into [auto_only] output INSERTED.[id] default values',
		);

		await db.insert(autoOnly).values({});
		const returned = await db.insert(autoOnly).output().values({});
		expect(returned).toStrictEqual([{ id: 2 }]);

		expect(await db.select().from(autoOnly).orderBy(autoOnly.id)).toStrictEqual([{ id: 1 }, { id: 2 }]);
	} finally {
		await db.execute(sql`drop table if exists [auto_only]`);
	}
});

test('insert into ... select', async ({ db }) => {
	const users1 = mssqlTable('users1_is', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});
	const users2 = mssqlTable('users2_is', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [users1_is]`);
	await db.execute(sql`drop table if exists [users2_is]`);
	await db.execute(sql`create table [users1_is] ([id] int primary key, [name] varchar(30) not null)`);
	await db.execute(sql`create table [users2_is] ([id] int primary key, [name] varchar(30) not null)`);

	try {
		await db.insert(users2).values({ id: 1, name: 'First' });

		const res = await db.insert(users1).output().select(
			db.select({ name: users2.name, id: users2.id }).from(users2),
		);

		expect(res).toStrictEqual([{ id: 1, name: 'First' }]);
		expect(await db.select().from(users1)).toStrictEqual([{ id: 1, name: 'First' }]);
	} finally {
		await db.execute(sql`drop table if exists [users1_is]`);
		await db.execute(sql`drop table if exists [users2_is]`);
	}
});

test('insert into ... select callback, raw', async ({ db }) => {
	const users1 = mssqlTable('users1_iscb', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});
	const users2 = mssqlTable('users2_iscb', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [users1_iscb]`);
	await db.execute(sql`drop table if exists [users2_iscb]`);
	await db.execute(sql`create table [users1_iscb] ([id] int primary key, [name] varchar(30) not null)`);
	await db.execute(sql`create table [users2_iscb] ([id] int primary key, [name] varchar(30) not null)`);

	try {
		await db.insert(users2).values([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }]);

		await db.insert(users1).select((qb) =>
			qb.select({ id: users2.id, name: users2.name }).from(users2).where(eq(users2.id, 1))
		);
		expect(await db.select().from(users1)).toStrictEqual([{ id: 1, name: 'First' }]);

		await db.insert(users1).select(sql`select [id], [name] from [users2_iscb] where [id] = 2`);
		expect(await db.select().from(users1).orderBy(users1.id)).toStrictEqual([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
		]);
	} finally {
		await db.execute(sql`drop table if exists [users1_iscb]`);
		await db.execute(sql`drop table if exists [users2_iscb]`);
	}
});

test('insert into ... select rejects unknown columns', async ({ db }) => {
	const users1 = mssqlTable('users1_isu', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});
	const users2 = mssqlTable('users2_isu', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	expect(() =>
		// @ts-expect-error
		db.insert(users1).select(db.select({ name: users2.name, unknown: users2.id }).from(users2))
	).toThrowError();
});

test('$count separate', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable);
		expect(count).toStrictEqual(4);
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('$count embedded', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.select({
			count: db.$count(countTestTable),
		}).from(countTestTable);

		expect(count).toStrictEqual([
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
			{ count: 4 },
		]);
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('$count separate with filters', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
		await db.insert(countTestTable).values([
			{ id: 1, name: 'First' },
			{ id: 2, name: 'Second' },
			{ id: 3, name: 'Third' },
			{ id: 4, name: 'Fourth' },
		]);

		const count = await db.$count(countTestTable, gt(countTestTable.id, 2));
		expect(count).toStrictEqual(2);
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('$count embedded reuse', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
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
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('$count embedded with filters', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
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
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('$count separate reuse', async ({ db }) => {
	const countTestTable = mssqlTable('count_test', {
		id: int('id').primaryKey(),
		name: varchar('name', { length: 30 }).notNull(),
	});

	await db.execute(sql`drop table if exists [count_test]`);
	await db.execute(sql`create table [count_test] ([id] int primary key, [name] varchar(30) not null)`);

	try {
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

		expect(count1).toStrictEqual(4);
		expect(count2).toStrictEqual(5);
	} finally {
		await db.execute(sql`drop table if exists [count_test]`);
	}
});

test('cross join', async ({ db }) => {
	await db.insert(citiesTable).values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);
	await db.insert(users2Table).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

	const res = await db
		.select({
			user: users2Table.name,
			city: citiesTable.name,
		})
		.from(users2Table)
		.crossJoin(citiesTable)
		.orderBy(users2Table.name, citiesTable.name);

	expect(res).toStrictEqual([
		{ city: 'London', user: 'Jane' },
		{ city: 'Paris', user: 'Jane' },
		{ city: 'London', user: 'John' },
		{ city: 'Paris', user: 'John' },
	]);
});

test('outer apply', async ({ db }) => {
	await db.insert(citiesTable).values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);
	await db.insert(users2Table).values([{ id: 1, name: 'John', cityId: 1 }, { id: 2, name: 'Jane' }]);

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
		.outerApply(sq)
		.orderBy(citiesTable.id);

	expect(res).toStrictEqual([
		{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
		{ cityId: 2, cityName: 'London', userId: null, userName: null },
	]);
});

test('cross apply subquery', async ({ db }) => {
	await db.insert(citiesTable).values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);
	await db.insert(users2Table).values([{ id: 1, name: 'John', cityId: 1 }, { id: 2, name: 'Jane' }]);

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
		.crossApply(sq)
		.orderBy(citiesTable.id);

	expect(res).toStrictEqual([
		{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
	]);
});

test('cross apply table', async ({ db }) => {
	await db.insert(citiesTable).values([{ id: 1, name: 'Paris' }, { id: 2, name: 'London' }]);
	await db.insert(users2Table).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

	const cross = await db
		.select({ city: citiesTable.name, user: users2Table.name })
		.from(citiesTable)
		.crossApply(users2Table)
		.orderBy(citiesTable.id, users2Table.id);

	expect(cross).toStrictEqual([
		{ city: 'Paris', user: 'John' },
		{ city: 'Paris', user: 'Jane' },
		{ city: 'London', user: 'John' },
		{ city: 'London', user: 'Jane' },
	]);

	const outer = await db
		.select({ city: citiesTable.name, user: users2Table.name })
		.from(citiesTable)
		.outerApply(users2Table)
		.orderBy(citiesTable.id, users2Table.id);

	expect(outer).toStrictEqual(cross);
});

test('cross apply subquery (cartesian)', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'Paris' },
		{ id: 2, name: 'London' },
		{ id: 3, name: 'Berlin' },
	]);
	await db.insert(users2Table).values([
		{ id: 1, name: 'John', cityId: 1 },
		{ id: 2, name: 'Jane' },
		{ id: 3, name: 'Patrick', cityId: 2 },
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
		.crossApply(sq)
		.orderBy(citiesTable.id, sq.userId);

	expect(res).toStrictEqual([
		{ cityId: 1, cityName: 'Paris', userId: 1, userName: 'John' },
		{ cityId: 1, cityName: 'Paris', userId: 2, userName: 'Jane' },
		{ cityId: 1, cityName: 'Paris', userId: 3, userName: 'Patrick' },
		{ cityId: 3, cityName: 'Berlin', userId: 1, userName: 'John' },
		{ cityId: 3, cityName: 'Berlin', userId: 2, userName: 'Jane' },
		{ cityId: 3, cityName: 'Berlin', userId: 3, userName: 'Patrick' },
	]);
});

test('select top', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db.select().top(4).from(citiesTable);

	expect(query.toSQL()).toStrictEqual({
		sql: `select top(@par0) [id], [name] from [cities]`,
		params: [4],
	});

	const res = await query;

	expect(res.length).toBe(4);
	expect(res).toStrictEqual([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{ id: 3, name: 'city3' },
		{ id: 4, name: 'city4' },
	]);
});

test('select top prepared query', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db.select().top(sql.placeholder('top')).from(citiesTable);

	const res = await query.execute({ top: 4 });

	expect(res.length).toBe(4);
	expect(res).toStrictEqual([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{ id: 3, name: 'city3' },
		{ id: 4, name: 'city4' },
	]);
});

test('select offset', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db
		.select()
		.from(citiesTable)
		.orderBy(desc(citiesTable.id))
		.offset(9);

	expect(query.toSQL()).toStrictEqual({
		sql: `select [id], [name] from [cities] order by [cities].[id] desc offset @par0 rows`,
		params: [9],
	});

	const res = await query;

	expect(res.length).toBe(1);
	expect(res).toStrictEqual([{ id: 1, name: 'city1' }]);
});

// MSSQL only accepts `offset` after `order by`, and `fetch` only after `offset` with at least one row
test('pagination: top', async ({ db }) => {
	await db.insert(citiesTable).values([1, 2, 3, 4, 5].map((id) => ({ id, name: `city${id}` })));

	expect(db.select({ id: citiesTable.id }).top(0).from(citiesTable).toSQL()).toStrictEqual({
		sql: 'select top(@par0) [id] from [cities]',
		params: [0],
	});
	expect(await db.select({ id: citiesTable.id }).top(0).from(citiesTable)).toStrictEqual([]);
	expect(await db.select({ id: citiesTable.id }).top(2).from(citiesTable).orderBy(citiesTable.id)).toStrictEqual([
		{ id: 1 },
		{ id: 2 },
	]);
	expect(await db.select({ id: citiesTable.id }).top(10).from(citiesTable).orderBy(citiesTable.id)).toStrictEqual([
		{ id: 1 },
		{ id: 2 },
		{ id: 3 },
		{ id: 4 },
		{ id: 5 },
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6599
test('pagination: offset', async ({ db }) => {
	await db.insert(citiesTable).values([1, 2, 3, 4, 5].map((id) => ({ id, name: `city${id}` })));
	const query = () => db.select({ id: citiesTable.id }).from(citiesTable).orderBy(citiesTable.id);

	expect(query().offset(0).toSQL()).toStrictEqual({
		sql: 'select [id] from [cities] order by [cities].[id] offset @par0 rows',
		params: [0],
	});
	expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
	expect(await query().offset(2)).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
	expect(await query().offset(5)).toStrictEqual([]);
	expect(await query().offset(10)).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6599
test('pagination: offset with fetch', async ({ db }) => {
	await db.insert(citiesTable).values([1, 2, 3, 4, 5].map((id) => ({ id, name: `city${id}` })));
	const query = () => db.select({ id: citiesTable.id }).from(citiesTable).orderBy(citiesTable.id);

	expect(query().offset(0).fetch(2).toSQL()).toStrictEqual({
		sql: 'select [id] from [cities] order by [cities].[id] offset @par0 rows fetch next @par1 rows only',
		params: [0, 2],
	});
	expect(await query().offset(0).fetch(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
	expect(await query().offset(2).fetch(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);
	expect(await query().offset(4).fetch(2)).toStrictEqual([{ id: 5 }]);
	expect(await query().offset(5).fetch(2)).toStrictEqual([]);
	expect(await query().offset(3).fetch(10)).toStrictEqual([{ id: 4 }, { id: 5 }]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6599
test('pagination: placeholders', async ({ db }) => {
	await db.insert(citiesTable).values([1, 2, 3, 4, 5].map((id) => ({ id, name: `city${id}` })));
	const query = () => db.select({ id: citiesTable.id }).from(citiesTable).orderBy(citiesTable.id);

	const topStmt = db.select({ id: citiesTable.id }).top(sql.placeholder('top')).from(citiesTable).orderBy(
		citiesTable.id,
	).prepare();
	expect(await topStmt.execute({ top: 0 })).toStrictEqual([]);
	expect(await topStmt.execute({ top: 2 })).toStrictEqual([{ id: 1 }, { id: 2 }]);

	const offsetStmt = query().offset(sql.placeholder('offset')).prepare();
	expect(await offsetStmt.execute({ offset: 0 })).toStrictEqual([
		{ id: 1 },
		{ id: 2 },
		{ id: 3 },
		{ id: 4 },
		{ id: 5 },
	]);
	expect(await offsetStmt.execute({ offset: 3 })).toStrictEqual([{ id: 4 }, { id: 5 }]);

	const stmt = query().offset(sql.placeholder('offset')).fetch(sql.placeholder('fetch')).prepare();
	expect(await stmt.execute({ offset: 0, fetch: 2 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
	expect(await stmt.execute({ offset: 2, fetch: 2 })).toStrictEqual([{ id: 3 }, { id: 4 }]);
	expect(await stmt.execute({ offset: 5, fetch: 2 })).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6599
test('pagination: set operations', async ({ db }) => {
	await db.insert(citiesTable).values([1, 2, 3, 4, 5].map((id) => ({ id, name: `city${id}` })));
	const query = () =>
		db.select({ id: citiesTable.id }).from(citiesTable).where(lt(citiesTable.id, 4)).union(
			db.select({ id: citiesTable.id }).from(citiesTable).where(gte(citiesTable.id, 3)),
		).orderBy(citiesTable.id);

	expect(query().offset(0).toSQL()).toStrictEqual({
		sql:
			'(select [id] from [cities] where [cities].[id] < @par0) union (select [id] from [cities] where [cities].[id] >= @par1) order by [id] offset @par2 rows',
		params: [4, 3, 0],
	});
	expect(await query().offset(0)).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
	expect(await query().offset(3)).toStrictEqual([{ id: 4 }, { id: 5 }]);
	expect(await query().offset(0).fetch(2)).toStrictEqual([{ id: 1 }, { id: 2 }]);
	expect(await query().offset(2).fetch(2)).toStrictEqual([{ id: 3 }, { id: 4 }]);

	const stmt = query().offset(sql.placeholder('offset')).fetch(sql.placeholder('fetch')).prepare();
	expect(await stmt.execute({ offset: 0, fetch: 2 })).toStrictEqual([{ id: 1 }, { id: 2 }]);
	expect(await stmt.execute({ offset: 3, fetch: 2 })).toStrictEqual([{ id: 4 }, { id: 5 }]);
});

test('select offset prepared query', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db
		.select()
		.from(citiesTable)
		.orderBy(desc(citiesTable.id))
		.offset(sql.placeholder('offset'));

	const res = await query.execute({ offset: 9 });

	expect(res.length).toBe(1);
	expect(res).toStrictEqual([{ id: 1, name: 'city1' }]);
});

test('select offset and fetch', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db
		.select()
		.from(citiesTable)
		.orderBy(desc(citiesTable.id))
		.offset(5)
		.fetch(2);

	expect(query.toSQL()).toStrictEqual({
		sql: `select [id], [name] from [cities] order by [cities].[id] desc offset @par0 rows fetch next @par1 rows only`,
		params: [5, 2],
	});

	const res = await query;

	expect(res.length).toBe(2);
	expect(res).toStrictEqual([
		{ id: 5, name: 'city5' },
		{ id: 4, name: 'city4' },
	]);
});

test('select offset and fetch prepared query', async ({ db }) => {
	await db.insert(citiesTable).values({ id: 1, name: 'city1' });
	await db.insert(citiesTable).values({ id: 2, name: 'city2' });
	await db.insert(citiesTable).values({ id: 3, name: 'city3' });
	await db.insert(citiesTable).values({ id: 4, name: 'city4' });
	await db.insert(citiesTable).values({ id: 5, name: 'city5' });
	await db.insert(citiesTable).values({ id: 6, name: 'city6' });
	await db.insert(citiesTable).values({ id: 7, name: 'city7' });
	await db.insert(citiesTable).values({ id: 8, name: 'city8' });
	await db.insert(citiesTable).values({ id: 9, name: 'city9' });
	await db.insert(citiesTable).values({ id: 10, name: 'city10' });

	const query = db
		.select()
		.from(citiesTable)
		.orderBy(desc(citiesTable.id))
		.offset(sql.placeholder('offset'))
		.fetch(sql.placeholder('fetch'));

	const res = await query.execute({ offset: 5, fetch: 2 });

	expect(res.length).toBe(2);
	expect(res).toStrictEqual([
		{ id: 5, name: 'city5' },
		{ id: 4, name: 'city4' },
	]);
});

test('insert with output', async ({ db }) => {
	const fullOutput = await db
		.insert(citiesTable)
		.output()
		.values({ id: 1, name: 'city1' });
	const partialOutput = await db
		.insert(citiesTable)
		.output({
			name: sql<string>`${citiesTable.name} + 'hey'`,
			id: citiesTable.id,
		})
		.values({
			id: 2,
			name: 'city1',
		});

	expect(fullOutput).toStrictEqual([{ id: 1, name: 'city1' }]);

	expect(partialOutput).toStrictEqual([{ id: 2, name: 'city1hey' }]);
});

test('delete with output', async ({ db }) => {
	await db
		.insert(citiesTable)
		.output()
		.values([
			{ id: 1, name: 'city1' },
			{ id: 2, name: 'city2' },
			{
				id: 3,
				name: 'city3',
			},
		]);
	const partialDeleteOutput = await db
		.delete(citiesTable)
		.output({
			name: sql<string>`${citiesTable.name} + 'hey'`,
			id: citiesTable.id,
		})
		.where(eq(citiesTable.id, 3));

	expect(partialDeleteOutput).toStrictEqual([{ id: 3, name: 'city3hey' }]);

	const fullDeleteOutput = await db.delete(citiesTable).output();

	expect(fullDeleteOutput).toStrictEqual([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
	]);
});

test('update with output', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{
			id: 3,
			name: 'city3',
		},
	]);

	const updateOutput = await db
		.update(citiesTable)
		.set({
			name: sql<string>`${citiesTable.name} + 'hey'`,
		})
		.output()
		.where(eq(citiesTable.id, 3));

	expect(updateOutput).toStrictEqual([{ id: 3, name: 'city3hey' }]);
});

test('update with output inserted true', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{
			id: 3,
			name: 'city3',
		},
	]);

	const updateOutput = await db
		.update(citiesTable)
		.set({
			name: sql<string>`${citiesTable.name} + 'hey'`,
		})
		.output({ inserted: true })
		.where(eq(citiesTable.id, 3));

	expect(updateOutput).toStrictEqual([
		{ inserted: { id: 3, name: 'city3hey' } },
	]);
});

test('update with output deleted true', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{
			id: 3,
			name: 'city3',
		},
	]);

	const updateOutput = await db
		.update(citiesTable)
		.set({
			name: sql<string>`${citiesTable.name} + 'hey'`,
		})
		.output({ deleted: true })
		.where(eq(citiesTable.id, 3));

	expect(updateOutput).toStrictEqual([{ deleted: { id: 3, name: 'city3' } }]);
});

test('update with output with both true', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{
			id: 3,
			name: 'city3',
		},
	]);

	const updateOutput = await db
		.update(citiesTable)
		.set({
			name: sql<string>`${citiesTable.name} + 'hey'`,
		})
		.output({ deleted: true, inserted: true })
		.where(eq(citiesTable.id, 3));

	expect(updateOutput).toStrictEqual([
		{
			deleted: { id: 3, name: 'city3' },
			inserted: { id: 3, name: 'city3hey' },
		},
	]);
});

test('update with output with partial select', async ({ db }) => {
	await db.insert(citiesTable).values([
		{ id: 1, name: 'city1' },
		{ id: 2, name: 'city2' },
		{
			id: 3,
			name: 'city3',
		},
	]);

	const updateOutput = await db
		.update(citiesTable)
		.set({
			name: sql<string>`${citiesTable.name} + 'hey'`,
		})
		.output({
			deleted: { id: citiesTable.id },
			inserted: { name: citiesTable.name },
		})
		.where(eq(citiesTable.id, 3));

	expect(updateOutput).toStrictEqual([
		{ deleted: { id: 3 }, inserted: { name: 'city3hey' } },
	]);
});

test('nvarchar with json mode', async ({ db }) => {
	await db.insert(nvarcharWithJsonTable).values([{ json: { hello: 'world' } }]);

	const res = await db.select().from(nvarcharWithJsonTable);

	expect(res).toStrictEqual([{ id: 1, json: { hello: 'world' } }]);
});

test('column.as', async ({ db }) => {
	const users = mssqlTable('users_column_as', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
		cityId: int('city_id').references(() => cities.id),
	});

	const cities = mssqlTable('cities_column_as', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	const ucView = mssqlView('cities_users_column_as_view').as((qb) =>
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
				[id] INT PRIMARY KEY,
				[name] TEXT NOT NULL
			);`);

	await db.execute(sql`CREATE TABLE ${users} (
				[id] INT PRIMARY KEY,
				[name] TEXT NOT NULL,
				[city_id] INT REFERENCES ${cities}([id]) 
			);`);

	await db.execute(
		sql`CREATE VIEW ${ucView} AS SELECT ${users.id} as [user_id], ${cities.id} as [city_id], ${users.name} as [user_name], ${cities.name} as [city_name] FROM ${users} LEFT JOIN ${cities} ON ${
			eq(
				cities.id,
				users.cityId,
			)
		};`,
	);

	const citiesInsRet = await db
		.insert(cities)
		.output({
			cityId: cities.id.as('city_id'),
			cityName: cities.name.as('city_name'),
		})
		.values([
			{
				id: 1,
				name: 'Firstistan',
			},
			{
				id: 2,
				name: 'Secondaria',
			},
		]);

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
		.output({
			userId: users.id.as('user_id'),
			userName: users.name.as('users_name'),
			userCityId: users.cityId,
		})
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
		]);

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

// https://github.com/drizzle-team/drizzle-orm/issues/4878
test('.where with isNull in it', async ({ db }) => {
	const table = mssqlTable('table_where_is_null', {
		col1: bit(),
		col2: text(),
	});

	await db
		.insert(table)
		.values([{ col1: true }, { col1: false, col2: 'qwerty' }]);

	const query = db
		.select()
		.from(table)
		.where(
			eq(table.col1, sql`case when ${isNull(table.col2)} then 1 else 0 end;`),
		);
	expect(query.toSQL()).toStrictEqual({
		sql:
			'select [col1], [col2] from [table_where_is_null] where [table_where_is_null].[col1] = case when ([table_where_is_null].[col2] is null) then 1 else 0 end;',
		params: [],
	});
	const res = await query;
	expect(res).toStrictEqual([
		{ col1: true, col2: null },
		{ col1: false, col2: 'qwerty' },
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4875
test('select aliased view', async ({ db }) => {
	const productionJobTable = mssqlTable('production_job', {
		id: text('id').primaryKey(),
		name: text('name'),
	});

	const rfidTagTable = mssqlTable('rfid_tag', {
		createdAt: date('created_at')
			.notNull()
			.default(sql`now()`),
		epc: text('epc').notNull(),
		locationId: text('location_id').notNull(),
		id: text('id')
			.notNull()
			.unique()
			.$default(() => 'abc'),
	});

	const productionJobWithLocationView = mssqlView(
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
		(<{ dialect: MsSqlDialect }> (<any> db)).dialect.sqlToQuery(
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

test('sql.identifier escape', async () => {
	const dialect = new MsSqlDialect();
	const userInput = 'id] ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
	const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
	const str = dialect.sqlToQuery(query);
	expect(str.sql).toBe(
		'SELECT * FROM [users] ORDER BY [id]] ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--] ASC',
	);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4612
test('select with inline params in sql', async ({ db }) => {
	const users = mssqlTable('users_115', {
		id: int('id').primaryKey(),
		name: text('name').notNull(),
	});

	const query = db.select({ sum: sql`sum(${3})`.inlineParams() }).from(users);

	expect(query.toSQL()).toStrictEqual({
		sql: 'select sum(3) from [users_115]',
		params: [],
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/5527
test('issue 5527. real() returns unprecise float64 values', async ({ db }) => {
	const users = mssqlTable('users_116', {
		id: int('id').primaryKey(),
		age: real('age').notNull(),
	});

	await db.execute(sql`CREATE TABLE [users_116] (
		id int primary key,
		age real not null	
	);`);

	await db.insert(users).values({ id: 1, age: 0.01 });
	const [res] = await db.select().from(users);

	expect(res).toStrictEqual({ id: 1, age: 0.01 });
});

test('Query error wrapping', async ({ db }) => {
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

// https://github.com/drizzle-team/drizzle-orm/issues/5881
test('insert into table with generated column', async ({ db }) => {
	const docs = mssqlTable('docs', {
		id: int().identity(),
		value: nvarchar({ length: 'max' }).notNull(),
		value_idx: nvarchar({ length: 450 }).generatedAlwaysAs(sql`(CONVERT([nvarchar](450),[value]))`),
	});

	await db.execute(sql`drop table if exists [docs]`);
	await db.execute(sql`
		create table [docs] (
			[id] int identity,
			[value] nvarchar(max) not null,
			[value_idx] as (upper([value]))
		);
	`);

	const query = db.insert(docs).values({ value: 'hello' });
	expect(query.toSQL()).toStrictEqual({
		params: [
			'hello',
		],
		sql: 'insert into [docs] ([value]) values (@par0)',
	});

	await query;
	const result = await db.select().from(docs);
	expect(result).toEqual([{ id: 1, value: 'hello', value_idx: 'HELLO' }]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5632
test('issue #5632', async ({ db }) => {
	const docs = mssqlTable('docs', {
		id: int().identity(),
		value: nvarchar({ length: 'max' }).notNull(),
		value_idx: nvarchar({ length: 450 }).generatedAlwaysAs(sql`(CONVERT([nvarchar](450),[value]))`),
	});

	await db.execute(sql`drop table if exists [docs]`);
	await db.execute(sql`
		create table [docs] (
			[id] int identity,
			[value] nvarchar(max) not null,
			[value_idx] as (upper([value]))
		);
	`);

	await db.execute(sql`INSERT INTO ${docs}([${sql.raw(docs.value.name)}]) VALUES ('hello'), ('world');`);

	const arr: string[] = [];

	const res1 = await db.select().from(docs).where(inArray(docs.value, arr));
	const res2 = await db.select().from(docs).where(notInArray(docs.value, arr));

	expect(res1).toStrictEqual([]);
	expect(res2).toStrictEqual([
		{
			id: 1,
			value: 'hello',
			value_idx: 'HELLO',
		},
		{
			id: 2,
			value: 'world',
			value_idx: 'WORLD',
		},
	]);
});

test('Default value priority', async ({ db }) => {
	const exTbl = mssqlTable('no_default_override', {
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
			[id] int primary key,
			[def_sql] int default 1,
			[def_num] int default 1,
			[def_fn] int,
			[def_upd_fn] int,
			[def_mix1] int default 1,
			[def_mix2] int,
			[def_mix3] int default 1,
			[def_mix4] int default 1
		);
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
	const users = mssqlTable('expr_concat_substring', {
		id: int('id').primaryKey(),
		first: varchar('first', { length: 30 }).notNull(),
		last: varchar('last', { length: 30 }).notNull(),
	});

	await push({ users });

	await db.insert(users).values([{ id: 1, first: 'Johnathan', last: 'Doe' }, { id: 2, first: 'Jane', last: 'Roe' }]);

	const res = await db.select({
		withString: concat(users.first, '!'),
		withColumn: concat(users.first, users.last),
		withSql: concat(users.first, sql`'.'`),
		withBigint: concat(users.first, 9223372036854775807n),
		variadic: concat(users.first, ' ', users.last, ' #', users.id),
		from: substring(users.first, 3, 100),
		for: substring(users.first, 1, 2),
		fromFor: substring(users.first, 2, 3),
		fromForSql: substring(users.first, sql`${users.id} + 1`, users.id),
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
			fromForSql: 'o',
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
			fromForSql: 'ne',
		},
	]);

	const filtered = await db.select({ id: users.id }).from(users).where(
		and(eq(concat(users.first, ' Doe'), 'Johnathan Doe'), eq(substring(users.first, 1, 4), 'John')),
	);

	expect(filtered).toStrictEqual([{ id: 1 }]);

	const prepared = db.select({
		withString: concat(users.first, sql.placeholder('suffix')),
		variadic: concat(sql.placeholder('prefix'), users.first, sql.placeholder('number'), sql.placeholder('bigint')),
		fromFor: substring(users.first, sql.placeholder('from'), sql.placeholder('for')),
	}).from(users).where(eq(users.id, 1)).prepare();

	expect(
		await prepared.execute({
			suffix: '!',
			prefix: '#',
			number: 1,
			bigint: 9223372036854775807n,
			from: 2,
			for: 3,
		}),
	).toStrictEqual([{
		withString: 'Johnathan!',
		variadic: '#Johnathan19223372036854775807',
		fromFor: 'ohn',
	}]);
});
