import {
	hashStatements,
	type MigrationConfig,
	type MigrationMeta,
	type MigratorInitFailResponse,
	readMigrationFiles,
} from '~/migrator.ts';
import { getMigrationsToRun } from '~/migrator.utils.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { GET_VERSION_FOR } from '~/up-migrations/utils.ts';
import { type DbMigration, drizzleMigrationsTable } from './table';

/** What differs between the postgres drivers. The rest of the migrate logic is in this file, once for all of them */
export interface PgMigrateDriver {
	/** Rows of a query */
	rows<T>(query: SQL): Promise<T[]>;
	/** One statement on its own */
	run(query: SQL): Promise<unknown>;
	/** All the queries or none of them. Absent for drivers without transactions */
	atomic?(queries: SQL[]): Promise<unknown>;
	/** The database's own message of an error thrown by `run` */
	errorMessage(error: unknown): string;

	/** Types of the columns that differ between the drivers
	 * DSQL does not have SERIAL */
	columnsShape: { id: SQL };
	/** Value of `id` for a new row, when the database doesn't generate it
	 * DSQL */
	nextId?(table: SQL): SQL;
}

export interface PreparedMigrations {
	localMigrations: MigrationMeta[];
	dbMigrations: DbMigration[];
	migrationsTable: string;
	migrationsSchema: string;
}

type Columns = typeof drizzleMigrationsTable;

export const column = (name: keyof Columns) => sql.identifier(drizzleMigrationsTable[name]);

const tableOf = (migrationsSchema: string, migrationsTable: string): SQL =>
	sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

// `applied_statements` is json text: every client returns it as a string, and DSQL has no array columns
const appliedStatementsValue = (hashes: string[]): SQL => sql`${JSON.stringify(hashes)}`;

const getMigrations = async (driver: PgMigrateDriver, table: SQL): Promise<DbMigration[]> => {
	const rows = await driver.rows<Omit<DbMigration, 'applied_statements'> & { applied_statements: string | null }>(
		sql`select
				${column('id')},
				${column('name')},
				${column('created_at')},
				${column('hash')},
				${column('applied_statements')}
			from ${table}`,
	);
	return rows.map((it) => ({
		...it,
		id: Number(it.id),
		applied_statements: it.applied_statements === null ? null : JSON.parse(it.applied_statements),
	}));
};

const insertToMigrationsTable = (
	driver: PgMigrateDriver,
	table: SQL,
	values: Partial<Record<keyof Columns, SQL>>,
): SQL => {
	const entries = Object.entries({ ...(driver.nextId && { id: driver.nextId(table) }), ...values }) as [
		keyof Columns,
		SQL,
	][];
	return sql`insert into ${table} (${sql.join(entries.map(([name]) => column(name)), sql`, `)}) values (${
		sql.join(entries.map(([, value]) => value), sql`, `)
	})`;
};

const updateMigrationsTable = (table: SQL, id: number, values: Partial<Record<keyof Columns, SQL>>): SQL => {
	const entries = Object.entries(values) as [keyof Columns, SQL][];
	return sql`update ${table} set ${
		sql.join(entries.map(([name, value]) => sql`${column(name)} = ${value}`), sql`, `)
	} where ${column('id')} = ${id}`;
};

/** Statements of an upgrade. Without transactions they run one by one */
const runAll = async (driver: PgMigrateDriver, queries: SQL[]) => {
	if (driver.atomic) {
		await driver.atomic(queries);
		return;
	}
	for (const query of queries) await driver.run(query);
};

/**
 * Upgrade from version 0 to version 1:
 * 1. Read all existing DB migrations
 * 2. Match each DB row to a local migration: by millis, and by hash when several migrations share the same second
 * 3. Create extra columns and backfill names for matched migrations
 */
