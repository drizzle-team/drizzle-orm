import type { MigrationConfig } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import { migrate as coreMigrate } from '~/pg-core/effect/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { EffectPostgresAuroraDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations>(
	db: EffectPostgresAuroraDatabase<TRelations>,
	config: MigrationConfig,
) {
	const migrations = readPgMigrationFiles(config);
	return coreMigrate(migrations, db.session, config);
}
