/// <reference types="@cloudflare/workers-types" />
import type { SQLiteCloudRowset } from '@sqlitecloud/drivers';
import { DrizzleQueryError, is } from 'drizzle-orm';
import type { AwsDataApiSessionOptions } from 'drizzle-orm/aws-data-api/pg';
import type { MigrationConfig, MigrationMeta, MigratorInitFailResponse } from 'drizzle-orm/migrator';
import type { PreparedQueryConfig } from 'drizzle-orm/pg-core';
import type { prepareMigrate as dsqlPrepareMigrate } from 'drizzle-orm/pg-core/async/dsql/migrator';
import type { prepareMigrate as pgPrepareMigrate } from 'drizzle-orm/pg-core/async/session';
import type { Decoder, Pool } from 'drizzle-orm/postgres';
import type { SqliteProxyExecutors } from 'drizzle-orm/sqlite-proxy';
import type { config } from 'mssql';
import type { Connection, ConnectionConfig, Query } from 'mysql2';
import net from 'net';
import fetch from 'node-fetch';
import type { Client as PgClient } from 'pg';
import ws from 'ws';
import type { BenchmarkProxy, QueriesTimings, TransactionProxy } from '../utils';
import { assertUnreachable } from '../utils';
import type { LibSQLDB } from '../utils';
import type { DB, Proxy, ProxyParams, SQLiteDB } from '../utils';
import { normaliseSQLiteUrl } from '../utils/utils-node';
import { JSONB } from '../utils/when-json-met-bigint';
import {
	ConfigConnectionCliError,
	ConnectionStringDatabaseCliError,
	DatabaseDriverCliError,
	RequiredEitherPackagesCliError,
} from './errors';
import { assertPackages, checkPackage, QueryError } from './utils';
import type { DuckDbCredentials } from './validations/duckdb';
import type { LibSQLCredentials } from './validations/libsql';
import type { MssqlCredentials } from './validations/mssql';
import type { MysqlCredentials } from './validations/mysql';
import { withStyle } from './validations/outputs';
import type { PostgresCredentials } from './validations/postgres';
import type { SingleStoreCredentials } from './validations/singlestore';
import type { SqliteCredentials } from './validations/sqlite';
import { error, humanLog } from './views';

// Older drizzle-orm releases already have `drizzle-orm/postgres` but no bundled client in it. Only a release
// that bundles the client exports `createPool` from there.
const hasBundledClient = async (): Promise<boolean> => {
	try {
		return typeof (await import('drizzle-orm/postgres')).createPool === 'function';
	} catch {
		return false;
	}
};

const ms = (a: bigint, b: bigint) => Number(b - a) / 1_000_000;

const normalisePGliteUrl = (it: string) => {
	if (it.startsWith('file:')) {
		return it.substring(5);
	}

	return it;
};

const pgMigrateSteps = async (db: Parameters<typeof pgPrepareMigrate>[0]) => {
	const { prepareMigrate, applyMigrations } = await import('drizzle-orm/pg-core/async/session');
	return {
		prepare: (config: MigrationConfig) => prepareMigrate(db, config),
		apply: (
			migration: MigrationMeta,
			dbMigrations: Parameters<typeof applyMigrations>[2],
			migrationsSchema: string,
			migrationsTable: string,
		) => applyMigrations(db, migration, dbMigrations, migrationsSchema, migrationsTable),
	};
};

// drizzle-orm's DSQL migrator in the same two steps. DSQL has no `SERIAL` type, so the next id of the
// migrations table is counted here: after the highest id read in `prepare`, plus one for each folder applied.
const dsqlMigrateSteps = async (db: Parameters<typeof dsqlPrepareMigrate>[0]) => {
	const { prepareMigrate, applyMigrations } = await import('drizzle-orm/pg-core/async/dsql/migrator');
	let nextId = 1;
	return {
		prepare: async (config: MigrationConfig) => {
			const prepared = await prepareMigrate(db, config);
			nextId = prepared.dbMigrations.reduce((max, row) => Math.max(max, Number(row.id)), 0) + 1;
			// DSQL's table has no `applied_statements`: a row is written only once the whole migration is applied
			return { ...prepared, dbMigrations: prepared.dbMigrations.map((row) => ({ ...row, applied_statements: null })) };
		},
		apply: (migration: MigrationMeta, _dbMigrations: unknown, migrationsSchema: string, migrationsTable: string) =>
			applyMigrations(db, migration, migrationsSchema, migrationsTable, nextId++),
	};
};

const prepareDrizzlePostgresDB = async (client: Pool) => {
	const { drizzle } = await import('drizzle-orm/postgres');
	const { migrate } = await import('drizzle-orm/postgres/migrator');

	const db = drizzle({ client });
	const migrateFn = async (config: MigrationConfig) => {
		return migrate(db, config);
	};

	const query = async (sql: string, params?: any[]) => {
		const result = await client.query(sql, params ?? [], { mode: 'object' }).catch((e) => {
			throw new QueryError(e, sql, params || []);
		});
		return result.rows as any[];
	};

	const proxy: Proxy = async (params) => {
		const result = await client.query(params.sql, params.params ?? [], {
			mode: params.mode === 'array' ? 'array' : 'object',
		}).catch((e) => {
			throw new QueryError(e, params.sql, params.params || []);
		});
		return result.rows;
	};

	const transactionProxy: TransactionProxy = async (queries) => {
		const results: any[] = [];
		try {
			await client.transaction(async (tx) => {
				for (const query of queries) {
					const result = await tx.query(query.sql, [], { mode: 'object' });
					results.push(result.rows);
				}
			});
		} catch (error) {
			results.push(error as Error);
		}
		return results;
	};

	return {
		packageName: '@drizzle-team/postgres' as const,
		query,
		proxy,
		transactionProxy,
		migrate: migrateFn,
		migrateSteps: await pgMigrateSteps(db),
	};
};

export const preparePostgresDB = async (
	credentials: PostgresCredentials,
): Promise<
	DB & {
		packageName:
			| '@aws-sdk/client-rds-data'
			| '@aws/aurora-dsql-node-postgres-connector'
			| '@aws/aurora-dsql-postgresjs-connector'
			| 'pglite'
			| 'pg'
			| 'postgres'
			| '@vercel/postgres'
			| '@neondatabase/serverless'
			| 'bun'
			| '@drizzle-team/postgres';
		proxy: Proxy;
		transactionProxy: TransactionProxy;
		benchmarkProxy?: BenchmarkProxy;
		// TODO we still need it for pull --init
		// when all other dialects are rewritten to migrationStep - remove
		migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
		/** drizzle-orm's pg (or DSQL) migrator in its two steps, so `migrate` can show each folder as it runs it. */
		migrateSteps: Awaited<ReturnType<typeof pgMigrateSteps>>;
	}
