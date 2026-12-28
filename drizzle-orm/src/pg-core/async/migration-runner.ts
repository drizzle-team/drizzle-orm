// TODO This file potentially can be moved into pg-core/migrate-program, but effect will then import "~/runtime/async.ts"
import type { BatchItem } from '~/batch.ts';
import { asyncMigrationRunner } from '~/runtime/async.ts';
import { sql } from '~/sql/sql.ts';
import type { PGMigrationRunner } from '../migration-program.ts';
import type { PgQueryResultHKT } from '../session.ts';
import type { BasePgAsyncDatabase, PgAsyncDatabase } from './db.ts';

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

	return { ...commonRunner, tableSchema: { id: sql`serial` }, nextId: () => sql`default` };
}

/**
 * The migrator's view of a DSQL database. It has no sequences, and a transaction can have only one DDL statement and no
 * DML with it, so statements run one by one - rollbacks on failure must be done manually
 */
export function dsqlMigrationRunner(db: BasePgAsyncDatabase<PgQueryResultHKT, any>): PGMigrationRunner {
	const commonRunner = asyncMigrationRunner(
		{
			execute: (query) => db.execute(query),
			objects: (query) => db.session.objects(query),
			transaction: () => {
				throw new Error(
					"The DSQL migrator runs no transactions: a DSQL transaction can't have more than one DDL statement, and can't have DDL and DML statements together. See https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-ddl.html",
				);
			},
		},
		async (statements) => {
			for (const statement of statements) await db.execute(statement);
		},
	);

	return {
		...commonRunner,
		tableSchema: { id: sql`integer` },
		nextId: (table) => sql`(select coalesce(max("id"), 0) + 1 from ${table})`,
	};
}
