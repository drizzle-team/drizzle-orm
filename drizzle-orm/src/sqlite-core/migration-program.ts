import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import {
	getMigrationsToRun,
	matchMigrationRows,
	type MigrationMeta,
	type MigrationRunner,
	type UpgradeResult,
} from '~/migrator.utils.ts';
import { perform, type QueryProgram } from '~/runtime/core.ts';
import { type SQL, sql } from '~/sql/sql.ts';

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
	// this can be null from legacy implementation where id was serial
	const dbRows = yield* perform<{ id: number | null; hash: string; created_at: number }[]>(
		runner.objects(sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`, ['id', 'hash', 'created_at']),
	);

	const toApply = matchMigrationRows(dbRows, localMigrations);

	// 3. Create extra column and backfill names for matched migrations
	const statements: SQL[] = [
		sql`ALTER TABLE ${table} ADD COLUMN ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD COLUMN ${sql.identifier('applied_at')} TEXT`,
	];
	for (const { row, name } of toApply) {
		const updateQuery = sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${
			sql.identifier('applied_at')
		} = NULL WHERE`;

		// id is NULL in tables that the first migrator created with `id SERIAL`. Rows can share a hash (the same SQL), so
		// both hash and created_at select the row
		if (row.id) updateQuery.append(sql` ${sql.identifier('id')} = ${row.id}`);
		else {
			updateQuery.append(
				sql` ${sql.identifier('created_at')} = ${String(row.created_at)} AND ${sql.identifier('hash')} = ${row.hash}`,
			);
		}

		statements.push(updateQuery);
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
	const tableExists = yield* perform<unknown[]>(
		runner.objects(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${migrationsTable}`, ['1']),
	);

	if (tableExists.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = yield* perform<{ column_name: string }[]>(
		runner.objects(sql`SELECT name as column_name FROM pragma_table_info(${migrationsTable})`, ['column_name']),
	);

	const version = getVersionFor(rows.map((r) => r.column_name));

	if (version < 1) yield* upToV1(migrationsTable, runner, localMigrations);

	return { newDb: false };
}

/**
 * Applies the migrations that the database doesn't have yet, all or none of them. With `init`, records the single
 * local migration as applied, or gives the reason it can't
 */
export function* migrate(
	migrations: MigrationMeta[],
	runner: MigrationRunner,
	config?: string | Omit<MigrationConfig, 'migrationsFolder'>,
): QueryProgram<void | MigratorInitFailResponse> {
	const migrationsTable = typeof config === 'object'
		? config.migrationsTable ?? '__drizzle_migrations'
		: '__drizzle_migrations';
	const table = sql.identifier(migrationsTable);
	const record = (migration: MigrationMeta) =>
		sql`insert into ${table} ("hash", "created_at", "name", "applied_at") values(${migration.hash}, ${migration.folderMillis}, ${migration.name}, ${
			new Date().toISOString()
		})`;

	// Detect DB version and upgrade table schema if needed
	const { newDb } = yield* upgradeIfNeeded(migrationsTable, runner, migrations);

	// Create table with latest schema (version 1) if this is a new database
	if (newDb) {
		yield* perform(
			runner.execute(sql`
				CREATE TABLE IF NOT EXISTS ${table} (
					id INTEGER PRIMARY KEY,
					hash text NOT NULL,
					created_at numeric,
					name text,
					applied_at TEXT
				)
			`),
		);
	}

	const dbMigrations = yield* perform<{ id: number; hash: string; created_at: string; name: string | null }[]>(
		runner.objects(sql`SELECT id, hash, created_at, name FROM ${table}`, ['id', 'hash', 'created_at', 'name']),
	);

	if (typeof config === 'object' && config.init) {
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
