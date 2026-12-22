import { readMigrationsFromRecord } from '~/migrator.utils.ts';
import type { AnyRelations } from '~/relations.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { sqliteAsyncMigrationRunner } from '~/sqlite-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/sqlite-core/migration-program.ts';
import { type MigrationsState, useMigrationsState } from '~/sqlite-core/migrator.react.ts';
import type { OPSQLiteDatabase } from './driver.ts';

interface MigrationConfig {
	migrations: Record<string, string>;
}

export async function migrate<TRelations extends AnyRelations>(
	db: OPSQLiteDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationsFromRecord(config.migrations);
	return await runAsyncProgram(() => migrateProgram(migrations, sqliteAsyncMigrationRunner(db)));
}

export const useMigrations = (db: OPSQLiteDatabase<any>, migrations: {
	migrations: Record<string, string>;
}): MigrationsState => useMigrationsState(() => migrate(db, migrations));
