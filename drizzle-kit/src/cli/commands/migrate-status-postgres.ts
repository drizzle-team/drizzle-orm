import chalk from 'chalk';
import { getMigrationsToRun } from 'drizzle-orm/migrator.utils';
import type { PgMigrationMeta } from 'drizzle-orm/postgres/pro-migrations/migration-program';
import { readPgMigrationFiles } from 'drizzle-orm/postgres/pro-migrations/utils';
import { readFileSync } from 'fs';
import { stringWidth } from 'hanji/utils';
import { join } from 'path';
import type { DB } from '../../utils';
import { humanLog } from '../views';

/** A row of the pg migrations table. Only `migrate --pro` writes the last three columns */
export interface MigrationRow {
	id: number;
	name: string | null;
	created_at: string;
	hash: string;
	applied_at: string | Date | null;
	error_statement: string | null;
	error: string | null;
	/** Hashes of the applied statements while the migration is partially applied, null once it's fully applied */
	applied_statements: string[] | null;
}

/** The terminal's width, which hanji clears lines by; 200 characters where the output isn't one (CI logs, pipes) */
export const lineWidth = () => process.stdout.columns || 200;

/** Every run of whitespace, newlines included, as one space: a statement or an error on one line, as Atlas prints them */
const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ');

/** `text` cut to `width` visible characters, with its full length after it when it was cut */
const fit = (text: string, width: number) => {
	if (stringWidth(text) <= width) return text;
	const note = `… (${text.length} chars)`;
	return text.slice(0, Math.max(width - note.length - 1, 0)) + ' ' + chalk.dim(note);
};

/**
 * The lines for statement `index` of `migration` that failed, as Atlas prints its last attempt's errors: the statement
 * on one line, cut to the terminal's width, where it is in the file, and the error. `--status` prints them from the
 * migrations table, `migrate` from the error when it fails
 */
export const failureLines = (
	path: string,
	migration: PgMigrationMeta,
	index: number | undefined,
	failed: { statement: string | null; error: string | null },
	width: number,
): string[] => {
	// No index: which statement failed isn't known (`migrate`, its text is in the migration more than once), so `at:`
	// shows the file without a line
	const statement = index === undefined ? undefined : migration.sql[index]?.statement;
	// The file can have changed since: the statement fixed, for the next `migrate` to retry
	const changed = statement !== undefined && statement !== failed.statement;

	// The line of the file where the failed statement starts, for `at:`
	let line: number | undefined;
	try {
		if (statement !== undefined) {
			const file = readFileSync(path, 'utf8');
			let from = 0;
			for (const { statement: previous } of migration.sql.slice(0, index)) {
				from = file.indexOf(previous, from) + previous.length;
			}
			const start = file.indexOf(statement.trimStart(), from);
			if (start !== -1) line = file.slice(0, start).split('\n').length;
		}
	} catch {
		// The file can't be read any more (deleted or renamed): `at:` shows the path without a line
	}

	// The statement first, then where it is: `at` reads as the place of that statement in the file
	const dash = chalk.yellow('--');
	return [
		...(failed.statement
			? [`  ${dash} SQL:   ${fit(oneLine(failed.statement), width - 12)}`]
			: []),

		`  ${dash} at:    ${chalk.cyan(line === undefined ? path : `${path}:${line}`)}`,

		`  ${dash} ${chalk.red('ERROR:')} ${fit(oneLine(failed.error ?? ''), width - 12)}`,

		// The SQL above is the one that failed, and the file has another statement in its place now
		...(changed
			? [
				`  ${dash} ${chalk.yellow('note:')}  ${
					fit('this statement was edited after it failed. The next migrate runs the edited version', width - 12)
				}`,
			]
			: []),
	];
};

const literal = (it: string) => `'${it.replaceAll("'", "''")}'`;
const identifier = (it: string) => `"${it.replaceAll('"', '""')}"`;

