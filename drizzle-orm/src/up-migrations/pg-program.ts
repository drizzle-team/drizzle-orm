import { MigrateError } from '~/errors.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { getMigrationsToRun, type PgMigrationMeta } from '~/migrator.utils.ts';
import { perform, type QueryProgram } from '~/runtime/core.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { databaseErrorMessage, GET_VERSION_FOR, type PGMigrationRunner, type UpgradeResult } from './utils.ts';

/**
 * Upgrade from version 0 to version 1:
 * 1. Read all existing DB migrations
 * 2. Sort localMigrations ASC by millis and if the same - sort by name
 * 3. Match each DB row to a local migration
 * If multiple migrations share the same second, use hash matching as a tiebreaker
 * Not implemented for now -> If hash matching fails, fall back to serial id ordering
 * 5. Create extra column and backfill names for matched migrations
 */
function* upToV1(
	runner: PGMigrationRunner,
	localMigrations: PgMigrationMeta[],
	table: SQL,
): QueryProgram<void> {
	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = yield* perform<{ id: number; hash: string; created_at: string }[]>(
		runner.objects(sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`, ['id', 'hash', 'created_at']),
	);

	// 2. Sort ASC by millis and if the same - sort by name
	localMigrations.sort((a, b) =>
		a.folderMillis !== b.folderMillis ? a.folderMillis - b.folderMillis : (a.name ?? '').localeCompare(b.name ?? '')
	);

	const byMillis = new Map<number, PgMigrationMeta[]>();
	const byHash = new Map<string, PgMigrationMeta>();
	for (const lm of localMigrations) {
		if (!byMillis.has(lm.folderMillis)) {
			byMillis.set(lm.folderMillis, []);
		}
		byMillis.get(lm.folderMillis)!.push(lm);
		byHash.set(lm.hash, lm);
	}

	// 3. Match each DB row to a local migration
	//    Priority: millis -> hash
	const toApply: { id: number; name: string }[] = [];
	const unmatchedIds: number[] = [];

	for (const dbRow of dbRows) {
		const stringified = String(dbRow.created_at);
		const millis = Number(stringified.substring(0, stringified.length - 3) + '000');
		const candidates = byMillis.get(millis);

		let matched: PgMigrationMeta | undefined;

		if (candidates && candidates.length === 1) {
			matched = candidates[0];
		} else if (candidates && candidates.length > 1) {
			matched = candidates.find((c) => c.hash === dbRow.hash);
		} else {
			matched = byHash.get(dbRow.hash);
		}

		if (matched) toApply.push({ id: dbRow.id, name: matched.name });
		else unmatchedIds.push(dbRow.id);
	}

	// 4. Check for unmatched
	// Our assumption on this migration flow is that all DB entries should be matched to a local migration
	// (if same seconds - fallback to hash, if hash fails - corner case)
	// If there are unmatched entries, it means that the local environment is missing migrations that have been applied to the DB,
	// which can lead to inconsistencies and potential issues when running future migrations
	if (unmatchedIds.length > 0) {
		throw new MigrateError(
			`While upgrading your database migrations table we found ${unmatchedIds.length} migrations (ids: ${
				unmatchedIds.join(', ')
			}) in the database that do not match any local migration. This means that some migrations were applied to the database but are missing from the local environment`,
		);
	}

	// 5. Create extra column and backfill names for matched migrations
	const statements: SQL[] = [
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
			sql.identifier('applied_at')
		} timestamp with time zone DEFAULT now()`,
	];
	for (const { id, name } of toApply) {
		statements.push(
			sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${sql.identifier('applied_at')} = NULL WHERE ${
				sql.identifier('id')
			} = ${id}`,
		);
	}

	yield* perform(runner.atomically(statements));
}

/**
 * Upgrade from version 1 to version 2: adds the columns that store how far a migration without a transaction got and
 * where it failed. Existing rows keep NULL in all of them: version 1 recorded a migration only once it was fully applied
 */
function* upToV2(runner: PGMigrationRunner, table: SQL): QueryProgram<void> {
	// One column per statement, as DSQL runs them one by one. `IF NOT EXISTS` lets an upgrade that stopped run again
	yield* perform(runner.atomically([
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "error_statement" text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "error" text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "applied_statements" text`,
	]));
}

