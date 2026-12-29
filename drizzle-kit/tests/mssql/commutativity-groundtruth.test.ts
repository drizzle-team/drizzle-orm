// Verifies the mssql footprint rules against a real SQL Server. A pair of branches commutes when the server runs
// their SQL in both orders and both orders end at the same schema. The tests run every cell of
// `mssql-commutativity-matrix.json`, a set of cells for name scopes and column references, and changes from the real
// diff. A matrix cell where the rules and the server disagree must be in `knownExceptions`. The merge of every merge
// pair with `merged` also runs on the server, and the database must then match the merged schema.
// `MSSQL_GROUND_TRUTH_CELLS="a x b,c x d"` checks only the named matrix cells, so a triage needs no full run.

import { sql } from 'drizzle-orm';
import { check as checkBuilder, int, mssqlSchema } from 'drizzle-orm/mssql-core';
import mssql from 'mssql';
import { findConflict } from 'src/commutativity/engine';
import { footprintsOf } from 'src/dialects/mssql/commutativity';
import { fromJson } from 'src/dialects/mssql/convertor';
import { interimToDDL } from 'src/dialects/mssql/ddl';
import { ddlDiffDry } from 'src/dialects/mssql/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/mssql/introspect';
import type { JsonStatement } from 'src/dialects/mssql/statements';
import { prepareEntityFilter } from 'src/dialects/pull-utils';
import { deltaFormats } from 'src/migrations/registry';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
	check,
	col,
	columnDefault,
	fk,
	footprintsOfStatements,
	idx,
	type NeededObject,
	pk,
	rows,
	table,
	unique,
	view,
} from './commutativity-catalog';
import { forkFlow, marker, rows as mergeRows, runs } from './merge-pairs';
import { schemaFile } from './migration-flow';
import { diff, prepareTestDatabase, type TestDatabase } from './mocks';
import matrixData from './mssql-commutativity-matrix.json';

type Outcome = { ok: true; schema: string } | { ok: false; error: string };

const catalog = rows();
const sqlOf = (type: string) => fromJson([catalog[type]!.statement]).sqlStatements;

// The objects that the SQL of a catalog row needs, in the order of creation. Every constraint has a name, because
// the server gives an unnamed constraint a random suffix, and the two orders would then differ.
const baseObjects: Record<NeededObject, string[]> = {
	schema: ['CREATE SCHEMA [s];'],
	targetSchema: ['CREATE SCHEMA [s2];'],
	table: ['CREATE TABLE [s].[t] ([id] int NOT NULL);'],
	column: ['ALTER TABLE [s].[t] ADD [c1] int;'],
	notNullColumn: ['ALTER TABLE [s].[t] ALTER COLUMN [c1] int NOT NULL;'],
	referencedTable: ['CREATE TABLE [s].[t2] ([c2] int NOT NULL CONSTRAINT [t2_pk] PRIMARY KEY);'],
	index: ['CREATE INDEX [ix] ON [s].[t] ([c1]);'],
	pk: ['ALTER TABLE [s].[t] ADD CONSTRAINT [pk] PRIMARY KEY ([c1]);'],
	fk: ['ALTER TABLE [s].[t] ADD CONSTRAINT [fk] FOREIGN KEY ([c1]) REFERENCES [s].[t2]([c2]);'],
	unique: ['ALTER TABLE [s].[t] ADD CONSTRAINT [uq] UNIQUE ([c1]);'],
	check: ['ALTER TABLE [s].[t] ADD CONSTRAINT [ck] CHECK ([c1] > 0);'],
	default: ['ALTER TABLE [s].[t] ADD CONSTRAINT [df] DEFAULT ((0)) FOR [c1];'],
	view: ['CREATE VIEW [s].[vw] AS select [c1] from [s].[t];'],
};

const baseFor = (...types: string[]) =>
	(Object.keys(baseObjects) as NeededObject[])
		.filter((object) => types.some((type) => catalog[type]!.needs.includes(object)))
		.flatMap((object) => baseObjects[object]);

