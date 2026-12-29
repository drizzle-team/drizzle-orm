import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import {
	check,
	foreignKey,
	index,
	integer,
	type SQLiteColumnBuilder,
	sqliteTable,
	sqliteView,
	text,
	unique,
} from 'drizzle-orm/sqlite-core';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { createDDL } from 'src/dialects/sqlite/ddl';
import { ddlDiff } from 'src/dialects/sqlite/diff';
import { applyDeltas } from 'src/migrations/reconstruct';
import { mockResolver } from 'src/utils/mocks';
import { expect, test } from 'vitest';
import { drizzleToDDL, type SqliteSchema } from './mocks';

// Diffs two schemas and checks that the deltas turn the old state into the new state. It returns the deltas, the
// statement types and the state that the deltas give.
const diff = async (from: SqliteSchema, to: SqliteSchema, renames: string[] = []) => {
	const { ddl: ddl1 } = drizzleToDDL(from);
	const { ddl: ddl2, metadata } = drizzleToDDL(to);
	// The diff changes both of its states, so the copy must come first.
	const parent = ddl1.clone();
	const { sqlStatements: createSql } = await ddlDiff(
		createDDL(),
		ddl1.clone(),
		() => mockResolver(new Set()),
		'default',
	);
	const { deltas, statements, sqlStatements } = await ddlDiff(
		ddl1,
		ddl2,
		() => mockResolver(new Set(renames)),
		'default',
		metadata,
	);
	const rebuilt = applyDeltas(parent, deltas);
	expect(normalizeDDL(rebuilt.entities.list()), 'the deltas rebuild the new state').toStrictEqual(
		normalizeDDL(ddl2.entities.list()),
	);
	const db = new Database(':memory:');
	for (const it of [...createSql, ...sqlStatements]) db.exec(it);
	db.close();
	return { deltas, types: statements.map((it) => it.type), sqlStatements, rebuilt };
};

const usersTable = (name: string, columns: Record<string, SQLiteColumnBuilder<any>> = {}) =>
	sqliteTable(name, { id: integer().primaryKey(), name: text(), age: integer(), ...columns }, (t) => [
		index('users_name_idx').on(t.name),
		check('users_age_check', sql`${t.age} > 0`),
	]);
const users = usersTable('users');
const parent = sqliteTable('parent', { id: integer().primaryKey() });

test('a table rename is one rename delta, and the entities of the table follow it', async () => {
	const people = usersTable('people');
	const posts = (target: typeof users) =>
		sqliteTable('posts', { id: integer().primaryKey(), authorId: integer('author_id') }, (t) => [
			foreignKey({ columns: [t.authorId], foreignColumns: [target.id], name: 'posts_author_fk' }),
		]);

	const { deltas, types, rebuilt } = await diff({ users, posts: posts(users) }, { people, posts: posts(people) }, [
		'users->people',
	]);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["users"]', set: { name: 'people' } }]);
	expect(types).toStrictEqual(['rename_table']);
	expect(rebuilt.columns.list({ table: 'people' }).map((it) => it.name)).toStrictEqual(['id', 'name', 'age']);
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })?.table).toBe('people');
	// A SQLite check stores only the column name, so the rename does not change its text.
	expect(rebuilt.checks.one({ name: 'users_age_check' })).toMatchObject({ table: 'people', value: '"age" > 0' });
	expect(rebuilt.fks.one({ name: 'posts_author_fk' })).toMatchObject({ table: 'posts', tableTo: 'people' });
});

test('a table rename keeps the generated name of a foreign key to it', async () => {
	const people = usersTable('people');
	const posts = (target: typeof users) =>
		sqliteTable('posts', { id: integer().primaryKey(), authorId: integer('author_id') }, (t) => [
			foreignKey({ columns: [t.authorId], foreignColumns: [target.id] }),
		]);

	const { deltas, rebuilt } = await diff({ users, posts: posts(users) }, { people, posts: posts(people) }, [
		'users->people',
	]);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["users"]', set: { name: 'people' } }]);
	expect(rebuilt.fks.list()).toMatchObject([{ name: 'fk_posts_author_id_users_id_fk', tableTo: 'people' }]);
});

test('a column rename is one rename delta, and the index on the column follows it', async () => {
	const renamed = sqliteTable('users', { id: integer().primaryKey(), fullName: text('full_name'), age: integer() }, (
		t,
	) => [index('users_name_idx').on(t.fullName), check('users_age_check', sql`${t.age} > 0`)]);

	const { deltas, types, rebuilt } = await diff({ users }, { users: renamed }, ['users.name->users.full_name']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'columns\0["users","name"]', set: { name: 'full_name' } }]);
	expect(types).toStrictEqual(['rename_column']);
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })?.columns).toStrictEqual([
		{ value: 'full_name', isExpression: false },
	]);
});

