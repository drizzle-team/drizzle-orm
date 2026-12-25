import { borrowPGlite, returnPGlite } from '@drizzle/test-utils/pglite';
import { PGlite } from '@electric-sql/pglite';
import { is } from 'drizzle-orm';
import { PgRole } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate as migrateFolder } from 'drizzle-orm/pglite/migrator';
import { migrate as migrateFolderPro } from 'drizzle-orm/postgres/pro-migrations/pglite';
import { join } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { handle as pullHandle } from 'src/cli/commands/pull-postgres';
import { preparePostgresDB } from 'src/cli/connections';
import { type Hint, HintsHandler, type RenameCreateHintKind } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { Delta } from 'src/dialects/dialect';
import { fromEntities, interimToDDL } from 'src/dialects/postgres/ddl';
import { fromDrizzleSchema, fromExports, SchemaSource } from 'src/dialects/postgres/drizzle';
import { postgresFormat } from 'src/dialects/postgres/format';
import type { PostgresSnapshot } from 'src/dialects/postgres/snapshot';
import { schemaWarnings as checkSchema } from 'src/migrations/check-schema';
import { combinedState as migrationsCombinedState, readMigrations, withoutMigrations } from 'src/migrations/history';
import { reconstruct, startingState } from 'src/migrations/reconstruct';
import { expect } from 'vitest';
import { writeSnapshot } from '../other/check-fixtures';
import {
	createMigrationBranches,
	generatedFolder,
	type GenerateOptions,
	quietly,
	tempDir,
} from '../other/migration-flow';
import { type PostgresSchema, push } from './mocks';

export { type CheckResult, tempDir } from '../other/migration-flow';

// This file holds helpers that run the real postgres CLI commands on temporary migrations folders.
// `createMigrationFlow` adds the commands that read a postgres schema object to the branches of
// `../other/migration-flow`. `generate` and `pull` run with a fake clock, because they name each new folder from the
// current time. `migrate` applies a folder to PGlite and returns the statements that `push` still needs. `forkFlow`
// generates a base and the migrations of several branches, then copies every branch into main. `createFormat8Flow`
// writes format 8 snapshots. The snapshot tests of this folder use these helpers, for example `merge-flow.test.ts`
// and `fuzz.ts`.

export const columnRow = (table: string, name: string, type = 'integer', notNull = false) => ({
	entityType: 'columns' as const,
	schema: 'public',
	table,
	name,
	type,
	typeSchema: null,
	notNull,
	dimensions: 0,
	default: null,
	generated: null,
	identity: null,
});

export const schemaState = (schema: PostgresSchema) => {
	const { schema: interim } = fromDrizzleSchema(fromExports(schema), () => true);
	return normalizeDDL(interimToDDL(interim).ddl.entities.list());
};

// The expected JSON output of a command that stops on a malformed snapshot in `folder`.
export const malformedEnvelope = (folder: string) => ({
	status: 'error',
	error: {
		code: 'check_error',
		kind: 'malformed',
		snapshot: expect.stringContaining(join(folder, 'snapshot.json')),
	},
});

export const reconstructFix = (folder: string) =>
	`Restore the migration folder from git, or delete ${folder} and every later migration, then run generate again.`;

