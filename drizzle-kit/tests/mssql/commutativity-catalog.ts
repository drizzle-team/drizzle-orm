// The statement catalog of the mssql commutativity tests. One row holds one representative statement for each
// statement type, and one more for each variant that has another footprint. The rows build their entities from
// the mssql DDL rows, so the fields match what the drizzle schema builders write.

import { footprintsOf } from 'src/dialects/mssql/commutativity';
import { fromJson } from 'src/dialects/mssql/convertor';
import type {
	CheckConstraint,
	Column,
	DefaultConstraint,
	ForeignKey,
	Index,
	PrimaryKey,
	TableFull,
	UniqueConstraint,
	View,
} from 'src/dialects/mssql/ddl';
import type { JsonStatement } from 'src/dialects/mssql/statements';

export const col = (schema: string, table: string, name: string, extra: Partial<Column> = {}): Column => ({
	schema,
	table,
	name,
	type: 'int',
	notNull: false,
	generated: null,
	identity: null,
	entityType: 'columns',
	...extra,
});

export const idx = (
	schema: string,
	table: string,
	name: string,
	columns: string[],
	extra: Partial<Index> = {},
): Index => ({
	schema,
	table,
	name,
	columns: columns.map((value) => ({ value, isExpression: false })),
	isUnique: false,
	where: null,
	entityType: 'indexes',
	...extra,
});

export const pk = (schema: string, table: string, name: string, columns: string[]): PrimaryKey => ({
	schema,
	table,
	name,
	nameExplicit: true,
	columns,
	entityType: 'pks',
});

export const unique = (schema: string, table: string, name: string, columns: string[]): UniqueConstraint => ({
	schema,
	table,
	name,
	nameExplicit: true,
	columns,
	entityType: 'uniques',
});

export const fk = (
	schema: string,
	table: string,
	name: string,
	columns: string[],
	tableTo: string,
	columnsTo: string[],
	schemaTo = schema,
): ForeignKey => ({
	schema,
	table,
	name,
	columns,
	nameExplicit: true,
	schemaTo,
	tableTo,
	columnsTo,
	onUpdate: 'NO ACTION',
	onDelete: 'NO ACTION',
	entityType: 'fks',
});

export const check = (schema: string, table: string, name: string, value: string): CheckConstraint => ({
	schema,
	table,
	name,
	value,
	entityType: 'checks',
});

export const columnDefault = (
	schema: string,
	table: string,
	name: string,
	column: string,
	value = '((0))',
): DefaultConstraint => ({
	schema,
	table,
	name,
	column,
	nameExplicit: true,
	default: value,
	entityType: 'defaults',
});

export const view = (schema: string, name: string, definition: string, extra: Partial<View> = {}): View => ({
	schema,
	name,
	definition,
	encryption: null,
	schemaBinding: null,
	viewMetadata: null,
	checkOption: null,
	entityType: 'views',
	...extra,
});

export const table = (
	schema: string,
	name: string,
	columns: Column[],
	extra: Partial<TableFull> = {},
): TableFull => ({
	schema,
	name,
	columns,
	pk: null,
	fks: [],
	uniques: [],
	checks: [],
	indexes: [],
	defaults: [],
	...extra,
});

// An object that the SQL of a row needs in the database.
export type NeededObject =
	| 'schema'
	| 'targetSchema'
	| 'table'
	| 'column'
	| 'notNullColumn'
	| 'referencedTable'
	| 'index'
	| 'pk'
	| 'fk'
	| 'unique'
	| 'check'
	| 'default'
	| 'view';

const onSchema = ['schema'] as const;
const onTable = [...onSchema, 'table'] as const;
const onColumn = [...onTable, 'column'] as const;

export type Row = {
	statement: JsonStatement;
	needs: readonly NeededObject[];
	// The statement creates the object that it names.
	isCreate?: boolean;
};

