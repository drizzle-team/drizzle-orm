import type { SqlParseError } from './sql-compare';

// A text of an entity that the parser cannot read. The diff compares it as plain text.
export type SqlParseWarning = SqlParseError & {
	entityType: 'columns' | 'indexes' | 'checks' | 'policies';
	schema: string;
	table: string;
	name: string;
	field: string;
};

const entityLabels: Record<SqlParseWarning['entityType'], string> = {
	columns: 'column',
	indexes: 'index',
	checks: 'check',
	policies: 'policy',
};

export const sqlParseWarning = (warning: SqlParseWarning) => {
	const { entityType, schema, table, name, field, text, message, offset } = warning;
	const entity = [schema, table, name].join('.');
	const place = offset === null ? '' : ` (character ${offset + 1} of the text)`;
	return `The SQL text in the field "${field}" of the ${entityLabels[entityType]} "${entity}" could not be parsed.
The error is: ${message}${place}.
The text is: ${text}
The text was compared as plain text, so push can repeat the same statement on every run. If Postgres accepts this text, please report it at https://github.com/drizzle-team/drizzle-orm/issues.`;
};
