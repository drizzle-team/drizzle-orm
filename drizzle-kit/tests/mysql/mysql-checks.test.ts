import { sql } from 'drizzle-orm';
import { type AnyMySqlColumn, check, int, mysqlTable, serial, varchar } from 'drizzle-orm/mysql-core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, TestDatabase } from './mocks';

// @vitest-environment-options {"max-concurrency":1}
let _: TestDatabase;
let db: TestDatabase['db'];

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

test('create table with check', async (t) => {
	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [
			check('some_check_name', sql`${table.age} > 21`),
		]),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`CREATE TABLE \`users\` (
\t\`id\` serial PRIMARY KEY,
\t\`age\` int,
\tCONSTRAINT \`some_check_name\` CHECK(\`users\`.\`age\` > 21)
);\n`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add check constraint to existing table #1', async (t) => {
	const from = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}),
	};

	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [
			check('some_check_name', sql`${table.age} > 21`),
		]),
	};

	const { sqlStatements: st, next } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER TABLE \`users\` ADD CONSTRAINT \`some_check_name\` CHECK (\`users\`.\`age\` > 21);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add check constraint to existing table #2', async () => {
	const schema1 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values'),
		}),
	};
	const schema2 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values'),
		}, (table) => [check('some_check1', sql`${table.values} < 100`), check('some_check2', sql`'test' < 100`)]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0: string[] = [
		'ALTER TABLE \`test\` ADD CONSTRAINT \`some_check1\` CHECK (\`test\`.\`values\` < 100);',
		`ALTER TABLE \`test\` ADD CONSTRAINT \`some_check2\` CHECK ('test' < 100);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop check constraint in existing table #1', async (t) => {
	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}),
	};

	const from = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [check('some_check_name', sql`${table.age} > 21`)]),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER TABLE \`users\` DROP CONSTRAINT \`some_check_name\`;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop check constraint in existing table #2', async () => {
	const schema1 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values'),
		}, (table) => [
			check('some_check1', sql`${table.values} < 100`),
			check('some_check2', sql`'test' < 100`),
		]),
	};
	const schema2 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values'),
		}),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0: string[] = [
		'ALTER TABLE \`test\` DROP CONSTRAINT \`some_check1\`;',
		`ALTER TABLE \`test\` DROP CONSTRAINT \`some_check2\`;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('rename check constraint', async (t) => {
	const from = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [check('some_check_name', sql`${table.age} > 21`)]),
	};

	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [check('new_check_name', sql`${table.age} > 21`)]),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER TABLE \`users\` DROP CONSTRAINT \`some_check_name\`;`,
		`ALTER TABLE \`users\` ADD CONSTRAINT \`new_check_name\` CHECK (\`users\`.\`age\` > 21);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter check constraint', async (t) => {
	const from = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [check('some_check_name', sql`${table.age} > 21`)]),
	};

	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
		}, (table) => [check('new_check_name', sql`${table.age} > 10`)]),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER TABLE \`users\` DROP CONSTRAINT \`some_check_name\`;`,
		`ALTER TABLE \`users\` ADD CONSTRAINT \`new_check_name\` CHECK (\`users\`.\`age\` > 10);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter multiple check constraints', async (t) => {
	const from = {
		users: mysqlTable(
			'users',
			{
				id: serial('id').primaryKey(),
				age: int('age'),
				name: varchar('name', { length: 255 }),
			},
			(
				table,
			) => [
				check('some_check_name_1', sql`${table.age} > 21`),
				check('some_check_name_2', sql`${table.name} != 'Alex'`),
			],
		),
	};

	const to = {
		users: mysqlTable(
			'users',
			{
				id: serial('id').primaryKey(),
				age: int('age'),
				name: varchar('name', { length: 255 }),
			},
			(
				table,
			) => [
				check('some_check_name_3', sql`${table.age} > 21`),
				check('some_check_name_4', sql`${table.name} != 'Alex'`),
			],
		),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER TABLE \`users\` DROP CONSTRAINT \`some_check_name_1\`;`,
		`ALTER TABLE \`users\` DROP CONSTRAINT \`some_check_name_2\`;`,
		`ALTER TABLE \`users\` ADD CONSTRAINT \`some_check_name_3\` CHECK (\`users\`.\`age\` > 21);`,
		`ALTER TABLE \`users\` ADD CONSTRAINT \`some_check_name_4\` CHECK (\`users\`.\`name\` != \'Alex\');`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create checks with same names', async (t) => {
	const to = {
		users: mysqlTable('users', {
			id: serial('id').primaryKey(),
			age: int('age'),
			name: varchar('name', { length: 255 }),
		}, (table) => [
			check('some_check_name', sql`${table.age} > 21`),
			check('some_check_name', sql`${table.name} != 'Alex'`),
		]),
	};

	await expect(diff({}, to, [])).rejects.toThrowError();
	await expect(push({ db, to })).rejects.toThrowError();
});

