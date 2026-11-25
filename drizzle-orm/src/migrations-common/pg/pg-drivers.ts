import type { BatchItem } from '~/batch.ts';
import type { NeonHttpDatabase } from '~/neon-http/driver.ts';
import type { BasePgAsyncDatabase, PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { DsqlAsyncDatabase } from '~/pg-core/async/dsql/db.ts';
import type { PgRemoteDatabase } from '~/pg-proxy/driver.ts';
import type { ProxyMigrator } from '~/pg-proxy/migrator.ts';
import type { PostgresHttpDatabase } from '~/postgres/http/driver.ts';
import type { PostgresNeonHttpDatabase } from '~/postgres/http/neon.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { column, type PgMigrateDriver } from './index.ts';
import type { DbMigration } from './table.ts';

type Queries = Pick<PgMigrateDriver, 'rows' | 'run' | 'errorMessage'>;
type TableShape = Omit<PgMigrateDriver, keyof Queries | 'atomic'>;

const selectMigrations = async (queries: Queries, table: SQL, appliedStatements: SQL): Promise<DbMigration[]> => {
	const rows = await queries.rows<Omit<DbMigration, 'applied_statements'> & { applied_statements: string | null }>(
		sql`select 
				${column('id')}, 
				${column('name')}, 
				${column('created_at')}, 
				${column('hash')}, 
				${appliedStatements} as ${column('applied_statements')} 
			from ${table}`,
	);
	return rows.map((it) => ({
		...it,
		id: Number(it.id),
		applied_statements: it.applied_statements === null ? null : JSON.parse(it.applied_statements),
	}));
};

/** Postgres: `id` is a sequence, `applied_statements` is an array */
export const postgresTable = (queries: Queries): TableShape => ({
	// Read as json text: clients can return `text[]` as the string '{a,b}', e.g. postgres-js with `fetch_types: false`
	getMigrations: (table) => selectMigrations(queries, table, sql`array_to_json(${column('applied_statements')})::text`),
	// Passed as one string: `sql` would expand an array into a list of parameters
	parseAppliedStatements: (hashes) => sql`string_to_array(${hashes.join(',')}, ',')`,
	columnsShape: { id: sql`SERIAL PRIMARY KEY`, applied_statements: sql`text[]` },
});

/** DSQL: no sequences, so the next `id` is read in the insert itself, and no array columns */
const dsqlTable = (queries: Queries): TableShape => ({
	getMigrations: (table) => selectMigrations(queries, table, sql`${column('applied_statements')}`),
	parseAppliedStatements: (hashes) => sql`${JSON.stringify(hashes)}`,
	columnsShape: { id: sql`integer PRIMARY KEY`, applied_statements: sql`text` },
	nextId: (table) => sql`(select coalesce(max(${column('id')}), 0) + 1 from ${table})`,
});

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
	const tableMeta = postgresTable(queries);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		getMigrations: tableMeta.getMigrations,
		parseAppliedStatements: tableMeta.parseAppliedStatements,
		columnsShape: tableMeta.columnsShape,

		nextId: undefined,

		atomic: (list) =>
			db.transaction(async (tx) => {
				for (const query of list) await tx.execute(query);
			}),
	};
};

/** DSQL: a transaction can have only one DDL statement, so every statement runs on its own */
export const dsqlDriver = (db: DsqlAsyncDatabase<any, any>): PgMigrateDriver => {
	const queries = commonQueries(db);
	const tableMeta = dsqlTable(queries);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		getMigrations: tableMeta.getMigrations,
		parseAppliedStatements: tableMeta.parseAppliedStatements,
		columnsShape: tableMeta.columnsShape,
		nextId: tableMeta.nextId,

		atomic: undefined,
	};
};

/** neon-http and postgres/http: no interactive transactions, but a batch is atomic */
export const batchDriver = (
	db: NeonHttpDatabase<any> | PostgresHttpDatabase<any> | PostgresNeonHttpDatabase<any>,
): PgMigrateDriver => {
	const queries = commonQueries(db);
	const tableMeta = postgresTable(queries);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		getMigrations: tableMeta.getMigrations,
		parseAppliedStatements: tableMeta.parseAppliedStatements,
		columnsShape: tableMeta.columnsShape,

		atomic: (list) =>
			db.batch(list.map((query) => db.execute(query, 'arrays')) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]]),

		nextId: undefined,
	};
};

/** pg-proxy: a list of queries goes through the migrate callback, single ones through the query callback of the database */
export const proxyDriver = (db: PgRemoteDatabase<any>, callback: ProxyMigrator): PgMigrateDriver => {
	const queries = commonQueries(db);
	const tableMeta = postgresTable(queries);

	return {
		rows: queries.rows,
		errorMessage: queries.errorMessage,
		run: queries.run,

		getMigrations: tableMeta.getMigrations,
		parseAppliedStatements: tableMeta.parseAppliedStatements,
		columnsShape: tableMeta.columnsShape,

		// The migrate callback takes plain strings, so the parameters are inlined
		atomic: (list) => callback(list.map((query) => db.dialect.sqlToQuery(query.inlineParams()).sql)),

		nextId: undefined,
	};
};
