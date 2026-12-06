// On-demand introspection for Drizzle Studio: `introspectCatalog` lists the tables, `introspectTables` loads the
// details of only the tables Studio opens, and a schema edit is diffed with only the edited table loaded.
import { type InterimSchema, interimToDDL } from 'src/dialects/postgres/ddl';
import { fromDatabase } from 'src/dialects/postgres/introspect';
import type { EntityFilter } from 'src/dialects/pull-utils';
import {
	diffPostgresql,
	fetchTablesUsingEnum,
	introspectCatalog,
	introspectPolicies,
	introspectPrivileges,
	introspectRoles,
	introspectTables,
	type RelationRef,
} from 'src/ext/studio-postgres';
import type { DB } from 'src/utils';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { prepareTestDatabase, type TestDatabase } from './mocks';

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

// The state Studio has when only `refs` are loaded: the catalog and the details of these tables
const loadTables = async (refs: RelationRef[]): Promise<InterimSchema> => {
	const catalog = await introspectCatalog(db);
	// the foreign keys of tables that are not loaded stay out of the state
	const { notFound, referencingFks: _, ...details } = await introspectTables(db, catalog, refs);
	expect(notFound).toStrictEqual([]);
	return {
		schemas: catalog.schemas,
		enums: catalog.enums,
		sequences: catalog.sequences,
		roles: [],
		// * Read on their own, see `introspectPrivileges`
		privileges: [],
		procedures: [],
		...details,
	};
};

const diffOf = async (before: InterimSchema, edit: (schema: InterimSchema) => void, renames: string[]) => {
	const after = structuredClone(before);
	edit(after);
	const { ddl: ddl1, errors: errors1 } = interimToDDL(before);
	const { ddl: ddl2, errors: errors2 } = interimToDDL(after);
	expect([...errors1, ...errors2]).toStrictEqual([]);
	return (await diffPostgresql(ddl1, ddl2, renames)).sqlStatements;
};

const column = (schema: InterimSchema, table: string, name: string) =>
	schema.columns.find((it) => it.table === table && it.name === name)!;

const createShop = async () => {
	await db.query(`CREATE TYPE mood AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE TABLE users (id int PRIMARY KEY, email text UNIQUE, mood mood DEFAULT 'sad', age int);`);
	await db.query(`CREATE INDEX users_age ON users (age);`);
	await db.query(`ALTER TABLE users ENABLE ROW LEVEL SECURITY;`);
	await db.query(`CREATE POLICY own ON users USING (id = 1);`);
	await db.query(`CREATE TABLE posts (
		id int PRIMARY KEY,
		author int REFERENCES users(id) ON DELETE CASCADE,
		title text NOT NULL CHECK (title <> '')
	);`);
	await db.query(`CREATE TABLE comments (id int, post int REFERENCES posts(id));`);
	await db.query(`CREATE VIEW post_titles AS SELECT id, title FROM posts;`);
};

