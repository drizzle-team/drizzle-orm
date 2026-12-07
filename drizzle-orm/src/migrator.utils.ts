export interface MigrationMeta {
	sql: string[];
	folderMillis: number;
	hash: string;
	bps: boolean;
	name: string;
}

/** A migration as the Postgres migrator takes it: only Postgres has migrations without a transaction */
export interface PgMigrationMeta extends MigrationMeta {
	/** The file starts with {@link NO_TRANSACTION_DIRECTIVE}: its statements run one by one, without a transaction */
	noTransaction: boolean;
	/** Hashes of the statements in their order, as `st<num>:<sha256>` */
	statementHashes: string[];
}

export const NO_TRANSACTION_DIRECTIVE = '-- drizzle:no-transaction';

export function formatToMillis(dateStr: string): number {
	const year = parseInt(dateStr.slice(0, 4), 10);
	const month = parseInt(dateStr.slice(4, 6), 10) - 1;
	const day = parseInt(dateStr.slice(6, 8), 10);
	const hour = parseInt(dateStr.slice(8, 10), 10);
	const minute = parseInt(dateStr.slice(10, 12), 10);
	const second = parseInt(dateStr.slice(12, 14), 10);

	return Date.UTC(year, month, day, hour, minute, second);
}

export function getMigrationsToRun<T extends MigrationMeta>(params: {
	localMigrations: T[];
	dbMigrations: {
		id: number;
		hash: string;
		created_at: string;
		name: string | null;
		/** Not null while a migration without a transaction is partially applied */
		applied_statements?: string[] | null;
	}[];
}): T[] {
	const { localMigrations, dbMigrations } = params;

	// A partially applied migration has to run again, to continue from its next statement
	// find db migrations that only have applied_statements. that means we filter only fully applied migrations
	const dbNamesSet = new Set(
		dbMigrations.filter((m) => !m.applied_statements).map((m) => m.name).filter((n): n is string => n !== null),
	);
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
