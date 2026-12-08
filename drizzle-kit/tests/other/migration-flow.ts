// The shared test harness for the delta-format commands. `dialects` gives one flow for each dialect. A flow runs
// generate, check and up on temporary migrations, and builds its schema from a `TestSchema`.

import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { fromEntities } from 'src/dialects/postgres/ddl';
import { latestVersion } from 'src/dialects/postgres/versions';
import { reconstruct } from 'src/migrations/reconstruct';
import { createMigrationFlow, type GenerateOptions, schemaState } from '../postgres/migration-flow';

// The description of one schema step of a migration flow. The flow builds a table `users` from it.
export type TestSchema = { columns: readonly string[]; indexOn?: string; check?: boolean };

const pgSchema = (state: TestSchema) => {
	const columns = Object.fromEntries(
		state.columns.map((name) => [name, name === 'id' ? integer('id').primaryKey() : text(name)]),
	);
	return {
		users: pgTable('users', columns as any, (t: any) => [
			...(state.indexOn ? [index(`${state.indexOn}_ix`).on(t[state.indexOn])] : []),
			...(state.check ? [check('name_ck', sql`${t.name} <> ''`)] : []),
		]),
	};
};

const createPostgresFlow = () => {
	const flow = createMigrationFlow();
	return {
		...flow,
		schemaState: (state: TestSchema) => schemaState(pgSchema(state)),
		generate: (branch: string, state: TestSchema, options?: GenerateOptions) =>
			flow.generate(branch, pgSchema(state), options),
		schemaWarnings: (branch: string, state: TestSchema) => flow.schemaWarnings(branch, pgSchema(state)),
		// Rewrites every snapshot as a format 8 snapshot, which stores the full state of its migration.
		downgradeToOldFormat: (branch: string) => {
			const history = flow.history(branch);
			for (const folder of flow.folders(branch)) {
				const snapshot = flow.snapshot(branch, folder);
				flow.overwriteSnapshot(
					branch,
					folder,
					JSON.stringify({
						version: '8',
						dialect: 'postgres',
						id: snapshot.id,
						prevIds: snapshot.prevIds,
						ddl: reconstruct(history, snapshot.id, fromEntities).entities.list(),
						renames: [],
					}),
				);
			}
		},
	};
};

export type Flow = ReturnType<typeof createPostgresFlow>;

// `cli` is the dialect name of the CLI, and `version` is the snapshot format that `up` writes.
export const dialects: { name: string; cli: 'postgresql'; version: string; createFlow: () => Flow }[] = [
	{ name: 'postgres', cli: 'postgresql', version: latestVersion, createFlow: createPostgresFlow },
];
