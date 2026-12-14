// The statement catalog of the sqlite commutativity tests. One row holds one representative statement for each
// statement type, and one more for each variant that has another footprint. The rows build their entities from
// the sqlite DDL rows, so the fields match what the drizzle schema builders write.

import { footprintsOf } from 'src/dialects/sqlite/commutativity';
import { fromJson } from 'src/dialects/sqlite/convertor';
import type { CheckConstraint, Column, ForeignKey, Index, TableFull, View } from 'src/dialects/sqlite/ddl';
import type { JsonRecreateTableStatement, JsonStatement } from 'src/dialects/sqlite/statements';

export const col = (table: string, name: string, extra: Partial<Column> = {}): Column => ({
	table,
	name,
	type: 'text',
	notNull: false,
	autoincrement: false,
	default: null,
	generated: null,
	entityType: 'columns',
	...extra,
});

export const idx = (table: string, name: string, columns: string[], extra: Partial<Index> = {}): Index => ({
	table,
	name,
	columns: columns.map((value) => ({ value, isExpression: false })),
	isUnique: false,
	where: null,
	origin: 'manual',
	entityType: 'indexes',
	...extra,
});

export const fk = (
	table: string,
	name: string,
	columns: string[],
	tableTo: string,
	columnsTo: string[],
): ForeignKey => ({
	table,
	name,
	columns,
	tableTo,
	columnsTo,
	onUpdate: 'NO ACTION',
	onDelete: 'NO ACTION',
	nameExplicit: true,
	entityType: 'fks',
});

export const check = (table: string, name: string, value: string): CheckConstraint => ({
	table,
	name,
	value,
	entityType: 'checks',
});

export const view = (name: string, definition: string): View => ({
	name,
	definition,
	isExisting: false,
	error: null,
	entityType: 'views',
});

export const table = (name: string, columns: Column[], extra: Partial<TableFull> = {}): TableFull => ({
	name,
	columns,
	pk: null,
	fks: [],
	checks: [],
	uniques: [],
	indexes: [],
	...extra,
});

// Builds a table recreate from `from` to `to`. The convertor reads only the two tables.
export const recreate = (from: TableFull, to: TableFull): JsonRecreateTableStatement => ({
	type: 'recreate_table',
	from,
	to,
	checkDiffs: [],
	uniquesDiff: [],
	pksDiff: [],
	fksDiff: [],
	indexesDiff: [],
	alteredColumnsBecameGenerated: [],
	newStoredColumns: [],
	columnAlters: [],
	pksAlters: [],
	fksAlters: [],
	uniquesAlters: [],
	checksAlters: [],
});

// An object that the SQL of a row needs in the database.
export type NeededObject = 'table' | 'column' | 'referencedTable' | 'index' | 'view';

const onTable = ['table'] as const;
const onColumn = [...onTable, 'column'] as const;

export type Row = {
	statement: JsonStatement;
	needs: readonly NeededObject[];
	// The statement creates the object that it names.
	isCreate?: boolean;
};

