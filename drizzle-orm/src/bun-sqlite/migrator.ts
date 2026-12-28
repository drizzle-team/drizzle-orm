import type {
	MigrationConfig,
	MigrationFromJournalConfig,
	MigrationsJournal,
	MigratorInitFailResponse,
} from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import type { MigrationMeta } from '~/migrator.utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { runSyncProgram } from '~/runtime/sync.ts';
import { sqliteSyncMigrationRunner } from '~/sqlite-core/async/migration-runner.ts';
import { migrate as migrateProgram } from '~/sqlite-core/migration-program.ts';
import type { SQLiteBunDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations = EmptyRelations>(
	db: SQLiteBunDatabase<TRelations>,
	config: MigrationConfig,
): void | MigratorInitFailResponse;
export function migrate<TRelations extends AnyRelations = EmptyRelations>(
	db: SQLiteBunDatabase<TRelations>,
	config: MigrationFromJournalConfig | MigrationsJournal,
): void;
export function migrate<TRelations extends AnyRelations = EmptyRelations>(
	db: SQLiteBunDatabase<TRelations>,
	config: MigrationConfig | MigrationFromJournalConfig | MigrationsJournal,
): void | MigratorInitFailResponse {
	if (Array.isArray(config) || 'migrationsJournal' in config) {
		const journal = Array.isArray(config) ? config : config.migrationsJournal;
		const migrationsTable = Array.isArray(config) ? undefined : config.migrationsTable;

		const migrations: MigrationMeta[] = journal.map((d) => ({
			sql: d.sql.split('--> statement-breakpoint'),
			folderMillis: d.timestamp,
			hash: '',
			bps: true,
			name: d.name,
		}));

		return runSyncProgram(() => migrateProgram(migrations, sqliteSyncMigrationRunner(db.session), { migrationsTable }));
	}

	const migrations = readMigrationFiles(config as MigrationConfig);
	return runSyncProgram(() =>
		migrateProgram(
			migrations,
			sqliteSyncMigrationRunner(db.session),
			config as MigrationConfig,
		)
	);
}
