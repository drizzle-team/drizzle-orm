import chalk from 'chalk';
import { DrizzleQueryError, sql } from 'drizzle-orm';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { migrationLogger } from 'drizzle-orm/postgres/pro-migrations/logger';
import {
	applyMigration,
	databaseErrorMessage,
	pendingMigrations,
	type PgMigrationMeta,
	type PgResolveMigration,
	prepareMigrate,
	resolveMigration,
} from 'drizzle-orm/postgres/pro-migrations/migration-program';
import { pgMigrationRunner } from 'drizzle-orm/postgres/pro-migrations/migration-runner';
import { readPgMigrationFiles } from 'drizzle-orm/postgres/pro-migrations/utils';
import { runAsyncProgram } from 'drizzle-orm/runtime/async';
import { renderWithTask } from 'hanji';
import { join } from 'path';
import ws from 'ws';
import type { DB } from '../../utils';
import { ConfigConnectionCliError, UnsupportedCommandCliError } from '../errors';
import type { PostgresCredentials } from '../validations/postgres';
import { error as errorText, humanLog, MigratePgProProgress } from '../views';
import { failureLines, lineWidth, type MigrationRow, readMigrationRows } from './migrate-status-postgres';

type Config = MigrationConfig & { migrationsTable: string; migrationsSchema: string };

type RunnerParameters = Parameters<typeof pgMigrationRunner>;

interface Connection {
	/** One connection for the whole run: a migration without a transaction can set something for its session */
	db: RunnerParameters[0];
	/** Gives what the progress of a running statement is read on. Not set where nothing can be read meanwhile */
	openMonitor?: RunnerParameters[2];
	close: () => Promise<unknown>;
}

/** Connects with the bundled Drizzle Postgres client, whichever drivers are installed */
const connect = async (credentials: PostgresCredentials): Promise<Connection> => {
	const { drizzle } = await import('drizzle-orm/postgres');

	if ('driver' in credentials) {
		if (credentials.driver === 'aws-data-api') {
			humanLog(`Using 'drizzle-orm/postgres/pro-migrations/aurora'`);
			const { drizzle: drizzleAurora } = await import('drizzle-orm/postgres/aurora');
			const { database, resourceArn, secretArn } = credentials;
			const db = drizzleAurora({ connection: { database, resourceArn, secretArn } });
			// Every query is a request of its own, so the progress is read on the same client
			return { db, openMonitor: async () => ({ db }), close: () => db.$client.end() };
		}

		if (credentials.driver === 'pglite') {
			humanLog(`Using 'drizzle-orm/postgres/pro-migrations/pglite'`);
			const { PGlite } = await import('@electric-sql/pglite');
			const { connect } = await import('drizzle-orm/postgres/pglite');
			const own = 'client' in credentials
				? undefined
				: new PGlite(credentials.url.startsWith('file:') ? credentials.url.slice(5) : credentials.url);
			const client = await connect(own ?? (credentials as { client: InstanceType<typeof PGlite> }).client);
			return {
				db: drizzle({ client }),
				close: async () => {
					await client.end();
					await own?.close();
				},
			};
		}

		throw new UnsupportedCommandCliError('migrate', `--pro doesn't support the '${credentials.driver}' driver.`, {
			dialect: 'postgresql',
			option: 'pro',
		});
	}

	if ('client' in credentials) {
		const { Pool } = await import('drizzle-orm/postgres');
		const pool = credentials.client;
		if (!(pool instanceof Pool)) {
			throw new ConfigConnectionCliError(
				'postgresql',
				['client'],
				errorText(
					`dbCredentials.client is not a Drizzle Postgres Pool. Pass a Pool from '@drizzle-team/postgres' or 'drizzle-orm/postgres' as 'dbCredentials.client'`,
				),
			);
		}

		humanLog(`Using 'drizzle-orm/postgres/pro-migrations'`);
		const client = await pool.acquire();
		return {
			db: drizzle({ client }),
			// A pool of one connection has none to read on, and waiting for it would never end
			openMonitor: (pool as unknown as { max: number }).max > 1
				? async () => {
					const second = await pool.acquire();
					return { db: drizzle({ client: second }), end: async () => pool.release(second) };
				}
				: undefined,
			close: async () => pool.release(client),
		};
	}

	const { connect, parseConnectionString } = await import('drizzle-orm/postgres');
	const isUrl = 'url' in credentials;
	const host = isUrl ? parseConnectionString(credentials.url).host : credentials.host;
	const ssl = isUrl
		? undefined
		: credentials.ssl === 'prefer' || credentials.ssl === 'require' || credentials.ssl === 'allow'
		? 'require' as const
		: credentials.ssl;
	const config = isUrl ? { url: credentials.url } : { ...credentials, ssl };

	const neon = host && /\.neon\.tech$/i.test(host) ? await import('drizzle-orm/postgres/neon-ws') : undefined;
	const open = () => neon ? neon.connect({ ...config, webSocketConstructor: ws }) : connect(config);

	humanLog(`Using 'drizzle-orm/postgres/pro-migrations${neon ? '/neon-ws' : ''}'`);
	const client = await open();
	return {
		db: drizzle({ client }),
		openMonitor: async () => {
			const second = await open();
			return { db: drizzle({ client: second }), end: () => second.end() };
		},
		close: () => client.end(),
	};
};

