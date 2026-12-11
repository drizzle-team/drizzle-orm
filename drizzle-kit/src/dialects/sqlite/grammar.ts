import { assertUnreachable, trimChar } from '../../utils';
import { parse, stringify } from '../../utils/when-json-met-bigint';
import { escapeForSqlTemplate, escapeForTsLiteral } from '../grammar';
import type { Column, DiffEntities, ForeignKey } from './ddl';
import type { Import } from './typescript';

const viewAsStatementRegex = new RegExp(`\\bAS\\b\\s+(WITH.+|SELECT.+)$`, 'is'); // 'i' for case-insensitive, 's' for dotall mode

// https://github.com/drizzle-team/drizzle-orm/issues/6408
// https://www.sqlite.org/lang_altertable.html:
// "The column may not have a default value of CURRENT_TIME, CURRENT_DATE,
// CURRENT_TIMESTAMP, or an expression in parentheses."
// But adding this column to existing table with data is not allowed. Table needs to be recreated
// For generate there is no way to know if there is a data inside the table
// possible enhancement will be to ask user if they want to recreate table or just add this column
// A literal in parentheses is still constant for sqlite: (1), (-1.5), ('abc'), (x'ab'), (null), (true), ((1))
// Everything else (functions, operators, CURRENT_*, CAST, COLLATE, ...) is treated as non-constant
export const isNonConstantDefault = (def: string | null | undefined): boolean => {
	if (!def) return false;

	let it = def.trim();
	// strip all '()' in the default
	while (it.startsWith('(') && it.endsWith(')')) it = it.slice(1, -1).trim();

	// matches the whole default (case-insensitive) against one of the sqlite literals:
	// - decimal number with optional sign, fraction and exponent: 1, -1, +1, 1.5, 1., .5, 1e5, -1.5E-3
	// - hex integer with optional sign: 0x1A, -0x1A
	// - string, '' is an escaped quote: 'abc', 'it''s', '', '{"a":1}', 'a (b)'
	// - blob: X'AB', x''
	// - NULL, TRUE, FALSE
	// Bare identifiers (DEFAULT abc is stored as string 'abc') are constant for sqlite, but not matched here,
	// so they are treated as non-constant, which only costs an unneeded table recreate
	return !/^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[+-]?0x[0-9a-f]+|'(?:[^']|'')*'|x'[0-9a-f]*'|null|true|false)$/i
		.test(it);
};

/**
 * Removes SQL comments (line comments and block comments) from a DDL string so
 * parsers don't pick up commented-out constraints.
 * String literals (single/double quotes, backticks, `[...]`) are preserved untouched.
 */
export const stripSqlComments = (sql: string): string => {
	let result = '';
	let i = 0;
	const len = sql.length;

	while (i < len) {
		const char = sql[i];

		// string / identifier literals — copy verbatim until the matching close
		if (char === "'" || char === '"' || char === '`' || char === '[') {
			const close = char === '[' ? ']' : char;
			result += char;
			i++;
			while (i < len) {
				result += sql[i];
				// handle doubled-quote escaping (e.g. '' inside a '...' literal)
				if (sql[i] === close) {
					if (close !== ']' && sql[i + 1] === close) {
						result += sql[i + 1];
						i += 2;
						continue;
					}
					i++;
					break;
				}
				i++;
			}
			continue;
		}

		// line comment
		if (char === '-' && sql[i + 1] === '-') {
			while (i < len && sql[i] !== '\n') i++;
			continue;
		}

		// block comment
		if (char === '/' && sql[i + 1] === '*') {
			i += 2;
			while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
			i += 2;
			continue;
		}

		result += char;
		i++;
	}

	return result;
};

export const nameForForeignKey = (fk: Pick<ForeignKey, 'table' | 'columns' | 'tableTo' | 'columnsTo'>) => {
	return `fk_${fk.table}_${fk.columns.join('_')}_${fk.tableTo}_${fk.columnsTo.join('_')}_fk`;
};