// The statements of the commutativity matrix: one row for each statement type of the sqlite union, plus the rows
// for a second variant. All rows target table t and column c1, so that the matrix shows the most overlap.
// `prefix` starts the name of every object, so that rows with two prefixes share no object.
export const rows = (prefix = ''): { [K in JsonStatement['type']]: Row } & Record<string, Row> => {
	const named = (name: string) => prefix + name;
	const tableName = named('t');
	const column = named('c1');
	const referencedTable = named('t2');
	const referencedColumn = named('c2');
	const index = named('ix');
	const viewName = named('vw');
	const definition = `select \`${column}\` from \`${tableName}\``;
	const viewDependencies = { tables: [tableName], views: [], columns: [{ table: tableName, name: column }] };
	const baseTable = (extra: Partial<TableFull> = {}) =>
		table(tableName, [col(tableName, 'id'), col(tableName, column)], extra);
	const changedTable = (extra: Partial<TableFull> = {}) =>
		table(tableName, [col(tableName, 'id'), col(tableName, column, { type: 'integer' })], extra);

	return {
		create_table: {
			needs: [],
			isCreate: true,
			statement: { type: 'create_table', table: table(tableName, [col(tableName, 'id')]) },
		},
		'create_table:fk': {
			needs: ['referencedTable'],
			isCreate: true,
			statement: {
				type: 'create_table',
				table: table(tableName, [col(tableName, 'id')], {
					fks: [fk(tableName, named('fk'), ['id'], referencedTable, [referencedColumn])],
				}),
			},
		},
		drop_table: { needs: onTable, statement: { type: 'drop_table', tableName } },
		rename_table: { needs: onTable, statement: { type: 'rename_table', from: tableName, to: named('t_new') } },
		recreate_table: { needs: onColumn, statement: recreate(baseTable(), changedTable()) },
		'recreate_table:index': {
			needs: [...onColumn, 'index'],
			statement: recreate(baseTable({ indexes: [idx(tableName, index, [column])] }), changedTable()),
		},
		'recreate_table:check': {
			needs: onColumn,
			statement: recreate(
				baseTable(),
				baseTable({ checks: [check(tableName, named('ck'), `\`${column}\` <> ''`)] }),
			),
		},
		'recreate_table:fk': {
			needs: [...onColumn, 'referencedTable'],
			statement: recreate(
				baseTable(),
				baseTable({ fks: [fk(tableName, named('fk'), [column], referencedTable, [referencedColumn])] }),
			),
		},

		add_column: {
			needs: onTable,
			isCreate: true,
			statement: { type: 'add_column', column: col(tableName, column), fk: null },
		},
		'add_column:fk': {
			needs: [...onTable, 'referencedTable'],
			isCreate: true,
			statement: {
				type: 'add_column',
				column: col(tableName, named('c_fk')),
				fk: fk(tableName, named('fk'), [named('c_fk')], referencedTable, [referencedColumn]),
			},
		},
		'add_column:generated': {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'add_column',
				column: col(tableName, named('c_gen'), { generated: { type: 'virtual', as: `(upper(\`${column}\`))` } }),
				fk: null,
			},
		},
		drop_column: { needs: onColumn, statement: { type: 'drop_column', column: col(tableName, column) } },
		rename_column: {
			needs: onColumn,
			statement: { type: 'rename_column', table: tableName, from: column, to: named('c1_new') },
		},
		recreate_column: {
			needs: onColumn,
			statement: {
				type: 'recreate_column',
				column: col(tableName, column, { generated: { type: 'virtual', as: "('x')" } }),
				diffGenerated: { from: null, to: { type: 'virtual', as: "('x')" } },
				fk: null,
			},
		},

		create_index: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_index', index: idx(tableName, index, [column]) },
		},
		'create_index:expression': {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'create_index',
				index: {
					...idx(tableName, named('ix_expr'), []),
					columns: [{ value: `upper(\`${column}\`)`, isExpression: true }],
				},
			},
		},
		drop_index: {
			needs: [...onColumn, 'index'],
			statement: { type: 'drop_index', index: idx(tableName, index, [column]) },
		},

		create_view: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_view', view: view(viewName, definition), dependencies: viewDependencies },
		},
		drop_view: { needs: [...onColumn, 'view'], statement: { type: 'drop_view', view: view(viewName, definition) } },
		rename_view: {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'rename_view',
				from: view(viewName, definition),
				to: view(named('vw_new'), definition),
			},
		},
	};
};

export const build = (type: string, prefix = ''): JsonStatement => {
	const row = rows(prefix)[type];
	if (!row) throw new Error(`The catalog has no row '${type}'.`);
	return row.statement;
};

// Builds the footprint of each statement from the SQL that the convertor writes for it.
export const footprintsOfStatements = (statements: JsonStatement[]) =>
	footprintsOf(statements.map((statement) => ({
		jsonStatement: statement,
		sqlStatements: fromJson([statement]).sqlStatements,
	})));
