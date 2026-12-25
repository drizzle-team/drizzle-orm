import type { BatchItem } from '~/batch.ts';
import type { BasePgAsyncDatabase, PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { PgQueryResultHKT } from '~/pg-core/session.ts';
import { asyncMigrationRunner } from '~/runtime/async.ts';
import { type Query, type SQL, sql } from '~/sql/sql.ts';
import type { MigrationRunner, PGMigrationRunner } from './utils.ts';

/**
 * The migrator's view of an async database. `mode` is how it runs statements atomically:
 * batch - neon http, transaction - all others
 */
export function pgMigrationRunner(
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	mode: 'transaction' | 'batch' = 'transaction',
): PGMigrationRunner {
	const commonRunner = asyncMigrationRunner(
		{
			execute: (query) => db.execute(query),
			objects: (query) => db.session.objects(query),
			transaction: (transaction) => db.transaction(transaction),
		},
		mode === 'batch'
			? async (statements) => {
				const database = db as PgAsyncDatabase<PgQueryResultHKT, any> & {
					batch(batch: [BatchItem<'pg'>, ...BatchItem<'pg'>[]]): Promise<unknown>;
				};
				await database.batch(
					statements.map((s) => database.execute(s)) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]],
				);
			}
			: undefined,
	);

	return { ...commonRunner, tableSchema: { id: sql`serial` } };
}

/**
 * The migrator's view of a DSQL database. It has no sequences, and a transaction can have only one DDL statement and no
 * DML with it, so statements run one by one
 */
export function dsqlMigrationRunner(db: BasePgAsyncDatabase<PgQueryResultHKT, any>): PGMigrationRunner {
	const commonRunner = asyncMigrationRunner(
		{
			execute: (query) => db.execute(query),
			objects: (query) => db.session.objects(query),
			transaction: () => {
				throw new Error('DSQL runs no transactions');
			},
		},
		async (statements) => {
			for (const statement of statements) await db.execute(statement);
		},
	);

	return {
		...commonRunner,
		atomic: false,
		tableSchema: { id: sql`integer` },
		nextId: (table) => sql`(select coalesce(max("id"), 0) + 1 from ${table})`,
	};
}

/**
 * The migrator's view of a pg proxy database. Every write goes to `callback`, which tells the server how to run it:
 * `transaction: true` - the statements all or none, in one transaction; `transaction: false` - one statement as it is
 * (a migration without a transaction, and the migrator's own records). Reads go through the proxy's queries
 */
export function pgProxyMigrationRunner(
	dialect: { sqlToQuery(sql: SQL): Query },
	callback: (migrationQueries: string[], transaction: boolean) => Promise<void>,
	objects: MigrationRunner['objects'],
): PGMigrationRunner {
	const send = (statements: SQL[], transaction: boolean) =>
		callback(statements.map((statement) => dialect.sqlToQuery(statement.inlineParams()).sql), transaction);

	return {
		// used to run migrations in non tx mode
		execute: (query) => send([query], false),
		objects,
		atomically: (statements) => send(statements, true),
		tableSchema: { id: sql`serial` },
	};
}