export const nameForUnique = (table: string, columns: string[]) => {
	return `${table}_${columns.join('_')}_unique`;
};

export const nameForPk = (table: string) => {
	return `${table}_pk`;
};

export interface SqlType<MODE = unknown> {
	is(type: string): boolean;
	drizzleImport(): Import;
	defaultFromDrizzle(value: unknown, mode?: MODE): Column['default'];
	defaultFromIntrospect(value: string, type?: string): Column['default'];
	toTs(
		value: Column['default'],
		type: string,
	): { def: string; options?: Record<string, string | number | boolean>; customType?: string } | string;
}

const intAffinities = [
	'int',
	'integer',
	'tiniint',
	'smallint',
	'mediumint',
	'bigint',
	'unsigned big int',
	'int2',
	'int8',
];

export const Int: SqlType<'timestamp' | 'timestamp_ms'> = {
	is(type) {
		return intAffinities.indexOf(type.toLowerCase()) >= 0;
	},
	drizzleImport: () => 'integer',
	defaultFromDrizzle: (value, mode) => {
		// if (typeof value === 'boolean') {
		// 	return value ? '1' : '0';
		// }

		if (typeof value === 'bigint') {
			return `'${value.toString()}'`;
		}

		if (value instanceof Date) {
			const v = mode === 'timestamp' ? value.getTime() / 1000 : value.getTime();
			return v.toFixed(0);
		}

		return String(value);
	},
	defaultFromIntrospect: (value) => {
		const it = trimChar(value, "'");
		const check = Number(it);
		if (Number.isNaN(check)) return value; // unknown
		if (check >= Number.MIN_SAFE_INTEGER && check <= Number.MAX_SAFE_INTEGER) return it;
		return it; // bigint
	},
	toTs: (value) => {
		if (!value) return '';

		if (value === 'true' || value === 'false') {
			return { def: value, options: { mode: 'boolean' } };
		}

		const check = Number(value);
		if (Number.isNaN(check)) return `sql\`${escapeForSqlTemplate(value)}\``; // unknown
		if (check >= Number.MIN_SAFE_INTEGER && check <= Number.MAX_SAFE_INTEGER) return value;
		return `${value}n`; // bigint
	},
};

const realAffinities = [
	'real',
	'double',
	'double precision',
	'float',
];

export const Real: SqlType = {
	is: function(type: string): boolean {
		return realAffinities.indexOf(type.toLowerCase()) >= 0;
	},
	drizzleImport: function(): Import {
		return 'real';
	},
	defaultFromDrizzle: function(value: unknown): Column['default'] {
		return String(value);
	},
	defaultFromIntrospect: function(value: string): Column['default'] {
		return value;
	},
	toTs: function(value: Column['default']): string {
		if (!value) return '';

		const check = Number(value);

		if (Number.isNaN(check)) return `sql\`${value}\``; // unknown
		return value;
	},
};

const numericAffinities = [
	'numeric',
	'decimal',
	'boolean',
	'date',
	'datetime',
];
export const Numeric: SqlType = {
	is: function(type: string): boolean {
		const lowered = type.toLowerCase();

		return numericAffinities.indexOf(lowered) >= 0
			|| lowered.startsWith('numeric(')
			|| lowered.startsWith('decimal(');
	},
	drizzleImport: function(): Import {
		return 'numeric';
	},
	defaultFromDrizzle: function(value: unknown, _mode?: unknown): Column['default'] {
		if (typeof value === 'string') return `'${value}'`;
		if (typeof value === 'bigint') return `'${value.toString()}'`;
		if (typeof value === 'number') return `${value.toString()}`;
		throw new Error(`unexpected: ${value} ${typeof value}`);
	},
	defaultFromIntrospect: function(value: string, type: string): Column['default'] {
		const lowered = type.toLowerCase();

		// https://github.com/drizzle-team/drizzle-orm/issues/6182
		// when user creates
		// column BOOLEAN default false -> sqlite accepts it
		// BOOLEAN is changed to numeric on introspect and false,true are stored in db as 0,1
		// need to convert them
		if (lowered.startsWith('boolean') || lowered.startsWith('numeric')) {
			return value.toLowerCase() === 'true'
				? '1'
				: value.toLowerCase() === 'false'
				? '0'
				: value;
		}

		return value;
	},
	toTs: function(value: Column['default']) {
		if (!value) return '';
		const check = Number(value);

		if (Number.isNaN(check)) return { def: `sql\`${value}\`` }; // unknown
		if (check >= Number.MIN_SAFE_INTEGER && check <= Number.MAX_SAFE_INTEGER) {
			return { def: value, options: { mode: 'number' } };
		}
		return { def: `${value}n`, options: { mode: 'bigint' } }; // bigint
	},
};

