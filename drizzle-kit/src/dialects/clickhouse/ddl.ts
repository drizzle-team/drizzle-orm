import type { Alter } from '../dialect';
import { create } from '../dialect';

export const createDDL = () =>
	create({
		tables: { name: 'string' },
		columns: {
			table: 'string',
			name: 'string',
			type: 'string',
		},
	}, {
		identity: {
			tables: (r) => JSON.stringify([r.name]),
			columns: (r) => JSON.stringify([r.table, r.name]),
		},
		edges: {
			columns: [{ to: 'tables', map: { name: 'table' } }],
		},
	});

export type ClickhouseDDL = ReturnType<typeof createDDL>;

export type ClickhouseEntities = NonNullable<ClickhouseDDL['$entities']>;
export type ClickhouseEntity = ClickhouseEntities[keyof ClickhouseEntities];

export type DiffEntities = { [K in keyof ClickhouseEntities]: Alter<ClickhouseEntities[K]> };

export type Column = ClickhouseEntities['columns'];

export type Table = {
	name: string;
	columns: Column[];
};

export type InterimColumn = Omit<Column, 'primaryKey'>;

export interface InterimSchema {
	tables: ClickhouseEntities['tables'][];
	columns: InterimColumn[];
}

export const tableFromDDL = (
	table: ClickhouseEntities['tables'],
	ddl: ClickhouseDDL,
): Table => {
	const filter = { table: table.name } as const;
	const columns = ddl.columns.list(filter);
	return {
		...table,
		columns,
	};
};

interface TableDuplicate {
	type: 'table_name_duplicate';
	name: string;
}
interface ColumnDuplicate {
	type: 'column_name_duplicate';
	table: string;
	name: string;
}

export type SchemaError =
	| TableDuplicate
	| ColumnDuplicate;

interface PolicyNotLinked {
	type: 'policy_not_linked';
	policy: string;
}
export type SchemaWarning = PolicyNotLinked;

export const fromEntities = (entities: ClickhouseEntity[]) => {
	const ddl = createDDL();
	for (const it of entities) {
		ddl.entities.push(it);
	}

	return ddl;
};

export const interimToDDL = (
	schema: InterimSchema,
): { ddl: ClickhouseDDL; errors: SchemaError[] } => {
	const ddl = createDDL();
	const errors: SchemaError[] = [];

	for (const it of schema.tables) {
		const res = ddl.tables.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'table_name_duplicate',
				name: it.name,
			});
		}
	}

	for (const column of schema.columns) {
		const res = ddl.columns.push(column);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'column_name_duplicate',
				table: column.table,
				name: column.name,
			});
		}
	}

	for (const it of ddl.entities.list()) {
		if (!ddl.entities.validate(it)) {
			throw new Error(`Invalid entity: ${JSON.stringify(it)}`);
		}
	}

	return { ddl, errors };
};
