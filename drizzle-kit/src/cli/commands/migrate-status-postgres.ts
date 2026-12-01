import chalk from 'chalk';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { getMigrationsToRun } from 'drizzle-orm/migrator.utils';
import type { DB } from '../../utils';
import { humanLog } from '../views';

/** A row of the pg migrations table, version 2 (`pg-program.ts`) */
export interface MigrationRow {
	id: number;
	name: string | null;
	created_at: string;
	hash: string;
	applied_at: string | Date | null;
	error_statement: string | null;
	error: string | null;
	/** Hashes of the applied statements while the migration is partially applied, null once it's fully applied */
	applied_statements: string[] | null;
}

/** Column names of the migrations table. `satisfies` keeps them the same as the fields of `MigrationRow` */
export const drizzleMigrationsTable = {
	id: 'id',
	name: 'name',
	created_at: 'created_at',
	hash: 'hash',
	applied_at: 'applied_at',
	error_statement: 'error_statement',
	error: 'error',
	applied_statements: 'applied_statements',
} as const satisfies { [K in keyof MigrationRow]: K };

const literal = (it: string) => `'${it.replaceAll("'", "''")}'`;
const identifier = (it: string) => `"${it.replaceAll('"', '""')}"`;

// Values are inlined, because the placeholders differ between the drivers: aws-data-api takes `:1`, the rest `$1`
const readMigrationRows = async (
	db: DB,
	schema: string,
	table: string,
): Promise<MigrationRow[] | 'old_format'> => {
	const columns = await db.query<{ column_name: string }>(
		`select 
			column_name
		from information_schema.columns 
		where table_schema = ${literal(schema)} 
			and table_name = ${literal(table)}`,
	);
	if (columns.length === 0) return [];

	const appliedStatements = columns.find((it) => it.column_name === drizzleMigrationsTable.applied_statements);
	if (!appliedStatements) return 'old_format';

	const rows = await db.query<Omit<MigrationRow, 'applied_statements'> & { applied_statements: string | null }>(
		`select
			${identifier(drizzleMigrationsTable.id)},
			${identifier(drizzleMigrationsTable.name)},
			${identifier(drizzleMigrationsTable.hash)},
			${identifier(drizzleMigrationsTable.created_at)},
			${identifier(drizzleMigrationsTable.applied_at)},
			${identifier(drizzleMigrationsTable.error)},
			${identifier(drizzleMigrationsTable.error_statement)},
			${identifier(drizzleMigrationsTable.applied_statements)}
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
) => {
	const rows = await readMigrationRows(db, config.migrationsSchema, config.migrationsTable);
	if (rows === 'old_format') {
		humanLog(
			`[${chalk.yellow('i')}] The migrations table has an old format`,
		);
		return;
	}

	const local = readMigrationFiles({ migrationsFolder: config.migrationsFolder });
	// In the order `migrate` runs them, by folder name. A partially applied one continues after its last applied
	// statement, and `migrate` stops at the first one that fails
	const pending = getMigrationsToRun({ localMigrations: local, dbMigrations: rows });
	const isPending = new Set(pending.map((it) => it.name));

	const dbRowOf = new Map(rows.map((it) => [it.name, it]));
	// How many statements of a partially applied migration are applied, null for any other migration
	const progressOf = (name: string) => dbRowOf.get(name)?.applied_statements?.length ?? null;

	// The newest migration with a row can be partially applied, so it's not the current version
	const fullyApplied = local.filter((it) => !isPending.has(it.name)).at(-1);
	const next = pending[0];
	const nextApplied = next ? progressOf(next.name) : null;
	const partial = pending.filter((it) => progressOf(it.name) !== null);

	const status = pending.length === 0 ? chalk.green('OK') : chalk.yellow('PENDING');
	humanLog(`Migration status: ${status}`);
	humanLog(`  Current fully applied version: ${fullyApplied ? chalk.cyan(fullyApplied.name) : 'none'}`);
	humanLog(
		`  Next version to apply:         ${next ? chalk.cyan(next.name) : 'none'}`
			+ (next && nextApplied !== null
				? ` (${next.sql.length - nextApplied} of ${next.sql.length} statements left)`
				: ''),
	);
	humanLog(`  Applied:                       ${local.length - pending.length}`);
	humanLog(
		`  Pending:                       ${pending.length}`
			+ (partial.length > 0 ? ` (${partial.length} partially applied)` : ''),
	);

	if (pending.length === 0) return;

	humanLog('\nPending, in the order migrate runs them:');
	for (const migration of pending) {
		const applied = progressOf(migration.name);
		// A migration of a merged branch: it runs after a newer one
		const outOfOrder = fullyApplied !== undefined && local.indexOf(migration) < local.indexOf(fullyApplied);
		humanLog(
			`  ${chalk.cyan(migration.name)}: `
				+ (applied === null ? 'not started' : `${applied} of ${migration.sql.length} statements applied`)
				+ (outOfOrder ? chalk.yellow(`, out of order: sorts before ${fullyApplied.name}`) : ''),
		);

		const row = dbRowOf.get(migration.name);
		if (applied === null || !row?.error) continue;
		humanLog(`    Failed at: ${row.error_statement?.trim()}`);
		humanLog(`    ${chalk.red('ERROR:')} ${row.error}`);
	}
};
