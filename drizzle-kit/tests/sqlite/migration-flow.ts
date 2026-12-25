import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { SQLiteTable as LegacyTable } from 'orm044/sqlite-core';
import { join } from 'path';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { type Hint, HintsHandler } from 'src/cli/hints';
import { runCheck } from 'src/cli/schema';
import type { Driver } from 'src/cli/validations/common';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { Delta } from 'src/dialects/dialect';
import type { SqliteEntity } from 'src/dialects/sqlite/ddl';
import { fromExports, SchemaSource } from 'src/dialects/sqlite/drizzle';
import { serializeSQLite } from 'src/legacy/sqlite-v6/serializer';
import type { DiffSnapshot } from 'src/migrations/delta-format';
import { readMigrations, stateOf } from 'src/migrations/history';
import { deltaFormats } from 'src/migrations/registry';
import { expect, onTestFinished } from 'vitest';
import { createMigrationBranches, generatedFolder, type GenerateOptions } from '../other/migration-flow';

// This file holds helpers that run the real sqlite CLI commands on temporary migrations folders. A schema in source
// text is made of `export const` lines that use the imports of `schemaFile`. `forkFlow` generates a base and the
// migrations of several branches, then copies every branch into main. `format7`, `format6` and `format5` build the
// snapshot files of older drizzle-kit versions.

