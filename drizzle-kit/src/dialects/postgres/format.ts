// `postgresFormat` describes postgres to the shared delta-format code: the snapshot version, the status check,
// the diff, the schema loader, the footprints and the `up` conversion from format 8. `withStateKeyNames` keeps
// the primary key names that the database has when `up` converts a drizzle-kit 0.x snapshot.

import { postgresSchemaError, postgresSchemaWarning } from '../../cli/views';
import { convertMigrations } from '../../migrations/convert';
import type { DeltaFormat } from '../../migrations/delta-format';
import { footprintsOf } from './commutativity';
import { DuplicateEntityError, fromEntities, type PostgresDDL, type PostgresEntity } from './ddl';
import { defaultNameForPK } from './grammar';
import { sqlParseWarning } from './parse-warnings';
import { type AnyDeltaPostgresSnapshot, type PostgresSnapshotV8, validateSnapshot } from './snapshot';
import type { JsonStatement } from './statements';
import { isDeltaSnapshot, isSnapshotV8, latestVersion, upToV11, upToV8 } from './versions';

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

export const convertToLatest = async (
	files: { folder: string; snapshot: PostgresSnapshotV8 | AnyDeltaPostgresSnapshot }[],
) => upToV11(await convertMigrations(files, { ...postgresFormat, version: '9', snapshotDialect: 'postgres' }));

export const postgresFormat: DeltaFormat<PostgresDDL, JsonStatement> = {
	dialect: 'postgresql',
	snapshotDialect: 'postgres',
	version: latestVersion,
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	diff: async (from, to, resolverOf, { metadata, keepGeneratedNames, concurrentlyResolver } = {}) => {
		const { ddlDiff } = await import('./diff');
		const { warnings: parseWarnings, ...result } = await ddlDiff(
			from,
			to,
			resolverOf,
			'default',
			metadata,
			keepGeneratedNames,
			concurrentlyResolver,
		);
		return { ...result, warnings: parseWarnings.map(sqlParseWarning), parseWarnings };
	},
	loadSchema: async (filenames, schemaSource) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const prepared = schemaSource ? await schemaSource.load() : await prepareFromSchemaFiles(filenames);
		const { errors, warnings, ...state } = stateOfSchema(prepared);
		return { ...state, errors: errors.map(postgresSchemaError), warnings: warnings.map(postgresSchemaWarning) };
	},
	// Every file goes to format 8 (`upToV8`), the folder goes to format 9 (`convertMigrations`), and every snapshot
	// goes to the latest format (`upToV11`).
	up: {
		oldVersion: '8',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			const snapshot = Number(raw.version) < 8 ? upToV8(raw).snapshot : raw;
			if (snapshot.version === '8') return isSnapshotV8(snapshot) ? snapshot : undefined;
			return isDeltaSnapshot(snapshot) ? snapshot : undefined;
		},
		convert: convertToLatest,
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
