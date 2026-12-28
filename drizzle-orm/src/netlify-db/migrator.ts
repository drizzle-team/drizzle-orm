import { is } from '~/entity.ts';
import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { migrate as nodePgMigrate } from '~/node-postgres/migrator.ts';
import { pgMigrationRunner } from '~/pg-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/pg-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { NodePgDatabase } from '../node-postgres/driver.ts';
import type { NetlifyDbDatabase } from './driver.ts';

export async function migrate<TRelations extends AnyRelations>(
	db: NetlifyDbDatabase<TRelations> | NodePgDatabase<TRelations>,
	config: MigrationConfig,
) {
	if (is(db, NodePgDatabase)) {
		return nodePgMigrate(db, config);
	}

	const migrations = readMigrationFiles(config);
	return await runAsyncProgram(() => migrateProgram(migrations, pgMigrationRunner(db), config));
}