const upToV1 = async (driver: PgMigrateDriver, table: SQL, localMigrations: MigrationMeta[]) => {
	const dbRows = await driver.rows<{ id: number; hash: string; created_at: string }>(
		sql`select id, hash, created_at from ${table} order by id asc`,
	);

	const byMillis = new Map<number, MigrationMeta[]>();
	const byHash = new Map<string, MigrationMeta>();
	for (const lm of localMigrations) {
		if (!byMillis.has(lm.folderMillis)) byMillis.set(lm.folderMillis, []);
		byMillis.get(lm.folderMillis)!.push(lm);
		byHash.set(lm.hash, lm);
	}

	const toApply: { id: number; name: string }[] = [];
	const unmatchedIds: number[] = [];
	for (const dbRow of dbRows) {
		const stringified = String(dbRow.created_at);
		const millis = Number(stringified.substring(0, stringified.length - 3) + '000');
		const candidates = byMillis.get(millis);

		let matched: MigrationMeta | undefined;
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

	// Every DB row should match a local migration. Otherwise the local environment misses migrations that were applied
	// to the DB, which can lead to inconsistencies in future migrations
	if (unmatchedIds.length > 0) {
		throw Error(
			`While upgrading your database migrations table we found ${unmatchedIds.length} migrations (ids: ${
				unmatchedIds.join(', ')
			}) in the database that do not match any local migration. This means that some migrations were applied to the database but are missing from the local environment`,
		);
	}

	await runAll(driver, [
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
			sql.identifier('applied_at')
		} timestamp with time zone DEFAULT now()`,
		...toApply.map(({ id, name }) =>
			sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${sql.identifier('applied_at')} = NULL WHERE ${
				sql.identifier('id')
			} = ${id}`
		),
	]);
};

/**
 * Upgrade from version 1 to version 2:
 * Add the columns that store how far a migration got and where it failed
 *
 * Existing rows keep NULL in all of them. Version 1 recorded a migration only after its last statement,
 * so such a row means that the whole migration is applied
 */
const upToV2 = async (driver: PgMigrateDriver, table: SQL) => {
	// A single statement is atomic on its own, so it runs the same way on every driver
	await driver.run(
		sql`ALTER TABLE ${table} 
				ADD COLUMN IF NOT EXISTS ${column('error_statement')} text, 
				ADD COLUMN IF NOT EXISTS ${column('error')} text, 
				ADD COLUMN IF NOT EXISTS ${column('applied_statements')} text`,
	);
};

/**
 * Detects the current version of the migrations table and upgrades it if needed.
 *
 * Version 0: Original schema (id, hash, created_at)
 * Version 1: Extended schema (id, hash, created_at, name, applied_at)
 * Version 2: Progress schema (id, name, created_at, hash, applied_at, error_statement, error, applied_statements)
 */
const upgradeIfNeeded = async (
	driver: PgMigrateDriver,
	table: SQL,
	migrationsSchema: string,
	migrationsTable: string,
	localMigrations: MigrationMeta[],
): Promise<{ newDb: boolean }> => {
	const columns = await driver.rows<{ column_name: string }>(
		sql`SELECT a.attname AS "column_name"
			FROM pg_catalog.pg_attribute a
			JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
			JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			WHERE a.attnum > 0
				AND NOT a.attisdropped
				AND n.nspname = ${migrationsSchema}
				AND c.relname = ${migrationsTable}`,
	);
	if (columns.length === 0) return { newDb: true };

	const version = GET_VERSION_FOR.pg(columns.map((it) => it.column_name));
	if (version < 1) await upToV1(driver, table, localMigrations);
	if (version < 2) await upToV2(driver, table);

	return { newDb: false };
};

