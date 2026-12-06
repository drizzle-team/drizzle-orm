// On-demand introspection for Drizzle Studio: `introspectCatalog` lists the tables, `introspectTables` loads the
// details of only the tables Studio opens, and a schema edit is diffed with only the edited table loaded.
import Database from 'better-sqlite3';
import { interimToDDL } from 'src/dialects/sqlite/ddl';
import { fromDatabase } from 'src/dialects/sqlite/introspect';
import { diffSqlite, introspectCatalog, introspectTables, type RelationRef } from 'src/ext/studio-sqlite';
import type { DB } from 'src/utils';
import { beforeEach, expect, test } from 'vitest';
import { dbFrom } from './mocks';

type Schema = Awaited<ReturnType<typeof fromDatabase>>;

let client: Database.Database;
let db: DB;

beforeEach(() => {
	client = new Database(':memory:');
	db = dbFrom(client);
});

const exec = (sql: string) => void client.exec(sql);

// a DB that records the SQL of every query
const recording = () => {
	const queries: string[] = [];
	const recorded: DB = {
		query: (sql, params) => {
			queries.push(sql);
			return db.query(sql, params);
		},
	};
	return { queries, db: recorded };
};

const whole = () => fromDatabase(db, () => true);

// Studio keeps only the indexes created with CREATE INDEX, see `studioSchemaToDDL`: SQLite makes the others itself
const studioState = (schema: Schema): Schema => ({
	...schema,
	indexes: schema.indexes.filter((it) => it.origin === 'manual'),
});

// The state Studio has when only `refs` are loaded: the catalog and the details of these tables
const loadTables = async (refs: RelationRef[]): Promise<Schema> => {
	const catalog = await introspectCatalog(db);
	// the foreign keys of tables that are not loaded stay out of the state
	const { notFound, referencingFks: _, ...details } = await introspectTables(db, catalog, refs);
	expect(notFound).toStrictEqual([]);
	return studioState(details);
};

const diffOf = async (before: Schema, edit: (schema: Schema) => void, renames: string[]) => {
	const after = structuredClone(before);
	edit(after);
	const { ddl: ddl1, errors: errors1 } = interimToDDL(before);
	const { ddl: ddl2, errors: errors2 } = interimToDDL(after);
	expect([...errors1, ...errors2]).toStrictEqual([]);
	return (await diffSqlite(ddl1, ddl2, renames)).sqlStatements;
};

const column = (schema: Schema, table: string, name: string) =>
	schema.columns.find((it) => it.table === table && it.name === name)!;

const createShop = () => {
	exec(`CREATE TABLE users (
		id INTEGER PRIMARY KEY,
		email TEXT UNIQUE,
		age INTEGER,
		CONSTRAINT users_age_check CHECK (age >= 0)
	);`);
	exec(`CREATE INDEX users_age ON users (age);`);
	exec(`CREATE TABLE posts (
		id INTEGER PRIMARY KEY,
		author INTEGER,
		title TEXT NOT NULL,
		CONSTRAINT posts_title CHECK (title <> ''),
		CONSTRAINT posts_author_fk FOREIGN KEY (author) REFERENCES users(id) ON DELETE CASCADE
	);`);
	exec(`CREATE TABLE comments (
		id INTEGER,
		post INTEGER,
		CONSTRAINT comments_post_fk FOREIGN KEY (post) REFERENCES posts(id)
	);`);
	exec(`CREATE VIEW post_titles AS SELECT id, title FROM posts;`);
};

