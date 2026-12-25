import type { NeonHttpConfig } from '#postgres/neon-http';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { drizzle } from '../neon-http/driver.ts';
import {
	migrate as migrateProgram,
	type PgMigrationConfig,
	type PgResolveMigration,
	resolveMigration as resolveMigrationProgram,
} from './migration-program.ts';
import { pgMigrationRunner } from './migration-runner.ts';
import { readPgMigrationFiles } from './utils.js';

/**
 * Applies the migrations of `config.migrationsFolder` that the database doesn't have yet. It takes the credentials and
 * not a `drizzle()` instance: it opens its own connection for the run and closes it at the end.
 * Neon over HTTP. It has no interactive transactions: a migration with a transaction is one atomic batch.
 *
 * A migration runs in a transaction of its own. One whose file starts with `-- drizzle:no-transaction` runs statement
 * by statement without a transaction, and continues from the failed statement on the next run. While a
 * `CREATE INDEX CONCURRENTLY` or `DROP INDEX CONCURRENTLY` of such a migration runs, its progress is logged, read in requests of their own.
 *
 * The run is logged to the terminal (stderr). `logger: false` in the config turns that off.
 *
 * ```ts
 * import { migrate } from 'drizzle-orm/postgres/pro-migrations/neon-http';
 *
 * await migrate('postgres://user:password@ep-name.region.aws.neon.tech/db', { migrationsFolder: './drizzle' });
 * ```
 */
export async function migrate(
	connection: string | NeonHttpConfig,
	config: PgMigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrations = readPgMigrationFiles(config);
	const db = drizzle({ connection });
	// Every query is a request of its own, so a statement that is watched is read about on the same client
	const runner = pgMigrationRunner(db, 'batch', async () => ({ db }), config.logger);
	try {
		return await runAsyncProgram(() => migrateProgram(migrations, runner, config));
	} finally {
		await db.$client.end();
	}
}

/**
 * Records a migration, or one statement of a migration without a transaction, as applied without running it: for what
 * was applied by hand after a failure. `migrate` then continues after it.
 *
 * ```ts
 * import { resolveMigration } from 'drizzle-orm/postgres/pro-migrations/neon-http';
 *
 * await resolveMigration('postgres://user:password@ep-name.region.aws.neon.tech/db', { migrationsFolder: './drizzle' }, { migration: '20250101000000_init', statement: 2 });
 * ```
 */
export async function resolveMigration(
	connection: string | NeonHttpConfig,
	config: MigrationConfig,
	target: PgResolveMigration,
): Promise<void> {
	const migrations = readPgMigrationFiles(config);
	const db = drizzle({ connection });
	try {
		return await runAsyncProgram(() =>
			resolveMigrationProgram(migrations, pgMigrationRunner(db, 'batch'), config, target)
		);
	} finally {
		await db.$client.end();
	}
}

export type { PgMigrationConfig, PgResolveMigration } from './migration-program.ts';
