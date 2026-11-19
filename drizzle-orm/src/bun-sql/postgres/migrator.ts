import type { MigrationConfig } from '~/migrator.ts';
import { migrate as coreMigrate } from '~/pg-core/async/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { BunSQLDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: BunSQLDatabase<TRelations>,
	config: MigrationConfig,
) {
	return await coreMigrate(db, config);
}
