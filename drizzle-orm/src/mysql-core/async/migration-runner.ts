import type { MigrationRunner } from '~/migrator.utils.ts';
import { asyncMigrationRunner } from '~/runtime/async.ts';
import type { MySqlQueryResultHKT } from '../session.ts';
import type { MySqlAsyncDatabase } from './db.ts';

/** The migrator's view of an async database */
export function mysqlMigrationRunner(db: MySqlAsyncDatabase<MySqlQueryResultHKT, any>): MigrationRunner {
	return asyncMigrationRunner({
		execute: (query) => db.session.execute(query),
		objects: (query) => db.session.objects(query),
		transaction: (transaction) => db.transaction(transaction),
	});
}
