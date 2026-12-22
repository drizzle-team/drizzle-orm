import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { sqliteAsyncMigrationRunner } from '~/sqlite-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/sqlite-core/migration-program.ts';
import type { TursoDatabaseServerlessDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: TursoDatabaseServerlessDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return runAsyncProgram(() => migrateProgram(migrations, sqliteAsyncMigrationRunner(db), config));
}