// Runs the postgres CLI commands on the migration folders of several git branches.
export const createMigrationFlow = (proMigrations?: boolean) => {
	const flow = createMigrationBranches<PostgresSnapshot>('postgresql');
	const { dirOf, folders, snapshot, atTime } = flow;

	const history = (branch: string) =>
		new Map(folders(branch).map((it) => snapshot(branch, it)).map((it) => [it.id, it]));

	const state = (branch: string, folder: string) =>
		normalizeDDL(reconstruct(history(branch), snapshot(branch, folder).id, fromEntities).entities.list());

	const combinedState = (branch: string, folder: string) =>
		normalizeDDL(startingState(history(branch), snapshot(branch, folder).prevIds, fromEntities).entities.list());

	// The state that the next generate diffs the schema against. With conflicts, it is the state of generate
	// --fix-conflicts, because it omits the migrations that --fix-conflicts deletes.
	const stateBeforeGenerate = (branch: string) =>
		quietly(async () => {
			const { stored, fix } = checkDeltaMigrations(dirOf(branch), postgresFormat, true);
			return migrationsCombinedState(withoutMigrations(stored, fix?.migrations ?? []), postgresFormat);
		});

	const deltas = (branch: string, folder: string): Delta[] => {
		const it = snapshot(branch, folder);
		if (it.type !== 'diff') throw new Error(`${folder} is a ${it.type} snapshot. Pass the folder of a diff snapshot.`);
		return it.deltas;
	};

	// Returns the result of generate as it is. A test calls it when it expects that generate writes no migration.
	const tryGenerate = (branch: string, schema: PostgresSchema, options: GenerateOptions = {}) =>
		atTime(options.at?.getTime(), () =>
			generateMigration({
				dialect: 'postgresql',
				filenames: [],
				schemaSource: SchemaSource.fromSchema(fromExports(schema)),
				out: dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: options.custom ?? false,
				bundle: false,
				fixConflicts: options.fixConflicts,
				explain: options.explain ?? false,
				hints: new HintsHandler(options.hints),
				pro: proMigrations,
			}, postgresFormat), options.output);

	// Runs generate and throws when it writes no migration. `folder` is the folder of the new migration, and
	// `deleted` lists the folders that `fixConflicts` deleted.
	const generate = async (branch: string, schema: PostgresSchema, options: GenerateOptions = {}) =>
		generatedFolder(branch, await tryGenerate(branch, schema, options));

	const pull = async (branch: string, client: PGlite) => {
		const db = await preparePostgresDB({ driver: 'pglite', client });
		const filters = { schemas: undefined, tables: undefined, entities: undefined, extensions: undefined };
		const migrations = { table: '__drizzle_migrations', schema: 'drizzle' };
		const credentials = { driver: 'pglite', url: 'memory://' } as const;
		await atTime(
			undefined,
			() => pullHandle('camel', dirOf(branch), true, credentials, filters, migrations, false, db),
		);
	};

	// Returns the warnings that check gives when it compares `schema` with the migrations of the branch. The folder
	// must pass check first.
	const schemaWarnings = (branch: string, schema: PostgresSchema) =>
		quietly(() =>
			checkSchema(
				readMigrations(dirOf(branch), postgresFormat),
				postgresFormat,
				[],
				SchemaSource.fromSchema(fromExports(schema)),
			)
		);

	// Adds deltas to the end of a diff snapshot, as a hand edit of the file does.
	const appendDeltas = (branch: string, folder: string, ...added: Delta[]) => {
		const edited = { ...snapshot(branch, folder), deltas: [...deltas(branch, folder), ...added] };
		flow.overwriteSnapshot(branch, folder, JSON.stringify(edited, null, 2));
	};

	// Returns the statements that push still needs after migrate. An empty list means the database matches
	// `schema`.
	const migrate = async (branch: string, schema: PostgresSchema) => {
		const client = await borrowPGlite();
		try {
			await migrateFolder(drizzle({ client }), { migrationsFolder: dirOf(branch) });
			const db = { query: async (query: string, params?: any[]) => (await client.query<any>(query, params)).rows };
			// `entities` limits push to the roles of `schema`, because the database also has roles of its own.
			const roles = Object.values(schema).filter((it) => is(it, PgRole)).map((it) => it.name);
			const entities = roles.length > 0 ? { roles: { include: roles } } : undefined;
			const { sqlStatements } = await push({ db, to: schema, entities });
			return sqlStatements;
		} finally {
			await returnPGlite(client);
		}
	};

	const migratePro = async (branch: string, schema: PostgresSchema) => {
		const client = await borrowPGlite();
		try {
			// `generate` runs with `pro`, and only the pro migrator runs what it writes for CONCURRENTLY
			await migrateFolderPro(client, { migrationsFolder: dirOf(branch), logger: false });
			const db = { query: async (query: string, params?: any[]) => (await client.query<any>(query, params)).rows };
			// `entities` limits push to the roles of `schema`, because the database also has roles of its own.
			const roles = Object.values(schema).filter((it) => is(it, PgRole)).map((it) => it.name);
			const entities = roles.length > 0 ? { roles: { include: roles } } : undefined;
			const { sqlStatements } = await push({ db, to: schema, entities });
			return sqlStatements;
		} finally {
			await returnPGlite(client);
		}
	};

	return {
		...flow,
		history,
		state,
		combinedState,
		stateBeforeGenerate,
		deltas,
		tryGenerate,
		generate,
		pull,
		schemaWarnings,
		appendDeltas,
		migrate,
		migratePro,
	};
};

export type MigrationFlow = ReturnType<typeof createMigrationFlow>;

type Format8File = { folder: string; id: string; prevIds: string[]; ddl?: unknown[]; renames?: string[] };

// Writes one format 8 snapshot for each file, and returns a flow whose branch main holds these folders.
export const createFormat8Flow = (files: Format8File[]) => {
	const dir = tempDir('dk-format-8-');
	for (const { folder, ddl = [], renames = [], ...header } of files) {
		writeSnapshot(dir, folder, { version: '8', dialect: 'postgres', ...header, ddl, renames });
	}
	const flow = createMigrationFlow();
	flow.seed('main', dir);
	return flow;
};

// A step is one migration of a branch: the schema after it, with the options that generate needs for it.
export type Step = GenerateOptions & { schema: PostgresSchema };
// The input of `forkFlow`. `base` is the schema of the base snapshot, where the branches fork. `first` is the
// index of the branch whose leaf becomes the first parent of a merge, and it defaults to the last branch.
export type Fork = { base: PostgresSchema; branches: Step[][]; first?: number };

export const step = (schema: PostgresSchema, ...hints: Hint[]): Step => ({ schema, hints });

// Builds a rename hint for generate. `from` and `to` are the name parts of the entity joined by dots, for
// example `public.users.email`.
export const rename = (kind: RenameCreateHintKind, from: string, to: string) =>
	({ type: 'rename', kind, from: from.split('.'), to: to.split('.') }) as unknown as Hint;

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
