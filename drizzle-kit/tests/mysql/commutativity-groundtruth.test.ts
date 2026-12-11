// Verifies the mysql footprint rules against a real MySQL server. A pair of branches commutes when the server runs
// their SQL in both orders and both orders end at the same schema. The tests run every cell of
// `mysql-commutativity-matrix.json` and a set of cells for name scopes and column references. A cell where the
// rules and the server disagree must be in `knownExceptions`. The merge of every merge pair with `merged` also runs on
// the server, and the database must then match the merged schema.

import { type Connection, createConnection } from 'mysql2/promise';
import { findConflict } from 'src/commutativity/engine';
import { fromJson } from 'src/dialects/mysql/convertor';
import { interimToDDL } from 'src/dialects/mysql/ddl';
import { ddlDiffDry } from 'src/dialects/mysql/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/mysql/introspect';
import type { JsonStatement } from 'src/dialects/mysql/statements';
import { deltaFormats } from 'src/migrations/registry';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
	check,
	col,
	fk,
	footprintsOfStatements,
	idx,
	type NeededObject,
	rows,
	table,
	view,
} from './commutativity-catalog';
import { marker, rows as mergeRows, runs } from './merge-pairs';
import { forkFlow, schemaFile } from './migration-flow';
import matrixData from './mysql-commutativity-matrix.json';

// A DDL statement in MySQL commits at once, so a cell cannot roll back. Each worker owns a database and drops and
// creates it before every run. The names have their own prefix, because the other mysql test files drop and create
// the database `drizzle` on the same server. The prefix holds the process id, so two runs of this file at the same
// time do not drop the databases of each other.
// `MYSQL_GROUND_TRUTH_CELLS="a x b,c x d"` checks only the named matrix cells, so a triage needs no full run.

type Outcome = { ok: true; schema: string } | { ok: false; error: string };
type Worker = { database: string; connection: Connection };

const workerCount = 6;
const databasePrefix = `kit_groundtruth_${process.pid}_`;
const databases = [...Array(workerCount).keys()].map((index) => `${databasePrefix}w${index}`);
const workers: Worker[] = [];

// The objects that the SQL of a catalog row needs, in the order of creation. The foreign key comes before the index
// and the primary key, so that MySQL creates the index `fk` for it, which `drop_constraint:fk_index` drops.
const baseObjects: Record<NeededObject, string[]> = {
	table: ['CREATE TABLE `t` (`id` varchar(255));'],
	column: ['ALTER TABLE `t` ADD `c1` varchar(255);'],
	referencedTable: ['CREATE TABLE `t2` (`c2` varchar(255) PRIMARY KEY);'],
	fk: ['ALTER TABLE `t` ADD CONSTRAINT `fk` FOREIGN KEY (`c1`) REFERENCES `t2`(`c2`);'],
	index: ['CREATE INDEX `ix` ON `t` (`c1`);'],
	pk: ['ALTER TABLE `t` ADD PRIMARY KEY (`c1`);'],
	check: ["ALTER TABLE `t` ADD CONSTRAINT `ck` CHECK (`c1` <> '');"],
	view: ['CREATE VIEW `vw` AS select `c1` from `t`;'],
};

const catalog = rows();
const sqlOf = (type: string) => fromJson([catalog[type]!.statement]).sqlStatements;
const baseFor = (...types: string[]) =>
	(Object.keys(baseObjects) as NeededObject[])
		.filter((object) => types.some((type) => catalog[type]!.needs.includes(object)))
		.flatMap((object) => baseObjects[object]);

const reset = async ({ database, connection }: Worker) => {
	await connection.query(`DROP DATABASE IF EXISTS \`${database}\`;`);
	await connection.query(`CREATE DATABASE \`${database}\`;`);
	await connection.query(`USE \`${database}\`;`);
};