const textAffinities = [
	'text',
	'character',
	'varchar',
	'varying character',
	'nchar',
	'native character',
	'nvarchar',
	'clob',
];

export const Text: SqlType = {
	is: function(type: string): boolean {
		const lowered = type.toLowerCase();
		return textAffinities.indexOf(lowered) >= 0
			|| lowered.startsWith('text(')
			|| lowered.startsWith('character(')
			|| lowered.startsWith('varchar(')
			|| lowered.startsWith('varying character(')
			|| lowered.startsWith('nchar(')
			|| lowered.startsWith('native character(')
			|| lowered.startsWith('nvarchar(')
			|| lowered.startsWith('clob(');
	},
	drizzleImport: function(): Import {
		return 'text';
	},
	defaultFromDrizzle: function(value: unknown, _mode?: unknown): Column['default'] {
		let result: string;
		if (typeof value === 'string') result = value.replaceAll('\\', '\\\\').replaceAll("'", "''");
		else if (typeof value === 'object' || Array.isArray(value)) {
			result = stringify(value, (_, value) => {
				if (typeof value !== 'string') return value;
				return value.replaceAll("'", "''");
			});
		} else {
			throw new Error(`unexpected default: ${value}`);
		}
		return `'${result}'`;
	},
	defaultFromIntrospect: function(value: string): Column['default'] {
		return value;
	},
	toTs: function(value: Column['default']) {
		if (value === null) return '';
		if (!value.startsWith("'")) return `sql\`${escapeForSqlTemplate(value)}\``; // CURRENT_TIMESTAMP

		try {
			const parsed = parse(trimChar(value, "'"), (_, v) => {
				if (typeof v === 'string') {
					return v.replaceAll("''", "'");
				}
				return v;
			});

			return {
				def: stringify(parsed, undefined, undefined, true)!,
				options: { mode: 'json' },
			};
		} catch {}

		const escaped = trimChar(value, "'").replaceAll("''", "'").replaceAll('"', '\\"');
		return `"${escaped}"`;
	},
};

export const Blob: SqlType = {
	is: function(type: string): boolean {
		const lowered = type.toLowerCase();
		return lowered === 'blob' || lowered.startsWith('blob');
	},
	drizzleImport: function(): Import {
		return 'blob';
	},
	defaultFromDrizzle: function(value: unknown): Column['default'] {
		if (typeof value === 'bigint') return `'${value.toString()}'`;
		if (typeof Buffer !== 'undefined' && typeof Buffer.isBuffer === 'function' && Buffer.isBuffer(value)) {
			return `X'${value.toString('hex').toUpperCase()}'`;
		}
		if (Array.isArray(value) || typeof value === 'object') {
			return Text.defaultFromDrizzle(value);
		}
		throw new Error('unexpected');
	},
	defaultFromIntrospect: function(value: string) {
		return value;
	},
	toTs: function(value, type) {
		if (value === null) return '';

		if (typeof Buffer !== 'undefined' && value.startsWith("X'")) {
			const parsed = Buffer.from(value.slice(2, value.length - 1), 'hex').toString('utf-8');
			const escaped = parsed.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
			return `Buffer.from("${escaped}")`;
		}

		try {
			const trimmed = trimChar(value, "'");
			const num = Number(trimmed);
			if (!Number.isNaN(num)) {
				if (num >= Number.MIN_SAFE_INTEGER && num <= Number.MAX_SAFE_INTEGER) {
					return String(num);
				} else {
					return `${trimmed}n`;
				}
			}
		} catch {}

		return Text.toTs(value, type);
	},
};

