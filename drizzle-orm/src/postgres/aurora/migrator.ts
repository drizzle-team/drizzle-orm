import type { MigrationConfig } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import { migrate as migrateAsync } from '~/pg-core/async/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { PostgresAuroraDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: PostgresAuroraDatabase<TRelations>,
	config: MigrationConfig,
) {
	return await migrateAsync(readPgMigrationFiles(config), db, config);
}