// Edits of the table `users`, as Studio makes them in its state. The same edit is applied to the state of the
// whole database and to the state with only `users` loaded.
const userEdits: { name: string; table?: string; renames?: string[]; edit: (schema: InterimSchema) => void }[] = [
	{
		name: 'add a column',
		edit: (s) => s.columns.push({ ...column(s, 'users', 'age'), name: 'bio', type: 'text' }),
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
		renames: ['public.users.age->public.users.years'],
		edit: (s) => {
			column(s, 'users', 'age').name = 'years';
			const index = s.indexes.find((it) => it.name === 'users_age')!;
			index.columns = index.columns.map((it) => ({ ...it, value: 'years' }));
		},
	},
	{
		// posts references users: in the state of the whole database its foreign key follows the rename,
		// with only users loaded there is no such key. Postgres updates the key itself.
		name: 'rename a referenced column',
		renames: ['public.users.id->public.users.user_id'],
		edit: (s) => {
			column(s, 'users', 'id').name = 'user_id';
			for (const pk of s.pks.filter((it) => it.table === 'users')) pk.columns = ['user_id'];
			for (const index of s.indexes.filter((it) => it.table === 'users')) {
				index.columns = index.columns.map((it) => it.value === 'id' ? { ...it, value: 'user_id' } : it);
			}
			for (const fk of s.fks.filter((it) => it.tableTo === 'users')) fk.columnsTo = ['user_id'];
		},
	},
	{
		name: 'rename a referenced table',
		renames: ['public.users->public.people'],
		edit: (s) => {
			for (const list of [s.tables, s.columns, s.indexes, s.pks, s.fks, s.uniques, s.checks, s.policies]) {
				for (const it of list as { table?: string; name: string }[]) {
					if ('table' in it && it.table === 'users') it.table = 'people';
				}
			}
			for (const table of s.tables.filter((it) => it.name === 'users')) table.name = 'people';
			for (const fk of s.fks.filter((it) => it.tableTo === 'users')) fk.tableTo = 'people';
			for (const privilege of s.privileges.filter((it) => it.table === 'users')) privilege.table = 'people';
		},
	},
	{
		name: 'add an index and drop another',
		edit: (s) => {
			const index = s.indexes.find((it) => it.name === 'users_age')!;
			s.indexes = s.indexes.filter((it) => it !== index);
			s.indexes.push({
				...index,
				name: 'users_email_lower',
				columns: [{ ...index.columns[0]!, value: 'lower(email)', isExpression: true }],
			});
		},
	},
	{
		name: 'add a check and a unique constraint',
		edit: (s) => {
			s.checks.push({ entityType: 'checks', schema: 'public', table: 'users', name: 'adult', value: 'age >= 18' });
			s.uniques.push({
				entityType: 'uniques',
				schema: 'public',
				table: 'users',
				name: 'users_age_key',
				nameExplicit: true,
				columns: ['age'],
				nullsNotDistinct: false,
			});
		},
	},
	{
		name: 'add a foreign key to a table that is not loaded',
		edit: (s) =>
			void s.fks.push({
				entityType: 'fks',
				schema: 'public',
				table: 'users',
				name: 'users_age_fk',
				nameExplicit: true,
				columns: ['age'],
				schemaTo: 'public',
				tableTo: 'posts',
				columnsTo: ['id'],
				onUpdate: 'NO ACTION',
				onDelete: 'SET NULL',
			}),
	},
	{
		name: 'replace a policy and disable RLS',
		edit: (s) => {
			const policy = s.policies.find((it) => it.name === 'own')!;
			s.policies = s.policies.filter((it) => it !== policy);
			s.policies.push({ ...policy, name: 'readers', for: 'SELECT', using: 'true' });
			for (const table of s.tables.filter((it) => it.name === 'users')) table.isRlsEnabled = false;
		},
	},
	{
		// comments references posts, nothing references comments
		name: 'drop a table that has no references',
		table: 'comments',
		edit: (s) => {
			s.tables = s.tables.filter((it) => it.name !== 'comments');
			s.columns = s.columns.filter((it) => it.table !== 'comments');
			s.fks = s.fks.filter((it) => it.table !== 'comments');
			s.privileges = s.privileges.filter((it) => it.table !== 'comments');
		},
	},
];

test.each(userEdits)('a diff with only the edited table loaded equals a diff of the whole database: $name', async ({
	table = 'users',
	edit,
	renames = [],
}) => {
	await createShop();

	// * introspectTables leaves privileges out, so the loaded diff has no REVOKE for a dropped table: the drop
	// takes its grants with it
	const whole = (await diffOf(await fromDatabase(db), edit, renames)).filter((it) => !it.startsWith('REVOKE '));
	const one = await diffOf(await loadTables([{ schema: 'public', name: table }]), edit, renames);

	expect(one.length).toBeGreaterThan(0);
	expect(one).toStrictEqual(whole);
	// the statements run against the database
	for (const statement of one) await db.query(statement);
});

test('a diff of a table with nothing changed is empty when only that table is loaded', async () => {
	await createShop();
	for (const name of ['users', 'posts', 'comments', 'post_titles']) {
		expect(await diffOf(await loadTables([{ schema: 'public', name }]), () => {}, [])).toStrictEqual([]);
	}
});

