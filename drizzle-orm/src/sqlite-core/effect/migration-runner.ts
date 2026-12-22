import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import { MigratorInitError } from '~/effect-core/errors.ts';
import type { QueryEffectHKTBase } from '~/effect-core/query-effect.ts';
import type { MigrateError } from '~/errors.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import type { MigrationMeta } from '~/migrator.utils.ts';
import { effectMigrationRunner, runEffectProgram } from '~/runtime/effect.ts';
import { migrate as migrateProgram } from '../migration-program.ts';
import type { SQLiteEffectSession } from './session.ts';

export const migrate = Effect.fn('migrate')(function*<TEffectHKT extends QueryEffectHKTBase>(
	migrations: MigrationMeta[],
	session: SQLiteEffectSession<any, TEffectHKT>,
	config?: string | Omit<MigrationConfig, 'migrationsFolder'>,
) {
	// The shared SQLite migrator (`sqlite-core/migration-program.ts`), run natively by Effect. What the async API
	// returns as an init failure is a typed failure here, and so is a `MigrateError`
	const initFailure = yield* runEffectProgram<
		void | MigratorInitFailResponse,
		TEffectHKT['error'] | SqlError | MigrateError,
		TEffectHKT['context']
	>(() =>
		migrateProgram(
			migrations,
			effectMigrationRunner({
				execute: (query) => session.run(query),
				objects: (query) => session.objects(query),
				transaction: (transaction) => session.transaction((tx) => transaction({ execute: (query) => tx.run(query) })),
			}),
			config,
		)
	);

	if (initFailure) return yield* new MigratorInitError({ exitCode: initFailure.exitCode });
});
