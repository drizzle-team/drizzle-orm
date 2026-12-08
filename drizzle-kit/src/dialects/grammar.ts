export const escapeForSqlDefault = (input: string, mode: 'default' | 'pg-arr' = 'default') => {
	let value = input.replace(/\\/g, '\\\\').replace(/'/g, "''");
	if (mode === 'pg-arr') value = value.replaceAll('"', '\\"');
	return value;
};

export const unescapeFromSqlDefault = (input: string, mode: 'default' | 'arr' = 'default') => {
	let res = input.replace(/\\"/g, '"').replace(/\\\\/g, '\\');

	if (mode === 'arr') return res;
	return res.replace(/''/g, "'");
};

export const escapeForTsLiteral = (input: string) => {
	return JSON.stringify(input);
};

/**
 * Escapes raw sql so it can be embedded into a `sql` template literal of a generated file,
 * a backslash of a sql escape sequence(`_utf8mb4\'\'`) would otherwise be eaten by TypeScript
 */
export const escapeForSqlTemplate = (sql: string) => {
	return sql.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
};

export const numberForTs = (value: string): { mode: 'number' | 'bigint'; value: string } => {
	const check = Number(value);
	if (Number.isNaN(check)) return { mode: 'number', value: `sql\`${escapeForSqlTemplate(value)}\`` };

	if (check >= Number.MIN_SAFE_INTEGER && check <= Number.MAX_SAFE_INTEGER) return { mode: 'number', value: value };
	return { mode: 'bigint', value: `${value}n` };
};

// numeric precision can be bigger than 9 as it was before here
export const parseParams = (type: string) => {
	return type.match(/\(((?:\d+(?:\s*,\s*\d+)*)|max)\)/i)?.[1].split(',').map((x) => x.trim()) ?? [];
};

const identifier = String.raw`"(?:[^"]|"")+"|[A-Za-z_][\w$]*`;

// The dotted names in a SQL expression, each split into its parts: `"app"."users"` gives ["app", "users"]. The
// text of a string literal is not a name. SQL folds an unquoted name to lowercase and keeps a quoted name as it
// is. Keywords and aliases are names here too. A name before `(` calls a function, so it is not a path. A name
// after `::` or before a string literal is a type, which can be the row type of a table or a view but never a
// column.
const pathsIn = (value: string | null) =>
	[...(value ?? '').matchAll(new RegExp(`'(?:[^']|'')*'|(?:${identifier})(?:\\s*\\.\\s*(?:${identifier}))*`, 'g'))]
		.filter(({ 0: path, index, input }) => !path.startsWith("'") && !/^\s*\(/.test(input.slice(index + path.length)))
		.map(({ 0: path, index, input }) => ({
			parts: [...path.matchAll(new RegExp(identifier, 'g'))].map(([part]) =>
				part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase()
			),
			isType: /::\s*$/.test(input.slice(0, index)) || /^\s*'/.test(input.slice(index + path.length)),
		}));

// The columns of table `schema`.`table` that a CHECK expression references. Only names that are real columns
// of the table count, so a keyword, a type name or a function is never mistaken for a column.
export const columnsOfCheck = (
	value: string,
	ddl: { columns: { list: (where: { schema: string; table: string }) => { name: string }[] } },
	schema: string,
	table: string,
): string[] => {
	const columns = new Set(ddl.columns.list({ schema, table }).map((it) => it.name));
	return [...new Set(pathsIn(value).flatMap((it) => (it.isType ? [] : it.parts)))].filter((it) => columns.has(it));
};

type Named = { schema: string; name: string };
type ColumnNamed = Named & { table: string };
export type ViewDependencies = { tables: Named[]; views: Named[]; columns: ColumnNamed[] };

// The tables, views and table columns of `ddl` that a view definition names. A relation counts when its name
// ends a path. A bare name resolves through the search path, so it matches in every schema. A column counts only
// when its table counts. A column qualifier that is not a table of the definition can be an alias, so it matches
// every table.
export const dependenciesOfView = (
	definition: string | null,
	ddl: { tables: { list: () => Named[] }; views: { list: () => Named[] }; columns: { list: () => ColumnNamed[] } },
): ViewDependencies => {
	const names = pathsIn(definition);
	const paths = names.filter((it) => !it.isType).map((it) => it.parts);
	const isRelationNamed = ({ schema, name }: Named) =>
		names.some(({ parts }) => parts.at(-1) === name && (parts.length === 1 || parts.at(-2) === schema));
	const named = ({ schema, name }: Named) => ({ schema, name });
	const tables = ddl.tables.list().filter(isRelationNamed).map(named);
	const tableNames = new Set(tables.map((it) => it.name));
	const columns = ddl.columns.list().filter((column) =>
		tables.some((it) => it.schema === column.schema && it.name === column.table)
		&& paths.some((path) =>
			path.some((it, index) =>
				it === column.name
				&& (index === 0 || path[index - 1] === column.table || !tableNames.has(path[index - 1]!))
			)
		)
	);
	return {
		tables,
		views: ddl.views.list().filter(isRelationNamed).map(named),
		columns: columns.map(({ schema, table, name }) => ({ schema, table, name })),
	};
};
