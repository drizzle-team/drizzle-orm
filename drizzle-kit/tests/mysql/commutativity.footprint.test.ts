// Verifies the verdict of the mysql footprint rules for a fixed list of branch pairs, and the invariants over the
// whole catalog. The pairs cover the name scopes of MySQL: index names are unique in a table, foreign key names
// and check names are unique in a database, and tables and views share one namespace.

import { sql } from 'drizzle-orm';
import { check as checkOf, int, mysqlTable, mysqlView, text } from 'drizzle-orm/mysql-core';
import { describeFootprint, findConflict } from 'src/commutativity/engine';
import type { JsonStatement } from 'src/dialects/mysql/statements';
import { expect, test } from 'vitest';
import { build, check, col, fk, footprintsOfStatements, idx, rows, table, view } from './commutativity-catalog';
import { diff } from './mocks';

const conflicts = (a: JsonStatement[], b: JsonStatement[]) =>
	!!findConflict(footprintsOfStatements(a), footprintsOfStatements(b));

type Case = { name: string; a: JsonStatement[]; b: JsonStatement[]; expect: 'conflict' | 'commute' };

const S = {
	createIndex: (table: string, name: string, columns: string[]): JsonStatement => ({
		type: 'create_index',
		index: idx(table, name, columns),
	}),
	dropIndex: (table: string, name: string, columns: string[]): JsonStatement => ({
		type: 'drop_index',
		index: idx(table, name, columns),
	}),
	renameColumn: (table: string, from: string, to: string): JsonStatement => ({
		type: 'rename_column',
		table,
		from,
		to,
	}),
	createFk: (table: string, name: string): JsonStatement => ({
		type: 'create_fk',
		fk: fk(table, name, ['ref_id'], 'refs', ['id']),
	}),
	createCheck: (table: string, name: string): JsonStatement => ({
		type: 'create_check',
		check: check(table, name, '`c` > 0'),
		columns: ['c'],
	}),
	addColumn: (table: string, name: string): JsonStatement => ({
		type: 'add_column',
		column: col(table, name),
		isPK: false,
	}),
};

