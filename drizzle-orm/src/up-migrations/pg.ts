import type { BatchItem } from '~/batch.ts';
import type { MigrationMeta } from '~/migrator.ts';
import type { PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { PgAsyncTransaction } from '~/pg-core/async/session.ts';
import type { PgQueryResultHKT } from '~/pg-core/session.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { assertUnreachable } from '~/utils.ts';
import { GET_VERSION_FOR, type UpgradeResult } from './utils.ts';

/**
 * Upgrade from version 0 to version 1:
 * 1. Read all existing DB migrations
 * 2. Sort localMigrations ASC by millis and if the same - sort by name
 * 3. Match each DB row to a local migration
 * If multiple migrations share the same second, use hash matching as a tiebreaker
 * Not implemented for now -> If hash matching fails, fall back to serial id ordering
 * 5. Create extra column and backfill names for matched migrations
 */
const upToV1 = async (
	migrationsSchema: string,
	migrationsTable: string,
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	localMigrations: MigrationMeta[],
	mode: 'transaction' | 'batch' | 'execute',
): Promise<void> => {
	const table = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	// 1. Read all existing DB migrations
	// Sort them by ids asc (order how they were applied)
	const dbRows = await db.session.objects<{ id: number; hash: string; created_at: string }>(
		sql`SELECT id, hash, created_at FROM ${table} ORDER BY id ASC`,
	);

	// 2. Sort ASC by millis and if the same - sort by name
	localMigrations.sort((a, b) =>
		a.folderMillis !== b.folderMillis ? a.folderMillis - b.folderMillis : (a.name ?? '').localeCompare(b.name ?? '')
	);

	const byMillis = new Map<number, MigrationMeta[]>();
	const byHash = new Map<string, MigrationMeta>();
	for (const lm of localMigrations) {
		if (!byMillis.has(lm.folderMillis)) {
			byMillis.set(lm.folderMillis, []);
		}
		byMillis.get(lm.folderMillis)!.push(lm);
		byHash.set(lm.hash, lm);
	}

	// 	3. Match each DB row to a local migration
	// 	Priority: millis -> hash
	const toApply: { id: number; name: string }[] = [];
	let unmatchedIds: number[] = [];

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

	// 4. Check for unmatched
	// Our assumption on this migration flow is that all DB entries should be matched to a local migration
	// (if same seconds - fallback to hash, if hash fails - corner case)
	// If there are unmatched entries, it means that the local environment is missing migrations that have been applied to the DB,
	// which can lead to inconsistencies and potential issues when running future migrations
	if (unmatchedIds.length > 0) {
		throw Error(
			`While upgrading your database migrations table we found ${unmatchedIds.length} migrations (ids: ${
				unmatchedIds.join(', ')
			}) in the database that do not match any local migration. This means that some migrations were applied to the database but are missing from the local environment`,
		);
	}

	// 5. Create extra column and backfill names for matched migrations
	const sqls: SQL[] = [
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.identifier('name')} text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
			sql.identifier('applied_at')
		} timestamp with time zone DEFAULT now()`,
	];
	for (const { id, name } of toApply) {
		sqls.push(
			sql`UPDATE ${table} SET ${sql.identifier('name')} = ${name}, ${sql.identifier('applied_at')} = NULL WHERE ${
				sql.identifier('id')
			} = ${id}`,
		);
	}

	// batch - neon http
	// execute - xata http
	// transaction -> other
	if (mode === 'transaction') {
		await db.transaction(async (tx: PgAsyncTransaction<any, any>) => {
			for (const sql of sqls) {
				await tx.execute(sql);
			}
		});
	} else if (mode === 'batch') {
		const database = db as PgAsyncDatabase<PgQueryResultHKT, any> & {
			batch(batch: [BatchItem<'pg'>, ...BatchItem<'pg'>[]]): Promise<unknown>;
		};

		await database.batch(
			sqls.map((s) => database.execute(s)) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]],
		);
	} else if (mode === 'execute') {
		for (const sql of sqls) {
			await db.session.execute(sql);
		}
	} else {
		assertUnreachable(mode);
	}
};

/**
 * Upgrade from version 1 to version 2:
 * Add the columns that store how far a migration got and where it failed
 *
 * Existing rows keep NULL in all of them. Version 1 recorded a migration only after its last statement,
 * so such a row means that the whole migration is applied
 */
const upToV2 = async (
	migrationsSchema: string,
	migrationsTable: string,
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
): Promise<void> => {
	const table = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	// A single statement is atomic on its own, so it runs the same way on every driver, unlike upToV1
	await db.session.execute(
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${
			sql.identifier('error_statement')
		} text, ADD COLUMN IF NOT EXISTS ${sql.identifier('error')} text, ADD COLUMN IF NOT EXISTS ${
			sql.identifier('applied_statements')
		} text[]`,
	);
};

/**
 * Detects the current version of the migrations table schema and upgrades it if needed.
 *
 * Version 0: Original schema (id, hash, created_at)
 * Version 1: Extended schema (id, hash, created_at, name, applied_at)
 * Version 2: Progress schema (id, name, created_at, hash, applied_at, error_statement, error, applied_statements)
 */
export async function upgradeIfNeeded(
	migrationsSchema: string,
	migrationsTable: string,
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	localMigrations: MigrationMeta[],
	// batch - neon http
	// execute - xata http
	// transaction - all others
	mode: 'transaction' | 'batch' | 'execute' = 'transaction',
): Promise<UpgradeResult> {
	// Check if the table exists at all
	const result = await db.session.objects<{ '1': 1 }>(
		sql`SELECT 1 FROM information_schema.tables
			WHERE table_schema = ${migrationsSchema}
			AND table_name = ${migrationsTable}`,
	);

	if (result.length === 0) {
		return { newDb: true };
	}

	// Table exists, check table shape
	const rows = await db.session.objects<
		{ schema: string; table_name: string; column_name: string; type: string }
	>(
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

	const version = GET_VERSION_FOR.pg(rows.map((r) => r.column_name));

	if (version < 1) await upToV1(migrationsSchema, migrationsTable, db, localMigrations, mode);
	if (version < 2) await upToV2(migrationsSchema, migrationsTable, db);

	return { newDb: false };
}