> => {
	if ('driver' in credentials) {
		const { driver } = credentials;
		if (driver === 'aws-data-api') {
			if (await checkPackage('@aws-sdk/client-rds-data')) {
				const { RDSDataClient } = await import(
					'@aws-sdk/client-rds-data'
				);
				const { AwsDataApiSession, drizzle, AwsPgDialect } = await import(
					'drizzle-orm/aws-data-api/pg'
				);
				const { migrate } = await import('drizzle-orm/aws-data-api/pg/migrator');

				const config: AwsDataApiSessionOptions = {
					database: credentials.database,
					resourceArn: credentials.resourceArn,
					secretArn: credentials.secretArn,
				};
				const rdsClient = new RDSDataClient();
				const session = new AwsDataApiSession(
					rdsClient,
					new AwsPgDialect(),
					{},
					config,
					undefined,
				);

				const db = drizzle({ client: rdsClient, ...config });
				const migrateFn = async (config: MigrationConfig) => {
					return migrate(db, config);
				};

				const query = async (sql: string, params: any[]): Promise<any[]> => {
					const prepared = session.prepareQuery<
						PreparedQueryConfig & {
							execute: any[];
						}
					>(
						{ sql, params: params ?? [] },
						'objects',
						false,
						undefined,
					);

					return prepared.execute().catch((e) => {
						// * AwsDataApiSession wraps all errors into DrizzleQueryError, so we need to check the cause
						if (is(e, DrizzleQueryError) && e.cause instanceof Error) {
							throw new QueryError(e.cause, sql, params);
						}
						throw new QueryError(e, sql, params);
					});
				};
				const proxy = async (params: ProxyParams) => {
					const prepared = session.prepareQuery<
						PreparedQueryConfig & {
							execute: unknown[];
						}
					>(
						{
							sql: params.sql,
							params: params.params ?? [],
						},
						params.mode === 'array' ? 'arrays' : 'objects',
						false,
						undefined,
					);

					return prepared.execute().catch((e) => {
						// * AwsDataApiSession wraps all errors into DrizzleQueryError, so we need to check the cause
						if (is(e, DrizzleQueryError) && e.cause instanceof Error) {
							throw new QueryError(e.cause, params.sql, params.params || []);
						}
						throw new QueryError(e, params.sql, params.params || []);
					});
				};
				const transactionProxy: TransactionProxy = async (_queries) => {
					throw new Error('Transaction not supported');
				};

				return {
					packageName: '@aws-sdk/client-rds-data',
					query,
					proxy,
					transactionProxy,
					migrate: migrateFn,
					migrateSteps: await pgMigrateSteps(db),
				};
			}

			if (await hasBundledClient()) {
				humanLog(withStyle.info(`Using 'drizzle-orm/postgres' driver for database querying`));
				const { createPool } = await import('drizzle-orm/postgres/aurora');
				const { drizzle } = await import('drizzle-orm/postgres/aurora');
				const { migrate } = await import('drizzle-orm/postgres/aurora/migrator');

				const client = createPool({
					database: credentials.database,
					resourceArn: credentials.resourceArn,
					secretArn: credentials.secretArn,
					temporal: 'string',
					types: {
						20: (val) => val.toString('utf8'),
						1016: (val) =>
							JSON.parse(
								val.toString('utf8').replace(/-?\d+/g, '"$&"').replace(/NULL/g, 'null').replace(/{/g, '[').replace(
									/}/g,
									']',
								),
							),
						114: (val) => JSONB.parse(val.toString('utf8')),
						3802: (val) => JSONB.parse(val.toString('utf8')),
					},
				});

				const db = drizzle({ client });
				const migrateFn = async (config: MigrationConfig) => {
					return migrate(db, config);
				};

				const query = async (sql: string, params?: any[]) => {
					const result = await client.query(sql, params ?? [], { mode: 'object' }).catch((e) => {
						throw new QueryError(e, sql, params || []);
					});
					return result.rows as any[];
				};

				const proxy: Proxy = async (params) => {
					const result = await client.query(params.sql, params.params ?? [], {
						mode: params.mode as 'object',
					}).catch((e) => {
						throw new QueryError(e, params.sql, params.params || []);
					});
					return result.rows;
				};

				const transactionProxy: TransactionProxy = async (queries) => {
					const results: any[] = [];
					try {
						await client.transaction(async (tx) => {
							for (const query of queries) {
								const result = await tx.query(query.sql, [], { mode: 'object' });
								results.push(result.rows);
							}
						});
					} catch (error) {
						results.push(error as Error);
					}
					return results;
				};

				return {
					packageName: '@drizzle-team/postgres',
					query,
					proxy,
					transactionProxy,
					migrate: migrateFn,
					migrateSteps: await pgMigrateSteps(db),
				};
			}

			throw new DatabaseDriverCliError(
				'postgresql',
				['@aws-sdk/client-rds-data', 'drizzle-orm'],
				"No AWS Data API driver was found, and the installed 'drizzle-orm' does not include the bundled Drizzle Postgres driver ('drizzle-orm/postgres')\nTo connect through AWS Data API - please upgrade 'drizzle-orm', or install '@aws-sdk/client-rds-data'",
			);
		}

		if (driver === 'pglite') {
			assertPackages('@electric-sql/pglite');
			if (!('client' in credentials)) {
				humanLog(
					withStyle.info(
						`Drizzle Kit creates a PGlite instance from "url", so no extensions are loaded. If your database uses extensions, provide your own PGlite instance via the 'client' param in the drizzle config.`,
					),
				);
			}
			const { PGlite, types } = await import('@electric-sql/pglite');
			const { drizzle } = await import('drizzle-orm/pglite');
			const { migrate } = await import('drizzle-orm/pglite/migrator');

			const pglite = 'client' in credentials ? credentials.client : new PGlite(normalisePGliteUrl(credentials.url));
			await pglite.waitReady;
			const drzl = drizzle({ client: pglite });
			const migrateFn = async (config: MigrationConfig) => {
				return migrate(drzl, config);
			};

			const parsers = {
				[types.TIMESTAMP]: (value: any) => value,
				[types.TIMESTAMPTZ]: (value: any) => value,
				[types.INTERVAL]: (value: any) => value,
				[types.DATE]: (value: any) => value,
			};

			const query = async <T>(sql: string, params: any[] = []) => {
				const result = await pglite.query(sql, params, {
					parsers,
				}).catch((e) => {
					throw new QueryError(e, sql, params);
				});
				return result.rows as T[];
			};

			const proxy = async (params: ProxyParams) => {
				const preparedParams = preparePGliteParams(params.params || []);
				const result = await pglite.query(params.sql, preparedParams, {
					rowMode: params.mode,
					parsers,
				}).catch((e) => {
					throw new QueryError(e, params.sql, params.params || []);
				});
				return result.rows;
			};

			const transactionProxy: TransactionProxy = async (queries) => {
				const results: any[] = [];
				try {
					await pglite.transaction(async (tx) => {
						for (const query of queries) {
							const result = await tx.query(query.sql, undefined, {
								parsers,
							});
							results.push(result.rows);
						}
					});
				} catch (error) {
					results.push(error as Error);
				}
				return results;
			};

			return {
				packageName: 'pglite',
				query,
				proxy,
				transactionProxy,
				migrate: migrateFn,
				migrateSteps: await pgMigrateSteps(drzl),
			};
		}

		if (driver === 'dsql') {
			if (await checkPackage('@aws/aurora-dsql-node-postgres-connector')) {
				humanLog(withStyle.info(`Using '@aws/aurora-dsql-node-postgres-connector' driver for database querying`));

				const { AuroraDSQLPool } = await import('@aws/aurora-dsql-node-postgres-connector');
				const { drizzle } = await import('drizzle-orm/node-postgres/dsql');
				const { migrate } = await import('drizzle-orm/node-postgres/dsql/migrator');

				const ssl = 'ssl' in credentials
					? credentials.ssl === 'prefer'
							|| credentials.ssl === 'require'
							|| credentials.ssl === 'allow'
						? { rejectUnauthorized: false }
						: credentials.ssl === 'verify-full'
						? {}
						: credentials.ssl
					: {};

				const configPart = {
					customCredentialsProvider: credentials.customCredentialsProvider,
					region: credentials.region,
					max: 1,
				};
				const dsqlPool = 'url' in credentials
					? new AuroraDSQLPool({ connectionString: credentials.url, ...configPart })
					: new AuroraDSQLPool({ ...credentials, ssl, ...configPart });

				const drzl = drizzle({ client: dsqlPool });
				const migrateFn = async (config: MigrationConfig) => {
					return migrate(drzl, config);
				};

				// pg is required peer dep for the "@aws/aurora-dsql-node-postgres-connector" package
				const { default: pg } = await import('pg');
				// Override pg default date parsers
				const types: { getTypeParser: typeof pg.types.getTypeParser } = {
					// @ts-ignore
					getTypeParser: (typeId, format) => {
						if (typeId === pg.types.builtins.TIMESTAMPTZ) {
							return (val: any) => val;
						}
						if (typeId === pg.types.builtins.TIMESTAMP) {
							return (val: any) => val;
						}
						if (typeId === pg.types.builtins.DATE) {
							return (val: any) => val;
						}
						if (typeId === pg.types.builtins.INTERVAL) {
							return (val: any) => val;
						}
						if (typeId === pg.types.builtins.JSON || typeId === pg.types.builtins.JSONB) {
							return (val: any) => JSONB.parse(val);
						}
						// @ts-ignore
						return pg.types.getTypeParser(typeId, format);
					},
				};
				const query = async (sql: string, params?: any[]) => {
					const result = await dsqlPool.query({
						text: sql,
						values: params ?? [],
						types,
					}).catch((e) => {
						throw new QueryError(e, sql, params || []);
					});
					return result.rows;
				};

				const proxy: Proxy = async (params) => {
					const result = await dsqlPool.query({
						text: params.sql,
						values: params.params,
						...(params.mode === 'array' && { rowMode: 'array' }),
						types,
					}).catch((e) => {
						throw new QueryError(e, params.sql, params.params || []);
					});
					return result.rows;
				};

				const transactionProxy: TransactionProxy = async (queries) => {
					const results: any[] = [];
					const tx = await dsqlPool.connect();
					try {
						await tx.query('BEGIN');
						for (const query of queries) {
							const result = await tx.query({
								text: query.sql,
								types,
							});
							results.push(result.rows);
						}
						await tx.query('COMMIT');
					} catch (error) {
						await tx.query('ROLLBACK');
						results.push(error as Error);
					} finally {
						tx.release();
					}
					return results;
				};

				return {
					packageName: '@aws/aurora-dsql-node-postgres-connector',
					query,
					proxy,
					transactionProxy,
					migrate: migrateFn,
					migrateSteps: await dsqlMigrateSteps(drzl),
				};
			}

			if (await checkPackage('@aws/aurora-dsql-postgresjs-connector')) {
				humanLog(withStyle.info(`Using '@aws/aurora-dsql-postgresjs-connector' driver for database querying`));

				const { auroraDSQLPostgres } = await import('@aws/aurora-dsql-postgresjs-connector');
				const { drizzle } = await import('drizzle-orm/postgres-js/dsql');
				const { migrate } = await import('drizzle-orm/postgres-js/dsql/migrator');

				const ssl = 'ssl' in credentials
					? credentials.ssl === 'prefer'
							|| credentials.ssl === 'require'
							|| credentials.ssl === 'allow'
						? { rejectUnauthorized: false }
						: credentials.ssl === 'verify-full'
						? {}
						: credentials.ssl
					: {};

				const configPart = {
					customCredentialsProvider: credentials.customCredentialsProvider,
					region: credentials.region,
					profile: credentials.profile,
					max: 1,
				};
				const dsqlPool = 'url' in credentials
					? auroraDSQLPostgres(credentials.url, configPart)
					: auroraDSQLPostgres({ ...credentials, ssl, ...configPart });

				const transparentParser = (val: any) => val;

				// Override postgres.js default date parsers: https://github.com/porsager/postgres/discussions/761
				for (const type of ['1184', '1082', '1083', '1114']) {
					dsqlPool.options.parsers[type as any] = transparentParser;
					dsqlPool.options.serializers[type as any] = transparentParser;
				}
				dsqlPool.options.serializers['114'] = transparentParser;
				dsqlPool.options.serializers['3802'] = transparentParser;

				const drzl = drizzle({ client: dsqlPool });
				const migrateFn = async (config: MigrationConfig) => {
					return migrate(drzl, config);
				};

				const query = async (sql: string, params?: any[]) => {
					const result = await dsqlPool.unsafe(sql, params ?? []).catch((e) => {
						throw new QueryError(e, sql, params || []);
					});
					return result as any[];
				};

				const proxy: Proxy = async (params) => {
					if (params.mode === 'array') {
						return dsqlPool.unsafe(params.sql, params.params).values().catch((e) => {
							throw new QueryError(e, params.sql, params.params || []);
						});
					}
					return dsqlPool.unsafe(params.sql, params.params).catch((e) => {
						throw new QueryError(e, params.sql, params.params || []);
					});
				};

				const transactionProxy: TransactionProxy = async (queries) => {
					const results: any[] = [];
					try {
						await dsqlPool.begin(async (sql) => {
							for (const query of queries) {
								const result = await sql.unsafe(query.sql);
								results.push(result);
							}
						});
					} catch (error) {
						results.push(error as Error);
					}
					return results;
				};

				return {
					packageName: '@aws/aurora-dsql-postgresjs-connector',
					query,
					proxy,
					transactionProxy,
					migrate: migrateFn,
					migrateSteps: await dsqlMigrateSteps(drzl),
				};
			}

			throw new RequiredEitherPackagesCliError([
				'@aws/aurora-dsql-node-postgres-connector, @aws/aurora-dsql-postgresjs-connector',
			]);
		}

		assertUnreachable(driver);
	}

	if ('client' in credentials) {
		if (!(await hasBundledClient())) {
			throw new DatabaseDriverCliError(
				'postgresql',
				['drizzle-orm'],
				"The installed 'drizzle-orm' does not include the bundled Drizzle Postgres driver ('drizzle-orm/postgres'), so Drizzle Kit cannot use 'dbCredentials.client'\nTo pass a Drizzle Postgres Pool as 'dbCredentials.client' - please upgrade 'drizzle-orm'",
			);
		}
		const { Pool } = await import('drizzle-orm/postgres');
		if (!(credentials.client instanceof Pool)) {
			throw new ConfigConnectionCliError(
				'postgresql',
				['client'],
				error(
					`dbCredentials.client is not a Drizzle Postgres Pool. Pass a Pool from '@drizzle-team/postgres' or 'drizzle-orm/postgres' as 'dbCredentials.client'`,
				),
			);
		}
		humanLog(withStyle.info(`Using the Drizzle Postgres pool from dbCredentials.client for database querying`));
		return prepareDrizzlePostgresDB(credentials.client);
	}

	if (await checkPackage('pg')) {
		humanLog(withStyle.info(`Using 'pg' driver for database querying`));
		const { default: pg } = await import('pg');
		const { drizzle } = await import('drizzle-orm/node-postgres');
		const { migrate } = await import('drizzle-orm/pg-core/async/session');

		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? { rejectUnauthorized: false }
				: credentials.ssl === 'verify-full'
				? {}
				: credentials.ssl
			: {};

		// Override pg default date parsers
		const types: { getTypeParser: typeof pg.types.getTypeParser } = {
			// @ts-ignore
			getTypeParser: (typeId, format) => {
				if (typeId === pg.types.builtins.TIMESTAMPTZ) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.TIMESTAMP) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.DATE) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.INTERVAL) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.JSON || typeId === pg.types.builtins.JSONB) {
					return (val: any) => JSONB.parse(val);
				}
				// @ts-ignore
				return pg.types.getTypeParser(typeId, format);
			},
		};

		const pool = 'url' in credentials
			? new pg.Pool({ connectionString: credentials.url, max: 1 })
			: new pg.Pool({ ...credentials, ssl, max: 1 });

		const db = drizzle({ client: pool });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};
		const migrateSteps = await pgMigrateSteps(db);

		const query = async (sql: string, params?: any[]) => {
			const result = await pool.query({
				text: sql,
				values: params ?? [],
				types,
			}).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return result.rows;
		};

		const proxy: Proxy = async (params) => {
			const result = await pool.query({
				text: params.sql,
				values: params.params,
				...(params.mode === 'array' && { rowMode: 'array' }),
				types,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result.rows;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			const tx = await pool.connect();
			try {
				await tx.query('BEGIN');
				for (const query of queries) {
					const result = await tx.query({
						text: query.sql,
						types,
					});
					results.push(result.rows);
				}
				await tx.query('COMMIT');
			} catch (error) {
				await tx.query('ROLLBACK');
				results.push(error as Error);
			} finally {
				tx.release();
			}
			return results;
		};

		const benchmarkQuery = async (
			client: PgClient,
			sql: string,
			params?: any[],
		): Promise<QueriesTimings['queries'][number]> => {
			const explainResult = await pool.query({
				text: `EXPLAIN ANALYZE ${sql}`,
				values: params ?? [],
				types,
			});
			const stringifiedResult = JSON.stringify(explainResult.rows);
			const planningMatch = stringifiedResult.match(/Planning Time:\s*([\d.]+)\s*ms/i)!;
			const executionMatch = stringifiedResult.match(/Execution Time:\s*([\d.]+)\s*ms/i)!;

			let planningTime = Number(planningMatch[1]);
			let executionTime = Number(executionMatch[1]);
			let querySentAt: bigint = 0n;
			let firstDataAt: bigint = 0n;
			let lastDataAt: bigint = 0n;
			let lastRowParsedAt: bigint = 0n;
			let queryCompletedAt: bigint = 0n;
			let bytesReceived = 0;
			let rowCount = 0;
			let parseTime = 0;
			let lastParseTime = 0;

			const rowDescriptionListener = (data: { length: number }) => {
				if (firstDataAt === 0n) {
					firstDataAt = process.hrtime.bigint();
				}
				bytesReceived += data.length;
			};

			const originalRowListener = client.connection.listeners('dataRow')[0] as (...args: any[]) => void;
			const wrappedRowListener = (data: { length: number }) => {
				rowCount += 1;
				const start = process.hrtime.bigint();
				lastDataAt = start;
				originalRowListener.apply(client.connection, [data]);
				const end = process.hrtime.bigint();
				lastRowParsedAt = end;
				lastParseTime = ms(start, end);
				parseTime += lastParseTime;
				bytesReceived += data.length;
			};
			client.connection.removeAllListeners('dataRow');
			client.connection.addListener('dataRow', wrappedRowListener);

			client.connection.prependListener('rowDescription', rowDescriptionListener);

			querySentAt = process.hrtime.bigint();
			await client.query({
				text: sql,
				values: params,
				types,
			});
			queryCompletedAt = process.hrtime.bigint();

			client.connection.removeListener('rowDescription', rowDescriptionListener);
			client.connection.removeAllListeners('dataRow');
			client.connection.addListener('dataRow', originalRowListener);

			let querySentTime = ms(querySentAt, firstDataAt) - executionTime - planningTime;
			if (querySentTime < 0) {
				// Adjust planning and execution times proportionally to accommodate negative query sent time (10% for network)
				const percent = 0.10;
				const overflow = -querySentTime;
				const keepForSent = overflow * percent;
				const adjustedOverflow = overflow * (1 + percent);
				const total = planningTime + executionTime;
				const ratioPlanning = planningTime / total;
				const ratioExecution = executionTime / total;
				planningTime -= adjustedOverflow * ratioPlanning;
				executionTime -= adjustedOverflow * ratioExecution;
				querySentTime = keepForSent;
			}

			const networkLatencyBefore = querySentTime / 2;
			const networkLatencyAfter = querySentTime / 2;
			// Minus parse time divided by row count to remove last row parse time overlap
			const downloadTime = ms(firstDataAt, lastDataAt) - (rowCount > 1 ? parseTime - lastParseTime : 0);
			const total = ms(querySentAt, queryCompletedAt);
			const calculatedTotal = networkLatencyBefore + planningTime + executionTime + networkLatencyAfter + downloadTime
				+ parseTime + ms(lastRowParsedAt, queryCompletedAt);
			const errorMargin = Math.abs(total - calculatedTotal);

			return {
				networkLatencyBefore,
				planning: planningTime,
				execution: executionTime,
				networkLatencyAfter,
				dataDownload: downloadTime,
				dataParse: parseTime,
				total,
				errorMargin,
				dataSize: bytesReceived,
			};
		};

		const benchmarkProxy: BenchmarkProxy = async ({ sql, params }, repeats) => {
			let startAt: bigint = 0n;
			let tcpConnectedAt: bigint = 0n;
			let tlsConnectedAt: bigint | null = null;
			let dbReadyAt: bigint = 0n;

			const client = 'url' in credentials
				? new pg.Client({ connectionString: credentials.url })
				: new pg.Client({ ...credentials, ssl });

			client.connection.once('connect', () => {
				tcpConnectedAt = process.hrtime.bigint();
			});
			client.connection.prependOnceListener('sslconnect', () => {
				tlsConnectedAt = process.hrtime.bigint();
			});
			client.connection.prependOnceListener('readyForQuery', () => {
				dbReadyAt = process.hrtime.bigint();
			});

			startAt = process.hrtime.bigint();
			await client.connect();

			const results = [];
			for (let i = 0; i < repeats; i++) {
				const r = await benchmarkQuery(client, sql, params);
				results.push(r);
			}
			await client.end();

			return {
				tcpHandshake: ms(startAt, tcpConnectedAt),
				tlsHandshake: tlsConnectedAt ? ms(tcpConnectedAt, tlsConnectedAt) : null,
				dbHandshake: ms(tlsConnectedAt ?? tcpConnectedAt, dbReadyAt),
				queries: results,
			};
		};

		return { packageName: 'pg', query, proxy, transactionProxy, benchmarkProxy, migrate: migrateFn, migrateSteps };
	}

	if (await checkPackage('postgres')) {
		humanLog(
			withStyle.info(`Using 'postgres' driver for database querying`),
		);
		const postgres = await import('postgres');

		const { drizzle } = await import('drizzle-orm/postgres-js');
		const { migrate } = await import('drizzle-orm/postgres-js/migrator');

		const client = 'url' in credentials
			? postgres.default(credentials.url, { max: 1 })
			: postgres.default({ ...credentials, max: 1 });

		const transparentParser = (val: any) => val;

		// Override postgres.js default date parsers: https://github.com/porsager/postgres/discussions/761
		for (const type of ['1184', '1082', '1083', '1114']) {
			client.options.parsers[type as any] = transparentParser;
			client.options.serializers[type as any] = transparentParser;
		}
		client.options.serializers['114'] = transparentParser;
		client.options.serializers['3802'] = transparentParser;

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.unsafe(sql, params ?? []).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return result as any[];
		};

		const proxy: Proxy = async (params) => {
			if (params.mode === 'array') {
				return client.unsafe(params.sql, params.params).values().catch((e) => {
					throw new QueryError(e, params.sql, params.params || []);
				});
			}
			return client.unsafe(params.sql, params.params).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await client.begin(async (sql) => {
					for (const query of queries) {
						const result = await sql.unsafe(query.sql);
						results.push(result);
					}
				});
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			packageName: 'postgres',
			query,
			proxy,
			transactionProxy,
			migrate: migrateFn,
			migrateSteps: await pgMigrateSteps(db),
		};
	}

	if (await checkPackage('@vercel/postgres')) {
		humanLog(
			withStyle.info(`Using '@vercel/postgres' driver for database querying`),
		);
		humanLog(
			withStyle.fullWarning(
				"'@vercel/postgres' can only connect to remote Neon/Vercel Postgres/Supabase instances through a websocket",
			),
		);
		const { VercelPool, types: pgTypes } = await import('@vercel/postgres');
		const { drizzle } = await import('drizzle-orm/vercel-postgres');
		const { migrate } = await import('drizzle-orm/vercel-postgres/migrator');
		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? { rejectUnauthorized: false }
				: credentials.ssl === 'verify-full'
				? {}
				: credentials.ssl
			: {};

		// Override @vercel/postgres default date parsers
		const types: { getTypeParser: typeof pgTypes.getTypeParser } = {
			// @ts-ignore
			getTypeParser: (typeId, format) => {
				if (typeId === pgTypes.builtins.TIMESTAMPTZ) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.TIMESTAMP) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.DATE) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.INTERVAL) {
					return (val: any) => val;
				}
				// @ts-ignore
				return pgTypes.getTypeParser(typeId, format);
			},
		};

		const client = 'url' in credentials
			? new VercelPool({ connectionString: credentials.url })
			: new VercelPool({ ...credentials, ssl });

		await client.connect();

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.query({
				text: sql,
				values: params ?? [],
				types,
			}).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return result.rows;
		};

		const proxy: Proxy = async (params) => {
			const result = await client.query({
				text: params.sql,
				values: params.params,
				...(params.mode === 'array' && { rowMode: 'array' }),
				types,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result.rows;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			const tx = await client.connect();
			try {
				await tx.query('BEGIN');
				for (const query of queries) {
					const result = await tx.query({
						text: query.sql,
						types,
					});
					results.push(result.rows);
				}
				await tx.query('COMMIT');
			} catch (error) {
				await tx.query('ROLLBACK');
				results.push(error as Error);
			} finally {
				tx.release();
			}
			return results;
		};

		return {
			packageName: '@vercel/postgres',
			query,
			proxy,
			transactionProxy,
			migrate: migrateFn,
			migrateSteps: await pgMigrateSteps(db),
		};
	}

	if (await checkPackage('@neondatabase/serverless')) {
		humanLog(
			withStyle.info(
				`Using '@neondatabase/serverless' driver for database querying`,
			),
		);
		humanLog(
			withStyle.fullWarning(
				"'@neondatabase/serverless' can only connect to remote Neon/Vercel Postgres/Supabase instances through a websocket",
			),
		);
		const {
			Pool,
			neonConfig,
			types: pgTypes,
		} = await import('@neondatabase/serverless');
		const { drizzle } = await import('drizzle-orm/neon-serverless');
		const { migrate } = await import('drizzle-orm/neon-serverless/migrator');

		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? { rejectUnauthorized: false }
				: credentials.ssl === 'verify-full'
				? {}
				: credentials.ssl
			: {};

		// Override @neondatabase/serverless default date parsers
		const types: { getTypeParser: typeof pgTypes.getTypeParser } = {
			// @ts-ignore
			getTypeParser: (typeId, format) => {
				if (typeId === pgTypes.builtins.TIMESTAMPTZ) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.TIMESTAMP) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.DATE) {
					return (val: any) => val;
				}
				if (typeId === pgTypes.builtins.INTERVAL) {
					return (val: any) => val;
				}
				// @ts-ignore
				return pgTypes.getTypeParser(typeId, format);
			},
		};

		const client = 'url' in credentials
			? new Pool({ connectionString: credentials.url, max: 1 })
			: new Pool({ ...credentials, max: 1, ssl });
		neonConfig.webSocketConstructor = ws;

		const db = drizzle({ client: client as any });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.query({
				text: sql,
				values: params ?? [],
				types,
			}).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return result.rows;
		};

		const proxy: Proxy = async (params: ProxyParams) => {
			const result = await client.query({
				text: params.sql,
				values: params.params,
				...(params.mode === 'array' && { rowMode: 'array' }),
				types,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result.rows;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			const tx = await client.connect();
			try {
				await tx.query('BEGIN');
				for (const query of queries) {
					const result = await tx.query({
						text: query.sql,
						types,
					});
					results.push(result.rows);
				}
				await tx.query('COMMIT');
			} catch (error) {
				await tx.query('ROLLBACK');
				results.push(error as Error);
			} finally {
				tx.release();
			}
			return results;
		};

		return {
			packageName: '@neondatabase/serverless',
			query,
			proxy,
			transactionProxy,
			migrate: migrateFn,
			migrateSteps: await pgMigrateSteps(db),
		};
	}

	if (await checkPackage('bun')) {
		humanLog(withStyle.info(`Using 'bun' driver for database querying`));
		const { SQL } = await import('bun');
		const { drizzle } = await import('drizzle-orm/bun-sql/postgres');
		const { migrate } = await import('drizzle-orm/bun-sql/postgres/migrator');

		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? true
				: false
			: undefined;

		const client = new SQL({
			adapter: 'postgres',
			...credentials,
			ssl,
			max: 1,
		});
		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.unsafe(sql, params ?? []);
			return result;
		};

		const proxy: Proxy = async (params) => {
			const query = client.unsafe(params.sql, params.params);
			if (params.mode === 'array') {
				return await query.values();
			}
			return await query;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await client.transaction(async (tx) => {
					for (const query of queries) {
						const result = await tx.unsafe(query.sql);
						results.push(result);
					}
				});
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			packageName: 'bun',
			query,
			proxy,
			transactionProxy,
			migrate: migrateFn,
			migrateSteps: await pgMigrateSteps(db),
		};
	}

	if (await hasBundledClient()) {
		const { createPool, parseConnectionString } = await import('drizzle-orm/postgres');

		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? 'require' as const
				: credentials.ssl
			: undefined;

		const config = {
			...('url' in credentials ? { url: credentials.url } : { ...credentials, ssl }),
			max: 1,
			temporal: 'string' as const,
			// Match node-postgres type parsing
			types: {
				20: (val) => val.toString('utf8'),
				1016: (val) =>
					JSON.parse(
						val.toString('utf8').replace(/-?\d+/g, '"$&"').replace(/NULL/g, 'null').replace(/{/g, '[').replace(
							/}/g,
							']',
						),
					),
				114: (val) => JSONB.parse(val.toString('utf8')),
				3802: (val) => JSONB.parse(val.toString('utf8')),
			} satisfies Record<number, Decoder>,
		};

		const host = 'url' in credentials ? parseConnectionString(credentials.url).host : credentials.host;
		const isNeon = !!host && /\.neon\.tech$/i.test(host);

		humanLog(
			withStyle.info(`Using 'drizzle-orm/postgres'${isNeon ? ' (neon-ws)' : ''} driver for database querying`),
		);
		const client = isNeon
			? (await import('drizzle-orm/postgres/neon-ws')).createPool({ ...config, webSocketConstructor: ws })
			: createPool(config);

		return prepareDrizzlePostgresDB(client);
	}

	throw new DatabaseDriverCliError(
		'postgresql',
		['pg', 'postgres', 'bun', '@neondatabase/serverless', '@vercel/postgres', 'drizzle-orm'],
		"No Postgres driver was found, and the installed 'drizzle-orm' does not include the bundled Drizzle Postgres driver ('drizzle-orm/postgres')\nTo connect to Postgres database - please upgrade 'drizzle-orm', or install either of 'pg', 'postgres', 'bun', '@neondatabase/serverless' or '@vercel/postgres' drivers\nFor the 'bun' driver, run your script using: bun --bun",
		"For the 'bun' driver, run your script using: bun --bun",
	);
};

