// Verifies the sqlite footprint rules against a real SQLite database. A pair of branches commutes when SQLite runs
// their SQL in both orders and both orders end at the same schema. The tests run every cell of
// `sqlite-commutativity-matrix.json` and a set of cells for name scopes and references. A cell where the rules and
// SQLite disagree must be in `knownExceptions`.

import Database from 'better-sqlite3';
import { findConflict } from 'src/commutativity/engine';
import { fromJson } from 'src/dialects/sqlite/convertor';
import type { JsonStatement } from 'src/dialects/sqlite/statements';
import { describe, expect, test } from 'vitest';
import {
	col,
	fk,
	footprintsOfStatements,
	idx,
	type NeededObject,
	recreate,
	rows,
	table,
	view,
} from './commutativity-catalog';
import matrixData from './sqlite-commutativity-matrix.json';

type Outcome = { ok: true; schema: string } | { ok: false; error: string };

// The objects that the SQL of a catalog row needs, in the order of creation.
const baseObjects: Record<NeededObject, string[]> = {
	table: ['CREATE TABLE `t` (`id` text);'],
	column: ['ALTER TABLE `t` ADD `c1` text;'],
	referencedTable: ['CREATE TABLE `t2` (`c2` text PRIMARY KEY);'],
	index: ['CREATE INDEX `ix` ON `t` (`c1`);'],
	view: ['CREATE VIEW `vw` AS select `c1` from `t`;'],
};

const catalog = rows();
const sqlOf = (type: string) => fromJson([catalog[type]!.statement]).sqlStatements;
const baseFor = (...types: string[]) =>
	(Object.keys(baseObjects) as NeededObject[])
		.filter((object) => types.some((type) => catalog[type]!.needs.includes(object)))
		.flatMap((object) => baseObjects[object]);

// Splits the body of a CREATE TABLE at the commas outside of brackets and quotes.
const tableParts = (sql: string) => {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let part = '';
	for (const char of sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'))) {
		if (quote) {
			if (char === quote) quote = null;
		} else if (char === '"' || char === '`' || char === "'" || char === '[') {
			quote = char === '[' ? ']' : char;
		} else if (char === '(') depth++;
		else if (char === ')') depth--;
		else if (char === ',' && depth === 0) {
			parts.push(part.trim());
			part = '';
			continue;
		}
		part += char;
	}
	return [...parts, part.trim()].sort();
};

// Describes the schema as sorted text, so that the two orders can be compared. The parts of a table definition
// are sorted, because two branches that add columns in a different order hold the same schema. The head of a
// table definition is left out, because a table that a recreate renamed into place has its name in double quotes.
const fingerprint = (db: Database.Database) =>
	JSON.stringify(
		db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all().map((row) => {
			const { type, sql } = row as { type: string; sql: string | null };
			return JSON.stringify({ ...(row as object), sql: type === 'table' && sql ? tableParts(sql) : sql });
		}),
	);