/**
 * Detects the current version of the migrations table schema and upgrades it if needed.
 *
 * Version 0: Original schema (id, hash, created_at)
 * Version 1: Extended schema (id, hash, created_at, name, applied_at)
 * Version 2: Progress of migrations without a transaction (+ error_statement, error, applied_statements)
 */
export function* upgradeIfNeeded(
	migrationsSchema: string,
	migrationsTable: string,
	runner: PGMigrationRunner,
	localMigrations: PgMigrationMeta[],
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

	if (version < 1) yield* upToV1(runner, localMigrations, table);
	if (version < 2) yield* upToV2(runner, table);

	return { newDb: false };
}

/** A row of the migrations table. `applied_statements` is JSON text in the table */
export interface DbMigration {
	id: number;
	hash: string;
	created_at: string;
	name: string | null;
	/** Hashes of the applied statements while a migration without a transaction is partially applied, otherwise null */
	applied_statements: string[] | null;
}

/** What {@link prepareMigrate} read: the input of {@link applyMigration} */
export interface PreparedMigrations {
	localMigrations: PgMigrationMeta[];
	dbMigrations: DbMigration[];
	migrationsSchema: string;
	migrationsTable: string;
	qualifiedMigrationsTable: SQL;
}

/** The `"id"` column of an insert, where the database has no sequences (DSQL); `id` is `SERIAL` elsewhere */
const idColumn = (runner: PGMigrationRunner) => runner.nextId ? sql`"id", ` : sql.empty();
const idValue = (runner: PGMigrationRunner, table: SQL) => runner.nextId ? sql`${runner.nextId(table)}, ` : sql.empty();

/** Records a migration as fully applied */
const recordApplied = (runner: PGMigrationRunner, table: SQL, migration: PgMigrationMeta) =>
	sql`insert into ${table} (${idColumn(runner)}"hash", "created_at", "name") values(${
		idValue(runner, table)
	}${migration.hash}, ${migration.folderMillis}, ${migration.name ?? null})`;

/**
 * Creates the migrations table, or upgrades it to the current version, and reads its rows.
 *
 * `schemaless`: the table is referenced unqualified, from the session's `search_path`, and no schema is created; the
 * upgrade looks for it in `public` (`xata-http`)
 */
