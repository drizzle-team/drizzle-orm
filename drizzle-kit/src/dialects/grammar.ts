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

// The columns of table `schema`.`table` that a CHECK expression references. Only names that are real columns
// of the table count, so a keyword, a type name or a function is never mistaken for a column. The text of a
// string literal is not a name. SQL folds an unquoted name to lowercase and keeps a quoted name as it is.
export const columnsOfCheck = (
	value: string,
	ddl: { columns: { list: (where: { schema: string; table: string }) => { name: string }[] } },
	schema: string,
	table: string,
): string[] => {
	const names = new Set(ddl.columns.list({ schema, table }).map((it) => it.name));
	const found = new Set<string>();
	for (const [, quoted, unquoted] of (value ?? '').matchAll(/'(?:[^']|'')*'|"((?:[^"]|"")+)"|([A-Za-z_][\w$]*)/g)) {
		const name = quoted !== undefined ? quoted.replaceAll('""', '"') : unquoted?.toLowerCase();
		if (name !== undefined && names.has(name)) found.add(name);
	}
	return [...found];
};
