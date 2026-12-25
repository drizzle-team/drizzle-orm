// Must not import Node modules: drivers for edge, React Native and WASM load this file. What reads migration folders is in
// `migrator.ts`
import { MigrateError } from '~/errors.ts';
import type { Query, SQL } from '~/sql/sql.ts';

export interface MigrationMeta {
	sql: string[];
	folderMillis: number;
	hash: string;
	bps: boolean;
	name: string;
}

export function formatToMillis(dateStr: string): number {
	const year = parseInt(dateStr.slice(0, 4), 10);
	const month = parseInt(dateStr.slice(4, 6), 10) - 1;
	const day = parseInt(dateStr.slice(6, 8), 10);
	const hour = parseInt(dateStr.slice(8, 10), 10);
	const minute = parseInt(dateStr.slice(10, 12), 10);
	const second = parseInt(dateStr.slice(12, 14), 10);

	return Date.UTC(year, month, day, hour, minute, second);
}

export function getMigrationsToRun<T extends Pick<MigrationMeta, 'name'>>(params: {
	localMigrations: T[];
	dbMigrations: { id: number; hash: string; created_at: string; name: string | null }[];
}): T[] {
	const { localMigrations, dbMigrations } = params;

	const dbNamesSet = new Set(dbMigrations.map((m) => m.name).filter((n): n is string => n !== null));
	return localMigrations.filter((lm) => !lm.name || !dbNamesSet.has(lm.name));
}

/** Reads migrations bundled as an object of `<tag>: <sql>` */
export function readMigrationsFromRecord(migrations: Record<string, string>): MigrationMeta[] {
	const migrationQueries: MigrationMeta[] = [];

	const sortedMigrations = Object.keys(migrations).sort();

	for (const key of sortedMigrations) {
		const query = migrations[key];
		if (!query) {
			throw new Error(`Missing migration: ${key}`);
		}

		try {
			const result = query.split('--> statement-breakpoint').map((it) => {
				return it;
			});

			const migrationDate = formatToMillis(key.slice(0, 14));

			migrationQueries.push({
				sql: result,
				bps: true,
				folderMillis: migrationDate,
				hash: '',
				name: key,
			});
		} catch {
			throw new Error(`Failed to parse migration: ${key}`);
		}
	}

	return migrationQueries;
}

export interface UpgradeResult {
	newDb: boolean;
}

export interface MigrationRowMatch<TRow> {
	row: TRow;
	name: string;
}

/**
 * Gives each row of a migrations table without names the local migration that it records. No local migration goes
 * to two rows, except to copies of one row that have no local migration of their own. Throws before anything is
 * written if a row has no match. Sorts `localMigrations` by time, then by name
 */
export function matchMigrationRows<TRow extends { id: unknown; hash: string; created_at: unknown }>(
	dbRows: TRow[],
	localMigrations: Pick<MigrationMeta, 'name' | 'hash' | 'folderMillis'>[],
): MigrationRowMatch<TRow>[] {
	localMigrations.sort((a, b) =>
		a.folderMillis !== b.folderMillis ? a.folderMillis - b.folderMillis : (a.name ?? '').localeCompare(b.name ?? '')
	);

	// created_at is the journal `when` in milliseconds, and the folder name has only the second
	const secondOf = (row: TRow) => {
		const stringified = String(row.created_at);
		return Number(stringified.substring(0, stringified.length - 3) + '000');
	};
	const used = new Set<(typeof localMigrations)[number]>();
	const matches = new Map<TRow, MigrationRowMatch<TRow>>();
	// The 0.x migrator had no lock, so two deploys at the same time could both insert the row of one migration. Such
	// copies have the same created_at and hash
	const copyKey = (row: TRow) => `${row.created_at} ${row.hash}`;
	const matchedCopies = new Map<string, string>();
	const unused = (row: TRow, { sameHash, sameSecond }: { sameHash: boolean; sameSecond: boolean }) =>
		localMigrations.filter((m) =>
			!used.has(m)
			&& (!sameHash || (row.hash && m.hash === row.hash))
			&& (!sameSecond || m.folderMillis === secondOf(row))
		);
	const matchAll = (find: (row: TRow) => (typeof localMigrations)[number] | undefined) => {
		for (const row of dbRows) {
			if (matches.has(row)) continue;
			const migration = find(row);
			if (!migration) continue;
			used.add(migration);
			matches.set(row, { row, name: migration.name });
			if (!matchedCopies.has(copyKey(row))) matchedCopies.set(copyKey(row), migration.name);
		}
	};

	// Every row gets its hash match before any row is matched by time. Otherwise a row with an edited migration file can
	// take the migration that a later row has the hash of
	matchAll((row) => unused(row, { sameHash: true, sameSecond: true })[0]);
	matchAll((row) => unused(row, { sameHash: true, sameSecond: false })[0]);
	// bun-sqlite stored empty hashes, and a migration file can change after it was applied
	matchAll((row) => {
		if (matchedCopies.has(copyKey(row))) return undefined;
		const candidates = unused(row, { sameHash: false, sameSecond: true });
		return candidates.length === 1 ? candidates[0] : undefined;
	});
	for (const row of dbRows) {
		const name = matchedCopies.get(copyKey(row));
		if (!matches.has(row) && name !== undefined) matches.set(row, { row, name });
	}

	const unmatched = dbRows.filter((row) => !matches.has(row));
	if (unmatched.length > 0) {
		const described = unmatched.map((row) => {
			const candidates = unused(row, { sameHash: false, sameSecond: true }).map((m) => m.name);
			return `[id: ${row.id}, created_at: ${row.created_at}${
				candidates.length ? `, unused local migrations in the same second: ${candidates.join(', ')}` : ''
			}]`;
		});
		throw new MigrateError(
			`While upgrading your database migrations table we found ${unmatched.length} migrations (${
				described.join(', ')
			}) in the database that do not match any local migration. A row matches the local migration with the same hash, or the only unused local migration in the same second. This means that some migrations were applied to the database but are missing from the local environment`,
		);
	}

	return dbRows.map((row) => matches.get(row)!);
}

export interface MigrationRunner {
	/** Runs a statement, ignoring its result */
	execute(query: SQL): unknown;
	/**
	 * Gives the rows of a query as objects. `columns` are the selected columns in order, for drivers that query rows as
	 * arrays (proxies)
	 */
	objects(query: SQL, columns: string[]): unknown;
	/** Runs the statements so that all of them apply or none: in a transaction, or the driver's equivalent */
	atomically(statements: SQL[]): unknown;
}

/** Gives the rows of an array-mode query as objects of `columns` */
export const arrayRowsToObjects = (rows: unknown[][], columns: string[]): Record<string, unknown>[] =>
	rows.map((row) => {
		const object: Record<string, unknown> = {};
		for (let i = 0; i < columns.length; ++i) object[columns[i]!] = row[i];
		return object;
	});

export function proxyMigrationRunner(
	dialect: { sqlToQuery(sql: SQL): Query },
	callback: (migrationQueries: string[]) => Promise<void>,
	queries: Pick<MigrationRunner, 'execute' | 'objects'>,
): MigrationRunner {
	return {
		execute: queries.execute,
		objects: queries.objects,
		atomically: (statements) =>
			callback(statements.map((statement) => dialect.sqlToQuery(statement.inlineParams()).sql)),
	};
}
