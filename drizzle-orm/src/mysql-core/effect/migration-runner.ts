import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import { MigratorInitError } from '~/effect-core/errors.ts';
import type { QueryEffectHKTBase } from '~/effect-core/query-effect.ts';
import type { MigrateError } from '~/errors.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import type { MigrationMeta } from '~/migrator.utils.ts';
import { effectMigrationRunner, runEffectProgram } from '~/runtime/effect.ts';
import { migrate as migrateProgram } from '../migration-program.ts';
import type { MySqlEffectSession } from './session.ts';

export const migrate = Effect.fn('migrate')(function*<TEffectHKT extends QueryEffectHKTBase>(
	migrations: MigrationMeta[],
	session: MySqlEffectSession<TEffectHKT>,
	config: Omit<MigrationConfig, 'migrationsSchema'>,
) {
	// The shared MySQL migrator (`mysql-core/migration-program.ts`), run natively by Effect. What the async API
	// returns as an init failure is a typed failure here, and so is a `MigrateError`
	const initFailure = yield* runEffectProgram<
		void | MigratorInitFailResponse,
		TEffectHKT['error'] | SqlError | MigrateError,
		TEffectHKT['context']
	>(() => migrateProgram(migrations, effectMigrationRunner(session), config));

	if (initFailure) return yield* new MigratorInitError({ exitCode: initFailure.exitCode });
});
