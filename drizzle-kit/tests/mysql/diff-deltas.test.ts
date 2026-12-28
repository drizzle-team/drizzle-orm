import { sql } from 'drizzle-orm';
import { check, foreignKey, index, int, mysqlTable, mysqlView, text, varchar } from 'drizzle-orm/mysql-core';
import { expect, test } from 'vitest';
import { diff } from './mocks';

const users = mysqlTable('users', {
	id: int().primaryKey(),
	name: varchar({ length: 255 }),
	age: int(),
}, (t) => [index('users_name_idx').on(t.name), check('users_age_check', sql`${t.age} > 0`)]);

const posts = mysqlTable('posts', {
	id: int().primaryKey(),
	authorId: int('author_id'),
}, (t) => [foreignKey({ columns: [t.authorId], foreignColumns: [users.id], name: 'posts_author_fk' })]);

test('a table rename is one rename delta', async () => {
	const from = mysqlTable('users', { id: int().primaryKey(), name: varchar({ length: 255 }) }, (t) => [
		index('users_name_idx').on(t.name),
	]);
	const to = mysqlTable('people', { id: int().primaryKey(), name: varchar({ length: 255 }) }, (t) => [
		index('users_name_idx').on(t.name),
	]);
	const postsFrom = mysqlTable('posts', { id: int().primaryKey(), authorId: int('author_id') }, (t) => [
		foreignKey({ columns: [t.authorId], foreignColumns: [from.id], name: 'posts_author_fk' }),
	]);
	const postsTo = mysqlTable('posts', { id: int().primaryKey(), authorId: int('author_id') }, (t) => [
		foreignKey({ columns: [t.authorId], foreignColumns: [to.id], name: 'posts_author_fk' }),
	]);

	const { deltas } = await diff({ users: from, posts: postsFrom }, { people: to, posts: postsTo }, ['users->people']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'tables\0["users"]', set: { name: 'people' } }]);
});

test('a table rename also alters the text of a check that names the table', async () => {
	const people = mysqlTable('people', {
		id: int().primaryKey(),
		name: varchar({ length: 255 }),
		age: int(),
	}, (t) => [index('users_name_idx').on(t.name), check('users_age_check', sql`${t.age} > 0`)]);
	const postsToPeople = mysqlTable('posts', {
		id: int().primaryKey(),
		authorId: int('author_id'),
	}, (t) => [foreignKey({ columns: [t.authorId], foreignColumns: [people.id], name: 'posts_author_fk' })]);

	const { deltas } = await diff({ users, posts }, { people, posts: postsToPeople }, ['users->people']);

	expect(deltas).toStrictEqual([
		{ op: 'rename', key: 'tables\0["users"]', set: { name: 'people' } },
		{ op: 'alter', key: 'checks\0["people","users_age_check"]', set: { value: '`people`.`age` > 0' } },
	]);
});

test('a column rename is one rename delta', async () => {
	const renamed = mysqlTable('users', {
		id: int().primaryKey(),
		fullName: varchar('full_name', { length: 255 }),
		age: int(),
	}, (t) => [index('users_name_idx').on(t.fullName), check('users_age_check', sql`${t.age} > 0`)]);

	const { deltas } = await diff({ users, posts }, { users: renamed, posts }, ['users.name->users.full_name']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'columns\0["users","name"]', set: { name: 'full_name' } }]);
});

test('a view rename is one rename delta', async () => {
	const from = { users, v: mysqlView('users_view').as((qb) => qb.select().from(users)) };
	const to = { users, v: mysqlView('people_view').as((qb) => qb.select().from(users)) };

	const { deltas } = await diff(from, to, ['users_view->people_view']);

	expect(deltas).toStrictEqual([{ op: 'rename', key: 'views\0["users_view"]', set: { name: 'people_view' } }]);
});

test('creates, drops and alters give one delta for each entity', async () => {
	const altered = mysqlTable('users', {
		id: int().primaryKey(),
		name: text(),
		email: varchar({ length: 255 }),
	}, (t) => [index('users_name_idx').on(t.name), check('users_age_check', sql`${t.id} > 0`)]);

	const { deltas } = await diff({ users, posts }, { users: altered }, []);

	expect(deltas).toStrictEqual(
		expect.arrayContaining([
			{
				op: 'create',
				row: {
					entityType: 'columns',
					table: 'users',
					name: 'email',
					type: 'varchar(255)',
					notNull: false,
					autoIncrement: false,
					default: null,
					onUpdateNow: false,
					onUpdateNowFsp: null,
					charSet: null,
					collation: null,
					generated: null,
				},
			},
			{ op: 'drop', key: 'columns\0["users","age"]' },
			{ op: 'drop', key: 'tables\0["posts"]' },
			{ op: 'alter', key: 'columns\0["users","name"]', set: { type: 'text' } },
			{ op: 'alter', key: 'checks\0["users","users_age_check"]', set: { value: '`users`.`id` > 0' } },
		]),
	);
	expect(deltas).toHaveLength(9);
	expect(deltas.filter((it) => it.op === 'rename')).toStrictEqual([]);
});
