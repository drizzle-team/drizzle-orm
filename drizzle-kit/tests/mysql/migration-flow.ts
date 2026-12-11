import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { type Hint, HintsHandler } from 'src/cli/hints';
import { runCheck } from 'src/cli/schema';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { Delta } from 'src/dialects/dialect';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import type { DiffSnapshot } from 'src/migrations/delta-format';
import { readMigrations, stateOf } from 'src/migrations/history';
import { deltaFormats } from 'src/migrations/registry';
import { expect, onTestFinished } from 'vitest';
import { createMigrationBranches, generatedFolder, type GenerateOptions } from '../other/migration-flow';

// This file holds helpers that run the real mysql CLI commands on temporary migrations folders. The mysql schema
// loader reads only files, so a schema is the source text of a schema file: `export const` lines that use the
// imports of `schemaFile`. `forkFlow` generates a base and the migrations of several branches, then copies every
// branch into main.

const format = deltaFormats.mysql;

// Writes `source` to a schema file inside the package, because the file imports drizzle-orm.
export const schemaFile = (source: string) => {
	mkdirSync('tests/mysql/tmp', { recursive: true });
	const dir = mkdtempSync(join('tests/mysql/tmp', 'schema-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'schema.ts');
	writeFileSync(
		path,
		`import { sql } from 'drizzle-orm';
import {
	check,
	date,
	datetime,
	decimal,
	foreignKey,
	index,
	int,
	mysqlTable,
	mysqlView,
	primaryKey,
	serial,
	timestamp,
	varchar,
} from 'drizzle-orm/mysql-core';
${source}`,
	);
	return path;
};

// Runs the mysql CLI commands on the migration folders of several git branches.
export const createMigrationFlow = () => {
	const flow = createMigrationBranches<DiffSnapshot<string, string>>('mysql');

	// Returns the result of generate as it is. A test calls it when it expects that generate writes no migration.
	const tryGenerate = (branch: string, source: string, options: GenerateOptions = {}) => {
		const filenames = [schemaFile(source)];
		return flow.atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect: 'mysql',
				filenames,
				schemaSource: SchemaSource.fromFilenames(filenames),
				out: flow.dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: false,
				fixConflicts: options.fixConflicts,
				explain: false,
				hints: new HintsHandler(options.hints),
			}, format));
	};

	const generate = async (branch: string, source: string, options: GenerateOptions = {}) =>
		generatedFolder(branch, await tryGenerate(branch, source, options));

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
				dialect: 'mysql',
				schema: schemaFile(source),
				ignoreConflicts: false,
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	return { ...flow, tryGenerate, generate, state, schemaState, deltas, schemaWarnings };
};

export type MigrationFlow = ReturnType<typeof createMigrationFlow>;

// A migration flow that can also write files of older formats below the folder of the branch `main`.
export const createUpFlow = () => {
	const flow = createMigrationFlow();

	// Writes `files` below the folder of the branch `main`, for example `meta/_journal.json`.
	const write = (files: Record<string, unknown>) => {
		for (const [path, content] of Object.entries(files)) {
			const full = join(flow.dirOf('main'), path);
			mkdirSync(join(full, '..'), { recursive: true });
			writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
		}
	};

	return { ...flow, write };
};

// A step is one migration of a branch: the schema after it, with the options that generate needs for it.
export type Step = GenerateOptions & { schema: string };
// The input of `forkFlow`. `base` is the schema of the base snapshot, where the branches fork. `first` is the
// index of the branch whose leaf becomes the first parent of a merge, and it defaults to the last branch.
export type Fork = { base: string; branches: Step[][]; first?: number };

export const step = (schema: string, ...hints: Hint[]): Step => ({ schema, hints });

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
