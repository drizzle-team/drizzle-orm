import { MigrateError } from '~/errors.ts';
import type { MigrationConfig, MigratorInitFailResponse } from '~/migrator.ts';
import { getMigrationsToRun, type MigrationMeta } from '~/migrator.utils.ts';
import {
	type PGMigrationRunner as PGCoreMigrationRunner,
	prepareMigrate as prepareCoreMigrate,
} from '~/pg-core/migration-program.ts';
import { perform, type QueryProgram } from '~/runtime/core.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import type { MigrationLogger } from './logger.ts';
import type { WatchedStatement } from './utils.ts';

export interface PgMigrationConfig extends MigrationConfig {
	/** Logs the migrations and their statements to the terminal (stderr) while they run. Default: `true` */
	logger?: boolean;
}

/** A migration as this migrator takes it */
export interface PgMigrationMeta extends Omit<MigrationMeta, 'sql'> {
	/** The file starts with {@link NO_TRANSACTION_DIRECTIVE}: its statements run one by one, without a transaction */
	noTransaction: boolean;
	/** The statements in their order */
	sql: {
		statement: string;
		/** `st<num>:<sha256>`: what the migrations table stores of the statement once it is applied */
		hash: string;
		/** What the migrator watches of the statement while it runs. Only in a migration without a transaction */
		watched?: WatchedStatement;
	}[];
}

export const NO_TRANSACTION_DIRECTIVE = '-- drizzle:no-transaction';

/** The database's own message of a failed statement: the innermost error of the `cause` chain */
export function databaseErrorMessage(error: unknown): string {
	let current = error;

	while (current instanceof Error && current.cause instanceof Error) current = current.cause;
	return current instanceof Error ? current.message : String(current);
}

export interface PGMigrationRunner extends PGCoreMigrationRunner {
	/**
	 * `false` where `atomically` can't apply several statements all or none, and runs them one by one (DSQL: one DDL
	 * statement per transaction). Every migration then runs statement by statement, so a failed one continues from the
	 * failed statement on the next run
	 */
	atomic?: boolean;
	/** As in the shared runner. `texts` are what to log of the statements, by position: one without a text isn't logged */
	atomically(statements: SQL[], texts?: string[]): unknown;
	/** Not set: nothing is logged */
	logger?: MigrationLogger;
	/**
	 * Runs a statement with `run`, and shows its progress while it runs. It ends as `run` does: what the watching does
	 * never fails the migration. Not set: nothing is watched
	 */
	watch?(statement: WatchedStatement, run: () => unknown): Promise<void>;
}

/**
 * Upgrade from version 1 to version 2: adds the columns that store how far a migration without a transaction got and
 * where it failed. Existing rows keep NULL in all of them: version 1 recorded a migration only once it was fully applied
 */
function* upToV2(runner: PGMigrationRunner, table: SQL): QueryProgram<void> {
	// One column per statement, as DSQL runs them one by one. `IF NOT EXISTS` lets an upgrade that stopped run again
	yield* perform(runner.atomically([
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "error_statement" text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "error" text`,
		sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "applied_statements" text`,
	]));
}

/** A row of the migrations table. `applied_statements` is JSON text in the table */
export interface DbMigration {
	id: number;
	hash: string;
	created_at: string;
	name: string | null;
	/** Hashes of the applied statements while a migration without a transaction is partially applied, otherwise null */
	applied_statements: string[] | null;
}

/** What {@link prepareMigrate} read: the input of {@link applyMigration} */
export interface PreparedMigrations {
	localMigrations: PgMigrationMeta[];
	dbMigrations: DbMigration[];
	/** The migrations table, with its schema */
	table: SQL;
}

/**
 * The local migrations that aren't fully applied. A partially applied one is among them: it has to run again, to continue
 * from its next statement
 */
export const pendingMigrations = ({ localMigrations, dbMigrations }: PreparedMigrations) =>
	getMigrationsToRun({ localMigrations, dbMigrations: dbMigrations.filter((it) => !it.applied_statements) });

/** Records a migration as fully applied */
const recordApplied = (migration: PgMigrationMeta, runner: PGMigrationRunner, table: SQL) =>
	sql`insert into ${table} ("id", "hash", "created_at", "name") values(${
		runner.nextId(table)
	}, ${migration.hash}, ${migration.folderMillis}, ${migration.name ?? null})`;

/** The row of a migration that is applied statement by statement, before its first statement: gives the row's `id` */
const recordStarted = (runner: PGMigrationRunner, table: SQL, migration: PgMigrationMeta) =>
	sql`insert into ${table} ("id", "hash", "created_at", "name", "applied_at", "applied_statements") values(${
		runner.nextId(table)
	}, ${migration.hash}, ${migration.folderMillis}, ${migration.name}, null, ${'[]'}) returning "id"`;

