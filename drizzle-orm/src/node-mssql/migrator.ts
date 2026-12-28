import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { migrate as coreMigrate } from '~/mssql-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import type { NodeMsSqlDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: NodeMsSqlDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return await coreMigrate(migrations, db.session, config);
}
