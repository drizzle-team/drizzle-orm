import type { MigrationMeta } from '~/migrator.utils.ts';
import type { MsSqlSession } from '~/mssql-core/session.ts';
import { sql } from '~/sql/sql.ts';
import { GET_VERSION_FOR, matchMigrationRows, type UpgradeResult } from './utils.ts';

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
export async function upgradeIfNeeded(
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

	const version = GET_VERSION_FOR.mssql(rows.recordset.map((r) => r.column_name));

	if (version < 1) await upToV1(migrationsSchema, migrationsTable, session, localMigrations);

	return { newDb: false };
}
