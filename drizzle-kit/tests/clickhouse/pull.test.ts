import 'dotenv/config';
import { fromDatabase } from 'src/dialects/clickhouse/introspect';
import { DB } from 'src/utils';
import { prepareTestDatabase, TestDatabase } from 'tests/clickhouse/mocks';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

// @vitest-environment-options {"max-concurrency":1}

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

test('basic introspect test', async () => {
	await db.query(`create table test (id Int32, name String) engine=Memory;`);
	await db.query(`create database if not exists drizzle;`);
	await db.query(`create table drizzle.test (id Int32, name String) engine=Memory;`);
	const introspected = await fromDatabase(db);
	expect(introspected.tables).toStrictEqual([
		{
			entityType: 'tables',
			name: 'test',
		},
	]);
	expect(introspected.columns).toStrictEqual([
		{
			entityType: 'columns',
			table: 'test',
			name: 'id',
			type: 'Int32',
		},
		{
			entityType: 'columns',
			table: 'test',
			name: 'name',
			type: 'String',
		},
	]);
});
