import { type Cache, NoopCache, strategyFor } from '~/cache/core/cache.ts';
import type { QueryMetadata, WithCacheConfig } from '~/cache/core/types.ts';
import { entityKind } from '~/entity.ts';
import { is } from '~/entity.ts';
import { TransactionRollbackError } from '~/errors.ts';
import { DrizzleQueryError } from '~/errors.ts';
import type { Logger } from '~/logger.ts';
import {
	hashStatements,
	type MigrationConfig,
	type MigrationMeta,
	type MigratorInitFailResponse,
	readMigrationFiles,
} from '~/migrator.ts';
import { getMigrationsToRun } from '~/migrator.utils.ts';
import type { AnyRelations, EmptyRelations } from '~/relations.ts';
import { fillPlaceholders, type Query, type SQL, sql } from '~/sql/sql.ts';
import { hasTelemetry, tracer } from '~/tracing.ts';
import { upgradeIfNeeded } from '~/up-migrations/pg.ts';
import { assertUnreachable } from '~/utils.ts';
import type { PgDialect } from '../dialect.ts';
import type { PgQueryResultHKT, PgTransactionConfig, PreparedQueryConfig } from '../session.ts';
import { PgBasePreparedQuery, PgSession } from '../session.ts';
import { PgAsyncDatabase } from './db.ts';

/**
 * A prepared query with its placeholder values bound, so it can run as one item of a batch:
 *
 * ```ts
 * const getUser = db.select().from(users).where(eq(users.id, sql.placeholder('id'))).prepare('get_user');
 * const [alice, bob] = await db.batch([getUser.bind({ id: 1 }), getUser.bind({ id: 2 })]);
 * ```
 *
 * Accepted by `batch`, `pipeline` and `parallel` of the `drizzle-orm/postgres` driver, which run it under the
 * prepared statement's name. Created by {@link PgAsyncPreparedQuery.bind}.
 */
export class PgAsyncBoundQuery<T extends PreparedQueryConfig> {
	static readonly [entityKind]: string = 'PgAsyncBoundQuery';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	// No `_` result marker on purpose: with it, this class would match the builder-only batch item type that the
	// other pg drivers take (their declarations keep only `_`), and they would send its placeholders unfilled.

	constructor(
		readonly prepared: PgAsyncPreparedQuery<T>,
		readonly placeholderValues: Record<string, unknown>,
	) {}
}

export class PgAsyncPreparedQuery<T extends PreparedQueryConfig> extends PgBasePreparedQuery {
	static override readonly [entityKind]: string = 'PgAsyncPreparedQuery';

	/** @internal */
	readonly mapper: {
		(rows: any[]): any;
		body?: string;
	} | undefined;

	private fastPath: boolean;

	constructor(
		protected executor: (params?: unknown[]) => Promise<any>,
		query: Query,
		mapper: ((rows: any[]) => any) | undefined,
		readonly mode: 'arrays' | 'objects' | 'raw',
		protected logger: Logger,
		// cache instance
		protected cache: Cache | undefined,
		// per query related metadata
		protected queryMetadata: QueryMetadata | undefined,
		// config that was passed through $withCache
		protected cacheConfig: WithCacheConfig | undefined,
		protected paramsInErrors: boolean | undefined,
	) {
		super(query);
		this.mapper = mapper;
		if (cache && cache.strategy() === 'all' && cacheConfig === undefined) {
			this.cacheConfig = { enabled: true, autoInvalidate: true };
		}
		if (!this.cacheConfig?.enabled) {
			this.cacheConfig = undefined;
		}

		this.fastPath = cacheConfig === undefined
			&& (cache === undefined || is(cache, NoopCache))
			&& !hasTelemetry;
	}

	/**
	 * Pairs this query with values for its placeholders without running it: the lazy counterpart of
	 * {@link execute}. Nothing is sent until the result is run as an item of `batch`, `pipeline` or `parallel`
	 * of the `drizzle-orm/postgres` driver, which runs it under this query's statement name:
	 *
	 * ```ts
	 * const [alice, bob] = await db.batch([getUser.bind({ id: 1 }), getUser.bind({ id: 2 })]);
	 * ```
	 *
	 * Other drivers' batches don't accept it.
	 */
	bind(placeholderValues: Record<string, unknown> = {}): PgAsyncBoundQuery<T> {
		return new PgAsyncBoundQuery(this, placeholderValues);
	}

