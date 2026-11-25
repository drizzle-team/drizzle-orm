import chalk from 'chalk';
import { drizzleMigrationsTable, type MigrationRow } from 'drizzle-orm/migrations-common/pg/table';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { getMigrationsToRun } from 'drizzle-orm/migrator.utils';
import type { DB } from '../../utils';
import { humanLog } from '../views';

const literal = (it: string) => `'${it.replaceAll("'", "''")}'`;
const identifier = (it: string) => `"${it.replaceAll('"', '""')}"`;

// Values are inlined, because the placeholders differ between the drivers: aws-data-api takes `:1`, the rest `$1`
const readMigrationRows = async (
	db: DB,
	schema: string,
	table: string,
	driver?: 'dsql',
): Promise<MigrationRow[] | 'old_format'> => {
	const columns = await db.query<{ column_name: string }>(
		`select 
			column_name, 
		from information_schema.columns 
		where table_schema = ${literal(schema)} 
			and table_name = ${literal(table)}`,
	);
	if (columns.length === 0) return [];

	const appliedStatements = columns.find((it) => it.column_name === drizzleMigrationsTable.applied_statements);
	if (!appliedStatements) return 'old_format';

	// Read as json text, like `migrate` does: clients can return `text[]` as the string '{a,b}'. On DSQL it's already json text
	const appliedStatementsColumn = identifier(drizzleMigrationsTable.applied_statements);
	const appliedStatementsJson = driver === 'dsql'
		? appliedStatementsColumn
		: `array_to_json(${appliedStatementsColumn})::text`;

	const rows = await db.query<Omit<MigrationRow, 'applied_statements'> & { applied_statements: string | null }>(
		`select
			${identifier(drizzleMigrationsTable.id)},
			${identifier(drizzleMigrationsTable.name)},
			${identifier(drizzleMigrationsTable.hash)},
			${identifier(drizzleMigrationsTable.created_at)},
			${identifier(drizzleMigrationsTable.applied_at)},
			${identifier(drizzleMigrationsTable.error)},
			${identifier(drizzleMigrationsTable.error_statement)},
			${appliedStatementsJson} as ${appliedStatementsColumn}
		from ${identifier(schema)}.${identifier(table)} order by ${identifier(drizzleMigrationsTable.id)}`,
	);

	return rows.map((it) => ({
		...it,
		applied_statements: it.applied_statements === null ? null : JSON.parse(it.applied_statements),
	}));
};

/**
 * `migrate --status`: compares the migrations folder with the migrations table and prints what is applied and what is
 * pending. It only reads: unlike `migrate`, it doesn't create or upgrade the table.
 */
export const handle = async (
	db: DB,
	config: { migrationsFolder: string; migrationsTable: string; migrationsSchema: string },
	driver?: 'dsql',
) => {
	const rows = await readMigrationRows(db, config.migrationsSchema, config.migrationsTable, driver);
	if (rows === 'old_format') {
		humanLog(
			`[${chalk.yellow('i')}] The migrations table has an old format`,
		);
		return;
	}

	const local = readMigrationFiles({ migrationsFolder: config.migrationsFolder });
	const pending = getMigrationsToRun({ localMigrations: local, dbMigrations: rows });

	const dbRowOf = new Map(rows.map((it) => [it.name, it]));
	// How many statements of a partially applied migration are applied, null for any other migration
	const progressOf = (name: string) => dbRowOf.get(name)?.applied_statements?.length ?? null;

	const current = local.filter((it) => dbRowOf.has(it.name)).at(-1);
	const next = pending[0];

	const currentApplied = current ? progressOf(current.name) : null;
	const nextApplied = next ? progressOf(next.name) : null;

	const status = pending.length === 0 ? chalk.green('OK') : chalk.yellow('PENDING');
	humanLog(`Migration status: ${status}`);
	humanLog(
		`  Current version: ${current ? chalk.cyan(current.name) : 'no migration applied yet'}`
			+ (current && currentApplied !== null
				? ` (${currentApplied} of ${current.sql.length} statements applied)`
				: ''),
	);
	humanLog(
		`  Next version:    ${next ? chalk.cyan(next.name) : 'already at the latest version'}`
			+ (next && nextApplied !== null
				? ` (${next.sql.length - nextApplied} of ${next.sql.length} statements left)`
				: ''),
	);
	humanLog(`  Applied:         ${local.length - pending.length}`);
	humanLog(`  Pending:         ${pending.length}`);

	for (const row of rows) {
		if (row.applied_statements === null || row.error === null) continue;
		humanLog(`\nThe last attempt to apply ${chalk.cyan(row.name)} failed:`);
		humanLog(`  SQL:   ${row.error_statement?.trim()}`);
		humanLog(`  ${chalk.red('ERROR:')} ${row.error}`);
	}
};
