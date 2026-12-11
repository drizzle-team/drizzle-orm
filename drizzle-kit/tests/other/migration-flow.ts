// The shared test harness for the delta-format commands. `createMigrationBranches` keeps one temporary directory
// per git branch and runs check, up and merges on it. `createFlow` adds generate, pull and the schema checks
// for one dialect, with schemas built from a `TestSchema`.

import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, relative } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pullCockroach } from 'src/cli/commands/pull-cockroach';
import { handle as pullMssql } from 'src/cli/commands/pull-mssql';
import { handle as pullMysql } from 'src/cli/commands/pull-mysql';
import { handle as pullPostgres } from 'src/cli/commands/pull-postgres';
import { handle as pullSqlite } from 'src/cli/commands/pull-sqlite';
import { upToDeltaFormat } from 'src/cli/commands/up-delta';
import { type CliContext, runWithCliContext } from 'src/cli/context';
import { CheckCliError } from 'src/cli/errors';
import { type Hint, HintsHandler } from 'src/cli/hints';
import { runCheck } from 'src/cli/schema';
import type { Footprint } from 'src/commutativity/engine';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import { SchemaSource as SqliteSchemaSource } from 'src/dialects/sqlite/drizzle';
import type { DeltaSnapshot } from 'src/migrations/delta-format';
import { readMigrations, stateOf } from 'src/migrations/history';
import { type DeltaFormatDialect, deltaFormats } from 'src/migrations/registry';
import { onTestFinished, vi } from 'vitest';

// The result of `check` as data that a test can compare. `fix` lists the folders that generate
// --fix-conflicts deletes.
export type CheckResult =
	| { status: 'passed' }
	| {
		status: 'conflicts';
		folders: string[];
		message: string;
		fix: { migrations: string[]; customMigrations: string[] };
	};

export type GenerateOptions = {
	hints?: Hint[];
	at?: Date;
	fixConflicts?: boolean;
	custom?: boolean;
	explain?: boolean;
	output?: CliContext['output'];
};

// The description of one schema step of a migration flow: a table `users` with these columns.
export type TestSchema = { columns: readonly string[]; indexOn?: string; check?: boolean };

// Runs a command without console text or prompts: the json output turns off the human log, and
// `interactive: false` turns off the prompts.
export const quietly = <T>(fn: () => Promise<T>) => runWithCliContext({ output: 'json', interactive: false }, fn);

export const tempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

// Gives the folder of the migration that a generate wrote, and the folders that `fixConflicts` deleted. It throws
// when generate wrote no migration.
export const generatedFolder = <T extends { status: string; migration_path?: string; deleted_migrations?: string[] }>(
	branch: string,
	result: T,
) => {
	if (!result.migration_path) {
		// The hints generate asks for, so the test that lacks one shows which
		const unresolved = result.status === 'missing_hints' && 'unresolved' in result
			? ` ${JSON.stringify(result.unresolved)}`
			: '';
		throw new Error(
			`generate wrote no migration on branch ${branch}, and its status is ${result.status}.${unresolved} `
				+ 'Call tryGenerate when the test expects no migration.',
		);
	}
	const { migration_path, deleted_migrations } = result;
	const folder = basename(dirname(migration_path));
	const deleted = (deleted_migrations ?? []).map((it) => basename(it));
	return { ...result, folder, deleted };
};