// TODO not possible to parse check definition
test.todo('create checks on serail or autoincrement', async (t) => {
	const schema1 = {
		table1: mysqlTable('table1', {
			column1: serial(),
		}, (table) => [
			check('some_check_name1', sql`${table.column1} > 21`),
		]),
	};

	await expect(diff({}, schema1, [])).rejects.toThrowError();
	await expect(push({ db, to: schema1 })).rejects.toThrowError();

	const schema2 = {
		table1: mysqlTable('table1', {
			columnй: int().autoincrement(),
		}, (table) => [
			check('some_check_name2', sql`${table.columnй} > 21`),
		]),
	};

	await expect(diff({}, schema2, [])).rejects.toThrowError();
	await expect(push({ db, to: schema2 })).rejects.toThrowError();
});

test('db has checks. Push with same names', async () => {
	const schema1 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values').default(1),
		}, (table) => [
			check('some_check', sql`${table.values} < 100`),
		]),
	};
	const schema2 = {
		test: mysqlTable('test', {
			id: int('id').primaryKey(),
			values: int('values').default(1),
		}, (table) => [
			check('some_check', sql`some new value`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	expect(st).toStrictEqual([
		'ALTER TABLE `test` DROP CONSTRAINT `some_check`;',
		'ALTER TABLE `test` ADD CONSTRAINT `some_check` CHECK (some new value);',
	]);
	// MySQL returns a rewritten check text on introspection, so push ignores changed check expressions
	expect(pst).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6766
test('generate changed check expression with the same name and a new column', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			id: int('id').primaryKey(),
			amount: int('amount').notNull(),
		}, (table) => [
			check('invoices_amount_check', sql`${table.amount} >= 0`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices', {
			id: int('id').primaryKey(),
			amount: int('amount').notNull(),
			note: varchar('note', { length: 10 }),
		}, (table) => [
			check('invoices_amount_check', sql`${table.amount} > 0`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	expect(st).toStrictEqual([
		'ALTER TABLE `invoices` DROP CONSTRAINT `invoices_amount_check`;',
		'ALTER TABLE `invoices` ADD `note` varchar(10);',
		'ALTER TABLE `invoices` ADD CONSTRAINT `invoices_amount_check` CHECK (`invoices`.`amount` > 0);',
	]);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await expect(db.query('INSERT INTO `invoices` (`id`, `amount`) VALUES (1, 0);', [])).rejects.toThrowError(
		/invoices_amount_check/,
	);
	await db.query("INSERT INTO `invoices` (`id`, `amount`, `note`) VALUES (2, 1, 'ok');", []);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6766
test('generate changed check expression that only removes a backslash', async () => {
	const schema1 = {
		products: mysqlTable('products', {
			code: varchar('code', { length: 10 }),
		}, (table) => [
			check('code_check', sql`${table.code} not like '100\\%'`),
		]),
	};
	const schema2 = {
		products: mysqlTable('products', {
			code: varchar('code', { length: 10 }),
		}, (table) => [
			check('code_check', sql`${table.code} not like '100%'`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	expect(st).toStrictEqual([
		'ALTER TABLE `products` DROP CONSTRAINT `code_check`;',
		"ALTER TABLE `products` ADD CONSTRAINT `code_check` CHECK (`products`.`code` not like '100%');",
	]);

	await push({ db, to: schema1 });
	await db.query("INSERT INTO `products` (`code`) VALUES ('1001');", []);
	await db.query('DELETE FROM `products`;', []);
	for (const it of st) await db.query(it, []);

	await expect(db.query("INSERT INTO `products` (`code`) VALUES ('1001');", [])).rejects.toThrowError(/code_check/);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6766
test('rename table with check', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			amount: int('amount'),
		}, (table) => [
			check('amount_check', sql`${table.amount} >= 0`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			amount: int('amount'),
		}, (table) => [
			check('amount_check', sql`${table.amount} >= 0`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	expect(st).toStrictEqual(['RENAME TABLE `invoices` TO `invoices2`;']);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6766
test('rename table and change check expression', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			amount: int('amount'),
		}, (table) => [
			check('amount_check', sql`${table.amount} >= 0`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			amount: int('amount'),
		}, (table) => [
			check('amount_check', sql`${table.amount} > 0`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	expect(st).toStrictEqual([
		'RENAME TABLE `invoices` TO `invoices2`;',
		'ALTER TABLE `invoices2` DROP CONSTRAINT `amount_check`;',
		'ALTER TABLE `invoices2` ADD CONSTRAINT `amount_check` CHECK (`invoices2`.`amount` > 0);',
	]);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await expect(db.query('INSERT INTO `invoices2` (`amount`) VALUES (0);', [])).rejects.toThrowError(/amount_check/);
});

test('rename table with a check that has the table name in a string literal', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> 'it\\'s \`invoices\`.'`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> 'it\\'s \`invoices\`.'`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	expect(st).toStrictEqual(['RENAME TABLE `invoices` TO `invoices2`;']);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await expect(db.query("INSERT INTO `invoices2` (`name`) VALUES ('it\\'s `invoices`.');", [])).rejects
		.toThrowError(/name_check/);
});

test('rename table and change the table name in a string literal of a check', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> 'literal \`invoices\`.'`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> 'literal \`invoices2\`.'`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await db.query("INSERT INTO `invoices2` (`name`) VALUES ('literal `invoices`.');", []);
	await expect(db.query("INSERT INTO `invoices2` (`name`) VALUES ('literal `invoices2`.');", [])).rejects
		.toThrowError(/name_check/);
});

test('rename table with a check that has a quote in a double-quoted string', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			id: int('id'),
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> "it's" and ${table.id} <> 5 and ${table.name} <> 'z'`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			id: int('id'),
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> "it's" and ${table.id} <> 5 and ${table.name} <> 'z'`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	expect(st).toStrictEqual(['RENAME TABLE `invoices` TO `invoices2`;']);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await expect(db.query("INSERT INTO `invoices2` (`id`, `name`) VALUES (1, 'it''s');", [])).rejects
		.toThrowError(/name_check/);
});

test('rename table and change the table name in a double-quoted string of a check', async () => {
	const schema1 = {
		invoices: mysqlTable('invoices', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> "x \`invoices\`."`),
		]),
	};
	const schema2 = {
		invoices: mysqlTable('invoices2', {
			name: varchar('name', { length: 100 }),
		}, (table) => [
			check('name_check', sql`${table.name} <> "x \`invoices2\`."`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, ['invoices->invoices2']);

	await push({ db, to: schema1 });
	for (const it of st) await db.query(it, []);

	await db.query("INSERT INTO `invoices2` (`name`) VALUES ('x `invoices`.');", []);
	await expect(db.query("INSERT INTO `invoices2` (`name`) VALUES ('x `invoices2`.');", [])).rejects
		.toThrowError(/name_check/);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6533
test.each([
	{ name: 'renamed check', checkName: 'balances_total_check' },
	{ name: 'check that keeps its name', checkName: 'balances_amount_check' },
])('rename column used by a check: $name', async ({ checkName }) => {
	const schema1 = {
		balances: mysqlTable('balances', {
			id: int('id').primaryKey(),
			amount: int('amount').notNull(),
		}, (table) => [check('balances_amount_check', sql`${table.amount} >= 0`)]),
	};
	const schema2 = {
		balances: mysqlTable('balances', {
			id: int('id').primaryKey(),
			total: int('total').notNull(),
		}, (table) => [check(checkName, sql`${table.total} >= 0`)]),
	};

	const renames = ['balances.amount->balances.total'];
	const { sqlStatements: st } = await diff(schema1, schema2, renames);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2, renames });

	const st0: string[] = [
		'ALTER TABLE `balances` DROP CONSTRAINT `balances_amount_check`;',
		'ALTER TABLE `balances` RENAME COLUMN `amount` TO `total`;',
		`ALTER TABLE \`balances\` ADD CONSTRAINT \`${checkName}\` CHECK (\`balances\`.\`total\` >= 0);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);

	await expect(db.query('INSERT INTO `balances` (`id`, `total`) VALUES (1, -1);')).rejects.toThrowError(checkName);
});

test('rename table and two columns used by one check', async () => {
	const schema1 = {
		ranges: mysqlTable('ranges', {
			id: int('id').primaryKey(),
			low: int('low'),
			high: int('high'),
		}, (table) => [check('ranges_check', sql`${table.low} < ${table.high}`)]),
	};
	const schema2 = {
		ranges: mysqlTable('intervals', {
			id: int('id').primaryKey(),
			start: int('start'),
			end: int('end'),
		}, (table) => [check('ranges_check', sql`${table.start} < ${table.end}`)]),
	};

	const renames = ['ranges->intervals', 'intervals.low->intervals.start', 'intervals.high->intervals.end'];
	const { sqlStatements: st } = await diff(schema1, schema2, renames);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2, renames });

	const st0: string[] = [
		'RENAME TABLE `ranges` TO `intervals`;',
		'ALTER TABLE `intervals` DROP CONSTRAINT `ranges_check`;',
		'ALTER TABLE `intervals` RENAME COLUMN `low` TO `start`;',
		'ALTER TABLE `intervals` RENAME COLUMN `high` TO `end`;',
		'ALTER TABLE `intervals` ADD CONSTRAINT `ranges_check` CHECK (`intervals`.`start` < `intervals`.`end`);',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.each([
	{
		name: 'quoted',
		value1: (column: AnyMySqlColumn) => sql`${column} > 0`,
		value2: (column: AnyMySqlColumn) => sql`${column} > 0`,
		create: 'ALTER TABLE `t` ADD CONSTRAINT `c1` CHECK (`t`.`breite` > 0);',
	},
	{
		name: 'bare',
		value1: () => sql`größe > 0`,
		value2: () => sql`breite > 0`,
		create: 'ALTER TABLE `t` ADD CONSTRAINT `c1` CHECK (breite > 0);',
	},
])('rename non-ASCII column used by a check: $name identifier', async ({ value1, value2, create }) => {
	const schema1 = {
		t: mysqlTable('t', { id: int('id').primaryKey(), size: int('größe') }, (table) => [
			check('c1', value1(table.size)),
		]),
	};
	const schema2 = {
		t: mysqlTable('t', { id: int('id').primaryKey(), size: int('breite') }, (table) => [
			check('c1', value2(table.size)),
		]),
	};

	const renames = ['t.größe->t.breite'];
	const { sqlStatements: st } = await diff(schema1, schema2, renames);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2, renames });

	const st0: string[] = [
		'ALTER TABLE `t` DROP CONSTRAINT `c1`;',
		'ALTER TABLE `t` RENAME COLUMN `größe` TO `breite`;',
		create,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);

	await expect(db.query('INSERT INTO `t` (`id`, `breite`) VALUES (1, -1);')).rejects.toThrowError('c1');
});
