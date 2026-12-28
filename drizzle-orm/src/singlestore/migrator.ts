import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { migrate as migrateProgram, singlestoreMigrationRunner } from '~/singlestore-core/migration-program.ts';
import type { SingleStoreDriverDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: SingleStoreDriverDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return await runAsyncProgram(() => migrateProgram(migrations, singlestoreMigrationRunner(db), config));
}
