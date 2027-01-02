import type { Hint } from 'src/cli/hints';
import { expect } from 'vitest';
import type { GenerateOptions } from '../other/migration-flow';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow } from './migration-flow';

// The merge cases of mssql: every row of `rows` is a base schema and two or more branches. A branch is a list of
// migrations, and each migration is the schema after it with the rename decisions that generate needs. A schema is
// the source text of a schema file (see `schemaFile`).
//
// A row with `merged` holds branches whose SQL runs in either order. `merged` is the schema that the branches give
// together. A row without `merged` holds branches that check must report: their SQL fails in one order, or it
// leaves a database that neither branch describes. A row that check reports although its SQL runs in either order
// says so in a comment.
//
// To add a case, add a row. `merge-pairs.test.ts` runs every row in the folder flow with each branch as the first
// parent of the merge, and the ground truth test runs the merge of every row with `merged` on a real server.

// A step is one migration of a branch: the schema after it, with the options that generate needs for it.
export type Step = GenerateOptions & { schema: string };
// The input of `forkFlow`. `base` is the schema of the base snapshot, where the branches fork. `first` is the
// index of the branch whose leaf becomes the first parent of a merge, and it defaults to the last branch.
export type Fork = { base: string; branches: Step[][]; first?: number };
// `keepsGeneratedNames` marks a row whose merged state keeps an old generated constraint name after a rename, so
// that state differs from a fresh state of `merged` in that name.
export type Row = Fork & { name: string; merged?: string; keepsGeneratedNames?: boolean };

export const step = (schema: string, ...hints: Hint[]): Step => ({ schema, hints });

// Generates `base` on main and the steps of each branch on a branch of its own, then merges the branches
// into main. The branches have the names a, b, c and so on. The branch `first` generates last, so its leaf
// has the newest folder name. `folders` holds the migration folders of each branch.
export const forkFlow = async ({ base, branches, first = branches.length - 1 }: Fork) => {
	const flow = createMigrationFlow();
	await flow.generate('main', base);
	const names = branches.map((_, idx) => String.fromCharCode(97 + idx));
	for (const name of names) flow.branch(name, 'main');
	const folders: string[][] = branches.map(() => []);
	const order = [...branches.keys()].filter((idx) => idx !== first).concat(first);
	for (const idx of order) {
		for (const { schema, ...options } of branches[idx]) {
			folders[idx].push((await flow.generate(names[idx], schema, options)).folder);
		}
	}
	flow.merge('main', ...names);
	expect(flow.leaves('main').at(-1)).toBe(folders[first].at(-1));
	return { flow, folders };
};

// Builds integer columns from short names. A name that ends with `!` gives a NOT NULL column, and a name that
// ends with `=` gives a column with a default.
const columns = (names: string[]) =>
	names.map((it) => {
		const name = it.replace(/[!=]$/, '');
		return `${name}: int()${it.endsWith('!') ? '.notNull()' : ''}${it.endsWith('=') ? '.default(1)' : ''}`;
	}).join(', ');

// The export names hold the schema and a prefix, so that a table and a view with one name, or two tables with one
// name in two schemas, can be in one schema file. `schema` is `dbo` or `analytics`.
const tableIn = (schema: string, name: string, names: string[], ...extras: string[]) =>
	`export const table_${schema}_${name} = ${schema === 'dbo' ? 'mssqlTable' : `${schema}.table`}('${name}', { ${
		columns(names)
	} }, (t) => [${extras.join(', ')}]);`;
const table = (name: string, names: string[], ...extras: string[]) => tableIn('dbo', name, names, ...extras);
const schema = (...parts: string[]) => parts.join('\n');
const analytics = `export const analytics = mssqlSchema('analytics');`;

const index = (name: string, ...on: string[]) => `index('${name}').on(${on.map((it) => `t.${it}`).join(', ')})`;
const primaryKey = (...on: string[]) => `primaryKey({ columns: [${on.map((it) => `t.${it}`).join(', ')}] })`;
const namedPrimaryKey = (name: string, column: string) => `primaryKey({ name: '${name}', columns: [t.${column}] })`;
const unique = (name: string, column: string) => `unique('${name}').on(t.${column})`;
const check = (name: string, column: string, min = 0) => `check('${name}', sql\`\${t.${column}} > ${min}\`)`;
const foreignKey = (name: string, column: string, parent: string, key: string, cascade = false) =>
	`foreignKey({ name: '${name}', columns: [t.${column}], foreignColumns: [table_dbo_${parent}.${key}] })${
		cascade ? `.onDelete('cascade')` : ''
	}`;

