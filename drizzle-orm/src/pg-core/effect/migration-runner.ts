import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import type { BatchItem } from '~/batch.ts';
import { MigratorInitError } from '~/effect-core/errors.ts';
import type { QueryEffectHKTBase } from '~/effect-core/query-effect.ts';
import type { MigrateError } from '~/errors.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import type { MigrationMeta } from '~/migrator.utils.ts';
import { effectMigrationRunner, type EffectMigrationSession, runEffectProgram } from '~/runtime/effect.ts';
import { sql } from '~/sql/sql.ts';
import { migrate as migrateProgram, type PGMigrationRunner } from '../migration-program.ts';
import type { PgEffectDatabase } from './db.ts';

/** A runner with the error and context types of its session, only for `migrate` to infer them: `_` has no value */
export interface PgEffectMigrationRunner<E, R> extends PGMigrationRunner {
	readonly _?: { readonly error: E; readonly context: R };
}

/**
 * The migrator's view of an Effect database. Apart from the async runners, so only the Effect drivers load `effect`.
 * `mode` is how it runs statements atomically: batch - http drivers, transaction - all others
 */
export function pgEffectMigrationRunner<TEffectHKT extends QueryEffectHKTBase>(
	db: PgEffectDatabase<TEffectHKT, any, any>,
	mode: 'transaction' | 'batch' = 'transaction',
): PgEffectMigrationRunner<TEffectHKT['error'] | SqlError, TEffectHKT['context']> {
	const commonRunner = effectMigrationRunner(
		db.session as EffectMigrationSession,
		mode === 'batch'
			? (statements) => {
				const database = db as PgEffectDatabase<TEffectHKT, any, any> & {
					batch(batch: [BatchItem<'pg'>, ...BatchItem<'pg'>[]]): Effect.Effect<unknown, unknown, unknown>;
				};
				return database.batch(
					statements.map((s) => database.execute(s)) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]],
				);
			}
			: undefined,
	);

	return { ...commonRunner, tableSchema: { id: sql`serial` }, nextId: () => sql`default` };
}

export const migrate = Effect.fn('migrate')(function*<E, R>(
	migrations: MigrationMeta[],
	runner: PgEffectMigrationRunner<E, R>,
	config: string | MigrationConfig,
) {
	// The shared Postgres migrator (`pg-core/migration-program.ts`), run natively by Effect. What the async API
	// returns as an init failure is a typed failure here, and so is a `MigrateError`
	const initFailure = yield* runEffectProgram<void | MigratorInitFailResponse, E | MigrateError, R>(
		() => migrateProgram(migrations, runner, config),
	);

	if (initFailure) return yield* new MigratorInitError({ exitCode: initFailure.exitCode });
});