export function* prepareMigrate(
	localMigrations: PgMigrationMeta[],
	runner: PGMigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
	schemaless?: boolean,
): QueryProgram<PreparedMigrations> {
	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: config.migrationsTable ?? '__drizzle_migrations';
	const migrationsSchema = schemaless
		? 'public'
		: typeof config === 'string'
		? 'drizzle'
		: config.migrationsSchema ?? 'drizzle';
	const qualifiedMigrationsTable = schemaless
		? sql`${sql.identifier(migrationsTable)}`
		: sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	if (!schemaless) {
		yield* perform(runner.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`));
	}

	// Detect DB version and upgrade table schema if needed
	const { newDb } = yield* upgradeIfNeeded(
		migrationsSchema,
		migrationsTable,
		runner,
		localMigrations,
		qualifiedMigrationsTable,
	);

	// Create table with latest schema (version 2) if this is a new database. The columns are in the order an upgrade
	// leaves them
	if (newDb) {
		yield* perform(
			runner.execute(sql`
				CREATE TABLE IF NOT EXISTS ${qualifiedMigrationsTable} (
					id ${runner.tableSchema.id} PRIMARY KEY,
					name text,
					created_at bigint,
					hash text NOT NULL,
					applied_at timestamp with time zone DEFAULT now(),
					error_statement text,
					error text,
					applied_statements text
				)
			`),
		);
	}

	const rows = yield* perform<(Omit<DbMigration, 'applied_statements'> & { applied_statements: string | null })[]>(
		runner.objects(sql`select id, hash, created_at, name, applied_statements from ${qualifiedMigrationsTable}`, [
			'id',
			'hash',
			'created_at',
			'name',
			'applied_statements',
		]),
	);
	// JSON text: every client returns it as a string
	const dbMigrations: DbMigration[] = rows.map((row) => ({
		...row,
		id: Number(row.id),
		applied_statements: row.applied_statements === null ? null : JSON.parse(row.applied_statements),
	}));

	return {
		localMigrations,
		dbMigrations,
		migrationsSchema,
		migrationsTable,
		qualifiedMigrationsTable,
	};
}

/**
 * Applies one migration: in its own transaction (or the driver's equivalent), or statement by statement when it's
 * marked with `NO_TRANSACTION_DIRECTIVE` or the runner isn't atomic (DSQL). A partially applied one continues after its
 * last applied statement
 */
export function* applyMigration(
	migration: PgMigrationMeta,
	runner: PGMigrationRunner,
	{ dbMigrations, qualifiedMigrationsTable: table }: PreparedMigrations,
): QueryProgram<void> {
	if (!migration.noTransaction && runner.atomic !== false) {
		yield* perform(
			runner.atomically([...migration.sql.map((it) => sql.raw(it)), recordApplied(runner, table, migration)]),
		);
		return;
	}

	const hashes = migration.statementHashes;

	const partial = dbMigrations.find((it) => it.name === migration.name && it.applied_statements);
	const applied = partial?.applied_statements ?? [];

	const changed = applied.findIndex((hash, i) => hash !== hashes[i]);
	if (changed !== -1) {
		throw new MigrateError(
			`Migration "${migration.name}" is partially applied, and its statement ${
				changed + 1
			} has changed since it was applied. `
				+ `The first ${applied.length} statement(s) of the file must stay as they were, so the migration can continue after them`,
		);
	}

	let id = partial?.id;
	if (id === undefined) {
		const [started] = yield* perform<{ id: number }[]>(
			runner.objects(
				sql`insert into ${table} (${
					idColumn(runner)
				}"hash", "created_at", "name", "applied_at", "applied_statements") values(${
					idValue(runner, table)
				}${migration.hash}, ${migration.folderMillis}, ${migration.name}, null, ${'[]'}) returning "id"`,
				['id'],
			),
		);
		id = Number(started!.id);
	}

	for (let i = applied.length; i < migration.sql.length; i++) {
		const statement = migration.sql[i]!;

		try {
			yield* perform(runner.execute(sql.raw(statement)));
		} catch (error) {
			// The runner gives the driver's error where its runtime wraps it (Effect), so the message is the database's own
			try {
				yield* perform(
					runner.execute(
						sql`update ${table} set "error_statement" = ${statement}, "error" = ${
							databaseErrorMessage(runner.errorCause?.(error) ?? error)
						} where "id" = ${id}`,
					),
				);
			} catch {
				// The statement's own error is the one to show
			}
			throw error;
		}

		yield* perform(
			runner.execute(
				sql`update ${table} set "error_statement" = null, "error" = null, "applied_statements" = ${
					JSON.stringify(hashes.slice(0, i + 1))
				} where "id" = ${id}`,
			),
		);
	}

	yield* perform(
		runner.execute(
			sql`update ${table} set "hash" = ${migration.hash}, "applied_at" = now(), "error_statement" = null, "error" = null, "applied_statements" = null where "id" = ${id}`,
		),
	);
}

/**
 * Applies the migrations that the database doesn't have yet. With `init`, records the single local migration as
 * applied, or gives the reason it can't.
 *
 * `schemaless`: see {@link prepareMigrate}
 */
export function* migrate(
	migrations: PgMigrationMeta[],
	runner: PGMigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
	schemaless?: boolean,
): QueryProgram<void | MigratorInitFailResponse> {
	const prepared = yield* prepareMigrate(migrations, runner, config, schemaless);

	if (typeof config === 'object' && config.init) {
		if (prepared.dbMigrations.length) return { exitCode: 'databaseMigrations' as const };
		if (migrations.length > 1) return { exitCode: 'localMigrations' as const };

		const [migration] = migrations;
		if (!migration) return;

		yield* perform(runner.atomically([recordApplied(runner, prepared.qualifiedMigrationsTable, migration)]));
		return;
	}

	const migrationsToRun = getMigrationsToRun(prepared);

	// Each migration is applied on its own, and the run stops at the first failure: the migrations before it stay
	for (const migration of migrationsToRun) yield* applyMigration(migration, runner, prepared);
}