export const Custom: SqlType = {
	is: (_type: string) => {
		throw Error('Mocked');
	},
	drizzleImport: () => 'customType',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	toTs: function(value, type) {
		if (!value) return { def: '', customType: type };
		const escaped = escapeForTsLiteral(value);
		return { def: escaped, customType: type };
	},
};

export const typeFor = (sqlType: string): SqlType => {
	if (Int.is(sqlType)) return Int;
	if (Real.is(sqlType)) return Real;
	if (Numeric.is(sqlType)) return Numeric;
	if (Text.is(sqlType)) return Text;
	if (Blob.is(sqlType)) return Blob;

	// If no specific type matches, default to Custom
	return Custom;
};

// https://www.sqlite.org/datatype3.html
export function sqlTypeFrom(sqlType: string): string {
	const lowered = sqlType.toLowerCase();
	if (
		[
			'int',
			// 'integer', redundant
			// 'integer auto_increment', redundant
			'tinyint',
			'smallint',
			'mediumint',
			'bigint',
			'unsigned big int',
			// 'int2', redundant
			// 'int8', redundant
		].some((it) => lowered.startsWith(it))
	) {
		return 'integer';
	}

	if (
		[
			'character',
			'varchar',
			'varying character',
			'national varying character',
			'nchar',
			'native character',
			'nvarchar',
			'text',
			'clob',
		].some((it) => lowered.startsWith(it))
	) {
		const match = lowered.match(/\d+/);

		if (match) {
			return `text(${match[0]})`;
		}

		return 'text';
	}

	if (lowered.startsWith('blob')) {
		return 'blob';
	}

	if (
		['real', 'double', 'double precision', 'float'].some((it) => lowered.startsWith(it))
	) {
		return 'real';
	}

	// https://www.sqlite.org/datatype3.html -> 3.1.1. Affinity Name Examples
	if (
		['numeric', 'decimal', 'boolean', 'date', 'datetime'].some((it) => lowered.startsWith(it))
	) {
		return 'numeric';
	}

	return sqlType;
}

export const parseDefault = (type: string, it: string): Column['default'] => {
	if (it === null) return null;
	const grammarType = typeFor(type);

	if (grammarType) return grammarType.defaultFromIntrospect(it, type);

	const trimmed = trimChar(it, "'");

	if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
		const n = Number(it);

		if (n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER) {
			return trimmed;
		}
		return `'${trimmed}'`;
	}

	// TODO: handle where and need tests??
	if (['CURRENT_TIME', 'CURRENT_DATE', 'CURRENT_TIMESTAMP'].includes(it)) {
		return `(${it})`;
	}
	return `(${it})`;
};

export const parseViewSQL = (sql: string) => {
	const match = sql.match(viewAsStatementRegex);
	return match ? match[1] : null;
};

export interface Generated {
	as: string;
	type: 'stored' | 'virtual';
}

