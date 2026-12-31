import { MigrateError } from '~/errors.ts';
import type { MigrationMeta } from '~/migrator.utils';
import type { Query, SQL } from '~/sql/sql.ts';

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
	localMigrations: MigrationMeta[],
): MigrationRowMatch<TRow>[] {
	localMigrations.sort((a, b) =>
		a.folderMillis !== b.folderMillis ? a.folderMillis - b.folderMillis : (a.name ?? '').localeCompare(b.name ?? '')
	);

	// created_at is the journal `when` in milliseconds, and the folder name has only the second
	const secondOf = (row: TRow) => {
		const stringified = String(row.created_at);
		return Number(stringified.substring(0, stringified.length - 3) + '000');
	};
	const used = new Set<MigrationMeta>();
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
	const matchAll = (find: (row: TRow) => MigrationMeta | undefined) => {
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

export const GET_VERSION_FOR = {
	mysql: (columns: string[]): number => {
		if (columns.includes('name')) return 1;
		return 0;
	},
	pg: (columns: string[]): number => {
		if (columns.includes('applied_statements')) return 2;
		if (columns.includes('name')) return 1;
		return 0;
	},
	mssql: (columns: string[]): number => {
		if (columns.includes('name')) return 1;
		return 0;
	},
	cockroach: (columns: string[]): number => {
		if (columns.includes('name')) return 1;
		return 0;
	},
	singlestore: (columns: string[]): number => {
		if (columns.includes('name')) return 1;
		return 0;
	},
	sqlite: (columns: string[]): number => {
		if (columns.includes('name')) return 1;
		return 0;
	},
} as const;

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

export interface PGMigrationRunner extends MigrationRunner {
	/**
	 * `false` where `atomically` can't apply several statements all or none, and runs them one by one (DSQL: one DDL
	 * statement per transaction). Every migration then runs statement by statement, so a failed one continues from the
	 * failed statement on the next run
	 */
	atomic?: boolean;
	/** The types of the migrations table's columns that differ by database: `id` is `serial`, or `integer` on DSQL */
	tableSchema: { id: SQL };
	/** Where the database has no sequences (DSQL): the next `id` of the migrations table, as a value of an insert */
	nextId?(table: SQL): SQL;
	/**
	 * The driver's error inside a query error of this runner's runtime, for its message. Not needed where the query
	 * error's `cause` is already the driver's error (`DrizzleQueryError`)
	 */
	errorCause?(error: unknown): unknown;
}

/** The database's own message of a failed statement: the innermost error of the `cause` chain */
export function databaseErrorMessage(error: unknown): string {
	let current = error;

	while (current instanceof Error && current.cause instanceof Error) current = current.cause;
	return current instanceof Error ? current.message : String(current);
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
