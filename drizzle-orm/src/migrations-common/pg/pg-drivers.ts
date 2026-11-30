import type { BatchItem } from '~/batch.ts';
import type { NeonHttpDatabase } from '~/neon-http/driver.ts';
import type { BasePgAsyncDatabase, PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { DsqlAsyncDatabase } from '~/pg-core/async/dsql/db.ts';
import type { PgRemoteDatabase } from '~/pg-proxy/driver.ts';
import type { ProxyMigrator } from '~/pg-proxy/migrator.ts';
import type { PostgresHttpDatabase } from '~/postgres/http/driver.ts';
import type { PostgresNeonHttpDatabase } from '~/postgres/http/neon.ts';
import { sql } from '~/sql/sql.ts';
import { column, type PgMigrateDriver } from './index.ts';

type Queries = Pick<PgMigrateDriver, 'rows' | 'run' | 'errorMessage'>;
type TableShape = Pick<PgMigrateDriver, 'columnsShape' | 'nextId'>;

/** Postgres: `id` is a sequence */
export const postgresTable: TableShape = {
	columnsShape: { id: sql`SERIAL PRIMARY KEY` },
	nextId: undefined,
};

/** DSQL: no sequences, so the next `id` is read in the insert itself */
const dsqlTable: TableShape = {
	columnsShape: { id: sql`integer PRIMARY KEY` },
	nextId: (table) => sql`(select coalesce(max(${column('id')}), 0) + 1 from ${table})`,
};

const commonQueries = (db: BasePgAsyncDatabase<any, any>): Queries => ({
	rows: (query) => db.session.objects(query),
	run: (query) => db.session.execute(query),
	errorMessage: (error) => {
		const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
		return reason instanceof Error ? reason.message : String(reason);
	},
});

/** Drivers with transactions: node-postgres, postgres-js, pglite, neon-serverless, vercel, bun, aws-data-api, ... */
export const pgDriver = (db: PgAsyncDatabase<any, any>): PgMigrateDriver => {
	const queries = commonQueries(db);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		columnsShape: postgresTable.columnsShape,
		nextId: postgresTable.nextId,

		atomic: (list) =>
			db.transaction(async (tx) => {
				for (const query of list) await tx.execute(query);
			}),
	};
};

/** DSQL: a transaction can have only one DDL statement, so every statement runs on its own */
export const dsqlDriver = (db: DsqlAsyncDatabase<any, any>): PgMigrateDriver => {
	const queries = commonQueries(db);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		columnsShape: dsqlTable.columnsShape,
		nextId: dsqlTable.nextId,

		atomic: undefined,
	};
};

/** neon-http and postgres/http: no interactive transactions, but a batch is atomic */
export const batchDriver = (
	db: NeonHttpDatabase<any> | PostgresHttpDatabase<any> | PostgresNeonHttpDatabase<any>,
): PgMigrateDriver => {
	const queries = commonQueries(db);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		columnsShape: postgresTable.columnsShape,
		nextId: postgresTable.nextId,

		atomic: (list) =>
			db.batch(list.map((query) => db.execute(query, 'arrays')) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]]),
	};
};

/** pg-proxy: a list of queries goes through the migrate callback, single ones through the query callback of the database */
export const proxyDriver = (db: PgRemoteDatabase<any>, callback: ProxyMigrator): PgMigrateDriver => {
	const queries = commonQueries(db);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		columnsShape: postgresTable.columnsShape,
		nextId: postgresTable.nextId,

		// The migrate callback takes plain strings, so the parameters are inlined
		atomic: (list) => callback(list.map((query) => db.dialect.sqlToQuery(query.inlineParams()).sql)),
	};
};
