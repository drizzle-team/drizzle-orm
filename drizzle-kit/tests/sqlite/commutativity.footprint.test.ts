// Verifies the verdict of the sqlite footprint rules for a fixed list of branch pairs, and the invariants over the
// whole catalog. The pairs cover the name scope of SQLite: tables, views and indexes share one namespace for the
// whole database.

import { sql } from 'drizzle-orm';
import { check as checkOf, int, sqliteTable, sqliteView, text } from 'drizzle-orm/sqlite-core';
import { describeFootprint, findConflict } from 'src/commutativity/engine';
import type { JsonStatement } from 'src/dialects/sqlite/statements';
import { expect, test } from 'vitest';
import { build, col, fk, footprintsOfStatements, idx, recreate, rows, table, view } from './commutativity-catalog';
import { diff } from './mocks';

const conflicts = (a: JsonStatement[], b: JsonStatement[]) =>
	!!findConflict(footprintsOfStatements(a), footprintsOfStatements(b));

type Case = { name: string; a: JsonStatement[]; b: JsonStatement[]; expect: 'conflict' | 'commute' };

const S = {
	createIndex: (tableName: string, name: string, columns: string[]): JsonStatement => ({
		type: 'create_index',
		index: idx(tableName, name, columns),
	}),
	dropIndex: (tableName: string, name: string, columns: string[]): JsonStatement => ({
		type: 'drop_index',
		index: idx(tableName, name, columns),
	}),
	renameColumn: (tableName: string, from: string, to: string): JsonStatement => ({
		type: 'rename_column',
		table: tableName,
		from,
		to,
	}),
	addColumn: (tableName: string, name: string): JsonStatement => ({
		type: 'add_column',
		column: col(tableName, name),
		fk: null,
	}),
	createTable: (name: string): JsonStatement => ({ type: 'create_table', table: table(name, [col(name, 'id')]) }),
};

const users = table('users', [col('users', 'id'), col('users', 'name')]);
const recreateUsers = recreate(users, table('users', [col('users', 'id'), col('users', 'name', { notNull: true })]));
// The recreate adds the column `created_at`. Its SQL copies only `id` and `name`, so a second run resets the new column.
const recreateUsersWithNewColumn = recreate(
	users,
	table('users', [...users.columns, col('users', 'created_at', { default: '(unixepoch())' })]),
);
const postsWithKeyTo = (column: string): JsonStatement => ({
	type: 'create_table',
	table: table('posts', [col('posts', 'user_ref')], {
		fks: [fk('posts', 'posts_user_ref_fk', ['user_ref'], 'users', [column])],
	}),
});
const usersWithUniqueName = table('users', users.columns, {
	uniques: [{
		table: 'users',
		name: 'users_name_unique',
		columns: ['name'],
		nameExplicit: false,
		entityType: 'uniques',
	}],
});
const generatedName = col('users', 'name', { generated: { type: 'stored', as: 'lower(`id`)' } });

