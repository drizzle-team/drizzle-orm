import { sql } from 'drizzle-orm';
import {
	type AnyMsSqlColumn,
	check,
	foreignKey,
	index,
	int,
	mssqlSchema,
	mssqlTable,
	mssqlView,
	unique,
	varchar,
} from 'drizzle-orm/mssql-core';
import { applyDeltas } from 'src/migrations/reconstruct';
import { expect, test } from 'vitest';
import { diff, drizzleToDDL, type MssqlDBSchema } from './mocks';

const app = mssqlSchema('app');

const usersTable = (name: string, nameColumn = 'name', checkName?: string) =>
	mssqlTable(name, {
		id: int().primaryKey(),
		name: varchar(nameColumn, { length: 255 }).default('anonymous'),
		age: int(),
	}, (t) => [
		index('users_name_idx').on(t.name),
		unique('users_name_unique').on(t.name),
		...(checkName ? [check(checkName, sql`${t.age} > 0`)] : []),
	]);

const postsTable = (users: { id: AnyMsSqlColumn }, fkName = 'posts_author_fk') =>
	mssqlTable('posts', {
		id: int().primaryKey(),
		authorId: int('author_id'),
	}, (t) => [foreignKey({ columns: [t.authorId], foreignColumns: [users.id], name: fkName })]);

const users = usersTable('users');
const posts = postsTable(users);

// Gives the deltas of the diff and the state that reconstruct builds from the old state and those deltas
const diffAndRebuild = async (from: MssqlDBSchema, to: MssqlDBSchema, renames: string[]) => {
	const { ddl: start } = drizzleToDDL(from);
	const { deltas, next } = await diff(start.clone(), to, renames);
	return { deltas, next, rebuilt: applyDeltas(start.clone(), deltas) };
};

test('a table rename is one rename delta, and the entities that reference the table follow it', async () => {
	const people = usersTable('people');

	const { deltas, rebuilt } = await diffAndRebuild(
		{ users, posts },
		{ people, posts: postsTable(people) },
		['dbo.users->dbo.people'],
	);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["dbo","users"]', set: { name: 'people' } }]);
	expect(rebuilt.fks.one({ name: 'posts_author_fk' })).toMatchObject({ tableTo: 'people' });
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })).toMatchObject({ table: 'people' });
	expect(rebuilt.columns.list({ table: 'people' })).toHaveLength(3);
});

test('a table rename also alters the text of a check that names the table', async () => {
	const { deltas } = await diffAndRebuild(
		{ users: usersTable('users', 'name', 'users_age_check') },
		{ people: usersTable('people', 'name', 'users_age_check') },
		['dbo.users->dbo.people'],
	);

	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'tables\0["dbo","users"]', set: { name: 'people' } },
		{ op: 'alter', key: 'checks\0["dbo","people","users_age_check"]', set: { value: '[people].[age] > 0' } },
	]);
});

test('a column rename is one rename delta, and the index, unique and default follow it', async () => {
	const renamed = usersTable('users', 'full_name');

	const { deltas, rebuilt } = await diffAndRebuild(
		{ users, posts },
		{ users: renamed, posts: postsTable(renamed) },
		['dbo.users.name->dbo.users.full_name'],
	);

	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'columns\0["dbo","users","name"]', set: { name: 'full_name' } },
	]);
	expect(rebuilt.uniques.one({ name: 'users_name_unique' })).toMatchObject({ columns: ['full_name'] });
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })?.columns).toStrictEqual([
		{ value: 'full_name', isExpression: false },
	]);
	expect(rebuilt.defaults.one({ table: 'users' })).toMatchObject({ column: 'full_name' });
});

test('a view rename is one rename delta', async () => {
	const from = { users, v: mssqlView('users_view').as((qb) => qb.select().from(users)) };
	const to = { users, v: mssqlView('people_view').as((qb) => qb.select().from(users)) };

	const { deltas } = await diffAndRebuild(from, to, ['dbo.users_view->dbo.people_view']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'views\0["dbo","users_view"]', set: { name: 'people_view' } }]);
});

test('a check rename is one rename delta', async () => {
	const { deltas } = await diffAndRebuild(
		{ users: usersTable('users', 'name', 'users_age_check') },
		{ users: usersTable('users', 'name', 'users_age_positive') },
		['dbo.users.users_age_check->dbo.users.users_age_positive'],
	);

	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'checks\0["dbo","users","users_age_check"]', set: { name: 'users_age_positive' } },
	]);
});

test('a foreign key rename is one rename delta', async () => {
	const { deltas } = await diffAndRebuild(
		{ users, posts },
		{ users, posts: postsTable(users, 'posts_users_fk') },
		['dbo.posts.posts_author_fk->dbo.posts.posts_users_fk'],
	);

	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'fks\0["dbo","posts","posts_author_fk"]', set: { name: 'posts_users_fk' } },
	]);
});

test('a move of a table to another schema is one delta, and the entities of the table follow it', async () => {
	const moved = app.table('users', {
		id: int().primaryKey(),
		name: varchar({ length: 255 }).default('anonymous'),
		age: int(),
	}, (t) => [index('users_name_idx').on(t.name), unique('users_name_unique').on(t.name)]);

	const { deltas, rebuilt } = await diffAndRebuild(
		{ app, users, posts },
		{ app, users: moved, posts: postsTable(moved) },
		['dbo.users->app.users'],
	);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["dbo","users"]', set: { schema: 'app' } }]);
	expect(rebuilt.columns.list({ table: 'users' }).map((it) => it.schema)).toStrictEqual(['app', 'app', 'app']);
	expect(rebuilt.indexes.one({ name: 'users_name_idx' })).toMatchObject({ schema: 'app' });
	expect(rebuilt.fks.one({ name: 'posts_author_fk' })).toMatchObject({ schemaTo: 'app' });
});

test('a move of a view to another schema is one delta', async () => {
	const from = { app, users, v: mssqlView('users_view').as((qb) => qb.select().from(users)) };
	const to = { app, users, v: app.view('users_view').as((qb) => qb.select().from(users)) };

	const { deltas } = await diffAndRebuild(from, to, ['dbo.users_view->app.users_view']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'views\0["dbo","users_view"]', set: { schema: 'app' } }]);
});

test('the old state plus the deltas is the new state for creates, drops, alters and renames together', async () => {
	const changed = mssqlTable('accounts', {
		id: int().primaryKey(),
		fullName: varchar('full_name', { length: 100 }).default('anonymous'),
		email: varchar({ length: 255 }),
	}, (t) => [index('users_name_idx').on(t.fullName), unique('users_name_unique').on(t.fullName)]);
	const to = { accounts: changed, v: mssqlView('accounts_view').as((qb) => qb.select().from(changed)) };

	const { deltas, next, rebuilt } = await diffAndRebuild(
		{ users, posts },
		to,
		['dbo.users->dbo.accounts', 'dbo.accounts.name->dbo.accounts.full_name'],
	);

	expect(deltas.filter((it) => it.op === 'rename')).toStrictEqual([
		{ op: 'rename', key: 'tables\0["dbo","users"]', set: { name: 'accounts' } },
		{ op: 'rename', key: 'columns\0["dbo","accounts","name"]', set: { name: 'full_name' } },
	]);
	expect(rebuilt.entities.list().map((it) => JSON.stringify(it)).sort()).toStrictEqual(
		next.entities.list().map((it) => JSON.stringify(it)).sort(),
	);
});