export const prepareDuckDb = async (
	credentials: DuckDbCredentials,
): Promise<
	DB & {
		packageName: 'duckdb' | '@duckdb/node-api';
		proxy: Proxy;
		transactionProxy: TransactionProxy;
		migrate: (config: string | MigrationConfig) => Promise<void>;
	}
> => {
	// ! Cannot find module node_modules/duckdb/lib/duckdb-binding.js
	// if (await checkPackage('duckdb')) {
	// 	console.log(withStyle.info(`Using 'duckdb' driver for database querying`));
	// 	const duckdb = await import('duckdb');

	// 	const client = await new Promise<InstanceType<typeof duckdb.Database>>((resolve, reject) => {
	// 		const db = new duckdb.Database(credentials.url, (err) => {
	// 			if (err) {
	// 				reject(err);
	// 			}
	// 			resolve(db);
	// 		});
	// 	});

	// 	const query = async (sql: string, params: any[] = []) =>
	// 		new Promise<any[]>((resolve, reject) => {
	// 			client.all(sql, ...params, (err, rows) => {
	// 				if (err) {
	// 					reject(err);
	// 				}
	// 				resolve(rows);
	// 			});
	// 		});

	// 	const proxy: Proxy = async (params) => {
	// 		const rows = await query(params.sql, params.params);
	// 		return params.mode === 'array'
	// 			// not safe, but DuckDB does not support array mode
	// 			? rows.map((row) => Object.values(row))
	// 			: rows;
	// 	};

	// 	const transactionProxy: TransactionProxy = async (queries) => {
	// 		const results: any[] = [];
	// 		const tx = client.connect();
	// 		try {
	// 			tx.run('BEGIN');
	// 			for (const query of queries) {
	// 				const rows = await new Promise<any[]>((resolve, reject) => {
	// 					client.all(query.sql, (err, rows) => {
	// 						if (err) {
	// 							reject(err);
	// 						}
	// 						resolve(rows);
	// 					});
	// 				});
	// 				results.push(rows);
	// 			}
	// 			tx.run('COMMIT');
	// 		} catch (error) {
	// 			tx.run('ROLLBACK');
	// 			results.push(error as Error);
	// 		} finally {
	// 			tx.close();
	// 		}
	// 		return results;
	// 	};

	// 	return {
	// 		packageName: 'duckdb',
	// 		query,
	// 		proxy,
	// 		transactionProxy,
	// 		migrate: () => {
	// 			throw new Error('DuckDB does not support migrations');
	// 		},
	// 	};
	// }

	if (await checkPackage('@duckdb/node-api')) {
		humanLog(
			withStyle.info(`Using '@duckdb/node-api' driver for database querying`),
		);
		const { DuckDBInstance } = await import('@duckdb/node-api');

		const instance = await DuckDBInstance.create(credentials.url);
		const client = await instance.connect();

		const query = async (sql: string, params: any[] = []) => {
			const result = await client.run(sql, params);
			const rows = await result.getRowObjectsJson();
			return rows as any[];
		};

		const proxy: Proxy = async (params) => {
			const result = await client.run(params.sql, params.params);
			return params.mode === 'array' ? await result.getRowsJson() : await result.getRowObjectsJson();
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await client.run('BEGIN');
				for (const query of queries) {
					const result = await client.run(query.sql);
					results.push(await result.getRowObjectsJson());
				}
				await client.run('COMMIT');
			} catch (error) {
				await client.run('ROLLBACK');
				results.push(error as Error);
			}
			return results;
		};

		return {
			packageName: '@duckdb/node-api',
			query,
			proxy,
			transactionProxy,
			migrate: () => {
				throw new Error('DuckDB does not support migrations');
			},
		};
	}

	throw new DatabaseDriverCliError(
		'duckdb',
		['@duckdb/node-api'],
		"To connect to DuckDb database - please install '@duckdb/node-api' driver",
	);
};

