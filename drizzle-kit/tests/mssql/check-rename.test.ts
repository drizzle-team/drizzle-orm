import { sql } from 'drizzle-orm';
import { check, int, mssqlTable } from 'drizzle-orm/mssql-core';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, type TestDatabase } from './mocks';

// SQL Server refuses to rename a column that an existing check names, so generate refuses only that rename.
describe.skipIf(!process.env.MSSQL_CONNECTION_STRING)('a column rename on a table with a check', () => {
	let kit: TestDatabase;

	beforeAll(async () => {
		kit = await prepareTestDatabase();
	});
	afterAll(async () => {
		await kit.close();
	});
	beforeEach(async () => {
		await kit.clear();
	});

	const renames = ['dbo.users.age->dbo.users.years'];

	const migrate = async (before: Record<string, unknown>, after: Record<string, unknown>) => {
		for (const statement of (await diff({}, before as never, [])).sqlStatements) await kit.db.query(statement);
		const { sqlStatements } = await diff(before as never, after as never, renames);
		for (const statement of sqlStatements) await kit.db.query(statement);
		return sqlStatements;
	};

	const checkDefinitions = async () =>
		(await kit.db.query(`SELECT name, definition FROM sys.check_constraints ORDER BY name;`)).map((it) => ({
			name: it.name,
			definition: it.definition,
		}));

	test('a check that names the column is dropped and added again', async () => {
		const before = {
			users: mssqlTable('users', { id: int(), age: int() }, (t) => [check('age_check', sql`${t.age} > 0`)]),
		};
		const after = {
			users: mssqlTable('users', { id: int(), years: int() }, (t) => [check('age_check', sql`${t.years} > 0`)]),
		};

		await migrate(before, after);

		expect(await checkDefinitions()).toStrictEqual([{ name: 'age_check', definition: '([users].[years]>(0))' }]);
		expect((await push({ db: kit.db, to: after as never })).sqlStatements).toStrictEqual([]);
	});

	test('a check on another column stays', async () => {
		const users = (column: 'age' | 'years') =>
			mssqlTable('users', { id: int(), [column]: int() }, (t) => [check('id_check', sql`${t.id} > 0`)]);

		const sqlStatements = await migrate({ users: users('age') }, { users: users('years') });

		expect(sqlStatements).toStrictEqual([`EXEC sp_rename 'users.age', [years], 'COLUMN';`]);
		expect(await checkDefinitions()).toStrictEqual([{ name: 'id_check', definition: '([users].[id]>(0))' }]);
		expect((await push({ db: kit.db, to: { users: users('years') } as never })).sqlStatements).toStrictEqual([]);
	});

	test('the server refuses the rename while a kept check names the column', async () => {
		const users = (column: 'age' | 'years') =>
			mssqlTable('users', { id: int(), [column]: int() }, () => [check('age_check', sql`[age] > 0`)]);

		await expect(migrate({ users: users('age') }, { users: users('years') })).rejects.toThrow(
			/enforced dependencies/,
		);
	});
});
