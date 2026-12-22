import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import {
	getMigrationsToRun,
	matchMigrationRows,
	type MigrationMeta,
	type MigrationRunner,
	type UpgradeResult,
} from '~/migrator.utils.ts';
import { asyncMigrationRunner } from '~/runtime/async.ts';
import { perform, type QueryProgram } from '~/runtime/core.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import type { SingleStoreDatabase } from './db.ts';

/** The migrator's view of a database */
export function singlestoreMigrationRunner(db: SingleStoreDatabase<any, any, any>): MigrationRunner {
	return asyncMigrationRunner({
		execute: (query) => db.session.execute(query),
		objects: (query) => db.session.objects(query),
		transaction: (transaction) => db.session.transaction(transaction),
	});
}

const getVersionFor = (columns: string[]): number => {
	if (columns.includes('name')) return 1;
	return 0;
};

/**
 * Upgrade from version 0 to version 1:
 * 1. Read all existing DB migrations
 * 2. Match each DB row to a local migration with `matchMigrationRows`
 * 3. Create extra column and backfill names for matched migrations
 */
function* upToV1(
	migrationsTable: string,
	runner: MigrationRunner,
	localMigrations: MigrationMeta[],
): QueryProgram<void> {
	const table = sql`${sql.identifier(migrationsTable)}`;

	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = yield* perform<{ id: number; hash: string; created_at: string }[]>(
		runner.objects(sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`, ['id', 'hash', 'created_at']),
	);

	const toApply = matchMigrationRows(dbRows, localMigrations);

	// 3. Create extra column and backfill names for matched migrations
	const statements: SQL[] = [
		sql`ALTER TABLE ${table} ADD ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD ${sql.identifier('applied_at')} TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
	];
	for (const { row, name } of toApply) {
		statements.push(
			sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${sql.identifier('applied_at')} = NULL WHERE ${
				sql.identifier('id')
			} = ${row.id}`,
		);
	}

	yield* perform(runner.atomically(statements));
}

/**
 * Detects the current version of the migrations table schema and upgrades it if needed.
 *
 * Version 0: Original schema (id, hash, created_at)
 * Version 1: Extended schema (id, hash, created_at, name, applied_at)
 */
function* upgradeIfNeeded(
	migrationsTable: string,
	runner: MigrationRunner,
	localMigrations: MigrationMeta[],
): QueryProgram<UpgradeResult> {
	// Check if the table exists at all
	const result = yield* perform<unknown[]>(
		runner.objects(
			sql`SELECT 1 FROM information_schema.tables
			WHERE table_name = ${migrationsTable}
			AND table_schema = DATABASE()`,
			['1'],
		),
	);

	if (result.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = yield* perform<{ column_name: string }[]>(
		runner.objects(
			sql`SELECT column_name as \`column_name\`
			FROM information_schema.columns
			WHERE table_name = ${migrationsTable}
			AND table_schema = DATABASE()
			ORDER BY ordinal_position`,
			['column_name'],
		),
	);

	const version = getVersionFor(rows.map((r) => r.column_name));

	if (version < 1) yield* upToV1(migrationsTable, runner, localMigrations);

	return { newDb: false };
}

/**
 * Applies the migrations that the database doesn't have yet, in one transaction (or the driver's equivalent). With
 * `init`, records the single local migration as applied, or gives the reason it can't
 */
export function* migrate(
	migrations: MigrationMeta[],
	runner: MigrationRunner,
	config: Omit<MigrationConfig, 'migrationsSchema'>,
): QueryProgram<void | MigratorInitFailResponse> {
	const migrationsTable = config.migrationsTable ?? '__drizzle_migrations';
	const table = sql.identifier(migrationsTable);
	const record = (migration: MigrationMeta) =>
		sql`insert into ${table} (\`hash\`, \`created_at\`, \`name\`) values(${migration.hash}, ${migration.folderMillis}, ${migration.name})`;

	// Detect DB version and upgrade table schema if needed
	const { newDb } = yield* upgradeIfNeeded(migrationsTable, runner, migrations);

	if (newDb) {
		yield* perform(
			runner.execute(sql`
				CREATE TABLE IF NOT EXISTS ${table} (
					id SERIAL PRIMARY KEY,
					hash TEXT NOT NULL,
					created_at BIGINT,
					name TEXT,
					applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
				)
			`),
		);
	}

	const dbMigrations = yield* perform<{ id: number; hash: string; created_at: string; name: string | null }[]>(
		runner.objects(sql`select id, hash, created_at, name from ${table}`, ['id', 'hash', 'created_at', 'name']),
	);

	if (config.init) {
		if (dbMigrations.length) return { exitCode: 'databaseMigrations' as const };
		if (migrations.length > 1) return { exitCode: 'localMigrations' as const };

		const [migration] = migrations;
		if (!migration) return;

		yield* perform(runner.atomically([record(migration)]));
		return;
	}

	const statements: SQL[] = [];
	for (const migration of getMigrationsToRun({ localMigrations: migrations, dbMigrations })) {
		for (const statement of migration.sql) statements.push(sql.raw(statement));
		statements.push(record(migration));
	}

	if (statements.length) yield* perform(runner.atomically(statements));
}