export const prepareCockroach = async (
	credentials: PostgresCredentials,
): Promise<
	DB & {
		proxy: Proxy;
		migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
	}
> => {
	if (await checkPackage('pg')) {
		const { default: pg } = await import('pg');
		const { drizzle } = await import('drizzle-orm/cockroach');
		const { migrate } = await import('drizzle-orm/cockroach/migrator');

		const ssl = 'ssl' in credentials
			? credentials.ssl === 'prefer'
					|| credentials.ssl === 'require'
					|| credentials.ssl === 'allow'
				? { rejectUnauthorized: false }
				: credentials.ssl === 'verify-full'
				? {}
				: credentials.ssl
			: {};

		// Override pg default date parsers
		const types: { getTypeParser: typeof pg.types.getTypeParser } = {
			// @ts-ignore
			getTypeParser: (typeId, format) => {
				if (typeId === pg.types.builtins.TIMESTAMPTZ) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.TIMESTAMP) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.DATE) {
					return (val: any) => val;
				}
				if (typeId === pg.types.builtins.INTERVAL) {
					return (val: any) => val;
				}
				// @ts-ignore
				return pg.types.getTypeParser(typeId, format);
			},
		};

		const client = 'url' in credentials
			? new pg.Pool({ connectionString: credentials.url, max: 1 })
			: new pg.Pool({ ...credentials, ssl, max: 1 });

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.query({
				text: sql,
				values: params ?? [],
				types,
			}).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return result.rows;
		};

		const proxy: Proxy = async (params: ProxyParams) => {
			const result = await client.query({
				text: params.sql,
				values: params.params,
				...(params.mode === 'array' && { rowMode: 'array' }),
				types,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result.rows;
		};

		return { query, proxy, migrate: migrateFn };
	}

	throw new DatabaseDriverCliError('cockroach', ['pg'], "To connect to Cockroach - please install 'pg' package");
};

