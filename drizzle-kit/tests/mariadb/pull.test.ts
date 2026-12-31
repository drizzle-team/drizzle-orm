import 'dotenv/config';
import { int, mysqlTable, serial, varchar } from 'drizzle-orm/mysql-core';
import * as fs from 'fs';
import { createDDL, interimToDDL } from 'src/dialects/mysql/ddl';
import { ddlDiffDry } from 'src/dialects/mysql/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/mysql/introspect';
import { DB } from 'src/utils';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diffIntrospect, prepareTestDatabase, TestDatabase } from './mocks';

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

if (!fs.existsSync('tests/mariadb/tmp')) {
	fs.mkdirSync('tests/mariadb/tmp', { recursive: true });
}

test('introspect primary keys', async () => {
	const schema = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			name: varchar('name', { length: 255 }),
			age: int('age'),
		}),
	};

	const { ddlAfterPull } = await diffIntrospect(db, schema, 'primary-keys');

	expect(ddlAfterPull.pks.list()).toStrictEqual([{
		entityType: 'pks',
		table: 'users',
		name: 'PRIMARY',
		columns: ['id'],
	}]);
});

test('table created from a pulled check with a backslash rejects the same values', async () => {
	await db.query(
		"create table `users` (`id` int, `name` varchar(100), constraint `name_check` check (`name` <> 'a\\\\b'));",
	);

	const pulled = await fromDatabaseForDrizzle(db, 'drizzle', () => true, () => {}, {
		schema: 'drizzle',
		table: '__drizzle_migrations',
	});
	const { sqlStatements } = await ddlDiffDry(createDDL(), interimToDDL(pulled).ddl, 'push');
	await db.query('drop table `users`;');
	for (const st of sqlStatements) await db.query(st);

	await expect(db.query("insert into `users` (`name`) values ('a\\\\b');")).rejects.toThrowError(/name_check/);
});
