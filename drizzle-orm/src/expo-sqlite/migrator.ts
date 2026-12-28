import { readMigrationsFromRecord } from '~/migrator.utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { runSyncProgram } from '~/runtime/sync.ts';
import { sqliteSyncMigrationRunner } from '~/sqlite-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/sqlite-core/migration-program.ts';
import { type MigrationsState, useMigrationsState } from '~/sqlite-core/migrator.react.ts';
import type { ExpoSQLiteDatabase } from './driver.ts';

interface MigrationConfig {
	migrations: Record<string, string>;
}

export async function migrate<TRelations extends AnyRelations = EmptyRelations>(
	db: ExpoSQLiteDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationsFromRecord(config.migrations);
	return runSyncProgram(() => migrateProgram(migrations, sqliteSyncMigrationRunner(db.session)));
}

export const useMigrations = (db: ExpoSQLiteDatabase<any>, migrations: {
	journal: {
		entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
	};
	migrations: Record<string, string>;
}): MigrationsState => useMigrationsState(() => migrate(db, migrations as any));