const parseSingleStoreCredentials = (credentials: SingleStoreCredentials) => {
	if ('url' in credentials) {
		const url = credentials.url;

		const connectionUrl = new URL(url);
		const pathname = connectionUrl.pathname;

		const database = pathname.split('/')[pathname.split('/').length - 1];
		if (!database) {
			throw new ConnectionStringDatabaseCliError(
				'singlestore',
				'You should specify a database name in connection string (singlestore://USER:PASSWORD@HOST:PORT/DATABASE)',
			);
		}
		return { database, url };
	} else {
		return {
			database: credentials.database,
			credentials,
		};
	}
};

export const connectToSingleStore = async (
	it: SingleStoreCredentials,
): Promise<{
	db: DB;
	packageName: 'mysql2';
	proxy: Proxy;
	transactionProxy: TransactionProxy;
	database: string;
	migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
}> => {
	const result = parseSingleStoreCredentials(it);

	if (await checkPackage('mysql2')) {
		const { createConnection } = await import('mysql2/promise');
		const { drizzle } = await import('drizzle-orm/singlestore');
		const { migrate } = await import('drizzle-orm/singlestore/migrator');

		const connection = result.url
			? await createConnection(result.url)
			: await createConnection(result.credentials!); // needed for some reason!

		const db = drizzle({ client: connection });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		await connection.connect();
		const query: DB['query'] = async <T>(
			sql: string,
			params?: any[],
		): Promise<T[]> => {
			const res = await connection.execute(sql, params);
			return res[0] as any;
		};

		const proxy: Proxy = async (params: ProxyParams) => {
			const result = await connection.query({
				sql: params.sql,
				values: params.params,
				rowsAsArray: params.mode === 'array',
			});
			return result[0] as any[];
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await connection.beginTransaction();
				for (const query of queries) {
					const res = await connection.query(query.sql);
					results.push(res[0]);
				}
				await connection.commit();
			} catch (error) {
				await connection.rollback();
				results.push(error as Error);
			}
			return results;
		};

		return {
			db: { query },
			packageName: 'mysql2',
			proxy,
			transactionProxy,
			database: result.database,
			migrate: migrateFn,
		};
	}

	throw new DatabaseDriverCliError(
		'singlestore',
		['mysql2'],
		"To connect to SingleStore database - please install 'mysql2' driver",
	);
};

const parseMysqlCredentials = (credentials: MysqlCredentials) => {
	if ('url' in credentials) {
		const url = credentials.url;

		const connectionUrl = new URL(url);
		const pathname = connectionUrl.pathname;

		const database = pathname.split('/')[pathname.split('/').length - 1];
		if (!database) {
			throw new ConnectionStringDatabaseCliError(
				'mysql',
				'You should specify a database name in connection string (mysql://USER:PASSWORD@HOST:PORT/DATABASE)',
			);
		}
		return { database, url };
	} else {
		return {
			database: credentials.database,
			credentials,
		};
	}
};

export const connectToMySQL = async (
	it: MysqlCredentials,
): Promise<{
	db: DB;
	packageName: 'mysql2' | '@planetscale/database' | 'bun';
	proxy: Proxy;
	transactionProxy: TransactionProxy;
	benchmarkProxy?: BenchmarkProxy;
	database: string;
	migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
}> => {
	const result = parseMysqlCredentials(it);

	if (await checkPackage('mysql2')) {
		humanLog(withStyle.info(`Using 'mysql2' driver for database querying`));
		const { createConnection } = await import('mysql2/promise');
		const { drizzle } = await import('drizzle-orm/mysql2');
		const { migrate } = await import('drizzle-orm/mysql2/migrator');

		const connection = result.url
			? await createConnection(result.url)
			: await createConnection(result.credentials!); // needed for some reason!

		const db = drizzle({ client: connection });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const typeCast = (field: any, next: any) => {
			if (
				field.type === 'TIMESTAMP'
				|| field.type === 'DATETIME'
				|| field.type === 'DATE'
			) {
				return field.string();
			}
			return next();
		};

		const query: DB['query'] = async <T>(
			sql: string,
			params?: any[],
		): Promise<T[]> => {
			const res = await connection.execute({
				sql,
				values: params,
				typeCast,
			}).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return res[0] as any;
		};

		const proxy: Proxy = async (params: ProxyParams) => {
			const result = await connection.query({
				sql: params.sql,
				values: params.params,
				rowsAsArray: params.mode === 'array',
				typeCast,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result[0] as any[];
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await connection.beginTransaction();
				for (const query of queries) {
					const res = await connection.query({
						sql: query.sql,
						typeCast,
					});
					results.push(res[0]);
				}
				await connection.commit();
			} catch (error) {
				await connection.rollback();
				results.push(error as Error);
			}
			return results;
		};

		const benchmarkQuery = async (
			newConnection: Connection,
			sql: string,
			params?: any[],
		): Promise<QueriesTimings['queries'][number]> => {
			const explainResult = await connection.query({
				sql: `EXPLAIN ANALYZE ${sql}`,
				values: params ?? [],
				typeCast,
			});
			const stringifiedResult = JSON.stringify(explainResult[0]);
			const timeMatch = stringifiedResult.match(
				/actual time=([0-9.eE+-]+)\.\.([0-9.eE+-]+)/,
			)!;
			// const firstRowTime = Number(timeMatch[1]);
			const lastRowTime = Number(timeMatch[2]);
			let executionTime = lastRowTime;

			let querySentAt: bigint = 0n;
			let firstDataAt: bigint = 0n;
			let lastDataAt: bigint = 0n;
			let lastRowParsedAt: bigint = 0n;
			let queryCompletedAt: bigint = 0n;
			let bytesReceived = 0;
			let rowCount = 0;
			let parseTime = 0;
			let lastParseTime = 0;

			querySentAt = process.hrtime.bigint();
			await new Promise<void>((resolve, reject) => {
				const query = newConnection.query({
					sql,
					values: params ?? [],
					typeCast,
				}) as Query & {
					row: (...args: any[]) => any;
				};
				const originalRowHandler = query.row;
				let packets = 0;
				const wrappedRowListener = (
					packet: { buffer: Buffer; isEOF: () => {}; length: () => number; start: number },
					connection: any,
				) => {
					packets += 1;
					if (firstDataAt === 0n) {
						firstDataAt = process.hrtime.bigint();
						// First packet also contains some bytes before row data starts
						bytesReceived += packet.start;
					}
					const start = process.hrtime.bigint();
					lastDataAt = start;
					const res = originalRowHandler.apply(query, [packet, connection]);
					const end = process.hrtime.bigint();
					lastRowParsedAt = end;
					lastParseTime = ms(start, end);
					parseTime += lastParseTime;
					bytesReceived += packet.length();
					if (!res || packet.isEOF()) {
						return res;
					}
					return wrappedRowListener;
				};
				query.row = wrappedRowListener;

				query.on('result', () => {
					rowCount += 1;
				});
				query.on('error', (err) => {
					reject(err);
				});
				query.on('end', () => {
					resolve();
				});
			});
			queryCompletedAt = process.hrtime.bigint();

			let querySentTime = ms(querySentAt, firstDataAt) - executionTime;
			if (querySentTime < 0) {
				// Adjust planning and execution times proportionally to accommodate negative query sent time (10% for network)
				const percent = 0.10;
				const overflow = -querySentTime;
				const keepForSent = overflow * percent;
				const adjustedOverflow = overflow * (1 + percent);
				const total = executionTime;
				const ratioExecution = executionTime / total;
				executionTime -= adjustedOverflow * ratioExecution;
				querySentTime = keepForSent;
			}

			const networkLatencyBefore = querySentTime / 2;
			const networkLatencyAfter = querySentTime / 2;
			// Minus parse time divided by row count to remove last row parse time overlap
			const downloadTime = ms(firstDataAt, lastDataAt) - (rowCount > 1 ? parseTime - lastParseTime : 0);
			const total = ms(querySentAt, queryCompletedAt);
			const calculatedTotal = networkLatencyBefore + executionTime + networkLatencyAfter + downloadTime
				+ parseTime + ms(lastRowParsedAt, queryCompletedAt);
			const errorMargin = Math.abs(total - calculatedTotal);

			return {
				networkLatencyBefore,
				planning: null,
				execution: executionTime,
				networkLatencyAfter,
				dataDownload: downloadTime,
				dataParse: parseTime,
				total,
				errorMargin,
				dataSize: bytesReceived,
			};
		};

		const benchmarkProxy: BenchmarkProxy = async ({ sql, params }, repeats) => {
			const { createConnection } = await import('mysql2');

			let startAt: bigint = 0n;
			let tcpConnectedAt: bigint = 0n;
			let tlsConnectedAt: bigint | null = null;

			const createStream = ({ config }: { config: ConnectionConfig }) => {
				let stream: net.Socket;
				if (config.socketPath) {
					stream = net.connect(config.socketPath);
				} else {
					stream = net.connect(config.port!, config.host);
				}
				if (config.enableKeepAlive) {
					stream.on('connect', () => {
						stream.setKeepAlive(true, config.keepAliveInitialDelay);
					});
				}
				stream.setNoDelay(true);
				stream.once('connect', () => {
					tcpConnectedAt = process.hrtime.bigint();
				});
				return stream;
			};

			startAt = process.hrtime.bigint();
			const connection = result.url
				? createConnection({
					uri: result.url,
					stream: createStream,
				})
				: createConnection({
					...result.credentials!,
					stream: createStream,
				});
			await new Promise<void>((resolve, reject) => {
				connection.connect((err) => {
					tlsConnectedAt = process.hrtime.bigint();
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});

			const results = [];
			for (let i = 0; i < repeats; i++) {
				const r = await benchmarkQuery(connection, sql, params);
				results.push(r);
			}
			connection.end();

			return {
				tcpHandshake: ms(startAt, tcpConnectedAt),
				tlsHandshake: tlsConnectedAt ? ms(tcpConnectedAt, tlsConnectedAt) : null,
				dbHandshake: null,
				queries: results,
			};
		};

		return {
			db: { query },
			packageName: 'mysql2',
			proxy,
			transactionProxy,
			benchmarkProxy,
			database: result.database,
			migrate: migrateFn,
		};
	}

	if (await checkPackage('@planetscale/database')) {
		humanLog(withStyle.info(`Using '@planetscale/database' driver for database querying`));
		const { Client } = await import('@planetscale/database');
		const { drizzle } = await import('drizzle-orm/planetscale-serverless');
		const { migrate } = await import(
			'drizzle-orm/planetscale-serverless/migrator'
		);

		const connection = new Client(result);

		const db = drizzle({ client: connection });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async <T>(sql: string, params?: any[]): Promise<T[]> => {
			const res = await connection.execute(sql, params).catch((e) => {
				throw new QueryError(e, sql, params || []);
			});
			return res.rows as T[];
		};
		const proxy: Proxy = async (params: ProxyParams) => {
			const result = await connection.execute(
				params.sql,
				params.params,
				params.mode === 'array' ? { as: 'array' } : undefined,
			).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});
			return result.rows;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await connection.transaction(async (tx) => {
					for (const query of queries) {
						const res = await tx.execute(query.sql);
						results.push(res.rows);
					}
				});
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			db: { query },
			packageName: '@planetscale/database',
			proxy,
			transactionProxy,
			database: result.database,
			migrate: migrateFn,
		};
	}

	if (await checkPackage('bun')) {
		humanLog(withStyle.info(`Using 'bun' driver for database querying`));
		const { SQL } = await import('bun');
		const { drizzle } = await import('drizzle-orm/bun-sql/mysql');
		const { migrate } = await import('drizzle-orm/bun-sql/mysql/migrator');

		const ssl = result.credentials && 'ssl' in result.credentials
			? result.credentials.ssl === 'prefer'
					|| result.credentials.ssl === 'require'
					|| result.credentials.ssl === 'allow'
				? true
				: false
			: undefined;

		const client = result.url
			? new SQL(result.url)
			: new SQL({
				adapter: 'mysql',
				...result.credentials,
				ssl,
			});

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.unsafe(sql, params ?? []);
			return result;
		};

		const proxy: Proxy = async (params) => {
			const query = client.unsafe(params.sql, params.params);
			if (params.mode === 'array') {
				return await query.values();
			}
			return await query;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await client.transaction(async (tx) => {
					for (const query of queries) {
						const result = await tx.unsafe(query.sql);
						results.push(result);
					}
				});
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			packageName: 'bun',
			db: { query },
			proxy,
			transactionProxy,
			migrate: migrateFn,
			database: result.database,
		};
	}

	throw new DatabaseDriverCliError(
		'mysql',
		['mysql2', 'bun', '@planetscale/database'],
		"To connect to MySQL database - please install either of 'mysql2', 'bun' or '@planetscale/database' drivers\nFor the 'bun' driver, run your script using: bun --bun",
		"For the 'bun' driver, run your script using: bun --bun",
	);
};

