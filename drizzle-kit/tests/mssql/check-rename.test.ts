import { sql } from 'drizzle-orm';
import { check, int, type MsSqlTable, mssqlTable } from 'drizzle-orm/mssql-core';
import { UnsupportedSchemaChangeError } from 'src/cli/cli-error';
import { deltaFormats } from 'src/migrations/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, type TestDatabase } from './mocks';

// SQL Server refuses to rename a column while a check names it. Generate must refuse exactly the renames that the
// server refuses, and the SQL of every allowed rename must run.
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

	const ageCheck = (column: 'age' | 'years') =>
		mssqlTable('users', { id: int(), [column]: int() }, (t) => [check('age_check', sql`${t[column]} > 0`)]);
	const kept = (column: string, text: string, to = column) =>
		mssqlTable('users', { id: int(), [to]: int() }, () => [check('kept_check', sql.raw(text))]);
	const toRenamed = (column: string) => [`dbo.users.${column}->dbo.users.renamed`];
	const ageToYears = ['dbo.users.age->dbo.users.years'];

	const cases: Record<string, { before: MsSqlTable; after: MsSqlTable; renames: string[]; refused?: boolean }> = {
		'a check that follows the column': { before: ageCheck('age'), after: ageCheck('years'), renames: ageToYears },
		'a check on another column': {
			before: mssqlTable('users', { id: int(), age: int() }, (t) => [check('id_check', sql`${t.id} > 0`)]),
			after: mssqlTable('users', { id: int(), years: int() }, (t) => [check('id_check', sql`${t.id} > 0`)]),
			renames: ageToYears,
		},
		'a removal of the check': {
			before: ageCheck('age'),
			after: mssqlTable('users', { id: int(), years: int() }),
			renames: ageToYears,
		},
		'a table rename': {
			before: ageCheck('age'),
			after: mssqlTable('accounts', { id: int(), years: int() }, (t) => [check('age_check', sql`${t.years} > 0`)]),
			renames: ['dbo.users->dbo.accounts', 'dbo.accounts.age->dbo.accounts.years'],
		},
		'an identity change of another column': {
			before: ageCheck('age'),
			after: mssqlTable(
				'users',
				{ id: int().identity(), years: int() },
				(t) => [check('age_check', sql`${t.years} > 0`)],
			),
			renames: ageToYears,
		},
		'an identity change and a removal of the check': {
			before: ageCheck('age'),
			after: mssqlTable('users', { id: int().identity(), years: int() }),
			renames: ageToYears,
		},
		'a kept check that names the column in brackets': {
			before: kept('age', '[age] > 0'),
			after: kept('age', '[age] > 0', 'renamed'),
			renames: toRenamed('age'),
			refused: true,
		},
		'a kept check that names a column that is not ASCII': {
			before: kept('prénom', 'prénom > 0'),
			after: kept('prénom', 'prénom > 0', 'renamed'),
			renames: toRenamed('prénom'),
			refused: true,
		},
		'a kept check that names a column with a dollar sign': {
			before: kept('a$b', 'a$b > 0'),
			after: kept('a$b', 'a$b > 0', 'renamed'),
			renames: toRenamed('a$b'),
			refused: true,
		},
		'a kept check that names a column with a space in double quotes': {
			before: kept('first name', '"first name" > 0'),
			after: kept('first name', '"first name" > 0', 'renamed'),
			renames: toRenamed('first name'),
			refused: true,
		},
		'a kept check that names the column between comments with apostrophes': {
			before: kept('age', "/* it's */ age > 0 /* it's */"),
			after: kept('age', "/* it's */ age > 0 /* it's */", 'renamed'),
			renames: toRenamed('age'),
			refused: true,
		},
	};

	for (const [name, { before, after, renames, refused = false }] of Object.entries(cases)) {
		test(`${refused ? 'generate and the server refuse' : 'generate and the server allow'} a column rename with ${name}`, async () => {
			for (const statement of (await diff({}, { users: before } as never, [])).sqlStatements) {
				await kit.db.query(statement);
			}
			const { sqlStatements, statements, next } = await diff(
				{ users: before } as never,
				{ users: after } as never,
				renames,
			);

			const generateRefuses = (() => {
				try {
					deltaFormats.mssql.statementErrors!(statements, next);
					return false;
				} catch (error) {
					if (error instanceof UnsupportedSchemaChangeError) return true;
					throw error;
				}
			})();
			let failure: { statement: string; message: string } | undefined;
			for (const statement of sqlStatements) {
				try {
					await kit.db.query(statement);
				} catch (error) {
					failure = { statement, message: (error as Error).message };
					break;
				}
			}

			expect(generateRefuses).toBe(refused);
			if (refused) {
				expect(failure?.statement).toMatch(/^EXEC sp_rename '\w+\..+', \[renamed\], 'COLUMN';$/);
				expect(failure?.message).toMatch(/enforced dependencies/);
			} else {
				expect(failure).toBeUndefined();
				expect((await push({ db: kit.db, to: { users: after } as never })).sqlStatements).toStrictEqual([]);
			}
		});
	}

	test('a column rename with an identity change of another column keeps the identity and the check', async () => {
		const { before, after, renames } = cases['an identity change of another column'];
		for (const statement of (await diff({}, { users: before } as never, [])).sqlStatements) {
			await kit.db.query(statement);
		}
		for (
			const statement of (await diff({ users: before } as never, { users: after } as never, renames)).sqlStatements
		) {
			await kit.db.query(statement);
		}

		const columns = await kit.db.query(
			`SELECT name, is_identity FROM sys.columns WHERE object_id = OBJECT_ID('users') ORDER BY name;`,
		);
		expect(columns.map((it) => ({ name: it.name, identity: Boolean(it.is_identity) }))).toStrictEqual([
			{ name: 'id', identity: true },
			{ name: 'years', identity: false },
		]);
		const checks = await kit.db.query(`SELECT name, definition FROM sys.check_constraints;`);
		expect(checks.map((it) => ({ name: it.name, definition: it.definition }))).toStrictEqual([
			{ name: 'age_check', definition: '([users].[years]>(0))' },
		]);
		await kit.db.query(`INSERT INTO [users] ([years]) VALUES (1);`);
		await expect(kit.db.query(`INSERT INTO [users] ([years]) VALUES (0);`)).rejects.toThrow(/CHECK constraint/);
	});
});
