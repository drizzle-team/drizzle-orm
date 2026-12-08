import { type DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
	fromDuckDbDatabase,
	introspectDuckDbCatalog,
	introspectDuckDbDetails,
	type RelationRef,
} from '../../src/ext/studio-postgres';

let connection: DuckDBConnection;
let queries: string[] = [];
const db = {
	query: async (sql: string) => {
		queries.push(sql);
		const result = await connection.run(sql);
		return (await result.getRowObjectsJson()) as any[];
	},
};
const run = (sql: string) => connection.run(sql);

beforeEach(async () => {
	const instance = await DuckDBInstance.create(':memory:');
	connection = await instance.connect();
	queries = [];
});

afterEach(() => {
	connection.closeSync();
});

const createShop = () =>
	run(`
		CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR UNIQUE, age INTEGER CHECK (age > 0));
		CREATE TABLE posts (
			id INTEGER, author_id INTEGER REFERENCES users(id), title VARCHAR NOT NULL,
			PRIMARY KEY (id, author_id), UNIQUE (title, author_id)
		);
		CREATE TABLE comments (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES users(id), body VARCHAR);
		CREATE VIEW user_emails AS SELECT id, email FROM users;
	`);

const sorted = <T>(items: T[]) => [...items].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

test('the catalog has the tables and views, without their details', async () => {
	await createShop();
	const catalog = await introspectDuckDbCatalog(db, 'memory');

	expect(catalog.schemas.map((it) => it.name)).toStrictEqual(['main']);
	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['comments', 'posts', 'users']);
	expect(catalog.relations.map((it) => [it.name, it.kind])).toStrictEqual([
		['comments', 'table'],
		['posts', 'table'],
		['user_emails', 'view'],
		['users', 'table'],
	]);
	expect(queries.some((it) => it.includes('duckdb_columns') || it.includes('duckdb_constraints'))).toBe(false);
});

test('details of every relation equal fromDuckDbDatabase', async () => {
	await createShop();
	const full = await fromDuckDbDatabase(db, 'memory', () => true);
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	const { notFound, referencingFks, ...details } = await introspectDuckDbDetails(
		db,
		catalog,
		catalog.relations.map(({ schema, name }) => ({ schema, name })),
	);

	expect(notFound).toStrictEqual([]);
	expect(referencingFks).toStrictEqual([]);
	for (const key of ['tables', 'columns', 'pks', 'fks', 'uniques', 'checks', 'views', 'viewColumns'] as const) {
		expect(sorted(details[key] as unknown[]), key).toStrictEqual(sorted(full[key] as unknown[]));
	}
});

test('details of one table, and the foreign keys pointing at it', async () => {
	await createShop();
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	const details = await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'users' }]);

	expect(details.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(details.columns.map((it) => [it.name, it.type, it.pk, it.unique])).toStrictEqual([
		['id', 'integer', true, false],
		['email', 'varchar', false, true],
		['age', 'integer', false, false],
	]);
	expect(details.fks).toStrictEqual([]);
	expect(sorted(details.referencingFks.map((it) => [it.table, it.columns, it.tableTo, it.columnsTo]))).toStrictEqual([
		['comments', ['author_id'], 'users', ['id']],
		['posts', ['author_id'], 'users', ['id']],
	]);
	expect(details.views).toStrictEqual([]);
	expect(details.viewColumns).toStrictEqual([]);
});

test('a foreign key of a given table points at a table not given', async () => {
	await createShop();
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	const details = await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'posts' }]);

	expect(details.fks.map((it) => [it.table, it.columns, it.schemaTo, it.tableTo, it.columnsTo])).toStrictEqual([
		['posts', ['author_id'], 'main', 'users', ['id']],
	]);
	expect(details.referencingFks).toStrictEqual([]);
	expect(details.pks.map((it) => it.columns)).toStrictEqual([['id', 'author_id']]);
	expect(details.uniques.map((it) => it.columns)).toStrictEqual([['title', 'author_id']]);
});

test('a referencing foreign key of a table with the same name in another schema is not read', async () => {
	await run(`
		CREATE SCHEMA other;
		CREATE TABLE users (id INTEGER PRIMARY KEY);
		CREATE TABLE other.users (id INTEGER PRIMARY KEY);
		CREATE TABLE other.posts (id INTEGER, author_id INTEGER REFERENCES other.users(id));
	`);
	const catalog = await introspectDuckDbCatalog(db, 'memory');

	const main = await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'users' }]);
	expect(main.referencingFks).toStrictEqual([]);

	const other = await introspectDuckDbDetails(db, catalog, [{ schema: 'other', name: 'users' }]);
	expect(other.referencingFks.map((it) => [it.schema, it.table, it.schemaTo, it.tableTo])).toStrictEqual([
		['other', 'posts', 'other', 'users'],
	]);
});