function parseMssqlUrl(url: URL): config {
	return {
		user: url.username,
		password: url.password,
		server: url.hostname,
		port: Number.parseInt(url.port, 10),
		database: url.pathname.replace(/^\//, ''),
		options: {
			encrypt: url.searchParams.get('encrypt') === 'true',
			trustServerCertificate: url.searchParams.get('trustServerCertificate') === 'true',
		},
	};
}

const parseMssqlCredentials = (credentials: MssqlCredentials) => {
	if ('url' in credentials) {
		try {
			const url = new URL(credentials.url);
			const parsedCredentials = parseMssqlUrl(url);
			return {
				database: parsedCredentials.database,
				credentials: parsedCredentials,
			};
		} catch {
			return { url: credentials.url };
		}
	} else {
		return {
			database: credentials.database,
			credentials,
		};
	}
};

export const connectToMsSQL = async (
	it: MssqlCredentials,
): Promise<{
	db: DB;
	migrate: (config: MigrationConfig) => Promise<void | MigratorInitFailResponse>;
}> => {
	const result = parseMssqlCredentials(it);

	if (await checkPackage('mssql')) {
		const mssql = await import('mssql');
		const { drizzle } = await import('drizzle-orm/node-mssql');
		const { migrate } = await import('drizzle-orm/node-mssql/migrator');
		const connection = result.url
			? await mssql.default.connect(result.url)
			: await mssql.default.connect(result.credentials!);

		const db = drizzle({ client: connection });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query: DB['query'] = async <T>(
			sql: string,
		): Promise<T[]> => {
			const res = await connection.query(sql).catch((e) => {
				throw new QueryError(e, sql, []);
			});
			return res.recordset as any;
		};

		return {
			db: { query },
			migrate: migrateFn,
		};
	}

	throw new DatabaseDriverCliError('mssql', ['mssql'], "To connect to MsSQL database - please install 'mssql' driver");
};

const prepareSqliteParams = (params: any[], driver?: string) => {
	return params.map((param) => {
		if (
			param
			&& typeof param === 'object'
			&& 'type' in param
			&& 'value' in param
			&& param.type === 'binary'
		) {
			const value = typeof param.value === 'object'
				? JSON.stringify(param.value)
				: (param.value as string);

			if (driver === 'd1-http' || driver === 'd1') {
				return value;
			}

			return Buffer.from(value);
		}
		return param;
	});
};

const preparePGliteParams = (params: any[]) => {
	return params.map((param) => {
		if (
			param
			&& typeof param === 'object'
			&& 'type' in param
			&& 'value' in param
			&& param.type === 'binary'
		) {
			const value = typeof param.value === 'object'
				? JSON.stringify(param.value)
				: (param.value as string);

			return value;
		}
		return param;
	});
};

export type D1Credentials = {
	driver: 'd1';
	binding: D1Database;
};

export const connectToD1 = async (
	d1: D1Database,
): Promise<
	& SQLiteDB
	& {
		packageName: 'd1';
		migrate: (config: MigrationConfig) => Promise<void | MigratorInitFailResponse>;
		proxy: Proxy;
		transactionProxy: TransactionProxy;
	}
> => {
	const db: SQLiteDB = {
		query: async <T>(sql: string, params?: any[]) => {
			const stmt = d1.prepare(sql);
			const boundStmt = params && params.length > 0 ? stmt.bind(...params) : stmt;
			const result = await boundStmt.all<T>();
			return (result.results ?? []) as T[];
		},
		run: async (query: string) => {
			const stmt = d1.prepare(query);
			await stmt.run();
		},
		batch: async (statements: string[]) => {
			await d1.batch(statements.map((s) => d1.prepare(s)));
		},
	};

	const proxy: Proxy = async (params) => {
		const preparedParams = prepareSqliteParams(params.params || [], 'd1');
		const stmt = d1.prepare(params.sql);
		const boundStmt = preparedParams.length > 0 ? stmt.bind(...preparedParams) : stmt;

		try {
			if (params.mode === 'array') {
				return await boundStmt.raw();
			}
			const result = await boundStmt.all();
			return result.results ?? [];
		} catch (error: any) {
			// D1 doesn't allow certain introspection queries (sqlite_master with pragma functions)
			// Return empty array for SQLITE_AUTH errors on these system queries
			if (error?.message?.includes('SQLITE_AUTH') || error?.message?.includes('not authorized')) {
				return [];
			}
			throw error;
		}
	};

	const transactionProxy: TransactionProxy = async (queries) => {
		const results: any[] = [];
		try {
			// D1 doesn't support true transactions via binding, use batch instead
			const statements = queries.map((q) => d1.prepare(q.sql));
			const batchResults = await d1.batch(statements);
			for (const result of batchResults) {
				results.push(result.results ?? []);
			}
		} catch (error) {
			results.push(error as Error);
		}
		return results;
	};

	const { drizzle } = await import('drizzle-orm/d1');
	const { migrate } = await import('drizzle-orm/d1/migrator');
	const drzl = drizzle(d1);
	const migrateFn = async (config: MigrationConfig) => {
		return migrate(drzl, config);
	};

	return { ...db, packageName: 'd1', proxy, transactionProxy, migrate: migrateFn };
};

export const connectToSQLite = async (
	credentials: SqliteCredentials,
): Promise<
	& SQLiteDB
	& {
		packageName:
			| 'd1-http'
			| '@libsql/client'
			| 'better-sqlite3'
			| '@sqlitecloud/drivers'
			| '@tursodatabase/database'
			| '@tursodatabase/serverless'
			| 'bun'
			| 'node:sqlite';
		migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
		proxy: Proxy;
		transactionProxy: TransactionProxy;
	}
> => {
	if ('driver' in credentials) {
		const { driver } = credentials;
		if (driver === 'd1-http') {
			const { drizzle } = await import('drizzle-orm/sqlite-proxy');
			const { migrate } = await import('drizzle-orm/sqlite-proxy/migrator');

			type D1Response =
				| {
					success: true;
					result: {
						results:
							| any[]
							| {
								columns: string[];
								rows: any[][];
							};
					}[];
				}
				| {
					success: false;
					errors: { code: number; message: string }[];
				};

			const remoteRequest = async (
				sql: string,
				params: any[],
				endpoint: 'raw' | 'query',
			): Promise<any[]> => {
				const res = await fetch(
					`https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/d1/database/${credentials.databaseId}/${endpoint}`,
					{
						method: 'POST',
						body: JSON.stringify({ sql, params }),
						headers: {
							'Content-Type': 'application/json',
							Authorization: `Bearer ${credentials.token}`,
						},
					},
				).catch((e) => {
					throw new QueryError(e, sql, params || []);
				});

				const data = (await res.json()) as D1Response;

				if (!data.success) {
					throw new QueryError(
						new Error(data.errors.map((it) => `${it.code}: ${it.message}`).join('\n')),
						sql,
						params || [],
					);
				}

				const result = data.result[0].results;
				return Array.isArray(result) ? result : result.rows;
			};

			const executors: SqliteProxyExecutors = {
				all: (sql: string, params: any[], rowMode?: 'array' | 'object') =>
					remoteRequest(sql, params, rowMode === 'object' ? 'query' : 'raw'),
				get: (sql: string, params: any[], rowMode?: 'array' | 'object') =>
					remoteRequest(sql, params, rowMode === 'object' ? 'query' : 'raw').then((rows) => rows[0]),
				run: (sql, params) => remoteRequest(sql, params, 'query'),
			};

			const remoteBatchCallback = async (
				queries: {
					sql: string;
				}[],
			) => {
				const sql = queries.map((q) => q.sql).join('; ');
				const res = await fetch(
					`https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/d1/database/${credentials.databaseId}/query`,
					{
						method: 'POST',
						body: JSON.stringify({ sql }),
						headers: {
							'Content-Type': 'application/json',
							Authorization: `Bearer ${credentials.token}`,
						},
					},
				);

				const data = (await res.json()) as D1Response;

				if (!data.success) {
					throw new Error(
						data.errors.map((it) => `${it.code}: ${it.message}`).join('\n'),
					);
				}

				const rows = data.result.map((result) => {
					const res = result.results;
					return Array.isArray(res) ? res : res.rows;
				});

				return {
					rows,
				};
			};

			const drzl = drizzle(executors);
			const migrateFn = async (config: MigrationConfig) => {
				return migrate(
					drzl,
					async (queries) => {
						// run migrations in transaction
						if (queries.length > 0) {
							await remoteBatchCallback(queries.map((sql) => ({ sql })));
						}
					},
					config,
				);
			};

			const query = async <T>(sql: string, params?: any[]) => {
				return await executors.all(sql, params || [], 'object') as T[];
			};
			const run = async (query: string) => {
				await executors.run(query, []);
			};
			const batch = async (queries: string[]) => {
				await remoteBatchCallback(queries.map((sql) => ({ sql })));
			};

			const proxy: Proxy = async (params) => {
				const preparedParams = prepareSqliteParams(
					params.params || [],
					'd1-http',
				);
				return executors.all(params.sql, preparedParams, params.mode === 'array' ? 'array' : 'object');
			};
			const transactionProxy: TransactionProxy = async (queries) => {
				const result = await remoteBatchCallback(queries);
				return result.rows;
			};

			return { query, run, batch, packageName: 'd1-http', proxy, transactionProxy, migrate: migrateFn };
		} else if (driver === 'sqlite-cloud') {
			assertPackages('@sqlitecloud/drivers');
			const { Database } = await import('@sqlitecloud/drivers');
			const { drizzle } = await import('drizzle-orm/sqlite-cloud');
			const { migrate } = await import('drizzle-orm/sqlite-cloud/migrator');

			const client = new Database(credentials.url);
			const drzl = drizzle({ client });
			const migrateFn = async (config: MigrationConfig) => {
				return migrate(drzl, config);
			};

			const query = async <T>(sql: string, params?: any[]) => {
				const stmt = client.prepare(sql).bind(params || []);
				return await new Promise<T[]>((resolve, reject) => {
					stmt.all((e: Error | null, d: SQLiteCloudRowset) => {
						if (e) return reject(e);

						return resolve(d.map((v) => Object.fromEntries(Object.entries(v))));
					});
				});
			};
			const run = async (query: string) => {
				return await new Promise<void>((resolve, reject) => {
					client.exec(query, (e: Error | null) => {
						if (e) return reject(e);
						return resolve();
					});
				});
			};
			const batch = async (queries: string[]) => {
				for (const query of queries) {
					await new Promise<void>((resolve, reject) => {
						client.exec(query, (e: Error | null) => {
							if (e) return reject(e);
							return resolve();
						});
					});
				}
			};

			const proxy = async (params: ProxyParams) => {
				const preparedParams = prepareSqliteParams(params.params || []);
				const stmt = client.prepare(params.sql).bind(preparedParams);
				return await new Promise<any[]>((resolve, reject) => {
					stmt.all((e: Error | null, d: SQLiteCloudRowset | undefined) => {
						if (e) return reject(e);

						if (params.mode === 'array') {
							return resolve((d || []).map((v) => v.getData()));
						} else {
							return resolve((d || []).map((v) => Object.fromEntries(Object.entries(v))));
						}
					});
				});
			};

			const transactionProxy: TransactionProxy = async (queries) => {
				const results: (any[] | Error)[] = [];
				try {
					await new Promise<void>((resolve, reject) => {
						client.exec('BEGIN', (e: Error | null) => {
							if (e) return reject(e);
							return resolve();
						});
					});
					for (const query of queries) {
						const result = await new Promise<any[]>((resolve, reject) => {
							client.all(query.sql, (e: Error | null, d: SQLiteCloudRowset | undefined) => {
								if (e) return reject(e);
								return resolve((d || []).map((v) => Object.fromEntries(Object.entries(v))));
							});
						});
						results.push(result);
					}
					await new Promise<void>((resolve, reject) => {
						client.exec('COMMIT', (e: Error | null) => {
							if (e) return reject(e);
							return resolve();
						});
					});
				} catch (error) {
					results.push(error as Error);
					await new Promise<void>((resolve, reject) => {
						client.exec('ROLLBACK', (e: Error | null) => {
							if (e) return reject(e);
							return resolve();
						});
					});
				}
				return results;
			};

			return {
				query,
				run,
				batch,
				packageName: '@sqlitecloud/drivers',
				proxy,
				transactionProxy,
				migrate: migrateFn,
			};
		} else {
			assertUnreachable(driver);
		}
	}

	if (await checkPackage('@libsql/client')) {
		humanLog(withStyle.info(`Using '@libsql/client' driver for database querying`));
		const { createClient } = await import('@libsql/client');
		const { drizzle } = await import('drizzle-orm/libsql');
		const { migrate } = await import('drizzle-orm/libsql/migrator');

		const client = createClient({
			url: normaliseSQLiteUrl(credentials.url, 'libsql'),
		});
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const res = await client.execute({ sql, args: params || [] });
			return res.rows as T[];
		};
		const run = async (query: string) => {
			await client.execute(query);
		};
		const batch = async (queries: string[]) => {
			await client.migrate(queries);
		};

		type Transaction = Awaited<ReturnType<typeof client.transaction>>;

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			const result = await client.execute({
				sql: params.sql,
				args: preparedParams,
			}).catch((e) => {
				throw new QueryError(e, params.sql, params.params || []);
			});

			if (params.mode === 'array') {
				return result.rows.map((row) => Object.values(row));
			} else {
				return result.rows;
			}
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			let transaction: Transaction | null = null;
			try {
				transaction = await client.transaction();
				for (const query of queries) {
					const result = await transaction.execute(query.sql);
					results.push(result.rows);
				}
				await transaction.commit();
			} catch (error) {
				results.push(error as Error);
				await transaction?.rollback();
			} finally {
				transaction?.close();
			}
			return results;
		};

		return { query, run, batch, packageName: '@libsql/client', proxy, transactionProxy, migrate: migrateFn };
	}

	if (await checkPackage('@tursodatabase/database')) {
		humanLog(withStyle.info(`Using '@tursodatabase/database' driver for database querying`));
		const { Database } = await import('@tursodatabase/database');
		const { drizzle } = await import('drizzle-orm/tursodatabase/database');
		const { migrate } = await import('drizzle-orm/tursodatabase/migrator');

		const client = new Database(normaliseSQLiteUrl(credentials.url, '@tursodatabase/database'));
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const res = await client.all(sql, ...prepareSqliteParams(params || []));
			return res as T[];
		};
		const batch = async (queries: string[]) => {
			await client.transactionAsync(async (tx) => {
				for (const query of queries) {
					await tx.run(query);
				}
			})();
		};

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			if (params.mode === 'array') {
				// Do not use .prepare(query).then() - https://github.com/tursodatabase/turso/issues/6732
				const stmt = await client.prepare(params.sql);
				return stmt.raw(true).all(...preparedParams);
			}
			return client.all(params.sql, ...preparedParams);
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			try {
				const tx = client.transactionAsync(async (tx) => {
					for (const query of queries) {
						const result = await tx.all(query.sql);
						results.push(result);
					}
				});
				await tx();
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			query,
			batch,
			packageName: '@tursodatabase/database',
			proxy,
			transactionProxy,
			migrate: migrateFn,
			run: async (query: string) => {
				await client.exec(query).catch((e) => {
					throw new QueryError(e, query, []);
				});
			},
		};
	}

	if (await checkPackage('@tursodatabase/serverless')) {
		humanLog(withStyle.info(`Using '@tursodatabase/serverless' driver for database querying`));
		const { connect } = await import('@tursodatabase/serverless');
		const { drizzle } = await import('drizzle-orm/tursodatabase-serverless');
		const { migrate } = await import('drizzle-orm/tursodatabase-serverless/migrator');

		const client = connect({ url: normaliseSQLiteUrl(credentials.url, 'libsql') });
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const res = await client.all(sql, ...prepareSqliteParams(params || []));
			return res as T[];
		};
		const batch = async (queries: string[]) => {
			await client.batch(queries);
		};

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			if (params.mode === 'array') {
				const stmt = await client.prepare(params.sql);
				return stmt.raw(true).all(preparedParams);
			}
			return client.all(params.sql, ...preparedParams);
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			try {
				const tx = client.transactionAsync(async (tx) => {
					for (const query of queries) {
						const result = await tx.all(query.sql);
						results.push(result);
					}
				});
				await tx();
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			query,
			batch,
			packageName: '@tursodatabase/serverless',
			proxy,
			transactionProxy,
			migrate: migrateFn,
			run: async (query: string) => {
				await client.exec(query).catch((e) => {
					throw new QueryError(e, query, []);
				});
			},
		};
	}

	if (await checkPackage('better-sqlite3')) {
		humanLog(withStyle.info(`Using 'better-sqlite3' driver for database querying`));
		const { default: Database } = await import('better-sqlite3');
		const { drizzle } = await import('drizzle-orm/better-sqlite3');
		const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');

		const sqlite = new Database(
			normaliseSQLiteUrl(credentials.url, 'better-sqlite'),
		);
		const drzl = drizzle({ client: sqlite });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const db: SQLiteDB = {
			query: async <T>(sql: string, params: any[] = []) => {
				return sqlite.prepare(sql).bind(params).all() as T[];
			},
			run: async (query: string) => {
				sqlite.prepare(query).run();
			},
			batch: async (queries: string[]) => {
				for (const query of queries) {
					sqlite.prepare(query).run();
				}
			},
		};

		const proxy: Proxy = async (params) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			if (
				params.method === 'values'
				|| params.method === 'get'
				|| params.method === 'all'
			) {
				return sqlite
					.prepare(params.sql)
					.raw(params.mode === 'array')
					.all(preparedParams);
			}

			sqlite.prepare(params.sql).run(preparedParams);

			return [];
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];

			const tx = sqlite.transaction(
				(queries: Parameters<TransactionProxy>[0]) => {
					for (const query of queries) {
						let result: any[] = [];
						if (
							query.method === 'values'
							|| query.method === 'get'
							|| query.method === 'all'
						) {
							result = sqlite.prepare(query.sql).all();
						} else {
							sqlite.prepare(query.sql).run();
						}
						results.push(result);
					}
				},
			);

			try {
				tx(queries);
			} catch (error) {
				results.push(error as Error);
			}

			return results;
		};

		return {
			query: db.query,
			run: db.run,
			batch: db.batch,
			packageName: 'better-sqlite3',
			proxy,
			transactionProxy,
			migrate: migrateFn,
		};
	}

	if (await checkPackage('bun')) {
		humanLog(withStyle.info(`Using 'bun' driver for database querying`));
		const { SQL } = await import('bun');
		const { drizzle } = await import('drizzle-orm/bun-sql/sqlite');
		const { migrate } = await import('drizzle-orm/bun-sql/sqlite/migrator');

		const client = new SQL({
			adapter: 'sqlite',
			filename: normaliseSQLiteUrl(credentials.url, 'bun'),
		});

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async (sql: string, params?: any[]) => {
			const result = await client.unsafe(sql, params ?? []);
			return result;
		};
		const run = async (sql: string) => {
			await client.unsafe(sql);
		};
		const batch = async (queries: string[]) => {
			for (const query of queries) {
				await client.unsafe(query);
			}
		};

		const proxy: Proxy = async (params) => {
			const query = client.unsafe(params.sql, params.params);
			if (params.mode === 'array') {
				return await query.values();
			}
			return await query;
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: any[] = [];
			try {
				await client.transaction(async (tx) => {
					for (const query of queries) {
						const result = await tx.unsafe(query.sql);
						results.push(result);
					}
				});
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			packageName: 'bun',
			query,
			run,
			batch,
			proxy,
			transactionProxy,
			migrate: migrateFn,
		};
	}

	if (await checkPackage('node:sqlite')) {
		humanLog(withStyle.info(`Using 'node:sqlite' driver for database querying`));
		const { DatabaseSync } = await import('node:sqlite');
		const { drizzle } = await import('drizzle-orm/node-sqlite');
		const { migrate } = await import('drizzle-orm/node-sqlite/migrator');

		const client = new DatabaseSync(credentials.url);

		const db = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(db, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const result = client.prepare(sql).all(...(params || []));
			return result as T[];
		};
		const run = async (sql: string) => {
			client.prepare(sql).run();
		};
		const batch = async (queries: string[]) => {
			for (const query of queries) {
				client.prepare(query).run();
			}
		};

		const proxy: Proxy = async (params) => {
			const preparedParams = prepareSqliteParams(params.params || []);

			const stmt = client.prepare(params.sql);
			if (
				params.method === 'values'
				|| params.method === 'get'
				|| params.method === 'all'
			) {
				stmt.setReturnArrays(params.mode === 'array');
				return stmt.all(...preparedParams);
			}

			stmt.run(...preparedParams);

			return [];
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];

			try {
				client.prepare('BEGIN').run();

				for (const query of queries) {
					const stmt = client.prepare(query.sql);
					if (
						query.method === 'values'
						|| query.method === 'get'
						|| query.method === 'all'
					) {
						const res = stmt.all();
						results.push(res);
					} else {
						stmt.run();
					}
				}
				client.prepare('COMMIT').run();
			} catch (error: any) {
				client.prepare('ROLLBACK').run();
				results.push(error as Error);
			}

			return results;
		};

		return {
			packageName: 'node:sqlite',
			query,
			run,
			batch,
			proxy,
			transactionProxy,
			migrate: migrateFn,
		};
	}

	throw new DatabaseDriverCliError(
		'sqlite',
		['better-sqlite3', 'bun', '@libsql/client', '@tursodatabase/database', 'node:sqlite'],
		"Please install either 'better-sqlite3', 'bun', '@libsql/client' or '@tursodatabase/database' for Drizzle Kit to connect to SQLite databases\nTo use 'node:sqlite' driver, ensure you're running Node.js v22.5.0 or higher\nFor the 'bun' driver, run your script using: bun --bun",
		"To use 'node:sqlite' driver, ensure you're running Node.js v22.5.0 or higher",
	);
};