// Each change makes the diff recreate the table, and the deltas still hold only the changed entities.
test.each([
	{
		name: 'a type change',
		to: { users: usersTable('users', { age: text() }) },
		deltas: [{ op: 'alter', key: 'columns\0["users","age"]', set: { type: 'text' } }],
	},
	{
		name: 'NOT NULL on a column',
		to: { users: usersTable('users', { age: integer().notNull() }) },
		deltas: [{ op: 'alter', key: 'columns\0["users","age"]', set: { notNull: true } }],
	},
	{
		name: 'a new check',
		to: {
			users: sqliteTable('users', { id: integer().primaryKey(), name: text(), age: integer() }, (t) => [
				index('users_name_idx').on(t.name),
				check('users_age_check', sql`${t.age} > 0`),
				check('users_id_check', sql`${t.id} > 0`),
			]),
		},
		deltas: [{
			op: 'create',
			row: { entityType: 'checks', table: 'users', name: 'users_id_check', value: '"id" > 0' },
		}],
	},
	{
		name: 'a new foreign key',
		from: { parent, users: usersTable('users', { parentId: integer('parent_id') }) },
		to: {
			parent,
			users: sqliteTable('users', {
				id: integer().primaryKey(),
				name: text(),
				age: integer(),
				parentId: integer('parent_id'),
			}, (
				t,
			) => [
				index('users_name_idx').on(t.name),
				check('users_age_check', sql`${t.age} > 0`),
				foreignKey({ columns: [t.parentId], foreignColumns: [parent.id] }),
			]),
		},
		deltas: [{
			op: 'create',
			row: {
				entityType: 'fks',
				table: 'users',
				name: 'fk_users_parent_id_parent_id_fk',
				columns: ['parent_id'],
				tableTo: 'parent',
				columnsTo: ['id'],
				onUpdate: 'NO ACTION',
				onDelete: 'NO ACTION',
				nameExplicit: false,
			},
		}],
	},
	{
		name: 'a new unique constraint',
		to: {
			users: sqliteTable('users', { id: integer().primaryKey(), name: text(), age: integer() }, (t) => [
				index('users_name_idx').on(t.name),
				check('users_age_check', sql`${t.age} > 0`),
				unique('users_name_unique').on(t.name),
			]),
		},
		deltas: [{
			op: 'create',
			row: { entityType: 'uniques', table: 'users', name: 'users_name_unique', columns: ['name'], nameExplicit: true },
		}],
	},
	{
		name: 'a column that becomes a stored generated column',
		from: { users: usersTable('users', { upper: text() }) },
		to: { users: usersTable('users', { upper: text().generatedAlwaysAs(sql`upper(name)`, { mode: 'stored' }) }) },
		deltas: [{
			op: 'alter',
			key: 'columns\0["users","upper"]',
			set: { generated: { as: '(upper(name))', type: 'stored' } },
		}],
	},
	{
		name: 'a new stored generated column',
		to: { users: usersTable('users', { upper: text().generatedAlwaysAs(sql`upper(name)`, { mode: 'stored' }) }) },
		deltas: [{
			op: 'create',
			row: {
				entityType: 'columns',
				table: 'users',
				name: 'upper',
				type: 'text',
				notNull: false,
				autoincrement: false,
				default: null,
				generated: { as: '(upper(name))', type: 'stored' },
			},
		}],
	},
	{
		name: 'a dropped column with a check on it',
		from: { users },
		to: {
			users: sqliteTable('users', { id: integer().primaryKey(), name: text() }, (t) => [
				index('users_name_idx').on(t.name),
			]),
		},
		deltas: [
			{ op: 'drop', key: 'columns\0["users","age"]' },
			{ op: 'drop', key: 'checks\0["users","users_age_check"]' },
		],
	},
])('$name recreates the table, and the deltas give the new state', async ({ from = { users }, to, deltas }) => {
	const result = await diff(from, to);

	expect(result.types).toContain('recreate_table');
	expect(result.deltas).toStrictEqual(deltas);
});

test('a column rename with a type change is a rename delta and an alter delta of the new key', async () => {
	const renamed = sqliteTable('users', { id: integer().primaryKey(), fullName: integer('full_name'), age: integer() }, (
		t,
	) => [index('users_name_idx').on(t.fullName), check('users_age_check', sql`${t.age} > 0`)]);

	const { deltas, types } = await diff({ users }, { users: renamed }, ['users.name->users.full_name']);

	expect(types).toStrictEqual(['rename_column', 'recreate_table', 'create_index']);
	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'columns\0["users","name"]', set: { name: 'full_name' } },
		{ op: 'alter', key: 'columns\0["users","full_name"]', set: { type: 'integer' } },
	]);
});