	/**
	 * Runs the query with values for its placeholders and returns a Promise of the result.
	 *
	 * Eager: the query is sent as soon as `execute` is called, whether or not the Promise is awaited. To hand the
	 * query and its values to something that runs it later, such as a batch, use {@link bind}.
	 */
	override async execute(placeholderValues: Record<string, unknown> = {}): Promise<T['execute']> {
		const { query, logger, executor, mapper, fastPath } = this;

		if (fastPath) {
			const sql = query._sql ? query._sql.join(' ') : query.sql;
			const params = query.params.length === 0
				? query.params
				: fillPlaceholders(query.params, placeholderValues);
			logger.logQuery(sql, params);
			const res = executor(params).catch((e) => {
				throw new DrizzleQueryError(sql, this.paramsInErrors ? params : undefined, e as Error);
			});
			if (!mapper) return res;

			return res.then((rows) => mapper(rows));
		}

		return tracer.startActiveSpan('drizzle.execute', async (span) => {
			const params = fillPlaceholders(this.query.params, placeholderValues);
			const sql = this.query._sql ? this.query._sql.join(' ') : this.query.sql;
			const { mapper } = this;

			span?.setAttributes({
				'drizzle.query.text': sql,
				'drizzle.query.params': JSON.stringify(params),
			});

			this.logger.logQuery(sql, params);

			const query = tracer.startActiveSpan('drizzle.driver.execute', async (span) => {
				span?.setAttributes({
					'drizzle.query.text': sql,
					'drizzle.query.params': JSON.stringify(params),
				});

				// return await so tracer captures time accurately
				return await this.queryWithCache(sql, params, () => this.executor(params));
			});

			if (!mapper) return query;

			return query.then((rows) => tracer.startActiveSpan('drizzle.mapResponse', () => mapper(rows as unknown[])));
		});
	}

	/** @internal */
	protected async queryWithCache<T>(
		queryString: string,
		params: any[],
		query: () => Promise<T>,
	): Promise<T> {
		const cacheStrat = this.cache !== undefined && !is(this.cache, NoopCache)
			? await strategyFor(queryString, params, this.queryMetadata, this.cacheConfig)
			: { type: 'skip' as const };

		if (cacheStrat.type === 'skip') {
			return query().catch((e) => {
				throw new DrizzleQueryError(queryString, this.paramsInErrors ? params : undefined, e as Error);
			});
		}

		const cache = this.cache!;

		if (cacheStrat.type === 'invalidate') {
			return query().then(async (res) => {
				await cache.onMutate({ tables: cacheStrat.tables });
				return res;
			}).catch((e) => {
				throw new DrizzleQueryError(queryString, this.paramsInErrors ? params : undefined, e as Error);
			});
		}

		if (cacheStrat.type === 'try') {
			const { tables, key, isTag, autoInvalidate, config } = cacheStrat;
			const fromCache = await cache.get(
				key,
				tables,
				isTag,
				autoInvalidate,
			);

			if (fromCache === undefined) {
				const result = await query().catch((e) => {
					throw new DrizzleQueryError(queryString, this.paramsInErrors ? params : undefined, e as Error);
				});
				// put actual key
				await cache.put(
					key,
					result,
					// make sure we send tables that were used in a query only if user wants to invalidate it on each write
					autoInvalidate ? tables : [],
					isTag,
					config,
				);
				// put flag if we should invalidate or not
				return result;
			}

			return fromCache as unknown as T;
		}

		assertUnreachable(cacheStrat);
	}
}

export abstract class BasePgAsyncSession extends PgSession {
	static override readonly [entityKind]: string = 'BasePgAsyncSession';

	abstract override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
		query: Query,
		mode: 'arrays' | 'objects' | 'raw',
		name: string | boolean,
		mapper?: (rows: any[]) => any,
		queryMetadata?: QueryMetadata,
		cacheConfig?: WithCacheConfig,
		driverShape?: unknown,
	): PgAsyncPreparedQuery<T>;

	override execute<T>(query: SQL): Promise<T[]> {
		return tracer.startActiveSpan('drizzle.operation', () => {
			const prepared = tracer.startActiveSpan('drizzle.prepareQuery', () => {
				return this.prepareQuery<PreparedQueryConfig & { execute: T[] }>(
					this.dialect.sqlToQuery(query),
					'raw',
					false,
				);
			});

			return prepared.execute();
		});
	}

	override arrays<T>(query: SQL): Promise<T[]> {
		return tracer.startActiveSpan('drizzle.operation', () => {
			const prepared = tracer.startActiveSpan('drizzle.prepareQuery', () => {
				return this.prepareQuery<PreparedQueryConfig & { execute: T[] }>(
					this.dialect.sqlToQuery(query),
					'arrays',
					false,
				);
			});

			return prepared.execute();
		});
	}

	override objects<T>(query: SQL): Promise<T[]> {
		return tracer.startActiveSpan('drizzle.operation', () => {
			const prepared = tracer.startActiveSpan('drizzle.prepareQuery', () => {
				return this.prepareQuery<PreparedQueryConfig & { execute: T[] }>(
					this.dialect.sqlToQuery(query),
					'objects',
					false,
				);
			});

			return prepared.execute();
		});
	}
}