// The schema of the test objects as sorted text, in one request. Each kind of object is one JSON column, so no
// text joins catalog names of different collations. The columns of a view are left out, because the server stores
// them when the view is created and does not update them after a change of the table.
const fingerprintSql = `SELECT
	(SELECT s.name FROM sys.schemas s WHERE s.schema_id > 4 AND s.schema_id < 16384 FOR JSON PATH) AS schemas,
	(SELECT SCHEMA_NAME(o.schema_id) AS s, o.name, o.type, OBJECT_NAME(o.parent_object_id) AS parent
		FROM sys.objects o WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'PK', 'F', 'UQ', 'C', 'D')
		FOR JSON PATH) AS objects,
	(SELECT SCHEMA_NAME(t.schema_id) AS s, t.name AS t, c.name, TYPE_NAME(c.user_type_id) AS type, c.max_length,
		c.precision, c.scale, c.is_nullable, c.is_identity, cc.definition, cc.is_persisted
		FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id
		LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
		FOR JSON PATH) AS columns,
	(SELECT SCHEMA_NAME(t.schema_id) AS s, t.name AS t, i.name, i.type, i.is_unique, i.is_primary_key,
		i.is_unique_constraint, i.filter_definition,
		(SELECT STRING_AGG(COL_NAME(ic.object_id, ic.column_id), ',') WITHIN GROUP (ORDER BY ic.key_ordinal)
			FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id) AS columns
		FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id WHERE i.type > 0
		FOR JSON PATH) AS indexes,
	(SELECT SCHEMA_NAME(c.schema_id) AS s, c.name, c.definition FROM sys.check_constraints c FOR JSON PATH) AS checks,
	(SELECT SCHEMA_NAME(d.schema_id) AS s, d.name, COL_NAME(d.parent_object_id, d.parent_column_id) AS c, d.definition
		FROM sys.default_constraints d FOR JSON PATH) AS defaults,
	(SELECT SCHEMA_NAME(f.schema_id) AS s, f.name, OBJECT_SCHEMA_NAME(f.referenced_object_id) AS target_s,
		OBJECT_NAME(f.referenced_object_id) AS target, f.delete_referential_action, f.update_referential_action,
		(SELECT STRING_AGG(CONCAT(COL_NAME(fc.parent_object_id, fc.parent_column_id), '>',
			COL_NAME(fc.referenced_object_id, fc.referenced_column_id)), ',') WITHIN GROUP (ORDER BY fc.constraint_column_id)
			FROM sys.foreign_key_columns fc WHERE fc.constraint_object_id = f.object_id) AS columns
		FROM sys.foreign_keys f FOR JSON PATH) AS fks,
	(SELECT SCHEMA_NAME(v.schema_id) AS s, v.name, v.with_check_option, m.is_schema_bound, m.definition
		FROM sys.views v JOIN sys.sql_modules m ON m.object_id = v.object_id FOR JSON PATH) AS views`;

let database: TestDatabase;
let transaction: mssql.Transaction;

// Gives the numbers and texts of every error of a failed batch. The last error of a DDL statement is often only
// "Could not create constraint or index. See previous errors."
const query = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
	try {
		return (await new mssql.Request(transaction).query(sql)).recordset as T[];
	} catch (e) {
		const error = e as { number?: number; message: string; precedingErrors?: { number: number; message: string }[] };
		const all = [...(error.precedingErrors ?? []), error];
		throw new Error(all.map((it) => `${it.number}: ${it.message}`).join(' / '));
	}
};

const fingerprint = async () => {
	const [kinds] = await query<Record<string, string | null>>(fingerprintSql);
	return JSON.stringify(
		Object.entries(kinds!).map(([kind, json]) => [
			kind,
			(JSON.parse(json ?? '[]') as object[]).map((it) => JSON.stringify(it)).sort(),
		]),
	);
};

// A plain view fails only when it is used, so each order selects from every view before the fingerprint.
const useViews = async () => {
	const views = await query<{ name: string }>(
		`SELECT CONCAT(QUOTENAME(SCHEMA_NAME(schema_id)), '.', QUOTENAME(name)) AS name FROM sys.views`,
	);
	for (const { name } of views) await query(`SELECT TOP 0 * FROM ${name};`);
};