// Describes the schema of the worker database as sorted text, so that the two orders can be compared. Column
// order is left out, because two branches that add columns in a different order hold the same schema. The columns
// of a view are left out too: MySQL stores them when the view is created, so a later NOT NULL on the table column
// does not reach them, and the drizzle state of a view has no columns.
const fingerprint = async ({ connection }: Worker): Promise<string> => {
	const queries = [
		'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()',
		`SELECT c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.EXTRA,
				c.GENERATION_EXPRESSION
			FROM information_schema.COLUMNS c
			JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
			WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'`,
		`SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, EXPRESSION
			FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()`,
		`SELECT TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE
			FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()`,
		'SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()',
		`SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
			FROM information_schema.KEY_COLUMN_USAGE
			WHERE CONSTRAINT_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
		'SELECT TABLE_NAME, VIEW_DEFINITION, SECURITY_TYPE, CHECK_OPTION FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()',
	];
	const facts: string[] = [];
	for (const sql of queries) {
		const [result] = await connection.query(sql);
		facts.push(JSON.stringify((result as object[]).map((it) => JSON.stringify(it)).sort()));
	}
	return facts.join('\n');
};

const run = async (worker: Worker, sql: string[]): Promise<Outcome> => {
	await reset(worker);
	try {
		for (const statement of sql) await worker.connection.query(statement);
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
	return { ok: true, schema: await fingerprint(worker) };
};

const commutes = (a: Outcome, b: Outcome) => a.ok && b.ok && a.schema === b.schema;

const describeOrders = (ab: Outcome, ba: Outcome) =>
	!ab.ok
		? `the first order fails: ${ab.error}`
		: !ba.ok
		? `the second order fails: ${ba.error}`
		: ab.schema !== ba.schema
		? 'both orders run to different schemas'
		: 'both orders run to the same schema';

const viewAfterRecreate = 'MySQL does not check the views of a column on DROP COLUMN, and the recreate adds the column '
	+ 'again with the same name, so the view works in both orders; the rules report a conflict because the recreate '
	+ 'writes the name of the column (n|col|t.c1) that the view reads, and an index on the column needs that conflict';
// The mismatches that the matrix test accepts. Keys are `row x column` in matrix order.
const knownExceptions: Record<string, string> = {
	'recreate_column x create_view': viewAfterRecreate,
	'recreate_column x create_view:replace': viewAfterRecreate,
	'recreate_column x alter_view': viewAfterRecreate,
	'recreate_column:plain x create_view': viewAfterRecreate,
	'recreate_column:plain x create_view:replace': viewAfterRecreate,
	'recreate_column:plain x alter_view': viewAfterRecreate,
	'recreate_column:plain x recreate_column:plain': 'both orders end at the same schema, but the second run drops the '
		+ 'column and adds it again, so it resets the values that were written after the first run; the cell compares '
		+ 'only the schema',
	'alter_column x drop_pk': 'the catalog row changes a nullable column, but the base of this cell has a primary key on '
		+ 'the column, so MySQL keeps it NOT NULL while the key exists; a diff from that base writes NOT NULL in the '
		+ 'MODIFY COLUMN, and both orders then end at the same schema',
};

const selectedCells = process.env.MYSQL_GROUND_TRUTH_CELLS
	?.split(',')
	.map((it) => it.trim().split(' x '))
	.filter((it): it is [string, string] => it.length === 2);

// Statements for the cells of name scopes. Every cell runs on `scopeBase`.
const scopeBase = [
	'CREATE TABLE `p` (`id` varchar(255) PRIMARY KEY);',
	'CREATE TABLE `t` (`id` varchar(255), `c1` varchar(255) NOT NULL, `lower` varchar(255));',
	'CREATE TABLE `t2` (`id` varchar(255), `c1` varchar(255) NOT NULL);',
	'CREATE INDEX `ix_pair` ON `t` (`id`, `c1`);',
];
const createIndex = (tableName: string, name = 'same', columns = ['c1']): JsonStatement => ({
	type: 'create_index',
	index: idx(tableName, name, columns),
});
const createFk = (tableName: string, name = 'same'): JsonStatement => ({
	type: 'create_fk',
	fk: fk(tableName, name, ['id'], 'p', ['id']),
});
const createCheck = (tableName: string): JsonStatement => ({
	type: 'create_check',
	check: check(tableName, 'same', "`c1` <> ''"),
	columns: ['c1'],
});
const createView: JsonStatement = {
	type: 'create_view',
	view: view('same', 'select `id` from `p`'),
	replace: false,
	dependencies: { tables: ['p'], views: [], columns: [{ table: 'p', name: 'id' }] },
};
const createTable: JsonStatement = { type: 'create_table', table: table('same', [col('same', 'id')]) };
const alterIdToInt: JsonStatement = {
	type: 'alter_column',
	column: col('t2', 'id', { type: 'int' }),
	diff: {
		table: 't2',
		name: 'id',
		type: { from: 'varchar(255)', to: 'int' },
		$left: col('t2', 'id'),
		$right: col('t2', 'id', { type: 'int' }),
	} as never,
	isPK: false,
	wasPK: false,
	origin: { table: 't2', column: 'id' },
};
const functionNames = 'the rules read every name in the text of the expression as a column of the table, '
	+ 'the function name `lower` too, so a rename of the column `lower` gives a conflict that the server does not have';
const renameLower: JsonStatement = { type: 'rename_column', table: 't', from: 'lower', to: 'lower_new' };

// `conflict` is the answer of the server. `knownLimit` gives the reason when the rules answer the other way.
const scopeCells: { name: string; a: JsonStatement; b: JsonStatement; conflict: boolean; knownLimit?: string }[] = [
	{
		name: 'two indexes with one name on one table',
		a: createIndex('t'),
		b: createIndex('t', 'same', ['id']),
		conflict: true,
	},
	{ name: 'two indexes with one name on two tables', a: createIndex('t'), b: createIndex('t2'), conflict: false },
	{ name: 'two foreign keys with one name on two tables', a: createFk('t'), b: createFk('t2'), conflict: true },
	{
		name: 'two check constraints with one name on two tables',
		a: createCheck('t'),
		b: createCheck('t2'),
		conflict: true,
	},
	{
		name: 'a foreign key and a check constraint with one name on one table',
		a: createFk('t'),
		b: createCheck('t'),
		conflict: false,
	},
	{
		name: 'a foreign key and a check constraint with one name on two tables',
		a: createFk('t'),
		b: createCheck('t2'),
		conflict: false,
	},
	{
		name: 'an index and a foreign key with one name on one table',
		a: createIndex('t2'),
		b: createFk('t2'),
		conflict: true,
	},
	{
		name: 'a type change of a column and a new foreign key on it',
		a: alterIdToInt,
		b: createFk('t2'),
		conflict: true,
	},
	{ name: 'a table and a view with one name', a: createTable, b: createView, conflict: true },
	{
		name: 'a foreign key on the first column of an index and a drop of that index',
		a: createFk('t', 'fk_id'),
		b: { type: 'drop_index', index: idx('t', 'ix_pair', ['id', 'c1']) },
		conflict: true,
	},
	{
		name: 'two tables whose names differ only in case',
		a: { type: 'create_table', table: table('Same', [col('Same', 'id')]) },
		b: createTable,
		conflict: false,
		knownLimit: 'the server runs with lower_case_table_names = 0 and keeps both tables; the rules report the '
			+ 'conflict, because a server with lower_case_table_names = 1 or 2 compares table names without case',
	},
	{
		name: 'a column rename and a new index whose expression names the column in another case',
		a: { type: 'rename_column', table: 't', from: 'c1', to: 'c1_new' },
		b: {
			type: 'create_index',
			index: { ...idx('t', 'ix_expr', []), columns: [{ value: '(lower(C1))', isExpression: true }] },
		},
		conflict: true,
	},
	{
		name: 'a generated column that calls a function with the name of a column, and a rename of that column',
		a: {
			type: 'add_column',
			column: col('t', 'c_gen', { generated: { type: 'stored', as: 'lower(`c1`)' } }),
			isPK: false,
		},
		b: renameLower,
		conflict: false,
		knownLimit: functionNames,
	},
	{
		name: 'an index expression that calls a function with the name of a column, and a rename of that column',
		a: {
			type: 'create_index',
			index: { ...idx('t', 'ix_expr', []), columns: [{ value: '(lower(`c1`))', isExpression: true }] },
		},
		b: renameLower,
		conflict: false,
		knownLimit: functionNames,
	},
];

describe.skipIf(!process.env.MYSQL_CONNECTION_STRING)('mysql commutativity ground truth', () => {
	beforeAll(async () => {
		// The connection names no database, so it works while another test file recreates `drizzle`.
		const url = new URL(process.env.MYSQL_CONNECTION_STRING!);
		url.pathname = '/';
		for (const database of databases) {
			const connection = await createConnection(url.toString());
			workers.push({ database, connection });
			await reset(workers.at(-1)!);
		}
	});

	afterAll(async () => {
		const [admin] = workers;
		if (!admin) return;
		for (const { database } of workers) await admin.connection.query(`DROP DATABASE IF EXISTS \`${database}\`;`);
		const [left] = await admin.connection.query(
			'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (?)',
			[databases],
		);
		for (const { connection } of workers) await connection.end();
		expect(left, 'databases that the ground truth run left behind').toEqual([]);
	});

	test('every matrix statement runs alone on its base', async () => {
		const failed: string[] = [];
		for (const type of matrixData.types) {
			const result = await run(workers[0]!, [...baseFor(type), ...sqlOf(type)]);
			if (!result.ok) failed.push(`${type}: ${result.error}`);
		}
		expect(failed).toEqual([]);
	}, 120_000);

	test('the rules agree with a real server on every possible matrix cell', async () => {
		const { types, matrix, impossible } = matrixData;
		const isSet = (grid: string[], i: number, j: number) => grid[i]![j] === '1';
		const selected = selectedCells && new Set(selectedCells.flatMap(([a, b]) => [`${a} x ${b}`, `${b} x ${a}`]));
		const cells: [number, number][] = [];
		for (let i = 0; i < types.length; i++) {
			for (let j = i; j < types.length; j++) {
				if (isSet(impossible, i, j) || isSet(impossible, j, i)) continue;
				if (selected && !selected.has(`${types[i]} x ${types[j]}`)) continue;
				cells.push([i, j]);
			}
		}

		let cursor = 0;
		const found = await Promise.all(workers.map(async (worker) => {
			const mismatches: Record<string, string> = {};
			while (cursor < cells.length) {
				const [i, j] = cells[cursor++]!;
				const [a, b] = [types[i]!, types[j]!];
				const base = baseFor(a, b);
				const ab = await run(worker, [...base, ...sqlOf(a), ...sqlOf(b)]);
				const ba = await run(worker, [...base, ...sqlOf(b), ...sqlOf(a)]);
				const rulesCommute = !isSet(matrix, i, j) && !isSet(matrix, j, i);
				if (rulesCommute === commutes(ab, ba)) continue;
				// A cell is a real disagreement only when both statements run alone on the base. Otherwise no fork
				// point holds the objects that the pair needs.
				if (!(await run(worker, [...base, ...sqlOf(a)])).ok || !(await run(worker, [...base, ...sqlOf(b)])).ok) {
					continue;
				}
				mismatches[`${a} x ${b}`] = `rules say ${rulesCommute ? 'commute' : 'conflict'}, the server: ${
					describeOrders(ab, ba)
				}`;
			}
			return mismatches;
		}));

		const mismatches: Record<string, string> = Object.assign({}, ...found);
		const unexpected = Object.entries(mismatches)
			.filter(([cell]) => !knownExceptions[cell])
			.map(([cell, why]) => `${cell}: ${why}`);
		expect(unexpected, 'cells where the server and the rules disagree').toEqual([]);
		const checked = new Set(cells.map(([i, j]) => `${types[i]} x ${types[j]}`));
		const stale = Object.keys(knownExceptions).filter((cell) => checked.has(cell) && !mismatches[cell]);
		expect(stale, 'known exceptions that the server and the rules now agree on').toEqual([]);
	}, 1_800_000);

	test('the rules agree with a real server on name scopes and column references', async () => {
		const worker = workers[0]!;
		for (const { name, a, b, conflict, knownLimit } of scopeCells) {
			const [sqlA, sqlB] = [fromJson([a]).sqlStatements, fromJson([b]).sqlStatements];
			expect((await run(worker, [...scopeBase, ...sqlA])).ok, `${name}: the first statement runs alone`).toBe(true);
			expect((await run(worker, [...scopeBase, ...sqlB])).ok, `${name}: the second statement runs alone`).toBe(true);
			const ab = await run(worker, [...scopeBase, ...sqlA, ...sqlB]);
			const ba = await run(worker, [...scopeBase, ...sqlB, ...sqlA]);
			expect(!commutes(ab, ba), `${name}: the server finds a conflict (${describeOrders(ab, ba)})`).toBe(conflict);
			const rules = !!findConflict(footprintsOfStatements([a]), footprintsOfStatements([b]));
			expect(rules, `${name}: the rules find a conflict`).toBe(knownLimit ? !conflict : conflict);
		}
	}, 300_000);

	// Runs every migration of the folder in the order of the folder names, as migrate does, then compares the
	// database with the schema the way push does. An empty list of statements means that they match.
	test.each(runs(mergeRows.filter((it) => it.merged)))(
		'$name: the merge applies to a real server, with branch $first as the first parent',
		async (row) => {
			const worker = workers[0]!;
			const { flow } = await forkFlow(row);
			const merged = `${row.merged}\n${marker}`;
			await flow.generate('main', merged);

			await reset(worker);
			for (const folder of flow.folders('main')) {
				for (const statement of flow.sql('main', folder).split('--> statement-breakpoint')) {
					if (statement.trim()) await worker.connection.query(statement);
				}
			}

			const db = { query: async (sql: string) => (await worker.connection.query(sql))[0] as any[] };
			const migrations = { table: '__drizzle_migrations', schema: '' };
			const { ddl: database } = interimToDDL(
				await fromDatabaseForDrizzle(db, worker.database, () => true, () => {}, migrations),
				'pull',
			);
			const { ddl: schema, metadata } = await deltaFormats.mysql.loadSchema([schemaFile(merged)]);
			const { sqlStatements } = await ddlDiffDry(database, schema!, 'push', metadata);
			expect(sqlStatements).toStrictEqual([]);
		},
		60_000,
	);
});