/** The first `count` statements of the migration are applied, and it has no failed statement */
const recordStatements = (table: SQL, id: number, migration: PgMigrationMeta, count: number) =>
	sql`update ${table} set "error_statement" = null, "error" = null, "applied_statements" = ${
		JSON.stringify(migration.sql.slice(0, count).map((it) => it.hash))
	} where "id" = ${id}`;

/** Every statement of the migration is applied: the row becomes the one of an applied migration */
const recordFinished = (table: SQL, id: number, migration: PgMigrationMeta) =>
	sql`update ${table} set "hash" = ${migration.hash}, "applied_at" = now(), "error_statement" = null, "error" = null, "applied_statements" = null where "id" = ${id}`;

/**
 * The row and the applied statements of a migration that is applied statement by statement. Throws when a statement
 * recorded as applied is not the file's any more: the count of applied statements tells where to continue only while
 * the statements before it are the same
 */
const findPartiallyApplied = (migration: PgMigrationMeta, dbMigrations: DbMigration[]) => {
	const row = dbMigrations.find((it) => it.name === migration.name && it.applied_statements);
	const applied = row?.applied_statements ?? [];

	const changed = applied.findIndex((hash, i) => hash !== migration.sql[i]?.hash);
	if (changed !== -1) {
		throw new MigrateError(
			`Migration "${migration.name}" is partially applied, and its statement ${
				changed + 1
			} has changed since it was applied. `
				+ `The first ${applied.length} statement(s) of the file must stay as they were, so the migration can continue after them`,
		);
	}

	return { row, applied };
};

/**
 * Prepares the migrations table as every Postgres migrator does, upgrades it to version 2, and reads its rows. A new
 * table goes through the same upgrade, so its columns are in the same order as an old one's
 */
export function* prepareMigrate(
	localMigrations: PgMigrationMeta[],
	runner: PGMigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
): QueryProgram<PreparedMigrations> {
	const { version, table } = yield* prepareCoreMigrate(localMigrations, runner, config);
	if (version < 2) yield* upToV2(runner, table);

	const rows = yield* perform<(Omit<DbMigration, 'applied_statements'> & { applied_statements: string | null })[]>(
		runner.objects(sql`select id, hash, created_at, name, applied_statements from ${table}`, [
			'id',
			'hash',
			'created_at',
			'name',
			'applied_statements',
		]),
	);
	// JSON text: every client returns it as a string
	const dbMigrations: DbMigration[] = rows.map((row) => ({
		...row,
		id: Number(row.id),
		applied_statements: row.applied_statements === null ? null : JSON.parse(row.applied_statements),
	}));

	return { localMigrations, dbMigrations, table };
}

/**
 * Applies one migration: in its own transaction (or the driver's equivalent), or statement by statement when it's
 * marked with `NO_TRANSACTION_DIRECTIVE` or the runner isn't atomic (DSQL). A partially applied one continues after its
 * last applied statement
 */
export function* applyMigration(
	migration: PgMigrationMeta,
	runner: PGMigrationRunner,
	prepared: PreparedMigrations,
): QueryProgram<void> {
	runner.logger?.start(migration.name);

	const { dbMigrations, table } = prepared;

	try {
		if (!migration.noTransaction && runner.atomic !== false) {
			const texts = migration.sql.map((it) => it.statement);
			yield* perform(
				runner.atomically([...texts.map((it) => sql.raw(it)), recordApplied(migration, runner, table)], texts),
			);
			runner.logger?.done();
			return;
		}

		const { row, applied } = findPartiallyApplied(migration, dbMigrations);

		// there is no row yet
		let id = row?.id;
		if (id === undefined) {
			const [started] = yield* perform<{ id: number }[]>(
				runner.objects(recordStarted(runner, table, migration), ['id']),
			);
			id = Number(started!.id);
		}

		for (let i = applied.length; i < migration.sql.length; i++) {
			const { statement, watched } = migration.sql[i]!;

			runner.logger?.statement(statement);
			const run = () => runner.execute(sql.raw(statement));

			try {
				yield* perform(watched && runner.watch ? runner.watch(watched, run) : run());
			} catch (error) {
				try {
					yield* perform(
						runner.execute(
							sql`update ${table} set "error_statement" = ${statement}, "error" = ${
								databaseErrorMessage(error)
							} where "id" = ${id}`,
						),
					);
				} catch {
					// The statement's own error is the one to show
				}
				throw error;
			}
			yield* perform(runner.execute(recordStatements(table, id, migration, i + 1)));
		}

		yield* perform(runner.execute(recordFinished(table, id, migration)));
	} catch (error) {
		runner.logger?.failed(databaseErrorMessage(error));
		throw error;
	}
	runner.logger?.done();
}

