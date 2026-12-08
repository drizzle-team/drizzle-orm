import 'dotenv/config';
import { fromDatabase, introspectCatalog, introspectDetails } from 'src/ext/studio-clickhouse';
import type { DB } from 'src/utils';
import { prepareTestDatabase, type TestDatabase } from 'tests/clickhouse/mocks';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

// @vitest-environment-options {"max-concurrency":1}

let _: TestDatabase;
let db: DB;
let queries: string[] = [];

beforeAll(async () => {
	_ = await prepareTestDatabase();
	db = {
		query: (sql, params) => {
			queries.push(sql);
			return _.db.query(sql, params);
		},
	};
});

afterAll(async () => {
	await _.close();
});

beforeEach(async () => {
	await _.clear();
	await _.db.query(`DROP DATABASE IF EXISTS drizzle`);
	queries = [];
});

const createShop = async () => {
	await _.db.query(`CREATE TABLE users (id Int32, email String) ENGINE = Memory`);
	await _.db.query(`CREATE TABLE posts (id Int32, author_id Int32, title String) ENGINE = Memory`);
	await _.db.query(`CREATE TABLE comments (id Int32, body String) ENGINE = Memory`);
};

test('the catalog has the tables, without their columns', async () => {
	await createShop();
	const catalog = await introspectCatalog(db);

	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['comments', 'posts', 'users']);
	expect(queries.some((it) => it.includes('system.columns'))).toBe(false);
});

test('columns of every table equal fromDatabase', async () => {
	await createShop();
	const full = await fromDatabase(db);
	const catalog = await introspectCatalog(db);
	const { notFound, ...details } = await introspectDetails(db, catalog, catalog.relations);

	expect(notFound).toStrictEqual([]);
	expect(details.tables).toStrictEqual(full.tables);
	expect(details.columns).toStrictEqual(full.columns);
});

test('columns of one table', async () => {
	await createShop();
	const catalog = await introspectCatalog(db);
	const details = await introspectDetails(db, catalog, [{ name: 'posts' }]);

	expect(details.tables).toStrictEqual([{ entityType: 'tables', name: 'posts' }]);
	expect(details.columns.map((it) => [it.table, it.name, it.type])).toStrictEqual([
		['posts', 'id', 'Int32'],
		['posts', 'author_id', 'Int32'],
		['posts', 'title', 'String'],
	]);
	expect(queries.at(-1)).toContain(`table IN ('posts')`);
});

test('a read of every table has no names in its query', async () => {
	await createShop();
	const catalog = await introspectCatalog(db);
	queries = [];
	await introspectDetails(db, catalog, catalog.relations);

	expect(queries).toHaveLength(1);
	expect(queries[0]).not.toContain('table IN');
});

test('tables of another database are not read', async () => {
	await createShop();
	await _.db.query(`CREATE DATABASE drizzle`);
	await _.db.query(`CREATE TABLE drizzle.users (other Int32) ENGINE = Memory`);

	const catalog = await introspectCatalog(db);
	const details = await introspectDetails(db, catalog, [{ name: 'users' }]);
	expect(details.columns.map((it) => it.name)).toStrictEqual(['id', 'email']);

	const other = await introspectCatalog(db, 'drizzle');
	expect(other.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect((await introspectDetails(db, other, [{ name: 'users' }])).columns.map((it) => it.name)).toStrictEqual([
		'other',
	]);
});

test('the filter', async () => {
	await createShop();
	const catalog = await introspectCatalog(db, 'default', (it) => it.type !== 'table' || it.name !== 'comments');

	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['posts', 'users']);
	expect((await introspectDetails(db, catalog, [{ name: 'comments' }])).notFound).toStrictEqual([
		{ name: 'comments' },
	]);
	// the columns of `comments`, which the filter drops, are not in a read of every table
	const full = await fromDatabase(db, 'default', (it) => it.type !== 'table' || it.name !== 'comments');
	expect(full.columns.some((it) => it.table === 'comments')).toBe(false);
});

test('tables dropped since the catalog was read, and unknown tables, are not found', async () => {
	await createShop();
	const catalog = await introspectCatalog(db);
	await _.db.query(`DROP TABLE comments`);

	const details = await introspectDetails(db, catalog, [{ name: 'comments' }, { name: 'users' }, { name: 'missing' }]);
	expect(details.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(details.columns.every((it) => it.table === 'users')).toBe(true);
	expect(details.notFound).toStrictEqual([{ name: 'missing' }, { name: 'comments' }]);
});

test('no queries for no tables', async () => {
	await createShop();
	const catalog = await introspectCatalog(db);
	queries = [];
	const details = await introspectDetails(db, catalog, [{ name: 'missing' }]);

	expect(queries).toStrictEqual([]);
	expect(details).toStrictEqual({ tables: [], columns: [], notFound: [{ name: 'missing' }] });
});

test('names with quotes and backslashes', async () => {
	const name = `it's\\a table`;
	await _.db.query(`CREATE DATABASE drizzle`);
	await _.db.query(`CREATE TABLE drizzle.\`${name.replaceAll('\\', '\\\\')}\` (id Int32) ENGINE = Memory`);
	await _.db.query(`CREATE TABLE drizzle.other (id Int32) ENGINE = Memory`);

	const catalog = await introspectCatalog(db, 'drizzle');
	expect(catalog.tables.map((it) => it.name)).toStrictEqual([name, 'other']);

	const details = await introspectDetails(db, catalog, [{ name }]);
	expect(details.notFound).toStrictEqual([]);
	expect(details.columns.map((it) => [it.table, it.name])).toStrictEqual([[name, 'id']]);
});

test('the storage table of a materialized view is not in the catalog', async () => {
	await _.db.query(`CREATE TABLE events (id Int32) ENGINE = MergeTree ORDER BY id`);
	await _.db.query(`CREATE MATERIALIZED VIEW events_mv ENGINE = MergeTree ORDER BY id AS SELECT id FROM events`);
	const inner = await _.db.query(
		`SELECT name FROM system.tables WHERE database = 'default' AND startsWith(name, '.inner')`,
	);
	expect(inner).toHaveLength(1);

	const catalog = await introspectCatalog(db);
	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['events', 'events_mv']);
});
