import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { migrate as migrateProgram } from '~/up-migrations/pg-program.ts';
import { pgProxyMigrationRunner } from '~/up-migrations/pg.ts';
import type { PgRemoteDatabase } from './driver.ts';

/**
 * Runs the migrator's writes on the server. With `transaction` - all of `migrationQueries` in one transaction, all or
 * none (a migration with its record, the upgrade of the migrations table). Without - the one statement as it is,
 * outside a transaction (a statement of a migration marked `-- drizzle:no-transaction`, and the migrator's records).
 * Throw the database's error: the migrator stores it's message for a migration without a transaction
 */
export type ProxyMigrator = (migrationQueries: string[], transaction?: boolean) => Promise<void>;

export function migrate<TRelations extends AnyRelations>(
	db: PgRemoteDatabase<TRelations>,
	callback: ProxyMigrator,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrations = readPgMigrationFiles(config);
	const runner = pgProxyMigrationRunner(db.dialect, callback, (query) => db.session.objects(query));

	return runAsyncProgram(() => migrateProgram(migrations, runner, config));
}