/** What {@link resolveMigration} records as applied: a whole migration, or one statement of it */
export interface PgResolveMigration {
	/** The migration's folder name, as in the `name` column of the migrations table */
	migration: string;
	/**
	 * Without it, the whole migration is recorded as applied.
	 *
	 * With it, only this statement is: its number in the migration's file, from 1. It has to be the statement the
	 * migration stopped at, the one after its last applied statement. Only for a migration that is applied statement by
	 * statement
	 */
	statement?: number;
}

/**
 * Records a migration, or one statement of it, as applied, and runs no statement of the migration: for what failed and
 * was fixed by hand, and for what was applied when the migrator couldn't record it.
 *
 * Without `target.statement`, the whole migration is recorded as applied, whatever was recorded of it before.
 *
 * With `target.statement`, only that statement is, and the next `migrate` continues with the statement after it. Only
 * a migration that is applied statement by statement has statements to record: one marked with
 * `NO_TRANSACTION_DIRECTIVE`, and any migration where the runner isn't atomic (DSQL). The migrations table keeps how
 * many statements from the file's start are applied, so only the statement after them can be recorded.
 *
 * Gives nothing: what can't be recorded is a `MigrateError`.
 */
export function* resolveMigration(
	migrations: PgMigrationMeta[],
	runner: PGMigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
	target: PgResolveMigration,
): QueryProgram<void> {
	const migration = migrations.find((it) => it.name === target.migration);
	if (!migration) {
		throw new MigrateError(
			`Can't resolve migration "${target.migration}": the migrations folder has no migration with this name`,
		);
	}

	const statements = migration.sql.length;
	const { statement } = target;
	if (statement !== undefined) {
		if (!migration.noTransaction && runner.atomic !== false) {
			throw new MigrateError(
				`Can't resolve statement ${statement} of migration "${migration.name}": it runs in a transaction, so all of its statements are applied or none is. `
					+ `Resolve the whole migration, without a statement. `
					+ `Only a migration that starts with "${NO_TRANSACTION_DIRECTIVE}" is applied statement by statement`,
			);
		}
		if (!Number.isInteger(statement) || statement < 1 || statement > statements) {
			throw new MigrateError(
				`Can't resolve statement ${statement} of migration "${migration.name}": the migration has ${statements} statement(s), numbered from 1`,
			);
		}
	}

	const prepared = yield* prepareMigrate(migrations, runner, config);
	const { dbMigrations, table } = prepared;

	if (!pendingMigrations(prepared).includes(migration)) {
		throw new MigrateError(`Can't resolve migration "${migration.name}": it is already applied`);
	}

	if (statement === undefined) {
		// What is recorded of it doesn't matter: the row of a partially applied one becomes the row of an applied one
		const partial = dbMigrations.find((it) => it.name === migration.name && it.applied_statements);
		yield* perform(
			runner.execute(
				partial ? recordFinished(table, partial.id, migration) : recordApplied(migration, runner, table),
			),
		);
		return;
	}

	const { row, applied } = findPartiallyApplied(migration, dbMigrations);
	const next = applied.length + 1;
	if (statement !== next) {
		throw new MigrateError(
			`Can't resolve statement ${statement} of migration "${migration.name}": `
				+ (statement < next ? `it is already recorded as applied. ` : `the statement(s) before it are not applied. `)
				+ `${applied.length} of the migration's ${statements} statement(s) are applied, so only statement ${next} can be resolved`,
		);
	}

	let id = row?.id;
	if (id === undefined) {
		const [started] = yield* perform<{ id: number }[]>(
			runner.objects(recordStarted(runner, table, migration), ['id']),
		);
		id = Number(started!.id);
	}

	// The last statement: the migration is applied
	yield* perform(
		runner.execute(
			statement === statements
				? recordFinished(table, id, migration)
				: recordStatements(table, id, migration, statement),
		),
	);
}

/**
 * Applies the migrations that the database doesn't have yet. With `init`, records the single local migration as
 * applied, or gives the reason it can't.
 */
export function* migrate(
	migrations: PgMigrationMeta[],
	runner: PGMigrationRunner,
	config: string | Omit<MigrationConfig, 'migrationsFolder'>,
): QueryProgram<void | MigratorInitFailResponse> {
	const prepared = yield* prepareMigrate(migrations, runner, config);

	if (typeof config === 'object' && config.init) {
		if (prepared.dbMigrations.length) return { exitCode: 'databaseMigrations' as const };
		if (migrations.length > 1) return { exitCode: 'localMigrations' as const };

		const [migration] = migrations;
		if (!migration) return;

		yield* perform(runner.atomically([recordApplied(migration, runner, prepared.table)]));
		return;
	}

	const migrationsToRun = pendingMigrations(prepared);
	runner.logger?.pending(migrationsToRun.map((it) => it.name));

	// Each migration is applied on its own, and the run stops at the first failure: the migrations before it stay
	for (const migration of migrationsToRun) yield* applyMigration(migration, runner, prepared);
}