/**
 * Which statement of `migration` failed, with the text `statement`. When the migration has that text once, it's that
 * one. When it has it more than once (a batch repeated), a migration without a transaction has recorded in the
 * migrations table how far it got and the statement that failed: the failed one is the one after the applied ones. A
 * migration in a transaction records nothing. `undefined`: not known
 */
const failedStatementPosition = async (db: DB, config: Config, migration: PgMigrationMeta, statement: string) => {
	const statements = migration.sql.map((it) => it.statement);
	const index = statements.indexOf(statement);
	if (index === statements.lastIndexOf(statement)) return index;

	const rows = await readMigrationRows(db, config.migrationsSchema, config.migrationsTable).catch(
		(): MigrationRow[] => [],
	);
	const row = rows === 'old_format' ? undefined : rows.find((it) => it.name === migration.name);
	// The row's failure is this one: not a row left by an earlier attempt, or one whose error couldn't be recorded
	if (row?.applied_statements && row.error_statement === statement) return row.applied_statements.length;
	return undefined;
};

/**
 * `migrate --pro`: runs drizzle-orm's `postgres/pro-migrations` step by step, so a failure names the folder and
 * the statement that failed. The view is the migrator's logger: it shows the folders, their statements, and the progress
 * of a concurrent index.
 */
export const handle = async (credentials: PostgresCredentials, config: Config) => {
	const { db, openMonitor, close } = await connect(credentials);
	// Without a terminal nothing can be redrawn: drizzle-orm's own logger writes line by line. To stdout, as the rest of
	// kit's output, so that a CI log keeps the order
	// Long running tasks should not copy the results of the whole blocks - use default Drizzle Logger
	const progress = new MigratePgProProgress(!process.stdout.isTTY ? migrationLogger(process.stdout) : undefined);
	const runner = pgMigrationRunner(db, 'transaction', openMonitor, progress);

	const run = async () => {
		try {
			const prepared = await runAsyncProgram(() => prepareMigrate(readPgMigrationFiles(config), runner, config));
			const pending = pendingMigrations(prepared);
			progress.pending(pending.map((it) => it.name));

			for (const migration of pending) {
				try {
					await runAsyncProgram(() => applyMigration(migration, runner, prepared));
				} catch (error) {
					// A statement of the folder failed: the view shows it as `--status` does, rather than the error's whole
					// text with the whole statement. The query error has the statement as it is in the file (`sql.raw`).
					// Other errors (the program's own) keep their own text
					if (error instanceof DrizzleQueryError && migration.sql.some((it) => it.statement === error.query)) {
						const path = join(config.migrationsFolder, migration.name, 'migration.sql');
						const failed = { statement: error.query, error: databaseErrorMessage(error) };
						const query = async <T>(text: string) => (await runner.objects(sql.raw(text), [])) as T[];
						const index = await failedStatementPosition({ query }, config, migration, error.query);
						progress.onFail(failureLines(path, migration, index, failed, lineWidth()));
					}
					throw error;
				}
			}
		} finally {
			await close();
		}
	};

	// renderWithTask prints the rejected view and exits with code 1 when run() throws
	await renderWithTask(progress, run());
};

/**
 * `migrate --pro --resolve`: records a migration, or one statement of it, as applied without running it. What can't be
 * recorded is an error of drizzle-orm's, with the reason
 */
export const resolve = async (credentials: PostgresCredentials, config: Config, target: PgResolveMigration) => {
	const migrations = readPgMigrationFiles(config);
	const { db, close } = await connect(credentials);
	try {
		const runner = pgMigrationRunner(db, 'transaction', undefined, false);
		await runAsyncProgram(() => resolveMigration(migrations, runner, config, target));
	} finally {
		await close();
	}

	const what = target.statement === undefined ? target.migration : `${target.migration}, statement ${target.statement}`;
	humanLog(`[${chalk.green('✓')}] ${what}: recorded as applied`);
};