// Edits of the table `users`, as Studio makes them in its state. The same edit is applied to the state of the
// whole database and to the state with only `users` loaded.
const userEdits: { name: string; table?: string; renames?: string[]; edit: (schema: Schema) => void }[] = [
	{
		name: 'add a column',
		edit: (s) => s.columns.push({ ...column(s, 'users', 'age'), name: 'bio', type: 'text' }),
	},
	{
		name: 'drop a column with its index',
		edit: (s) => {
			s.columns = s.columns.filter((it) => !(it.table === 'users' && it.name === 'age'));
			s.indexes = s.indexes.filter((it) => it.name !== 'users_age');
			// with its check, the table is recreated
			s.checks = s.checks.filter((it) => it.name !== 'users_age_check');
		},
	},
	{
		name: 'change a column type',
		edit: (s) => void (column(s, 'users', 'age').type = 'text'),
	},
	{
		name: 'set a default and not null',
		edit: (s) => {
			column(s, 'users', 'age').default = '18';
			column(s, 'users', 'email').notNull = true;
		},
	},
	{
		name: 'rename a column',
		renames: ['users.age->users.years'],
		edit: (s) => {
			column(s, 'users', 'age').name = 'years';
			const index = s.indexes.find((it) => it.name === 'users_age')!;
			index.columns = index.columns.map((it) => ({ ...it, value: 'years' }));
			const check = s.checks.find((it) => it.name === 'users_age_check')!;
			check.value = check.value.replace('age', 'years');
		},
	},
	{
		name: 'add an index and drop another',
		edit: (s) => {
			const index = s.indexes.find((it) => it.name === 'users_age')!;
			s.indexes = s.indexes.filter((it) => it !== index);
			s.indexes.push({ ...index, name: 'users_email_lower', columns: [{ value: 'lower(email)', isExpression: true }] });
		},
	},
	{
		name: 'add a check',
		edit: (s) => void s.checks.push({ entityType: 'checks', table: 'users', name: 'adult', value: 'age >= 18' }),
	},
	{
		name: 'add a foreign key to a table that is not loaded',
		edit: (s) =>
			void s.fks.push({
				entityType: 'fks',
				table: 'users',
				name: 'users_age_fk',
				nameExplicit: true,
				columns: ['age'],
				tableTo: 'posts',
				columnsTo: ['id'],
				onUpdate: 'NO ACTION',
				onDelete: 'SET NULL',
			}),
	},
	{
		// comments references posts, nothing references comments
		name: 'drop a table that has no references',
		table: 'comments',
		edit: (s) => {
			s.tables = s.tables.filter((it) => it.name !== 'comments');
			s.columns = s.columns.filter((it) => it.table !== 'comments');
			s.indexes = s.indexes.filter((it) => it.table !== 'comments');
			s.fks = s.fks.filter((it) => it.table !== 'comments');
		},
	},
];

test.each(userEdits)('a diff with only the edited table loaded equals a diff of the whole database: $name', async ({
	table = 'users',
	edit,
	renames = [],
}) => {
	createShop();

	const all = await diffOf(studioState(await whole()), edit, renames);
	const one = await diffOf(await loadTables([{ name: table }]), edit, renames);

	expect(one.length).toBeGreaterThan(0);
	expect(one).toStrictEqual(all);
	// the statements run against the database
	for (const statement of one) exec(statement);
});

test('a diff of a table with nothing changed is empty when only that table is loaded', async () => {
	createShop();
	for (const name of ['users', 'posts', 'comments', 'post_titles']) {
		expect(await diffOf(await loadTables([{ name }]), () => {}, []), name).toStrictEqual([]);
	}
});

test('introspectTables returns what fromDatabase returns when it gets every table and view', async () => {
	createShop();
	exec(
		`CREATE TABLE "it's" (id INTEGER PRIMARY KEY AUTOINCREMENT, "a'b" TEXT, n INTEGER GENERATED ALWAYS AS (id * 2));`,
	);
	const catalog = await introspectCatalog(db);
	const { notFound, referencingFks, ...details } = await introspectTables(db, catalog, catalog.relations);

	expect(details).toStrictEqual(await whole());
	// every foreign key is between loaded tables
	expect(referencingFks).toStrictEqual([]);
	expect(notFound).toStrictEqual([]);
});

test('fromDatabase with a filter does not read the details of the tables the filter drops', async () => {
	exec(`CREATE TABLE users (id INTEGER);`);
	exec(`CREATE TABLE logs (id INTEGER);`);

	const { queries, db: recorded } = recording();
	const result = await fromDatabase(recorded, (it) => it.type !== 'table' || it.name !== 'logs');

	expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(result.columns.map((it) => it.table)).toStrictEqual(['users']);
	expect(queries.filter((it) => it.includes(`'logs'`))).toStrictEqual([]);
});

test('views are read only for the views introspectTables gets', async () => {
	exec(`CREATE TABLE items (id INTEGER NOT NULL, price INTEGER);`);
	exec(`CREATE VIEW cheap AS SELECT id FROM items WHERE price < 10;`);
	exec(`CREATE VIEW expensive AS SELECT id, price FROM items WHERE price > 100;`);
	const full = await whole();

	const { queries, db: recorded } = recording();
	const catalog = await introspectCatalog(recorded);
	await introspectTables(recorded, catalog, [{ name: 'items' }]);
	expect(queries.filter((it) => it.includes(`m.type = 'view'`) && !it.includes('UNION ALL'))).toStrictEqual([]);

	const { views, viewsToColumns } = await introspectTables(recorded, catalog, [
		{ name: 'cheap' },
		{ name: 'expensive' },
	]);
	expect(views).toStrictEqual(full.views);
	expect(viewsToColumns).toStrictEqual(full.viewsToColumns);
	expect(Object.values(viewsToColumns).flat().map((it) => [it.view, it.name, it.type])).toStrictEqual([
		['cheap', 'id', 'integer'],
		['expensive', 'id', 'integer'],
		['expensive', 'price', 'integer'],
	]);
});

