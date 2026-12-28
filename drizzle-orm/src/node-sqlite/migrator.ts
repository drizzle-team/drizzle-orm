import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { runSyncProgram } from '~/runtime/sync.ts';
import { sqliteSyncMigrationRunner } from '~/sqlite-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/sqlite-core/migration-program.ts';
import type { NodeSQLiteDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations = EmptyRelations>(
	db: NodeSQLiteDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return runSyncProgram(() => migrateProgram(migrations, sqliteSyncMigrationRunner(db.session), config));
}
