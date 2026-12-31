import { DrizzleQueryError } from 'drizzle-orm';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { getMigrationsToRun, type MigrationMeta } from 'drizzle-orm/migrator.utils';
import { databaseErrorMessage } from 'drizzle-orm/up-migrations/utils';
import { renderWithTask } from 'hanji';
import { join } from 'path';
import type { DB } from '../../utils';
import type { preparePostgresDB } from '../connections';
import { MigratePgProgress } from '../views';
import { failureLines, lineWidth, type MigrationRow, readMigrationRows } from './migrate-status-postgres';

type MigrateSteps = NonNullable<Awaited<ReturnType<typeof preparePostgresDB>>['migrateSteps']>;
type Config = MigrationConfig & { migrationsTable: string; migrationsSchema: string };

/**
 * Which statement of `migration` failed, with the text `statement`. When the migration has that text once, it's that
 * one. When it has it more than once (a batch repeated), a migration run statement by statement (without a
 * transaction, or any on DSQL) has recorded in the migrations table how far it got and the statement that failed: the
 * failed one is the one after the applied ones. A migration in a transaction records nothing. `undefined`: not known
 */
const failedStatementPosition = async (db: DB, config: Config, migration: MigrationMeta, statement: string) => {
	const index = migration.sql.indexOf(statement);
	if (index === migration.sql.lastIndexOf(statement)) return index;

	const rows = await readMigrationRows(db, config.migrationsSchema, config.migrationsTable).catch(
		(): MigrationRow[] => [],
	);
	const row = rows === 'old_format' ? undefined : rows.find((it) => it.name === migration.name);
	// The row's failure is this one: not a row left by an earlier attempt, or one whose error couldn't be recorded
	if (row?.applied_statements && row.error_statement === statement) return row.applied_statements.length;
	return undefined;
};

/**
 * Runs drizzle-orm's pg migrator step by step, so the spinner shows the migration folder that is running,
 * and a failure names the folder that failed.
 */
export const handle = async (steps: MigrateSteps, db: DB, config: Config) => {
	const progress = new MigratePgProgress();

	const run = async () => {
		const prepared = await steps.prepare(config);
		const pending = getMigrationsToRun(prepared);
		progress.setPending(pending.length);

		for (const migration of pending) {
			progress.start(migration.name);
			try {
				await steps.apply(migration, prepared);
			} catch (error) {
				// A statement of the folder failed: the view shows it as `--status` does, rather than the error's whole
				// text with the whole statement. The query error has the statement as it is in the file (`sql.raw`).
				// Other errors (the program's own, a batch's) keep their own text
				if (error instanceof DrizzleQueryError && migration.sql.includes(error.query)) {
					const path = join(config.migrationsFolder, migration.name, 'migration.sql');
					const failed = { statement: error.query, error: databaseErrorMessage(error) };
					// The error has only the statement's text, which the migration can have more than once (a batch
					// repeated): the migrations table tells which one failed
					const index = await failedStatementPosition(db, config, migration, error.query);
					progress.onFail(failureLines(path, migration, index, failed, lineWidth()));
				}
				throw error;
			}
			progress.finish();
		}
	};

	// renderWithTask prints the rejected view and exits with code 1 when run() throws
	await renderWithTask(progress, run());
};
