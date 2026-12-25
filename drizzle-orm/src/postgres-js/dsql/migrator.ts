import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { dsqlMigrationRunner } from '~/pg-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/pg-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import type { PostgresJsDsqlDatabase } from './driver.ts';

/**
 * DSQL transactions don't support >1 DDL statements - rollbacks on failure must be done manually
 */
export async function migrate<TRelations extends AnyRelations>(
	db: PostgresJsDsqlDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return await runAsyncProgram(() => migrateProgram(migrations, dsqlMigrationRunner(db), config));
}
