import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { getMigrationsToRun, matchMigrationRows, type MigrationMeta, type UpgradeResult } from '~/migrator.utils.ts';
import { sql } from '~/sql/sql.ts';
import type { CockroachSession } from './session.ts';

const getLedgerVersion = (columns: string[]): number => {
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
async function upgradeIfNeeded(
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

	const version = getLedgerVersion(rows.map((r) => r.column_name));

	if (version < 1) await upToV1(migrationsSchema, migrationsTable, session, localMigrations);

	return { newDb: false };
}

/**
 * Applies the migrations that the database doesn't have yet. With `init`, records the single local migration as
 * applied, or gives the reason it can't
 */
export async function migrate(
	migrations: MigrationMeta[],
	session: CockroachSession,
	config: string | MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: (config.migrationsTable ?? '__drizzle_migrations');
	const migrationsSchema = typeof config === 'string'
		? 'drizzle'
		: (config.migrationsSchema ?? 'drizzle');

	await session.execute(
		sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`,
	);

	const { newDb } = await upgradeIfNeeded(
		migrationsSchema,
		migrationsTable,
		session,
		migrations,
	);

	if (newDb) {
		const migrationTableCreate = sql`
		CREATE TABLE IF NOT EXISTS ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)} (
			id INT GENERATED ALWAYS AS IDENTITY,
			hash text NOT NULL,
			created_at bigint,
			name text,
			applied_at timestamp with time zone DEFAULT now()
		)
	`;

		await session.execute(migrationTableCreate);
	}

	const dbMigrations = await session.objects<{
		id: number;
		hash: string;
		created_at: string;
		name: string | null;
	}>(
		sql`select id, hash, created_at, name from ${sql.identifier(migrationsSchema)}.${
			sql.identifier(
				migrationsTable,
			)
		}`,
	);

	if (typeof config === 'object' && config.init) {
		if (dbMigrations.length) {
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
			} ("hash", "created_at", "name") 
			values (${migration.hash}, ${migration.folderMillis}, ${migration.name})`,
		);

		return;
	}

	const migrationsToRun = getMigrationsToRun({
		localMigrations: migrations,
		dbMigrations,
	});
	for await (const migration of migrationsToRun) {
		await session.transaction(async (tx) => {
			for (const stmt of migration.sql) {
				await tx.execute(sql.raw(stmt));
			}
			await tx.execute(
				sql`insert into ${sql.identifier(migrationsSchema)}.${
					sql.identifier(
						migrationsTable,
					)
				} ("hash", "created_at", "name") values(${migration.hash}, ${migration.folderMillis}, ${migration.name})`,
			);
		});
	}
}
