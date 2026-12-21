import { isSameQuery, type SchemaDescription } from 'open-grammar/postgres/query';
import type { PostgresDDL } from './ddl';

// The tables with their columns, which the comparison needs because Postgres stores `*` as a list of columns.
// The columns have the order of the database (`ddl1`), and a column that the schema (`ddl2`) adds comes last,
// where ALTER TABLE puts it. Views are not listed, so each schema is partial.
const tablesInDatabaseOrder = (ddl1: PostgresDDL, ddl2: PostgresDDL): SchemaDescription => {
	const schemas = new Map<string, SchemaDescription['schemas'][number]['relations'][number][]>();
	for (const table of ddl2.tables.list()) {
		const names = ddl2.columns.list({ schema: table.schema, table: table.name }).map((column) => column.name);
		const stored = ddl1.columns.list({ schema: table.schema, table: table.name }).map((column) => column.name)
			.filter((name) => names.includes(name));
		const columns = [...stored, ...names.filter((name) => !stored.includes(name))].map((name) => ({ name }));
		schemas.set(table.schema, [...(schemas.get(table.schema) ?? []), { name: table.name, kind: 'table', columns }]);
	}
	return { schemas: [...schemas].map(([name, relations]) => ({ name, relations, isPartial: true })) };
};

// Postgres stores the query of a view in another form than the schema file has it. This compares the stored
// query with the query of the schema by meaning.
export const queryComparer = (ddl1: PostgresDDL, ddl2: PostgresDDL) => {
	let tables: SchemaDescription | undefined;
	return (stored: string, wanted: string) =>
		isSameQuery(stored, wanted, { schema: tables ??= tablesInDatabaseOrder(ddl1, ddl2) });
};