export abstract class PgAsyncSession<
	TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
	TRelations extends AnyRelations = EmptyRelations,
> extends BasePgAsyncSession {
	static override readonly [entityKind]: string = 'PgAsyncSession';

	abstract transaction<T>(
		transaction: (tx: PgAsyncTransaction<TQueryResult, TRelations>) => Promise<T>,
		config?: PgTransactionConfig,
	): Promise<T>;
}

export abstract class PgAsyncTransaction<
	TQueryResult extends PgQueryResultHKT,
	TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncDatabase<TQueryResult, TRelations> {
	static override readonly [entityKind]: string = 'PgAsyncTransaction';

	constructor(
		dialect: PgDialect,
		session: PgAsyncSession<any, any>,
		relations: TRelations,
		protected readonly nestedIndex = 0,
		parseRqbJson: boolean | undefined,
	) {
		super(dialect, session, relations, parseRqbJson);
	}

	rollback(): never {
		throw new TransactionRollbackError();
	}

	/** @internal */
	getTransactionConfigChunks(config: PgTransactionConfig): string[] {
		const chunks: string[] = [];
		if (config.isolationLevel) {
			chunks.push(`isolation level ${config.isolationLevel}`);
		}
		if (config.accessMode) {
			chunks.push(config.accessMode);
		}
		if (typeof config.deferrable === 'boolean') {
			chunks.push(config.deferrable ? 'deferrable' : 'not deferrable');
		}
		return chunks;
	}

	/** @internal */
	getTransactionConfigSQL(config: PgTransactionConfig): SQL {
		return sql.raw(this.getTransactionConfigChunks(config).join(' '));
	}

	/** @internal */
	setTransactionSnapshotSQL(snapshot: string): SQL {
		return sql`set transaction snapshot ${snapshot}`.inlineParams();
	}

	async setTransaction(config: PgTransactionConfig): Promise<unknown> {
		const chunks = this.getTransactionConfigChunks(config);
		if (chunks.length) {
			await this.session.execute<void>(sql.raw(`set transaction ${chunks.join(' ')}`));
		}
		if (typeof config.snapshot === 'string') {
			return this.session.execute(this.setTransactionSnapshotSQL(config.snapshot));
		}
		return undefined;
	}

	abstract override transaction<T>(
		transaction: (tx: PgAsyncTransaction<TQueryResult, TRelations>) => Promise<T>,
	): Promise<T>;
}

export async function prepareMigrate(
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	config: MigrationConfig,
): Promise<
	{
		localMigrations: MigrationMeta[];
		dbMigrations: { id: number; hash: string; created_at: string; name: string; applied_statements: string[] | null }[];
		migrationsTable: string;
		migrationsSchema: string;
	}
