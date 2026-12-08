// On-demand introspection for Drizzle Studio: `introspectCatalog` lists the tables, `introspectDetails` loads the
// details of only the tables Studio opens, and a schema edit is diffed with only the edited table loaded.
// MySQL and MariaDB share the introspection, so both run these tests, see studio-on-demand.test.ts in tests/mysql
// and tests/mariadb.
import { type InterimSchema, interimToDDL } from 'src/dialects/mysql/ddl';
import { fromDatabase } from 'src/dialects/mysql/introspect';
import { diffMySql, introspectCatalog, introspectDetails, type RelationRef } from 'src/ext/studio-mysql';
import type { DB } from 'src/utils';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

export const schema = 'drizzle';

type TestDatabase = { db: DB; close: () => Promise<void>; clear: () => Promise<void> };

export const studioOnDemandTests = (prepareTestDatabase: () => Promise<TestDatabase>) => {
	let _: TestDatabase;
	let db: DB;

	beforeAll(async () => {
		_ = await prepareTestDatabase();
		db = _.db;
	});

	afterAll(async () => {
		await _.close();
	});

	beforeEach(async () => {
		await _.clear();
	});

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

	const whole = () => fromDatabase(db, schema, () => true);

	// The state Studio has when only `refs` are loaded: the catalog and the details of these tables
	const loadTables = async (refs: RelationRef[]): Promise<InterimSchema> => {
		const catalog = await introspectCatalog(db, schema);
		// the foreign keys of tables that are not loaded stay out of the state
		const { notFound, referencingFks: _, ...details } = await introspectDetails(db, catalog, refs);
		expect(notFound).toStrictEqual([]);
		return details;
	};

	const diffOf = async (before: InterimSchema, edit: (schema: InterimSchema) => void, renames: string[]) => {
		const after = structuredClone(before);
		edit(after);
		const { ddl: ddl1, errors: errors1 } = interimToDDL(before);
		const { ddl: ddl2, errors: errors2 } = interimToDDL(after);
		expect([...errors1, ...errors2]).toStrictEqual([]);
		return (await diffMySql(ddl1, ddl2, renames)).sqlStatements;
	};

	const column = (schema: InterimSchema, table: string, name: string) =>
		schema.columns.find((it) => it.table === table && it.name === name)!;

	const createShop = async () => {
		await db.query(
			`CREATE TABLE users (id int PRIMARY KEY, email varchar(255) UNIQUE, age int, INDEX users_age (age));`,
		);
		await db.query(`CREATE TABLE posts (
		id int PRIMARY KEY,
		author int,
		title varchar(255) NOT NULL,
		CONSTRAINT posts_title CHECK (title <> ''),
		CONSTRAINT posts_author_fk FOREIGN KEY (author) REFERENCES users(id) ON DELETE CASCADE
	);`);
		await db.query(`CREATE TABLE comments (
		id int,
		post int,
		CONSTRAINT comments_post_fk FOREIGN KEY (post) REFERENCES posts(id)
	);`);
		await db.query(`CREATE VIEW post_titles AS SELECT id, title FROM posts;`);
	};

	// Edits of the table `users`, as Studio makes them in its state. The same edit is applied to the state of the
	// whole schema and to the state with only `users` loaded.
	const userEdits: { name: string; table?: string; renames?: string[]; edit: (schema: InterimSchema) => void }[] = [
		{
			name: 'add a column',
			edit: (s) => s.columns.push({ ...column(s, 'users', 'age'), name: 'bio', type: 'varchar(100)' }),
		},
		{
			name: 'drop a column with its index',
			edit: (s) => {
				s.columns = s.columns.filter((it) => !(it.table === 'users' && it.name === 'age'));
				s.indexes = s.indexes.filter((it) => it.name !== 'users_age');
			},
		},
		{
			name: 'change a column type',
			edit: (s) => void (column(s, 'users', 'age').type = 'bigint'),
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
			},
		},
		{
			name: 'add an index and drop another',
			edit: (s) => {
				const index = s.indexes.find((it) => it.name === 'users_age')!;
				s.indexes = s.indexes.filter((it) => it !== index);
				s.indexes.push({
					...index,
					name: 'users_email_age',
					columns: [{ value: 'email', isExpression: false }, ...index.columns],
				});
			},
		},
		{
			name: 'add a check',
			edit: (s) => void s.checks.push({ entityType: 'checks', table: 'users', name: 'adult', value: '(`age` >= 18)' }),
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

	test.each(userEdits)('a diff with only the edited table loaded equals a diff of the whole schema: $name', async ({
		table = 'users',
		edit,
		renames = [],
	}) => {
		await createShop();

		const all = await diffOf(await whole(), edit, renames);
		const one = await diffOf(await loadTables([{ name: table }]), edit, renames);

		expect(one.length).toBeGreaterThan(0);
		expect(one).toStrictEqual(all);
		// the statements run against the database
		for (const statement of one) await db.query(statement);
	});

	test('a diff of a table with nothing changed is empty when only that table is loaded', async () => {
		await createShop();
		for (const name of ['users', 'posts', 'comments', 'post_titles']) {
			expect(await diffOf(await loadTables([{ name }]), () => {}, []), name).toStrictEqual([]);
		}
	});

	test('introspectDetails returns what fromDatabase returns for the given tables and views', async () => {
		await createShop();
		const full = await whole();
		const catalog = await introspectCatalog(db, schema);
		const loaded = await introspectDetails(db, catalog, catalog.relations);

		// rows of different tables come in no particular order
		const sorted = (list: unknown[]) => list.map((it) => JSON.stringify(it)).sort();
		for (const key of ['tables', 'columns', 'indexes', 'pks', 'fks', 'checks', 'views', 'viewColumns'] as const) {
			expect(sorted(loaded[key]), key).toStrictEqual(sorted(full[key]));
		}
		// every foreign key is between loaded tables
		expect(loaded.referencingFks).toStrictEqual([]);
		expect(loaded.notFound).toStrictEqual([]);
	});

	test('fromDatabase with a filter does not read the details of the tables the filter drops', async () => {
		await db.query(`CREATE TABLE users (id int);`);
		await db.query(`CREATE TABLE logs (id int);`);

		const { queries, db: recorded } = recording();
		const result = await fromDatabase(recorded, schema, (it) => it.type !== 'table' || it.name !== 'logs');

		expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
		expect(result.columns.map((it) => it.table)).toStrictEqual(['users']);
		expect(queries.filter((it) => it.includes(`'logs'`))).toStrictEqual([]);
	});

	test('views are read only for the views introspectDetails gets', async () => {
		await db.query(`CREATE TABLE items (id int, price int);`);
		await db.query(`CREATE VIEW cheap AS SELECT id FROM items WHERE price < 10;`);
		await db.query(
			`CREATE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW expensive AS SELECT id, price FROM items WHERE price > 100;`,
		);
		const full = await whole();

		const { queries, db: recorded } = recording();
		const catalog = await introspectCatalog(recorded, schema);
		await introspectDetails(recorded, catalog, [{ name: 'items' }]);
		expect(queries.filter((it) => it.includes('INFORMATION_SCHEMA.VIEWS') || it.includes('SHOW CREATE VIEW')))
			.toStrictEqual([]);

		const { views, viewColumns } = await introspectDetails(recorded, catalog, [{ name: 'cheap' }, {
			name: 'expensive',
		}]);
		expect(views).toStrictEqual(full.views);
		expect(views.map((it) => [it.name, it.algorithm, it.sqlSecurity])).toStrictEqual([
			['cheap', 'undefined', 'definer'],
			['expensive', 'merge', 'invoker'],
		]);
		// columns of different views come in no particular order
		const byView = <T extends { view: string; name: string }>(list: T[]) =>
			[...list].sort((a, b) => a.view.localeCompare(b.view) || a.name.localeCompare(b.name));
		expect(byView(viewColumns)).toStrictEqual(byView(full.viewColumns));
	});

	test('introspectDetails with no tables runs no queries', async () => {
		await db.query(`CREATE TABLE users (id int);`);
		const catalog = await introspectCatalog(db, schema);

		const { queries, db: recorded } = recording();
		const result = await introspectDetails(recorded, catalog, []);
		expect(result.tables).toStrictEqual([]);
		expect(result.columns).toStrictEqual([]);
		expect(queries).toStrictEqual([]);
	});

	test('names with quotes and backslashes are escaped in the queries', async () => {
		await db.query("CREATE TABLE `it's` (id int PRIMARY KEY, `a'b` int, INDEX `i'x` (`a'b`));");
		await db.query("CREATE TABLE `back\\slash` (id int, CONSTRAINT `f'k` FOREIGN KEY (id) REFERENCES `it's`(id));");
		const full = await whole();
		expect(full.tables.map((it) => it.name).sort()).toStrictEqual(['back\\slash', "it's"]);

		const catalog = await introspectCatalog(db, schema);
		const loaded = await introspectDetails(db, catalog, [{ name: "it's" }]);
		expect(loaded.columns.map((it) => it.name)).toStrictEqual(['id', "a'b"]);
		expect(loaded.indexes.map((it) => it.name)).toStrictEqual(["i'x"]);
		expect(loaded.referencingFks.map((it) => [it.table, it.name])).toStrictEqual([['back\\slash', "f'k"]]);
	});

	test('views with backticks in their names are read', async () => {
		await db.query('CREATE TABLE items (id int);');
		await db.query('CREATE VIEW `tick``ed` AS SELECT id FROM items;');
		const catalog = await introspectCatalog(db, schema);
		const loaded = await introspectDetails(db, catalog, [{ name: 'tick`ed' }]);

		expect(loaded.notFound).toStrictEqual([]);
		expect(loaded.views.map((it) => it.name)).toStrictEqual(['tick`ed']);
		expect(loaded.viewColumns.map((it) => [it.view, it.name])).toStrictEqual([['tick`ed', 'id']]);
		expect((await whole()).views).toStrictEqual(loaded.views);
	});

	test('a view dropped after the views are listed is in notFound, and the others are read', async () => {
		await db.query('CREATE TABLE items (id int);');
		await db.query('CREATE VIEW kept AS SELECT id FROM items;');
		await db.query('CREATE VIEW dropped AS SELECT id FROM items;');
		const catalog = await introspectCatalog(db, schema);

		// drops the view between the VIEWS query and its SHOW CREATE VIEW
		const dropping: DB = {
			query: async (sql, params) => {
				const rows = await db.query(sql, params);
				if (sql.includes('INFORMATION_SCHEMA.VIEWS') && sql.includes('VIEW_DEFINITION')) {
					await db.query('DROP VIEW dropped;');
				}
				return rows;
			},
		};
		const loaded = await introspectDetails(dropping, catalog, [{ name: 'kept' }, { name: 'dropped' }]);

		expect(loaded.views.map((it) => it.name)).toStrictEqual(['kept']);
		expect(loaded.viewColumns.map((it) => it.view)).toStrictEqual(['kept']);
		expect(loaded.notFound).toStrictEqual([{ name: 'dropped' }]);
	});

	// MariaDB lists views with no CREATE_TIME, which once left them without columns
	test('views have their columns', async () => {
		await db.query(`CREATE TABLE items (id int NOT NULL, price int);`);
		await db.query(`CREATE VIEW priced AS SELECT id, price FROM items;`);
		const catalog = await introspectCatalog(db, schema);
		const { viewColumns } = await introspectDetails(db, catalog, [{ name: 'priced' }]);

		// MariaDB gives int as int(11)
		expect(viewColumns.map((it) => [it.view, it.name, it.type.replace('(11)', ''), it.notNull])).toStrictEqual([
			['priced', 'id', 'int', true],
			['priced', 'price', 'int', false],
		]);
		expect((await whole()).viewColumns).toStrictEqual(viewColumns);
	});

	test('primary keys keep the order of their columns and are not indexes', async () => {
		await db.query(`CREATE TABLE pairs (a int, b int, c int, PRIMARY KEY (b, a), UNIQUE INDEX pairs_c (c));`);
		await db.query(`CREATE TABLE single (id int PRIMARY KEY);`);
		const catalog = await introspectCatalog(db, schema);
		const loaded = await introspectDetails(db, catalog, [{ name: 'pairs' }, { name: 'single' }]);

		expect(loaded.pks.map((it) => [it.table, it.name, it.columns]).sort()).toStrictEqual([
			['pairs', 'PRIMARY', ['b', 'a']],
			['single', 'PRIMARY', ['id']],
		]);
		expect(loaded.indexes.map((it) => it.name)).toStrictEqual(['pairs_c']);
		// the tables of the primary keys come in no particular order
		const byTable = <T extends { table: string }>(list: T[]) =>
			[...list].sort((a, b) => a.table.localeCompare(b.table));
		expect(byTable(loaded.pks)).toStrictEqual(byTable((await whole()).pks));
	});

	test('fromDatabase reads the same in batches of one row', async () => {
		await createReferences();
		await db.query(`CREATE VIEW post_ids AS SELECT id, user_id FROM posts;`);
		await db.query(`CREATE VIEW user_ids AS SELECT id FROM users;`);
		await db.query("CREATE TABLE `it's` (id int PRIMARY KEY, `a'b` int, INDEX `i'x` (`a'b`, id));");
		await db.query("CREATE TABLE `back\\slash` (id int, CONSTRAINT `f'k` FOREIGN KEY (id) REFERENCES `it's`(id));");
		const full = await whole();

		const { queries, db: recorded } = recording();
		const one = { tables: 1, views: 1, columns: 1, indexes: 1, pks: 1, fks: 1 };
		const batched = await fromDatabase(recorded, schema, () => true, undefined, undefined, one);

		expect(batched).toStrictEqual(full);
		expect(queries.length).toBeGreaterThan(full.columns.length);
	});

	// INFORMATION_SCHEMA can compare names ignoring case and accents: a batch that ends on one of these names must not
	// skip the other
	test('batches keep the names that the collation takes for equal', async () => {
		const names = ['Users', 'users', 'cafe', 'café'];
		for (const [i, name] of names.entries()) {
			await db.query(`CREATE TABLE \`${name}\` (
				id int PRIMARY KEY,
				ref int,
				INDEX \`${name}_ref\` (ref),
				CONSTRAINT fk_${i} FOREIGN KEY (ref) REFERENCES \`${name}\`(id)
			);`);
			await db.query(`CREATE VIEW \`${name}_view\` AS SELECT id FROM \`${name}\`;`);
		}
		const full = await whole();
		expect(full.tables.map((it) => it.name).sort()).toStrictEqual([...names].sort());

		const one = { tables: 1, views: 1, columns: 1, indexes: 1, pks: 1, fks: 1 };
		expect(await fromDatabase(db, schema, () => true, undefined, undefined, one)).toStrictEqual(full);
	});

	test('introspectDetails lists the names not in the catalog, and the tables and views dropped since it was read, in notFound', async () => {
		await db.query(`CREATE TABLE users (id int);`);
		await db.query(`CREATE TABLE posts (id int);`);
		await db.query(`CREATE VIEW user_ids AS SELECT id FROM users;`);
		const catalog = await introspectCatalog(db, schema);
		await db.query(`DROP VIEW user_ids;`);
		await db.query(`DROP TABLE posts;`);
		await db.query(`CREATE TABLE later (id int);`);

		const result = await introspectDetails(db, catalog, [
			{ name: 'users' },
			{ name: 'posts' },
			{ name: 'user_ids' },
			{ name: 'later' },
		]);
		expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
		expect(result.columns.map((it) => it.table)).toStrictEqual(['users']);
		expect(result.views).toStrictEqual([]);
		expect(result.notFound).toStrictEqual([{ name: 'later' }, { name: 'posts' }, { name: 'user_ids' }]);
	});

	// The foreign keys as `table -> tableTo`, sorted
	const fkNames = (fks: { table: string; tableTo: string; name: string }[]) =>
		fks.map((it) => `${it.table} -> ${it.tableTo} (${it.name})`).sort();

	const createReferences = async () => {
		await db.query(`CREATE TABLE users (
		id int PRIMARY KEY,
		manager_id int,
		CONSTRAINT users_manager_fk FOREIGN KEY (manager_id) REFERENCES users(id)
	);`);
		await db.query(`CREATE TABLE posts (
		id int PRIMARY KEY,
		user_id int,
		editor_id int,
		CONSTRAINT posts_user_fk FOREIGN KEY (user_id) REFERENCES users(id),
		CONSTRAINT posts_editor_fk FOREIGN KEY (editor_id) REFERENCES users(id)
	);`);
		await db.query(`CREATE TABLE comments (
		id int,
		post_id int,
		user_id int,
		CONSTRAINT comments_post_fk FOREIGN KEY (post_id) REFERENCES posts(id),
		CONSTRAINT comments_user_fk FOREIGN KEY (user_id) REFERENCES users(id)
	);`);
		await db.query(`CREATE TABLE pairs (
		a int,
		b int,
		PRIMARY KEY (a, b)
	);`);
		await db.query(`CREATE TABLE pair_refs (
		a int,
		b int,
		CONSTRAINT pair_refs_fk FOREIGN KEY (a, b) REFERENCES pairs(a, b)
	);`);
		await db.query(`CREATE TABLE tags (id int);`);
	};

	test('introspectDetails returns the foreign keys of other tables that point at the given ones, with no extra query', async () => {
		await createReferences();
		const catalog = await introspectCatalog(db, schema);

		const { queries: tagQueries, db: tagDb } = recording();
		const tags = await introspectDetails(tagDb, catalog, [{ name: 'tags' }]);
		expect(tags.referencingFks).toStrictEqual([]);

		const { queries, db: recorded } = recording();
		const users = await introspectDetails(recorded, catalog, [{ name: 'users' }]);
		expect(queries).toHaveLength(tagQueries.length);
		// a foreign key of the table to itself is its own
		expect(fkNames(users.fks)).toStrictEqual(['users -> users (users_manager_fk)']);
		expect(fkNames(users.referencingFks)).toStrictEqual([
			'comments -> users (comments_user_fk)',
			'posts -> users (posts_editor_fk)',
			'posts -> users (posts_user_fk)',
		]);

		// a foreign key between two given tables is in `fks` only
		const both = await introspectDetails(db, catalog, [{ name: 'users' }, { name: 'posts' }]);
		expect(fkNames(both.referencingFks)).toStrictEqual([
			'comments -> posts (comments_post_fk)',
			'comments -> users (comments_user_fk)',
		]);
		expect(fkNames(both.fks)).toHaveLength(3);
	});

	test('the referencing foreign keys of each table are the ones fromDatabase reads', async () => {
		await createReferences();
		const catalog = await introspectCatalog(db, schema);
		const full = await whole();

		for (const table of catalog.tables) {
			const { referencingFks } = await introspectDetails(db, catalog, [table]);
			const expected = full.fks.filter((it) => it.tableTo === table.name && it.table !== table.name);
			expect(referencingFks.map((it) => JSON.stringify(it)).sort(), table.name).toStrictEqual(
				expected.map((it) => JSON.stringify(it)).sort(),
			);
		}

		// a foreign key of several columns comes once, with its columns in order
		const pairs = await introspectDetails(db, catalog, [{ name: 'pairs' }]);
		expect(pairs.referencingFks.map((it) => [it.name, it.columns, it.columnsTo])).toStrictEqual([
			['pair_refs_fk', ['a', 'b'], ['a', 'b']],
		]);
	});

	test('introspectDetails leaves out the referencing foreign keys of tables the catalog filter dropped', async () => {
		await db.query(`CREATE TABLE users (id int PRIMARY KEY);`);
		await db.query(
			`CREATE TABLE posts (user_id int, CONSTRAINT posts_user_fk FOREIGN KEY (user_id) REFERENCES users(id));`,
		);
		await db.query(
			`CREATE TABLE audit (user_id int, CONSTRAINT audit_user_fk FOREIGN KEY (user_id) REFERENCES users(id));`,
		);
		const catalog = await introspectCatalog(db, schema, (it) => it.type !== 'table' || it.name !== 'audit');

		const { referencingFks } = await introspectDetails(db, catalog, [{ name: 'users' }]);
		expect(fkNames(referencingFks)).toStrictEqual(['posts -> users (posts_user_fk)']);
	});
};