test('a broken view does not keep other views from loading, and gets its own error', async () => {
	exec(`CREATE TABLE items (id INTEGER);`);
	exec(`CREATE TABLE gone (id INTEGER);`);
	exec(`CREATE VIEW good AS SELECT id FROM items;`);
	exec(`CREATE VIEW "it's broken" AS SELECT id FROM gone;`);
	exec(`PRAGMA legacy_alter_table = ON;`);
	exec(`DROP TABLE gone;`);
	const catalog = await introspectCatalog(db);

	const good = await introspectTables(db, catalog, [{ name: 'good' }]);
	expect(good.views.map((it) => [it.name, it.error])).toStrictEqual([['good', null]]);
	expect(Object.keys(good.viewsToColumns)).toStrictEqual(['good']);

	// with the broken view, the views are read one by one
	const both = await introspectTables(db, catalog, [{ name: 'good' }, { name: "it's broken" }]);
	expect(both.views.map((it) => [it.name, it.error])).toStrictEqual([
		['good', null],
		["it's broken", 'no such table: main.gone'],
	]);
	expect(Object.keys(both.viewsToColumns)).toStrictEqual(['good']);
});

test('the catalog lists virtual tables, but not their shadow tables', async () => {
	exec(`CREATE TABLE notes (id INTEGER);`);
	exec(`CREATE VIRTUAL TABLE docs USING fts5(title, body);`);
	const catalog = await introspectCatalog(db);
	expect(catalog.relations).toStrictEqual([{ name: 'notes', kind: 'table' }, { name: 'docs', kind: 'table' }]);

	const docs = await introspectTables(db, catalog, [{ name: 'docs' }]);
	// with the hidden columns of fts5
	expect(docs.columns.map((it) => it.name)).toStrictEqual(['title', 'body', 'docs', 'rank']);
	expect(docs.indexes).toStrictEqual([]);
});

