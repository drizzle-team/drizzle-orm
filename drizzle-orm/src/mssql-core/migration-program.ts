import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { getMigrationsToRun, matchMigrationRows, type MigrationMeta, type UpgradeResult } from '~/migrator.utils.ts';
import { sql } from '~/sql/sql.ts';
import type { MsSqlSession } from './session.ts';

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
const upToV1 = async (
	migrationsSchema: string,
	migrationsTable: string,
	session: MsSqlSession,
	localMigrations: MigrationMeta[],
): Promise<void> => {
	const table = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = await session.execute<{ recordset: { id: number; hash: string; created_at: string }[] }>(
		sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`,
	);

	const toApply = matchMigrationRows(dbRows.recordset, localMigrations);

	// 3. Create extra column and backfill names for matched migrations
	await session.transaction(async (tx) => {
		await tx.execute(sql`ALTER TABLE ${table} ADD ${sql.identifier('name')} text`);
		await tx.execute(
			sql`ALTER TABLE ${table} ADD ${sql.identifier('applied_at')} datetime2 DEFAULT GETUTCDATE()`,
		);
		for (const { row, name } of toApply) {
			await tx.execute(
				sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${sql.identifier('applied_at')} = NULL WHERE ${
					sql.identifier('id')
				} = ${row.id}`,
			);
		}
	});
};

/**
 * Detects the current version of the migrations table schema and upgrades it if needed.
 *
 * Version 0: Original schema (id, hash, created_at)
 * Version 1: Extended schema (id, hash, created_at, name, applied_at)
 */
async function upgradeIfNeeded(
	migrationsSchema: string,
	migrationsTable: string,
	session: MsSqlSession,
	localMigrations: MigrationMeta[],
): Promise<UpgradeResult> {
	// Check if the table exists at all
	const result = await session.execute<{ recordset: { [key: string]: unknown }[] }>(
		sql`SELECT 1 FROM INFORMATION_SCHEMA.TABLES 
			WHERE TABLE_SCHEMA = ${migrationsSchema} 
			AND TABLE_NAME = ${migrationsTable}`,
	);

	if (result.recordset.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = await session.execute<{ recordset: { column_name: string }[] }>(
		sql`SELECT COLUMN_NAME as [column_name]
		FROM INFORMATION_SCHEMA.COLUMNS
		WHERE TABLE_SCHEMA = ${migrationsSchema}
		AND TABLE_NAME = ${migrationsTable}
		ORDER BY ORDINAL_POSITION`,
	);

	const version = getVersionFor(rows.recordset.map((r) => r.column_name));

	if (version < 1) await upToV1(migrationsSchema, migrationsTable, session, localMigrations);

	return { newDb: false };
}

/**
 * Applies the migrations that the database doesn't have yet. With `init`, records the single local migration as
 * applied, or gives the reason it can't
 */
export async function migrate(
	migrations: MigrationMeta[],
	session: MsSqlSession,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrationsSchema = typeof config === 'string'
		? 'drizzle'
		: (config.migrationsSchema ?? 'drizzle');

	const migrationSchemaCreate = sql`
		IF NOT EXISTS (
			SELECT 1 FROM sys.schemas WHERE name = ${migrationsSchema}
		)
		EXEC(\'CREATE SCHEMA ${sql.identifier(migrationsSchema)}\')
	`;

	await session.execute(migrationSchemaCreate);

	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: (config.migrationsTable ?? '__drizzle_migrations');

	// Detect DB version and upgrade table schema if needed
	const { newDb } = await upgradeIfNeeded(
		migrationsSchema,
		migrationsTable,
		session,
		migrations,
	);

	if (newDb) {
		const migrationTableCreate = sql`
		IF NOT EXISTS (
			SELECT 1 FROM INFORMATION_SCHEMA.TABLES 
			WHERE TABLE_NAME = ${migrationsTable} AND TABLE_SCHEMA = ${migrationsSchema}
		)
		CREATE TABLE ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)} (
			id bigint identity PRIMARY KEY,
			hash text NOT NULL,
			created_at bigint,
			name text,
			applied_at datetime2 NOT NULL DEFAULT GETUTCDATE()
		)
	`;

		await session.execute(migrationTableCreate);
	}

	const dbMigrations = (
		await session.execute<{
			recordset: {
				id: number;
				hash: string;
				created_at: string;
				name: string | null;
			}[];
		}>(
			sql`select id, hash, created_at, name from ${sql.identifier(migrationsSchema)}.${
				sql.identifier(
					migrationsTable,
				)
			}`,
		)
	).recordset;

	if (typeof config === 'object' && config.init) {
		if (dbMigrations.length > 0) {
			return { exitCode: 'databaseMigrations' as const };
		}

		if (migrations.length > 1) {
			return { exitCode: 'localMigrations' as const };
		}

		const [migration] = migrations;

		if (!migration) return;

		await session.execute(
			sql`insert into ${sql.identifier(migrationsSchema)}.${
				sql.identifier(
					migrationsTable,
				)
			} ([hash], [created_at], [name]) values(${migration.hash}, ${migration.folderMillis}, ${migration.name})`,
		);

		return;
	}

	const migrationsToRun = getMigrationsToRun({
		localMigrations: migrations,
		dbMigrations,
	});
	for (const migration of migrationsToRun) {
		await session.transaction(async (tx) => {
			for (const stmt of migration.sql) {
				await tx.execute(sql.raw(stmt));
			}
			await tx.execute(
				sql`insert into ${sql.identifier(migrationsSchema)}.${
					sql.identifier(
						migrationsTable,
					)
				} ([hash], [created_at], [name]) values(${migration.hash}, ${migration.folderMillis}, ${migration.name})`,
			);
		});
	}
}