// Writes `source` to a schema file inside the package, because the file imports drizzle-orm.
export const schemaFile = (source: string) => {
	mkdirSync('tests/sqlite/tmp', { recursive: true });
	const dir = mkdtempSync(join('tests/sqlite/tmp', 'schema-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'schema.ts');
	writeFileSync(
		path,
		`import { sql } from 'drizzle-orm';
import {
	check,
	foreignKey,
	index,
	integer,
	primaryKey,
	sqliteTable,
	sqliteView,
	text,
	unique,
} from 'drizzle-orm/sqlite-core';
${source}`,
	);
	return path;
};

// A schema is the source text of a schema file, or the exports of a schema module as table objects.
export type Schema = string | Record<string, unknown>;

// With a `driver`, generate also writes the `migrations.js` bundle file of that driver.
export type FlowGenerateOptions = GenerateOptions & { driver?: Driver };

// Runs the sqlite CLI commands on the migration folders of several git branches.
export const createMigrationFlow = (dialect: 'sqlite' | 'turso' = 'sqlite') => {
	const format = deltaFormats[dialect];
	const flow = createMigrationBranches<DiffSnapshot<string, string>>(dialect);

	// Returns the result of generate as it is. A test calls it when it expects that generate writes no migration.
	const tryGenerate = (branch: string, schema: Schema, options: FlowGenerateOptions = {}) => {
		const filenames = typeof schema === 'string' ? [schemaFile(schema)] : [];
		return flow.atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect,
				filenames,
				schemaSource: typeof schema === 'string'
					? SchemaSource.fromFilenames(filenames)
					: SchemaSource.fromSchema(fromExports(schema)),
				out: flow.dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: options.driver !== undefined,
				driver: options.driver,
				fixConflicts: options.fixConflicts,
				explain: options.explain ?? false,
				hints: new HintsHandler(options.hints),
			}, format), options.output);
	};

	const generate = async (branch: string, schema: Schema, options: FlowGenerateOptions = {}) =>
		generatedFolder(branch, await tryGenerate(branch, schema, options));

	// Writes `files` below the folder of the branch, for example `meta/_journal.json`.
	const writeFiles = (branch: string, files: Record<string, unknown>) => {
		for (const [path, content] of Object.entries(files)) {
			const full = join(flow.dirOf(branch), path);
			mkdirSync(join(full, '..'), { recursive: true });
			writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
		}
	};

	const state = (branch: string, folder: string) => {
		const stored = readMigrations(flow.dirOf(branch), format);
		const file = stored.files.find((it) => it.folder === folder)!;
		return normalizeDDL(stateOf(stored, file.snapshot.id, format).entities.list());
	};

	const schemaState = async (source: string) =>
		normalizeDDL((await format.loadSchema([schemaFile(source)])).ddl!.entities.list());

	const deltas = (branch: string, folder: string): Delta[] => {
		const it = flow.snapshot(branch, folder);
		if (it.type !== 'diff') throw new Error(`${folder} is a ${it.type} snapshot. Pass the folder of a diff snapshot.`);
		return it.deltas;
	};

	// Returns the warnings that check gives when it compares the schema with the migrations of the branch.
	const schemaWarnings = async (branch: string, source: string) => {
		const result = await flow.atTime(undefined, () =>
			runCheck({
				out: flow.dirOf(branch),
				dialect,
				schema: schemaFile(source),
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	// Returns the paths that `migrations.js` imports, and checks that each of these files exists.
	const bundleImports = (branch: string) => {
		const text = readFileSync(join(flow.dirOf(branch), 'migrations.js'), 'utf8');
		const paths = [...text.matchAll(/^import \w+ from '\.\/(.+)';$/gm)].map((it) => it[1]);
		for (const path of paths) expect(existsSync(join(flow.dirOf(branch), path)), path).toBe(true);
		return { text, paths };
	};

	return {
		...flow,
		format,
		tryGenerate,
		generate,
		writeFiles,
		state,
		schemaState,
		deltas,
		schemaWarnings,
		bundleImports,
	};
};

export type MigrationFlow = ReturnType<typeof createMigrationFlow>;

// A step is one migration of a branch: the schema after it, with the options that generate needs for it.
export type Step = GenerateOptions & { schema: Schema };
// The input of `forkFlow`. `base` is the schema of the base snapshot, where the branches fork. `first` is the
// index of the branch whose leaf becomes the first parent of a merge, and it defaults to the last branch.
export type Fork = { base: Schema; branches: Step[][]; first?: number };

export const step = (schema: Schema, ...hints: Hint[]): Step => ({ schema, hints });

// Generates `base` on main and the steps of each branch on a branch of its own, then merges the branches
// into main. The branches have the names a, b, c and so on. The branch `first` generates last, so its leaf
// has the newest folder name. `folders` holds the migration folders of each branch.
export const forkFlow = async ({ base, branches, first = branches.length - 1 }: Fork) => {
	const flow = createMigrationFlow();
	await flow.generate('main', base);
	const names = branches.map((_, idx) => String.fromCharCode(97 + idx));
	for (const name of names) flow.branch(name, 'main');
	const folders: string[][] = branches.map(() => []);
	const order = [...branches.keys()].filter((idx) => idx !== first).concat(first);
	for (const idx of order) {
		for (const { schema, ...options } of branches[idx]) {
			folders[idx].push((await flow.generate(names[idx], schema, options)).folder);
		}
	}
	flow.merge('main', ...names);
	expect(flow.leaves('main').at(-1)).toBe(folders[first].at(-1));
	return { flow, folders };
};

// A format 7 file as drizzle-kit 1.0.0-beta.2 to 1.0.0-rc.6 wrote it.
export const format7 = (id: string, prevIds: string[], ddl: SqliteEntity[], renames: string[] = []) => ({
	version: '7',
	dialect: 'sqlite',
	id,
	prevIds,
	ddl,
	renames,
});

// A format 6 file as drizzle-kit 0.x wrote it. `_meta` holds the renames of its migration with quoted names.
export const format6 = async (
	id: string,
	prevId: string,
	schema: Record<string, LegacyTable>,
	meta: { tables?: Record<string, string>; columns?: Record<string, string> } = {},
) => ({
	...await serializeSQLite(schema, undefined),
	id,
	prevId,
	_meta: { tables: meta.tables ?? {}, columns: meta.columns ?? {} },
});

// drizzle-kit 0.x wrote format 5 before views existed. A format 5 file is a format 6 file without views.
export const format5 = async (id: string, prevId: string, schema: Record<string, LegacyTable>) => {
	const { views: _, internal: __, ...rest } = await format6(id, prevId, schema);
	return { ...rest, version: '5' };
};