// The view of the view rows. It reads only the table `posts`, which those rows do not change.
const titlesIn = (schema: string, name: string) =>
	`export const view_${schema}_${name} = ${schema === 'dbo' ? 'mssqlView' : `${schema}.view`}('${name}', { `
	+ `title: int() }).as(sql\`select title from [dbo].[posts]\`);`;
const titles = (name: string) => titlesIn('dbo', name);
// A view that reads the column `email` of the table `t`. With `metadata`, the view has VIEW_METADATA.
const emails = (options: { metadata?: boolean } = {}) =>
	`export const view_dbo_emails = mssqlView('emails', { email: int() })${
		options.metadata ? '.with({ viewMetadata: true })' : ''
	}.as(sql\`select email from [dbo].[t]\`);`;

const users = table('users', ['id']);
const accounts = table('accounts', ['id']);
const posts = table('posts', ['id', 'title']);
const usersToAccounts = rename('table', 'dbo.users', 'dbo.accounts');
const usersToAnalytics = rename('table', 'dbo.users', 'analytics.users');

// The schema of most rows: one table `t` with the columns in `names`.
const tableT = (names: string[], ...extras: string[]) => table('t', names, ...extras);
const emailToContact = rename('column', 'dbo.t.email', 'dbo.t.contact');

// A table rename of `t`, and the table `t` after it.
const tToRenamed = rename('table', 'dbo.t', 'dbo.t_new');
const tableRenamed = (names: string[], ...extras: string[]) => table('t_new', names, ...extras);

// A schema for the foreign key rows: a parent table with a primary key, and a child table with a foreign key to
// that key. With `fk: null`, the child table has no foreign key. `added` is one more column of the parent table.
// With `cascade`, the foreign key has ON DELETE CASCADE.
const family = (
	names: {
		parent?: string;
		child?: string;
		key?: string;
		column?: string;
		added?: string;
		fk?: string | null;
		cascade?: boolean;
	} = {},
) => {
	const { parent = 'parent', child = 'child', key = 'id', column = 'parentId', added, cascade } = names;
	const fk = names.fk === undefined ? 'child_parent_fk' : names.fk;
	return schema(
		table(parent, [`${key}!`, 'name', ...(added ? [added] : [])], namedPrimaryKey('family_pk', key)),
		table(child, [column, 'note'], ...(fk ? [foreignKey(fk, column, parent, key, cascade)] : [])),
	);
};

