// Verifies the verdict of the mssql footprint rules for a fixed list of branch pairs, and the invariants over the
// whole catalog. The pairs cover the name scopes of SQL Server: tables, views and constraints share one namespace
// in a schema, index names are unique in a table, and a primary key and a unique constraint are in the index
// namespace of their table too.

import { sql } from 'drizzle-orm';
import {
	bigint,
	check as checkOf,
	index,
	int,
	mssqlSchema,
	mssqlTable,
	mssqlView,
	primaryKey,
} from 'drizzle-orm/mssql-core';
import { describeFootprint, findConflict } from 'src/commutativity/engine';
import type { JsonStatement } from 'src/dialects/mssql/statements';
import { expect, test } from 'vitest';
import {
	build,
	check,
	col,
	columnDefault,
	fk,
	footprintsOfStatements,
	idx,
	pk,
	rows,
	table,
	unique,
	view,
} from './commutativity-catalog';
import { diff } from './mocks';

const conflicts = (a: JsonStatement[], b: JsonStatement[]) =>
	!!findConflict(footprintsOfStatements(a), footprintsOfStatements(b));

type Case = { name: string; a: JsonStatement[]; b: JsonStatement[]; expect: 'conflict' | 'commute' };

const noDependencies = { tables: [], views: [], sequences: [], columns: [] };
const S = {
	createTable: (schema: string, name: string): JsonStatement => ({
		type: 'create_table',
		table: table(schema, name, [col(schema, name, 'id')]),
	}),
	dropTable: (schema: string, name: string): JsonStatement => ({ type: 'drop_table', table: table(schema, name, []) }),
	renameTable: (schema: string, from: string, to: string): JsonStatement => ({
		type: 'rename_table',
		schema,
		from,
		to,
	}),
	moveTable: (name: string, from: string, to: string, constraintNames: string[]): JsonStatement => ({
		type: 'move_table',
		name,
		from,
		to,
		constraintNames,
	}),
	createView: (schema: string, name: string, extra: Partial<Parameters<typeof view>[3]> = {}): JsonStatement => ({
		type: 'create_view',
		view: view(schema, name, `select [c] from [${schema}].[users]`, extra),
		dependencies: {
			...noDependencies,
			tables: [{ schema, name: 'users' }],
			columns: [{ schema, table: 'users', name: 'c' }],
		},
	}),
	addColumn: (schema: string, tableName: string, name: string): JsonStatement => ({
		type: 'add_column',
		column: col(schema, tableName, name),
		defaults: [],
		isPK: false,
	}),
	renameColumn: (schema: string, tableName: string, from: string, to: string): JsonStatement => ({
		type: 'rename_column',
		from: col(schema, tableName, from),
		to: col(schema, tableName, to),
	}),
	alterColumn: (schema: string, tableName: string, name: string, toType = 'bigint'): JsonStatement => ({
		type: 'alter_column',
		diff: {
			schema,
			table: tableName,
			name,
			type: { from: 'int', to: toType },
			$left: col(schema, tableName, name),
			$right: col(schema, tableName, name, { type: toType }),
		} as never,
	}),
	createIndex: (schema: string, tableName: string, name: string, columns: string[]): JsonStatement => ({
		type: 'create_index',
		index: idx(schema, tableName, name, columns),
	}),
	createPk: (schema: string, tableName: string, name: string): JsonStatement => ({
		type: 'create_pk',
		pk: pk(schema, tableName, name, ['id']),
	}),
	dropPk: (schema: string, tableName: string, name: string): JsonStatement => ({
		type: 'drop_pk',
		pk: pk(schema, tableName, name, ['id']),
	}),
	addUnique: (schema: string, tableName: string, name: string): JsonStatement => ({
		type: 'add_unique',
		unique: unique(schema, tableName, name, ['c']),
	}),
	createFk: (schema: string, tableName: string, name: string, tableTo = 'refs'): JsonStatement => ({
		type: 'create_fk',
		fk: fk(schema, tableName, name, ['ref_id'], tableTo, ['id']),
	}),
	addCheck: (schema: string, tableName: string, name: string): JsonStatement => ({
		type: 'add_check',
		check: check(schema, tableName, name, '[c] > 0'),
	}),
	createDefault: (schema: string, tableName: string, name: string, column = 'c'): JsonStatement => ({
		type: 'create_default',
		default: columnDefault(schema, tableName, name, column),
	}),
	recreateDefault: (schema: string, tableName: string, name: string, column = 'c'): JsonStatement => ({
		type: 'recreate_default',
		from: columnDefault(schema, tableName, name, column),
		to: columnDefault(schema, tableName, name, column, '((1))'),
	}),
};

