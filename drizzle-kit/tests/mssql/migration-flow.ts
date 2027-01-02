import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { HintsHandler } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { SchemaSource } from 'src/dialects/postgres/drizzle';
import type { DeltaSnapshot } from 'src/migrations/delta-format';
import { readMigrations, stateOf } from 'src/migrations/history';
import { deltaFormats } from 'src/migrations/registry';
import { onTestFinished } from 'vitest';
import { createMigrationBranches, generatedFolder, type GenerateOptions } from '../other/migration-flow';

// This file holds helpers that run the real mssql CLI commands on temporary migrations folders. A schema is the
// source text of a schema file: `export const` lines that use the imports of `schemaFile`.

// Writes `source` to a schema file inside the package, because the file imports drizzle-orm.
export const schemaFile = (source: string) => {
	mkdirSync('tests/mssql/tmp', { recursive: true });
	const dir = mkdtempSync(join('tests/mssql/tmp', 'schema-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, 'schema.ts');
	writeFileSync(
		path,
		`import { sql } from 'drizzle-orm';
import { check, foreignKey, index, int, mssqlSchema, mssqlTable, mssqlView, primaryKey, text, unique, varchar } from 'drizzle-orm/mssql-core';
${source}`,
	);
	return path;
};

// The source of a table in `dbo` that has the export name `name`. `extras` are the entries of its extra config.
export const table = (name: string, columns = 'id: int()', extras = '') =>
	`export const ${name} = mssqlTable('${name}', { ${columns} }${extras ? `, (t) => [${extras}]` : ''});`;

// Runs the mssql CLI commands on the migration folders of several git branches.
export const createMigrationFlow = () => {
	const format = deltaFormats.mssql;
	const flow = createMigrationBranches<DeltaSnapshot<unknown, string, string>>('mssql');

	// Returns the result of generate as it is. A test calls it when it expects that generate writes no migration.
	const tryGenerate = (branch: string, source: string, options: GenerateOptions = {}) => {
		const filenames = [schemaFile(source)];
		return flow.atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect: 'mssql',
				filenames,
				schemaSource: SchemaSource.fromFilenames(filenames),
				out: flow.dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: false,
				fixConflicts: options.fixConflicts,
				explain: options.explain ?? false,
				hints: new HintsHandler(options.hints),
			}, format), options.output);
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

	return { ...flow, tryGenerate, generate, state, schemaState };
};
