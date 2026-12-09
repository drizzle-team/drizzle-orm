import { is } from '~/entity.ts';
import type { MigrationConfig } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import { migrate as nodePgMigrate } from '~/node-postgres/migrator.ts';
import { migrate as migrateAsync } from '~/pg-core/async/session.ts';
import type { AnyRelations } from '~/relations.ts';
import { NodePgDatabase } from '../node-postgres/driver.ts';
import type { NetlifyDbDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: NetlifyDbDatabase<TRelations> | NodePgDatabase<TRelations>,
	config: MigrationConfig,
) {
	if (is(db, NodePgDatabase)) {
		return nodePgMigrate(db, config);
	}

	return migrateAsync(readPgMigrationFiles(config), db, config);
}
