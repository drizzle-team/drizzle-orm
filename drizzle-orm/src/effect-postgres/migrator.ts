import type { MigrationConfig } from '~/migrator.ts';
import { readPgMigrationFiles } from '~/migrator.ts';
import { migrate as migrateEffect } from '~/pg-core/effect/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { EffectPgDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations>(
	db: EffectPgDatabase<TRelations>,
	config: MigrationConfig,
) {
	return migrateEffect(readPgMigrationFiles(config), db.session, config);
}
