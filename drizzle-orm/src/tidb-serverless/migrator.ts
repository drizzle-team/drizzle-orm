import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { mysqlMigrationRunner } from '~/mysql-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/mysql-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import type { TiDBServerlessDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: TiDBServerlessDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return runAsyncProgram(() => migrateProgram(migrations, mysqlMigrationRunner(db), config));
}
