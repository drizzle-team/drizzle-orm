import { sql } from 'drizzle-orm';
import { check, cockroachTable, index, int4, text } from 'drizzle-orm/cockroach-core';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pullHandle } from 'src/cli/commands/pull-cockroach';
import { upToDeltaFormat } from 'src/cli/commands/up-delta';
import { HintsHandler } from 'src/cli/hints';
import { runCheck } from 'src/cli/schema';
import { cockroachFormat } from 'src/dialects/cockroach/format';
import type { CockroachSnapshot } from 'src/dialects/cockroach/snapshot';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { readFolder, stateOf } from 'src/folder/history';
import { onTestFinished } from 'vitest';
import { createFolderBranches, generatedFolder, type GenerateOptions } from '../postgres/folder-flow';
import { type CockroachDBSchema, drizzleToDDL } from './mocks';

// The description of one schema step of a folder flow. The flows of both dialects build a table `users` from it.
export type TestSchema = { columns: readonly string[]; indexOn?: string; check?: boolean };

const columnsOf = (state: TestSchema) =>
	state.columns.map((name) => (name === 'id' ? `id: int4('id').primaryKey()` : `${name}: text('${name}')`)).join(', ');

const buildersOf = (state: TestSchema) =>
	[
		...(state.indexOn ? [`index('${state.indexOn}_ix').on(t.${state.indexOn})`] : []),
		...(state.check ? [`check('name_ck', sql\`\${t.name} <> ''\`)`] : []),
	].join(', ');

// Returns the source of a schema file for the state. The cockroach commands read the schema only from files.
const schemaFile = (state: TestSchema) => {
	const builders = buildersOf(state);
	const tail = builders ? `, (t) => [${builders}]` : '';
	return `import { sql } from 'drizzle-orm';\n`
		+ `import { check, cockroachTable, index, int4, text } from 'drizzle-orm/cockroach-core';\n`
		+ `export const users = cockroachTable('users', { ${columnsOf(state)} }${tail});\n`;
};

// The cockroach schema object for the same state, so that a test can compare a reconstructed state with it.
export const schemaObject = (state: TestSchema): CockroachDBSchema => {
	const columns = Object.fromEntries(
		state.columns.map((name) => [name, name === 'id' ? int4('id').primaryKey() : text(name)]),
	);
	return {
		users: cockroachTable('users', columns, (t: any) => [
			...(state.indexOn ? [index(`${state.indexOn}_ix`).on(t[state.indexOn])] : []),
			...(state.check ? [check('name_ck', sql`${t.name} <> ''`)] : []),
		]),
	} as CockroachDBSchema;
};

export const schemaState = (state: TestSchema) => normalizeDDL(drizzleToDDL(schemaObject(state)).ddl.entities.list());

// Writes the schema file of the state and returns its path. The file must be inside the package, because it
// imports drizzle-orm.
const writeSchemaFile = (state: TestSchema) => {
	const dir = mkdtempSync(join('tests/cockroach/tmp', 'schema-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'schema.ts');
	writeFileSync(path, schemaFile(state));
	return path;
};

// Runs the cockroach CLI commands on the migration folders of several git branches.
export const createCockroachFolderFlow = () => {
	const flow = createFolderBranches<CockroachSnapshot>('cockroach', (out) => upToDeltaFormat(out, cockroachFormat));
	const { dirOf, atTime } = flow;

	const state = (branch: string, folder: string) => {
		const stored = readFolder(dirOf(branch), cockroachFormat);
		const it = stored.files.find((file) => file.folder === folder)!;
		return normalizeDDL(stateOf(stored, it.snapshot.id, cockroachFormat).entities.list());
	};

	const generate = async (branch: string, state: TestSchema, options: GenerateOptions = {}) => {
		const schemaPath = writeSchemaFile(state);
		const result = await atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect: 'cockroach',
				filenames: [schemaPath],
				schemaSource: undefined as never,
				out: dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: false,
				fixConflicts: options.fixConflicts,
				explain: false,
				hints: new HintsHandler(options.hints),
			}, cockroachFormat));
		return generatedFolder(branch, result);
	};

	// Returns the warnings that check gives when it compares the state with the migrations of the branch.
	const schemaWarnings = async (branch: string, state: TestSchema) => {
		const result = await atTime(undefined, () =>
			runCheck({
				out: dirOf(branch),
				dialect: 'cockroach',
				schema: writeSchemaFile(state),
				ignoreConflicts: false,
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	const pull = (branch: string, url: string) =>
		atTime(undefined, () =>
			pullHandle(
				'camel',
				dirOf(branch),
				true,
				{ url },
				{ schemas: undefined, tables: undefined, entities: undefined, extensions: undefined },
				{ table: '__drizzle_migrations', schema: 'drizzle' },
				false,
			));

	// Rewrites every snapshot as a format 1 snapshot, which stores the full state of its migration.
	const downgradeToOldFormat = (branch: string) => {
		const stored = readFolder(dirOf(branch), cockroachFormat);
		const states = new Map([...stored.snapshots.keys()].map((id) => [id, stateOf(stored, id, cockroachFormat)]));
		for (const file of stored.files) {
			flow.overwriteSnapshot(
				branch,
				file.folder,
				JSON.stringify(
					{
						version: '1',
						dialect: 'cockroach',
						id: file.snapshot.id,
						prevIds: file.snapshot.prevIds,
						ddl: states.get(file.snapshot.id)!.entities.list(),
						renames: [],
					},
					null,
					2,
				),
			);
		}
	};

	return { ...flow, state, schemaState, generate, schemaWarnings, pull, downgradeToOldFormat };
};

export type CockroachFolderFlow = ReturnType<typeof createCockroachFolderFlow>;