> {
	const localMigrations = readMigrationFiles(config);

	const migrationsTable = typeof config === 'string'
		? '__drizzle_migrations'
		: config.migrationsTable ?? '__drizzle_migrations';
	const migrationsSchema = typeof config === 'string' ? 'drizzle' : config.migrationsSchema ?? 'drizzle';

	await db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`);

	// Detect DB version and upgrade table schema if needed
	const { newDb } = await upgradeIfNeeded(migrationsSchema, migrationsTable, db, localMigrations);

	// Create table with latest schema (version 2) if this is a new database
	if (newDb) {
		const migrationTableCreate = sql`
			CREATE TABLE IF NOT EXISTS ${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)} (
				id SERIAL PRIMARY KEY,
				name text,
				created_at bigint,
				hash text NOT NULL,
				applied_at timestamp with time zone DEFAULT now(),
				error_statement text,
				error text,
				applied_statements text[]
			)
		`;
		await db.execute(migrationTableCreate);
	}

	const dbMigrations = await db.session.objects<
		{ id: number; hash: string; created_at: string; name: string; applied_statements: string[] | null }
	>(
		sql`select id, hash, created_at, name, applied_statements from ${sql.identifier(migrationsSchema)}.${
			sql.identifier(migrationsTable)
		}`,
	);

	const partial = dbMigrations.filter((m) => m.applied_statements && m.applied_statements.length > 0);
	if (partial.length > 1) {
		throw new Error(
			`Found ${partial.length} partially applied migrations: ${partial.map((m) => `"${m.name}"`).join(', ')}. `
				+ `Only one migration can be partially applied at a time. Finish or revert all of them but one by hand, and update their rows in `
				+ `"${migrationsSchema}"."${migrationsTable}": set "applied_statements" to null if you finished the migration, or delete the row if you reverted it`,
		);
	}

	return { localMigrations, dbMigrations, migrationsTable, migrationsSchema };
}

/**
 * Applies one migration in a transaction, or statement by statement when it's marked with `NO_TRANSACTION_DIRECTIVE`.
 *
 * Without a transaction a failure can't be rolled back. The migration's row is written before the first statement and
 * stores the hash of every statement that was applied, so the next run continues after the last one. The run fails if
 * an applied statement isn't at the same place in the file with the same text anymore.
 */
export async function applyMigrations(
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	migration: MigrationMeta,
	dbMigrations: { id: number; name: string; applied_statements: string[] | null }[],
	migrationsSchema: string,
	migrationsTable: string,
) {
	const table = sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`;

	// run in transaction
	// for transactions we do not check any of partial state and run everything in transaction block
	if (!migration.noTransaction) {
		await db.transaction(async (tx) => {
			for (const stmt of migration.sql) {
				await tx.execute(sql.raw(stmt));
			}
			// There is a started row if the directive was removed from the file after a failure
			await tx.execute(
				sql`insert into ${table} ("hash", "created_at", "name") values(${migration.hash}, ${migration.folderMillis}, ${
					migration.name ?? null
				})`,
			);
		});

		return;
	}

	const hashes = hashStatements(migration);

	// `applied_statements` is null once a migration is fully applied
	const partial = dbMigrations.find((it) => it.name === migration.name && it.applied_statements);
	const applied = partial?.applied_statements ?? [];

	const changed = applied.findIndex((hash, i) => hash !== hashes[i]);
	if (changed !== -1) {
		throw new Error(
			`Migration "${migration.name}" is partially applied, and its statement ${
				changed + 1
			} has changed since it was applied. `
				+ `The first ${applied.length} statement(s) of the file must stay as they were, so the migration can continue after them`,
		);
	}

	const statements = migration.sql.slice(applied.length);

	let id = partial?.id;
	if (id === undefined) {
		const [started] = await db.session.objects<{ id: number }>(
			sql`insert into ${table} ("name", "created_at", "hash", "applied_at", "applied_statements") values(${migration.name}, ${migration.folderMillis}, ${migration.hash}, null, '{}') returning id`,
		);
		id = started!.id;
	}

	for (const [i, stmt] of statements.entries()) {
		try {
			await db.execute(sql.raw(stmt));
		} catch (error) {
			const reason = error instanceof DrizzleQueryError ? error.cause ?? error : error;
			// If this fails too, the statement's own error is the one to show
			await db.execute(
				sql`update ${table} set error_statement = ${stmt}, error = ${
					reason instanceof Error ? reason.message : String(reason)
				} where id = ${id}`,
			).catch(() => {});
			throw error;
		}

		await db.execute(
			sql`update ${table} set error_statement = null, error = null, applied_statements = array_append(applied_statements, ${
				hashes[applied.length + i]
			}::text) where id = ${id}`,
		);
	}

	await db.execute(
		sql`update ${table} set hash = ${migration.hash}, applied_at = now(), error_statement = null, error = null, applied_statements = null where id = ${id}`,
	);
}

export async function migrate(
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	config: MigrationConfig,
): Promise<void | MigratorInitFailResponse> {
	const { dbMigrations, localMigrations, migrationsSchema, migrationsTable } = await prepareMigrate(db, config);

	// `drizzle-kit pull --init`: records the single local migration as applied without running it
	if (typeof config === 'object' && config.init) {
		if (dbMigrations.length) {
			return { exitCode: 'databaseMigrations' as const };
		}

		if (localMigrations.length > 1) {
			return { exitCode: 'localMigrations' as const };
		}

		const [migration] = localMigrations;

		if (!migration) return;

		await db.execute(
			sql`insert into ${sql.identifier(migrationsSchema)}.${
				sql.identifier(migrationsTable)
			} ("hash", "created_at", "name") values(${migration.hash}, ${migration.folderMillis}, ${migration.name ?? null})`,
		);

		return;
	}

	const migrationsToRun = getMigrationsToRun({ localMigrations, dbMigrations });
	for (const migration of migrationsToRun) {
		await applyMigrations(db, migration, dbMigrations, migrationsSchema, migrationsTable);
	}
}
