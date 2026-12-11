// The statement catalog of the mysql commutativity tests. One row holds one representative statement for each
// statement type, and one more for each variant that has another footprint. The rows build their entities from
// the mysql DDL rows, so the fields match what the drizzle schema builders write.

import { footprintsOf } from 'src/dialects/mysql/commutativity';
import { fromJson } from 'src/dialects/mysql/convertor';
import type { CheckConstraint, Column, ForeignKey, Index, PrimaryKey, TableFull, View } from 'src/dialects/mysql/ddl';
import type { JsonStatement } from 'src/dialects/mysql/statements';

export const col = (table: string, name: string, extra: Partial<Column> = {}): Column => ({
	table,
	name,
	type: 'varchar(255)',
	notNull: false,
	autoIncrement: false,
	default: null,
	onUpdateNow: false,
	onUpdateNowFsp: null,
	charSet: null,
	collation: null,
	generated: null,
	entityType: 'columns',
	...extra,
});

export const idx = (table: string, name: string, columns: string[], extra: Partial<Index> = {}): Index => ({
	table,
	name,
	columns: columns.map((value) => ({ value, isExpression: false })),
	isUnique: false,
	using: null,
	algorithm: null,
	lock: null,
	nameExplicit: true,
	entityType: 'indexes',
	...extra,
});

export const pk = (table: string, columns: string[]): PrimaryKey => ({
	table,
	name: 'PRIMARY',
	columns,
	entityType: 'pks',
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
	algorithm: 'undefined',
	sqlSecurity: 'definer',
	withCheckOption: null,
	entityType: 'views',
});

export const table = (name: string, columns: Column[], extra: Partial<TableFull> = {}): TableFull => ({
	name,
	columns,
	pk: null,
	fks: [],
	checks: [],
	indexes: [],
	...extra,
});

// An object that the SQL of a row needs in the database.
export type NeededObject = 'table' | 'column' | 'referencedTable' | 'fk' | 'index' | 'pk' | 'check' | 'view';

const onTable = ['table'] as const;
const onColumn = [...onTable, 'column'] as const;

export type Row = {
	statement: JsonStatement;
	needs: readonly NeededObject[];
	// The statement creates the object that it names.
	isCreate?: boolean;
};

// The statements of the commutativity matrix: one row for each statement type of the mysql union, plus the rows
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
	const checkName = named('ck');
	const fkName = named('fk');
	const checkValue = `\`${column}\` <> ''`;
	const definition = `select \`${column}\` from \`${tableName}\``;
	const viewDependencies = { tables: [tableName], views: [], columns: [{ table: tableName, name: column }] };

	return {
		create_table: {
			needs: [],
			isCreate: true,
			statement: {
				type: 'create_table',
				table: table(tableName, [col(tableName, 'id')], { checks: [check(tableName, checkName, '`id` > 0')] }),
			},
		},
		drop_table: { needs: onTable, statement: { type: 'drop_table', table: tableName } },
		rename_table: { needs: onTable, statement: { type: 'rename_table', from: tableName, to: named('t_new') } },

		add_column: {
			needs: onTable,
			isCreate: true,
			statement: { type: 'add_column', column: col(tableName, column), isPK: false },
		},
		'add_column:pk': {
			needs: onTable,
			isCreate: true,
			statement: { type: 'add_column', column: col(tableName, column, { type: 'int' }), isPK: true },
		},
		'add_column:generated': {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'add_column',
				column: col(tableName, named('c_gen'), { generated: { type: 'stored', as: `lower(\`${column}\`)` } }),
				isPK: false,
			},
		},
		drop_column: { needs: onColumn, statement: { type: 'drop_column', column: col(tableName, column) } },
		rename_column: {
			needs: onColumn,
			statement: { type: 'rename_column', table: tableName, from: column, to: named('c1_new') },
		},
		alter_column: {
			needs: onColumn,
			statement: {
				type: 'alter_column',
				column: col(tableName, column, { default: "'x'" }),
				diff: {
					table: tableName,
					name: column,
					default: { from: null, to: "'x'" },
					$left: col(tableName, column),
					$right: col(tableName, column, { default: "'x'" }),
				} as never,
				isPK: false,
				wasPK: false,
				origin: { table: tableName, column },
			},
		},
		'alter_column:pk': {
			needs: onColumn,
			statement: {
				type: 'alter_column',
				column: col(tableName, column, { notNull: true }),
				diff: {
					table: tableName,
					name: column,
					notNull: { from: false, to: true },
					$left: col(tableName, column),
					$right: col(tableName, column, { notNull: true }),
				} as never,
				isPK: true,
				wasPK: false,
				origin: { table: tableName, column },
			},
		},
		recreate_column: {
			needs: onColumn,
			statement: {
				type: 'recreate_column',
				column: col(tableName, column, { generated: { type: 'virtual', as: "'x'" } }),
				isPK: false,
				diff: { table: tableName, name: column } as never,
			},
		},
		'recreate_column:plain': {
			needs: onColumn,
			statement: {
				type: 'recreate_column',
				column: col(tableName, column),
				isPK: false,
				diff: { table: tableName, name: column } as never,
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
					columns: [{ value: `(lower(\`${column}\`))`, isExpression: true }],
				},
			},
		},
		drop_index: {
			needs: [...onColumn, 'index'],
			statement: { type: 'drop_index', index: idx(tableName, index, [column]) },
		},

		create_pk: { needs: onColumn, isCreate: true, statement: { type: 'create_pk', pk: pk(tableName, [column]) } },
		drop_pk: { needs: [...onColumn, 'pk'], statement: { type: 'drop_pk', pk: pk(tableName, [column]) } },

		create_fk: {
			needs: [...onColumn, 'referencedTable'],
			isCreate: true,
			statement: { type: 'create_fk', fk: fk(tableName, fkName, [column], referencedTable, [referencedColumn]) },
		},
		'drop_constraint:fk': {
			needs: [...onColumn, 'referencedTable', 'fk'],
			statement: {
				type: 'drop_constraint',
				table: tableName,
				constraint: fkName,
				dropAutoIndex: false,
				kind: 'fk',
				columns: [column],
			},
		},
		'drop_constraint:fk_index': {
			needs: [...onColumn, 'referencedTable', 'fk'],
			statement: {
				type: 'drop_constraint',
				table: tableName,
				constraint: fkName,
				dropAutoIndex: true,
				kind: 'fk',
				columns: [column],
			},
		},
		create_check: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_check', check: check(tableName, checkName, checkValue), columns: [column] },
		},
		drop_constraint: {
			needs: [...onColumn, 'check'],
			statement: {
				type: 'drop_constraint',
				table: tableName,
				constraint: checkName,
				dropAutoIndex: false,
				kind: 'check',
				columns: [column],
			},
		},

		create_view: {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'create_view',
				view: view(viewName, definition),
				replace: false,
				dependencies: viewDependencies,
			},
		},
		'create_view:replace': {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'create_view',
				view: view(viewName, definition),
				replace: true,
				dependencies: viewDependencies,
			},
		},
		drop_view: { needs: [...onColumn, 'view'], statement: { type: 'drop_view', name: viewName } },
		rename_view: {
			needs: [...onColumn, 'view'],
			statement: { type: 'rename_view', from: viewName, to: named('vw_new') },
		},
		alter_view: {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'alter_view',
				view: { ...view(viewName, definition), sqlSecurity: 'invoker' },
				diff: { name: viewName, sqlSecurity: { from: 'definer', to: 'invoker' } } as never,
				dependencies: viewDependencies,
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