const cases: Case[] = [
	{
		name: 'two new tables whose names differ only in case conflict, because SQLite compares names without case',
		a: [S.createTable('Users')],
		b: [S.createTable('users')],
		expect: 'conflict',
	},
	{
		name: 'a column rename conflicts with a new index whose expression names the column in another case',
		a: [S.renameColumn('users', 'name', 'full_name')],
		b: [{
			type: 'create_index',
			index: { ...idx('users', 'ix', []), columns: [{ value: 'lower(NAME)', isExpression: true }] },
		}],
		expect: 'conflict',
	},
	{
		name: 'a recreate that removes a unique constraint conflicts with a new foreign key to its column',
		a: [recreate(usersWithUniqueName, users)],
		b: [postsWithKeyTo('name')],
		expect: 'conflict',
	},
	{
		name: 'a drop of a unique index conflicts with a new foreign key to its column',
		a: [{ type: 'drop_index', index: idx('users', 'users_name_ix', ['name'], { isUnique: true }) }],
		b: [postsWithKeyTo('name')],
		expect: 'conflict',
	},
	{
		name: 'the same recreate on both branches conflicts when a generated column becomes plain, because a second '
			+ 'run resets it',
		a: [recreate(table('users', [col('users', 'id'), generatedName]), users)],
		b: [recreate(table('users', [col('users', 'id'), generatedName]), users)],
		expect: 'conflict',
	},
	{
		name: 'a column rename conflicts with a new index on that column',
		a: [S.renameColumn('users', 'c', 'c2')],
		b: [S.createIndex('users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'a column rename commutes with a new index on another column',
		a: [S.renameColumn('users', 'c', 'c2')],
		b: [S.createIndex('users', 'ix', ['d'])],
		expect: 'commute',
	},
	{
		name: 'two new indexes with one name on different tables conflict, because index names are database-wide',
		a: [S.createIndex('users', 'ix', ['c'])],
		b: [S.createIndex('posts', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'a new index conflicts with a new table of the same name',
		a: [S.createIndex('users', 'things', ['c'])],
		b: [S.createTable('things')],
		expect: 'conflict',
	},
	{
		name: 'a new table conflicts with a new view of the same name',
		a: [S.createTable('things')],
		b: [{
			type: 'create_view',
			view: view('things', 'select 1'),
			dependencies: { tables: [], views: [], columns: [] },
		}],
		expect: 'conflict',
	},
	{
		name:
			'an index drop conflicts with a rename of its table, because the snapshot stores the drop under the table name',
		a: [{ type: 'rename_table', from: 'users', to: 'people' }],
		b: [S.dropIndex('users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'an index drop commutes with a rename of its column',
		a: [S.renameColumn('users', 'c', 'c2')],
		b: [S.dropIndex('users', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'changes to different tables commute',
		a: [S.addColumn('users', 'email'), S.createIndex('users', 'users_email', ['email'])],
		b: [S.addColumn('posts', 'title'), { type: 'drop_table', tableName: 'comments' }],
		expect: 'commute',
	},
	{
		name: 'the same column recreate on both branches is one change',
		a: [build('recreate_column')],
		b: [build('recreate_column')],
		expect: 'commute',
	},
	{
		name: 'the same table recreate on both branches is one change',
		a: [recreateUsers],
		b: [recreateUsers],
		expect: 'commute',
	},
	{
		name: 'the same table recreate on both branches conflicts when it adds a column, because a second run resets it',
		a: [recreateUsersWithNewColumn],
		b: [recreateUsersWithNewColumn],
		expect: 'conflict',
	},
	{
		name: 'a table recreate conflicts with a new column on that table, because the recreate loses the column',
		a: [recreateUsers],
		b: [S.addColumn('users', 'email')],
		expect: 'conflict',
	},
	{
		name: 'a table recreate commutes with a new table that has a foreign key to it',
		a: [recreateUsers],
		b: [{
			type: 'create_table',
			table: table('posts', [col('posts', 'user_id')], {
				fks: [fk('posts', 'posts_user_id_fk', ['user_id'], 'users', ['id'])],
			}),
		}],
		expect: 'commute',
	},
	{
		name: 'a table rename conflicts with a new column that has a foreign key to the table',
		a: [{ type: 'rename_table', from: 'users', to: 'people' }],
		b: [{ type: 'add_column', column: col('posts', 'user_id'), fk: fk('posts', 'fk', ['user_id'], 'users', ['id']) }],
		expect: 'conflict',
	},
];

test.each(cases)('$name', ({ a, b, expect: want }) => {
	expect(conflicts(a, b)).toBe(want === 'conflict');
});

test('the conflict report names the table of a column and of an index', () => {
	const [column, index] = footprintsOfStatements([build('rename_column'), build('drop_index')]);
	expect(describeFootprint(column)).toStrictEqual({
		action: 'rename_column',
		description: 'rename_column: c1 on t table',
		target: { kind: 'column', schema: '', table: 't', name: 'c1' },
	});
	expect(describeFootprint(index).description).toBe('drop_index: ix on t table');
});

// The diff fills the dependencies of a view and the checks of a recreated table from the DDL. These cases read
// them from real diffs.
const usersTable = sqliteTable('users', { id: int(), name: text() });
const statementsOf = async (to: Parameters<typeof diff>[1], renames: string[] = []) =>
	(await diff({ users: usersTable }, to, renames)).statements;

test('a table rename conflicts with a new view that reads the table', async () => {
	const rename = await statementsOf({ accounts: sqliteTable('accounts', { id: int(), name: text() }) }, [
		'users->accounts',
	]);
	const withView = await statementsOf({
		users: usersTable,
		usersView: sqliteView('users_view').as((qb) => qb.select().from(usersTable)),
	});

	expect(withView.map((it) => it.type)).toStrictEqual(['create_view']);
	expect(conflicts(rename, withView)).toBe(true);
});

test('a column rename conflicts with a new view that reads the column', async () => {
	const rename = await statementsOf({ users: sqliteTable('users', { id: int(), fullName: text('full_name') }) }, [
		'users.name->users.full_name',
	]);
	const withView = await statementsOf({
		users: usersTable,
		names: sqliteView('names').as((qb) => qb.select({ name: usersTable.name }).from(usersTable)),
	});

	expect(withView.map((it) => it.type)).toStrictEqual(['create_view']);
	expect(conflicts(rename, withView)).toBe(true);
});

test('a column rename conflicts with a new check that reads the column', async () => {
	const rename = await statementsOf({ users: sqliteTable('users', { id: int(), fullName: text('full_name') }) }, [
		'users.name->users.full_name',
	]);
	const withCheck = await statementsOf({
		users: sqliteTable('users', { id: int(), name: text() }, (t) => [checkOf('name_set', sql`${t.name} <> ''`)]),
	});

	expect(withCheck.map((it) => it.type)).toStrictEqual(['recreate_table']);
	expect(conflicts(rename, withCheck)).toBe(true);
});

// The invariants below hold for every row of the catalog. `build` starts the name of every object with the
// prefix, so rows with the prefixes `A` and `B` change no common object.
const TYPES = Object.keys(rows());
const PAIRS = TYPES.flatMap((t1) => TYPES.map((t2) => ({ t1, t2 })));
const A = 'A_';
const B = 'B_';

// The types whose target is the table or a child of the table.
const UNDER_TABLE = TYPES.filter((type) => !type.includes('view') && !type.startsWith('create_table'));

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

test.each(UNDER_TABLE.filter((type) => type !== 'drop_table'))('a table drop conflicts with %s', (type) => {
	expect(conflicts([build('drop_table', A)], [build(type, A)])).toBe(true);
});

// DROP INDEX names only the index, so it works after a rename of the table.
test.each(UNDER_TABLE.filter((type) => type !== 'rename_table' && type !== 'drop_index'))(
	'a table rename conflicts with %s',
	(type) => {
		expect(conflicts([build('rename_table', A)], [build(type, A)])).toBe(true);
	},
);

test.each(UNDER_TABLE.filter((type) => !type.startsWith('recreate_table')))(
	'a table recreate conflicts with %s',
	(type) => {
		expect(conflicts([build('recreate_table', A)], [build(type, A)])).toBe(true);
	},
);

test('a drop of a column that a view reads conflicts with a new view', () => {
	expect(conflicts([build('drop_column', A)], [build('create_view', A)])).toBe(true);
});

test('extra statements on a branch never remove a conflict', () => {
	expect(conflicts([build('drop_table', A)], [build('add_column', A)])).toBe(true);
	expect(
		conflicts(
			[build('drop_table', A), build('create_index', B)],
			[build('add_column', A), build('create_view', B)],
		),
	).toBe(true);
});