/** Reads both sides, and creates or upgrades the migrations table */
export async function prepareMigrate(driver: PgMigrateDriver, config: MigrationConfig): Promise<PreparedMigrations> {
	const localMigrations = readMigrationFiles(config);
	const migrationsTable = config.migrationsTable ?? '__drizzle_migrations';
	const migrationsSchema = config.migrationsSchema ?? 'drizzle';
	const table = tableOf(migrationsSchema, migrationsTable);

	await driver.run(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`);

	const { newDb } = await upgradeIfNeeded(driver, table, migrationsSchema, migrationsTable, localMigrations);
	if (newDb) {
		await driver.run(sql`
			CREATE TABLE IF NOT EXISTS ${table} (
				${column('id')} ${driver.columnsShape.id},
				${column('name')} text,
				${column('created_at')} bigint,
				${column('hash')} text NOT NULL,
				${column('applied_at')} timestamp with time zone DEFAULT now(),
				${column('error_statement')} text,
				${column('error')} text,
				${column('applied_statements')} text
			)
		`);
	}

	const dbMigrations = await getMigrations(driver, table);

	return { localMigrations, dbMigrations, migrationsTable, migrationsSchema };
}

/**
 * Applies one migration: atomically, or statement by statement when it's marked with `NO_TRANSACTION_DIRECTIVE` or the
 * driver has no transactions.
 *
 * Statement by statement a failure can't be rolled back. The migration's row is written before the first statement and
 * stores the hash of every statement that was applied, so the next run continues after the last one. The run fails if
 * an applied statement isn't at the same place in the file with the same text anymore.
 */
export async function applyMigration(
	driver: PgMigrateDriver,
	migration: MigrationMeta,
	{ dbMigrations, migrationsSchema, migrationsTable }: Omit<PreparedMigrations, 'localMigrations'>,
): Promise<void> {
	const table = tableOf(migrationsSchema, migrationsTable);

	// A partial state isn't checked here: everything runs in one transaction
	if (driver.atomic && !migration.noTransaction) {
		await driver.atomic([
			...migration.sql.map((stmt) => sql.raw(stmt)),

			insertToMigrationsTable(driver, table, {
				name: sql`${migration.name}`,
				created_at: sql`${migration.folderMillis}`,
				hash: sql`${migration.hash}`,
			}),
		]);
		return;
	}

	const hashes = hashStatements(migration);

	// `applied_statements` is null once a migration is fully applied
	const partial = dbMigrations.find((it) => it.name === migration.name && it.applied_statements);
	const applied = partial?.applied_statements ?? [];

	const changed = applied.findIndex((hash, i) => hash !== hashes[i]);
	if (changed !== -1) {
		throw new Error(
			`Migration "${migration.name}" is partially applied, and its statement ${
				changed + 1
			} has changed since it was applied. `
				+ `The first ${applied.length} statement(s) of the file must stay as they were, so the migration can continue after them`,
		);
	}

	let id = partial?.id;
	if (id === undefined) {
		const [started] = await driver.rows<{ id: number }>(
			sql`${
				insertToMigrationsTable(driver, table, {
					name: sql`${migration.name}`,
					created_at: sql`${migration.folderMillis}`,
					hash: sql`${migration.hash}`,
					applied_at: sql`null`,
					applied_statements: appliedStatementsValue([]),
				})
			} returning ${column('id')}`,
		);
		id = started!.id;
	}

	for (let i = applied.length; i < migration.sql.length; i++) {
		const stmt = migration.sql[i]!;
		try {
			await driver.run(sql.raw(stmt));
		} catch (error) {
			try {
				await driver.run(
					updateMigrationsTable(table, id, {
						error_statement: sql`${stmt}`,
						error: sql`${driver.errorMessage(error)}`,
					}),
				);
			} catch {
				// The statement's own error is the one to show
			}
			throw error;
		}

		await driver.run(
			updateMigrationsTable(table, id, {
				error_statement: sql`null`,
				error: sql`null`,
				applied_statements: appliedStatementsValue(hashes.slice(0, i + 1)),
			}),
		);
	}

	await driver.run(
		updateMigrationsTable(table, id, {
			hash: sql`${migration.hash}`,
			applied_at: sql`now()`,
			error_statement: sql`null`,
			error: sql`null`,
			applied_statements: sql`null`,
		}),
	);
}

export async function migrate(
	driver: PgMigrateDriver,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const prepared = await prepareMigrate(driver, config);
	const { localMigrations, dbMigrations, migrationsSchema, migrationsTable } = prepared;

	// `drizzle-kit pull --init`: records the single local migration as applied without running it
	if (config.init) {
		if (dbMigrations.length) return { exitCode: 'databaseMigrations' as const };
		if (localMigrations.length > 1) return { exitCode: 'localMigrations' as const };

		const [migration] = localMigrations;
		if (!migration) return;

		await driver.run(
			insertToMigrationsTable(driver, tableOf(migrationsSchema, migrationsTable), {
				name: sql`${migration.name}`,
				created_at: sql`${migration.folderMillis}`,
				hash: sql`${migration.hash}`,
			}),
		);
		return;
	}

	// By folder name, and the run stops at the first failure. drizzle-kit names a migration after its parents, so a
	// migration never runs before the one it was made from. Several partially applied migrations (from branches that
	// were merged) each continue after their last applied statement
	for (const migration of getMigrationsToRun({ localMigrations, dbMigrations })) {
		await applyMigration(driver, migration, prepared);
	}
}
