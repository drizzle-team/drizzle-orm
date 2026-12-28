import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { pgMigrationRunner } from '~/pg-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/pg-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import type { PostgresAuroraDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: PostgresAuroraDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return await runAsyncProgram(() => migrateProgram(migrations, pgMigrationRunner(db), config));
}
