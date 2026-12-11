import type { MigrationConfig } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import { migrate as migrateDsql } from '~/pg-core/async/dsql/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import type { PostgresJsDsqlDatabase } from './driver.ts';

/** DSQL transactions don't support >1 DDL statements - a failed migration continues from the failed statement on the next run */
export async function migrate<TRelations extends AnyRelations>(
	db: PostgresJsDsqlDatabase<TRelations>,
	config: MigrationConfig,
) {
	return await migrateDsql(readPgMigrationFiles(config), db, config);
}
