import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { migrate as migrateAsync } from '~/pg-core/async/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { AwsDataApiPgDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: AwsDataApiPgDatabase<TRelations>,
	config: MigrationConfig,
) {
	return await migrateAsync(readMigrationFiles(config), db, config);
}