const cases: Case[] = [
	{
		name: 'a column rename conflicts with a new index on that column',
		a: [S.renameColumn('dbo', 'users', 'c', 'c2')],
		b: [S.createIndex('dbo', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'a column rename commutes with a new index on another column',
		a: [S.renameColumn('dbo', 'users', 'c', 'c2')],
		b: [S.createIndex('dbo', 'users', 'ix', ['d'])],
		expect: 'commute',
	},
	{
		name: 'two new tables with one name in one schema conflict',
		a: [S.createTable('dbo', 'things')],
		b: [S.createTable('dbo', 'things')],
		expect: 'conflict',
	},
	{
		name: 'a new table conflicts with a new view of the same name',
		a: [S.createTable('dbo', 'things')],
		b: [S.createView('dbo', 'things')],
		expect: 'conflict',
	},
	{
		name: 'a new table conflicts with a new check that has the name of the table',
		a: [S.createTable('dbo', 'things')],
		b: [S.addCheck('dbo', 'users', 'things')],
		expect: 'conflict',
	},
	{
		name: 'a new check and a new default with one name on different tables conflict',
		a: [S.addCheck('dbo', 'users', 'positive')],
		b: [S.createDefault('dbo', 'posts', 'positive')],
		expect: 'conflict',
	},
	{
		name: 'a new primary key and a new foreign key with one name on different tables conflict',
		a: [S.createPk('dbo', 'users', 'key')],
		b: [S.createFk('dbo', 'posts', 'key')],
		expect: 'conflict',
	},
	{
		name: 'a new table with an inline check conflicts with a new check of the same name',
		a: [{
			type: 'create_table',
			table: table('dbo', 'posts', [col('dbo', 'posts', 'c')], {
				checks: [check('dbo', 'posts', 'positive', '[c] > 0')],
			}),
		}],
		b: [S.addCheck('dbo', 'users', 'positive')],
		expect: 'conflict',
	},
	{
		name: 'two new indexes with one name on different tables commute',
		a: [S.createIndex('dbo', 'users', 'ix', ['c'])],
		b: [S.createIndex('dbo', 'posts', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'two new indexes with one name on one table conflict',
		a: [S.createIndex('dbo', 'users', 'ix', ['c'])],
		b: [S.createIndex('dbo', 'users', 'ix', ['d'])],
		expect: 'conflict',
	},
	{
		name: 'a new index and a new table with one name commute, because index names are not in the schema namespace',
		a: [S.createIndex('dbo', 'users', 'things', ['c'])],
		b: [S.createTable('dbo', 'things')],
		expect: 'commute',
	},
	{
		name: 'two new tables with one name in different schemas commute',
		a: [S.createTable('dbo', 'things')],
		b: [S.createTable('app', 'things')],
		expect: 'commute',
	},
	{
		name: 'two new checks with one name in different schemas commute',
		a: [S.addCheck('dbo', 'users', 'positive')],
		b: [S.addCheck('app', 'users', 'positive')],
		expect: 'commute',
	},
	{
		name: 'changes to different tables commute',
		a: [S.addColumn('dbo', 'users', 'email'), S.createIndex('dbo', 'users', 'users_email', ['email'])],
		b: [S.addColumn('dbo', 'posts', 'title'), S.dropTable('dbo', 'comments'), S.alterColumn('dbo', 'tags', 'c')],
		expect: 'commute',
	},
	{
		name: 'a schema drop conflicts with a new table in that schema',
		a: [{ type: 'drop_schema', name: 'app' }],
		b: [S.createTable('app', 'things')],
		expect: 'conflict',
	},
	{
		name: 'a schema drop commutes with a new table in another schema',
		a: [{ type: 'drop_schema', name: 'app' }],
		b: [S.createTable('dbo', 'things')],
		expect: 'commute',
	},
	{
		name: 'a column change conflicts with a change of the default of that column',
		a: [S.alterColumn('dbo', 'users', 'c')],
		b: [S.recreateDefault('dbo', 'users', 'users_c_default')],
		expect: 'conflict',
	},
	{
		name: 'a column change conflicts with a new default of that column',
		a: [S.alterColumn('dbo', 'users', 'c')],
		b: [S.createDefault('dbo', 'users', 'users_c_default')],
		expect: 'conflict',
	},
	{
		name: 'a column change commutes with a change of the default of another column',
		a: [S.alterColumn('dbo', 'users', 'c')],
		b: [S.recreateDefault('dbo', 'users', 'users_d_default', 'd')],
		expect: 'commute',
	},
	{
		name: 'the same column change on both branches is one change',
		a: [S.alterColumn('dbo', 'users', 'c')],
		b: [S.alterColumn('dbo', 'users', 'c')],
		expect: 'commute',
	},
	{
		name: 'two different changes of one column conflict',
		a: [S.alterColumn('dbo', 'users', 'c')],
		b: [S.alterColumn('dbo', 'users', 'c', 'decimal(10,2)')],
		expect: 'conflict',
	},
	{
		name: 'the same recreate of a computed column on both branches is one change',
		a: [build('recreate_column')],
		b: [build('recreate_column')],
		expect: 'commute',
	},
	{
		name: 'the same recreate of a plain column on both branches conflicts, because a second run resets the column',
		a: [build('recreate_column:plain')],
		b: [build('recreate_column:plain')],
		expect: 'conflict',
	},
	{
		name: 'a drop of a unique constraint conflicts with a new foreign key that names its columns in another case',
		a: [{ type: 'drop_unique', unique: unique('dbo', 'refs', 'refs_uq', ['Id', 'code']) }],
		b: [{ type: 'create_fk', fk: fk('dbo', 'users', 'users_fk', ['ref_id', 'ref_code'], 'refs', ['id', 'Code']) }],
		expect: 'conflict',
	},
	{
		name: 'the same view change on both branches is one change',
		a: [build('alter_view')],
		b: [build('alter_view')],
		expect: 'commute',
	},
	{
		name: 'a new index conflicts with a new primary key of the same name on one table',
		a: [S.createIndex('dbo', 'users', 'key', ['c'])],
		b: [S.createPk('dbo', 'users', 'key')],
		expect: 'conflict',
	},
	{
		name: 'a new index conflicts with a new unique constraint of the same name on one table',
		a: [S.createIndex('dbo', 'users', 'key', ['c'])],
		b: [S.addUnique('dbo', 'users', 'key')],
		expect: 'conflict',
	},
	{
		name: 'a new index commutes with a new primary key of the same name on another table',
		a: [S.createIndex('dbo', 'users', 'key', ['c'])],
		b: [S.createPk('dbo', 'posts', 'key')],
		expect: 'commute',
	},
	{
		name: 'a new index commutes with a new check of the same name on one table',
		a: [S.createIndex('dbo', 'users', 'key', ['d'])],
		b: [S.addCheck('dbo', 'users', 'key')],
		expect: 'commute',
	},
	{
		name:
			'a table move conflicts with a new object that takes the name of a constraint of the table in the target schema',
		a: [S.moveTable('users', 'dbo', 'app', ['users_pkey', 'users_c_check'])],
		b: [S.addCheck('app', 'posts', 'users_c_check')],
		expect: 'conflict',
	},
	{
		name: 'a table move commutes with a new object that takes the name of a constraint of the table in another schema',
		a: [S.moveTable('users', 'dbo', 'app', ['users_pkey', 'users_c_check'])],
		b: [S.addCheck('other', 'posts', 'users_c_check')],
		expect: 'commute',
	},
	{
		name: 'a table move conflicts with a new table of the same name in the target schema',
		a: [S.moveTable('users', 'dbo', 'app', [])],
		b: [S.createTable('app', 'users')],
		expect: 'conflict',
	},
	{
		name: 'a new foreign key conflicts with a drop of its referenced table',
		a: [S.createFk('dbo', 'posts', 'posts_ref_fk', 'refs')],
		b: [S.dropTable('dbo', 'refs')],
		expect: 'conflict',
	},
	{
		name: 'a new foreign key conflicts with a drop of the primary key of its referenced columns',
		a: [S.createFk('dbo', 'posts', 'posts_ref_fk', 'refs')],
		b: [S.dropPk('dbo', 'refs', 'refs_pkey')],
		expect: 'conflict',
	},
	{
		name: 'a new foreign key conflicts with a type change of its referenced column',
		a: [S.createFk('dbo', 'posts', 'posts_ref_fk', 'refs')],
		b: [S.alterColumn('dbo', 'refs', 'id')],
		expect: 'conflict',
	},
	{
		name: 'a new index conflicts with a type change of its column',
		a: [S.createIndex('dbo', 'users', 'ix', ['c'])],
		b: [S.alterColumn('dbo', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'a new schema-bound view conflicts with a rename of a table that it uses',
		a: [S.createView('dbo', 'v', { schemaBinding: true })],
		b: [S.renameTable('dbo', 'users', 'people')],
		expect: 'conflict',
	},
	{
		name: 'a new schema-bound view conflicts with a rename of a column that it uses',
		a: [S.createView('dbo', 'v', { schemaBinding: true })],
		b: [S.renameColumn('dbo', 'users', 'c', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'a new schema-bound view conflicts with a change of a column that it uses',
		a: [S.createView('dbo', 'v', { schemaBinding: true })],
		b: [S.alterColumn('dbo', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'a new schema-bound view conflicts with a move of a table that it uses',
		a: [S.createView('dbo', 'v', { schemaBinding: true })],
		b: [S.moveTable('users', 'dbo', 'app', [])],
		expect: 'conflict',
	},
	{
		name: 'a new plain view conflicts with a rename of a column that it uses',
		a: [S.createView('dbo', 'v')],
		b: [S.renameColumn('dbo', 'users', 'c', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'a new plain view commutes with a change of a column that it uses, because it binds nothing',
		a: [S.createView('dbo', 'v')],
		b: [S.alterColumn('dbo', 'users', 'c')],
		expect: 'commute',
	},
	{
		name: 'a table rename conflicts with a rename of a constraint of that table',
		a: [S.renameTable('dbo', 'users', 'people')],
		b: [{ type: 'rename_check', from: check('dbo', 'users', 'ck', '1=1'), to: check('dbo', 'users', 'ck2', '1=1') }],
		expect: 'conflict',
	},
	{
		name: 'two new tables with names that differ only in case conflict, because the default collation ignores case',
		a: [S.createTable('dbo', 'users')],
		b: [S.createTable('dbo', 'Users')],
		expect: 'conflict',
	},
	{
		name: 'a new identity on a column conflicts with a new column that has the temporary name of the recreate',
		a: [build('recreate_identity_column')],
		b: [S.addColumn('s', 't', '__old_c1')],
		expect: 'conflict',
	},
];

test.each(cases)('$name', ({ a, b, expect: want }) => {
	expect(conflicts(a, b)).toBe(want === 'conflict');
});

test('the conflict report names the table of a column and of an index, and the schema of a table', () => {
	const [column, index, moved] = footprintsOfStatements([
		build('rename_column'),
		build('drop_index'),
		build('move_table'),
	]);
	expect(describeFootprint(column)).toStrictEqual({
		action: 'rename_column',
		description: 'rename_column: c1 on t table',
		target: { kind: 'column', schema: 's', table: 't', name: 'c1' },
	});
	expect(describeFootprint(index).description).toBe('drop_index: ix on t table');
	expect(describeFootprint(moved).description).toBe('move_table: t in s schema');
});

// The diff fills the constraint names of a moved table, the dependencies of a view and the defaults of a new
// column from the DDL. These cases read them from real diffs.
const app = mssqlSchema('app');
const users = mssqlTable('users', { id: int().notNull(), c: int().default(0) }, (t) => [
	primaryKey({ columns: [t.id], name: 'users_pkey' }),
	checkOf('users_c_check', sql`${t.c} > 0`),
]);
const statementsOf = async (from: Parameters<typeof diff>[0], to: Parameters<typeof diff>[1], renames: string[] = []) =>
	(await diff(from, to, renames)).statements;

test('a table move conflicts with a new check in the target schema with the name of a check of the table', async () => {
	const movedUsers = app.table('users', { id: int().notNull(), c: int().default(0) }, (t) => [
		primaryKey({ columns: [t.id], name: 'users_pkey' }),
		checkOf('users_c_check', sql`${t.c} > 0`),
	]);
	const move = await statementsOf({ app, users }, { app, users: movedUsers }, ['dbo.users->app.users']);
	const posts = await statementsOf({ app, users }, {
		app,
		users,
		posts: app.table('posts', { c: int() }, (t) => [checkOf('users_c_check', sql`${t.c} > 1`)]),
	});

	expect(move.map((it) => it.type)).toContain('move_table');
	expect(conflicts(move, posts)).toBe(true);
});

test('a table move conflicts with a new table in the target schema with the name of the default of the table', async () => {
	const movedUsers = app.table('users', { id: int().notNull(), c: int().default(0) }, (t) => [
		primaryKey({ columns: [t.id], name: 'users_pkey' }),
		checkOf('users_c_check', sql`${t.c} > 0`),
	]);
	const move = await statementsOf({ app, users }, { app, users: movedUsers }, ['dbo.users->app.users']);
	const defaultName = (await diff({}, { users }, [])).next.defaults.list()[0].name;
	const sameName = await statementsOf({ app, users }, { app, users, other: app.table(defaultName, { id: int() }) });

	expect(conflicts(move, sameName)).toBe(true);
});

test('a column rename conflicts with a new plain view that reads the column', async () => {
	const rename = await statementsOf({ users }, {
		users: mssqlTable('users', { id: int().notNull(), d: int('d').default(0) }, (t) => [
			primaryKey({ columns: [t.id], name: 'users_pkey' }),
			checkOf('users_c_check', sql`${t.d} > 0`),
		]),
	}, ['dbo.users.c->dbo.users.d']);
	const withView = await statementsOf({ users }, {
		users,
		names: mssqlView('names').as((qb) => qb.select({ c: users.c }).from(users)),
	});

	expect(withView.map((it) => it.type)).toStrictEqual(['create_view']);
	expect(conflicts(rename, withView)).toBe(true);
});

test('a type change of a column conflicts with a new schema-bound view that reads the column', async () => {
	const alter = await statementsOf({ users }, {
		users: mssqlTable('users', { id: int().notNull(), c: bigint({ mode: 'number' }).default(0) }, (t) => [
			primaryKey({ columns: [t.id], name: 'users_pkey' }),
			checkOf('users_c_check', sql`${t.c} > 0`),
		]),
	});
	const bound = await statementsOf({ users }, {
		users,
		bound: mssqlView('bound', { c: int() }).with({ schemaBinding: true }).as(sql`SELECT ${users.c} FROM ${users}`),
	});
	const plain = await statementsOf({ users }, {
		users,
		plain: mssqlView('plain', { c: int() }).as(sql`SELECT ${users.c} FROM ${users}`),
	});

	expect(alter.map((it) => it.type)).toContain('alter_column');
	expect(conflicts(alter, bound)).toBe(true);
	expect(conflicts(alter, plain)).toBe(false);
});

// The check, the WHERE of the index and the computed column read `e`, and the rename of `e` must break them.
test('a column rename conflicts with a new check, filtered index or computed column that reads the column', async () => {
	const posts = mssqlTable('posts', { id: int(), e: int('e'), f: int('f') });
	const rename = await statementsOf({ posts }, {
		posts: mssqlTable('posts', { id: int(), e2: int('e2'), f: int('f') }),
	}, [
		'dbo.posts.e->dbo.posts.e2',
	]);
	const withCheck = (column: 'e' | 'f') =>
		statementsOf({ posts }, {
			posts: mssqlTable('posts', { id: int(), e: int('e'), f: int('f') }, (t) => [
				checkOf('posts_check', sql`${t[column]} > 0`),
			]),
		});
	const checkOnE = await withCheck('e');
	const checkOnF = await withCheck('f');
	const filteredIndex = await statementsOf({ posts }, {
		posts: mssqlTable('posts', { id: int(), e: int('e'), f: int('f') }, (t) => [
			index('posts_f_index').on(t.f).where(sql`${t.e} > 0`),
		]),
	});
	const computed = await statementsOf({ posts }, {
		posts: mssqlTable('posts', {
			id: int(),
			e: int('e'),
			f: int('f'),
			g: int('g').generatedAlwaysAs(sql`[e] + 1`),
		}),
	});

	expect(checkOnE.map((it) => it.type)).toStrictEqual(['add_check']);
	expect(filteredIndex.map((it) => it.type)).toStrictEqual(['create_index']);
	expect(computed.map((it) => it.type)).toStrictEqual(['add_column']);
	expect(conflicts(rename, checkOnE)).toBe(true);
	expect(conflicts(rename, checkOnF)).toBe(false);
	expect(conflicts(rename, filteredIndex)).toBe(true);
	expect(conflicts(rename, computed)).toBe(true);
});

test('a column rename conflicts with a new index on that column', async () => {
	const posts = mssqlTable('posts', { id: int(), e: int('e') });
	const rename = await statementsOf({ posts }, { posts: mssqlTable('posts', { id: int(), e2: int('e2') }) }, [
		'dbo.posts.e->dbo.posts.e2',
	]);
	const withIndex = await statementsOf({ posts }, {
		posts: mssqlTable('posts', { id: int(), e: int('e') }, (t) => [index('posts_e_index').on(t.e)]),
	});

	expect(withIndex.map((it) => it.type)).toStrictEqual(['create_index']);
	expect(conflicts(rename, withIndex)).toBe(true);
});

test('new columns with defaults on different tables commute', async () => {
	const posts = mssqlTable('posts', { id: int() });
	const a = await statementsOf({ users, posts }, {
		users: mssqlTable('users', { id: int().notNull(), c: int().default(0), e: int().default(1) }, (t) => [
			primaryKey({ columns: [t.id], name: 'users_pkey' }),
			checkOf('users_c_check', sql`${t.c} > 0`),
		]),
		posts,
	});
	const b = await statementsOf({ users, posts }, {
		users,
		posts: mssqlTable('posts', { id: int(), f: int().default(1) }),
	});

	expect(a.map((it) => it.type)).toStrictEqual(['add_column']);
	expect(b.map((it) => it.type)).toStrictEqual(['add_column']);
	expect(conflicts(a, b)).toBe(false);
});

// The invariants below hold for every row of the catalog. `build` starts the name of every object with the
// prefix, so rows with the prefixes `A` and `B` change no common object.
const TYPES = Object.keys(rows());
const PAIRS = TYPES.flatMap((t1) => TYPES.map((t2) => ({ t1, t2 })));
const A = 'A_';
const B = 'B_';

const SCHEMA_TYPES = ['create_schema', 'drop_schema', 'rename_schema'];
// The types whose target is the table or a child of the table.
const UNDER_TABLE = TYPES.filter(
	(type) => !type.includes('view') && !type.startsWith('create_table') && !SCHEMA_TYPES.includes(type),
);

test.each(PAIRS)('statements on different objects commute: $t1 ∥ $t2', ({ t1, t2 }) => {
	expect(conflicts([build(t1, A)], [build(t2, B)])).toBe(false);
});

test.each(PAIRS)('the verdict does not depend on the order of the branches: $t1 ∥ $t2', ({ t1, t2 }) => {
	expect(conflicts([build(t1, A)], [build(t2, A)])).toBe(conflicts([build(t2, A)], [build(t1, A)]));
});

// Two footprints with one `sqlHash` are one change. Another `sqlHash` makes a separate change of the same
// object, and two separate changes of one object must conflict.
test.each(TYPES)('two different changes of one object conflict: %s', (type) => {
	const [footprint] = footprintsOfStatements([build(type, A)]);
	const other = { ...footprint, ...(footprint.sqlHash && { sqlHash: 'other' }) };
	expect(findConflict([footprint], [other])).toBeDefined();
});

test.each(TYPES)('a statement conflicts with itself only when its SQL is not idempotent: %s', (type) => {
	const [footprint] = footprintsOfStatements([build(type, A)]);
	expect(conflicts([build(type, A)], [build(type, A)])).toBe(footprint.sqlHash === undefined);
});

test.each(TYPES.filter((type) => !SCHEMA_TYPES.includes(type)))('a schema drop conflicts with %s', (type) => {
	expect(conflicts([build('drop_schema', A)], [build(type, A)])).toBe(true);
});

test.each(UNDER_TABLE.filter((type) => type !== 'drop_table'))('a table drop conflicts with %s', (type) => {
	expect(conflicts([build('drop_table', A)], [build(type, A)])).toBe(true);
});

test.each(UNDER_TABLE.filter((type) => type !== 'rename_table'))('a table rename conflicts with %s', (type) => {
	expect(conflicts([build('rename_table', A)], [build(type, A)])).toBe(true);
});

test.each(UNDER_TABLE.filter((type) => type !== 'move_table'))('a table move conflicts with %s', (type) => {
	expect(conflicts([build('move_table', A)], [build(type, A)])).toBe(true);
});

test.each(['create_view', 'create_view:schemabinding', 'alter_view', 'alter_view:schemabinding'])(
	'a drop of a column that a view reads conflicts with %s',
	(type) => {
		expect(conflicts([build('drop_column', A)], [build(type, A)])).toBe(true);
	},
);

test('extra statements on a branch never remove a conflict', () => {
	expect(conflicts([build('drop_table', A)], [build('add_column', A)])).toBe(true);
	expect(
		conflicts(
			[build('drop_table', A), build('add_check', B)],
			[build('add_column', A), build('create_view', B)],
		),
	).toBe(true);
});
