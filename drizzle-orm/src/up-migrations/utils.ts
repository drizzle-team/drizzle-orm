import type { Query, SQL } from '~/sql/sql.ts';

export interface UpgradeResult {
	newDb: boolean;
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
	/** Runs a statement, ignoring it's result */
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