test('a check keeps its expression, not the whole clause', async () => {
	await createShop();
	const full = await fromDuckDbDatabase(db, 'memory', () => true);
	expect(full.checks.map((it) => it.value)).toStrictEqual(['(age > 0)']);
});

test('views have their columns, and a view the filter drops has none', async () => {
	await createShop();
	await run(`CREATE VIEW hidden AS SELECT id FROM users`);
	const full = await fromDuckDbDatabase(db, 'memory', (it) => it.type !== 'table' || it.name !== 'hidden');

	expect(full.views.map((it) => it.name)).toStrictEqual(['user_emails']);
	expect(full.viewColumns.map((it) => [it.view, it.name, it.type])).toStrictEqual([
		['user_emails', 'id', 'integer'],
		['user_emails', 'email', 'varchar'],
	]);
});

test('the filter', async () => {
	await createShop();
	await run(`CREATE SCHEMA hidden; CREATE TABLE hidden.t (id INTEGER)`);
	const catalog = await introspectDuckDbCatalog(
		db,
		'memory',
		(it) => (it.type === 'schema' ? it.name !== 'hidden' : it.name !== 'comments'),
	);

	expect(catalog.schemas.map((it) => it.name)).toStrictEqual(['main']);
	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['posts', 'users']);

	// the foreign key of `comments`, which the filter drops, is not read
	const details = await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'users' }]);
	expect(details.referencingFks.map((it) => it.table)).toStrictEqual(['posts']);
	expect(
		(await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'comments' }])).notFound,
	).toStrictEqual([{ schema: 'main', name: 'comments' }]);
});

test('relations dropped, or dropped and created again, since the catalog was read are not found', async () => {
	await createShop();
	await run(`CREATE TABLE gone (id INTEGER)`);
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	await run(`DROP TABLE gone; DROP VIEW user_emails; CREATE VIEW user_emails AS SELECT 1 AS x`);

	const refs: RelationRef[] = [
		{ schema: 'main', name: 'gone' },
		{ schema: 'main', name: 'user_emails' },
		{ schema: 'main', name: 'users' },
		{ schema: 'main', name: 'missing' },
	];
	const details = await introspectDuckDbDetails(db, catalog, refs);

	expect(details.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(details.views).toStrictEqual([]);
	expect(details.viewColumns).toStrictEqual([]);
	expect(details.notFound).toStrictEqual([
		{ schema: 'main', name: 'missing' },
		{ schema: 'main', name: 'gone' },
		{ schema: 'main', name: 'user_emails' },
	]);
});

test('relations renamed since the catalog was read are not found, and have no details', async () => {
	await createShop();
	await run(`CREATE TABLE kept (id INTEGER)`);
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	await run(`ALTER TABLE kept RENAME TO renamed; ALTER VIEW user_emails RENAME TO emails`);

	const details = await introspectDuckDbDetails(db, catalog, [
		{ schema: 'main', name: 'kept' },
		{ schema: 'main', name: 'user_emails' },
		{ schema: 'main', name: 'comments' },
	]);
	expect(details.tables.map((it) => it.name)).toStrictEqual(['comments']);
	expect([...new Set(details.columns.map((it) => it.table))]).toStrictEqual(['comments']);
	expect(details.views).toStrictEqual([]);
	expect(details.viewColumns).toStrictEqual([]);
	expect(details.notFound).toStrictEqual([
		{ schema: 'main', name: 'kept' },
		{ schema: 'main', name: 'user_emails' },
	]);
});

test('no detail queries for no relations', async () => {
	await createShop();
	const catalog = await introspectDuckDbCatalog(db, 'memory');
	queries = [];
	const details = await introspectDuckDbDetails(db, catalog, [{ schema: 'main', name: 'missing' }]);

	expect(queries).toStrictEqual([]);
	expect(details.notFound).toStrictEqual([{ schema: 'main', name: 'missing' }]);
});

test('names with quotes', async () => {
	await run(`
		ATTACH ':memory:' AS "it's";
		USE "it's";
		CREATE SCHEMA "sch'ema";
		CREATE TABLE "sch'ema"."ta'ble" (id INTEGER PRIMARY KEY);
		CREATE TABLE "sch'ema".refs (id INTEGER, t_id INTEGER REFERENCES "sch'ema"."ta'ble"(id));
	`);
	const catalog = await introspectDuckDbCatalog(db, "it's");
	expect(catalog.tables.map((it) => [it.schema, it.name])).toStrictEqual([
		["sch'ema", 'refs'],
		["sch'ema", "ta'ble"],
	]);

	const details = await introspectDuckDbDetails(db, catalog, [{ schema: "sch'ema", name: "ta'ble" }]);
	expect(details.columns.map((it) => it.name)).toStrictEqual(['id']);
	expect(details.referencingFks.map((it) => [it.table, it.tableTo])).toStrictEqual([['refs', "ta'ble"]]);
});
