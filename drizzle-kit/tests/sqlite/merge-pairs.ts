import { rename } from '../postgres/migration-flow';
import type { Fork } from './migration-flow';

// The merge cases of sqlite: every row of `rows` is a base schema and two or more branches. A branch is a list of
// migrations, and each migration is the schema after it with the rename decisions that generate needs. A schema is
// the source text of a schema file (see `schemaFile`).
//
// A row with `merged` holds branches whose SQL runs in either order. `merged` is the schema that the branches give
// together. A row without `merged` holds branches that check must report: their SQL fails in one order, or it
// leaves a database that neither branch describes.
//
// SQLite cannot change a column, a check, a primary key or a foreign key in place, so generate recreates the
// table: it creates a new table, copies the named columns, drops the old table and renames the new one. The copy
// fails when the other branch renamed one of these columns, and it drops a column that the other branch added.
//
// To add a case, add a row. `merge-pairs.test.ts` runs every row in the folder flow with each branch as the first
// parent of the merge, and runs the merge of every row with `merged` on an in-memory SQLite database.
export type Row = Fork & { name: string; merged?: string };

// Builds integer columns from short names. A name that ends with `!` gives a NOT NULL column.
const columns = (names: string[]) =>
	names.map((it) => `${it.replace('!', '')}: integer()${it.endsWith('!') ? '.notNull()' : ''}`).join(', ');

// The export names have a prefix, so that a table and a view with one name can be in one schema file.
const table = (name: string, names: string[], ...extras: string[]) =>
	`export const table_${name} = sqliteTable('${name}', { ${columns(names)} }, (t) => [${extras.join(', ')}]);`;
const schema = (...parts: string[]) => parts.join('\n');

const index = (name: string, ...on: string[]) => `index('${name}').on(${on.map((it) => `t.${it}`).join(', ')})`;
const primaryKey = (...on: string[]) => `primaryKey({ columns: [${on.map((it) => `t.${it}`).join(', ')}] })`;
const check = (name: string, column: string) => `check('${name}', sql\`\${t.${column}} > 0\`)`;
const foreignKey = (name: string, column: string, parent: string, key: string) =>
	`foreignKey({ name: '${name}', columns: [t.${column}], foreignColumns: [table_${parent}.${key}] })`;

// The view of the view rows. It reads only the table `posts`, which those rows do not change.
const titles = (name: string, definition = 'select title from posts') =>
	`export const view_${name} = sqliteView('${name}', { title: integer() }).as(sql\`${definition}\`);`;

const users = table('users', ['id']);
const accounts = table('accounts', ['id']);
const posts = table('posts', ['id', 'title']);
const usersToAccounts = rename('table', 'public.users', 'public.accounts');

// The schema of most rows: one table `t` with the columns in `names`.
const tableT = (names: string[], ...extras: string[]) => table('t', names, ...extras);
const emailToContact = rename('column', 'public.t.email', 'public.t.contact');