// Runs the CLI commands that do not read a schema on the migration folders of several git branches. A branch is
// a folder that holds only the migration folders of that branch, like a git checkout of it.
export const createMigrationBranches = <TSnapshot extends { id: string; prevIds: string[]; footprints: Footprint[] }>(
	dialect: DeltaFormatDialect,
) => {
	const root = tempDir('dk-migration-flow-');
	const branches = new Map<string, string>();
	let clock = Date.UTC(2026, 0, 1, 12, 0, 0);

	const dirOf = (branch: string) => {
		const dir = branches.get(branch);
		if (!dir) throw new Error(`Branch "${branch}" does not exist. Create it with branch() first.`);
		return dir;
	};

	const branch = (name: string, from?: string) => {
		const dir = mkdtempSync(join(root, `${name}-`));
		if (from) cpSync(dirOf(from), dir, { recursive: true });
		branches.set(name, dir);
	};
	branch('main');

	// The `isDirectory` filter skips schema.ts and relations.ts, which pull writes next to the migration folders.
	const folders = (branch: string) =>
		readdirSync(dirOf(branch), { withFileTypes: true }).filter((it) => it.isDirectory()).map((it) => it.name).sort();

	// Every file of the branch with its content, so that a test can assert that a command changed nothing.
	const files = (branch: string) =>
		readdirSync(dirOf(branch), { recursive: true, withFileTypes: true })
			.filter((it) => it.isFile())
			.map((it) => join(it.parentPath, it.name))
			.sort()
			.map((path) => [relative(dirOf(branch), path), readFileSync(path, 'utf8')]);

	const snapshot = (branch: string, folder: string): TSnapshot =>
		JSON.parse(readFileSync(join(dirOf(branch), folder, 'snapshot.json'), 'utf8'));

	const sql = (branch: string, folder: string) => readFileSync(join(dirOf(branch), folder, 'migration.sql'), 'utf8');

	const footprints = (branch: string, folder: string) => snapshot(branch, folder).footprints;

	const leaves = (branch: string) => {
		const snapshots = folders(branch).map((folder) => ({ folder, ...snapshot(branch, folder) }));
		const parents = new Set(snapshots.flatMap((it) => it.prevIds));
		return snapshots.filter((it) => !parents.has(it.id)).map((it) => it.folder);
	};

	// Runs `fn` with a fake clock, one second after the last run by default. Generate and pull name each folder
	// from the current time in seconds, so each run gets a new folder name that sorts last.
	const atTime = async <T>(at: number | undefined, fn: () => Promise<T>, output: CliContext['output'] = 'json') => {
		const time = at ?? clock + 1000;
		clock = Math.max(clock, time);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(time);
		try {
			return await runWithCliContext({ output, interactive: false }, fn);
		} finally {
			vi.useRealTimers();
		}
	};

	const check = async (branch: string): Promise<CheckResult> => {
		try {
			await quietly(async () => checkDeltaMigrations(dirOf(branch), deltaFormats[dialect]));
			return { status: 'passed' };
		} catch (e) {
			if (!(e instanceof CheckCliError) || e.meta?.kind !== 'conflicts') throw e;
			const details = e.meta.details as { branches: { leafPath: string | null }[] }[];
			const folders = details.flatMap((it) => it.branches.flatMap((b) => (b.leafPath ? [basename(b.leafPath)] : [])));
			const fix = e.meta.fix as { migrations: string[]; customMigrations: string[] };
			return {
				status: 'conflicts',
				folders: [...new Set(folders)].sort(),
				message: e.humanMessage,
				fix: {
					migrations: fix.migrations.map((it) => basename(it)),
					customMigrations: fix.customMigrations.map((it) => basename(it)),
				},
			};
		}
	};

	const up = (branch: string) => quietly(() => upToDeltaFormat(dirOf(branch), deltaFormats[dialect]));

	const merge = (target: string, ...sources: string[]) => {
		for (const source of sources) {
			for (const folder of folders(source)) {
				const dst = join(dirOf(target), folder);
				if (!existsSync(dst)) cpSync(join(dirOf(source), folder), dst, { recursive: true });
			}
		}
	};

	const seed = (branch: string, from: string) => cpSync(from, dirOf(branch), { recursive: true });

	// Deletes `path` as a hand edit does. `path` is a migration folder or one file inside the branch.
	const deleteFolder = (branch: string, path: string) => rmSync(join(dirOf(branch), path), { recursive: true });

	const overwriteFile = (branch: string, path: string, text: string) => writeFileSync(join(dirOf(branch), path), text);

	const renameFolder = (branch: string, from: string, to: string) =>
		renameSync(join(dirOf(branch), from), join(dirOf(branch), to));

	const overwriteSnapshot = (branch: string, folder: string, text: string) =>
		writeFileSync(join(dirOf(branch), folder, 'snapshot.json'), text);

	return {
		dirOf,
		branch,
		folders,
		files,
		snapshot,
		sql,
		footprints,
		leaves,
		atTime,
		check,
		up,
		merge,
		seed,
		deleteFolder,
		overwriteFile,
		renameFolder,
		overwriteSnapshot,
	};
};

// The drizzle-orm module, the table builder and the integer column builder of each dialect.
const schemaModules: Record<DeltaFormatDialect, [string, string, string]> = {
	postgresql: ['pg-core', 'pgTable', 'integer'],
	cockroach: ['cockroach-core', 'cockroachTable', 'int4'],
	mysql: ['mysql-core', 'mysqlTable', 'int'],
	sqlite: ['sqlite-core', 'sqliteTable', 'integer'],
	turso: ['sqlite-core', 'sqliteTable', 'integer'],
	mssql: ['mssql-core', 'mssqlTable', 'int'],
};

