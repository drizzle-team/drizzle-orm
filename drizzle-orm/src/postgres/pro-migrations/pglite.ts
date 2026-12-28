import { connect, type PGliteLike } from '#postgres/pglite';
import { PGlite } from '@electric-sql/pglite';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { runAsyncProgram } from '~/runtime/async.ts';
import { construct } from '../driver-core.ts';
import type { PostgresPgliteConnection } from '../pglite.ts';
import {
	migrate as migrateProgram,
	type PgMigrationConfig,
	type PgResolveMigration,
	resolveMigration as resolveMigrationProgram,
} from './migration-program.ts';
import { pgMigrationRunner } from './migration-runner.ts';
import { readPgMigrationFiles } from './utils.js';

const isInstance = (connection: PostgresPgliteConnection | undefined): connection is PGliteLike =>
	typeof connection === 'object' && typeof (connection as PGliteLike).execProtocolRawStream === 'function';

const createInstance = (connection: Exclude<PostgresPgliteConnection, PGliteLike> | undefined) => {
	if (typeof connection !== 'object') return new PGlite(connection);

	const { dataDir, ...options } = connection;
	return new PGlite(dataDir, options);
};

/**
 * Applies the migrations of `config.migrationsFolder` that the database doesn't have yet, on PGlite: a data directory,
 * PGlite's options, or an instance of your own. PGlite runs one session, so on an instance of your own nothing else
 * can hold a pool on it during the run.
 *
 * A migration runs in a transaction of its own. One whose file starts with `-- drizzle:no-transaction` runs statement
 * by statement without a transaction, and continues from the failed statement on the next run. PGlite runs one
 * query at a time, so the progress of a statement isn't shown here.
 *
 * The run is logged to the terminal (stderr). `logger: false` in the config turns that off.
 *
 * ```ts
 * import { migrate } from 'drizzle-orm/postgres/pro-migrations/pglite';
 *
 * await migrate('./data', { migrationsFolder: './drizzle' });
 * await migrate(pg, { migrationsFolder: './drizzle' }); // an instance of your own, left open
 * ```
 */
export async function migrate(
	connection: PostgresPgliteConnection,
	config: PgMigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrations = readPgMigrationFiles(config);
	// An instance that was passed in stays open; one created here is closed at the end
	const own = isInstance(connection) ? undefined : createInstance(connection);
	const client = await connect(own ?? (connection as PGliteLike));
	try {
		return await runAsyncProgram(() =>
			migrateProgram(migrations, pgMigrationRunner(construct(client), 'transaction', undefined, config.logger), config)
		);
	} finally {
		await client.end();
		await own?.close();
	}
}

/**
 * Records a migration, or one statement of a migration without a transaction, as applied without running it: for what
 * was applied by hand after a failure. `migrate` then continues after it.
 *
 * ```ts
 * import { resolveMigration } from 'drizzle-orm/postgres/pro-migrations/pglite';
 *
 * await resolveMigration('./data', { migrationsFolder: './drizzle' }, { migration: '20250101000000_init', statement: 2 });
 * ```
 */
export async function resolveMigration(
	connection: PostgresPgliteConnection,
	config: MigrationConfig,
	target: PgResolveMigration,
): Promise<void> {
	const migrations = readPgMigrationFiles(config);
	// An instance that was passed in stays open; one created here is closed at the end
	const own = isInstance(connection) ? undefined : createInstance(connection);
	const client = await connect(own ?? (connection as PGliteLike));
	try {
		return await runAsyncProgram(() =>
			resolveMigrationProgram(migrations, pgMigrationRunner(construct(client)), config, target)
		);
	} finally {
		await client.end();
		await own?.close();
	}
}

export type { PgMigrationConfig, PgResolveMigration } from './migration-program.ts';