// Values are inlined, because the placeholders differ between the drivers: aws-data-api takes `:1`, the rest `$1`
export const readMigrationRows = async (
	db: DB,
	schema: string,
	table: string,
): Promise<MigrationRow[] | 'old_format'> => {
	const columns = await db.query<{ column_name: string }>(
		`select 
			column_name
		from information_schema.columns 
		where table_schema = ${literal(schema)} 
			and table_name = ${literal(table)}`,
	);
	if (columns.length === 0) return [];

	const has = (column: string) => columns.some((it) => it.column_name === column);
	if (!has('name')) return 'old_format';

	// Without `--pro` the table doesn't have these columns, and a row in it is an applied migration
	const optional = (column: string) => has(column) ? identifier(column) : `null as ${identifier(column)}`;

	const rows = await db.query<Omit<MigrationRow, 'applied_statements'> & { applied_statements: string | null }>(
		`select
			${identifier('id')},
			${identifier('name')},
			${identifier('hash')},
			${identifier('created_at')},
			${identifier('applied_at')},
			${optional('error')},
			${optional('error_statement')},
			${optional('applied_statements')}
		from ${identifier(schema)}.${identifier(table)} order by ${identifier('id')}`,
	);

	return rows.map((it) => ({
		...it,
		applied_statements: it.applied_statements === null ? null : JSON.parse(it.applied_statements),
	}));
};

/**
 * `migrate --status`: compares the migrations folder with the migrations table and prints what is applied and what is
 * pending. It only reads: unlike `migrate`, it doesn't create or upgrade the table.
 */
export const handle = async (
	db: DB,
	config: { migrationsFolder: string; migrationsTable: string; migrationsSchema: string },
) => {
	const rows = await readMigrationRows(db, config.migrationsSchema, config.migrationsTable);
	if (rows === 'old_format') {
		humanLog(
			`[${chalk.yellow('i')}] The migrations table has an old format`,
		);
		return;
	}

	const local = readPgMigrationFiles({ migrationsFolder: config.migrationsFolder });
	// In the order `migrate` runs them, by folder name. A partially applied one continues after its last applied
	// statement, and `migrate` stops at the first one that fails
	const pending = getMigrationsToRun({
		localMigrations: local,
		dbMigrations: rows.filter((it) => !it.applied_statements),
	});
	const isPending = new Set(pending.map((it) => it.name));

	const dbRowOf = new Map(rows.map((it) => [it.name, it]));
	// How many statements of a partially applied migration are applied, null for any other migration
	const progressOf = (name: string) => dbRowOf.get(name)?.applied_statements?.length ?? null;

	// The newest migration with a row can be partially applied, so it's not the current version
	const fullyApplied = local.filter((it) => !isPending.has(it.name));
	const fullyAppliedLast = fullyApplied.at(-1);
	const next = pending[0];
	const nextApplied = next ? progressOf(next.name) : null;

	const status = pending.length === 0 ? chalk.green('OK') : chalk.yellow('PENDING');
	humanLog(`Migration status: ${status}`);
	humanLog(`  Current fully applied version: ${fullyAppliedLast ? chalk.cyan(fullyAppliedLast.name) : 'none'}`);
	humanLog(
		`  Next version to apply:         ${next ? chalk.cyan(next.name) : 'none'}`
			+ (next && nextApplied !== null
				? ` (${next.sql.length - nextApplied} of ${next.sql.length} statements left)`
				: ''),
	);
	humanLog(`  Applied:                       ${fullyApplied.length}`);
	humanLog(
		`  Pending:                       ${pending.length}`,
	);

	// only a migration that a failure stopped partway gets its error shown. `migrate` stops at the first
	// failure, so normally there is one
	const failed = pending.filter((it) => progressOf(it.name) !== null && dbRowOf.get(it.name)?.error);
	if (failed.length === 0) return;

	const width = lineWidth();
	humanLog('\nLast migration attempt had errors:');
	for (const migration of failed) {
		// The program stops at the failed statement, so it's the one after the applied ones
		const path = join(config.migrationsFolder, migration.name, 'migration.sql');
		const row = dbRowOf.get(migration.name)!;
		const stored = { statement: row.error_statement, error: row.error };
		for (const line of failureLines(path, migration, progressOf(migration.name)!, stored, width)) humanLog(line);
	}
};
