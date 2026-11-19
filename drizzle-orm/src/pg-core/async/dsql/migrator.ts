import {
	type MigrationConfig,
	type MigrationMeta,
	type MigratorInitFailResponse,
	readMigrationFiles,
} from '~/migrator.ts';
import { getMigrationsToRun } from '~/migrator.utils.ts';
import type { PgQueryResultHKT } from '~/pg-core/session.ts';
import { sql } from '~/sql/sql.ts';
import { upgradeIfNeeded } from '~/up-migrations/dsql.ts';
import type { DsqlAsyncDatabase } from './db.ts';

export async function prepareMigrate(
	db: DsqlAsyncDatabase<PgQueryResultHKT, any>,
	config: MigrationConfig,
): Promise<
	{
		localMigrations: MigrationMeta[];
		dbMigrations: { id: number; hash: string; created_at: string; name: string }[];
		migrationsTable: string;
		migrationsSchema: string;
	}
> {
	const localMigrations = readMigrationFiles(config);

	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: config.migrationsTable ?? '__drizzle_migrations';
	const migrationsSchema = typeof config === 'string' ? 'drizzle' : config.migrationsSchema ?? 'drizzle';

	await db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`);

	// Detect DB version and upgrade table schema if needed
	const { newDb } = await upgradeIfNeeded(migrationsSchema, migrationsTable, db, localMigrations);

	// Create table with latest schema (version 1) if this is a new database
	// DSQL has no `SERIAL` type: the ids are passed to applyMigrations
	if (newDb) {
		const migrationTableCreate = sql`
			CREATE TABLE IF NOT EXISTS ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)} (
				id integer PRIMARY KEY,
				hash text NOT NULL,
				created_at bigint,
				name text,
				applied_at timestamp with time zone DEFAULT now()
			)
		`;
		await db.execute(migrationTableCreate);
	}

	const dbMigrations = await db.session.objects<{ id: number; hash: string; created_at: string; name: string }>(
		sql`select id, hash, created_at, name from ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`,
	);

	return { localMigrations, dbMigrations, migrationsTable, migrationsSchema };
}
/** `id` is the row's id in the migrations table: DSQL has no `SERIAL` type, so the caller assigns it */
export async function applyMigrations(
	db: DsqlAsyncDatabase<PgQueryResultHKT, any>,
	migration: MigrationMeta,
	migrationsSchema: string,
	migrationsTable: string,
	id: number,
) {
	for (const stmt of migration.sql) {
		await db.execute(sql.raw(stmt));
	}
	await db.execute(
		sql`insert into ${sql.identifier(migrationsSchema)}.${
			sql.identifier(migrationsTable)
		} ("id", "hash", "created_at", "name") values(${id}, ${migration.hash}, ${migration.folderMillis}, ${
			migration.name ?? null
		})`,
	);
}

/** DSQL transactions allow only one DDL statement per transaction - rollbacks on failure must be done manually */
export async function migrate(
	db: DsqlAsyncDatabase<PgQueryResultHKT, any>,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const { dbMigrations, localMigrations, migrationsSchema, migrationsTable } = await prepareMigrate(db, config);

	// DSQL has no `SERIAL` type, mimic sequence: continue after the highest recorded id
	let nextId = dbMigrations.reduce((max, row) => Math.max(max, Number(row.id)), 0) + 1;

	// `drizzle-kit pull --init`: records the single local migration as applied without running it
	if (typeof config === 'object' && config.init) {
		if (dbMigrations.length) {
			return { exitCode: 'databaseMigrations' as const };
		}

		if (localMigrations.length > 1) {
			return { exitCode: 'localMigrations' as const };
		}

		const [migration] = localMigrations;

		if (!migration) return;

		await db.execute(
			sql`insert into ${sql.identifier(migrationsSchema)}.${
				sql.identifier(migrationsTable)
			} ("id", "hash", "created_at", "name") values(${nextId}, ${migration.hash}, ${migration.folderMillis}, ${
				migration.name ?? null
			})`,
		);

		return;
	}

	const migrationsToRun = getMigrationsToRun({ localMigrations, dbMigrations });
	for (const migration of migrationsToRun) {
		await applyMigrations(db, migration, migrationsSchema, migrationsTable, nextId++);
	}
}
