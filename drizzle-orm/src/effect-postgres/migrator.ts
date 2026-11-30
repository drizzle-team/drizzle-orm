import type { MigrationConfig } from '~/migrator.ts';
import { readMigrationFiles } from '~/migrator.ts';
import { migrate as migrateEffect } from '~/pg-core/effect/session.ts';
import type { AnyRelations } from '~/relations.ts';
import type { EffectPgDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations>(
	db: EffectPgDatabase<TRelations>,
	config: MigrationConfig,
) {
	return migrateEffect(readMigrationFiles(config), db.session, config);
}