test('a view definition change is one alter delta', async () => {
	const from = { users, v: sqliteView('names', { id: integer() }).as(sql`select id from users`) };
	const to = { users, v: sqliteView('names', { id: integer(), name: text() }).as(sql`select id, name from users`) };

	const { deltas, types } = await diff(from, to);

	expect(types).toStrictEqual(['drop_view', 'create_view']);
	expect(deltas).toStrictEqual([{
		op: 'alter',
		key: 'views\0["names"]',
		set: { definition: 'select id, name from users' },
	}]);
});

test('creates and drops give one delta for each entity', async () => {
	const posts = sqliteTable('posts', { id: integer().primaryKey() });
	const altered = sqliteTable('users', { id: integer().primaryKey(), name: text(), email: text() }, (t) => [
		index('users_name_idx').on(t.name),
	]);

	const { deltas } = await diff({ users, posts }, { users: altered });

	expect(deltas).toStrictEqual(
		expect.arrayContaining([
			{
				op: 'create',
				row: {
					entityType: 'columns',
					table: 'users',
					name: 'email',
					type: 'text',
					notNull: false,
					autoincrement: false,
					default: null,
					generated: null,
				},
			},
			{ op: 'drop', key: 'columns\0["users","age"]' },
			{ op: 'drop', key: 'checks\0["users","users_age_check"]' },
			{ op: 'drop', key: 'tables\0["posts"]' },
		]),
	);
	expect(deltas.filter((it) => it.op === 'rename')).toStrictEqual([]);
});

test('an index that moves to another table under the same name is one alter delta', async () => {
	const posts = sqliteTable('posts', { id: integer().primaryKey(), title: text() });
	const postsWithIndex = sqliteTable('posts', { id: integer().primaryKey(), title: text() }, (t) => [
		index('users_name_idx').on(t.title),
	]);
	const plainUsers = sqliteTable('users', { id: integer().primaryKey(), name: text(), age: integer() }, (t) => [
		check('users_age_check', sql`${t.age} > 0`),
	]);

	const { deltas, sqlStatements } = await diff({ users, posts }, { users: plainUsers, posts: postsWithIndex });

	expect(deltas).toStrictEqual([{
		op: 'alter',
		key: 'indexes\0["users_name_idx"]',
		set: { table: 'posts', columns: [{ value: 'title', isExpression: false }] },
	}]);
	expect(sqlStatements).toStrictEqual([
		'DROP INDEX `users_name_idx`;',
		'CREATE INDEX `users_name_idx` ON `posts` (`title`);',
	]);
});

test('a table rename moves its index without an index statement', async () => {
	const { deltas, sqlStatements, rebuilt } = await diff({ users }, { people: usersTable('people') }, [
		'users->people',
	]);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["users"]', set: { name: 'people' } }]);
	expect(sqlStatements).toStrictEqual(['ALTER TABLE `users` RENAME TO `people`;']);
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })?.table).toBe('people');
});

test('a recreated table gets its index again', async () => {
	const { deltas, sqlStatements } = await diff({ users }, { users: usersTable('users', { age: text() }) });

	expect(deltas).toStrictEqual([{ op: 'alter', key: 'columns\0["users","age"]', set: { type: 'text' } }]);
	expect(sqlStatements.at(-1)).toBe('CREATE INDEX `users_name_idx` ON `users` (`name`);');
	expect(sqlStatements.filter((it) => it.startsWith('DROP INDEX'))).toStrictEqual([]);
});

test('an index name of a dropped table can go to another table in the same migration', async () => {
	const posts = sqliteTable('posts', { id: integer().primaryKey(), title: text() }, (t) => [
		index('users_name_idx').on(t.title),
	]);

	const { deltas, sqlStatements } = await diff({ users }, { posts });

	expect(deltas).toStrictEqual(expect.arrayContaining([
		{ op: 'drop', key: 'tables\0["users"]' },
		{
			op: 'alter',
			key: 'indexes\0["users_name_idx"]',
			set: { table: 'posts', columns: [{ value: 'title', isExpression: false }] },
		},
	]));
	expect(sqlStatements.filter((it) => it.includes('INDEX'))).toStrictEqual([
		'DROP INDEX `users_name_idx`;',
		'CREATE INDEX `users_name_idx` ON `posts` (`title`);',
	]);
});
