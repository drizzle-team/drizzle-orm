import { migrate as coreMigrate } from '~/cockroach-core/migration-program.ts';
import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import type { NodeCockroachDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: NodeCockroachDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return await coreMigrate(migrations, db.session, config);
}
