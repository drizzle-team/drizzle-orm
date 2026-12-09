import type { CockroachSession } from '~/cockroach-core/session.ts';
import type { MigrationMeta } from '~/migrator.utils.ts';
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
	session: CockroachSession,
	localMigrations: MigrationMeta[],
): Promise<void> => {
	const table = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = await session.objects<{ id: number; hash: string; created_at: string }>(
		sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`,
	);

	const toApply = matchMigrationRows(dbRows, localMigrations);

	// 3. Create extra column and backfill names for matched migrations
	await session.transaction(async (tx) => {
		// 1. Add new columns
		await tx.execute(sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.identifier('name')} text`);
		await tx.execute(
			sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
				sql.identifier('applied_at')
			} timestamp with time zone DEFAULT now()`,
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
	session: CockroachSession,
	localMigrations: MigrationMeta[],
): Promise<UpgradeResult> {
	// Check if the table exists at all
	const tableExists = await session.objects<{ 1: '1' }>(
		sql`SELECT 1 FROM information_schema.tables
			WHERE table_schema = ${migrationsSchema}
			AND table_name = ${migrationsTable}`,
	);

	if (tableExists.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = await session.objects<{ schema: string; table_name: string; column_name: string; type: string }>(
		sql`SELECT
            n.nspname AS "schema",
            c.relname AS "table_name",
            a.attname AS "column_name",
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS "type"
        FROM
            pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE
            a.attnum > 0
            AND NOT a.attisdropped
            AND n.nspname = ${migrationsSchema}
            AND c.relname = ${migrationsTable}
        ORDER BY a.attnum;`,
	);

	const version = GET_VERSION_FOR.cockroach(rows.map((r) => r.column_name));

	if (version < 1) await upToV1(migrationsSchema, migrationsTable, session, localMigrations);

	return { newDb: false };
}