export const connectToTursoRemote = async (
	credentials: LibSQLCredentials,
): Promise<
	LibSQLDB & {
		packageName: '@libsql/client' | '@tursodatabase/serverless' | '@tursodatabase/database';
		migrate: (config: string | MigrationConfig) => Promise<void | MigratorInitFailResponse>;
		proxy: Proxy;
		transactionProxy: TransactionProxy;
	}
> => {
	if ((await checkPackage('@libsql/client'))) {
		const { createClient } = await import('@libsql/client');
		const { drizzle } = await import('drizzle-orm/libsql');
		const { migrate } = await import('drizzle-orm/libsql/migrator');

		const client = createClient({
			url: normaliseSQLiteUrl(credentials.url, 'libsql'),
			authToken: credentials.authToken,
		});
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const db: LibSQLDB = {
			query: async <T>(sql: string, params?: any[]) => {
				const res = await client.execute({ sql, args: params || [] }).catch((e) => {
					throw new QueryError(e, sql, params || []);
				});
				return res.rows as T[];
			},
			run: async (query: string) => {
				await client.execute(query).catch((e) => {
					throw new QueryError(e, query, []);
				});
			},
			batch: async (queries: string[]) => {
				await client.migrate(queries);
			},
		};

		type Transaction = Awaited<ReturnType<typeof client.transaction>>;

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			const result = await client.execute({
				sql: params.sql,
				args: preparedParams,
			});

			if (params.mode === 'array') {
				return result.rows.map((row) => Object.values(row));
			} else {
				return result.rows;
			}
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			let transaction: Transaction | null = null;
			try {
				transaction = await client.transaction();
				for (const query of queries) {
					const result = await transaction.execute(query.sql);
					results.push(result.rows);
				}
				await transaction.commit();
			} catch (error) {
				results.push(error as Error);
				await transaction?.rollback();
			} finally {
				transaction?.close();
			}
			return results;
		};

		return {
			query: db.query,
			run: db.run,
			batch: db.batch,
			packageName: '@libsql/client',
			proxy,
			transactionProxy,
			migrate: migrateFn,
		};
	}

	if (
		await checkPackage('@tursodatabase/serverless') && !(
			// Prefer dedicated local driver for local databases
			credentials.authToken === undefined && await checkPackage('@tursodatabase/database')
		)
	) {
		humanLog(withStyle.info(`Using '@tursodatabase/serverless' driver for database querying`));
		const { connect } = await import('@tursodatabase/serverless');
		const { drizzle } = await import('drizzle-orm/tursodatabase-serverless');
		const { migrate } = await import('drizzle-orm/tursodatabase-serverless/migrator');

		const client = connect({ url: normaliseSQLiteUrl(credentials.url, 'libsql'), authToken: credentials.authToken });
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const res = await client.all(sql, ...prepareSqliteParams(params || []));
			return res as T[];
		};
		const batch = async (queries: string[]) => {
			await client.batch(queries);
		};

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			if (params.mode === 'array') {
				const stmt = await client.prepare(params.sql);
				return stmt.raw(true).all(preparedParams);
			}
			return client.all(params.sql, ...preparedParams);
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			try {
				const tx = client.transactionAsync(async (tx) => {
					for (const query of queries) {
						const result = await tx.all(query.sql);
						results.push(result);
					}
				});
				await tx();
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			query,
			batch,
			packageName: '@tursodatabase/serverless',
			proxy,
			transactionProxy,
			migrate: migrateFn,
			run: async (query: string) => {
				await client.exec(query).catch((e) => {
					throw new QueryError(e, query, []);
				});
			},
		};
	}

	if (await checkPackage('@tursodatabase/database')) {
		if (credentials.authToken !== undefined) {
			throw new DatabaseDriverCliError(
				'turso',
				['@libsql/client', '@tursodatabase/serverless'],
				`Unable to use '@tursodatabase/database' with remote turso database\nPlease install '@libsql/client' or '@tursodatabase/serverless' for Drizzle Kit to connect to remote turso databases`,
			);
		}

		humanLog(withStyle.info(`Using '@tursodatabase/database' driver for database querying`));
		const { Database } = await import('@tursodatabase/database');
		const { drizzle } = await import('drizzle-orm/tursodatabase/database');
		const { migrate } = await import('drizzle-orm/tursodatabase/migrator');

		const client = new Database(normaliseSQLiteUrl(credentials.url, '@tursodatabase/database'));
		const drzl = drizzle({ client });
		const migrateFn = async (config: MigrationConfig) => {
			return migrate(drzl, config);
		};

		const query = async <T>(sql: string, params?: any[]) => {
			const res = await client.all(sql, ...prepareSqliteParams(params || []));
			return res as T[];
		};
		const batch = async (queries: string[]) => {
			await client.transactionAsync(async (tx) => {
				for (const query of queries) {
					await tx.run(query);
				}
			})();
		};

		const proxy = async (params: ProxyParams) => {
			const preparedParams = prepareSqliteParams(params.params || []);
			if (params.mode === 'array') {
				// Do not use .prepare(query).then() - https://github.com/tursodatabase/turso/issues/6732
				const stmt = await client.prepare(params.sql);
				return stmt.raw(true).all(...preparedParams);
			}
			return client.all(params.sql, ...preparedParams);
		};

		const transactionProxy: TransactionProxy = async (queries) => {
			const results: (any[] | Error)[] = [];
			try {
				const tx = client.transactionAsync(async (tx) => {
					for (const query of queries) {
						const result = await tx.all(query.sql);
						results.push(result);
					}
				});
				await tx();
			} catch (error) {
				results.push(error as Error);
			}
			return results;
		};

		return {
			query,
			batch,
			packageName: '@tursodatabase/database',
			proxy,
			transactionProxy,
			migrate: migrateFn,
			run: async (query: string) => {
				await client.exec(query).catch((e) => {
					throw new QueryError(e, query, []);
				});
			},
		};
	}

	throw new DatabaseDriverCliError(
		'turso',
		['@libsql/client', '@tursodatabase/database', '@tursodatabase/serverless'],
		typeof credentials.authToken === 'string'
			? `Please install '@libsql/client' or '@tursodatabase/serverless' for Drizzle Kit to connect to remote turso databases`
			: `Please install '@libsql/client', '@tursodatabase/database' or '@tursodatabase/serverless' for Drizzle Kit to connect to turso databases`,
	);
};