// Writes a schema file of the state and returns its path, because `check` reads a schema only from files. The
// file must be inside the package, because it imports drizzle-orm.
const writeSchemaFile = (dialect: DeltaFormatDialect, state: TestSchema) => {
	const [core, table, integer] = schemaModules[dialect];
	const columns = state.columns.map((name) =>
		name === 'id' ? `id: ${integer}('id').primaryKey()` : `${name}: text('${name}')`
	);
	const builders = [
		...(state.indexOn ? [`index('${state.indexOn}_ix').on(t.${state.indexOn})`] : []),
		...(state.check ? [`check('name_ck', sql\`\${t.name} <> ''\`)`] : []),
	];
	mkdirSync('tests/other/tmp', { recursive: true });
	const dir = mkdtempSync(join('tests/other/tmp', 'schema-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'schema.ts');
	writeFileSync(
		path,
		`import { sql } from 'drizzle-orm';\n`
			+ `import { check, index, ${integer}, ${table}, text } from 'drizzle-orm/${core}';\n`
			+ `export const users = ${table}('users', { ${columns.join(', ')} }, (t) => [${builders.join(', ')}]);\n`,
	);
	return path;
};

// The sqlite handler takes the dialect as one more argument. Pull throws before it reads the argument, so the
// tests do not pass it.
const pullSqliteFolder = pullSqlite as unknown as typeof pullMysql;
const pullHandlers: Record<
	DeltaFormatDialect,
	typeof pullPostgres | typeof pullCockroach | typeof pullMysql | typeof pullMssql
> = {
	postgresql: pullPostgres,
	cockroach: pullCockroach,
	mysql: pullMysql,
	sqlite: pullSqliteFolder,
	turso: pullSqliteFolder,
	mssql: pullMssql,
};

// Runs the CLI commands of a delta-format dialect on the migration folders of several git branches. Each schema
// step is a `TestSchema`, so that one test runs for every dialect.
export const createFlow = (dialect: DeltaFormatDialect) => {
	const format = deltaFormats[dialect];
	const flow = createMigrationBranches<DeltaSnapshot<unknown, string, string>>(dialect);
	const { dirOf, atTime } = flow;

	const state = (branch: string, folder: string) => {
		const stored = readMigrations(dirOf(branch), format);
		const file = stored.files.find((it) => it.folder === folder)!;
		return normalizeDDL(stateOf(stored, file.snapshot.id, format).entities.list());
	};

	const schemaState = async (state: TestSchema) =>
		normalizeDDL((await format.loadSchema([writeSchemaFile(dialect, state)])).ddl!.entities.list());

	const generate = async (branch: string, state: TestSchema, options: GenerateOptions = {}) => {
		const filenames = [writeSchemaFile(dialect, state)];
		const result = await atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect,
				filenames,
				schemaSource: (dialect === 'sqlite' || dialect === 'turso' ? SqliteSchemaSource : SchemaSource)
					.fromFilenames(filenames),
				out: dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: false,
				fixConflicts: options.fixConflicts,
				explain: false,
				hints: new HintsHandler(options.hints),
			}, format));
		return generatedFolder(branch, result);
	};

	// Returns the warnings that check gives when it compares the state with the migrations of the branch.
	const schemaWarnings = async (branch: string, state: TestSchema) => {
		const result = await atTime(undefined, () =>
			runCheck({
				out: dirOf(branch),
				dialect,
				schema: writeSchemaFile(dialect, state),
				ignoreConflicts: false,
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	// No server listens at the url. Pull checks the folder before it connects, so a test can pull a folder that
	// fails this check.
	const pull = (branch: string) =>
		atTime(undefined, () =>
			pullHandlers[dialect](
				'camel',
				dirOf(branch),
				true,
				{ url: 'postgresql://127.0.0.1:1/none' },
				{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				false,
			));

	// Rewrites every snapshot in the old format of the dialect, which stores the full state of its migration.
	const downgradeToOldFormat = (branch: string) => {
		const stored = readMigrations(dirOf(branch), format);
		for (const { folder, snapshot: { id, prevIds } } of stored.files) {
			const ddl = stateOf(stored, id, format).entities.list();
			const old = { version: format.up.oldVersion, dialect: format.snapshotDialect, id, prevIds, ddl, renames: [] };
			flow.overwriteSnapshot(branch, folder, JSON.stringify(old, null, 2));
		}
	};

	return { ...flow, state, schemaState, generate, schemaWarnings, pull, downgradeToOldFormat };
};

export type Flow = ReturnType<typeof createFlow>;
