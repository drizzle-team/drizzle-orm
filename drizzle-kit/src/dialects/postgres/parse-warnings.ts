import type { SqlParseError } from './sql-compare';

// A text of an entity that the parser cannot read. The diff compares it as plain text, but push does not change a view
// with such a text.
export type SqlParseWarning = SqlParseError & {
	entityType: 'columns' | 'indexes' | 'checks' | 'policies' | 'views';
	schema: string;
	// It is null for a view.
	table: string | null;
	name: string;
	field: string;
};

const entityLabels: Record<SqlParseWarning['entityType'], string> = {
	columns: 'column',
	indexes: 'index',
	checks: 'check',
	policies: 'policy',
	views: 'view',
};

export const sqlParseWarning = (warning: SqlParseWarning) => {
	const { entityType, schema, table, name, field, text, message, offset } = warning;
	const entity = [schema, table, name].filter((part) => part !== null).join('.');
	const place = offset === null ? '' : ` (character ${offset + 1} of the text)`;
	const effect = entityType === 'views'
		? 'The query of the view was not compared by its meaning. Push keeps the view as it is, and generate can write a '
			+ 'statement that changes nothing.'
		: 'The text was compared as plain text, so push can repeat the same statement on every run.';
	return `The SQL text in the field "${field}" of the ${entityLabels[entityType]} "${entity}" could not be parsed.
The error is: ${message}${place}.
The text is: ${text}
${effect} If Postgres accepts this text, please report it at https://github.com/drizzle-team/drizzle-orm/issues.`;
};