const cases: Case[] = [
	{
		name: 'two new tables whose names differ only in case conflict, because MySQL can compare names without case',
		a: [{ type: 'create_table', table: table('Users', [col('Users', 'id')]) }],
		b: [{ type: 'create_table', table: table('users', [col('users', 'id')]) }],
		expect: 'conflict',
	},
	{
		name: 'a column rename conflicts with a new index whose expression names the column in another case',
		a: [S.renameColumn('t', 'email', 'contact')],
		b: [{
			type: 'create_index',
			index: { ...idx('t', 'ix_expr', []), columns: [{ value: '(lower(EMAIL))', isExpression: true }] },
		}],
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
		name: 'two new indexes with one name on different tables commute',
		a: [S.createIndex('users', 'ix', ['c'])],
		b: [S.createIndex('posts', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'two index drops with one name on different tables commute',
		a: [S.dropIndex('users', 'ix', ['c'])],
		b: [S.dropIndex('posts', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'two new indexes with one name on one table conflict',
		a: [S.createIndex('users', 'ix', ['c'])],
		b: [S.createIndex('users', 'ix', ['d'])],
		expect: 'conflict',
	},
	{
		name: 'two new foreign keys with one name on different tables conflict',
		a: [S.createFk('users', 'owner_fk')],
		b: [S.createFk('posts', 'owner_fk')],
		expect: 'conflict',
	},
	{
		name: 'two new checks with one name on different tables conflict',
		a: [S.createCheck('users', 'positive')],
		b: [S.createCheck('posts', 'positive')],
		expect: 'conflict',
	},
	{
		name: 'a new check conflicts with a new table that has a check with that name',
		a: [S.createCheck('users', 'positive')],
		b: [{
			type: 'create_table',
			table: {
				name: 'posts',
				columns: [col('posts', 'c')],
				pk: null,
				fks: [],
				checks: [check('posts', 'positive', '`c` > 0')],
				indexes: [],
			},
		}],
		expect: 'conflict',
	},
	{
		name: 'a new foreign key and a new check with one name commute, because each kind has its own namespace',
		a: [S.createFk('users', 'owner')],
		b: [S.createCheck('posts', 'owner')],
		expect: 'commute',
	},
	{
		name: 'changes to different tables commute',
		a: [S.addColumn('users', 'email'), S.createIndex('users', 'users_email', ['email'])],
		b: [S.addColumn('posts', 'title'), { type: 'drop_table', table: 'comments' }],
		expect: 'commute',
	},
	{
		name: 'the same idempotent column change on both branches is one change',
		a: [build('alter_column')],
		b: [build('alter_column')],
		expect: 'commute',
	},
	{
		name: 'the same recreate of a generated column on both branches is one change',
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
		name: 'two different changes of one column conflict, because MODIFY COLUMN writes the whole column',
		a: [build('alter_column')],
		b: [build('alter_column:pk')],
		expect: 'conflict',
	},
	{
		name: 'a new table conflicts with a new view of the same name',
		a: [{
			type: 'create_table',
			table: { name: 'things', columns: [col('things', 'id')], pk: null, fks: [], checks: [], indexes: [] },
		}],
		b: [{
			type: 'create_view',
			view: view('things', 'select 1'),
			replace: false,
			dependencies: { tables: [], views: [], columns: [] },
		}],
		expect: 'conflict',
	},
	{
		name: 'a table rename conflicts with a new view that reads the table',
		a: [{ type: 'rename_table', from: 't', to: 't_new' }],
		b: [build('create_view')],
		expect: 'conflict',
	},
	{
		name: 'a column rename conflicts with a new check on that column',
		a: [S.renameColumn('users', 'c', 'c2')],
		b: [S.createCheck('users', 'positive')],
		expect: 'conflict',
	},
	{
		name: 'a column rename conflicts with a new index whose expression reads the column',
		a: [S.renameColumn('t', 'c1', 'c1_new')],
		b: [build('create_index:expression')],
		expect: 'conflict',
	},
	{
		name: 'a table rename conflicts with an index drop on that table, because DROP INDEX names the table',
		a: [{ type: 'rename_table', from: 'users', to: 'people' }],
		b: [S.dropIndex('users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'a new foreign key conflicts with a drop of the index on its referenced column',
		a: [S.createFk('users', 'owner_fk')],
		b: [S.dropIndex('refs', 'refs_id', ['id'])],
		expect: 'conflict',
	},
	{
		name: 'a drop of a column conflicts with a drop of a foreign key on that column',
		a: [build('drop_column')],
		b: [build('drop_constraint:fk')],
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

test('the conflict report keeps the case of the names', () => {
	const [footprint] = footprintsOfStatements([S.renameColumn('Users', 'Email', 'contact')]);
	expect(describeFootprint(footprint).description).toBe('rename_column: Email on Users table');
});

// The diff fills the columns of a check and the dependencies of a view from the DDL. These cases read them from
// real diffs.
const users = mysqlTable('users', { id: int(), name: text() });
const statementsOf = async (to: Parameters<typeof diff>[1], renames: string[] = []) =>
	(await diff({ users }, to, renames)).statements;

test('a table rename conflicts with a new view that reads the table', async () => {
	const rename = await statementsOf({ accounts: mysqlTable('accounts', { id: int(), name: text() }) }, [
		'users->accounts',
	]);
	const view = await statementsOf({ users, usersView: mysqlView('users_view').as((qb) => qb.select().from(users)) });

	expect(view.map((it) => it.type)).toStrictEqual(['create_view']);
	expect(conflicts(rename, view)).toBe(true);
});

test('a column rename conflicts with a new view that reads the column', async () => {
	const rename = await statementsOf({ users: mysqlTable('users', { id: int(), fullName: text('full_name') }) }, [
		'users.name->users.full_name',
	]);
	const view = await statementsOf({
		users,
		names: mysqlView('names').as((qb) => qb.select({ name: users.name }).from(users)),
	});

	expect(view.map((it) => it.type)).toStrictEqual(['create_view']);
	expect(conflicts(rename, view)).toBe(true);
});

test('a column rename conflicts with a new check that reads the column', async () => {
	const rename = await statementsOf({ users: mysqlTable('users', { id: int(), fullName: text('full_name') }) }, [
		'users.name->users.full_name',
	]);
	const withCheck = await statementsOf({
		users: mysqlTable('users', { id: int(), name: text() }, (t) => [checkOf('name_set', sql`${t.name} <> ''`)]),
	});

	expect(withCheck.map((it) => it.type)).toStrictEqual(['create_check']);
	expect(conflicts(rename, withCheck)).toBe(true);
});

test('a column rename commutes with a new check on another column', async () => {
	const rename = await statementsOf({ users: mysqlTable('users', { id: int(), fullName: text('full_name') }) }, [
		'users.name->users.full_name',
	]);
	const withCheck = await statementsOf({
		users: mysqlTable('users', { id: int(), name: text() }, (t) => [checkOf('id_positive', sql`${t.id} > 0`)]),
	});

	expect(conflicts(rename, withCheck)).toBe(false);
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

test.each(UNDER_TABLE.filter((type) => type !== 'rename_table'))('a table rename conflicts with %s', (type) => {
	expect(conflicts([build('rename_table', A)], [build(type, A)])).toBe(true);
});

test.each(['create_view', 'create_view:replace', 'alter_view'])(
	'a drop of a column that a view reads conflicts with %s',
	(type) => {
		expect(conflicts([build('drop_column', A)], [build(type, A)])).toBe(true);
	},
);

test('extra statements on a branch never remove a conflict', () => {
	expect(conflicts([build('drop_table', A)], [build('add_column', A)])).toBe(true);
	expect(
		conflicts(
			[build('drop_table', A), build('create_check', B)],
			[build('add_column', A), build('create_view', B)],
		),
	).toBe(true);
});