test('introspectTables lists the names that are not in the catalog in notFound', async () => {
	exec(`CREATE TABLE users (id INTEGER);`);
	const catalog = await introspectCatalog(db);
	exec(`CREATE TABLE later (id INTEGER);`);

	const { tables, columns, notFound } = await introspectTables(db, catalog, [{ name: 'users' }, { name: 'later' }]);
	expect(tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(columns.map((it) => it.table)).toStrictEqual(['users']);
	expect(notFound).toStrictEqual([{ name: 'later' }]);
});

test('introspectTables lists the tables and views dropped since the catalog was read in notFound', async () => {
	exec(`CREATE TABLE users (id INTEGER);`);
	exec(`CREATE TABLE posts (id INTEGER);`);
	exec(`CREATE VIEW user_ids AS SELECT id FROM users;`);
	const catalog = await introspectCatalog(db);
	exec(`DROP VIEW user_ids;`);
	exec(`DROP TABLE posts;`);

	const result = await introspectTables(db, catalog, [{ name: 'users' }, { name: 'posts' }, { name: 'user_ids' }]);
	expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(result.views).toStrictEqual([]);
	expect(result.notFound).toStrictEqual([{ name: 'posts' }, { name: 'user_ids' }]);
});

test('fromDatabase does not write the names of the tables into its queries', async () => {
	// D1 limits a statement to 100 KB, which the names of a few thousand tables would fill
	exec(`CREATE TABLE users_table (id INTEGER PRIMARY KEY, name TEXT);`);
	exec(`CREATE INDEX users_table_name ON users_table (name);`);
	exec(`CREATE VIEW users_view AS SELECT id FROM users_table;`);
	const { queries, db: recorded } = recording();
	const result = await fromDatabase(recorded, () => true);

	expect(result.indexes.map((it) => it.name)).toStrictEqual(['users_table_name']);
	expect(queries.filter((it) => it.includes(`'users_table'`) || it.includes(`'users_view'`))).toStrictEqual([]);
});

test('fromDatabase reports the tables done once', async () => {
	exec(`CREATE TABLE a (id INTEGER, x TEXT);`);
	exec(`CREATE TABLE b (id INTEGER);`);
	const tables: string[] = [];
	await fromDatabase(db, () => true, (stage, count, status) => {
		if (stage === 'tables') tables.push(`${count} ${status}`);
	});
	expect(tables).toStrictEqual(['2 done']);
});

test('introspectTables with no tables runs no queries', async () => {
	exec(`CREATE TABLE users (id INTEGER);`);
	const catalog = await introspectCatalog(db);

	const { queries, db: recorded } = recording();
	const result = await introspectTables(recorded, catalog, []);
	expect(result.tables).toStrictEqual([]);
	expect(result.columns).toStrictEqual([]);
	expect(queries).toStrictEqual([]);
});

test('unnamed checks of a table loaded alone have the names a load of every table gives them', async () => {
	exec(`CREATE TABLE a (x INTEGER CHECK (x > 0));`);
	exec(`CREATE TABLE named (x INTEGER, CONSTRAINT "positive" CHECK (x > 0));`);
	exec(`CREATE TABLE b (y INTEGER CHECK (y > 0), CHECK (y < 10));`);
	exec(`CREATE TABLE c (z INTEGER CHECK (z > 0));`);
	expect((await whole()).checks.map((it) => it.name)).toStrictEqual([
		'a_check_1',
		'positive',
		'b_check_2',
		'b_check_3',
		'c_check_4',
	]);
	expect((await loadTables([{ name: 'b' }])).checks.map((it) => it.name)).toStrictEqual(['b_check_2', 'b_check_3']);
	expect((await loadTables([{ name: 'c' }, { name: 'a' }])).checks.map((it) => it.name)).toStrictEqual([
		'a_check_1',
		'c_check_4',
	]);
});

test('the tables before a loaded one are read only for its unnamed checks', async () => {
	exec(`CREATE TABLE a (x INTEGER CHECK (x > 0));`);
	exec(`CREATE TABLE b (y INTEGER, CONSTRAINT "named" CHECK (y > 0));`);
	const catalog = await introspectCatalog(db);

	const first = recording();
	await introspectTables(first.db, catalog, [{ name: 'b' }]);
	expect(first.queries.some((it) => it.includes('SELECT name, sql FROM sqlite_master'))).toBe(false);

	// a table loaded with every table before it continues their count without reading them again
	const second = recording();
	await introspectTables(second.db, catalog, [{ name: 'a' }, { name: 'b' }]);
	expect(second.queries.some((it) => it.includes('SELECT name, sql FROM sqlite_master'))).toBe(false);
});

test('a filter counts only the tables it keeps, as a load of every table does', async () => {
	exec(`CREATE TABLE hidden (x INTEGER CHECK (x > 0));`);
	exec(`CREATE TABLE b (y INTEGER CHECK (y > 0));`);
	const filter = (it: { type: string; name: string }) => it.name !== 'hidden';
	expect((await fromDatabase(db, filter)).checks.map((it) => it.name)).toStrictEqual(['b_check_1']);

	const catalog = await introspectCatalog(db, filter);
	const { checks } = await introspectTables(db, catalog, [{ name: 'b' }]);
	expect(checks.map((it) => it.name)).toStrictEqual(['b_check_1']);
});

// The foreign keys as `table -> tableTo`, sorted
const fkNames = (fks: { table: string; tableTo: string; name: string }[]) =>
	fks.map((it) => `${it.table} -> ${it.tableTo} (${it.name})`).sort();

const createReferences = () => {
	exec(`CREATE TABLE users (
		id INTEGER PRIMARY KEY,
		manager_id INTEGER,
		CONSTRAINT users_manager_fk FOREIGN KEY (manager_id) REFERENCES users(id)
	);`);
	// a foreign key names its table as written, SQLite matches it ignoring the case; with no columns it points at the
	// primary key
	exec(`CREATE TABLE posts (
		id INTEGER PRIMARY KEY,
		user_id INTEGER,
		editor_id INTEGER,
		CONSTRAINT posts_user_fk FOREIGN KEY (user_id) REFERENCES users(id),
		CONSTRAINT posts_editor_fk FOREIGN KEY (editor_id) REFERENCES USERS
	);`);
	exec(`CREATE TABLE comments (
		id INTEGER,
		post_id INTEGER,
		user_id INTEGER,
		CONSTRAINT comments_post_fk FOREIGN KEY (post_id) REFERENCES posts(id),
		FOREIGN KEY (user_id) REFERENCES users(id)
	);`);
	exec(`CREATE TABLE pairs (a INTEGER, b INTEGER, PRIMARY KEY (a, b));`);
	exec(`CREATE TABLE pair_refs (
		a INTEGER,
		b INTEGER,
		CONSTRAINT pair_refs_fk FOREIGN KEY (a, b) REFERENCES pairs(a, b)
	);`);
	exec(`CREATE TABLE tags (id INTEGER);`);
};

test('introspectTables returns the foreign keys of other tables that point at the given ones, with no extra query', async () => {
	createReferences();
	const catalog = await introspectCatalog(db);

	const { queries: tagQueries, db: tagDb } = recording();
	const tags = await introspectTables(tagDb, catalog, [{ name: 'tags' }]);
	expect(tags.referencingFks).toStrictEqual([]);

	const { queries, db: recorded } = recording();
	const users = await introspectTables(recorded, catalog, [{ name: 'users' }]);
	expect(queries).toHaveLength(tagQueries.length);
	// a foreign key of the table to itself is its own
	expect(fkNames(users.fks)).toStrictEqual(['users -> users (users_manager_fk)']);
	expect(fkNames(users.referencingFks)).toStrictEqual([
		'comments -> users (fk_comments_user_id_users_id_fk)',
		// * the name of a foreign key with no columns is not found in the ddl, as in `fromDatabase`
		'posts -> USERS (fk_posts_editor_id_USERS_id_fk)',
		'posts -> users (posts_user_fk)',
	]);
	// the implicit columns of a foreign key are the primary key of its table
	expect(users.referencingFks.find((it) => it.tableTo === 'USERS')?.columnsTo).toStrictEqual(['id']);

	// a foreign key between two given tables is in `fks` only
	const both = await introspectTables(db, catalog, [{ name: 'users' }, { name: 'posts' }]);
	expect(fkNames(both.referencingFks)).toStrictEqual([
		'comments -> posts (comments_post_fk)',
		'comments -> users (fk_comments_user_id_users_id_fk)',
	]);
	expect(fkNames(both.fks)).toHaveLength(3);
});

test('the referencing foreign keys of each table are the ones fromDatabase reads', async () => {
	createReferences();
	const catalog = await introspectCatalog(db);
	const full = await whole();

	for (const table of catalog.tables) {
		const { referencingFks } = await introspectTables(db, catalog, [table]);
		const expected = full.fks.filter((it) =>
			it.tableTo.toLowerCase() === table.name.toLowerCase() && it.table !== table.name
		);
		expect(referencingFks.map((it) => JSON.stringify(it)).sort(), table.name).toStrictEqual(
			expected.map((it) => JSON.stringify(it)).sort(),
		);
	}

	// a foreign key of several columns comes once, with its columns in order
	const pairs = await introspectTables(db, catalog, [{ name: 'pairs' }]);
	expect(pairs.referencingFks.map((it) => [it.name, it.columns, it.columnsTo])).toStrictEqual([
		['pair_refs_fk', ['a', 'b'], ['a', 'b']],
	]);
});

test('introspectTables leaves out the referencing foreign keys of tables the catalog filter dropped', async () => {
	exec(`CREATE TABLE users (id INTEGER PRIMARY KEY);`);
	exec(`CREATE TABLE posts (user_id INTEGER, CONSTRAINT posts_user_fk FOREIGN KEY (user_id) REFERENCES users(id));`);
	exec(`CREATE TABLE audit (user_id INTEGER, CONSTRAINT audit_user_fk FOREIGN KEY (user_id) REFERENCES users(id));`);
	const catalog = await introspectCatalog(db, (it) => it.type !== 'table' || it.name !== 'audit');

	const { referencingFks } = await introspectTables(db, catalog, [{ name: 'users' }]);
	expect(fkNames(referencingFks)).toStrictEqual(['posts -> users (posts_user_fk)']);
});

test('fromDatabase does not read the foreign keys pointing at its tables', async () => {
	exec(`CREATE TABLE users (id INTEGER PRIMARY KEY);`);
	exec(`CREATE TABLE posts (user_id INTEGER, CONSTRAINT posts_user_fk FOREIGN KEY (user_id) REFERENCES users(id));`);
	const { queries, db: recorded } = recording();
	await fromDatabase(recorded, () => true);
	expect(queries.filter((it) => it.includes('COLLATE NOCASE IN'))).toStrictEqual([]);
});
