import { migrate as coreMigrate } from '~/migrations-common/pg/index.ts';
import { proxyDriver } from '~/migrations-common/pg/pg-drivers.ts';
import type { MigrationConfig } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import type { PgRemoteDatabase } from './driver.ts';

export type ProxyMigrator = (migrationQueries: string[]) => Promise<void>;

export async function migrate<TRelations extends AnyRelations>(
	db: PgRemoteDatabase<TRelations>,
	callback: ProxyMigrator,
	config: MigrationConfig,
) {
	return await coreMigrate(proxyDriver(db, callback), config);
}
