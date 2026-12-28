import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { proxyMigrationRunner } from '~/migrator.utils.ts';
import { migrate as migrateProgram, type PGMigrationRunner } from '~/pg-core/migration-program.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { sql } from '~/sql/sql.ts';
import type { PgRemoteDatabase } from './driver.ts';

export type ProxyMigrator = (migrationQueries: string[]) => Promise<void>;

export function migrate<TRelations extends AnyRelations>(
	db: PgRemoteDatabase<TRelations>,
	callback: ProxyMigrator,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrations = readMigrationFiles(config);
	const runner: PGMigrationRunner = {
		...proxyMigrationRunner(db.dialect, callback, {
			execute: (query) => db.session.execute(query),
			objects: (query) => db.session.objects(query),
		}),
		tableSchema: { id: sql`serial` },
		nextId: () => sql`default`,
	};

	return runAsyncProgram(() => migrateProgram(migrations, runner, config));
}