test('introspectTables returns the policies of the given tables, as pg_policies lists them', async () => {
	await db.query(`CREATE ROLE reader;`);
	await db.query(`CREATE ROLE "Writer";`);
	await db.query(`CREATE TABLE notes (id int, owner text);`);
	await db.query(`CREATE TABLE other (id int);`);
	await db.query(`ALTER TABLE notes ENABLE ROW LEVEL SECURITY;`);
	await db.query(`CREATE POLICY p_all ON notes USING (owner = current_user);`);
	await db.query(`CREATE POLICY p_select ON notes AS RESTRICTIVE FOR SELECT TO "Writer", reader USING (id > 0);`);
	await db.query(`CREATE POLICY p_insert ON notes FOR INSERT TO public WITH CHECK (id < 100);`);
	await db.query(`CREATE POLICY p_update ON notes FOR UPDATE TO reader USING (true) WITH CHECK (id <> 5);`);
	await db.query(`CREATE POLICY p_delete ON notes FOR DELETE TO current_user USING (false);`);
	await db.query(`CREATE POLICY "Mixed Case" ON other USING (true);`);

	const catalog = await introspectCatalog(db);
	const { policies } = await introspectTables(db, catalog, [{ schema: 'public', name: 'notes' }]);

	const expected = await db.query<{
		schema: string;
		table: string;
		name: string;
		as: string;
		roles: string | string[];
		for: string;
		using: string | null;
		withCheck: string | null;
	}>(`
		SELECT schemaname AS "schema", tablename AS "table", policyname AS "name", permissive AS "as", roles,
			cmd AS "for", qual AS "using", with_check AS "withCheck"
		FROM pg_catalog.pg_policies WHERE tablename = 'notes' ORDER BY policyname;
	`);
	expect(expected.map((it) => it.name)).toStrictEqual(['p_all', 'p_delete', 'p_insert', 'p_select', 'p_update']);
	expect([...policies].sort((a, b) => a.name.localeCompare(b.name))).toStrictEqual(expected.map((it) => ({
		entityType: 'policies',
		...it,
		roles: typeof it.roles === 'string' ? it.roles.slice(1, -1).split(',') : it.roles,
	})));
});

test('introspectPrivileges returns the privileges information_schema.role_table_grants lists, for any current role', async () => {
	await db.query(`CREATE ROLE zz_owner;`);
	await db.query(`CREATE ROLE zz_reader;`);
	await db.query(`CREATE ROLE zz_other;`);
	await db.query(`CREATE ROLE zz_member IN ROLE zz_owner;`);
	await db.query(`CREATE TABLE granted (id int);`);
	await db.query(`CREATE TABLE "Default ACL" (id int);`);
	await db.query(`ALTER TABLE granted OWNER TO zz_owner;`);
	await db.query(`ALTER TABLE "Default ACL" OWNER TO zz_owner;`);
	await db.query(`GRANT SELECT ON granted TO public;`);
	await db.query(`GRANT INSERT ON granted TO zz_reader WITH GRANT OPTION;`);
	await db.query(`GRANT UPDATE ON granted TO zz_other;`);
	await db.query(`SET ROLE zz_reader;`);
	await db.query(`GRANT INSERT ON granted TO zz_other;`); // a grantor that is not the owner
	await db.query(`RESET ROLE;`);

	const catalog = await introspectCatalog(db);
	const refs = [{ schema: 'public', name: 'granted' }, { schema: 'public', name: 'Default ACL' }];
	const sorted = <T>(rows: T[]) => rows.map((it) => JSON.stringify(it)).sort();

	for (const role of [null, 'zz_reader', 'zz_member', 'zz_other']) {
		if (role) await db.query(`SET ROLE ${role};`);
		try {
			const privileges = (await introspectPrivileges(db, catalog)).filter((it) =>
				refs.some((ref) => ref.schema === it.schema && ref.name === it.table)
			);
			const expected = await db.query(`
				SELECT 'privileges' AS "entityType", grantor, grantee, table_schema AS "schema", table_name AS "table",
					privilege_type AS "type", is_grantable = 'YES' AS "isGrantable"
				FROM information_schema.role_table_grants
				WHERE table_schema = 'public' AND table_name IN ('granted', 'Default ACL');
			`);
			expect(expected.length, `rows for ${role ?? 'the superuser'}`).toBeGreaterThan(0);
			expect(sorted(privileges), `privileges for ${role ?? 'the superuser'}`).toStrictEqual(sorted(expected));
		} finally {
			await db.query(`RESET ROLE;`);
		}
	}
});

