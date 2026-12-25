import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { migrate as coreMigrate, pgEffectMigrationRunner } from '~/pg-core/effect/migration-runner.ts';
import type { AnyRelations } from '~/relations.ts';
import type { EffectPostgresAuroraDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations>(
	db: EffectPostgresAuroraDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readMigrationFiles(config);
	return coreMigrate(migrations, pgEffectMigrationRunner(db), config);
}
