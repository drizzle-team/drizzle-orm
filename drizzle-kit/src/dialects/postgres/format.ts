import { postgresSchemaError, postgresSchemaWarning } from '../../cli/views';
import { convertFolder } from '../../folder/convert';
import type { DeltaFormat } from '../../folder/delta-format';
import { footprintsOf } from './commutativity';
import { DuplicateEntityError, fromEntities, type PostgresDDL, type PostgresEntity } from './ddl';
import { defaultNameForPK } from './grammar';
import { type PostgresSnapshotV9, validateSnapshot } from './snapshot';
import type { JsonStatement } from './statements';
import { isDeltaSnapshot, isSnapshotV8, latestVersion, upToV10, upToV8 } from './versions';

// Gives the rows of a format 8 file with the primary key names that the database has. Postgres keeps the name
// <table>_pkey when a table is renamed, and drizzle-kit 0.x wrote no SQL for the key. A converted 0.x file names
// such a key after the new table, so the key takes its name from `state`. A composite key of 0.x keeps its stored
// name, because 0.x dropped it and added it under the new name.
export const withStateKeyNames = (rows: PostgresEntity[], state: PostgresDDL): PostgresEntity[] =>
	rows.map((row) => {
		if (row.entityType !== 'pks' || row.nameExplicit || row.name !== defaultNameForPK(row.table)) return row;
		const key = state.pks.one({ schema: row.schema, table: row.table });
		return key ? { ...row, name: key.name } : row;
	});

export const postgresFormat: DeltaFormat<PostgresDDL, JsonStatement> = {
	dialect: 'postgresql',
	snapshotDialect: 'postgres',
	version: latestVersion,
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	diff: async (from, to, resolverOf, metadata, keepGeneratedNames) =>
		(await import('./diff')).ddlDiff(from, to, resolverOf, 'default', metadata, keepGeneratedNames),
	loadSchema: async (filenames, schemaSource) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const prepared = schemaSource ? await schemaSource.load() : await prepareFromSchemaFiles(filenames);
		const { errors, warnings, ...state } = stateOfSchema(prepared);
		return { ...state, errors: errors.map(postgresSchemaError), warnings: warnings.map(postgresSchemaWarning) };
	},
	// Every file goes to format 8 (`upToV8`), the folder goes to format 9 (`convertFolder`), and every snapshot
	// goes to the latest format (`upToV10`).
	up: {
		oldVersion: '8',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			const snapshot = Number(raw.version) < 8 ? upToV8(raw).snapshot : raw;
			if (snapshot.version === '8') return isSnapshotV8(snapshot) ? snapshot : undefined;
			return isDeltaSnapshot(snapshot) ? snapshot : undefined;
		},
		convert: async (files) =>
			upToV10(await convertFolder(files, { ...postgresFormat, version: '9' }) as PostgresSnapshotV9[]),
		normalizeRows: withStateKeyNames,
		describeError: (e) =>
			e instanceof DuplicateEntityError
				? {
					reason: `a snapshot lists two rows of ${e.entityType} with the key ${e.key}.`,
					fix: 'Postgres does not allow two such entities with one name, so the SQL of this folder cannot run. '
						+ 'Give them different names in the schema, delete the migrations folder and generate the migrations '
						+ 'again.',
				}
				: undefined,
	},
};
