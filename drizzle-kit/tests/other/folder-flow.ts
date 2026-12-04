import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text } from 'drizzle-orm/pg-core';
import type { CockroachSnapshot } from 'src/dialects/cockroach/snapshot';
import { reconstruct } from 'src/dialects/postgres/reconstruct';
import type { PostgresSnapshot } from 'src/dialects/postgres/snapshot';
import { latestVersion } from 'src/dialects/postgres/versions';
import { type CockroachFolderFlow, createCockroachFolderFlow, type TestSchema } from '../cockroach/folder-flow';
import { createFolderFlow, schemaState } from '../postgres/folder-flow';

export type { TestSchema };

export type Flow = Omit<CockroachFolderFlow, 'snapshot' | 'pull'> & {
	snapshot: (branch: string, folder: string) => PostgresSnapshot | CockroachSnapshot;
};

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

const createPostgresFlow = (): Flow => {
	const flow = createFolderFlow();
	return {
		...flow,
		schemaState: (state) => schemaState(pgSchema(state)),
		generate: (branch, state, options) => flow.generate(branch, pgSchema(state), options),
		schemaWarnings: (branch, state) => flow.schemaWarnings(branch, pgSchema(state)),
		// Rewrites every snapshot as a format 8 snapshot, which stores the full state of its migration.
		downgradeToOldFormat: (branch) => {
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
						ddl: reconstruct(history, snapshot.id).entities.list(),
						renames: [],
					}),
				);
			}
		},
	};
};

// `cli` is the dialect name of the CLI, and `version` is the snapshot format that `up` writes.
export const dialects: { name: string; cli: 'postgresql' | 'cockroach'; version: string; createFlow: () => Flow }[] = [
	{ name: 'postgres', cli: 'postgresql', version: latestVersion, createFlow: createPostgresFlow },
	{ name: 'cockroach', cli: 'cockroach', version: '2', createFlow: createCockroachFolderFlow },
];