test('fromDatabase with a filter does not read the details of the tables the filter drops', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`CREATE TABLE logs (id int);`);
	const [{ oid }] = await db.query<{ oid: number }>(`SELECT 'logs'::regclass::oid AS oid;`);

	const { queries, db: recorded } = recording();
	const result = await fromDatabase(recorded, (it) => it.type !== 'table' || it.name !== 'logs');

	expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
	// privileges of filtered-out tables were returned before the filter moved into the catalog
	expect([...new Set(result.privileges.map((it) => it.table))]).toStrictEqual(['users']);
	expect(queries.filter((it) => it.includes(`${oid}`))).toStrictEqual([]);
});

test('introspectCatalog filters schemas, and columns still get enums of the filtered-out schemas', async () => {
	await db.query(`CREATE SCHEMA hidden;`);
	await db.query(`CREATE TYPE hidden.status AS ENUM ('on', 'off');`);
	await db.query(`CREATE SEQUENCE hidden.counter;`);
	await db.query(`CREATE TABLE hidden.secrets (id int);`);
	await db.query(`CREATE TABLE devices (id int, status hidden.status, statuses hidden.status[]);`);

	const filter: EntityFilter = (it) =>
		it.type === 'schema' ? it.name !== 'hidden' : it.type !== 'table' || it.schema !== 'hidden';
	const catalog = await introspectCatalog(db, filter);

	expect(catalog.schemas.map((it) => it.name)).toStrictEqual(['public']);
	expect(catalog.relations.map((it) => it.name)).toStrictEqual(['devices']);
	expect(catalog.enums).toStrictEqual([]);
	expect(catalog.sequences).toStrictEqual([]);

	const { columns, notFound } = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'devices' },
		{ schema: 'hidden', name: 'secrets' },
	]);
	expect(notFound).toStrictEqual([{ schema: 'hidden', name: 'secrets' }]);
	expect(columns.map(({ name, type, typeSchema, dimensions }) => ({ name, type, typeSchema, dimensions })))
		.toStrictEqual([
			{ name: 'id', type: 'integer', typeSchema: null, dimensions: 0 },
			{ name: 'status', type: 'status', typeSchema: 'hidden', dimensions: 0 },
			{ name: 'statuses', type: 'status', typeSchema: 'hidden', dimensions: 1 },
		]);
});

test('view definitions are read only for the views introspectTables gets', async () => {
	await db.query(`CREATE TABLE items (id int, price int);`);
	await db.query(`CREATE VIEW cheap AS SELECT id FROM items WHERE price < 10;`);
	await db.query(`CREATE MATERIALIZED VIEW expensive AS SELECT id FROM items WHERE price > 100;`);
	const whole = await fromDatabase(db);

	const { queries, db: recorded } = recording();
	const catalog = await introspectCatalog(recorded);
	await introspectTables(recorded, catalog, [{ schema: 'public', name: 'items' }]);
	expect(queries.some((it) => it.includes('pg_get_viewdef'))).toBe(false);

	const { views, viewColumns } = await introspectTables(recorded, catalog, [
		{ schema: 'public', name: 'cheap' },
		{ schema: 'public', name: 'expensive' },
	]);
	expect(queries.filter((it) => it.includes('pg_get_viewdef'))).toHaveLength(1);
	expect(views).toStrictEqual(whole.views);
	expect(views.map((it) => [it.name, it.materialized, it.definition])).toStrictEqual([
		['cheap', false, 'SELECT id FROM items WHERE price < 10'],
		['expensive', true, 'SELECT id FROM items WHERE price > 100'],
	]);
	// columns of different views come in no particular order
	const byView = <T extends { view: string; name: string }>(list: T[]) =>
		[...list].sort((a, b) => a.view.localeCompare(b.view) || a.name.localeCompare(b.name));
	expect(byView(viewColumns)).toStrictEqual(byView(whole.viewColumns));
});

