import { connect, type NeonConnectConfig } from '#postgres/neon-ws';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { construct } from '../driver-core.ts';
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
 * Neon over WebSockets.
 *
 * A migration runs in a transaction of its own. One whose file starts with `-- drizzle:no-transaction` runs statement
 * by statement without a transaction, and continues from the failed statement on the next run. While a
 * `CREATE INDEX CONCURRENTLY` or `DROP INDEX CONCURRENTLY` of such a migration runs, its progress is logged, read on a second connection.
 *
 * The run is logged to the terminal (stderr). `logger: false` in the config turns that off.
 *
 * ```ts
 * import { migrate } from 'drizzle-orm/postgres/pro-migrations/neon-ws';
 *
 * await migrate('postgres://user:password@ep-name.region.aws.neon.tech/db', { migrationsFolder: './drizzle' });
 * ```
 */
export async function migrate(
	connection: string | NeonConnectConfig,
	config: PgMigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrations = readPgMigrationFiles(config);
	const client = await connect(connection);
	// A statement that is watched while it runs is read about on another connection, opened for it
	const runner = pgMigrationRunner(construct(client), 'transaction', async () => {
		const second = await connect(connection);
		return { db: construct(second), end: () => second.end() };
	}, config.logger);
	try {
		return await runAsyncProgram(() => migrateProgram(migrations, runner, config));
	} finally {
		await client.end();
	}
}

/**
 * Records a migration, or one statement of a migration without a transaction, as applied without running it: for what
 * was applied by hand after a failure. `migrate` then continues after it.
 *
 * ```ts
 * import { resolveMigration } from 'drizzle-orm/postgres/pro-migrations/neon-ws';
 *
 * await resolveMigration('postgres://user:password@ep-name.region.aws.neon.tech/db', { migrationsFolder: './drizzle' }, { migration: '20250101000000_init', statement: 2 });
 * ```
 */
export async function resolveMigration(
	connection: string | NeonConnectConfig,
	config: MigrationConfig,
	target: PgResolveMigration,
): Promise<void> {
	const migrations = readPgMigrationFiles(config);
	const client = await connect(connection);
	try {
		return await runAsyncProgram(() =>
			resolveMigrationProgram(migrations, pgMigrationRunner(construct(client)), config, target)
		);
	} finally {
		await client.end();
	}
}

export type { PgMigrationConfig, PgResolveMigration } from './migration-program.ts';
