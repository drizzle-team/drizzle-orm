import { effectErrorCause, effectMigrationRunner, type EffectMigrationSession } from '~/runtime/effect.ts';
import { sql } from '~/sql/sql.ts';
import type { PGMigrationRunner } from './utils.ts';

/** The migrator's view of an Effect database. Apart from `pg.ts`, so only the Effect drivers load `effect` */
export function pgEffectMigrationRunner(
	session: EffectMigrationSession,
	atomically?: PGMigrationRunner['atomically'],
): PGMigrationRunner {
	const commonRunner = effectMigrationRunner(session, atomically);

	return { ...commonRunner, tableSchema: { id: sql`serial` }, errorCause: effectErrorCause };
}
