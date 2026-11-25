import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import type { SqlError } from 'effect/sql/SqlError';
import { MigratorInitError } from '~/effect-core/errors.ts';
import type { QueryEffectHKTBase } from '~/effect-core/query-effect.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import type { PgEffectSession } from '~/pg-core/effect/session.ts';
import { migrate as commonMigrate, type PgMigrateDriver } from './index.ts';
import { postgresTable } from './pg-drivers.ts';

const errorMessage = (error: unknown): string => {
	const cause = error instanceof Error ? error.cause : undefined;
	// EffectDrizzleQueryError keeps the database's error inside a `Cause`, and SqlError keeps it in `cause`
	let reason: unknown = Cause.isCause(cause) ? Cause.squash(cause) : cause ?? error;
	while (reason instanceof Error && reason.cause instanceof Error) reason = reason.cause;
	return reason instanceof Error ? reason.message : String(reason);
};

/** `runPromise` runs an effect of this session with the context of the caller */
const effectDriver = <TEffectHKT extends QueryEffectHKTBase>(
	session: PgEffectSession<TEffectHKT>,
	runPromise: <A, E>(effect: Effect.Effect<A, E, TEffectHKT['context']>) => Promise<A>,
): PgMigrateDriver => {
	const queries: Pick<PgMigrateDriver, 'rows' | 'run' | 'errorMessage'> = {
		rows: <T>(query: Parameters<PgMigrateDriver['rows']>[0]) => runPromise(session.objects<T>(query)) as Promise<T[]>,
		run: (query) => runPromise(session.execute(query)),
		errorMessage,
	};
	return {
		...queries,
		...postgresTable(queries),
		atomic: (list) =>
			runPromise(
				session.transaction((tx) =>
					Effect.gen(function*() {
						for (const query of list) yield* tx.execute(query);
					})
				),
			),
	};
};

/** effect-postgres and effect-pglite */
export const migrate = Effect.fn('migrate')(function*<TEffectHKT extends QueryEffectHKTBase>(
	session: PgEffectSession<TEffectHKT>,
	config: MigrationConfig,
) {
	const context = yield* Effect.context<TEffectHKT['context']>();

	const result = yield* Effect.callback<void | MigratorInitFailResponse, TEffectHKT['error'] | SqlError>(
		(resume, signal) => {
			// Errors of the session's effects stay typed. Anything else is a defect, e.g. a changed or missing migration file
			const failures = new Set<unknown>();
			const driver = effectDriver(session, (effect) =>
				Effect.runPromiseWith(context)(
					Effect.tapError(effect, (error) => Effect.sync(() => failures.add(error))),
					{ signal },
				));

			const running = commonMigrate(driver, config).then(
				(it) => Effect.succeed(it),
				(error) => failures.has(error) ? Effect.fail(error as TEffectHKT['error'] | SqlError) : Effect.die(error),
			);
			void running.then(resume);

			// On interruption `signal` stops the migration, and the interrupted fiber waits for its rollback
			return Effect.promise(() => running);
		},
	);

	if (result) return yield* new MigratorInitError({ exitCode: result.exitCode });

	return;
});
