import type { MigrationConfig, MigrationMeta, MigratorInitFailResponse } from '~/migrator.ts';
import { getMigrationsToRun } from '~/migrator.utils.ts';
import { perform, type QueryProgram } from '~/runtime/core.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { GET_VERSION_FOR, matchMigrationRows, type MigrationRunner, type UpgradeResult } from './utils.ts';

/**
 * Upgrade from version 0 to version 1:
 * 1. Read all existing DB migrations
 * 2. Match each DB row to a local migration with `matchMigrationRows`
 * 3. Create extra column and backfill names for matched migrations
 */
function* upToV1(
	migrationsSchema: string,
	migrationsTable: string,
	runner: MigrationRunner,
	localMigrations: MigrationMeta[],
	table: SQL,
): QueryProgram<void> {
	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = yield* perform<{ id: number; hash: string; created_at: string }[]>(
		runner.objects(sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`, ['id', 'hash', 'created_at']),
	);

	const toApply = matchMigrationRows(dbRows, localMigrations);

	// 3. Create extra column and backfill names for matched migrations
	const statements: SQL[] = [
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
			sql.identifier('applied_at')
		} timestamp with time zone DEFAULT now()`,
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
export function* upgradeIfNeeded(
	migrationsSchema: string,
	migrationsTable: string,
	runner: MigrationRunner,
	localMigrations: MigrationMeta[],
	/** How statements reference the table: qualified with `migrationsSchema` by default */
	table: SQL = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`,
): QueryProgram<UpgradeResult> {
	// Check if the table exists at all
	const result = yield* perform<unknown[]>(
		runner.objects(
			sql`SELECT 1 FROM information_schema.tables
			WHERE table_schema = ${migrationsSchema}
			AND table_name = ${migrationsTable}`,
			['1'],
		),
	);

	if (result.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = yield* perform<{ schema: string; table_name: string; column_name: string; type: string }[]>(
		runner.objects(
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
			['schema', 'table_name', 'column_name', 'type'],
		),
	);

	const version = GET_VERSION_FOR.pg(rows.map((r) => r.column_name));

	if (version < 1) yield* upToV1(migrationsSchema, migrationsTable, runner, localMigrations, table);

	return { newDb: false };
}

/**
 * Applies the migrations that the database doesn't have yet, in one transaction (or the driver's equivalent). With
 * `init`, records the single local migration as applied, or gives the reason it can't.
 *
 * `schemaless`: the table is referenced unqualified, from the session's `search_path`, and no schema is created; the
 * upgrade looks for it in `public` (`xata-http`)
 */
export function* migrate(
	migrations: MigrationMeta[],
	runner: MigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
	schemaless?: boolean,
): QueryProgram<void | MigratorInitFailResponse> {
	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: config.migrationsTable ?? '__drizzle_migrations';
	const migrationsSchema = schemaless
		? 'public'
		: typeof config === 'string'
		? 'drizzle'
		: config.migrationsSchema ?? 'drizzle';
	const table = schemaless
		? sql`${sql.identifier(migrationsTable)}`
		: sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;
	const record = (migration: MigrationMeta) =>
		sql`insert into ${table} ("hash", "created_at", "name") values(${migration.hash}, ${migration.folderMillis}, ${
			migration.name ?? null
		})`;

	if (!schemaless) {
		yield* perform(runner.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`));
	}

	// Detect DB version and upgrade table schema if needed
	const { newDb } = yield* upgradeIfNeeded(migrationsSchema, migrationsTable, runner, migrations, table);

	// Create table with latest schema (version 1) if this is a new database
	if (newDb) {
		yield* perform(
			runner.execute(sql`
				CREATE TABLE IF NOT EXISTS ${table} (
					id SERIAL PRIMARY KEY,
					hash text NOT NULL,
					created_at bigint,
					name text,
					applied_at timestamp with time zone DEFAULT now()
				)
			`),
		);
	}

	const dbMigrations = yield* perform<{ id: number; hash: string; created_at: string; name: string }[]>(
		runner.objects(sql`select id, hash, created_at, name from ${table}`, ['id', 'hash', 'created_at', 'name']),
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
