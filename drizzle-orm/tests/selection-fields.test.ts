import { describe, expect, test } from 'vitest';
import { int, mssqlTable, text as mssqlText } from '~/mssql-core';
import { drizzle as mssqlDrizzle } from '~/node-mssql';
import { drizzle as pgDrizzle } from '~/node-postgres';
import { integer, pgTable, text } from '~/pg-core';
import { eq, sql } from '~/sql';

const pgDb = pgDrizzle.mock();
const users = pgTable('users', { id: integer('id').primaryKey(), name: text('name') });

const mssqlDb = mssqlDrizzle.mock();
const mssqlUsers = mssqlTable('users', { id: int('id').primaryKey(), name: mssqlText('name') });

describe('unknown selection fields', () => {
	test('top level', () => {
		expect(() => pgDb.select({ id: users.id, date: new Date() as any }).from(users).toSQL()).toThrowError(
			'Unknown selection field type at "date": Date',
		);
		expect(() => pgDb.select({ id: users.id, value: 1 as any }).from(users).toSQL()).toThrowError(
			'Unknown selection field type at "value": 1',
		);
		expect(() => pgDb.select({ nested: { param: sql.param(1) as any } }).from(users).toSQL()).toThrowError(
			'Unknown selection field type at "nested.param": Param',
		);
	});

	test('in JSON objects', () => {
		expect(() => pgDb.select({ object: sql.jsonObject({ value: 1 as any }) }).from(users).toSQL()).toThrowError(
			'Unknown JSON field type: 1',
		);
		expect(() =>
			pgDb.select({ object: sql.jsonObject({ nested: sql.jsonObject({ table: users as any }) }) }).from(users).toSQL()
		).toThrowError('Unknown JSON field type: PgTable');
	});

	test('in returning', () => {
		expect(() => pgDb.insert(users).values({ id: 1 }).returning({ value: 1 as any })).toThrowError(
			'Unknown selection field type at "value": 1',
		);
	});
});

describe('mssql output with JSON objects', () => {
	const object = sql.jsonObject({
		id: mssqlUsers.id,
		upper: sql<string>`upper(${mssqlUsers.name})`,
		nested: sql.jsonObject({ name: mssqlUsers.name }),
	});

	test('insert', () => {
		const query = mssqlDb.insert(mssqlUsers).output({ id: mssqlUsers.id, object, aliased: object.as('aliased') })
			.values({ id: 1, name: 'a' });

		expect(query.toSQL().sql).toStrictEqual(
			'insert into [users] ([id], [name]) output INSERTED.[id], '
				+ "json_object(N'id': INSERTED.[id], N'upper': upper(INSERTED.[name]), N'nested': json_object(N'name': INSERTED.[name])), "
				+ "json_object(N'id': INSERTED.[id], N'upper': upper(INSERTED.[name]), N'nested': json_object(N'name': INSERTED.[name])) as [aliased] "
				+ 'values (@par0, @par1)',
		);
	});

	test('update', () => {
		const query = mssqlDb.update(mssqlUsers).set({ name: 'b' }).output({
			inserted: { object: sql.jsonObject({ name: mssqlUsers.name }) },
			deleted: { object: sql.jsonObject({ name: mssqlUsers.name }) },
		}).where(eq(mssqlUsers.id, 1));

		expect(query.toSQL().sql).toStrictEqual(
			"update [users] set [name] = @par0 output json_object(N'name': INSERTED.[name]), "
				+ "json_object(N'name': DELETED.[name]) where [users].[id] = @par1",
		);
	});

	test('delete', () => {
		const query = mssqlDb.delete(mssqlUsers).output({ object: sql.jsonObject({ id: mssqlUsers.id }) });

		expect(query.toSQL().sql).toStrictEqual("delete from [users] output json_object(N'id': DELETED.[id])");
	});
});
