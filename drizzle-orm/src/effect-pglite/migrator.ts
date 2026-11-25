import { migrate as coreMigrate } from '~/migrations-common/pg/pg-effect.ts';
import type { MigrationConfig } from '~/migrator.ts';
import type { AnyRelations } from '~/relations.ts';
import type { EffectPgDatabase } from './driver.ts';

export function migrate<TRelations extends AnyRelations>(
	db: EffectPgDatabase<TRelations>,
	config: MigrationConfig,
) {
	return coreMigrate(db.session, config);
}