// Each run uses a fresh in-memory database. Foreign keys are on, as in a real application.
const run = (sql: string[]): Outcome => {
	const db = new Database(':memory:');
	try {
		db.pragma('foreign_keys = ON');
		for (const statement of sql) db.exec(statement);
		return { ok: true, schema: fingerprint(db) };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	} finally {
		db.close();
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

// The mismatches that the matrix test accepts. Keys are `row x column` in matrix order.
const knownExceptions: Record<string, string> = {
	'drop_table x create_view': 'SQLite checks views neither on DROP TABLE nor on CREATE VIEW, so both orders end at '
		+ 'one schema with a view that reads a missing table; the rules report the conflict, because that schema is '
		+ 'broken',
	'rename_table x drop_index':
		'SQLite runs DROP INDEX before and after the rename; the rules report the conflict, because the snapshot stores the drop under the old table name, and the combined state of the two branches would keep the index',
};

// Statements for the cells of name scopes and references. Every cell runs on `scopeBase`.
const scopeBase = [
	'CREATE TABLE `p` (`id` text PRIMARY KEY, `name` text);',
	'CREATE TABLE `t` (`id` text, `c1` text, `lower` text);',
	'CREATE TABLE `t2` (`id` text, `c1` text);',
	'CREATE TABLE `child` (`id` text, `p_id` text REFERENCES `p`(`id`));',
	'CREATE INDEX `ix_t` ON `t` (`c1`);',
];
const createIndex = (tableName: string, name = 'same', columns = ['c1']): JsonStatement => ({
	type: 'create_index',
	index: idx(tableName, name, columns),
});
const createView = (name = 'same'): JsonStatement => ({
	type: 'create_view',
	view: view(name, 'select `id` from `p`'),
	dependencies: { tables: ['p'], views: [], columns: [{ table: 'p', name: 'id' }] },
});
const createTable = (name = 'same'): JsonStatement => ({ type: 'create_table', table: table(name, [col(name, 'id')]) });
const pTable = table('p', [col('p', 'id'), col('p', 'name')]);
const recreateParent = recreate(
	pTable,
	table('p', [col('p', 'id'), col('p', 'name', { type: 'integer' })]),
);
const childTable = table('child', [col('child', 'id'), col('child', 'p_id')], {
	fks: [fk('child', 'child_p_id_fk', ['p_id'], 'p', ['id'])],
});
const addReference: JsonStatement = {
	type: 'add_column',
	column: col('t2', 'p_id'),
	fk: { ...fk('t2', 't2_p_id_fk', ['p_id'], 'p', ['id']), nameExplicit: false },
};
const tableWithReference: JsonStatement = {
	type: 'create_table',
	table: table('ref', [col('ref', 'p_id')], { fks: [fk('ref', 'ref_p_id_fk', ['p_id'], 'p', ['id'])] }),
};
const renameParent: JsonStatement = { type: 'rename_table', from: 'p', to: 'p_new' };
const renameParentColumn: JsonStatement = { type: 'rename_column', table: 'p', from: 'id', to: 'id_new' };
const dropIndexT = (columns = ['c1']): JsonStatement => ({ type: 'drop_index', index: idx('t', 'ix_t', columns) });
const dropColumn = (tableName: string, name: string): JsonStatement => ({
	type: 'drop_column',
	column: col(tableName, name),
});

// `conflict` is the answer of SQLite. `knownLimit` gives the reason when the rules answer the other way.
const scopeCells: { name: string; a: JsonStatement; b: JsonStatement; conflict: boolean; knownLimit?: string }[] = [
	{ name: 'a table and an index with one name', a: createTable(), b: createIndex('t'), conflict: true },
	{ name: 'a table and a view with one name', a: createTable(), b: createView(), conflict: true },
	{ name: 'an index and a view with one name', a: createIndex('t'), b: createView(), conflict: true },
	{ name: 'two indexes with one name on two tables', a: createIndex('t'), b: createIndex('t2'), conflict: true },
	{
		name: 'two indexes with other names on one table',
		a: createIndex('t', 'ix_a'),
		b: createIndex('t', 'ix_b', ['id']),
		conflict: false,
	},
	{
		name: 'a drop of an index and a rename of its table',
		a: dropIndexT(),
		b: { type: 'rename_table', from: 't', to: 't_new' },
		conflict: false,
		knownLimit:
			'SQLite runs DROP INDEX before and after the rename; the rules report the conflict, because the snapshot stores the drop under the old table name, and the combined state of the two branches would keep the index',
	},
	{
		name: 'a drop of an index and a rename of its column',
		a: dropIndexT(),
		b: { type: 'rename_column', table: 't', from: 'c1', to: 'c1_new' },
		conflict: false,
	},
	{
		name: 'a recreate of a table and a new index on a table with a foreign key to it',
		a: recreateParent,
		b: createIndex('child', 'ix_child', ['p_id']),
		conflict: false,
	},
	{
		name: 'a recreate of a table and a new column on a table with a foreign key to it',
		a: recreateParent,
		b: { type: 'add_column', column: col('child', 'extra'), fk: null },
		conflict: false,
	},
	{
		name: 'a recreate of a table and a recreate of a table with a foreign key to it',
		a: recreateParent,
		b: recreate(childTable, {
			...childTable,
			columns: [col('child', 'id', { type: 'integer' }), col('child', 'p_id')],
		}),
		conflict: false,
	},
	{
		name: 'a recreate of a table and a new column with a foreign key to it',
		a: recreateParent,
		b: addReference,
		conflict: false,
	},
	{
		name: 'a recreate of a table and a new table with a foreign key to it',
		a: recreateParent,
		b: tableWithReference,
		conflict: false,
	},
	{
		name: 'a recreate that removes a column and a new column with a foreign key to that column',
		a: recreate(pTable, table('p', [col('p', 'id')])),
		b: { ...addReference, fk: { ...fk('t2', 'fk', ['p_id'], 'p', ['name']), nameExplicit: false } } as JsonStatement,
		conflict: false,
		knownLimit: 'SQLite does not check the foreign keys of other tables when it drops a table, so both orders end '
			+ 'at one schema with a foreign key to a missing column; the rules report the conflict, because that schema '
			+ 'is broken',
	},
	{
		name: 'a recreate of a table and a new table with the temporary name of the recreate',
		a: recreate(
			table('t2', [col('t2', 'id'), col('t2', 'c1')]),
			table('t2', [col('t2', 'id'), col('t2', 'c1', { type: 'integer' })]),
		),
		b: createTable('__new_t2'),
		conflict: true,
	},
	{
		name: 'a partial index whose condition reads a column, and a rename of that column',
		a: { type: 'create_index', index: idx('t', 'ix_part', ['id'], { where: '`c1` is not null' }) },
		b: { type: 'rename_column', table: 't', from: 'c1', to: 'c1_new' },
		conflict: true,
	},
	{
		name: 'a recreate of a table and a new view that reads it',
		a: recreateParent,
		b: createView('v_p'),
		conflict: true,
	},
	{ name: 'a drop of a column that an index uses', a: dropColumn('t2', 'c1'), b: createIndex('t2'), conflict: true },
	{
		name: 'a drop of a referenced column and a new column with a foreign key to it',
		a: dropColumn('p', 'name'),
		b: { ...addReference, fk: { ...fk('t2', 'fk', ['p_id'], 'p', ['name']), nameExplicit: false } } as JsonStatement,
		conflict: false,
		knownLimit: 'SQLite does not check the foreign keys of other tables on DROP COLUMN, so both orders end at '
			+ 'one schema with a foreign key to a missing column; the rules report the conflict, because that schema '
			+ 'is broken',
	},
	{
		name: 'a drop of a column and a new check on it',
		a: dropColumn('t2', 'c1'),
		b: recreate(table('t2', [col('t2', 'id'), col('t2', 'c1')]), {
			...table('t2', [col('t2', 'id'), col('t2', 'c1')]),
			checks: [{ table: 't2', name: 'ck', value: "`c1` <> ''", entityType: 'checks' }],
		}),
		conflict: true,
	},
	{
		name: 'a drop of a column that a view reads',
		a: dropColumn('p', 'name'),
		b: {
			type: 'create_view',
			view: view('v_name', 'select `name` from `p`'),
			dependencies: { tables: ['p'], views: [], columns: [{ table: 'p', name: 'name' }] },
		},
		conflict: true,
	},
	{
		name: 'a rename of a table and a new column with a foreign key to it',
		a: renameParent,
		b: addReference,
		conflict: true,
	},
	{
		name: 'a rename of a column and a new column with a foreign key to it',
		a: renameParentColumn,
		b: addReference,
		conflict: true,
	},
	{
		name: 'a rename of a table and a new table with a foreign key to it',
		a: renameParent,
		b: tableWithReference,
		conflict: true,
	},
	{
		name: 'a rename of a column and a new table with a foreign key to it',
		a: renameParentColumn,
		b: tableWithReference,
		conflict: true,
	},
	{
		name: 'a rename of a column that a function shares its name with, and a new index that calls the function',
		a: { type: 'rename_column', table: 't', from: 'lower', to: 'lower_new' },
		b: {
			type: 'create_index',
			index: { ...idx('t', 'ix_expr', []), columns: [{ value: 'lower(`c1`)', isExpression: true }] },
		},
		conflict: false,
		knownLimit: 'the rules read every name in the text of the expression as a column of the table, the function '
			+ 'name `lower` too, so a rename of the column `lower` gives a conflict that SQLite does not have',
	},
];

describe('sqlite commutativity ground truth', () => {
	test('every matrix statement runs alone on its base', () => {
		const failed: string[] = [];
		for (const type of matrixData.types) {
			const result = run([...baseFor(type), ...sqlOf(type)]);
			if (!result.ok) failed.push(`${type}: ${result.error}`);
		}
		expect(failed).toEqual([]);
	});

	test('the rules agree with SQLite on every possible matrix cell', () => {
		const { types, matrix, impossible } = matrixData;
		const isSet = (grid: string[], i: number, j: number) => grid[i]![j] === '1';
		const mismatches: Record<string, string> = {};
		const checked = new Set<string>();
		for (let i = 0; i < types.length; i++) {
			for (let j = i; j < types.length; j++) {
				const [a, b] = [types[i]!, types[j]!];
				if (isSet(impossible, i, j) || isSet(impossible, j, i)) continue;
				// The convertor writes no SQL for a view rename, because SQLite cannot rename a view.
				if (sqlOf(a).length === 0 || sqlOf(b).length === 0) continue;
				checked.add(`${a} x ${b}`);
				const base = baseFor(a, b);
				const ab = run([...base, ...sqlOf(a), ...sqlOf(b)]);
				const ba = run([...base, ...sqlOf(b), ...sqlOf(a)]);
				const rulesCommute = !isSet(matrix, i, j) && !isSet(matrix, j, i);
				if (rulesCommute === commutes(ab, ba)) continue;
				// A cell is a real disagreement only when both statements run alone on the base. Otherwise no fork
				// point holds the objects that the pair needs.
				if (!run([...base, ...sqlOf(a)]).ok || !run([...base, ...sqlOf(b)]).ok) continue;
				mismatches[`${a} x ${b}`] = `rules say ${rulesCommute ? 'commute' : 'conflict'}, SQLite: ${
					describeOrders(ab, ba)
				}`;
			}
		}

		const unexpected = Object.entries(mismatches)
			.filter(([cell]) => !knownExceptions[cell])
			.map(([cell, why]) => `${cell}: ${why}`);
		expect(unexpected, 'cells where SQLite and the rules disagree').toEqual([]);
		const stale = Object.keys(knownExceptions).filter((cell) => checked.has(cell) && !mismatches[cell]);
		expect(stale, 'known exceptions that SQLite and the rules now agree on').toEqual([]);
	});

	test.each(scopeCells)('the rules agree with SQLite: $name', ({ name, a, b, conflict, knownLimit }) => {
		const [sqlA, sqlB] = [fromJson([a]).sqlStatements, fromJson([b]).sqlStatements];
		expect(run([...scopeBase, ...sqlA]).ok, `${name}: the first statement runs alone`).toBe(true);
		expect(run([...scopeBase, ...sqlB]).ok, `${name}: the second statement runs alone`).toBe(true);
		const ab = run([...scopeBase, ...sqlA, ...sqlB]);
		const ba = run([...scopeBase, ...sqlB, ...sqlA]);
		expect(!commutes(ab, ba), `${name}: SQLite finds a conflict (${describeOrders(ab, ba)})`).toBe(conflict);
		const rules = !!findConflict(footprintsOfStatements([a]), footprintsOfStatements([b]));
		expect(rules, `${name}: the rules find a conflict`).toBe(knownLimit ? !conflict : conflict);
	});
});