// Each run is one transaction that is rolled back at the end, because every DDL statement of the convertor rolls
// back. After a failed statement the server ends the transaction itself, so a run stops at the first error, and
// the rollback then fails with "Transaction has been aborted". The base runs outside the `try`: a base that fails
// is a broken test, not an answer of the server.
const run = async (base: string[], sql: string[]): Promise<Outcome> => {
	transaction = new mssql.Transaction(database.client);
	await transaction.begin();
	try {
		for (const statement of base) await query(statement);
		try {
			for (const statement of sql) await query(statement);
			await useViews();
		} catch (e) {
			return { ok: false, error: e instanceof Error ? e.message : String(e) };
		}
		return { ok: true, schema: await fingerprint() };
	} finally {
		await transaction.rollback().catch(() => {});
	}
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

// generate refuses a schema rename, and the convertor writes only a comment for it.
const refused = new Set(['rename_schema']);

const recreateAndView = 'the recreate drops the column and adds it again with the same name, so a plain view of the '
	+ 'column works in both orders; the rules report a conflict because the recreate writes the name of the column '
	+ '(n|col|s.t.c1) that the view reads, and an index on the column needs that conflict';
const constraintRename = 'sp_rename of a constraint names only the schema and the constraint, so the server runs a '
	+ 'table rename and a constraint rename in both orders; the rules report a conflict because the key of the rename '
	+ 'delta holds the table';
// The mismatches that the matrix test accepts: cells where the rules report a conflict and the server runs both
// orders to the same schema. Keys are `row x column` in matrix order.
const knownExceptions: Record<string, string> = {
	'rename_table x rename_pk': constraintRename,
	'rename_table x rename_fk': constraintRename,
	'rename_table x rename_unique': constraintRename,
	'rename_table x rename_check': constraintRename,
	'recreate_column x create_view': recreateAndView,
	'recreate_column x alter_view': recreateAndView,
	'recreate_column:plain x create_view': recreateAndView,
	'recreate_column:plain x alter_view': recreateAndView,
	'recreate_column:plain x recreate_column:plain': 'both orders end at the same schema, but the second run drops the '
		+ 'column and adds it again, so it resets the values that were written after the first run; the cell compares '
		+ 'only the schema',
	'recreate_identity_column x create_view': recreateAndView,
	'recreate_identity_column x alter_view': recreateAndView,
};

const selectedCells = process.env.MSSQL_GROUND_TRUTH_CELLS
	?.split(',')
	.map((it) => it.trim().split(' x '))
	.filter((it): it is [string, string] => it.length === 2);

// Every cell of name scopes and column references runs on `scopeBase`. The unique index `p_code_ix` keeps the
// column `code` unique when the constraint `p_uq` is dropped, but a new foreign key binds to `p_uq`, so the drop
// still fails after it.
const scopeBase = [
	'CREATE SCHEMA [s];',
	'CREATE SCHEMA [s2];',
	'CREATE TABLE [s].[p] ([id] int NOT NULL CONSTRAINT [p_pk] PRIMARY KEY, [code] int NOT NULL CONSTRAINT [p_uq] UNIQUE);',
	'CREATE UNIQUE INDEX [p_code_ix] ON [s].[p] ([code]);',
	'CREATE TABLE [s].[t] ([id] int NOT NULL, [c1] int);',
	'CREATE TABLE [s].[t2] ([id] int NOT NULL, [c1] int);',
	'CREATE TABLE [s].[m] ([id] int NOT NULL CONSTRAINT [m_pk] PRIMARY KEY, [v] int CONSTRAINT [m_ck] CHECK ([v] > 0));',
];
const createIndex = (tableName: string, columns = ['c1']): JsonStatement => ({
	type: 'create_index',
	index: idx('s', tableName, 'same', columns),
});
const createPk: JsonStatement = { type: 'create_pk', pk: pk('s', 't2', 'same', ['id']) };
const addUnique: JsonStatement = { type: 'add_unique', unique: unique('s', 't2', 'same', ['id']) };
const addCheck = (tableName: string, name = 'same'): JsonStatement => ({
	type: 'add_check',
	check: check('s', tableName, name, '[c1] > 0'),
});
const createFk = (name: string, columnTo: string): JsonStatement => ({
	type: 'create_fk',
	fk: fk('s', 't2', name, ['id'], 'p', [columnTo]),
});
const createTable = (schema: string, name: string): JsonStatement => ({
	type: 'create_table',
	table: table(schema, name, [col(schema, name, 'id', { notNull: true })]),
});
const createView = (name: string, schemaBinding: boolean | null = null): JsonStatement => ({
	type: 'create_view',
	view: view('s', name, 'select [c1] from [s].[t]', { schemaBinding }),
	dependencies: {
		tables: [{ schema: 's', name: 't' }],
		views: [],
		sequences: [],
		columns: [{ schema: 's', table: 't', name: 'c1' }],
	},
});
const setNotNull: JsonStatement = {
	type: 'alter_column',
	diff: {
		schema: 's',
		table: 't',
		name: 'c1',
		notNull: { from: false, to: true },
		$left: col('s', 't', 'c1'),
		$right: col('s', 't', 'c1', { notNull: true }),
	} as never,
};
const addIdentity: JsonStatement = {
	type: 'recreate_identity_column',
	column: {
		schema: 's',
		table: 't',
		name: 'c1',
		identity: { from: null, to: { seed: 1, increment: 1 } },
		$left: col('s', 't', 'c1'),
		$right: col('s', 't', 'c1', { identity: { seed: 1, increment: 1 } }),
	} as never,
	defaults: [],
	constraintsToDelete: [],
	constraintsToCreate: [],
};

// `conflict` is the answer of the server. `knownLimit` gives the reason when the rules answer the other way.
const scopeCells: { name: string; a: JsonStatement; b: JsonStatement; conflict: boolean; knownLimit?: string }[] = [
	{ name: 'two indexes with one name on one table', a: createIndex('t'), b: createIndex('t', ['id']), conflict: true },
	{ name: 'two indexes with one name on two tables', a: createIndex('t'), b: createIndex('t2'), conflict: false },
	{
		name: 'an index and a primary key with one name on one table',
		a: createIndex('t2'),
		b: createPk,
		conflict: true,
	},
	{
		name: 'an index and a unique constraint with one name on one table',
		a: createIndex('t2'),
		b: addUnique,
		conflict: true,
	},
	{
		name: 'an index and a check constraint with one name on one table',
		a: createIndex('t2'),
		b: addCheck('t2'),
		conflict: false,
	},
	{
		name: 'an index and a foreign key with one name on one table',
		a: createIndex('t2'),
		b: createFk('same', 'id'),
		conflict: false,
	},
	{
		name: 'two check constraints with one name on two tables',
		a: addCheck('t'),
		b: addCheck('t2'),
		conflict: true,
	},
	{
		name: 'a default constraint and a table with one name',
		a: { type: 'create_default', default: columnDefault('s', 't', 'same', 'c1') },
		b: createTable('s', 'same'),
		conflict: true,
	},
	{ name: 'a table and a view with one name', a: createTable('s', 'same'), b: createView('same'), conflict: true },
	{
		name: 'two tables with one name in two schemas',
		a: createTable('s', 'same'),
		b: createTable('s2', 'same'),
		conflict: false,
	},
	{
		name: 'two tables with names that differ only in case',
		a: createTable('s', 'same'),
		b: createTable('s', 'SAME'),
		conflict: true,
	},
	{
		name: 'a move of a table and a new table with the name of its check constraint in the target schema',
		a: { type: 'move_table', name: 'm', from: 's', to: 's2', constraintNames: ['m_pk', 'm_ck'] },
		b: createTable('s2', 'm_ck'),
		conflict: true,
	},
	{
		name: 'a move of a table and a new table with another name in the target schema',
		a: { type: 'move_table', name: 'm', from: 's', to: 's2', constraintNames: ['m_pk', 'm_ck'] },
		b: createTable('s2', 'other'),
		conflict: false,
	},
	{
		name: 'a new identity on a column and a new column with the temporary name of the recreate',
		a: addIdentity,
		b: { type: 'add_column', column: col('s', 't', '__old_c1'), defaults: [], isPK: false },
		conflict: true,
	},
	{
		name: 'NOT NULL on a column and a new default constraint on it',
		a: setNotNull,
		b: { type: 'create_default', default: columnDefault('s', 't', 't_c1_df', 'c1') },
		conflict: false,
		knownLimit: 'ALTER COLUMN writes the default of the column, because SQL Server refuses a type change of a '
			+ 'column with a default constraint; it accepts a nullability change',
	},
	{
		name: 'NOT NULL on a column and a new check constraint on it',
		a: setNotNull,
		b: addCheck('t', 't_ck'),
		conflict: false,
		knownLimit: 'a check reads the whole column (s|col), because SQL Server refuses a type change of a column '
			+ 'that a check uses; it accepts a nullability change',
	},
	{ name: 'NOT NULL on a column and a new plain view of it', a: setNotNull, b: createView('v'), conflict: false },
	{
		name: 'NOT NULL on a column and a new schema-bound view of it',
		a: setNotNull,
		b: createView('v', true),
		conflict: true,
	},
	{
		name: 'a drop of a unique constraint that a unique index repeats, and a new foreign key to its column',
		a: { type: 'drop_unique', unique: unique('s', 'p', 'p_uq', ['code']) },
		b: createFk('t2_fk', 'code'),
		conflict: true,
	},
	{
		name: 'a rename of a table and a new foreign key to it',
		a: { type: 'rename_table', schema: 's', from: 'p', to: 'p_new' },
		b: createFk('t2_fk', 'id'),
		conflict: true,
	},
];

describe.skipIf(!process.env.MSSQL_CONNECTION_STRING)('mssql commutativity ground truth', () => {
	beforeAll(async () => {
		database = await prepareTestDatabase(false);
	});

	afterAll(async () => {
		await database?.close();
	});

	test('every matrix statement runs alone on its base', async () => {
		const failed: string[] = [];
		for (const type of matrixData.types) {
			const result = await run(baseFor(type), sqlOf(type));
			if (!result.ok) failed.push(`${type}: ${result.error}`);
		}
		expect(failed).toEqual([]);
	}, 120_000);

	test('the rules agree with a real server on every possible matrix cell', async () => {
		const { types, matrix, impossible } = matrixData;
		const isSet = (grid: string[], i: number, j: number) => grid[i]![j] === '1';
		const selected = selectedCells && new Set(selectedCells.flatMap(([a, b]) => [`${a} x ${b}`, `${b} x ${a}`]));
		const mismatches: Record<string, string> = {};
		const checked = new Set<string>();
		for (let i = 0; i < types.length; i++) {
			for (let j = i; j < types.length; j++) {
				const [a, b] = [types[i]!, types[j]!];
				if (isSet(impossible, i, j) || isSet(impossible, j, i) || refused.has(a) || refused.has(b)) continue;
				if (selected && !selected.has(`${a} x ${b}`)) continue;
				checked.add(`${a} x ${b}`);
				const base = baseFor(a, b);
				const ab = await run(base, [...sqlOf(a), ...sqlOf(b)]);
				const ba = await run(base, [...sqlOf(b), ...sqlOf(a)]);
				const rulesCommute = !isSet(matrix, i, j) && !isSet(matrix, j, i);
				if (rulesCommute === commutes(ab, ba)) continue;
				// A cell is a real disagreement only when both statements run alone on the base. Otherwise no fork
				// point holds the objects that the pair needs. An example is a type change of a column that the base
				// indexes, because the other statement drops that index.
				if (!(await run(base, sqlOf(a))).ok || !(await run(base, sqlOf(b))).ok) continue;
				mismatches[`${a} x ${b}`] = `rules say ${rulesCommute ? 'commute' : 'conflict'}, the server: ${
					describeOrders(ab, ba)
				}`;
			}
		}

		const unexpected = Object.entries(mismatches)
			.filter(([cell]) => !knownExceptions[cell])
			.map(([cell, why]) => `${cell}: ${why}`);
		expect(unexpected, 'cells where the server and the rules disagree').toEqual([]);
		const stale = Object.keys(knownExceptions).filter((cell) => checked.has(cell) && !mismatches[cell]);
		expect(stale, 'known exceptions that the server and the rules now agree on').toEqual([]);
	}, 600_000);

	test.each(scopeCells)('the rules agree with a real server: $name', async ({ name, a, b, conflict, knownLimit }) => {
		const [sqlA, sqlB] = [fromJson([a]).sqlStatements, fromJson([b]).sqlStatements];
		expect((await run(scopeBase, sqlA)).ok, `${name}: the first statement runs alone`).toBe(true);
		expect((await run(scopeBase, sqlB)).ok, `${name}: the second statement runs alone`).toBe(true);
		const ab = await run(scopeBase, [...sqlA, ...sqlB]);
		const ba = await run(scopeBase, [...sqlB, ...sqlA]);
		expect(!commutes(ab, ba), `${name}: the server finds a conflict (${describeOrders(ab, ba)})`).toBe(conflict);
		const rules = !!findConflict(footprintsOfStatements([a]), footprintsOfStatements([b]));
		expect(rules, `${name}: the rules find a conflict`).toBe(knownLimit ? !conflict : conflict);
	});

	// The diff moves the table before it renames the constraint, so the old name of the check is in the target
	// schema for a moment. The rename carries the target schema, so its footprint holds that old name.
	test('a move of a table and a rename of its check in one migration, against a new table with the old name of the check', async () => {
		const s = mssqlSchema('s');
		const s2 = mssqlSchema('s2');
		const columns = { id: int().primaryKey(), v: int() };
		const before = { s, s2, m: s.table('m', columns, (t) => [checkBuilder('m_ck', sql`${t.v} > 0`)]) };
		const after = { s, s2, m: s2.table('m', columns, (t) => [checkBuilder('m_ck2', sql`${t.v} > 0`)]) };
		const base = (await diff({}, before, [])).sqlStatements;
		const left = await diff(before, after, ['s.m->s2.m', 's2.m.m_ck->s2.m.m_ck2']);
		const right = await diff(before, { ...before, m_ck: s2.table('m_ck', { id: int() }) }, []);

		const ab = await run(base, [...left.sqlStatements, ...right.sqlStatements]);
		const ba = await run(base, [...right.sqlStatements, ...left.sqlStatements]);
		expect(commutes(ab, ba), describeOrders(ab, ba)).toBe(false);
		expect(findConflict(footprintsOf(left.groupedStatements), footprintsOf(right.groupedStatements))).toBeDefined();
	});

	// Runs every migration of the folder in the order of the folder names, as migrate does, then compares the
	// database with the merged schema the way push does. An empty list of statements means that they match.
	test.each(runs(mergeRows.filter((it) => it.merged)))(
		'$name: the merge applies to a real server, with branch $first as the first parent',
		async (row) => {
			const { flow } = await forkFlow(row);
			const merged = `${row.merged}\n${marker}`;
			await flow.generate('main', merged);

			const migrations = flow.folders('main').flatMap((folder) =>
				flow.sql('main', folder).split('--> statement-breakpoint').map((it) => it.trim()).filter(Boolean)
			);
			transaction = new mssql.Transaction(database.client);
			await transaction.begin();
			try {
				for (const statement of migrations) await query(statement);
				const filter = prepareEntityFilter('mssql', {
					tables: undefined,
					schemas: undefined,
					entities: undefined,
					extensions: undefined,
				}, []);
				const introspected = await fromDatabaseForDrizzle({ query }, filter, () => true, {
					table: '__drizzle_migrations',
					schema: 'drizzle',
				});
				const { ddl: schema, metadata } = await deltaFormats.mssql.loadSchema([schemaFile(merged)]);
				const { sqlStatements } = await ddlDiffDry(interimToDDL(introspected).ddl, schema!, 'push', metadata);
				expect(sqlStatements).toStrictEqual([]);
			} finally {
				await transaction.rollback().catch(() => {});
			}
		},
		60_000,
	);
});