export function extractGeneratedColumns(rawInput: string): Record<string, Generated> {
	const input = stripSqlComments(rawInput);
	const columns: Record<string, Generated> = {};
	const regex = /["'`[]?(\w+)["'`\]]?\s+(\w+)\s+GENERATED\s+ALWAYS\s+AS\s*\(/gi;

	let match: RegExpExecArray | null;
	while ((match = regex.exec(input)) !== null) {
		const columnName = match[1];
		let startIndex = regex.lastIndex - 1; // position of '('
		let depth = 1;
		let endIndex = startIndex + 1;

		// Find matching closing parenthesis
		while (endIndex < input.length && depth > 0) {
			const char = input[endIndex];
			if (char === '(') depth++;
			else if (char === ')') depth--;
			endIndex++;
		}

		const expression = input.slice(startIndex, endIndex).trim();

		// Find STORED/VIRTUAL type after the expression
		const afterExpr = input.slice(endIndex);
		const typeMatch = afterExpr.match(/\b(STORED|VIRTUAL)\b/i);
		const type = typeMatch ? typeMatch[1].toLowerCase() as Generated['type'] : 'virtual';

		columns[columnName] = {
			as: expression,
			type,
		};
	}
	return columns;
}

export const omitSystemTables = () => {
	// ['__drizzle_migrations', `'\\_cf\\_%'`, `'\\_litestream\\_%'`, `'libsql\\_%'`, `'sqlite\\_%'`];
	return true;
};

interface IParsedIndex {
	/** column names and expressions of the index, in the order they were declared */
	columns: string[];
	/** predicate of a partial index */
	where: string | null;
}

/**
 * Parses `CREATE [UNIQUE] INDEX [name] ON [table] (<columns>) [WHERE <predicate>]`.
 * `pragma_index_info` reports NULL as a name of an expression column, so the ddl
 * is the only source of the expression itself
 */
export function parseSqliteIndex(rawSql: string): IParsedIndex {
	const sql = stripSqlComments(rawSql).replace(/(\r\n|\n|\r)/gm, ' ');
	const result: IParsedIndex = { columns: [], where: null };

	let started = false; // the column list starts at the first paren of the statement
	let depth = 0;
	let quote: string | null = null;
	let column = '';
	let i = 0;

	const push = () => {
		const trimmed = column.trim();
		if (trimmed) result.columns.push(trimmed);
		column = '';
	};

	for (; i < sql.length; i++) {
		const char = sql[i];

		if (quote) {
			if (started) column += char;
			if (char !== quote) continue;
			// handle doubled-quote escaping (e.g. "" inside a "..." identifier)
			if (quote !== ']' && sql[i + 1] === quote) {
				if (started) column += sql[i + 1];
				i += 1;
				continue;
			}
			quote = null;
			continue;
		}

		if (char === "'" || char === '"' || char === '`' || char === '[') {
			quote = char === '[' ? ']' : char;
			if (started) column += char;
			continue;
		}

		if (char === '(') {
			depth += 1;
			if (started) column += char;
			started = true;
			continue;
		}

		if (char === ')') {
			depth -= 1;
			if (depth === 0) {
				push();
				break;
			}
			column += char;
			continue;
		}

		if (char === ',' && depth === 1) {
			push();
			continue;
		}

		if (started) column += char;
	}

	if (!started) return result; // not a valid CREATE INDEX statement

	const where = sql.slice(i + 1).match(/^\s*WHERE\s+([\s\S]+?)\s*;?\s*$/i);
	result.where = where ? where[1] : null;

	return result;
}

/**
 * Tells whether a key part of an index ddl is a plain reference to `column`, `\`code\``, `[code]`,
 * `"code"` and `code` all reference the same column, while `code DESC` or `lower(code)` do not
 */
export const isColumnRef = (keyPart: string, column: string) => {
	const unquoted = keyPart.replace(/^(?:\[|`|")/, '').replace(/(?:\]|`|")$/, '');
	return unquoted.toLowerCase() === column.toLowerCase();
};

interface IParseResult {
	uniques: { name: string | null; columns: string[] }[];
	pk: { name: string | null; columns: string[] };
	checks: { name: string | null; value: string }[];
}

/**
 * Parses a SQLite DDL string to find primary key and unique constraints
 * Handles quoted with [], ``, "", or no quotes
 */
export function parseSqliteDdl(rawDdl: string): IParseResult {
	const ddl = stripSqlComments(rawDdl);
	const result: IParseResult = {
		pk: { name: null, columns: [] },
		uniques: [],
		checks: [],
	};

	const cleanIdentifier = (identifier: string): string => {
		return identifier.trim().replace(/^(?:\[|`|")/, '').replace(/(?:\]|`|")$/, '');
	};

	const parseColumns = (columnsStr: string): string[] => {
		return columnsStr.split(',').map((c) => cleanIdentifier(c));
	};

	const normalizedDdl = ddl.replace(/(\r\n|\n|\r)/gm, ' ').replace(/\s+/g, ' ');
	const bodyMatch = normalizedDdl.match(/CREATE\s+TABLE.*?\((.*)\)/i);
	if (!bodyMatch) {
		return result; // Not a valid CREATE TABLE statement
	}
	let tableBody = bodyMatch[1];

	const ident = '(?:\\[[^\\]]+\\]|`[^`]+`|"[^"]+"|[\\w_]+)';

	// find CHECK constraints (named + unnamed, table-level or inline) and strip them, like the
	// UNIQUE/PK handling below, so the column split isn't confused by commas inside the expression.
	// The nested `\(...\)` alternative tolerates parens in the expression (e.g. `length(trim(a)) > 0`).
	const checkRegex = new RegExp(
		`(?:CONSTRAINT\\s+(${ident})\\s+)?CHECK\\s*\\(((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*)\\)`,
		'gi',
	);
	tableBody = tableBody.replace(checkRegex, (_match, name, value) => {
		result.checks.push({ name: name ? cleanIdentifier(name) : null, value: value.trim() });
		return '';
	});

	// find table level UNIQUE constraints
	const uniqueConstraintRegex = new RegExp(`CONSTRAINT\\s+(${ident})\\s+UNIQUE\\s*\\(([^)]+)\\)`, 'gi');
	tableBody = tableBody.replace(uniqueConstraintRegex, (match, name, columns) => {
		result.uniques.push({ name: cleanIdentifier(name), columns: parseColumns(columns) });
		return ''; // remove the matched constraint from the string
	});

	// find table level PRIMARY KEY constraint
	const pkConstraintRegex = new RegExp(`CONSTRAINT\\s+(${ident})\\s+PRIMARY\\s+KEY\\s*\\(([^)]+)\\)`, 'i');
	tableBody = tableBody.replace(pkConstraintRegex, (match, name, columns) => {
		result.pk = { name: cleanIdentifier(name), columns: parseColumns(columns) };
		return ''; // remove the matched constraint from the string
	});

	// split the remaining body into individual definition parts
	const definitions = tableBody.split(',').filter((def) => def.trim() !== '');

	const inlineConstraintNameRegex = new RegExp(`CONSTRAINT\\s+(${ident})`, 'i');
	for (const def of definitions) {
		const trimmedDef = def.trim();

		// find inline PRIMARY KEY
		const inlinePkRegex = new RegExp(`^(${ident})\\s+.*\\bPRIMARY\\s+KEY\\b`, 'i');
		const pkMatch = trimmedDef.match(inlinePkRegex);
		if (pkMatch) {
			const pkColumn = cleanIdentifier(pkMatch[1]);
			// check for an inline constraint name -> `id INT CONSTRAINT pk_id PRIMARY KEY`
			const pkNameMatch = trimmedDef.match(inlineConstraintNameRegex);
			result.pk = { name: pkNameMatch ? cleanIdentifier(pkNameMatch[1]) : null, columns: [pkColumn] };
		}

		// find inline UNIQUE
		const inlineUniqueRegex = new RegExp(`^(${ident})\\s+.*\\bUNIQUE\\b`, 'i');
		const uniqueMatch = trimmedDef.match(inlineUniqueRegex);
		if (uniqueMatch) {
			const uqColumn = cleanIdentifier(uniqueMatch[1]);
			const alreadyExists = result.uniques.some((u) => u.columns.length === 1 && u.columns[0] === uqColumn);
			const uqNameMatch = trimmedDef.match(inlineConstraintNameRegex);
			const uqName = uqNameMatch ? cleanIdentifier(uqNameMatch[1]) : null;
			if (!alreadyExists) {
				result.uniques.push({ name: uqName, columns: [uqColumn] });
			}
		}
	}

	return result;
}

interface IFkConstraint {
	name: string | null;
	fromTable: string; // The table where the FK is defined
	toTable: string; // The table being referenced
	fromColumns: string[]; // Columns in the current table
	toColumns: string[]; // Columns in the referenced table
}
/**
 * Parses a SQLite DDL string to find all foreign key constraints
 */
export function parseSqliteFks(ddl: string): IFkConstraint[] {
	const results: IFkConstraint[] = [];

	const cleanIdentifier = (identifier: string): string => {
		return identifier.trim().replace(/^(?:\[|`|")/, '').replace(/(?:\]|`|")$/, '');
	};

	const parseColumns = (columnsStr: string): string[] => {
		return columnsStr.split(',').map((c) => cleanIdentifier(c));
	};

	const normalizedDdl = ddl.replace(/(\r\n|\n|\r)/gm, ' ').replace(/\s+/g, ' ');

	// find the name of the table being created (the "from" table)
	const ident = '(?:\\[[^\\]]+\\]|`[^`]+`|"[^"]+"|[\\w_]+)';
	const fromTableMatch = normalizedDdl.match(
		new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${ident})`, 'i'),
	);
	if (!fromTableMatch) {
		return results; // Not a valid CREATE TABLE statement
	}
	const fromTable = cleanIdentifier(fromTableMatch[1]);

	const bodyMatch = normalizedDdl.match(/\((.*)\)/i);
	if (!bodyMatch) {
		return results;
	}
	let tableBody = bodyMatch[1];

	// find and remove all table level FOREIGN KEY constraints
	const tableFkRegex = new RegExp(
		`(?:CONSTRAINT\\s+(${ident})\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s+REFERENCES\\s+(${ident})(?:\\s*\\(([^)]+)\\))?`,
		'gi',
	);

	tableBody = tableBody.replace(tableFkRegex, (match, name, fromCols, refTable, toCols) => {
		results.push({
			name: name ? cleanIdentifier(name) : null,
			fromTable: fromTable,
			toTable: cleanIdentifier(refTable),
			fromColumns: parseColumns(fromCols),
			toColumns: toCols ? parseColumns(toCols) : [],
		});
		return ''; // Remove from DDL body
	});

	// find inline REFERENCES on the cleaned string
	const definitions = tableBody.split(',').filter((def) => def.trim() !== '');

	for (const def of definitions) {
		const trimmedDef = def.trim();

		const inlineFkRegex = new RegExp(
			`^(${ident}).*?\\s+REFERENCES\\s+(${ident})(?:\\s*\\(([^)]+)\\))?`,
			'i',
		);
		const inlineMatch = trimmedDef.match(inlineFkRegex);

		if (inlineMatch) {
			const fromColumn = cleanIdentifier(inlineMatch[1]);
			const toTable = cleanIdentifier(inlineMatch[2]);
			const toColumn = inlineMatch[3] ? cleanIdentifier(inlineMatch[3]) : null;

			const nameMatch = trimmedDef.match(new RegExp(`CONSTRAINT\\s+(${ident})`, 'i'));

			results.push({
				name: nameMatch ? cleanIdentifier(nameMatch[1]) : null,
				fromTable: fromTable,
				toTable: toTable,
				fromColumns: [fromColumn],
				toColumns: toColumn ? [toColumn] : [],
			});
		}
	}

	return results;
}

// for integer mode timestamp | timestamp_ms
function compareIntegerTimestamps(from: string, to: string): boolean {
	from = trimChar(trimChar(from, "'"), '"');
	to = trimChar(trimChar(to, "'"), '"');

	const mappedFrom: number | string = /^\d+$/.test(from) ? Number(from) : from;
	const mappedTo: number | string = /^\d+$/.test(to) ? Number(to) : to;

	let timestampFrom = new Date(mappedFrom).getTime();
	let timestampTo = new Date(mappedTo).getTime();
	if (timestampFrom === timestampTo) return true;

	if (typeof mappedFrom === 'number') {
		timestampFrom = new Date(Number(from) * 1000).getTime();

		return timestampFrom === timestampTo;
	}

	if (typeof mappedTo === 'number') {
		timestampTo = new Date(Number(to) * 1000).getTime();

		return timestampFrom === timestampTo;
	}

	return false;
}
// for legacy blobs
function parseToHex(value: string | null) {
	if (!value) return null;

	try {
		const parsed: any = JSON.parse(trimChar(value, "'"));
		if (parsed.type === 'Buffer' && Array.isArray(parsed.data)) {
			value = Blob.defaultFromDrizzle(Buffer.from(parsed.data));
		}
	} catch {}

	return value;
}
export const defaultsCommutative = (
	diffDef: DiffEntities['columns']['default'],
	type: string,
): boolean => {
	if (!diffDef) return false;

	let from = diffDef.from;
	let to = diffDef.to;

	if (from === to) return true;
	if (from === `(${to})`) return true;
	if (to === `(${from})`) return true;

	if (type.startsWith('integer')) {
		if (from && to) {
			// old snapshot has '"<iso_date>"'

			return compareIntegerTimestamps(from, to);
		}

		return false;
	}

	if (type.startsWith('blob')) {
		return parseToHex(from) === parseToHex(to);
	}

	return false;
};

export const transformOnUpdateDelete = (on: 'no action' | 'cascade' | 'restrict' | 'set default' | 'set null') => {
	if (on === 'no action') return 'NO ACTION';
	if (on === 'cascade') return 'CASCADE';
	if (on === 'restrict') return 'RESTRICT';
	if (on === 'set default') return 'SET DEFAULT';
	if (on === 'set null') return 'SET NULL';

	assertUnreachable(on);
};

// Every name in a SQLite text, for example a view definition or an index expression. A string in single quotes is
// not a name. A name in double quotes, backticks or brackets counts as a name. A bare name that is followed by
// `(` is a function call and does not count.
// A keyword counts too, so a column with the name of a keyword gives a conflict that SQLite does not have.
export const namesIn = (text: string): string[] => {
	const tokens = text.matchAll(
		/'(?:[^']|'')*'|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([A-Za-z_][\w$]*)(\s*\()?/g,
	);
	const names = new Set<string>();
	for (const [, double, backtick, bracket, bare, call] of tokens) {
		if (call !== undefined) continue;
		const name = double?.replaceAll('""', '"') ?? backtick?.replaceAll('``', '`') ?? bracket ?? bare;
		if (name !== undefined) names.add(name);
	}
	return [...names];
};

export type ViewDependencies = { tables: string[]; views: string[]; columns: { table: string; name: string }[] };

// The tables, views and table columns that a view definition names. SQLite compares names without case.
export const viewDependencies = (
	definition: string | null,
	ddl: { tables: { name: string }[]; views: { name: string }[]; columns: { table: string; name: string }[] },
): ViewDependencies => {
	const names = new Set(namesIn(definition ?? '').map((it) => it.toLowerCase()));
	const isNamed = (it: { name: string }) => names.has(it.name.toLowerCase());
	const tables = ddl.tables.filter(isNamed).map((it) => it.name);
	return {
		tables,
		views: ddl.views.filter(isNamed).map((it) => it.name),
		columns: ddl.columns.filter((it) => tables.includes(it.table) && isNamed(it)).map(({ table, name }) => ({
			table,
			name,
		})),
	};
};