test('introspectTables does not find partitions, they are loaded with fetchPartitions', async () => {
	await db.query(`CREATE TABLE measurements (id int, d date) PARTITION BY RANGE (d);`);
	await db.query(
		`CREATE TABLE measurements_2026 PARTITION OF measurements FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
	);

	const catalog = await introspectCatalog(db);
	expect(catalog.tables.map((it) => [it.name, it.partitionBy, it.partitionsCount])).toStrictEqual([
		['measurements', 'RANGE (d)', 1],
	]);
	const { tables, notFound } = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'measurements' },
		{ schema: 'public', name: 'measurements_2026' },
	]);
	expect(tables.map((it) => it.name)).toStrictEqual(['measurements']);
	expect(notFound).toStrictEqual([{ schema: 'public', name: 'measurements_2026' }]);
});

test('introspectTables lists the relations dropped, or dropped and created again, since the catalog was read in notFound', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`CREATE TABLE posts (id int);`);
	await db.query(`CREATE VIEW user_ids AS SELECT id FROM users;`);
	const catalog = await introspectCatalog(db);
	await db.query(`DROP VIEW user_ids;`);
	await db.query(`DROP TABLE posts;`);
	await db.query(`CREATE TABLE posts (id int, title text);`);

	const result = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'users' },
		{ schema: 'public', name: 'posts' },
		{ schema: 'public', name: 'user_ids' },
	]);
	expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(result.columns.map((it) => it.table)).toStrictEqual(['users']);
	expect(result.views).toStrictEqual([]);
	expect(result.notFound).toStrictEqual([
		{ schema: 'public', name: 'posts' },
		{ schema: 'public', name: 'user_ids' },
	]);

	// a fresh catalog finds the table created again
	const fresh = await introspectTables(db, await introspectCatalog(db), [{ schema: 'public', name: 'posts' }]);
	expect(fresh.columns.map((it) => it.name)).toStrictEqual(['id', 'title']);
	expect(fresh.notFound).toStrictEqual([]);
});

test('introspectTables lists the relations renamed or moved since the catalog was read in notFound, without their details', async () => {
	await db.query(`CREATE SCHEMA other;`);
	await db.query(`CREATE TABLE users (id int PRIMARY KEY, email text);`);
	await db.query(`CREATE INDEX users_email_idx ON users (email);`);
	await db.query(`CREATE TABLE posts (id int, author_id int REFERENCES users(id));`);
	await db.query(`CREATE TABLE moved (id int);`);
	await db.query(`CREATE TABLE kept (id int);`);
	await db.query(`CREATE VIEW user_ids AS SELECT id FROM users;`);
	const catalog = await introspectCatalog(db);
	await db.query(`ALTER TABLE users RENAME TO people;`);
	await db.query(`ALTER TABLE moved SET SCHEMA other;`);
	await db.query(`ALTER VIEW user_ids RENAME TO people_ids;`);

	const result = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'users' },
		{ schema: 'public', name: 'moved' },
		{ schema: 'public', name: 'user_ids' },
		{ schema: 'public', name: 'kept' },
	]);
	expect(result.tables.map((it) => it.name)).toStrictEqual(['kept']);
	for (const key of ['columns', 'indexes', 'pks', 'fks', 'uniques', 'checks', 'policies'] as const) {
		expect(result[key].map((it) => it.table), key).toStrictEqual(key === 'columns' ? ['kept'] : []);
	}
	expect(result.referencingFks).toStrictEqual([]);
	expect(result.views).toStrictEqual([]);
	expect(result.viewColumns).toStrictEqual([]);
	expect(result.notFound).toStrictEqual([
		{ schema: 'public', name: 'users' },
		{ schema: 'public', name: 'moved' },
		{ schema: 'public', name: 'user_ids' },
	]);

	// a fresh catalog finds them under their new names
	const fresh = await introspectTables(db, await introspectCatalog(db), [
		{ schema: 'public', name: 'people' },
		{ schema: 'other', name: 'moved' },
	]);
	expect(fresh.notFound).toStrictEqual([]);
	expect(fresh.indexes.find((it) => it.name === 'users_email_idx')?.table).toBe('people');
	expect(fresh.referencingFks.map((it) => [it.table, it.tableTo])).toStrictEqual([['posts', 'people']]);
});

test('introspectTables with no tables runs no queries', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	const catalog = await introspectCatalog(db);

	const { queries, db: recorded } = recording();
	const result = await introspectTables(recorded, catalog, []);
	expect(result.tables).toStrictEqual([]);
	expect(result.columns).toStrictEqual([]);
	expect(queries.filter((it) => !it.includes('WHERE false') && !it.includes('AND false'))).toStrictEqual([]);
});

test('introspectRoles returns the roles fromDatabase returns', async () => {
	await db.query(`CREATE ROLE "Admin" CREATEDB CREATEROLE;`);
	await db.query(`CREATE ROLE app LOGIN CONNECTION LIMIT 5;`);
	const roles = await introspectRoles(db);
	expect(roles).toStrictEqual((await fromDatabase(db)).roles);
	expect(roles.find((it) => it.name === 'app')).toMatchObject({ canLogin: true, connLimit: 5 });
});

// The foreign keys as `table -> tableTo`, sorted
const fkNames = (fks: { schema: string; table: string; schemaTo: string; tableTo: string; name: string }[]) =>
	fks.map((it) => `${it.schema}.${it.table} -> ${it.schemaTo}.${it.tableTo} (${it.name})`).sort();

test('introspectTables returns the foreign keys of other tables that point at the given ones, with no extra query', async () => {
	await db.query(`CREATE TABLE users (id int PRIMARY KEY, manager_id int REFERENCES users(id));`);
	await db.query(
		`CREATE TABLE posts (id int PRIMARY KEY, user_id int REFERENCES users(id), editor_id int REFERENCES users(id));`,
	);
	await db.query(`CREATE TABLE comments (id int, post_id int REFERENCES posts(id), user_id int REFERENCES users(id));`);
	await db.query(`CREATE TABLE tags (id int);`);
	const catalog = await introspectCatalog(db);
	const full = await fromDatabase(db);

	const { queries: tagQueries, db: tagDb } = recording();
	const tags = await introspectTables(tagDb, catalog, [{ schema: 'public', name: 'tags' }]);
	expect(tags.referencingFks).toStrictEqual([]);

	const { queries, db: recorded } = recording();
	const users = await introspectTables(recorded, catalog, [{ schema: 'public', name: 'users' }]);
	expect(queries).toHaveLength(tagQueries.length);
	// a foreign key of the table to itself is its own
	expect(fkNames(users.fks)).toStrictEqual(['public.users -> public.users (users_manager_id_fkey)']);
	expect(fkNames(users.referencingFks)).toStrictEqual([
		'public.comments -> public.users (comments_user_id_fkey)',
		'public.posts -> public.users (posts_editor_id_fkey)',
		'public.posts -> public.users (posts_user_id_fkey)',
	]);
	// the same foreign keys as fromDatabase reads
	const ofUsers = full.fks.filter((it) => it.tableTo === 'users' && it.table !== 'users');
	expect([...users.referencingFks].sort((a, b) => a.name.localeCompare(b.name)))
		.toStrictEqual([...ofUsers].sort((a, b) => a.name.localeCompare(b.name)));

	// a foreign key between two given tables is in `fks` only
	const both = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'users' },
		{ schema: 'public', name: 'posts' },
	]);
	expect(fkNames(both.referencingFks)).toStrictEqual([
		'public.comments -> public.posts (comments_post_id_fkey)',
		'public.comments -> public.users (comments_user_id_fkey)',
	]);
	expect(fkNames(both.fks)).toHaveLength(3);
});

test('the referencing foreign keys of each table are the ones fromDatabase reads', async () => {
	await db.query(`CREATE SCHEMA shop;`);
	await db.query(`CREATE TABLE users (id int PRIMARY KEY, manager_id int REFERENCES users(id));`);
	await db.query(`CREATE TABLE shop.orders (id int PRIMARY KEY, user_id int REFERENCES users(id));`);
	await db.query(
		`CREATE TABLE shop.items (order_id int REFERENCES shop.orders(id), buyer_id int REFERENCES users(id));`,
	);
	await db.query(`CREATE TABLE events (user_id int REFERENCES users(id), d date) PARTITION BY RANGE (d);`);
	await db.query(`CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`);
	await db.query(`CREATE TABLE lists (id int, d date, PRIMARY KEY (id, d)) PARTITION BY RANGE (d);`);
	await db.query(`CREATE TABLE lists_2026 PARTITION OF lists FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`);
	await db.query(`CREATE TABLE entries (list_id int, d date, FOREIGN KEY (list_id, d) REFERENCES lists(id, d));`);
	const catalog = await introspectCatalog(db);
	const full = await fromDatabase(db);

	for (const table of catalog.tables) {
		const { referencingFks } = await introspectTables(db, catalog, [table]);
		const expected = full.fks.filter((it) =>
			it.schemaTo === table.schema && it.tableTo === table.name
			&& !(it.schema === table.schema && it.table === table.name)
		);
		expect(fkNames(referencingFks), `${table.schema}.${table.name}`).toStrictEqual(fkNames(expected));
	}

	// a partitioned table referencing another is given as its parent, not as its partitions
	const users = await introspectTables(db, catalog, [{ schema: 'public', name: 'users' }]);
	expect(fkNames(users.referencingFks).filter((it) => it.includes('events'))).toStrictEqual([
		'public.events -> public.users (events_user_id_fkey)',
	]);
	// a foreign key to a partitioned table has rows for its partitions too, it comes once
	const lists = await introspectTables(db, catalog, [{ schema: 'public', name: 'lists' }]);
	expect(fkNames(lists.referencingFks)).toStrictEqual(['public.entries -> public.lists (entries_list_id_d_fkey)']);
});

test('introspectTables leaves out the referencing foreign keys of tables in a schema the catalog filter dropped', async () => {
	await db.query(`CREATE SCHEMA hidden;`);
	await db.query(`CREATE TABLE users (id int PRIMARY KEY);`);
	await db.query(`CREATE TABLE posts (user_id int REFERENCES users(id));`);
	await db.query(`CREATE TABLE hidden.audit (user_id int REFERENCES users(id));`);
	const filter: EntityFilter = (it) =>
		it.type === 'schema' ? it.name !== 'hidden' : it.type !== 'table' || it.schema !== 'hidden';
	const catalog = await introspectCatalog(db, filter);

	const { referencingFks } = await introspectTables(db, catalog, [{ schema: 'public', name: 'users' }]);
	expect(fkNames(referencingFks)).toStrictEqual(['public.posts -> public.users (posts_user_id_fkey)']);
});

test('fromDatabase does not read the foreign keys pointing at its tables separately', async () => {
	await db.query(`CREATE TABLE users (id int PRIMARY KEY);`);
	await db.query(`CREATE TABLE posts (user_id int REFERENCES users(id));`);
	const { queries, db: recorded } = recording();
	await fromDatabase(recorded);
	expect(queries.filter((it) => it.includes('con.confrelid OPERATOR(pg_catalog.=) ANY'))).toStrictEqual([]);
});

test('introspectPolicies and introspectPrivileges give what loading every table does, for every table in the catalog', async () => {
	await db.query(`CREATE ROLE analyst;`);
	await db.query(`CREATE SCHEMA hidden;`);
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`CREATE TABLE posts (id int, user_id int);`);
	await db.query(`CREATE TABLE hidden.secrets (id int);`);
	await db.query(`CREATE VIEW recent AS SELECT * FROM posts;`);
	await db.query(`ALTER TABLE posts ENABLE ROW LEVEL SECURITY;`);
	await db.query(`CREATE POLICY own ON posts FOR SELECT TO analyst USING (user_id > 0);`);
	await db.query(`CREATE POLICY hidden_one ON hidden.secrets USING (true);`);
	await db.query(`GRANT SELECT, UPDATE ON users TO analyst;`);
	await db.query(`GRANT SELECT ON hidden.secrets TO analyst;`);
	await db.query(`GRANT SELECT ON recent TO analyst;`);
	const filter: EntityFilter = (it) =>
		it.type === 'schema' ? it.name !== 'hidden' : it.type !== 'table' || it.schema !== 'hidden';
	const catalog = await introspectCatalog(db, filter);

	const { queries, db: recorded } = recording();
	const policies = await introspectPolicies(recorded, catalog);
	const privileges = await introspectPrivileges(recorded, catalog);
	expect(queries).toHaveLength(2);

	const details = await introspectTables(db, catalog, [
		{ schema: 'public', name: 'users' },
		{ schema: 'public', name: 'posts' },
	]);
	expect(policies).toStrictEqual(details.policies);
	// * introspectTables leaves privileges to introspectPrivileges
	expect('privileges' in details).toBe(false);
	expect(privileges).toStrictEqual((await fromDatabase(db, filter)).privileges);
	expect(policies.map((it) => it.name)).toStrictEqual(['own']);
	// * The tables' only: neither the filtered-out schema's nor a view's
	expect(privileges.filter((it) => it.grantee === 'analyst').map((it) => `${it.table}:${it.type}`)).toStrictEqual([
		'users:SELECT',
		'users:UPDATE',
	]);
});

test('introspectPolicies and introspectPrivileges of an empty catalog run no queries', async () => {
	const catalog = await introspectCatalog(db);
	const { queries, db: recorded } = recording();
	expect(await introspectPolicies(recorded, catalog)).toStrictEqual([]);
	expect(await introspectPrivileges(recorded, catalog)).toStrictEqual([]);
	expect(queries).toStrictEqual([]);
});

test('introspectTables does not read privileges', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`GRANT SELECT ON users TO public;`);
	const catalog = await introspectCatalog(db);
	const { queries, db: recorded } = recording();
	const details = await introspectTables(recorded, catalog, [{ schema: 'public', name: 'users' }]);
	expect('privileges' in details).toBe(false);
	expect(queries.filter((it) => it.includes('aclexplode'))).toStrictEqual([]);
});

test('fetchTablesUsingEnum lists the root tables with a column of the enum or an array of it', async () => {
	await db.query(`CREATE SCHEMA other;`);
	await db.query(`CREATE TYPE mood AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE TYPE other.mood AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE TABLE people (id int, mood mood);`);
	await db.query(`CREATE TABLE diaries (id int, moods mood[][]);`);
	await db.query(`CREATE TABLE plain (id int);`);
	await db.query(`CREATE TABLE other.people (mood other.mood);`);
	await db.query(`CREATE TABLE dropped (id int, mood mood);`);
	await db.query(`ALTER TABLE dropped DROP COLUMN mood;`);
	await db.query(`CREATE VIEW people_view AS SELECT * FROM people;`);
	await db.query(`CREATE TABLE events (d date, mood mood) PARTITION BY RANGE (d);`);
	await db.query(
		`CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
	);

	expect(await fetchTablesUsingEnum(db, 'public', 'mood')).toStrictEqual([
		{ schema: 'public', name: 'diaries' },
		{ schema: 'public', name: 'events' },
		{ schema: 'public', name: 'people' },
	]);
	expect(await fetchTablesUsingEnum(db, 'other', 'mood')).toStrictEqual([{ schema: 'other', name: 'people' }]);
	expect(await fetchTablesUsingEnum(db, 'public', 'missing')).toStrictEqual([]);
});
