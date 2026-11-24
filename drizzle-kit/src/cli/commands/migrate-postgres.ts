import type { MigrationConfig } from 'drizzle-orm/migrator';
import { renderWithTask } from 'hanji';
import type { preparePostgresDB } from '../connections';
import { MigratePgProgress } from '../views';

type MigrateSteps = NonNullable<Awaited<ReturnType<typeof preparePostgresDB>>['migrateSteps']>;

/**
 * Runs drizzle-orm's pg migrator step by step, so the spinner shows the migration folder that is running,
 * and a failure names the folder that failed.
 */
export const handle = async (steps: MigrateSteps, config: MigrationConfig) => {
	const { getMigrationsToRun } = await import('drizzle-orm/migrator.utils');
	const progress = new MigratePgProgress();

	const run = async () => {
		const { localMigrations, dbMigrations, migrationsSchema, migrationsTable } = await steps.prepare(config);
		const pending = getMigrationsToRun({ localMigrations, dbMigrations });
		progress.setPending(pending.length);

		for (const migration of pending) {
			progress.start(migration.name);
			await steps.apply(migration, dbMigrations, migrationsSchema, migrationsTable);
			progress.finish();
		}
	};

	// renderWithTask prints the rejected view and exits with code 1 when run() throws
	await renderWithTask(progress, run());
};
