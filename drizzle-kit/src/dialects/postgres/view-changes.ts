import type { SchemaDescription } from 'open-grammar/postgres/query';
import type { PostgresDDL } from './ddl';
import { typeTextOf } from './grammar';
import { isSameQuery, type SameQueryOptions } from './sql-compare';

// The tables with their columns and types, which the comparison needs because Postgres stores `*` as a list of columns
// and adds a cast to a column of another type.
// The columns have the order of the database (`ddl1`), and a column that the schema (`ddl2`) adds comes last,
// where ALTER TABLE puts it. Views are not listed, so each schema is partial.
const tablesInDatabaseOrder = (ddl1: PostgresDDL, ddl2: PostgresDDL): SchemaDescription => {
	const schemas = new Map<string, SchemaDescription['schemas'][number]['relations'][number][]>();
	for (const table of ddl2.tables.list()) {
		const types = new Map(
			ddl2.columns.list({ schema: table.schema, table: table.name }).map((it) => [it.name, typeTextOf(it)]),
		);
		const stored = ddl1.columns.list({ schema: table.schema, table: table.name }).map((column) => column.name)
			.filter((name) => types.has(name));
		// The set keeps the first position of a name.
		const columns = [...new Set([...stored, ...types.keys()])].map((name) => ({ name, type: types.get(name) }));
		schemas.set(table.schema, [...(schemas.get(table.schema) ?? []), { name: table.name, kind: 'table', columns }]);
	}
	return { schemas: [...schemas].map(([name, relations]) => ({ name, relations, isPartial: true })) };
};

// Postgres stores the query of a view in another form than the schema file has it. The function returns a comparison of
// two queries by meaning. With `isStrict`, a person wrote both queries, so each difference between them counts.
export const queryComparer = (ddl1: PostgresDDL, ddl2: PostgresDDL, isStrict: boolean) => {
	let tables: SchemaDescription | undefined;
	return (from: string, to: string, onParseError: SameQueryOptions['onParseError']) => {
		if (isStrict) return isSameQuery(from, to, { isStrict, onParseError });
		return isSameQuery(from, to, { schema: tables ??= tablesInDatabaseOrder(ddl1, ddl2), onParseError });
	};
};
