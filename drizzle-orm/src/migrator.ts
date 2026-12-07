import crypto from 'node:crypto';
import fs, { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
	formatToMillis,
	type MigrationMeta,
	NO_TRANSACTION_DIRECTIVE,
	type PgMigrationMeta,
} from './migrator.utils.ts';

export interface KitConfig {
	out: string;
	schema: string;
}

export interface MigrationConfig {
	migrationsFolder: string;
	migrationsTable?: string;
	migrationsSchema?: string;
	/** @internal */
	init?: boolean;
}

export interface MigrationFromJournalConfig {
	migrationsJournal: MigrationsJournal;
	migrationsTable?: string;
}

export type MigrationsJournal = {
	sql: string;
	timestamp: number;
	name: string;
}[];

/** Only gets returned if migrator failed with `init: true` used by `drizzle-kit pull --init`*/
export interface MigratorInitFailResponse {
	exitCode: 'databaseMigrations' | 'localMigrations';
}

/** Only gets returned if migrator failed with `init: true` used by `drizzle-kit pull --init`*/
export interface MigratorInitFailResponse {
	exitCode: 'databaseMigrations' | 'localMigrations';
}

/**
 * Hashes of the migration's statements in their order, as `st<num>:<sha256>`. The migrations table stores them for the
 * applied statements of a migration that runs without a transaction.
 */
export function hashStatements(migration: Pick<PgMigrationMeta, 'sql'>): string[] {
	return migration.sql.map((stmt, i) => `st${i + 1}:${crypto.createHash('sha256').update(stmt.trim()).digest('hex')}`);
}

/**
 * The migrations of a folder for the Postgres migrator: {@link readMigrationFiles}, with the no-transaction directive
 * taken off the first statement and the statements hashed. Only Postgres has migrations without a transaction, so the
 * other dialects read their folders without either.
 */
export function readPgMigrationFiles(config: MigrationConfig): PgMigrationMeta[] {
	return readMigrationFiles(config).map((migration) => {
		const [first = '', ...rest] = migration.sql;
		const [firstLine = ''] = first.split(/\r?\n/, 1);
		const noTransaction = firstLine.trim() === NO_TRANSACTION_DIRECTIVE;

		// The directive isn't part of the first statement, so it's not sent to the database
		const sql = noTransaction ? [first.slice(firstLine.length), ...rest] : migration.sql;
		// Hashed here, where `node:crypto` is: the migrator itself also runs where it isn't
		// Every migration: on DSQL all of them run statement by statement
		return { ...migration, sql, noTransaction, statementHashes: hashStatements({ sql }) };
	});
}

export function readMigrationFiles(config: MigrationConfig): MigrationMeta[] {
	if (fs.existsSync(`${config.migrationsFolder}/meta/_journal.json`)) {
		// it means user has folders V2
		// we need to warn to up the folders
		throw Error(
			'We detected that you have old drizzle-kit migration folders. You must upgrade drizzle-kit and run "drizzle-kit up"',
		);
	}

	const migrationFolderTo = config.migrationsFolder;

	const migrationQueries: MigrationMeta[] = [];

	const migrations = readdirSync(migrationFolderTo)
		.map((subdir) => ({ path: join(migrationFolderTo, subdir, 'migration.sql'), name: subdir }))
		.filter((it) => existsSync(it.path));

	migrations.sort((a, b) => a.name.localeCompare(b.name));

	for (const migration of migrations) {
		const migrationPath = migration.path;
		const migrationDate = migration.name.slice(0, 14);
		const query = fs.readFileSync(migrationPath).toString();

		const result = query.split('--> statement-breakpoint');

		const millis = formatToMillis(migrationDate);

		migrationQueries.push({
			sql: result,
			bps: true,
			folderMillis: millis,
			hash: crypto.createHash('sha256').update(query).digest('hex'),
			name: migration.name,
		});
	}

	return migrationQueries;
}
