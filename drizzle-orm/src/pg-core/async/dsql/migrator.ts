import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import type { PgMigrationMeta } from '~/migrator.utils.ts';
import type { PgQueryResultHKT } from '~/pg-core/session.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { migrate as migrateProgram } from '~/up-migrations/pg-program.ts';
import { dsqlMigrationRunner } from '~/up-migrations/pg.ts';
import type { DsqlAsyncDatabase } from './db.ts';

/**
 * Runs the shared Postgres migrator (`up-migrations/pg-program.ts`) on DSQL. A transaction can have only one DDL
 * statement, so every migration runs statement by statement: a failed one continues from the failed statement on the
 * next run
 */
export function migrate(
	migrations: PgMigrationMeta[],
	db: DsqlAsyncDatabase<PgQueryResultHKT, any>,
	config: string | MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	return runAsyncProgram(() => migrateProgram(migrations, dsqlMigrationRunner(db), config));
}