// The statements of the commutativity matrix: one row for each statement type of the mssql union, plus the rows
// for a second variant. All rows target schema s, table t and column c1, so that the matrix shows the most
// overlap. `prefix` starts the name of every object, schemas included, so that rows with two prefixes share no
// object.
export const rows = (prefix = ''): { [K in JsonStatement['type']]: Row } & Record<string, Row> => {
	const named = (name: string) => prefix + name;
	const schema = named('s');
	const targetSchema = named('s2');
	const tableName = named('t');
	const column = named('c1');
	const referencedTable = named('t2');
	const referencedColumn = named('c2');
	const index = named('ix');
	const pkName = named('pk');
	const uniqueName = named('uq');
	const fkName = named('fk');
	const checkName = named('ck');
	const defaultName = named('df');
	const viewName = named('vw');
	const checkValue = `[${column}] > 0`;
	const definition = `select [${column}] from [${schema}].[${tableName}]`;
	const dependencies = {
		tables: [{ schema, name: tableName }],
		views: [],
		sequences: [],
		columns: [{ schema, table: tableName, name: column }],
	};
	const bound = { schemaBinding: true };
	const columnDiff = (extra: object) => ({ schema, table: tableName, name: column, ...extra }) as never;

	return {
		create_schema: { needs: [], isCreate: true, statement: { type: 'create_schema', name: schema } },
		drop_schema: { needs: onSchema, statement: { type: 'drop_schema', name: schema } },
		rename_schema: {
			needs: onSchema,
			statement: {
				type: 'rename_schema',
				from: { name: schema, entityType: 'schemas' },
				to: { name: named('s_new'), entityType: 'schemas' },
			},
		},

		create_table: {
			needs: onSchema,
			isCreate: true,
			statement: {
				type: 'create_table',
				table: table(schema, tableName, [
					col(schema, tableName, 'id', { notNull: true }),
					col(schema, tableName, column),
				], {
					pk: pk(schema, tableName, pkName, ['id']),
					uniques: [unique(schema, tableName, uniqueName, [column])],
					checks: [check(schema, tableName, checkName, checkValue)],
					defaults: [columnDefault(schema, tableName, defaultName, column)],
				}),
			},
		},
		drop_table: { needs: onTable, statement: { type: 'drop_table', table: table(schema, tableName, []) } },
		rename_table: {
			needs: onTable,
			statement: { type: 'rename_table', schema, from: tableName, to: named('t_new') },
		},
		move_table: {
			needs: [...onColumn, 'notNullColumn', 'targetSchema', 'pk', 'check'],
			statement: {
				type: 'move_table',
				name: tableName,
				from: schema,
				to: targetSchema,
				constraintNames: [pkName, checkName],
			},
		},

		add_column: {
			needs: onTable,
			isCreate: true,
			statement: { type: 'add_column', column: col(schema, tableName, column), defaults: [], isPK: false },
		},
		'add_column:default': {
			needs: onTable,
			isCreate: true,
			statement: {
				type: 'add_column',
				column: col(schema, tableName, column),
				defaults: [columnDefault(schema, tableName, defaultName, column)],
				isPK: false,
			},
		},
		'add_column:generated': {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'add_column',
				column: col(schema, tableName, named('c_gen'), { generated: { type: 'persisted', as: `[${column}] + 1` } }),
				defaults: [],
				isPK: false,
			},
		},
		drop_column: { needs: onColumn, statement: { type: 'drop_column', column: col(schema, tableName, column) } },
		rename_column: {
			needs: onColumn,
			statement: {
				type: 'rename_column',
				from: col(schema, tableName, column),
				to: col(schema, tableName, named('c1_new')),
			},
		},
		alter_column: {
			needs: onColumn,
			statement: {
				type: 'alter_column',
				diff: columnDiff({
					type: { from: 'int', to: 'bigint' },
					$left: col(schema, tableName, column),
					$right: col(schema, tableName, column, { type: 'bigint' }),
				}),
			},
		},
		recreate_column: {
			needs: onColumn,
			statement: {
				type: 'recreate_column',
				diff: columnDiff({
					generated: { from: null, to: { type: 'persisted', as: '1' } },
					$left: col(schema, tableName, column),
					$right: col(schema, tableName, column, { generated: { type: 'persisted', as: '1' } }),
				}),
			},
		},
		'recreate_column:plain': {
			needs: onColumn,
			statement: {
				type: 'recreate_column',
				diff: columnDiff({
					generated: { from: { type: 'persisted', as: '1' }, to: null },
					$left: col(schema, tableName, column, { generated: { type: 'persisted', as: '1' } }),
					$right: col(schema, tableName, column),
				}),
			},
		},
		recreate_identity_column: {
			needs: [...onColumn, 'referencedTable', 'fk', 'check', 'default'],
			statement: {
				type: 'recreate_identity_column',
				column: columnDiff({
					identity: { from: null, to: { seed: 1, increment: 1 } },
					$left: col(schema, tableName, column),
					$right: col(schema, tableName, column, { identity: { seed: 1, increment: 1 } }),
				}),
				defaults: [],
				constraintsToDelete: [
					check(schema, tableName, checkName, checkValue),
					fk(schema, tableName, fkName, [column], referencedTable, [referencedColumn]),
					columnDefault(schema, tableName, defaultName, column),
				],
				// SQL Server refuses a default on an identity column, so the default is dropped and not created again.
				constraintsToCreate: [
					check(schema, tableName, checkName, checkValue),
					fk(schema, tableName, fkName, [column], referencedTable, [referencedColumn]),
				],
			},
		},

		create_index: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_index', index: idx(schema, tableName, index, [column]) },
		},
		'create_index:where': {
			needs: onColumn,
			isCreate: true,
			statement: {
				type: 'create_index',
				index: idx(schema, tableName, named('ix_where'), ['id'], { where: `[${column}] > 0` }),
			},
		},
		drop_index: {
			needs: [...onColumn, 'index'],
			statement: { type: 'drop_index', index: idx(schema, tableName, index, [column]) },
		},
		'drop_index:unique': {
			needs: [...onColumn, 'index'],
			statement: { type: 'drop_index', index: idx(schema, tableName, index, [column], { isUnique: true }) },
		},
		rename_index: {
			needs: [...onColumn, 'index'],
			statement: {
				type: 'rename_index',
				from: idx(schema, tableName, index, [column]),
				to: idx(schema, tableName, named('ix_new'), [column]),
			},
		},

		create_pk: {
			needs: [...onColumn, 'notNullColumn'],
			isCreate: true,
			statement: { type: 'create_pk', pk: pk(schema, tableName, pkName, [column]) },
		},
		drop_pk: {
			needs: [...onColumn, 'notNullColumn', 'pk'],
			statement: { type: 'drop_pk', pk: pk(schema, tableName, pkName, [column]) },
		},
		rename_pk: {
			needs: [...onColumn, 'notNullColumn', 'pk'],
			statement: {
				type: 'rename_pk',
				from: pk(schema, tableName, pkName, [column]),
				to: pk(schema, tableName, named('pk_new'), [column]),
			},
		},

		create_fk: {
			needs: [...onColumn, 'referencedTable'],
			isCreate: true,
			statement: {
				type: 'create_fk',
				fk: fk(schema, tableName, fkName, [column], referencedTable, [referencedColumn]),
			},
		},
		drop_fk: {
			needs: [...onColumn, 'referencedTable', 'fk'],
			statement: { type: 'drop_fk', fk: fk(schema, tableName, fkName, [column], referencedTable, [referencedColumn]) },
		},
		rename_fk: {
			needs: [...onColumn, 'referencedTable', 'fk'],
			statement: {
				type: 'rename_fk',
				from: fk(schema, tableName, fkName, [column], referencedTable, [referencedColumn]),
				to: fk(schema, tableName, named('fk_new'), [column], referencedTable, [referencedColumn]),
			},
		},

		add_unique: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'add_unique', unique: unique(schema, tableName, uniqueName, [column]) },
		},
		drop_unique: {
			needs: [...onColumn, 'unique'],
			statement: { type: 'drop_unique', unique: unique(schema, tableName, uniqueName, [column]) },
		},
		rename_unique: {
			needs: [...onColumn, 'unique'],
			statement: {
				type: 'rename_unique',
				from: unique(schema, tableName, uniqueName, [column]),
				to: unique(schema, tableName, named('uq_new'), [column]),
			},
		},

		add_check: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'add_check', check: check(schema, tableName, checkName, checkValue) },
		},
		create_check: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_check', check: check(schema, tableName, checkName, checkValue) },
		},
		drop_check: {
			needs: [...onColumn, 'check'],
			statement: { type: 'drop_check', check: check(schema, tableName, checkName, checkValue) },
		},
		rename_check: {
			needs: [...onColumn, 'check'],
			statement: {
				type: 'rename_check',
				from: check(schema, tableName, checkName, checkValue),
				to: check(schema, tableName, named('ck_new'), checkValue),
			},
		},
		drop_constraint: {
			needs: [...onColumn, 'check'],
			statement: { type: 'drop_constraint', schema, table: tableName, constraint: checkName },
		},

		create_default: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_default', default: columnDefault(schema, tableName, defaultName, column) },
		},
		drop_default: {
			needs: [...onColumn, 'default'],
			statement: { type: 'drop_default', default: columnDefault(schema, tableName, defaultName, column) },
		},
		recreate_default: {
			needs: [...onColumn, 'default'],
			statement: {
				type: 'recreate_default',
				from: columnDefault(schema, tableName, defaultName, column),
				to: columnDefault(schema, tableName, defaultName, column, '((1))'),
			},
		},
		'recreate_default:renamed': {
			needs: [...onColumn, 'default'],
			statement: {
				type: 'recreate_default',
				from: columnDefault(schema, tableName, defaultName, column),
				to: columnDefault(schema, tableName, named('df_new'), column, '((1))'),
			},
		},

		create_view: {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_view', view: view(schema, viewName, definition), dependencies },
		},
		'create_view:schemabinding': {
			needs: onColumn,
			isCreate: true,
			statement: { type: 'create_view', view: view(schema, viewName, definition, bound), dependencies },
		},
		drop_view: {
			needs: [...onColumn, 'view'],
			statement: { type: 'drop_view', view: view(schema, viewName, definition) },
		},
		rename_view: {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'rename_view',
				from: view(schema, viewName, definition),
				to: view(schema, named('vw_new'), definition),
			},
		},
		alter_view: {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'alter_view',
				view: view(schema, viewName, definition, { checkOption: true }),
				diff: { schema, name: viewName, checkOption: { from: null, to: true } } as never,
				dependencies,
			},
		},
		'alter_view:schemabinding': {
			needs: [...onColumn, 'view'],
			statement: {
				type: 'alter_view',
				view: view(schema, viewName, definition, bound),
				diff: { schema, name: viewName, schemaBinding: { from: null, to: true } } as never,
				dependencies,
			},
		},
		move_view: {
			needs: [...onColumn, 'view', 'targetSchema'],
			statement: {
				type: 'move_view',
				fromSchema: schema,
				toSchema: targetSchema,
				view: view(targetSchema, viewName, definition),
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