export const rows: Row[] = [
	// ---- tables ----
	{
		name: 'two new tables',
		base: users,
		branches: [[{ schema: schema(users, posts) }], [{ schema: schema(users, accounts) }]],
		merged: schema(users, posts, accounts),
	},
	{
		name: 'a table rename against a new column of another table',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: schema(users, table('posts', ['id', 'title', 'body'])) }],
		],
		merged: schema(accounts, table('posts', ['id', 'title', 'body'])),
	},
	{
		// The primary key keeps its generated name `users_pkey` after the rename.
		name: 'a rename of a table with a generated primary key name against a new column of another table',
		keepsGeneratedNames: true,
		base: schema(table('users', ['id!'], primaryKey('id')), posts),
		branches: [
			[{ schema: schema(table('accounts', ['id!'], primaryKey('id')), posts), hints: [usersToAccounts] }],
			[{ schema: schema(table('users', ['id!'], primaryKey('id')), table('posts', ['id', 'title', 'body'])) }],
		],
		merged: schema(table('accounts', ['id!'], primaryKey('id')), table('posts', ['id', 'title', 'body'])),
	},
	{
		name: 'two renames of two tables',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{
				schema: schema(users, table('articles', ['id', 'title'])),
				hints: [rename('table', 'dbo.posts', 'dbo.articles')],
			}],
		],
		merged: schema(accounts, table('articles', ['id', 'title'])),
	},
	{
		name: 'a table rename against a new index of another table',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: schema(users, table('posts', ['id', 'title'], index('posts_title_ix', 'title'))) }],
		],
		merged: schema(accounts, table('posts', ['id', 'title'], index('posts_title_ix', 'title'))),
	},
	{
		name: 'a table rename against a drop of another table',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: users }],
		],
		merged: accounts,
	},
	{
		name: 'a table rename against a new column of that table',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: schema(table('users', ['id', 'email']), posts) }],
		],
	},
	{
		name: 'a table rename against a new table with the new name',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: schema(users, posts, accounts) }],
		],
	},

	// ---- schemas ----
	{
		// Table names are scoped to the schema.
		name: 'two new tables with one name in two schemas',
		base: schema(analytics, users),
		branches: [
			[{ schema: schema(analytics, users, table('events', ['id'])) }],
			[{ schema: schema(analytics, users, tableIn('analytics', 'events', ['id'])) }],
		],
		merged: schema(analytics, users, table('events', ['id']), tableIn('analytics', 'events', ['id'])),
	},
	{
		name: 'two new tables with one name in one schema',
		base: schema(analytics, users),
		branches: [
			[{ schema: schema(analytics, users, tableIn('analytics', 'events', ['id'])) }],
			[{ schema: schema(analytics, users, tableIn('analytics', 'events', ['id', 'kind'])) }],
		],
	},
	{
		name: 'a table move against a new column of another table',
		base: schema(analytics, users, posts),
		branches: [
			[{ schema: schema(analytics, tableIn('analytics', 'users', ['id']), posts), hints: [usersToAnalytics] }],
			[{ schema: schema(analytics, users, table('posts', ['id', 'title', 'body'])) }],
		],
		merged: schema(analytics, tableIn('analytics', 'users', ['id']), table('posts', ['id', 'title', 'body'])),
	},
	{
		name: 'a table move against a new column of that table',
		base: schema(analytics, users),
		branches: [
			[{ schema: schema(analytics, tableIn('analytics', 'users', ['id'])), hints: [usersToAnalytics] }],
			[{ schema: schema(analytics, table('users', ['id', 'email'])) }],
		],
	},
	{
		name: 'a table move against a new table with that name in the target schema',
		base: schema(analytics, users),
		branches: [
			[{ schema: schema(analytics, tableIn('analytics', 'users', ['id'])), hints: [usersToAnalytics] }],
			[{ schema: schema(analytics, users, tableIn('analytics', 'users', ['id', 'kind'])) }],
		],
	},
	{
		// The check of the moved table moves with it, and constraint names are scoped to the schema.
		name: 'a table move against a new check in the target schema with the name of a check of that table',
		base: schema(
			analytics,
			table('users', ['id'], check('users_id_check', 'id')),
			tableIn('analytics', 'events', ['id']),
		),
		branches: [
			[{
				schema: schema(
					analytics,
					tableIn('analytics', 'users', ['id'], check('users_id_check', 'id')),
					tableIn('analytics', 'events', ['id']),
				),
				hints: [usersToAnalytics],
			}],
			[{
				schema: schema(
					analytics,
					table('users', ['id'], check('users_id_check', 'id')),
					tableIn('analytics', 'events', ['id'], check('users_id_check', 'id')),
				),
			}],
		],
	},
	{
		name: 'a schema drop against a new table in that schema',
		base: schema(analytics, users),
		branches: [
			[{ schema: users }],
			[{ schema: schema(analytics, users, tableIn('analytics', 'events', ['id'])) }],
		],
	},

	// ---- columns ----
	{
		name: 'a column rename against a new column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email', 'phone']) }],
		],
		merged: tableT(['id', 'contact', 'phone']),
	},
	{
		name: 'a column rename against a drop of another column of the same table',
		base: tableT(['id', 'email', 'phone']),
		branches: [
			[{ schema: tableT(['id', 'contact', 'phone']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email']) }],
		],
		merged: tableT(['id', 'contact']),
	},
	{
		name: 'a column rename against NOT NULL on another column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email']) }],
		],
		merged: tableT(['id!', 'contact']),
	},
	{
		name: 'a column rename against NOT NULL on that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email!']) }],
		],
	},
	{
		name: 'a column rename against a new column with the new name',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email', 'contact']) }],
		],
	},
	{
		name: 'a column rename against a drop of that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id']) }],
		],
	},
	{
		name: 'a table rename against a drop of a column of that table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableRenamed(['id', 'email']), hints: [tToRenamed] }],
			[{ schema: tableT(['id']) }],
		],
	},
	{
		name: 'a table rename against NOT NULL on a column of that table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableRenamed(['id', 'email']), hints: [tToRenamed] }],
			[{ schema: tableT(['id', 'email!']) }],
		],
	},
	{
		// Both branches add the column `email` with other types, so the second ADD fails in either order.
		name: 'one new column with two types',
		base: tableT(['id']),
		branches: [
			[{ schema: tableT(['id', 'email']) }],
			[{ schema: `export const table_dbo_t = mssqlTable('t', { id: int(), email: text() });` }],
		],
	},

	// ---- defaults ----
	{
		name: 'a new default against a new column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email=']) }],
			[{ schema: tableT(['id', 'email', 'phone']) }],
		],
		merged: tableT(['id', 'email=', 'phone']),
	},
	{
		// SQL Server runs both orders, because a default does not block a change of nullability. The rules report
		// every change of a column against a change of its default.
		name: 'NOT NULL on a column against a new default of that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email!']) }],
			[{ schema: tableT(['id', 'email=']) }],
		],
	},
	{
		name: 'a drop of a column against a new default of that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id']) }],
			[{ schema: tableT(['id', 'email=']) }],
		],
	},

	// ---- views ----
	{
		name: 'a view rename against a new column of another table',
		base: schema(users, posts, titles('titles')),
		branches: [
			[{
				schema: schema(users, posts, titles('headings')),
				hints: [rename('view', 'dbo.titles', 'dbo.headings')],
			}],
			[{ schema: schema(table('users', ['id', 'email']), posts, titles('titles')) }],
		],
		merged: schema(table('users', ['id', 'email']), posts, titles('headings')),
	},
	{
		name: 'a view move against a new column of another table',
		base: schema(analytics, users, posts, titles('titles')),
		branches: [
			[{
				schema: schema(analytics, users, posts, titlesIn('analytics', 'titles')),
				hints: [rename('view', 'dbo.titles', 'analytics.titles')],
			}],
			[{ schema: schema(analytics, table('users', ['id', 'email']), posts, titles('titles')) }],
		],
		merged: schema(analytics, table('users', ['id', 'email']), posts, titlesIn('analytics', 'titles')),
	},
	{
		name: 'a table rename against a new view over another table',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{ schema: schema(users, posts, titles('titles')) }],
		],
		merged: schema(accounts, posts, titles('titles')),
	},
	{
		// SQL Server renames the table under a plain view, and the view fails when it is used.
		name: 'a table rename against a new view over that table',
		base: schema(users, posts),
		branches: [
			[{
				schema: schema(users, table('articles', ['id', 'title'])),
				hints: [rename('table', 'dbo.posts', 'dbo.articles')],
			}],
			[{ schema: schema(users, posts, titles('titles')) }],
		],
	},
	{
		name: 'a view rename against a new view with the new name',
		base: schema(posts, titles('titles')),
		branches: [
			[{ schema: schema(posts, titles('headings')), hints: [rename('view', 'dbo.titles', 'dbo.headings')] }],
			[{ schema: schema(posts, titles('titles'), titles('headings')) }],
		],
	},
	{
		name: 'a table rename against a drop of a view that reads the table',
		base: schema(tableT(['id', 'email']), emails()),
		branches: [
			[{ schema: schema(tableRenamed(['id', 'email']), emails()), hints: [tToRenamed] }],
			[{ schema: tableT(['id', 'email']) }],
		],
		merged: tableRenamed(['id', 'email']),
	},
	{
		name: 'a column rename against a drop of a view that reads the column',
		base: schema(tableT(['id', 'email']), emails()),
		branches: [
			[{ schema: schema(tableT(['id', 'contact']), emails()), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email']) }],
		],
		merged: tableT(['id', 'contact']),
	},
	{
		name: 'a table rename against a change of a view that reads the table',
		base: schema(tableT(['id', 'email']), emails()),
		branches: [
			[{ schema: schema(tableRenamed(['id', 'email']), emails()), hints: [tToRenamed] }],
			[{ schema: schema(tableT(['id', 'email']), emails({ metadata: true })) }],
		],
	},
	{
		name: 'a column rename against a change of a view that reads the column',
		base: schema(tableT(['id', 'email']), emails()),
		branches: [
			[{ schema: schema(tableT(['id', 'contact']), emails()), hints: [emailToContact] }],
			[{ schema: schema(tableT(['id', 'email']), emails({ metadata: true })) }],
		],
	},
	{
		// Tables and views share one namespace in a schema.
		name: 'a new table and a new view with one name',
		base: posts,
		branches: [
			[{ schema: schema(posts, table('titles', ['id'])) }],
			[{ schema: schema(posts, titles('titles')) }],
		],
	},

	// ---- indexes ----
	{
		// Index names are scoped to the table.
		name: 'two new indexes with one name on two tables',
		base: schema(table('t', ['id', 'email']), table('t2', ['id', 'email'])),
		branches: [
			[{ schema: schema(table('t', ['id', 'email'], index('email_ix', 'email')), table('t2', ['id', 'email'])) }],
			[{ schema: schema(table('t', ['id', 'email']), table('t2', ['id', 'email'], index('email_ix', 'email'))) }],
		],
		merged: schema(
			table('t', ['id', 'email'], index('email_ix', 'email')),
			table('t2', ['id', 'email'], index('email_ix', 'email')),
		),
	},
	{
		name: 'two new indexes with one name on one table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email'], index('t_ix', 'email')) }],
			[{ schema: tableT(['id', 'email'], index('t_ix', 'id')) }],
		],
	},
	{
		name: 'a column rename against a new index on another column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], index('t_id_ix', 'id')) }],
		],
		merged: tableT(['id', 'contact'], index('t_id_ix', 'id')),
	},
	{
		name: 'a column rename against a drop of an index on another column of the same table',
		base: tableT(['id', 'email'], index('t_id_ix', 'id')),
		branches: [
			[{ schema: tableT(['id', 'contact'], index('t_id_ix', 'id')), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email']) }],
		],
		merged: tableT(['id', 'contact']),
	},
	{
		name: 'a column rename against a new index on that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], index('t_email_ix', 'email')) }],
		],
	},
	{
		name: 'a column rename against a drop of an index on that column',
		base: tableT(['id', 'email'], index('t_email_ix', 'email')),
		branches: [
			[{ schema: tableT(['id', 'contact'], index('t_email_ix', 'contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email']) }],
		],
		merged: tableT(['id', 'contact']),
	},
	{
		name: 'a table rename against a drop of an index of that table',
		base: schema(table('users', ['id', 'email'], index('users_email_ix', 'email'))),
		branches: [
			[{ schema: table('accounts', ['id', 'email'], index('users_email_ix', 'email')), hints: [usersToAccounts] }],
			[{ schema: table('users', ['id', 'email']) }],
		],
	},

	// ---- primary keys and unique constraints ----
	{
		name: 'a column rename against a new primary key on another column of the same table',
		base: tableT(['id!', 'email']),
		branches: [
			[{ schema: tableT(['id!', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email'], primaryKey('id')) }],
		],
		merged: tableT(['id!', 'contact'], primaryKey('id')),
	},
	{
		name: 'a column rename against a drop of the primary key on that column',
		base: tableT(['id!', 'email!'], primaryKey('email')),
		branches: [
			[{ schema: tableT(['id!', 'contact!'], primaryKey('contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email!']) }],
		],
		merged: tableT(['id!', 'contact!']),
	},
	{
		name: 'a table rename against a drop of the primary key of that table',
		base: tableT(['id!', 'email'], primaryKey('id')),
		branches: [
			[{ schema: tableRenamed(['id!', 'email'], primaryKey('id')), hints: [tToRenamed] }],
			[{ schema: tableT(['id!', 'email']) }],
		],
	},
	{
		name: 'a column rename against a move of the primary key from that column to another column',
		base: tableT(['id!', 'email!'], primaryKey('email')),
		branches: [
			[{ schema: tableT(['id!', 'contact!'], primaryKey('contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email!'], primaryKey('id')) }],
		],
		merged: tableT(['id!', 'contact!'], primaryKey('id')),
	},
	{
		name: 'a column rename against a change of the primary key that keeps that column',
		base: tableT(['id!', 'email!'], primaryKey('email')),
		branches: [
			[{ schema: tableT(['id!', 'contact!'], primaryKey('contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email!'], primaryKey('id', 'email')) }],
		],
	},
	{
		name: 'a table rename against a change of the primary key of that table',
		base: tableT(['id!', 'email!'], primaryKey('id')),
		branches: [
			[{ schema: tableRenamed(['id!', 'email!'], primaryKey('id')), hints: [tToRenamed] }],
			[{ schema: tableT(['id!', 'email!'], primaryKey('email')) }],
		],
	},
	{
		name: 'two new primary keys on one table',
		base: tableT(['id!', 'email!']),
		branches: [
			[{ schema: tableT(['id!', 'email!'], primaryKey('id')) }],
			[{ schema: tableT(['id!', 'email!'], primaryKey('email')) }],
		],
	},
	{
		// Unique constraints and tables share one namespace in a schema.
		name: 'a new unique constraint and a new table with one name',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email'], unique('email_key', 'email')) }],
			[{ schema: schema(tableT(['id', 'email']), table('email_key', ['id'])) }],
		],
	},

	// ---- checks ----
	{
		name: 'a new check against a new column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email'], check('t_id_check', 'id')) }],
			[{ schema: tableT(['id', 'email', 'phone']) }],
		],
		merged: tableT(['id', 'email', 'phone'], check('t_id_check', 'id')),
	},
	{
		name: 'a column rename against a new check on another column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], check('t_id_check', 'id')) }],
		],
		merged: tableT(['id', 'contact'], check('t_id_check', 'id')),
	},
	{
		name: 'a column rename against a new check on that column',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], check('t_email_check', 'email')) }],
		],
	},
	{
		// The rename drops the check and adds it again with the new column name, so both branches drop the check.
		name: 'a column rename against a drop of a check on that column',
		base: tableT(['id', 'email'], check('t_email_check', 'email')),
		branches: [
			[{ schema: tableT(['id', 'contact'], check('t_email_check', 'contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email']) }],
		],
	},
	{
		name: 'a column rename against a change of a check on that column',
		base: tableT(['id', 'email'], check('t_email_check', 'email')),
		branches: [
			[{ schema: tableT(['id', 'contact'], check('t_email_check', 'contact')), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], check('t_email_check', 'email', 1)) }],
		],
	},
	{
		name: 'a table rename against a drop of a check of that table',
		base: tableT(['id', 'email'], check('t_email_check', 'email')),
		branches: [
			[{ schema: tableRenamed(['id', 'email'], check('t_email_check', 'email')), hints: [tToRenamed] }],
			[{ schema: tableT(['id', 'email']) }],
		],
	},
	{
		name: 'a table rename against a change of a check of that table',
		base: tableT(['id', 'email'], check('t_email_check', 'email')),
		branches: [
			[{ schema: tableRenamed(['id', 'email'], check('t_email_check', 'email')), hints: [tToRenamed] }],
			[{ schema: tableT(['id', 'email'], check('t_email_check', 'email', 1)) }],
		],
	},
	{
		// Check constraint names are scoped to the schema.
		name: 'two new checks with one name on two tables of one schema',
		base: schema(table('t', ['id']), table('t2', ['id'])),
		branches: [
			[{ schema: schema(table('t', ['id'], check('id_check', 'id')), table('t2', ['id'])) }],
			[{ schema: schema(table('t', ['id']), table('t2', ['id'], check('id_check', 'id'))) }],
		],
	},
	{
		name: 'two new checks with one name on two tables in two schemas',
		base: schema(analytics, table('t', ['id']), tableIn('analytics', 't', ['id'])),
		branches: [
			[{ schema: schema(analytics, table('t', ['id'], check('id_check', 'id')), tableIn('analytics', 't', ['id'])) }],
			[{ schema: schema(analytics, table('t', ['id']), tableIn('analytics', 't', ['id'], check('id_check', 'id'))) }],
		],
		merged: schema(
			analytics,
			table('t', ['id'], check('id_check', 'id')),
			tableIn('analytics', 't', ['id'], check('id_check', 'id')),
		),
	},

	// ---- foreign keys ----
	{
		name: 'a new foreign key against a new column of the parent table',
		base: family({ fk: null }),
		branches: [
			[{ schema: family() }],
			[{ schema: family({ fk: null, added: 'title' }) }],
		],
		merged: family({ added: 'title' }),
	},
	{
		name: 'a rename of the parent table of a foreign key against a drop of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ parent: 'owner' }), hints: [rename('table', 'dbo.parent', 'dbo.owner')] }],
			[{ schema: family({ fk: null }) }],
		],
		merged: family({ parent: 'owner', fk: null }),
	},
	{
		name: 'a rename of the child table of a foreign key against a drop of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ child: 'kid' }), hints: [rename('table', 'dbo.child', 'dbo.kid')] }],
			[{ schema: family({ fk: null }) }],
		],
	},
	{
		name: 'a column rename against a drop of a foreign key on that column',
		base: family(),
		branches: [
			[{
				schema: family({ column: 'parentRef' }),
				hints: [rename('column', 'dbo.child.parentId', 'dbo.child.parentRef')],
			}],
			[{ schema: family({ fk: null }) }],
		],
		merged: family({ column: 'parentRef', fk: null }),
	},
	{
		name: 'a rename of the referenced column of a foreign key against a drop of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ key: 'key' }), hints: [rename('column', 'dbo.parent.id', 'dbo.parent.key')] }],
			[{ schema: family({ fk: null }) }],
		],
		merged: family({ key: 'key', fk: null }),
	},
	{
		name: 'a rename of the child table of a foreign key against a change of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ child: 'kid' }), hints: [rename('table', 'dbo.child', 'dbo.kid')] }],
			[{ schema: family({ cascade: true }) }],
		],
	},
	{
		name: 'a rename of the parent table of a foreign key against a change of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ parent: 'owner' }), hints: [rename('table', 'dbo.parent', 'dbo.owner')] }],
			[{ schema: family({ cascade: true }) }],
		],
	},
	{
		name: 'a column rename against a change of a foreign key on that column',
		base: family(),
		branches: [
			[{
				schema: family({ column: 'parentRef' }),
				hints: [rename('column', 'dbo.child.parentId', 'dbo.child.parentRef')],
			}],
			[{ schema: family({ cascade: true }) }],
		],
	},
	{
		name: 'a rename of the referenced column of a foreign key against a change of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ key: 'key' }), hints: [rename('column', 'dbo.parent.id', 'dbo.parent.key')] }],
			[{ schema: family({ cascade: true }) }],
		],
	},
	{
		name: 'a table rename against a new foreign key to that table',
		base: family({ fk: null }),
		branches: [
			[{ schema: family({ parent: 'owner', fk: null }), hints: [rename('table', 'dbo.parent', 'dbo.owner')] }],
			[{ schema: family() }],
		],
	},
	{
		// Foreign key names are scoped to the schema.
		name: 'two new foreign keys with one name on two tables',
		base: schema(table('parent', ['id!'], primaryKey('id')), table('t', ['pid']), table('t2', ['pid'])),
		branches: [
			[{
				schema: schema(
					table('parent', ['id!'], primaryKey('id')),
					table('t', ['pid'], foreignKey('pid_fk', 'pid', 'parent', 'id')),
					table('t2', ['pid']),
				),
			}],
			[{
				schema: schema(
					table('parent', ['id!'], primaryKey('id')),
					table('t', ['pid']),
					table('t2', ['pid'], foreignKey('pid_fk', 'pid', 'parent', 'id')),
				),
			}],
		],
	},

	// ---- three branches ----
	{
		name: 'three branches: a table move, a column rename and a new index',
		base: schema(analytics, users, tableT(['id', 'email']), posts),
		branches: [
			[{
				schema: schema(analytics, tableIn('analytics', 'users', ['id']), tableT(['id', 'email']), posts),
				hints: [usersToAnalytics],
			}],
			[{ schema: schema(analytics, users, tableT(['id', 'contact']), posts), hints: [emailToContact] }],
			[{
				schema: schema(
					analytics,
					users,
					tableT(['id', 'email']),
					table('posts', ['id', 'title'], index('posts_ix', 'title')),
				),
			}],
		],
		merged: schema(
			analytics,
			tableIn('analytics', 'users', ['id']),
			tableT(['id', 'contact']),
			table('posts', ['id', 'title'], index('posts_ix', 'title')),
		),
	},
];

// `marker` gives the merge migration one known change. Its SQL is `markerSql` only when the combined state of the
// branches equals `merged`.
export const marker = `export const table_dbo_merge_marker = mssqlTable('merge_marker', { id: int() });`;
export const markerSql = 'CREATE TABLE [merge_marker] (\n\t[id] int\n);\n';

export const runs = (selected: Row[]) => selected.flatMap((it) => it.branches.map((_, first) => ({ ...it, first })));
