import { migrate as coreMigrate } from '~/migrations-common/pg/index.ts';
import { pgDriver } from '~/migrations-common/pg/pg-drivers.ts';
import type { MigrationConfig } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import type { PostgresAuroraDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: PostgresAuroraDatabase<TRelations>,
	config: MigrationConfig,
) {
	return await coreMigrate(pgDriver(db), config);
}