// A schema for the foreign key rows: a parent table with a primary key, and the table `child` with a foreign key to
// that key. With `fk: null`, `child` has no foreign key. `added` is one more column of the parent table.
// The primary key has an explicit name, because a generated name keeps its old value in the reconstructed state
// after a rename. The key is a text column, because introspection does not read the constraint name of an INTEGER
// primary key, which is the rowid.
const family = (
	names: { parent?: string; key?: string; column?: string; added?: string; fk?: string | null } = {},
) => {
	const { parent = 'parent', key = 'id', column = 'parentId', added } = names;
	const fk = names.fk === undefined ? 'child_parent_fk' : names.fk;
	return schema(
		`export const table_${parent} = sqliteTable('${parent}', { ${key}: text().notNull(), ${
			columns(['name', ...(added ? [added] : [])])
		} }, (t) => [primaryKey({ name: 'parent_pk', columns: [t.${key}] })]);`,
		table('child', [column, 'note'], ...(fk ? [foreignKey(fk, column, parent, key)] : [])),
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
		name: 'two renames of two tables',
		base: schema(users, posts),
		branches: [
			[{ schema: schema(accounts, posts), hints: [usersToAccounts] }],
			[{
				schema: schema(users, table('articles', ['id', 'title'])),
				hints: [rename('table', 'public.posts', 'public.articles')],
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
	{
		name: 'a table rename against a recreate of that table',
		base: schema(table('users', ['id', 'email'])),
		branches: [
			[{ schema: table('accounts', ['id', 'email']), hints: [usersToAccounts] }],
			[{ schema: table('users', ['id', 'email!']) }],
		],
	},
	{
		name: 'two recreates of one table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id!', 'email']) }],
			[{ schema: tableT(['id', 'email!']) }],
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
		// Both branches add the column `email` with other types, so the second ADD fails in either order.
		name: 'one new column with two types',
		base: tableT(['id']),
		branches: [
			[{ schema: tableT(['id', 'email']) }],
			[{ schema: `export const table_t = sqliteTable('t', { id: integer(), email: text() });` }],
		],
	},
	{
		name: 'NOT NULL on a column against a new column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email!']) }],
			[{ schema: tableT(['id', 'email', 'phone']) }],
		],
	},

	// ---- views ----
	{
		name: 'a view change against a new column of another table',
		base: schema(users, posts, titles('titles')),
		branches: [
			[{ schema: schema(users, posts, titles('titles', 'select title from posts where id > 0')) }],
			[{ schema: schema(table('users', ['id', 'email']), posts, titles('titles')) }],
		],
		merged: schema(table('users', ['id', 'email']), posts, titles('titles', 'select title from posts where id > 0')),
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
		name: 'two changes of one view',
		base: schema(posts, titles('titles')),
		branches: [
			[{ schema: schema(posts, titles('titles', 'select title from posts where id > 0')) }],
			[{ schema: schema(posts, titles('titles', 'select title from posts where id > 1')) }],
		],
	},
	{
		// Tables and views share one namespace in a database.
		name: 'a new table and a new view with one name',
		base: posts,
		branches: [
			[{ schema: schema(posts, table('titles', ['id'])) }],
			[{ schema: schema(posts, titles('titles')) }],
		],
	},

	// ---- indexes ----
	{
		// Index names are scoped to the database.
		name: 'two new indexes with one name on two tables',
		base: schema(table('t', ['id', 'email']), table('t2', ['id', 'email'])),
		branches: [
			[{ schema: schema(table('t', ['id', 'email'], index('email_ix', 'email')), table('t2', ['id', 'email'])) }],
			[{ schema: schema(table('t', ['id', 'email']), table('t2', ['id', 'email'], index('email_ix', 'email'))) }],
		],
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
		name: 'a table rename against a new index of that table',
		base: schema(table('users', ['id', 'email'])),
		branches: [
			[{ schema: table('accounts', ['id', 'email']), hints: [usersToAccounts] }],
			[{ schema: table('users', ['id', 'email'], index('users_email_ix', 'email')) }],
		],
	},

	// ---- primary keys ----
	{
		name: 'a column rename against a new primary key on another column of the same table',
		base: tableT(['id!', 'email']),
		branches: [
			[{ schema: tableT(['id!', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id!', 'email'], primaryKey('id')) }],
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

	// ---- checks ----
	{
		name: 'a new check against a new column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'email'], check('t_id_check', 'id')) }],
			[{ schema: tableT(['id', 'email', 'phone']) }],
		],
	},
	{
		name: 'a column rename against a new check on another column of the same table',
		base: tableT(['id', 'email']),
		branches: [
			[{ schema: tableT(['id', 'contact']), hints: [emailToContact] }],
			[{ schema: tableT(['id', 'email'], check('t_id_check', 'id')) }],
		],
	},
	{
		// SQLite does not require unique check names, and each branch recreates another table.
		name: 'two new checks with one name on two tables',
		base: schema(table('t', ['id']), table('t2', ['id'])),
		branches: [
			[{ schema: schema(table('t', ['id'], check('id_check', 'id')), table('t2', ['id'])) }],
			[{ schema: schema(table('t', ['id']), table('t2', ['id'], check('id_check', 'id'))) }],
		],
		merged: schema(table('t', ['id'], check('id_check', 'id')), table('t2', ['id'], check('id_check', 'id'))),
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
		// A table rename also changes the foreign keys that point at the table.
		name: 'a rename of the parent table of a foreign key against a drop of that foreign key',
		base: family(),
		branches: [
			[{ schema: family({ parent: 'owner' }), hints: [rename('table', 'public.parent', 'public.owner')] }],
			[{ schema: family({ fk: null }) }],
		],
		merged: family({ parent: 'owner', fk: null }),
	},
	{
		name: 'a table rename against a new foreign key to that table',
		base: family({ fk: null }),
		branches: [
			[{ schema: family({ parent: 'owner', fk: null }), hints: [rename('table', 'public.parent', 'public.owner')] }],
			[{ schema: family() }],
		],
	},
	{
		// SQLite does not require unique foreign key names, and each branch recreates another table.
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
		merged: schema(
			table('parent', ['id!'], primaryKey('id')),
			table('t', ['pid'], foreignKey('pid_fk', 'pid', 'parent', 'id')),
			table('t2', ['pid'], foreignKey('pid_fk', 'pid', 'parent', 'id')),
		),
	},

	// ---- three branches ----
	{
		name: 'three branches: a table rename, a column rename and a new index',
		base: schema(users, tableT(['id', 'email']), posts),
		branches: [
			[{ schema: schema(accounts, tableT(['id', 'email']), posts), hints: [usersToAccounts] }],
			[{ schema: schema(users, tableT(['id', 'contact']), posts), hints: [emailToContact] }],
			[{ schema: schema(users, tableT(['id', 'email']), table('posts', ['id', 'title'], index('posts_ix', 'title'))) }],
		],
		merged: schema(accounts, tableT(['id', 'contact']), table('posts', ['id', 'title'], index('posts_ix', 'title'))),
	},
	// SQLite runs DROP INDEX before and after the table rename. The snapshot stores the drop under the index name
	// only, so the drop finds the index after the rename too.
	{
		name: 'a table rename against a drop of an index of that table',
		base: schema(table('users', ['id', 'email'], index('users_email_ix', 'email'))),
		branches: [
			[{ schema: table('accounts', ['id', 'email'], index('users_email_ix', 'email')), hints: [usersToAccounts] }],
			[{ schema: table('users', ['id', 'email']) }],
		],
		merged: table('accounts', ['id', 'email']),
	},
];

// `marker` gives the merge migration one known change. Its SQL is `markerSql` only when the combined state of the
// branches equals `merged`.
export const marker = `export const table_merge_marker = sqliteTable('merge_marker', { id: integer() });`;
export const markerSql = 'CREATE TABLE `merge_marker` (\n\t`id` integer\n);\n';

export const runs = (selected: Row[]) => selected.flatMap((it) => it.branches.map((_, first) => ({ ...it, first })));
