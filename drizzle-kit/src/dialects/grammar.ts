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
// is. Keywords and aliases are names here too, unless `isQuotedOnly` keeps only the paths whose parts are all
// quoted. A name before `(` calls a function, so it is not a path. A name after `::` or before a string literal
// is a type, which can be the row type of a table or a view but never a column.
const pathsIn = (value: string | null, isQuotedOnly = false) =>
	[...(value ?? '').matchAll(new RegExp(`'(?:[^']|'')*'|(?:${identifier})(?:\\s*\\.\\s*(?:${identifier}))*`, 'g'))]
		.filter(({ 0: path, index, input }) => !path.startsWith("'") && !/^\s*\(/.test(input.slice(index + path.length)))
		.map(({ 0: path, index, input }) => ({
			written: [...path.matchAll(new RegExp(identifier, 'g'))].map(([part]) => part),
			isType: /::\s*$/.test(input.slice(0, index)) || /^\s*'/.test(input.slice(index + path.length)),
		}))
		.filter(({ written }) => !isQuotedOnly || written.every((part) => part.startsWith('"')))
		.map(({ written, isType }) => ({
			parts: written.map((part) => part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase()),
			isType,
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
export type Dependencies = { tables: Named[]; views: Named[]; sequences: Named[]; columns: ColumnNamed[] };
type Text = string | null | undefined;

// The names that a parser reads from one SQL text. `sequences` holds the string literals of `nextval`, `currval`,
// `setval` and `::regclass`. A reader gives null for a text that it cannot parse.
export type TextNames = { relations: string[][]; columns: string[][]; sequences: string[] };
export type TextNamesReader = (text: string, isOfTable: boolean) => TextNames | null;

// The lists of a DDL that `dependenciesOf` reads, read one time for all texts. `order` is the position of a column
// in the column list, so that the result keeps the order of the DDL.
type DependencySource = {
	tables: Named[];
	views: Named[];
	sequences: Named[];
	columnsByTable: Map<string, { column: ColumnNamed; order: number }[]>;
};
const columnKey = (schema: string, table: string) => JSON.stringify([schema, table]);

// The tables, views, sequences and table columns of `ddl` that SQL texts name. A relation counts when its name
// ends a path. A bare name resolves through the search path, so it matches in every schema. A sequence counts when
// a string literal names it in `nextval`, `currval`, `setval` or a `::regclass` cast. A column counts when its
// table counts or when it belongs to `table`, the table that owns the texts. A column qualifier that is not a
// table of the texts can be an alias, so it matches every table.
// Drizzle quotes every name that it writes into the texts of a table, and an unquoted word there can be a
// function, a type or a keyword with the name of a column. So for such texts only quoted paths count.
// With `namesOf`, a text that it can parse gives its names from the parser: a relation is then a name in FROM or
// a type name, and a column is a column reference, quoted or not. The rules above read the other texts.
const dependenciesOf = (
	texts: Text[],
	ddl: DependencySource,
	table?: Named,
	namesOf?: TextNamesReader,
): Dependencies => {
	// Each text is read alone, because a name at the end of one text is not followed by the start of the next.
	const read = texts.filter((text) => text !== null && text !== undefined).map((text) => {
		const parsed = namesOf?.(text, table !== undefined);
		if (parsed) {
			return {
				...parsed,
				sequences: parsed.sequences.flatMap((it) => pathsIn(it).map((path) => path.parts)),
			};
		}
		const names = pathsIn(text, table !== undefined);
		const literals = [
			...text.matchAll(
				/(\b(?:nextval|currval|setval)\s*\(\s*)?('(?:[^']|'')*')(\s*::\s*regclass\b)?|"(?:[^"]|"")+"/gi,
			),
		].filter(([, call, literal, cast]) => literal && (call || cast));
		return {
			relations: names.map((it) => it.parts),
			columns: names.filter((it) => !it.isType).map((it) => it.parts),
			sequences: literals.flatMap(([, , literal]) =>
				pathsIn(literal!.slice(1, -1).replaceAll("''", "'")).map((it) => it.parts)
			),
		};
	});
	const relationPaths = read.flatMap((it) => it.relations);
	const paths = read.flatMap((it) => it.columns);
	const sequencePaths = read.flatMap((it) => it.sequences);
	if (relationPaths.length === 0 && paths.length === 0 && sequencePaths.length === 0) {
		return { tables: [], views: [], sequences: [], columns: [] };
	}
	const isNamedIn = (list: string[][]) => ({ schema, name }: Named) =>
		list.some((path) => path.at(-1) === name && (path.length === 1 || path.at(-2) === schema));
	const named = ({ schema, name }: Named) => ({ schema, name });
	// Each text that names something scans all relations. Group them by name if that shows up in a profile.
	const tables = ddl.tables.filter(isNamedIn(relationPaths)).map(named);
	const scope = table && !tables.some((it) => it.schema === table.schema && it.name === table.name)
		? [...tables, table]
		: tables;
	const tableNames = new Set(scope.map((it) => it.name));
	const columns = scope
		.flatMap((it) => ddl.columnsByTable.get(columnKey(it.schema, it.name)) ?? [])
		.filter(({ column }) =>
			paths.some((path) =>
				path.some((it, index) =>
					it === column.name
					&& (index === 0 || path[index - 1] === column.table || !tableNames.has(path[index - 1]!))
				)
			)
		)
		.sort((a, b) => a.order - b.order);
	return {
		tables,
		views: ddl.views.filter(isNamedIn(relationPaths)).map(named),
		sequences: ddl.sequences.filter(isNamedIn(sequencePaths)).map(named),
		columns: columns.map(({ column: { schema, table, name } }) => ({ schema, table, name })),
	};
};

// The names of `ddl` in the SQL texts of indexes, policies, views and the objects of a table. `ofTexts` reads the
// texts of an object of table `schema`.`table`. `namesOf` is the parser of the dialect, if it has one.
export const dependencyReader = (ddl: {
	tables: { list: () => Named[] };
	views: { list: () => Named[] };
	sequences: { list: () => Named[] };
	columns: { list: () => ColumnNamed[] };
}, namesOf?: TextNamesReader) => {
	const columnsByTable: DependencySource['columnsByTable'] = new Map();
	ddl.columns.list().forEach((column, order) => {
		const key = columnKey(column.schema, column.table);
		const group = columnsByTable.get(key);
		if (group) group.push({ column, order });
		else columnsByTable.set(key, [{ column, order }]);
	});
	const source: DependencySource = {
		tables: ddl.tables.list(),
		views: ddl.views.list(),
		sequences: ddl.sequences.list(),
		columnsByTable,
	};
	const ofTexts = (schema: string, table: string, ...texts: Text[]) =>
		dependenciesOf(texts, source, { schema, name: table }, namesOf);
	return {
		ofTexts,
		ofIndex: (index: {
			schema: string;
			table: string;
			where: Text;
			columns: { value: string; isExpression: boolean }[];
		}) =>
			ofTexts(
				index.schema,
				index.table,
				index.where,
				...index.columns.filter((it) => it.isExpression).map((it) => it.value),
			),
		ofPolicy: (policy: { schema: string; table: string; using: Text; withCheck: Text }) =>
			ofTexts(policy.schema, policy.table, policy.using, policy.withCheck),
		ofView: (view: { definition: Text }) => dependenciesOf([view.definition], source, undefined, namesOf),
	};
};
