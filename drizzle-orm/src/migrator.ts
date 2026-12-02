import crypto from 'node:crypto';
import fs, { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatToMillis, NO_TRANSACTION_DIRECTIVE } from './migrator.utils.ts';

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

export interface MigrationMeta {
	sql: string[];
	folderMillis: number;
	hash: string;
	bps: boolean;
	name: string;
	/** The file starts with {@link NO_TRANSACTION_DIRECTIVE}: its statements run one by one, without a transaction */
	noTransaction?: boolean;
	/**
	 * Hashes of the statements, as `st<num>:<sha256>`: what a migration that runs statement by statement (without a
	 * transaction, or on DSQL) keeps of the statements it applied
	 */
	statementHashes?: string[];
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
export function hashStatements(migration: MigrationMeta): string[] {
	return migration.sql.map((stmt, i) => `st${i + 1}:${crypto.createHash('sha256').update(stmt.trim()).digest('hex')}`);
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

		const [firstLine = ''] = query.split(/\r?\n/, 1);
		const noTransaction = firstLine.trim() === NO_TRANSACTION_DIRECTIVE;

		// The directive isn't part of the first statement, so it's not sent to the database
		const statements = noTransaction ? query.slice(firstLine.length) : query;
		const result = statements.split('--> statement-breakpoint');

		const millis = formatToMillis(migrationDate);

		const meta: MigrationMeta = {
			sql: result,
			bps: true,
			noTransaction,
			folderMillis: millis,
			hash: crypto.createHash('sha256').update(query).digest('hex'),
			name: migration.name,
		};
		// Hashed here, where `node:crypto` is: the migrator itself also runs where it isn't
		// Every migration: on DSQL all of them run statement by statement
		meta.statementHashes = hashStatements(meta);
		migrationQueries.push(meta);
	}

	return migrationQueries;
}
